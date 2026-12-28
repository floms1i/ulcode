/**
 * ulcode/engine/autopilot.ts — the hands-off logic the user asked for.
 *
 * Two responsibilities:
 *  1. A background loop that keeps the exit pool healthy on its own: scrape fresh exits when
 *     the pool runs low, validate liveness/latency, and rotate the live exit away from a dead
 *     one. Started once at boot; runs every intervalMs.
 *  2. `smartChat` — a single request that attaches a vault API key, sends through the live
 *     exit, and on a free-tier limit refusal automatically marks the exit dead, rotates to a
 *     fresh IP, switches to the next unlocked key, and retries. The caller only supplies the
 *     model; everything else (IP, key, session) rotates underneath.
 */
import { scrape } from "./scraper.ts"
import { validateAll, proxyUrl } from "./validator.ts"
import { currentExit, exitIdentity } from "./rotator.ts"
import { burnVpnExit, ensureTunnels, listOvpnConfigs, refreshBurnedTunnels, rotateExit } from "./vpn-pool.ts"
import { burnWarpExit, ensureWarpTunnels, refreshBurnedWarp, rotateWarpExit } from "./warp-pool.ts"
import { replenishOvpnConfigs } from "./vpn-gate.ts"
import { egress } from "./egress-client.ts"
import { GATEWAY_CHAT } from "./models.ts"
import { classify } from "./quota-test.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import { pickKey, secret } from "./apikey-vault.ts"
import { cachedConfigExit, clearProxyQuota, isExitIpBurned, listProxies, markProxyHostDead, markProxyQuota, getRotation } from "../db.ts"
import { debugLog } from "./log.ts"
import type { Database } from "bun:sqlite"

/** Minimum alive exits before the loop scrapes more; below this the pool is considered thin. */
const MIN_ALIVE = 5
/** Default cadence for the background health cycle. */
const DEFAULT_INTERVAL_MS = 5 * 60_000
/** Never allow a tight loop from a bad intervalMs (0/negative/NaN). */
const MIN_INTERVAL_MS = 10_000
const MAX_INTERVAL_MS = 24 * 60 * 60_000

/** Clamp an untrusted interval value into a safe positive range. */
export function clampIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_INTERVAL_MS
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Math.floor(value)))
}

function warpPoolEnabled(): boolean {
  return (process.env["ULCODE_WARP_POOL"] ?? "1") !== "0"
}

function vpnPoolEnabled(): boolean {
  return (process.env["ULCODE_VPN_POOL"] ?? "1") !== "0"
}

export interface AutoPilotState {
  running: boolean
  startedAt: string | null
  intervalMs: number
  cycles: number
  lastCycleAt: string | null
  lastScrape: { discovered: number; inserted: number } | null
  lastValidate: { validated: number; dead: number } | null
  lastRotation: string | null
  lastError: string | null
}

const state: AutoPilotState = {
  running: false,
  startedAt: null,
  intervalMs: DEFAULT_INTERVAL_MS,
  cycles: 0,
  lastCycleAt: null,
  lastScrape: null,
  lastValidate: null,
  lastRotation: null,
  lastError: null,
}

let timer: ReturnType<typeof setInterval> | null = null
let cycleInFlight: Promise<AutoPilotState> | null = null

/** Snapshot of the autopilot state for the dashboard. */
export function autopilotStatus(): AutoPilotState {
  return { ...state }
}

/**
 * Start the background health loop. Runs one cycle immediately, then every intervalMs.
 * Idempotent: calling it again while running is a no-op that returns the current state.
 */
export function startAutoPilot(db: Database, options: { intervalMs?: number } = {}): AutoPilotState {
  if (state.running) return { ...state }
  state.running = true
  state.startedAt = new Date().toISOString()
  state.intervalMs = clampIntervalMs(options.intervalMs)
  void runCycle(db)
  timer = setInterval(() => void runCycle(db), state.intervalMs)
  return { ...state }
}

/** Stop the background loop (the pool stays as-is; manual endpoints still work). */
export function stopAutoPilot(): AutoPilotState {
  if (timer) clearInterval(timer)
  timer = null
  state.running = false
  return { ...state }
}

