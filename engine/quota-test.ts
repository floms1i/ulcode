/**
 * ulcode/engine/quota-test.ts — prove whether a model is actually callable right now.
 *
 * A minimal chat completion is sent through the egress layer (so the exit IP can be
 * rotated) with a freshly minted session id and no quota-tracking headers. The gateway's
 * response is classified into a quota state that the dashboard surfaces:
 *   200            -> "ok"          (has quota, returns a completion)
 *   429 / limit    -> "limited"     (free-tier quota exhausted for this identity/IP)
 *   401            -> "auth"        (credential invalid — not a model limit)
 *   400 unavailable-> "unavailable" (model is not routable upstream)
 *   anything else  -> "unknown"
 */
import { egress } from "./egress-client.ts"
import { GATEWAY_CHAT } from "./models.ts"
import { listModels, setModelQuota } from "../db.ts"
import { currentExit } from "./rotator.ts"
import { rotateExit } from "./vpn-pool.ts"
import { proxyUrl } from "./validator.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import type { Database } from "bun:sqlite"

export type QuotaState = "ok" | "limited" | "auth" | "unavailable" | "unknown"

export { mintSessionId }

/** Classify a chat-completion response into a quota state. */
export function classify(status: number, body: string | null | undefined): QuotaState {
  if (status === 200) return "ok"
  if (status === 401) return "auth"
  if (status === 429) return "limited"
  const lower = typeof body === "string" ? body.toLowerCase() : ""
  // Only genuine free-tier / rate-limit / exhausted-quota signals count as "limited".
  // A generic substring like "limit" would misclassify 400 context-length/token-limit errors.
  if (
    lower.includes("freeusagelimit") ||
    lower.includes("free_usage_limit") ||
    lower.includes("free usage limit") ||
    lower.includes("quota exceeded") ||
    lower.includes("quota_exceeded") ||
    lower.includes("quota exhausted") ||
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient quota") ||
    lower.includes("rate limit") ||
    lower.includes("ratelimit") ||
    lower.includes("too many requests")
  ) {
    return "limited"
  }
  if (lower.includes("unavailable") || lower.includes("not found") || status === 404) return "unavailable"
  if (status === 400) return "unavailable"
  return "unknown"
}

export interface ProbeOptions {
  timeoutMs?: number
  db?: Database
  /** Explicit proxy URL; otherwise resolved from the db's live/rotated exit. */
  proxy?: string
}

/** Send one probe for `modelId` and return the quota state (without persisting). Routes the
 * probe through the live exit (rotating one in when none is live) so probes aren't all tied
 * to the default egress. */
export async function probe(
  modelId: string,
  timeoutOrOptions: number | ProbeOptions = {},
): Promise<{ state: QuotaState; status: number; detail: string }> {
  const opts: ProbeOptions = typeof timeoutOrOptions === "number" ? { timeoutMs: timeoutOrOptions } : timeoutOrOptions
  const timeoutMs = opts.timeoutMs ?? 15_000
  let proxy = opts.proxy
  if (!proxy && opts.db) {
    let exit = currentExit(opts.db)
    if (!exit || exit.alive !== 1) {
      const r = await rotateExit(opts.db, new Set())
      exit = r.proxy
    }
    if (exit) proxy = proxyUrl(exit)
  }
  const res = await egress({
    url: GATEWAY_CHAT,
    method: "POST",
    ...(proxy ? { proxy } : {}),
    // A fresh, well-formed session id + CLI fingerprint is what earns a free-tier bucket;
    // a bare anonymous request always lands in the depleted IP bucket.
    headers: harnessHeaders(mintSessionId(), { "Content-Type": "application/json" }),
    body: JSON.stringify(
      dressRequestBody({
        model: modelId,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
      }),
    ),
    timeoutMs,
  })
  const state = classify(res.status, res.body)
  let detail = `HTTP ${res.status}`
  try {
    const parsed = JSON.parse(res.body) as { error?: { type?: string; message?: string } }
    if (parsed.error?.type) detail += ` ${parsed.error.type}`
    if (parsed.error?.message) detail += `: ${parsed.error.message.slice(0, 120)}`
  } catch {
    // keep the status-only detail
  }
  return { state, status: res.status, detail }
}

/** Test one model and persist its quota state. */
export async function testModel(db: Database, modelId: string): Promise<{ modelId: string; state: QuotaState; detail: string }> {
  const result = await probe(modelId, { db })
  setModelQuota(db, "opencode", modelId, result.state)
  return { modelId, ...result }
}

/**
 * Test every model (or only free-tier ones) with bounded concurrency, persisting each
 * result. Returns aggregate counts so the dashboard can show how many are limited.
 */
export async function testAll(
  db: Database,
  options: { freeOnly?: boolean; concurrency?: number } = {},
): Promise<{ tested: number; ok: number; limited: number; unavailable: number; auth: number; unknown: number }> {
  const candidates = listModels(db, false).filter((m) => (options.freeOnly ? m.free === 1 : true))
  const concurrency = Math.max(1, options.concurrency ?? 8)
  const tally = { ok: 0, limited: 0, unavailable: 0, auth: 0, unknown: 0 }
  let cursor = 0
  let tested = 0

  const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const index = cursor++
      const m = candidates[index]
      if (m === undefined) continue
      try {
        const result = await probe(m.model_id, { db })
        setModelQuota(db, "opencode", m.model_id, result.state)
        tally[result.state]++
        tested++
      } catch {
        setModelQuota(db, "opencode", m.model_id, "unknown")
        tally.unknown++
        tested++
      }
    }
  })
  await Promise.all(workers)
  return { tested, ...tally }
}