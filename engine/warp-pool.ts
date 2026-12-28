/**
 * ulcode/engine/warp-pool.ts — unlimited fresh exit IPv6s from Cloudflare WARP.
 *
 * Discovery (2026-12): the gateway's free-tier bucket is keyed to the **exit IP**, and the
 * gateway accepts IPv6. Cloudflare WARP assigns a **different egress IPv6 to every WireGuard
 * session** — restart the tunnel and the exit IPv6 changes, even with the same registration
 * and the same wireproxy config. Roughly 40% of sessions land on a fresh (non-drained) IPv6;
 * each fresh one answers the full ~40 chat requests before 429 FreeUsageLimitError.
 *
 * That makes WARP an effectively unbounded fresh-exit source: on 429, reconnect the tunnel
 * to roll a new IPv6; on a burned IPv6, reconnect again. No VPN Gate config pool to exhaust
 * and no container-per-config cost — a single wireproxy container serves a slot, and each
 * slot gets its own WireGuard session (so its own egress IPv6) even sharing one registration.
 *
 * Wireproxy (userspace WireGuard, no /dev/net/tun) runs in an alpine container on the same
 * Docker network as the egress worker, exposed as an HTTP proxy on :24001. Each slot is
 * registered in `proxies` with `source = 'warp'`, `ip = <container name>`, `port = 24001`.
 */
import { existsSync } from "node:fs"
import { isIP } from "node:net"
import { burnExitIp, isExitIpBurned, listProxies, markProxy, upsertProxy, type ProxyRow } from "../db.ts"
import { applyExit, exitIdentity } from "./rotator.ts"
import { GATEWAY_CHAT, probeModelId } from "./models.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import { egressAuthHeaders, EgressWorkerError } from "./egress-client.ts"
import { projectPath } from "../paths.ts"
import { docker, containerRunning, inspectContainers } from "./docker.ts"
import type { Database } from "bun:sqlite"

/** Docker network shared with the egress worker — container names resolve over DNS. */
function dockerNetwork(): string {
  return process.env["ULCODE_DOCKER_NETWORK"] ?? "ulcode_ulcode-net"
}
function warpImage(): string {
  return process.env["ULCODE_WARP_IMAGE"] ?? "alpine:latest"
}
function wireproxyBin(): string {
  return projectPath("ULCODE_WIREPROXY_BIN", "warp/wireproxy")
}
function wireproxyConf(): string {
  return projectPath("ULCODE_WIREPROXY_CONF", "warp/wireproxy.conf")
}
/** Internal wireproxy HTTP proxy port (same inside every container). */
const WARP_PORT = 24001
/** Container name prefix; the suffix is the slot number (ulcode-warp-1 …). */
const NAME_PREFIX = "ulcode-warp-"
/** How many WARP tunnels may run at once. */
export function maxWarpSlots(): number {
  return Math.max(1, Math.floor(Number(process.env["ULCODE_WARP_SLOTS"] ?? 4) || 4))
}
export const MAX_WARP_SLOTS = 4
/** Public egress check URL used to read the exit IP once the tunnel is up. Prefer an
 * IPv6-preferring endpoint (`api64.ipify.org`): the gateway sees WARP's unique per-session
 * IPv6, while WARP's IPv4 is shared across sessions and therefore already burned. The probe
 * accepts IPv4 as a liveness signal too (wireproxy can fall back to IPv4 depending on host
 * networking/DNS), then the gateway chat probe decides whether the exit is actually fresh. */
const IP_CHECK_URL = process.env["ULCODE_WARP_IP_CHECK"] ?? "https://api64.ipify.org"
/** Fallback IPv4 check when the primary IPv6-preferring endpoint is unreachable. */
const IP_CHECK_FALLBACK_URL = process.env["ULCODE_WARP_IP_CHECK_V4"] ?? "https://api.ipify.org"
const CONNECT_TIMEOUT_MS = 25_000

export interface WarpSlot {
  slot: number
  container: string
  /** Exit IP observed through the tunnel once it came up, if known. */
  exitIp: string | null
  status: "running" | "stopped" | "starting" | "error"
  message: string | null
}

function log(msg: string): void {
  console.log(`[ulcode] warp: ${msg}`)
}

/** Container name for a WARP slot number. */
export function warpSlotName(slot: number): string {
  return `${NAME_PREFIX}${slot}`
}