/**
 * One health cycle: top up the pool by scraping when thin, validate liveness, and rotate the
 * live exit off a dead one. Safe to call manually from the dashboard too.
 */
export async function runCycle(db: Database): Promise<AutoPilotState> {
  if (cycleInFlight) return cycleInFlight
  cycleInFlight = runCycleUnlocked(db)
  try {
    return await cycleInFlight
  } finally {
    cycleInFlight = null
  }
}

async function runCycleUnlocked(db: Database): Promise<AutoPilotState> {
  state.cycles++
  state.lastCycleAt = new Date().toISOString()
  try {
    // Keep the WARP pool alive first: each WireGuard session gets a fresh egress IPv6 and a
    // fresh free-tier bucket, so this is the primary unlimited exit source. Roll any slot
    // whose IPv6 is already drained. Respect ULCODE_WARP_POOL=0 even after boot.
    if (warpPoolEnabled()) {
      const warpCount = Math.max(1, Math.floor(Number(process.env["ULCODE_WARP_SLOTS"] ?? 2) || 2))
      const warpSlots = await ensureWarpTunnels(db, warpCount)
      if (warpSlots.length > 0) {
        state.lastRotation = `warp: ${warpSlots.map((s) => `${s.container}=${s.exitIp ?? "?"}`).join(", ")}`
      }
      const warpRefreshed = await refreshBurnedWarp(db)
      if (warpRefreshed.length > 0) {
        state.lastRotation = `warp refreshed: ${warpRefreshed.map((s) => `${s.container}->${s.exitIp ?? "?"}`).join(", ")}`
      }
    }

    // Keep the residential VPN tunnel pool alive as a secondary exit source (and fallback
    // when WARP is unavailable). Respect ULCODE_VPN_POOL=0 for both replenish and tunnels.
    if (vpnPoolEnabled()) {
      // Replenish the .ovpn config pool from VPN Gate when usable configs run low: burned
      // configs stay on disk but must not count as fresh capacity.
      const usableConfigs = listOvpnConfigs().filter((c) => {
        const cached = cachedConfigExit(db, c)
        return !(cached && isExitIpBurned(db, cached))
      }).length
      if (usableConfigs < 40) {
        const rep = await replenishOvpnConfigs(db, { maxNew: 30 })
        if (rep.written > 0) state.lastRotation = `vpn configs: +${rep.written} from VPN Gate (${rep.fetched} servers)`
        if (rep.error) console.warn(`[ulcode] vpn-gate replenish: ${rep.error}`)
      }

      const vpnCount = Math.max(1, Math.floor(Number(process.env["ULCODE_VPN_SLOTS"] ?? 2) || 2))
      const slots = await ensureTunnels(db, vpnCount)
      if (slots.length > 0) state.lastRotation = `vpn tunnels: ${slots.map((s) => `${s.container}=${s.exitIp ?? "?"}`).join(", ")}`
      const refreshed = await refreshBurnedTunnels(db)
      if (refreshed.length > 0) {
        state.lastRotation = `vpn refreshed: ${refreshed.map((s) => `${s.container}->${s.exitIp ?? "?"}`).join(", ")}`
      }
    }

    const alive = listProxies(db, true, 1000)
    if (alive.length < MIN_ALIVE) {
      const s = await scrape(db)
      state.lastScrape = { discovered: s.discovered, inserted: s.inserted }
    }
    const v = await validateAll(db, { onlyAlive: false })
    state.lastValidate = { validated: v.validated, dead: v.dead }

    // Auto-rotate away from a dead or missing exit so the live egress is always usable.
    const cur = currentExit(db)
    if (cur === null || cur.alive !== 1) {
      const r = await rotateExit(db, new Set())
      if (r.ok) state.lastRotation = r.message
    }
    state.lastError = null
  } catch (err) {
    state.lastError = err instanceof Error ? err.message : String(err)
  }
  return { ...state }
}

export interface SmartChatOptions {
  model: string
  provider?: string
  /** Override the vault key with an explicit secret for this one call. */
  apiKey?: string
  maxAttempts?: number
  prompt?: string
}

export interface SmartChatResult {
  ok: boolean
  model: string
  attempts: number
  rotations: number
  status: number
  exitIp: string | null
  keyId: number | null
  keysTried: number
  state: string
  detail: string
  body?: string
  error?: string
}

