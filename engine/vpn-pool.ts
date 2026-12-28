/**
 * ulcode/engine/vpn-pool.ts — residential exit IPs from real OpenVPN tunnels.
 *
 * Public proxy lists are burned: the gateway 429s them even on the first request. The
 * reliable clean exits are real VPN tunnels. We already have a pool of verified VPN Gate
 * Japan `.ovpn` configs in the project-local `ovpn/` directory; each one runs inside its own
 * gluetun container attached to the same Docker network as the egress worker, so the
 * worker can use `http://<container>:28888` as an HTTP proxy.
 *
 * Measured behaviour of the gateway's free-tier bucket (2026-12):
 *   - The bucket is keyed to the exit IP, not the session id: one IP answers ~39 chat
 *     requests, then 429 `FreeUsageLimitError` with a ~1h `retry-after`.
 *   - A fresh residential IP (VPN Gate JP) answers 200 immediately, so rotating to a fresh
 *     tunnel is the bypass.
 *
 * Each running tunnel is registered in the `proxies` table with `source = 'vpn-ovpn'`,
 * `protocol = 'gluetun'`, `ip = <container name>`, `port = 28888`. The rotator treats it
 * like any other exit, and the egress worker resolves the container name over Docker DNS.
 */
import { existsSync, readdirSync } from "node:fs"
import { isIP } from "node:net"
import { join } from "node:path"
import { burnExitIp, cachedConfigExit, isExitIpBurned, listProxies, markProxy, rememberConfigExit, upsertProxy, type ProxyRow } from "../db.ts"
import { applyExit, exitIdentity, rotate } from "./rotator.ts"
import { GATEWAY_CHAT, probeModelId } from "./models.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import { AUTO_OVPN_DIR, replenishOvpnConfigs } from "./vpn-gate.ts"
import { egressAuthHeaders, EgressWorkerError } from "./egress-client.ts"
import { projectPath } from "../paths.ts"
import { docker, inspectContainers } from "./docker.ts"
import type { Database } from "bun:sqlite"

/** Directory holding verified `.ovpn` configs (project-local `ovpn/` by default). */
function ovpnDirPath(): string {
  return projectPath("ULCODE_OVPN_DIR", "ovpn")
}
/** Docker network shared with the egress worker — container names resolve over DNS. */
function dockerNetwork(): string {
  return process.env["ULCODE_DOCKER_NETWORK"] ?? "ulcode_ulcode-net"
}
function gluetunImage(): string {
  return process.env["ULCODE_GLUETUN_IMAGE"] ?? "qmcgaw/gluetun:latest"
}
/** Internal gluetun HTTP proxy port (same inside every container). */
const GLUETUN_PORT = 28888
/** Container name prefix; the suffix is the slot number (ulcode-vpn-1 …). */
const NAME_PREFIX = "ulcode-vpn-"
/** How many tunnels may run at once (one per fresh exit IP). */
export function maxSlots(): number {
  return Math.max(1, Math.floor(Number(process.env["ULCODE_VPN_SLOTS"] ?? 4) || 4))
}
export const MAX_SLOTS = 4
/** Public egress check URL used to read the exit IP once the tunnel is up. */
function ipCheckUrl(): string {
  return process.env["ULCODE_IP_CHECK"] ?? "https://api.ipify.org"
}
const CONNECT_TIMEOUT_MS = 30_000

export interface VpnSlot {
  slot: number
  container: string
  config: string
  /** Exit IP observed through the tunnel once it came up, if known. */
  exitIp: string | null
  status: "running" | "stopped" | "starting" | "error"
  message: string | null
}

function log(msg: string): void {
  console.log(`[ulcode] vpn: ${msg}`)
}

function vpnPoolEnabled(): boolean {
  return (process.env["ULCODE_VPN_POOL"] ?? "1") !== "0"
}

/** Container name for a slot number. */
export function slotName(slot: number): string {
  return `${NAME_PREFIX}${slot}`
}

/** List the `.ovpn` configs available to run, sorted deterministically. */
export function listOvpnConfigs(): string[] {
  // Auto-replenished VPN Gate configs come first: they are the freshest servers, while the
  // static pool's exit IPs are the ones most likely to be burned already.
  const dirs = [AUTO_OVPN_DIR, ovpnDirPath()]
  const out: string[] = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".ovpn")).sort()) out.push(join(dir, f))
  }
  return out
}