function warpPoolEnabled(): boolean {
  return (process.env["ULCODE_WARP_POOL"] ?? "1") !== "0"
}

/**
 * Read the exit IP through a running WARP container's HTTP proxy, via the egress worker.
 * Tries the IPv6-preferring endpoint first, then an IPv4 fallback. Either family proves the
 * tunnel is alive; the gateway chat probe is the authority on whether that exit is fresh.
 */
export async function probeWarpExitIp(container: string): Promise<string | null> {
  const egressUrl = process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090"
  for (const url of [IP_CHECK_URL, IP_CHECK_FALLBACK_URL]) {
    try {
      const res = await fetch(`${egressUrl}/fetch`, {
        method: "POST",
        headers: egressAuthHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({
          url,
          method: "GET",
          proxy: `http://${container}:${WARP_PORT}`,
          timeoutMs: 12_000,
          raw: true,
        }),
        signal: AbortSignal.timeout(20_000),
      })
      if (res.headers.get("x-ulcode-egress-error") === "1") {
        const text = await res.text().catch(() => "")
        let msg = `worker HTTP ${res.status}`
        try {
          msg = (JSON.parse(text) as { error?: string }).error ?? msg
        } catch {
          /* keep status */
        }
        throw new EgressWorkerError(msg, res.status)
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {})
        continue
      }
      const text = (await res.text()).trim()
      if (isIP(text) !== 0) return text
    } catch (err) {
      if (err instanceof EgressWorkerError) throw err
      /* try next check endpoint */
    }
  }
  return null
}

/**
 * Start (or restart) a wireproxy container in `slot`, wait for the tunnel to answer, and
 * return the observed exit IP. Each start is a fresh WireGuard session, which WARP maps to a
 * new egress IPv6. Does NOT register the slot in the pool: the caller chat-probes the route
 * first and registers only verified exits.
 */
async function startWarpSlot(slot: number): Promise<WarpSlot> {
  const container = warpSlotName(slot)
  const state: WarpSlot = { slot, container, exitIp: null, status: "starting", message: null }
  const bin = wireproxyBin()
  const conf = wireproxyConf()
  if (!existsSync(bin)) {
    state.status = "error"
    state.message = `wireproxy binary not found: ${bin}`
    return state
  }
  if (!existsSync(conf)) {
    state.status = "error"
    state.message = `wireproxy config not found: ${conf}`
    return state
  }
  await docker(["rm", "-f", container], 20_000)
  const create = await docker(
    [
      "create",
      "--name",
      container,
      "--network",
      dockerNetwork(),
      "--entrypoint",
      "/wireproxy",
      warpImage(),
      "-c",
      "/wireproxy.conf",
    ],
    30_000,
  )
  if (!create.ok) {
    state.status = "error"
    state.message = create.err.slice(0, 240) || "docker create failed"
    return state
  }
  // Copy the binary and config into the container instead of bind-mounting host paths: the
  // app may itself run in Docker, where project-local paths differ from host paths.
  for (const [src, dest] of [
    [bin, "/wireproxy"],
    [conf, "/wireproxy.conf"],
  ] as const) {
    const cp = await docker(["cp", src, `${container}:${dest}`], 30_000)
    if (!cp.ok) {
      state.status = "error"
      state.message = cp.err.slice(0, 240) || `docker cp failed: ${dest}`
      await docker(["rm", "-f", container], 20_000)
      return state
    }
  }
  const run = await docker(["start", container], 30_000)
  if (!run.ok) {
    state.status = "error"
    state.message = run.err.slice(0, 240) || "docker start failed"
    await docker(["rm", "-f", container], 20_000)
    return state
  }

  const deadline = Date.now() + CONNECT_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1_000))
    if (!(await containerRunning(container))) {
      const logs = await docker(["logs", "--tail", "8", container], 10_000)
      state.status = "error"
      state.message = `container exited: ${(logs.err || logs.out).slice(0, 240)}`
      await docker(["rm", "-f", container], 20_000)
      return state
    }
    let ip: string | null = null
    try {
      ip = await probeWarpExitIp(container)
    } catch (err) {
      if (err instanceof EgressWorkerError) {
        state.status = "error"
        state.message = `egress worker error: ${err.message}`
        await docker(["rm", "-f", container], 20_000)
        return state
      }
      throw err
    }
    if (ip) {
      state.exitIp = ip
      state.status = "running"
      state.message = `exit ${ip}`
      log(`slot ${slot} tunnel up, exit ${ip}`)
      return state
    }
  }
  const logs = await docker(["logs", "--tail", "4", container], 10_000)
  const detail = (logs.err || logs.out).split("\n").filter(Boolean).pop() ?? ""
  state.status = "error"
  state.message = `timeout waiting for WARP tunnel${detail ? `: ${detail.slice(0, 180)}` : ""}`
  await docker(["rm", "-f", container], 20_000)
  return state
}