/**
 * Send one gateway chat completion with automatic IP + key rotation on a free-tier limit.
 * Returns as soon as a call succeeds (200) or when no further rotation can help.
 */
export async function smartChat(db: Database, opts: SmartChatOptions): Promise<SmartChatResult> {
  const provider = opts.provider ?? "opencode"
  const rawMax = opts.maxAttempts ?? 5
  const maxAttempts = Math.max(1, Math.min(10, Number.isFinite(rawMax) ? Math.floor(rawMax) : 5))
  // A model disabled in the dashboard is not routable.
  const modelRow = db
    .query(
      `SELECT enabled FROM models WHERE provider_id = ? AND (model_id = ? OR model_id = ?) LIMIT 1`,
    )
    .get(provider, opts.model, opts.model.replace(/^[^/]+\//, "")) as { enabled: number } | undefined
  if (modelRow?.enabled === 0) {
    return {
      ok: false,
      model: opts.model,
      attempts: 0,
      rotations: 0,
      status: 0,
      exitIp: null,
      keyId: null,
      keysTried: 0,
      state: "disabled",
      detail: `model ${opts.model} is disabled`,
      error: `Model ${opts.model} is disabled in the catalog.`,
    }
  }
  const usedKeys = new Set<number>()
  /** Hosts (ip:port) already tried this request — rotation avoids them while the pool lasts. */
  const triedExits = new Set<string>()
  let rotations = 0
  let last: SmartChatResult | null = null

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // 1. Secure a live exit not tried yet this request; rotate off missing/dead/tried ones.
    // Prefer rolling a WARP session (unlimited fresh IPv6s), then a fresh VPN tunnel.
    let exit = currentExit(db)
    if (exit === null || exit.alive !== 1 || triedExits.has(exitIdentity(db, exit))) {
      let r = await rotateWarpExit(db, triedExits)
      if (!r.ok || r.proxy === null) {
        const v = await rotateExit(db, triedExits)
        r = { ok: v.ok, proxy: v.proxy, message: v.message }
      }
      if (!r.ok || r.proxy === null) {
        return {
          ok: false,
          model: opts.model,
          attempts: attempt,
          rotations,
          status: 0,
          exitIp: null,
          keyId: null,
          keysTried: usedKeys.size,
          state: "no-exit",
          detail: r.message,
          error: "No alive exits. Let the autopilot scrape/validate, or POST /api/ip/scrape.",
        }
      }
      exit = r.proxy
      rotations++
    }

    // 2. Pick a vault key (skipping ones already tried), recover its secret. An explicit
    // per-call apiKey override replaces the vault entirely: no vault key is selected,
    // reported, or consumed when the explicit key fails.
    const key = opts.apiKey ? null : pickKey(db, provider, usedKeys)
    const keySecret = opts.apiKey ?? (key ? secret(db, key.id) : null)
    const sessionId = mintSessionId()
    debugLog(
      `[ulcode] smartChat attempt ${attempt}: provider=${provider} key=${key ? key.id : "none"} sid=${sessionId.slice(0, 18)} usedKeys=[${[...usedKeys]}]`,
    )
    // CLI fingerprint: well-formed session id + CLI user-agent. The gateway only grants a
    // free-tier session bucket to requests that look like the real OpenCode CLI.
    const headers = harnessHeaders(sessionId, { "Content-Type": "application/json" })
    headers["Authorization"] = `Bearer ${keySecret ?? "public"}`

    // 3. Send through the live exit via the egress layer. Free tier requires stream:true,
    // so the probe body is dressed as a CLI call (stream + tools + harness system tail).
    const res = await egress({
      url: GATEWAY_CHAT,
      method: "POST",
      proxy: proxyUrl(exit),
      headers,
      body: JSON.stringify(
        dressRequestBody({
          model: opts.model,
          messages: [{ role: "user", content: opts.prompt ?? "ping" }],
          max_tokens: 1,
        }),
      ),
      timeoutMs: 15_000,
    })

    // Worker auth/config error: not the exit's fault — report without poisoning the pool.
    if (res.error?.startsWith("egress worker error")) {
      return {
        ok: false,
        model: opts.model,
        attempts: attempt,
        rotations,
        status: res.status,
        exitIp: exit.ip,
        keyId: key?.id ?? null,
        keysTried: usedKeys.size,
        state: "error",
        detail: res.error,
        error: res.error,
      }
    }
    // Transport-level failure (proxy dead/unreachable/timeout): this exit is useless right
    // now. Mark it dead, rotate to a fresh one, and retry — this is the core auto-bypass.
    if (!res.ok && (res.status === 502 || res.status === 504 || res.status === 0 || res.error)) {
      markProxyHostDead(db, exit.ip, exit.port)
      triedExits.add(exitIdentity(db, exit))
      let r = await rotateWarpExit(db, triedExits)
      if (!r.ok || r.proxy === null) {
        const v = await rotateExit(db, triedExits)
        r = { ok: v.ok, proxy: v.proxy, message: v.message }
      }
      if (!r.ok || r.proxy === null) {
        return {
          ok: false,
          model: opts.model,
          attempts: attempt,
          rotations,
          status: res.status,
          exitIp: exit.ip,
          keyId: key?.id ?? null,
          keysTried: usedKeys.size,
          state: "no-exit",
          detail: r.message,
          error: "Exit failed and no alive exits remain to rotate to.",
        }
      }
      rotations++
      last = {
        ok: false,
        model: opts.model,
        attempts: attempt,
        rotations,
        status: res.status,
        exitIp: exit.ip,
        keyId: key?.id ?? null,
        keysTried: usedKeys.size,
        state: "proxy-dead",
        detail: res.error ?? `HTTP ${res.status} from ${exit.ip}`,
      }
      continue
    }

    const quota = classify(res.status, res.body)
    const detail = extractDetail(res.body, res.status)

    if (quota === "ok") {
      clearProxyQuota(db, exit.ip, exit.port)
      return {
        ok: true,
        model: opts.model,
        attempts: attempt,
        rotations,
        status: res.status,
        exitIp: exit.ip,
        keyId: key?.id ?? null,
        keysTried: usedKeys.size,
        state: "ok",
        detail,
        body: res.body.slice(0, 600),
      }
    }

    last = {
      ok: false,
      model: opts.model,
      attempts: attempt,
      rotations,
      status: res.status,
      exitIp: exit.ip,
      keyId: key?.id ?? null,
      keysTried: usedKeys.size,
      state: quota,
      detail,
    }

    if (quota === "limited") {
      // The gateway is rate-limiting this exit's free-tier bucket, not the exit being dead:
      // stamp the retry-after window, keep the pool clean (no dead-marking), avoid this host
      // for this request, and let the next attempt rotate to a fresh IP + session identity.
      const retryAfter = Number(res.headers["retry-after"])
      markProxyQuota(db, exit.ip, exit.port, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      burnVpnExit(db, exit, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      burnWarpExit(db, exit, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      triedExits.add(exitIdentity(db, exit))
      // Keep the key available: the free-tier bucket is per exit IP, so rotating the exit
      // is enough to reset quota; only an auth failure should discard a key.
      continue
    }
    if (quota === "auth") {
      if (opts.apiKey) break // explicit key failed: no vault key to rotate to
      if (key) {
        // Bad credential: drop this key and retry with the next one (no IP change needed).
        usedKeys.add(key.id)
        last.keysTried = usedKeys.size
        continue
      }
      break
    }
    // unavailable / unknown: rotating won't help; stop.
    break
  }

  return last ?? { ok: false, model: opts.model, attempts: 0, rotations, status: 0, exitIp: null, keyId: null, keysTried: 0, state: "unknown", detail: "no attempt made" }
}

/** Pull a short human detail from a gateway error body, falling back to the status. */
function extractDetail(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as { error?: { type?: string; message?: string } }
    if (parsed.error?.type) return `${status} ${parsed.error.type}: ${(parsed.error.message ?? "").slice(0, 140)}`
  } catch {
    // not JSON; fall through
  }
  return `HTTP ${status}`
}

/** Current rotation summary, exposed for the dashboard header. */
export function rotationSummary(db: Database) {
  return getRotation(db)
}