/** A slot is usable only when its container runs and its tunnel reports healthy (a missing
 * healthcheck is NOT treated as healthy — gluetun without one could be a dead tunnel). */
async function containerUsable(name: string): Promise<boolean> {
  const state = (await inspectContainers([name])).get(name)
  return state?.running === true && state.health === "healthy"
}

/** Read the exit IP through a running container's HTTP proxy, via the egress worker. */
export async function probeExitIp(container: string): Promise<string | null> {
  const egressUrl = process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090"
  try {
    const res = await fetch(`${egressUrl}/fetch`, {
      method: "POST",
      headers: egressAuthHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        url: ipCheckUrl(),
        method: "GET",
        proxy: `http://${container}:${GLUETUN_PORT}`,
        timeoutMs: 8_000,
        raw: true,
      }),
      signal: AbortSignal.timeout(15_000),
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
      return null
    }
    const text = (await res.text()).trim()
    return isIP(text) !== 0 ? text : null
  } catch (err) {
    if (err instanceof EgressWorkerError) throw err
    return null
  }
}

// ---- slot state (persisted in SQLite so restarts know which config each slot runs) ----

function readSlotRow(db: Database, slot: number): { slot: number; config: string; exit_ip: string | null } | null {
  return (db.query("SELECT slot, config, exit_ip FROM vpn_slots WHERE slot = ?").get(slot) as
    | { slot: number; config: string; exit_ip: string | null }
    | null) ?? null
}

function writeSlotRow(db: Database, slot: number, config: string, exitIp: string | null): void {
  db.query(
    `INSERT INTO vpn_slots (slot, config, exit_ip, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(slot) DO UPDATE SET config = excluded.config, exit_ip = excluded.exit_ip, updated_at = datetime('now')`,
  ).run(slot, config, exitIp)
}

/**
 * Register (or refresh) a running tunnel in the proxies table so the rotator can pick it.
 * A freshly started tunnel is a fresh exit IP, so any quota stamp on the slot is cleared.
 */
export function registerSlot(db: Database, slot: number, config: string, exitIp: string | null): ProxyRow | null {
  const container = slotName(slot)
  const id = upsertProxy(db, {
    ip: container,
    port: GLUETUN_PORT,
    source: "vpn-ovpn",
    protocol: "gluetun",
  })
  markProxy(db, id, true, 40)
  db.query("UPDATE proxies SET quota_until = NULL WHERE id = ?").run(id)
  writeSlotRow(db, slot, config, exitIp)
  return (db.query("SELECT * FROM proxies WHERE id = ?").get(id) as ProxyRow | null) ?? null
}

/** Register a running tunnel and promote it to the live exit (bumps epoch/rotation state). */
export function activateTunnel(db: Database, slot: VpnSlot): ProxyRow | null {
  const row = registerSlot(db, slot.slot, slot.config, slot.exitIp)
  if (!row) return null
  applyExit(db, row)
  return row
}

// ---- burned exit IPs ----

/** Exit IPs currently inside their quota window (so a new tunnel must avoid them). */
function quotaExhaustedExitIps(db: Database): Set<string> {
  const now = Date.now()
  const rows = db
    .query(
      `SELECT s.exit_ip AS exit_ip FROM vpn_slots s
       JOIN proxies p ON p.ip = ('ulcode-vpn-' || s.slot) AND p.port = ?
       WHERE s.exit_ip IS NOT NULL AND p.quota_until IS NOT NULL AND p.quota_until > ?`,
    )
    .all(GLUETUN_PORT, now) as { exit_ip: string }[]
  const out = new Set(rows.map((r) => r.exit_ip))
  const burned = db.query("SELECT ip FROM burned_ips WHERE until > ?").all(now) as { ip: string }[]
  for (const b of burned) out.add(b.ip)
  return out
}

/**
 * Start (or restart) a gluetun container for `config` in `slot`, wait for the tunnel to
 * answer, and return the observed exit IP. Does NOT register the slot in the pool: the
 * caller chat-probes the route first and registers only verified exits.
 */
