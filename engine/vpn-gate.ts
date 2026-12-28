/**
 * ulcode/engine/vpn-gate.ts — replenish the residential `.ovpn` config pool from VPN Gate.
 *
 * The gateway's free-tier bucket is per exit IP (~39 requests, then 429 with a ~1h
 * retry-after). A fixed pool of configs therefore runs dry after a few hours. VPN Gate
 * publishes a live list of public SoftEther OpenVPN servers (all use `vpn`/`vpn`), each
 * with its own residential exit IP. This module pulls that list through the egress worker,
 * decodes the embedded `.ovpn` configs, and writes new ones into an auto-managed directory
 * that `listOvpnConfigs()` also scans.
 *
 * The configs are never trusted blindly: `vpn-pool.ts` starts each in a gluetun container,
 * reads the observed exit IP, chat-probes it, and only then registers it in the pool.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve, sep } from "node:path"
import { egress } from "./egress-client.ts"
import { projectPath } from "../paths.ts"
import { cachedConfigExit, isExitIpBurned } from "../db.ts"
import type { Database } from "bun:sqlite"

/** VPN Gate's plain-text server list (CSV with base64-encoded OpenVPN configs). */
const VPN_GATE_URL = process.env["ULCODE_VPNGATE_URL"] ?? "https://www.vpngate.net/api/iphone/"
/** Where auto-replenished configs are written (project-local `ovpn-auto/` by default). */
export const AUTO_OVPN_DIR = projectPath("ULCODE_OVPN_AUTO_DIR", "ovpn-auto")
/** Static verified config directory owned by vpn-pool; included in duplicate detection. */
const STATIC_OVPN_DIR = projectPath("ULCODE_OVPN_DIR", "ovpn")
/** Max configs written per replenish call. */
const DEFAULT_MAX_NEW = Number(process.env["ULCODE_VPNGATE_MAX"] ?? 40)
/** Countries to prefer (in order); empty means any country. */
const PREFERRED_COUNTRIES = (process.env["ULCODE_VPNGATE_COUNTRIES"] ?? "JP,KR,TH,VN,ID,SG,TW,US").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)

export interface VpnGateServer {
  hostname: string
  ip: string
  country: string
  countryCode: string
  pingMs: number
  score: number
  proto: string
  remoteHost: string
  remotePort: number
  /** The decoded `.ovpn` config text. */
  config: string
}

/** Parse one CSV line (handles quoted fields with embedded commas). */
function parseCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ""
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"'
          i++
        } else inQuotes = false
      } else cur += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ",") {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  out.push(cur)
  return out
}

/** Parse the VPN Gate CSV body into server entries (skips the `*` footer lines). */
export function parseVpnGateCsv(text: string): VpnGateServer[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0 && !l.startsWith("*"))
  if (lines.length < 2) return []
  const header = parseCsvLine((lines[0] ?? "").replace(/^\uFEFF/, "").replace(/^#/, ""))
  const col = (name: string) => header.findIndex((h) => h.trim() === name)
  const iHost = col("HostName")
  const iIp = col("IP")
  const iPing = col("Ping")
  const iScore = col("Score")
  const iCC = col("CountryShort")
  const iCL = col("CountryLong")
  const iB64 = col("OpenVPN_ConfigData_Base64")
  if (iHost < 0 || iIp < 0 || iB64 < 0) return []

  const out: VpnGateServer[] = []
  for (const line of lines.slice(1)) {
    const f = parseCsvLine(line)
    const b64 = (f[iB64] ?? "").trim()
    if (!b64) continue
    let config: string
    try {
      config = Buffer.from(b64, "base64").toString("utf8")
    } catch {
      continue
    }
    if (!/remote\s+\S+\s+\d+/.test(config)) continue
    const remote = /^\s*remote\s+(\S+)\s+(\d+)/m.exec(config)
    const proto = /^\s*proto\s+(\S+)/m.exec(config)
    out.push({
      hostname: (f[iHost] ?? "").trim(),
      ip: (f[iIp] ?? "").trim(),
      country: (f[iCL] ?? "").trim(),
      countryCode: (f[iCC] ?? "").trim().toUpperCase(),
      pingMs: Number(f[iPing] ?? 0) || 0,
      score: Number(f[iScore] ?? 0) || 0,
      proto: proto?.[1] ?? "udp",
      remoteHost: remote?.[1] ?? "",
      remotePort: remote?.[2] ? Number(remote[2]) : 0,
      config,
    })
  }
  return out
}

/** Remote endpoints (`host:port`) already covered by any `.ovpn` config in the given dirs. */
function existingRemotes(dirs: string[]): Set<string> {
  const out = new Set<string>()
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".ovpn")) continue
      try {
        const txt = readFileSync(join(dir, f), "utf8")
        const m = /^\s*remote\s+(\S+)\s+(\d+)/m.exec(txt)
        if (m) out.add(`${m[1]}:${m[2]}`)
      } catch {
        // unreadable config — ignore
      }
    }
  }
  return out
}

/** Sanitize an untrusted CSV component into a path-safe filename token. */
function safeFilePart(value: string, fallback: string, max = 48): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, max)
  return cleaned || fallback
}

/** Stable, path-safe file name for a VPN Gate server, carrying its remote endpoint and a
 * hash of the full identity so truncated host/remote tokens cannot collide and overwrite. */
