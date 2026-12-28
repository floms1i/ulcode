/**
 * ulcode/engine/quota-sweep.ts — find exits whose free-tier bucket is still fresh.
 *
 * The gateway's free tier is a per-exit (IP) bucket: a chat call through a fresh exit returns
 * 200, then the bucket drains and later calls return 429 with a `retry-after` (~1h). Exits
 * that merely pass the /models liveness probe can still be quota-drained, so the rotator
 * needs to know which alive exits actually answer chat. This sweep probes every alive exit
 * with the full CLI harness fingerprint (valid session id, CLI UA, stream:true, tools,
 * system tail) and stamps `quota_until` from the gateway's retry-after on 429s.
 */
import { egressRaw } from "./egress-client.ts"
import { proxyUrl } from "./validator.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import { listProxies, markProxyQuota, clearProxyQuota } from "../db.ts"
import { GATEWAY_CHAT, probeModelId } from "./models.ts"
import type { Database } from "bun:sqlite"

export interface SweepOutcome {
  swept: number
  fresh: number
  limited: number
  dead: number
  winners: string[]
}

/**
 * Probe every alive exit once (bounded concurrency). A 200 marks the exit quota-fresh (clears
 * any stale quota stamp); a 429 stamps its retry-after window; a transport failure is ignored
 * here (the validator owns liveness). Returns the winning exits.
 */
export async function sweepQuota(db: Database, options: { limit?: number; concurrency?: number } = {}): Promise<SweepOutcome> {
  const rawLimit = options.limit ?? 100
  const limit = Math.max(1, Math.min(1000, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100))
  const candidates = listProxies(db, true, limit)
  const rawConcurrency = options.concurrency ?? 4
  const concurrency = Math.max(1, Math.min(32, Number.isFinite(rawConcurrency) ? Math.floor(rawConcurrency) : 4))
  const probeModel = probeModelId(db)
  const winners: string[] = []
  let fresh = 0
  let limited = 0
  let dead = 0
  let cursor = 0

  const probeOne = async (p: (typeof candidates)[number]): Promise<void> => {
    const body = dressRequestBody({
      model: probeModel,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
    })
    const headers = harnessHeaders(mintSessionId(), { "Content-Type": "application/json", Authorization: "Bearer public" })
    try {
      const res = await egressRaw({
        url: GATEWAY_CHAT,
        method: "POST",
        proxy: proxyUrl(p),
        headers,
        body: JSON.stringify(body),
        timeoutMs: 20_000,
      })
      if (res.status === 200) {
        clearProxyQuota(db, p.ip, p.port)
        fresh++
        winners.push(`${p.ip}:${p.port}`)
        await res.body?.cancel().catch(() => {})
      } else if (res.status === 429) {
        const ra = Number(res.headers.get("retry-after"))
        markProxyQuota(db, p.ip, p.port, Number.isFinite(ra) && ra > 0 ? ra : null)
        limited++
        await res.body?.cancel().catch(() => {})
      } else {
        // Any other status (401 auth, 403 region, 5xx gateway error, ...) is not a quota
        // signal: do not stamp quota_until, just release the response body and count it dead.
        await res.body?.cancel().catch(() => {})
        dead++
      }
    } catch {
      dead++
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const p = candidates[cursor++]
      if (p) await probeOne(p)
    }
  })
  await Promise.all(workers)
  return { swept: candidates.length, fresh, limited, dead, winners }
}