async function startSlotWithConfig(slot: number, config: string): Promise<VpnSlot> {
  const container = slotName(slot)
  const state: VpnSlot = { slot, container, config, exitIp: null, status: "starting", message: null }
  if (!existsSync(config)) {
    state.status = "error"
    state.message = `config not found: ${config}`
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
      "--cap-add",
      "NET_ADMIN",
      "--device",
      "/dev/net/tun",
      "-e",
      "VPN_SERVICE_PROVIDER=custom",
      "-e",
      "VPN_TYPE=openvpn",
      "-e",
      "OPENVPN_CUSTOM_CONFIG=/gluetun/custom.conf",
      "-e",
      "OPENVPN_USER=vpn",
      "-e",
      "OPENVPN_PASSWORD=vpn",
      "-e",
      "HTTPPROXY=on",
      "-e",
      `HTTPPROXY_LISTENING_ADDRESS=:${GLUETUN_PORT}`,
      "-e",
      "HTTPPROXY_STEALTH=on",
      "-e",
      "UPDATER_PERIOD=0",
      "-e",
      "VERSION_INFORMATION=off",
      "-e",
      "LOG_LEVEL=error",
      "--restart",
      "no",
      gluetunImage(),
    ],
    30_000,
  )
  if (!create.ok) {
    state.status = "error"
    state.message = create.err.slice(0, 240) || "docker create failed"
    return state
  }
  // Copy the config into the container instead of bind-mounting an app-local path: the app
  // may itself run in Docker, where its filesystem paths differ from the host's.
  const cp = await docker(["cp", config, `${container}:/gluetun/custom.conf`], 30_000)
  if (!cp.ok) {
    state.status = "error"
    state.message = cp.err.slice(0, 240) || "docker cp failed: /gluetun/custom.conf"
    await docker(["rm", "-f", container], 20_000)
    return state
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
    const stateNow = (await inspectContainers([container])).get(container)
    if (stateNow?.running !== true) {
      const logs = await docker(["logs", "--tail", "8", container], 10_000)
      state.status = "error"
      state.message = `container exited: ${(logs.err || logs.out).slice(0, 240)}`
      await docker(["rm", "-f", container], 20_000)
      return state
    }
    let ip: string | null = null
    try {
      ip = await probeExitIp(container)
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
      log(`slot ${slot} (${config.split("/").pop()}) tunnel up, exit ${ip}`)
      return state
    }
    // VPN Gate servers intermittently answer AUTH_FAILED when overloaded (the container stays
    // up with the tunnel down). Bail out early so the caller can retry the same config.
    const tail = await docker(["logs", "--tail", "4", container], 10_000)
    if (/AUTH_FAILED/.test(tail.err + tail.out)) {
      state.status = "error"
      state.message = "AUTH_FAILED (server overloaded)"
      await docker(["rm", "-f", container], 20_000)
      return state
    }
  }
  state.status = "error"
  state.message = "timeout waiting for tunnel"
  await docker(["rm", "-f", container], 20_000)
  return state
}
/**
 * Chat-probe a container's exit with the CLI fingerprint. A fresh residential IP answers 200;
 * a burned IP answers 429 FreeUsageLimitError. This is the "check the new route on a
 * disposable session" step: a tunnel is not trusted until the gateway answers it.
 */
export async function probeExitChat(container: string, db?: Database): Promise<{ status: number; retryAfter: number | null; error?: string }> {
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
        proxy: `http://${container}:${GLUETUN_PORT}`,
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
    await res.body?.cancel().catch(() => {})
    return { status: res.status, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null }
  } catch {
    return { status: 0, retryAfter: null }
  }
}

/**
 * Start `slot` with a config from the pool, skipping configs whose exit IP is still inside a
 * quota window (VPN Gate servers can share an exit IP across different configs). After the
 * tunnel comes up, the exit is chat-probed: only a 200 counts as a fresh route.
 */
export async function startFreshSlot(
  db: Database,
  slot: number,
  opts: { skipConfigs?: Set<string>; avoidExitIp?: string } = {},
): Promise<VpnSlot> {
  return withSlotLock(slot, () => startFreshSlotUnlocked(db, slot, opts))
}