function fileNameFor(s: VpnGateServer): string {
  const country = safeFilePart(s.countryCode, "XX", 8).toUpperCase()
  const host = safeFilePart(s.hostname, "host", 40)
  const remote = safeFilePart(s.remoteHost, "remote", 48)
  const port = Number.isFinite(s.remotePort) && s.remotePort > 0 ? Math.floor(s.remotePort) : 0
  const proto = safeFilePart(s.proto, "udp", 12).toLowerCase()
  const digest = createHash("sha256")
    .update(`${s.hostname}|${s.ip}|${s.remoteHost}|${s.remotePort}`)
    .digest("hex")
    .slice(0, 12)
  return `vg_${country}_${host}_${remote}_${port}_${proto}_${digest}.ovpn`
}

/** Keep the auto-config directory bounded: remove configs whose cached exit is burned, then
 * the oldest files so at most `maxKeep` remain (leaving room for `reserve` new writes). */
function pruneAutoConfigs(db: Database, reserve: number): void {
  if (!existsSync(AUTO_OVPN_DIR)) return
  const maxKeep = Math.max(1, Math.floor(Number(process.env["ULCODE_OVPN_AUTO_MAX"] ?? 200) || 200))
  const entries = readdirSync(AUTO_OVPN_DIR)
    .filter((f) => f.endsWith(".ovpn"))
    .map((f) => {
      const full = join(AUTO_OVPN_DIR, f)
      let mtime = 0
      try {
        mtime = statSync(full).mtimeMs
      } catch {
        /* ignore */
      }
      return { full, mtime }
    })
  const kept: typeof entries = []
  for (const e of entries) {
    const cached = cachedConfigExit(db, e.full)
    if (cached && isExitIpBurned(db, cached)) {
      try {
        unlinkSync(e.full)
      } catch {
        /* ignore */
      }
      continue
    }
    kept.push(e)
  }
  const target = Math.max(0, maxKeep - reserve)
  if (kept.length > target) {
    kept.sort((a, b) => a.mtime - b.mtime)
    for (const e of kept.slice(0, kept.length - target)) {
      try {
        unlinkSync(e.full)
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * VPN Gate's own `public-vpn-*` relays all egress from a small shared 219.100.37.0/24 pool
 * (thousands of users per IP), so the gateway's per-IP free bucket is always drained on
 * them. The `vpnNNNN` entries are real residential connections — prefer those.
 */
function isSharedRelay(s: VpnGateServer): boolean {
  return /^public-vpn-/i.test(s.hostname) || /^219\.100\.37\./.test(s.remoteHost)
}

export interface ReplenishOutcome {
  fetched: number
  written: number
  skipped: number
  error: string | null
}

/**
 * Pull the live VPN Gate server list through the egress worker and write `.ovpn` configs
 * for servers not already in the pool. Preferred countries come first, then the rest,
 * ordered by ping/score so the fastest fresh exits are added first.
 */
export async function replenishOvpnConfigs(
  db: Database,
  opts: { maxNew?: number; userDir?: string } = {},
): Promise<ReplenishOutcome> {
  const maxNew = opts.maxNew ?? DEFAULT_MAX_NEW
  try {
    const res = await egress({ url: VPN_GATE_URL, timeoutMs: 25_000 })
    if (!res.ok) return { fetched: 0, written: 0, skipped: 0, error: `HTTP ${res.status} from VPN Gate` }
    const servers = parseVpnGateCsv(res.body)
    if (servers.length === 0) return { fetched: 0, written: 0, skipped: 0, error: "no VPN Gate servers parsed" }

    mkdirSync(AUTO_OVPN_DIR, { recursive: true })
    pruneAutoConfigs(db, maxNew)
    const known = existingRemotes([AUTO_OVPN_DIR, STATIC_OVPN_DIR, ...(opts.userDir ? [opts.userDir] : [])])
    const rank = (s: VpnGateServer) => {
      const idx = PREFERRED_COUNTRIES.indexOf(s.countryCode)
      return idx >= 0 ? idx : PREFERRED_COUNTRIES.length
    }
    // Residential servers first, then preferred countries, then lowest ping / highest score.
    const sorted = [...servers].sort(
      (a, b) =>
        Number(isSharedRelay(a)) - Number(isSharedRelay(b)) ||
        rank(a) - rank(b) ||
        a.pingMs - b.pingMs ||
        b.score - a.score,
    )

    let written = 0
    let skipped = 0
    for (const s of sorted) {
      if (written >= maxNew) break
      const remoteKey = `${s.remoteHost}:${s.remotePort}`
      if (known.has(remoteKey)) {
        skipped++
        continue
      }
      // Make sure the config authenticates with the VPN Gate shared credential. Gluetun
      // injects OPENVPN_USER/OPENVPN_PASSWORD, but an explicit `auth-user-pass` line makes
      // the intent unambiguous for any OpenVPN client.
      let cfg = s.config
      if (!/^\s*auth-user-pass\s*$/m.test(cfg)) {
        cfg += "\nauth-user-pass\n"
      }
      const name = fileNameFor(s)
      const file = join(AUTO_OVPN_DIR, name)
      const baseDir = resolve(AUTO_OVPN_DIR)
      // Defense in depth: reject anything that resolves outside the auto-config directory.
      if (
        basename(name) !== name ||
        name === "." ||
        name === ".." ||
        !resolve(file).startsWith(baseDir + sep)
      ) {
        skipped++
        continue
      }
      writeFileSync(file, cfg, "utf8")
      known.add(remoteKey)
      written++
    }
    return { fetched: servers.length, written, skipped, error: null }
  } catch (err) {
    return { fetched: 0, written: 0, skipped: 0, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Count the auto-replenished configs currently on disk. */
export function autoConfigCount(): number {
  if (!existsSync(AUTO_OVPN_DIR)) return 0
  return readdirSync(AUTO_OVPN_DIR).filter((f) => f.endsWith(".ovpn")).length
}

