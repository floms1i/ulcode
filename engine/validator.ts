/**
 * ulcode/engine/validator.ts — prove each proxy exit is alive and measure its latency,
 * dispatching every probe through the Docker egress layer with that proxy attached.
 * Survivors are flagged alive in SQLite and ranked fastest-first for the rotator.
 */
import { egressRaw, EgressWorkerError } from "./egress-client.ts"
import { listProxies, listProxiesToValidate, markProxy, type ProxyRow } from "../db.ts"
import type { Database } from "bun:sqlite"

/**
 * Probe target: the gateway's own /models endpoint. Proving "general internet" via ipify is
 * not enough — a proxy can be fast to ipify yet hang on opencode.ai, which is what /v1
 * traffic actually needs. This GET is cheap, unquota'd, and measures the real route.
 */
const PROBE_URL = process.env["ULCODE_PROBE_URL"] ?? "https://opencode.ai/inference/openai/v1/models"
const TIMEOUT_MS = 6_000
const CONCURRENCY = 80

/** Build the canonical proxy URL (with optional basic-auth) for the egress worker. */
export function proxyUrl(p: ProxyRow): string {
  const auth =
    p.username && p.password
      ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@`
      : p.username
        ? `${encodeURIComponent(p.username)}@`
        : ""
  const scheme = p.protocol === "socks5" || p.protocol === "socks4" ? p.protocol : "http"
  return `${scheme}://${auth}${p.ip}:${p.port}`
}

/**
 * Probe one proxy; returns latency in ms, or null when dead. Uses the worker's raw mode so
 * there is no extra ipify round-trip per proxy (that doubled validation time) and the
 * gateway's exact status comes back untouched.
 */
async function probe(p: ProxyRow): Promise<number | null> {
  const started = Date.now()
  try {
    const res = await egressRaw({ url: PROBE_URL, method: "GET", proxy: proxyUrl(p), timeoutMs: TIMEOUT_MS })
    await res.body?.cancel().catch(() => {})
    if (res.status !== 200) return null
    return Date.now() - started
  } catch (err) {
    if (err instanceof EgressWorkerError) throw err
    return null
  }
}

/**
 * Validate the pool (alive-only by default) with bounded concurrency, writing each result
 * back to SQLite. Returns how many survived and the fastest exit found.
 */
export async function validateAll(
  db: Database,
  options: { onlyAlive?: boolean; maxLatencyMs?: number; limit?: number } = {},
): Promise<{ validated: number; dead: number; fastest: ProxyRow | null }> {
  const candidates = listProxiesToValidate(db, options.onlyAlive ?? false, options.limit ?? 500)
  const maxLatency = options.maxLatencyMs ?? 5_000
  let validated = 0
  let dead = 0
  let cursor = 0
  let workerError: Error | null = null

  const workers = Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      if (workerError) return
      const index = cursor++
      const p = candidates[index]
      if (p === undefined) continue
      try {
        const latency = await probe(p)
        if (latency !== null && latency <= maxLatency) {
          markProxy(db, p.id, true, latency)
          validated++
        } else {
          markProxy(db, p.id, false, null)
          dead++
        }
      } catch (err) {
        if (err instanceof EgressWorkerError) {
          // Worker auth/config failure is not a proxy failure: abort without marking dead.
          workerError = err
          return
        }
        markProxy(db, p.id, false, null)
        dead++
      }
    }
  })
  await Promise.all(workers)
  if (workerError) throw new Error(`egress worker error: ${(workerError as Error).message}`)

  const alive = listProxies(db, true, 1)
  return { validated, dead, fastest: alive[0] ?? null }
}