async function startFreshSlotUnlocked(
  db: Database,
  slot: number,
  opts: { skipConfigs?: Set<string>; avoidExitIp?: string } = {},
): Promise<VpnSlot> {
  // Another request already rotated this slot to a different healthy exit while we waited
  // for the slot lock — reuse that tunnel instead of restarting it again.
  if (opts.avoidExitIp) {
    const slotRow = readSlotRow(db, slot)
    if (slotRow?.exit_ip && slotRow.exit_ip !== opts.avoidExitIp && (await containerUsable(slotName(slot)))) {
      return {
        slot,
        container: slotName(slot),
        config: slotRow.config,
        exitIp: slotRow.exit_ip,
        status: "running",
        message: `exit ${slotRow.exit_ip}`,
      }
    }
  }

  const exhausted = quotaExhaustedExitIps(db)
  const skip = new Set(opts.skipConfigs ?? [])
  const cleanup = async () => {
    await docker(["rm", "-f", slotName(slot)], 20_000)
    db.query("UPDATE proxies SET alive = 0 WHERE ip = ? AND port = ?").run(slotName(slot), GLUETUN_PORT)
    db.query("UPDATE vpn_slots SET exit_ip = NULL, updated_at = datetime('now') WHERE slot = ?").run(slot)
  }
  const errorState = (message: string, exitIp: string | null = null): VpnSlot => ({
    slot,
    container: slotName(slot),
    config: "",
    exitIp,
    status: "error",
    message,
  })

  let last: VpnSlot = errorState("no usable config")
  let replenished = false
  let tries = 0
  const MAX_TRIES = 5

  while (tries < MAX_TRIES) {
    // Pick the next config that is neither already tried nor known to exit on a burned IP.
    // Auto-replenished configs sort first (freshest servers), and the cache lets us skip
    // burned ones without paying ~15s for a container start.
    let picked: string | null = null
    for (const candidate of listOvpnConfigs()) {
      if (skip.has(candidate)) continue
      const cached = cachedConfigExit(db, candidate)
      if (cached && (exhausted.has(cached) || isExitIpBurned(db, cached))) {
        skip.add(candidate)
        log(`slot ${slot}: skipping ${candidate.split("/").pop()} (known exit ${cached} is burned)`)
        continue
      }
      picked = candidate
      break
    }

    if (picked === null) {
      // Local config pool exhausted: pull fresh servers from VPN Gate once, then keep going.
      if (replenished) break
      replenished = true
      const rep = await replenishOvpnConfigs(db, { maxNew: 30 })
      log(`slot ${slot}: config pool exhausted — VPN Gate returned ${rep.written} new configs (${rep.fetched} servers)`)
      if (rep.written === 0) break
      continue
    }

    skip.add(picked)
    tries++

    // VPN Gate servers intermittently answer AUTH_FAILED while overloaded; one retry on the
    // same config usually connects.
    last = await startSlotWithConfig(slot, picked)
    if (last.status !== "running" && /AUTH_FAILED|container exited|timeout/.test(last.message ?? "")) {
      last = await startSlotWithConfig(slot, picked)
    }
    if (last.status !== "running" || !last.exitIp) {
      log(`slot ${slot}: ${picked.split("/").pop()} did not connect (${last.message ?? "?"})`)
      continue
    }
    rememberConfigExit(db, picked, last.exitIp)

    // Same burned exit IP behind a different server, or still inside a quota window.
    if (exhausted.has(last.exitIp) || isExitIpBurned(db, last.exitIp)) {
      log(`slot ${slot}: exit ${last.exitIp} already burned — trying next config`)
      last = { ...errorState(`exit ${last.exitIp} is quota-exhausted`, last.exitIp) }
      await cleanup()
      continue
    }

    // The route is only trusted once the gateway answers it (disposable-session probe).
    const probe = await probeExitChat(slotName(slot), db)
    if (probe.status === 200) {
      registerSlot(db, slot, picked, last.exitIp)
      log(`slot ${slot}: exit ${last.exitIp} verified (chat probe 200)`)
      return { ...last, status: "running", message: `exit ${last.exitIp} (chat probe 200)` }
    }
    if (probe.status === 429) {
      burnExitIp(db, last.exitIp, probe.retryAfter)
      last = errorState(`exit ${last.exitIp} refused (429)`, last.exitIp)
      log(`slot ${slot}: exit ${last.exitIp} refused 429 — burned ${probe.retryAfter ?? 3600}s`)
    } else {
      last = errorState(`chat probe failed (HTTP ${probe.status})`, last.exitIp)
      log(`slot ${slot}: exit ${last.exitIp} chat probe failed (HTTP ${probe.status})`)
    }
    await cleanup()
  }

  return last
}

