/**
 * ulcode/engine/models.ts — the available-model registry, sourced from the OpenCode gateway.
 *
 * The catalog is pulled live from the gateway's own /models endpoint, so it always reflects
 * exactly what OpenCode routes — no global models.dev dump, no hardcoded list. Each model
 * carries its real context window (limit.context) and cost; a model is "free" when both its
 * input and output price are zero. Quota state (ok/limited/unavailable) is filled in by the
 * quota tester, not by the catalog sync.
 */
import { egress } from "./egress-client.ts"
import { listModels, pruneModels, upsertModel, setModelEnabled, type ModelRow } from "../db.ts"
import type { Database } from "bun:sqlite"

/** The OpenCode gateway's OpenAI-compatible model listing (live, no auth needed to read). */
const GATEWAY_MODELS = process.env["ULCODE_GATEWAY_MODELS"] ?? "https://opencode.ai/inference/openai/v1/models"

/** The gateway base used to send inference (quota) probes. */
const GATEWAY_CHAT = process.env["ULCODE_GATEWAY_CHAT"] ?? "https://opencode.ai/inference/openai/v1/chat/completions"

export { GATEWAY_CHAT }

/** Model used for quota/chat probes: first enabled catalog model, env override, or fallback. */
export function probeModelId(db: Database): string {
  const row = db
    .query(`SELECT model_id FROM models WHERE provider_id = 'opencode' AND enabled = 1 ORDER BY (free = 1) DESC, id ASC LIMIT 1`)
    .get() as { model_id: string } | undefined
  return row?.model_id ?? process.env["ULCODE_PROBE_MODEL"] ?? "big-pickle"
}

interface GatewayModel {
  id?: string
  name?: string
  type?: string
  limit?: { context?: number; input?: number; output?: number }
  cost?: { text?: { input?: { price?: number }; output?: { price?: number } } }
  /** OpenAI-compatible catalogues (e.g. OpenRouter) report pricing as decimal strings. */
  pricing?: { prompt?: string | number; completion?: string | number }
  context_length?: number
}

export interface ModelFilter {
  providerId?: string
  freeOnly?: boolean
  enabledOnly?: boolean
  quotaState?: string
}

/** Parse a decimal-string price (OpenRouter style) into a number, ignoring missing/invalid. */
function numOrUndefined(v: string | number | undefined): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v !== "string" || v.trim() === "") return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

/** List models from the registry with optional filtering. */
export function models(db: Database, filter: ModelFilter = {}): ModelRow[] {
  let rows = listModels(db, filter.enabledOnly ?? false)
  if (filter.providerId) rows = rows.filter((m) => m.provider_id === filter.providerId)
  if (filter.freeOnly) rows = rows.filter((m) => m.free === 1)
  if (filter.quotaState) rows = rows.filter((m) => (m.quota_state ?? "unknown") === filter.quotaState)
  return rows
}

/** Enable or disable a model's routability. Returns false when the model does not exist. */
export function toggle(db: Database, providerId: string, modelId: string, enabled: boolean): boolean {
  return setModelEnabled(db, providerId, modelId, enabled)
}

/** Count models by tier and quota state, for dashboard summary tiles. */
export function summary(db: Database): {
  total: number
  free: number
  paid: number
  enabled: number
  ok: number
  limited: number
  unavailable: number
} {
  const rows = listModels(db, false)
  return {
    total: rows.length,
    free: rows.filter((m) => m.free === 1).length,
    paid: rows.filter((m) => m.free === 0).length,
    enabled: rows.filter((m) => m.enabled === 1).length,
    ok: rows.filter((m) => m.quota_state === "ok").length,
    limited: rows.filter((m) => m.quota_state === "limited").length,
    unavailable: rows.filter((m) => m.quota_state === "unavailable").length,
  }
}

/**
 * Sync the model catalog from the OpenCode gateway through the egress layer. Only the
 * models OpenCode actually serves are stored (provider "opencode"); context windows and
 * costs are taken verbatim, and free is derived from a zero input+output price. Existing
 * quota_state/tested_at are preserved across syncs. Returns how many models were synced.
 */
export async function syncFromGateway(db: Database): Promise<{ synced: number; free: number; error?: string }> {
  try {
    const res = await egress({ url: GATEWAY_MODELS, timeoutMs: 20_000 })
    if (!res.ok) return { synced: 0, free: 0, error: `HTTP ${res.status}` }
    const data = JSON.parse(res.body) as { data?: GatewayModel[] }
    const list = Array.isArray(data.data) ? data.data : []
    // An empty 200 catalog is treated as a transient gateway failure: never wipe the
    // existing catalog based on it.
    if (list.length === 0) return { synced: 0, free: 0, error: "gateway returned an empty model catalog" }
    let synced = 0
    let free = 0
    const seen = new Set<string>()
    db.transaction(() => {
      for (const m of list) {
        if (!m.id || typeof m.id !== "string") continue
        // Only chat models are routable for inference; skip image/embedding entries.
        if (m.type && m.type !== "chat") continue
        const inPrice = m.cost?.text?.input?.price ?? numOrUndefined(m.pricing?.prompt)
        const outPrice = m.cost?.text?.output?.price ?? numOrUndefined(m.pricing?.completion)
        const isFree = inPrice === 0 && outPrice === 0
        upsertModel(db, {
          providerId: "opencode",
          modelId: m.id,
          name: m.name ?? m.id,
          free: isFree,
          context: m.limit?.context ?? m.context_length,
          costInput: inPrice,
          costOutput: outPrice,
        })
        seen.add(m.id)
        synced++
        if (isFree) free++
      }
    })()
    pruneModels(db, "opencode", seen)
    return { synced, free }
  } catch (err) {
    return { synced: 0, free: 0, error: err instanceof Error ? err.message : String(err) }
  }
}