/**
 * Chat-probe a WARP container's exit with the CLI fingerprint. A fresh IPv6 answers 200; a
 * drained one answers 429 FreeUsageLimitError. A WARP tunnel is not trusted until the gateway
 * answers it.
 */
export async function probeWarpChat(
  container: string,
  db?: Database,
): Promise<{ status: number; retryAfter: number | null; error?: string }> {
  const egressUrl = process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090"
  const model = db ? probeModelId(db) : (process.env["ULCODE_PROBE_MODEL"] ?? "big-pickle")
  const body = JSON.stringify(
    dressRequestBody({
      model,
      messages: [{ role: "user", content: "Reply with exactly one word: pong" }],
      max_tokens: 8,
    }),
  )
  const headers = harnessHeaders(mintSessionId(), { "Content-Type": "application/json", Authorization: "Bearer public" })
  try {
    const res = await fetch(`${egressUrl}/fetch`, {
      method: "POST",
      headers: egressAuthHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        url: GATEWAY_CHAT,
        method: "POST",
        proxy: `http://${container}:${WARP_PORT}`,
        headers,
        body,
        timeoutMs: 25_000,
        raw: true,
      }),
      signal: AbortSignal.timeout(35_000),
    })
    if (res.headers.get("x-ulcode-egress-error") === "1") {
      const text = (await res.text().catch(() => "")).slice(0, 160)
      return { status: 0, retryAfter: null, error: `egress worker error: ${text}` }
    }
    const ra = Number(res.headers.get("retry-after"))
    const errText = res.ok ? "" : (await res.text().catch(() => "")).slice(0, 160)
    if (res.ok) await res.body?.cancel().catch(() => {})
    return {
      status: res.status,
      retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null,
      ...(errText ? { error: errText } : {}),
    }
  } catch (err) {
    return { status: 0, retryAfter: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Register (or refresh) a running WARP tunnel in the proxies table so the rotator can pick
 * it. A freshly started tunnel has a new egress IPv6, so any quota stamp is cleared.
 */
export function registerWarpSlot(db: Database, slot: number, exitIp: string | null): ProxyRow | null {
  const container = warpSlotName(slot)
  const id = upsertProxy(db, {
    ip: container,
    port: WARP_PORT,
    source: "warp",
    protocol: "wireproxy",
  })
  markProxy(db, id, true, 40)
  db.query("UPDATE proxies SET quota_until = NULL WHERE id = ?").run(id)
  db.query(
    `INSERT INTO warp_slots (slot, exit_ip, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(slot) DO UPDATE SET exit_ip = excluded.exit_ip, updated_at = datetime('now')`,
  ).run(slot, exitIp)
  return (db.query("SELECT * FROM proxies WHERE id = ?").get(id) as ProxyRow | null) ?? null
}

/** Read the exit IP recorded for a WARP slot. */
function readWarpSlotRow(db: Database, slot: number): { exit_ip: string | null } | null {
  return (db.query("SELECT exit_ip FROM warp_slots WHERE slot = ?").get(slot) as { exit_ip: string | null } | null) ?? null
}

/** Exit IPv6s currently inside their quota window (so a new session must avoid them). */
function quotaExhaustedIps(db: Database): Set<string> {
  const now = Date.now()
  const out = new Set<string>()
  const rows = db
    .query(
      `SELECT w.exit_ip AS exit_ip FROM warp_slots w
       JOIN proxies p ON p.ip = ('ulcode-warp-' || w.slot) AND p.port = ?
       WHERE w.exit_ip IS NOT NULL AND p.quota_until IS NOT NULL AND p.quota_until > ?`,
    )
    .all(WARP_PORT, now) as { exit_ip: string }[]
  for (const r of rows) out.add(r.exit_ip)
  const burned = db.query("SELECT ip FROM burned_ips WHERE until > ?").all(now) as { ip: string }[]
  for (const b of burned) out.add(b.ip)
  return out
}

/**
 * Roll `slot` to a fresh WARP egress IPv6: restart the container (new WireGuard session),
 * chat-probe the new IPv6, and only register it when the gateway answers 200. A drained IPv6
 * is burned and the tunnel reconnected again, up to `maxTries` sessions.
 */
/** Drop a WARP slot's container and make its proxy row / slot state consistent. */
async function deactivateWarpSlot(db: Database, slot: number): Promise<void> {
  const container = warpSlotName(slot)
  await docker(["rm", "-f", container], 20_000)
  db.query("UPDATE proxies SET alive = 0 WHERE ip = ? AND port = ?").run(container, WARP_PORT)
  db.query("UPDATE warp_slots SET exit_ip = NULL, updated_at = datetime('now') WHERE slot = ?").run(slot)
}

async function rollWarpSlotUnlocked(
  db: Database,
  slot: number,
  opts: { avoidExitIp?: string; maxTries?: number } = {},
): Promise<WarpSlot> {
  const container = warpSlotName(slot)
  // Another request already rolled this slot to a different fresh IPv6 while we waited for
  // the lock — reuse that tunnel instead of restarting it again.
  if (opts.avoidExitIp) {
    const row = readWarpSlotRow(db, slot)
    if (row?.exit_ip && row.exit_ip !== opts.avoidExitIp && (await containerRunning(container))) {
      return {
        slot,
        container,
        exitIp: row.exit_ip,
        status: "running",
        message: `exit ${row.exit_ip}`,
      }
    }
  }

  const exhausted = quotaExhaustedIps(db)
  const maxTries = Math.max(1, opts.maxTries ?? 8)
  let last: WarpSlot = { slot, container, exitIp: null, status: "error", message: "no usable WARP session" }

  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const s = await startWarpSlot(slot)
    if (s.status !== "running" || !s.exitIp) {
      last = s
      log(`slot ${slot}: WARP session ${attempt} did not connect (${s.message ?? "?"})`)
      await deactivateWarpSlot(db, slot)
      continue
    }
    // Same IPv6 as before, or a known-drained one: reconnect to roll a new address.
    if (s.exitIp === opts.avoidExitIp || exhausted.has(s.exitIp) || isExitIpBurned(db, s.exitIp)) {
      log(`slot ${slot}: exit ${s.exitIp} already drained — reconnecting for a new IPv6`)
      last = { ...s, status: "error", message: `exit ${s.exitIp} is quota-exhausted` }
      await deactivateWarpSlot(db, slot)
      continue
    }
    const probe = await probeWarpChat(container, db)
    if (probe.status === 200) {
      registerWarpSlot(db, slot, s.exitIp)
      log(`slot ${slot}: exit ${s.exitIp} verified (chat probe 200)`)
      return { ...s, status: "running", message: `exit ${s.exitIp} (chat probe 200)` }
    }
    if (probe.status === 429) {
      burnExitIp(db, s.exitIp, probe.retryAfter)
      log(`slot ${slot}: exit ${s.exitIp} refused 429 — burned ${probe.retryAfter ?? 3600}s, rolling again`)
      last = { ...s, status: "error", message: `exit ${s.exitIp} refused (429)` }
    } else {
      log(`slot ${slot}: exit ${s.exitIp} chat probe failed (HTTP ${probe.status})${probe.error ? `: ${probe.error}` : ""}`)
      last = {
        ...s,
        status: "error",
        message: `chat probe failed (HTTP ${probe.status})${probe.error ? `: ${probe.error.slice(0, 160)}` : ""}`,
      }
    }
    await deactivateWarpSlot(db, slot)
  }
  if (last.status !== "running") await deactivateWarpSlot(db, slot)
  return last
}

// ---- per-slot async locks ----
const slotLocks = new Map<number, Promise<unknown>>()

function withWarpSlotLock<T>(slot: number, fn: () => Promise<T>): Promise<T> {
  const prev = slotLocks.get(slot) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(
    () => undefined,
    () => undefined,
  )
  slotLocks.set(slot, tail)
  void tail.then(() => {
    if (slotLocks.get(slot) === tail) slotLocks.delete(slot)
  })
  return next
}

/** Roll `slot` to a fresh WARP IPv6 under the slot lock. */
export async function rollWarpSlot(
  db: Database,
  slot: number,
  opts: { avoidExitIp?: string; maxTries?: number } = {},
): Promise<WarpSlot> {
  return withWarpSlotLock(slot, () => rollWarpSlotUnlocked(db, slot, opts))
}

/** Stop and remove a WARP slot's container, and drop it from the alive pool. */
export async function stopWarpSlot(db: Database, slot: number): Promise<void> {
  await deactivateWarpSlot(db, slot)
}

/** Stop every WARP container managed by ulcode (in parallel). */
export async function stopAllWarp(db: Database): Promise<void> {
  await Promise.all(Array.from({ length: maxWarpSlots() }, (_, idx) => deactivateWarpSlot(db, idx + 1)))
  db.query("UPDATE proxies SET alive = 0 WHERE source = 'warp'").run()
}

/** Snapshot of every WARP slot (batched async docker inspect). */
export async function warpSlotStatus(db: Database): Promise<WarpSlot[]> {
  const names = Array.from({ length: maxWarpSlots() }, (_, idx) => warpSlotName(idx + 1))
  const states = await inspectContainers(names)
  const out: WarpSlot[] = []
  for (let i = 1; i <= maxWarpSlots(); i++) {
    const container = warpSlotName(i)
    const running = states.get(container)?.running === true
    const row = readWarpSlotRow(db, i)
    out.push({
      slot: i,
      container,
      exitIp: row?.exit_ip ?? null,
      status: running ? "running" : "stopped",
      message: running ? `proxy http://${container}:${WARP_PORT}` : null,
    })
  }
  return out
}

// A single in-flight ensure, so concurrent callers do not race each other.
let ensureInFlight: Promise<WarpSlot[]> | null = null

/**
 * Ensure at least `count` WARP tunnels are running and verified. Reuses already-running
 * slots first, then rolls new ones (each roll chat-probes the fresh IPv6).
 */
export async function ensureWarpTunnels(db: Database, count = 2): Promise<WarpSlot[]> {
  if (ensureInFlight) return ensureInFlight
  ensureInFlight = (async () => {
    if (!existsSync(wireproxyBin()) || !existsSync(wireproxyConf())) return []
    const running: WarpSlot[] = []
    for (let i = 1; i <= maxWarpSlots(); i++) {
      const container = warpSlotName(i)
      if (!(await containerRunning(container))) continue
      const row = readWarpSlotRow(db, i)
      const proxy = db.query("SELECT * FROM proxies WHERE ip = ? AND port = ?").get(container, WARP_PORT) as ProxyRow | null
      if (!proxy) registerWarpSlot(db, i, row?.exit_ip ?? null)
      else if (proxy.alive !== 1) markProxy(db, proxy.id, true, 40)
      running.push({
        slot: i,
        container,
        exitIp: row?.exit_ip ?? null,
        status: "running",
        message: `proxy http://${container}:${WARP_PORT}`,
      })
    }
    if (running.length >= count) return running
    for (let i = 1; i <= maxWarpSlots() && running.length < count; i++) {
      if (await containerRunning(warpSlotName(i))) continue
      const s = await rollWarpSlot(db, i)
      if (s.status === "running") running.push(s)
    }
    return running
  })()
  try {
    return await ensureInFlight
  } finally {
    ensureInFlight = null
  }
}

/**
 * Proactively roll any running WARP slot whose IPv6 is burned or quota-stamped onto a new
 * session, so the pool always holds fresh buckets before a client request lands.
 */
export async function refreshBurnedWarp(db: Database): Promise<WarpSlot[]> {
  const now = Date.now()
  const refreshed: WarpSlot[] = []
  for (let i = 1; i <= maxWarpSlots(); i++) {
    const container = warpSlotName(i)
    if (!(await containerRunning(container))) continue
    const exitIp = readWarpSlotRow(db, i)?.exit_ip ?? null
    const row = db.query("SELECT * FROM proxies WHERE ip = ? AND port = ?").get(container, WARP_PORT) as ProxyRow | null
    const quotaDrained = row !== null && row.quota_until !== null && row.quota_until > now
    const ipBurned = exitIp !== null && isExitIpBurned(db, exitIp)
    if (!quotaDrained && !ipBurned) continue
    log(`slot ${i}: exit ${exitIp ?? "?"} is drained — rolling a new WARP session`)
    const s = await rollWarpSlot(db, i, { avoidExitIp: exitIp ?? undefined })
    if (s.status === "running") refreshed.push(s)
  }
  return refreshed
}

/** Slot number encoded in a WARP container name (ulcode-warp-3 -> 3). */
function warpSlotOf(container: string): number {
  const m = /^ulcode-warp-(\d+)$/.exec(container)
  return m ? Number(m[1]) : 0
}

/** Pick a fresh WARP exit (not in `exclude`, not quota-stamped, not burned). */
export function pickWarpExit(db: Database, exclude?: Set<string>, freshOnly = false): ProxyRow | null {
  const now = Date.now()
  const warp = listProxies(db, true, 500).filter((p) => p.source === "warp")
  if (warp.length === 0) return null
  // Preload slot exit IPs and active burns once instead of querying per candidate (N+1).
  const slotExits = new Map<number, string | null>()
  for (const r of db.query("SELECT slot, exit_ip FROM warp_slots").all() as { slot: number; exit_ip: string | null }[]) {
    slotExits.set(r.slot, r.exit_ip)
  }
  const burned = new Set(
    (db.query("SELECT ip FROM burned_ips WHERE until > ?").all(now) as { ip: string }[]).map((r) => r.ip),
  )
  const isFresh = (p: ProxyRow) => {
    if (p.quota_until !== null && p.quota_until > now) return false
    const exitIp = slotExits.get(warpSlotOf(p.ip)) ?? null
    if (exitIp && burned.has(exitIp)) return false
    return true
  }
  const usable = freshOnly ? warp.filter(isFresh) : warp
  for (const p of usable) if (!exclude?.has(exitIdentity(db, p))) return p
  return null
}

/** Record a 429 on a WARP exit against its real egress IPv6 (not the container name). */
export function burnWarpExit(db: Database, exitRow: ProxyRow, retryAfterSec?: number | null): void {
  if (exitRow.source !== "warp") return
  const exitIp = readWarpSlotRow(db, warpSlotOf(exitRow.ip))?.exit_ip
  if (exitIp) {
    burnExitIp(db, exitIp, retryAfterSec)
    log(`${exitRow.ip}: exit ${exitIp} hit free-tier limit — burned for ${Math.round(retryAfterSec ?? 3600)}s`)
  }
}

/**
 * Acquire a fresh WARP exit for a request: prefer a running slot whose IPv6 is still fresh,
 * otherwise roll a slot (restart its tunnel = new IPv6) until the gateway answers 200.
 * Returns null only when WARP is unavailable (caller falls back to the VPN pool).
 */
export async function rotateWarpExit(
  db: Database,
  exclude: Set<string>,
): Promise<{ ok: boolean; proxy: ProxyRow | null; message: string }> {
  if (!warpPoolEnabled()) return { ok: false, proxy: null, message: "WARP pool disabled (ULCODE_WARP_POOL=0)" }
  const fresh = pickWarpExit(db, exclude, true)
  if (fresh) {
    const rotation = applyExit(db, fresh)
    return { ok: true, proxy: fresh, message: `WARP exit ${fresh.ip} (epoch ${rotation.epoch.slice(0, 8)})` }
  }
  // No fresh WARP slot: roll one (or start the first).
  const warp = listProxies(db, true, 500).filter((p) => p.source === "warp")
  let slot = 1
  const victim = warp.find((p) => !exclude.has(exitIdentity(db, p))) ?? warp[0] ?? null
  if (victim) slot = warpSlotOf(victim.ip)
  const s = await rollWarpSlot(db, slot, { avoidExitIp: readWarpSlotRow(db, slot)?.exit_ip ?? undefined })
  if (s.status === "running") {
    const row = db.query("SELECT * FROM proxies WHERE ip = ? AND port = ?").get(s.container, WARP_PORT) as ProxyRow | null
    if (row) {
      const rotation = applyExit(db, row)
      return { ok: true, proxy: row, message: `rolled WARP ${s.container} -> ${s.exitIp ?? "?"} (epoch ${rotation.epoch.slice(0, 8)})` }
    }
  }
  return { ok: false, proxy: null, message: s.message ?? "no WARP exit available" }
}