/** Stop and remove a slot's container, and drop it from the alive pool. */
export async function stopSlot(db: Database, slot: number): Promise<void> {
  const container = slotName(slot)
  await docker(["rm", "-f", container], 20_000)
  db.query("UPDATE proxies SET alive = 0 WHERE ip = ? AND port = ?").run(container, GLUETUN_PORT)
  db.query("UPDATE vpn_slots SET exit_ip = NULL, updated_at = datetime('now') WHERE slot = ?").run(slot)
}

/** Snapshot of every slot (batched async docker inspect; no per-slot sync calls). */
export async function slotStatus(db: Database): Promise<VpnSlot[]> {
  const names = Array.from({ length: maxSlots() }, (_, idx) => slotName(idx + 1))
  const states = await inspectContainers(names)
  const out: VpnSlot[] = []
  for (let i = 1; i <= maxSlots(); i++) {
    const container = slotName(i)
    const st = states.get(container)
    const running = st?.running === true
    const usable = running && st?.health === "healthy"
    const slotRow = readSlotRow(db, i)
    out.push({
      slot: i,
      container,
      config: slotRow?.config ?? "",
      exitIp: slotRow?.exit_ip ?? null,
      status: usable ? "running" : running ? "error" : "stopped",
      message: usable
        ? `proxy http://${container}:${GLUETUN_PORT}`
        : running
          ? "tunnel unhealthy (AUTH_FAILED / connecting)"
          : null,
    })
  }
  return out
}

// ---- per-slot async locks ----
// Two concurrent /v1 requests can both hit 429 and both try to restart the same slot. A
// per-slot promise chain serializes container restarts so they never `docker rm -f` a
// tunnel another request just brought up.
const slotLocks = new Map<number, Promise<unknown>>()

function withSlotLock<T>(slot: number, fn: () => Promise<T>): Promise<T> {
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

// A single in-flight ensure, so concurrent callers (server boot, autopilot, /v1) do not
// race each other starting containers in the same slot.
let ensureInFlight: Promise<VpnSlot[]> | null = null

/**
 * Ensure at least `count` tunnels are running from the config pool. Reuses already-running
 * slots first, then starts new ones with unused configs.
 */
export async function ensureTunnels(db: Database, count = 2): Promise<VpnSlot[]> {
  if (ensureInFlight) return ensureInFlight
  ensureInFlight = (async () => {
    const configs = listOvpnConfigs()
    if (configs.length === 0) return []
    const running: VpnSlot[] = []
    const usedConfigs = new Set<string>()
    for (let i = 1; i <= maxSlots(); i++) {
      const container = slotName(i)
      if (!(await containerUsable(container))) continue
      const slotRow = readSlotRow(db, i)
      // Never fabricate/overwrite a running slot's config when its DB row is missing.
      const config = slotRow?.config ?? ""
      if (config) usedConfigs.add(config)
      const row = db.query("SELECT * FROM proxies WHERE ip = ? AND port = ?").get(container, GLUETUN_PORT) as ProxyRow | null
      if (!row) registerSlot(db, i, config, slotRow?.exit_ip ?? null)
      else if (row.alive !== 1) markProxy(db, row.id, true, 40)
      running.push({
        slot: i,
        container,
        config,
        exitIp: slotRow?.exit_ip ?? null,
        status: "running",
        message: `proxy http://${container}:${GLUETUN_PORT}`,
      })
    }
    if (running.length >= count) return running
    for (let i = 1; i <= maxSlots() && running.length < count; i++) {
      if (await containerUsable(slotName(i))) continue
      const s = await startFreshSlot(db, i, { skipConfigs: usedConfigs })
      if (s.status === "running") {
        running.push(s)
        if (s.config) usedConfigs.add(s.config)
      }
    }
    return running
  })()
  try {
    return await ensureInFlight
  } finally {
    ensureInFlight = null
  }
}

/** Stop every tunnel container managed by ulcode (in parallel). */
export async function stopAllTunnels(db: Database): Promise<void> {
  await Promise.all(Array.from({ length: maxSlots() }, (_, idx) => stopSlot(db, idx + 1)))
  db.query("UPDATE proxies SET alive = 0 WHERE source = 'vpn-ovpn'").run()
}

/**
 * Proactively rotate any healthy tunnel whose exit IP is burned (or quota-stamped) onto a
 * fresh .ovpn config, so the pool always holds fresh buckets before a client request lands.
 * Returns the slots that were refreshed.
 */
export async function refreshBurnedTunnels(db: Database): Promise<VpnSlot[]> {
  const now = Date.now()
  const refreshed: VpnSlot[] = []
  for (let i = 1; i <= maxSlots(); i++) {
    const container = slotName(i)
    if (!(await containerUsable(container))) continue
    const slotRow = readSlotRow(db, i)
    const exitIp = slotRow?.exit_ip ?? null
    const row = db.query("SELECT * FROM proxies WHERE ip = ? AND port = ?").get(container, GLUETUN_PORT) as ProxyRow | null
    const quotaDrained = row !== null && row.quota_until !== null && row.quota_until > now
    const ipBurned = exitIp !== null && isExitIpBurned(db, exitIp)
    if (!quotaDrained && !ipBurned) continue
    log(`slot ${i}: exit ${exitIp ?? "?"} is drained — refreshing on a new config`)
    const s = await rotateTunnel(db, row, { avoidExitIp: exitIp ?? undefined, slot: i })
    if (s && s.status === "running") refreshed.push(s)
  }
  return refreshed
}

/** Slot number encoded in a tunnel container name (ulcode-vpn-3 -> 3). */
function slotOf(container: string): number {
  const m = /^ulcode-vpn-(\d+)$/.exec(container)
  return m ? Number(m[1]) : 0
}

/** Pick a VPN exit that is not in `exclude`; when `freshOnly`, skip quota-stamped ones. */
export function pickVpnExit(db: Database, exclude?: Set<string>, freshOnly = false): ProxyRow | null {
  const now = Date.now()
  const vpn = listProxies(db, true, 500).filter((p) => p.source === "vpn-ovpn")
  if (vpn.length === 0) return null
  const slotExits = new Map<number, string | null>()
  for (const r of db.query("SELECT slot, exit_ip FROM vpn_slots").all() as { slot: number; exit_ip: string | null }[]) {
    slotExits.set(r.slot, r.exit_ip)
  }
  const burned = new Set(
    (db.query("SELECT ip FROM burned_ips WHERE until > ?").all(now) as { ip: string }[]).map((r) => r.ip),
  )
  const isFresh = (p: ProxyRow) => {
    if (p.quota_until !== null && p.quota_until > now) return false
    const exitIp = slotExits.get(slotOf(p.ip)) ?? null
    if (exitIp && burned.has(exitIp)) return false
    return true
  }
  const usable = freshOnly ? vpn.filter(isFresh) : vpn
  for (const p of usable) if (!exclude?.has(exitIdentity(db, p))) return p
  return null
}

/**
 * Record a 429 on a VPN exit against its real exit IP (not the container name), so the same
 * residential IP is never retried from another config while its bucket is drained.
 */
export function burnVpnExit(db: Database, exitRow: ProxyRow, retryAfterSec?: number | null): void {
  if (exitRow.source !== "vpn-ovpn") return
  const slotRow = db.query("SELECT exit_ip FROM vpn_slots WHERE slot = ?").get(slotOf(exitRow.ip)) as
    | { exit_ip: string | null }
    | null
  if (slotRow?.exit_ip) {
    burnExitIp(db, slotRow.exit_ip, retryAfterSec)
    log(`${exitRow.ip}: exit ${slotRow.exit_ip} hit free-tier limit — burned for ${Math.round(retryAfterSec ?? 3600)}s`)
  }
}

/**
 * Acquire the next exit for a request: a fresh VPN tunnel if one is available, otherwise
 * restart a limited tunnel on a new .ovpn config (new residential IP), and only when no
 * tunnel exists at all fall back to the scraped public proxy pool (which the gateway has
 * burned). Updates rotation_state so the live exit is the one returned.
 */
export async function rotateExit(
  db: Database,
  exclude: Set<string>,
): Promise<{ ok: boolean; proxy: ProxyRow | null; message: string }> {
  if (!vpnPoolEnabled()) {
    // Pool disabled: never start/roll VPN containers on-demand; fall back to public proxies.
    const r = rotate(db, exclude)
    return { ok: r.ok, proxy: r.proxy, message: r.message }
  }
  // 1. A running VPN tunnel whose bucket is still fresh.
  const fresh = pickVpnExit(db, exclude, true)
  if (fresh) {
    const rotation = applyExit(db, fresh)
    return { ok: true, proxy: fresh, message: `VPN exit ${fresh.ip} (epoch ${rotation.epoch.slice(0, 8)})` }
  }
  // 2. Every running tunnel is quota-stamped (or excluded): restart one on the next config.
  const aliveVpn = listProxies(db, true, 500).filter((p) => p.source === "vpn-ovpn")
  const victim = aliveVpn.find((p) => !exclude.has(exitIdentity(db, p))) ?? aliveVpn[0] ?? null
  if (victim) {
    const victimExit = readSlotRow(db, slotOf(victim.ip))?.exit_ip ?? null
    const slot = await rotateTunnel(db, victim, { avoidExitIp: victimExit ?? undefined })
    if (slot && slot.status === "running") {
      const row = db
        .query("SELECT * FROM proxies WHERE ip = ? AND port = ?")
        .get(slot.container, GLUETUN_PORT) as ProxyRow | null
      if (row) {
        const rotation = applyExit(db, row)
        return {
          ok: true,
          proxy: row,
          message: `rotated tunnel ${slot.container} -> ${slot.exitIp ?? "?"} (epoch ${rotation.epoch.slice(0, 8)})`,
        }
      }
    }
  }
  // 3. No tunnel running yet: bring one up.
  if (aliveVpn.length === 0) {
    const slots = await ensureTunnels(db, 1)
    const up = slots.find((s) => s.status === "running")
    if (up) {
      const row = db
        .query("SELECT * FROM proxies WHERE ip = ? AND port = ?")
        .get(up.container, GLUETUN_PORT) as ProxyRow | null
      if (row) {
        const rotation = applyExit(db, row)
        return { ok: true, proxy: row, message: `started tunnel ${up.container} -> ${up.exitIp ?? "?"} (epoch ${rotation.epoch.slice(0, 8)})` }
      }
    }
  }
  // 4. Last resort: the scraped public pool.
  const r = rotate(db, exclude)
  return { ok: r.ok, proxy: r.proxy, message: r.message }
}

/**
 * Rotate a limited tunnel: restart its slot with the next unused config so the pool gains a
 * fresh exit IP. Returns the new slot state (or null when no config is available).
 *
 * `avoidExitIp` guards against two concurrent requests restarting the same slot twice: when
 * the slot already moved off that exit IP (another request rotated it) and is healthy, the
 * current tunnel is returned instead of restarting again.
 */
export async function rotateTunnel(
  db: Database,
  current: ProxyRow | null,
  opts: { avoidExitIp?: string; slot?: number } = {},
): Promise<VpnSlot | null> {
  const configs = listOvpnConfigs()
  if (configs.length === 0) return null
  // Which configs are in use by the other alive slots?
  const used = new Set<string>()
  for (let i = 1; i <= maxSlots(); i++) {
    if (slotName(i) === current?.ip) continue
    const row = readSlotRow(db, i)
    if (row && (await containerUsable(slotName(i)))) used.add(row.config)
  }
  let slot = opts.slot ?? 1
  if (current) {
    const m = /^ulcode-vpn-(\d+)$/.exec(current.ip)
    if (m) slot = Number(m[1])
  }
  // Avoid the config this slot was just running (it is the one that got limited).
  const prev = readSlotRow(db, slot)?.config
  if (prev) used.add(prev)
  return startFreshSlot(db, slot, { skipConfigs: used, avoidExitIp: opts.avoidExitIp })
}

/** Ensure the ovpn directory exists; used by the route to surface a helpful error. */
export function ovpnDir(): string {
  return ovpnDirPath()
}
