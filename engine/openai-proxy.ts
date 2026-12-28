/**
 * ulcode/engine/openai-proxy.ts — the OpenAI-compatible /v1 forwarder.
 *
 * Client requests to /v1/chat/completions, /v1/completions, and /v1/models are forwarded to
 * the upstream gateway (OpenAI-compatible base URL) through the rotating exit pool. On a
 * free-tier limit (429) or a dead proxy, the exit IP, vault key, and session identity are
 * rotated and the call retried, so any OpenAI SDK client can point at ulcode and get
 * quota-bypass.
 *
 * Free-tier gate (reverse-engineered, see engine/harness.ts): the gateway only grants a free
 * bucket to requests that look like the real OpenCode CLI — CLI user-agent, a well-formed
 * `x-opencode-session` id, `stream: true`, >=5 real-named tools and the harness system tail.
 * The bucket itself is keyed to the **exit IP**, not the session id: one fresh IP answers
 * ~39 requests, then 429 `FreeUsageLimitError` with a ~1h `retry-after`. A new session id is
 * still minted per attempt so the wire shape matches the CLI, but the real reset comes from
 * rotating to a fresh exit IP. Because the gate demands `stream: true`, non-streaming client
 * calls are dressed as streaming upstream and the SSE chunks are aggregated back into a
 * single JSON response.
 */
import { egressRaw, EgressWorkerError } from "./egress-client.ts"
import { proxyUrl } from "./validator.ts"
import { currentExit, exitIdentity } from "./rotator.ts"
import { burnVpnExit, pickVpnExit, rotateExit } from "./vpn-pool.ts"
import { burnWarpExit, pickWarpExit, rotateWarpExit } from "./warp-pool.ts"
import { pickKey, secret } from "./apikey-vault.ts"
import { classify } from "./quota-test.ts"
import { mintSessionId, harnessHeaders, dressRequestBody } from "./harness.ts"
import { debugLog } from "./log.ts"
import { clearProxyQuota, markProxyHostDead, markProxyQuota, type ProxyRow } from "../db.ts"
import type { Database } from "bun:sqlite"

/** Upstream OpenAI-compatible base URL (defaults to the OpenCode gateway). */
export function upstreamBase(): string {
  return (process.env["ULCODE_UPSTREAM"] ?? "https://opencode.ai/inference/openai/v1").replace(/\/+$/, "")
}

const JSON_HEADERS = { "content-type": "application/json" } as const

/** Build an OpenAI-shaped error response. */
function openaiError(status: number, message: string, type = "server_error"): Response {
  return new Response(JSON.stringify({ error: { message, type, code: status } }), { status, headers: JSON_HEADERS })
}

export interface ProxyChatOptions {
  provider?: string
  maxAttempts?: number
}

type ProxyMode = "chat" | "completions"

interface ModelConfig {
  enabled: number
  reasoning_effort: string | null
}

function lookupModel(db: Database, provider: string, modelId: string): ModelConfig | undefined {
  if (!modelId) return undefined
  return db
    .query(
      `SELECT enabled, reasoning_effort FROM models
       WHERE provider_id = ? AND (model_id = ? OR model_id = ?) LIMIT 1`,
    )
    .get(provider, modelId, modelId.replace(/^[^/]+\//, "")) as ModelConfig | undefined
}

/**
 * Forward a chat-completions request with automatic IP + key + session rotation. Returns
 * the upstream Response verbatim on success when the client asked for a stream; aggregates
 * the SSE stream into a JSON completion when it did not. On exhaustion returns the last
 * upstream error so the client sees a real OpenAI-shaped failure.
 */
export async function proxyChat(db: Database, clientBody: unknown, opts: ProxyChatOptions = {}): Promise<Response> {
  return forward(db, clientBody, opts, "chat")
}

/** Forward a legacy /completions request through the same rotation engine. */
export async function proxyCompletions(db: Database, clientBody: unknown, opts: ProxyChatOptions = {}): Promise<Response> {
  return forward(db, clientBody, opts, "completions")
}

const MAX_ATTEMPTS = 10

/** Rotate to the next exit, preferring WARP then VPN then the public pool. */
async function rotateNextExit(
  db: Database,
  triedExits: Set<string>,
): Promise<{ ok: boolean; proxy: ProxyRow | null; message: string }> {
  const w = await rotateWarpExit(db, triedExits)
  if (w.ok && w.proxy) return w
  const v = await rotateExit(db, triedExits)
  return { ok: v.ok, proxy: v.proxy, message: v.message }
}

async function forward(db: Database, clientBody: unknown, opts: ProxyChatOptions, mode: ProxyMode): Promise<Response> {
  const url = `${upstreamBase()}/${mode === "chat" ? "chat/completions" : "completions"}`
  const provider = opts.provider ?? "opencode"
  const rawMax = opts.maxAttempts ?? 6
  const maxAttempts = Math.max(1, Math.min(MAX_ATTEMPTS, Number.isFinite(rawMax) ? Math.floor(rawMax) : 6))
  const usedKeys = new Set<number>()
  /** Hosts (ip:port) already tried this request — rotation avoids them while the pool lasts. */
  const triedExits = new Set<string>()
  let lastError: Response | null = null

  // Work on a shallow copy so server-side injections (reasoning_effort) never mutate the
  // caller's request object.
  const source = (typeof clientBody === "object" && clientBody !== null ? clientBody : {}) as Record<string, unknown>
  const obj: Record<string, unknown> = { ...source }
  const wantsStream = obj["stream"] === true
  const modelId = typeof obj["model"] === "string" ? obj["model"] : ""

  // Server-side model settings: a disabled model is not routable, and a configured reasoning
  // effort is injected only when the client did not send its own.
  const model = lookupModel(db, provider, modelId)
  if (modelId && model && model.enabled === 0) {
    return openaiError(404, `ulcode: model ${modelId} is disabled`, "model_not_found")
  }
  if (modelId && obj["reasoning_effort"] === undefined && obj["reasoning"] === undefined && obj["thinking"] === undefined) {
    const effort = model?.reasoning_effort
    if (effort && effort !== "default") obj["reasoning_effort"] = effort === "off" ? "none" : effort
  }

  // Dress the body up as a genuine CLI call (stream:true, tools, harness system tail). Legacy
  // completions use `prompt` instead of `messages`, so only force its streaming mode.
  const upstreamBody = mode === "chat" ? dressRequestBody(obj) : dressCompletionBody(obj)

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Secure a live exit that hasn't been tried yet this request and isn't inside a
    // retry-after quota window; rotate off dead/tried/quota-drained ones.
    const now = Date.now()
    let exit = currentExit(db)
    // Fresh exit sources in preference order: Cloudflare WARP (a new egress IPv6 on every
    // reconnect, unlimited) then real VPN tunnels (residential IPs). Public proxies are
    // burned at the gateway, so never sit on one while a WARP or VPN exit is available.
    const sourceRank = (p: ProxyRow | null): number => (p === null ? 0 : p.source === "warp" ? 3 : p.source === "vpn-ovpn" ? 2 : 1)
    const freshSourceAvailable =
      exit !== null && sourceRank(exit) < 3 && (pickWarpExit(db, triedExits, true) !== null || pickVpnExit(db, triedExits, true) !== null)
    if (
      exit === null ||
      exit.alive !== 1 ||
      freshSourceAvailable ||
      triedExits.has(exitIdentity(db, exit)) ||
      (exit.quota_until !== null && exit.quota_until > now)
    ) {
      const rotated = await rotateNextExit(db, triedExits)
      if (!rotated.ok || rotated.proxy === null) {
        return lastError ?? openaiError(503, "ulcode: no alive exits to route through. Let the autopilot scrape/validate.")
      }
      exit = rotated.proxy
    }
    // If rotation fell back to an already-tried exit (pool exhausted), stop instead of
    // hammering the same drained IP with new session ids.
    if (triedExits.has(exitIdentity(db, exit))) {
      return lastError ?? openaiError(429, "ulcode: every alive exit hit the free-tier limit")
    }

    // Attach a vault key (skipping depleted ones); fall back to the CLI's own anonymous
    // credential (`Bearer public`) — that is what the real opencode binary sends on the
    // free tier. Never forward the client's ulcode access token upstream.
    const key = pickKey(db, provider, usedKeys)
    const keySecret = key ? secret(db, key.id) : null
    const auth = keySecret ? `Bearer ${keySecret}` : "Bearer public"
    // Fresh session id per attempt: the free bucket is keyed to the exit IP, but the CLI
    // fingerprint still requires a well-formed session id, and a new one keeps session-scoped
    // state from leaking between attempts. Headers mimic the real CLI (UA + session aliases).
    const sessionId = mintSessionId()
    const headers = harnessHeaders(sessionId, { "Content-Type": "application/json" })
    if (auth) headers["Authorization"] = auth

    const attemptStarted = Date.now()
    debugLog(
      `[ulcode] /v1 ${mode} attempt ${attempt}/${maxAttempts}: exit=${exit.ip}:${exit.port} key=${key ? key.id : "none"} stream=${wantsStream} sid=${sessionId.slice(0, 18)}`,
    )

    let res: Response
    try {
      res = await egressRaw({
        url,
        method: "POST",
        proxy: proxyUrl(exit),
        headers,
        body: JSON.stringify(upstreamBody),
        timeoutMs: 15_000,
      })
    } catch (err) {
      // Worker-level error (auth/config): the exit itself is fine — do not poison the pool.
      if (err instanceof EgressWorkerError) {
        return openaiError(502, `ulcode: egress worker error: ${err.message}`)
      }
      // Transport failure: this exit is dead. Mark it, rotate, retry.
      markProxyHostDead(db, exit.ip, exit.port)
      triedExits.add(exitIdentity(db, exit))
      const r = await rotateNextExit(db, triedExits)
      if (!r.ok || r.proxy === null) return lastError ?? openaiError(503, `ulcode: exit failed and none remain: ${String(err)}`)
      continue
    }
    debugLog(`[ulcode] /v1 ${mode} attempt ${attempt}: exit=${exit.ip}:${exit.port} -> HTTP ${res.status} in ${Date.now() - attemptStarted}ms`)

    // Success: this exit's free-tier bucket is live — clear any stale quota stamp, then hand
    // the upstream response straight back. If the client asked for JSON but the gate forced
    // SSE upstream, aggregate the stream into one JSON response.
    if (res.status === 200) {
      clearProxyQuota(db, exit.ip, exit.port)
      if (wantsStream) return res
      return mode === "chat" ? aggregateSseToJson(res, obj) : aggregateCompletionSseToJson(res, obj)
    }

    // Upstream gateway error (502/504) passed through from the target server: the exit is
    // healthy (a dead proxy would surface as a worker/transport error), so pass it through
    // instead of marking the exit dead.
    if (res.status === 502 || res.status === 504) {
      const text = await res.text().catch(() => "")
      return rebuild(text, res)
    }

    // Failure: read the body to classify, then rotate IP/key/session and retry where it helps.
    const text = await res.text().catch(() => "")
    const quota = classify(res.status, text)

    if (quota === "limited" || res.status === 429) {
      // The proxy works — the gateway is rate-limiting this exit's free-tier bucket, not the
      // exit being dead. Stamp the retry-after window so the rotator ranks fresh buckets
      // first, record the real exit IP as burned (so the same residential IP is not retried
      // via another config), avoid this host for this request, and let the next attempt
      // rotate to a fresh IP + fresh session identity. The key is per-exit-IP-free, so keep
      // it available for the next exit instead of discarding it.
      const retryAfter = Number(res.headers.get("retry-after"))
      markProxyQuota(db, exit.ip, exit.port, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      burnVpnExit(db, exit, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      burnWarpExit(db, exit, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)
      triedExits.add(exitIdentity(db, exit))
      lastError = rebuild(text, res)
      continue
    }
    if (quota === "auth" && key) {
      // Bad credential: drop this key and try the next on the SAME exit (no IP change).
      usedKeys.add(key.id)
      lastError = rebuild(text, res)
      continue
    }
    // unavailable / other: no rotation will help; pass the upstream error through.
    return rebuild(text, res)
  }

  return lastError ?? openaiError(429, "ulcode: all rotation attempts hit the free-tier limit")
}

/** Legacy completions request dressing: force upstream stream without touching `prompt`. */
function dressCompletionBody(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...body }
  out["stream"] = true
  if (out["prompt"] === undefined) out["prompt"] = ""
  return out
}

interface ToolCallDelta {
  index?: number
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

interface ChatChunk {
  id?: string
  created?: number
  model?: string
  usage?: unknown
  choices?: Array<{
    finish_reason?: string | null
    delta?: {
      role?: string
      content?: string | null
      reasoning?: string | null
      reasoning_content?: string | null
      tool_calls?: ToolCallDelta[]
    }
    message?: {
      role?: string
      content?: string | null
      reasoning?: string | null
      reasoning_content?: string | null
      tool_calls?: ToolCallDelta[]
    }
  }>
}

/**
 * Aggregate an OpenAI SSE stream into a single non-streaming `chat.completion` JSON body.
 * Used when the client requested `stream: false` but the upstream gate requires streaming.
 * Accumulates content, reasoning/reasoning_content, and streamed tool_calls (by index).
 */
async function aggregateSseToJson(res: Response, requestBody: Record<string, unknown>): Promise<Response> {
  let text: string
  try {
    text = await res.text()
  } catch (err) {
    return openaiError(502, `ulcode: upstream stream failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const jsonPassthrough = passthroughJson(text)
  if (jsonPassthrough) return jsonPassthrough

  let id = `chatcmpl-${Date.now()}`
  let created = Math.floor(Date.now() / 1000)
  let model = typeof requestBody["model"] === "string" ? (requestBody["model"] as string) : "unknown"
  let content = ""
  let reasoning = ""
  let reasoningContent = ""
  let finishReason: string | null = null
  let usage: unknown = undefined
  let role = "assistant"
  const toolCalls = new Map<number, { id?: string; type: string; function: { name: string; arguments: string } }>()

  const mergeToolCalls = (calls: ToolCallDelta[] | undefined) => {
    if (!Array.isArray(calls)) return
    for (let i = 0; i < calls.length; i++) {
      const tc = calls[i]
      if (!tc || typeof tc !== "object") continue
      const idx = typeof tc.index === "number" ? tc.index : i
      let acc = toolCalls.get(idx)
      if (!acc) {
        acc = { type: "function", function: { name: "", arguments: "" } }
        toolCalls.set(idx, acc)
      }
      if (typeof tc.id === "string" && tc.id) acc.id = tc.id
      if (typeof tc.type === "string" && tc.type) acc.type = tc.type
      if (tc.function) {
        if (typeof tc.function.name === "string") acc.function.name += tc.function.name
        if (typeof tc.function.arguments === "string") acc.function.arguments += tc.function.arguments
      }
    }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const chunk = JSON.parse(data) as ChatChunk
      if (typeof chunk.id === "string" && chunk.id) id = chunk.id
      if (typeof chunk.created === "number") created = chunk.created
      if (typeof chunk.model === "string" && chunk.model) model = chunk.model
      if (chunk.usage) usage = chunk.usage
      const c = chunk.choices?.[0]
      if (c) {
        if (typeof c.finish_reason === "string") finishReason = c.finish_reason
        const delta = c.delta ?? c.message
        if (delta) {
          if (typeof delta.role === "string") role = delta.role
          if (typeof delta.content === "string") content += delta.content
          if (typeof delta.reasoning === "string") reasoning += delta.reasoning
          if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content
          mergeToolCalls(delta.tool_calls)
        }
      }
    } catch {
      // ignore malformed chunk lines
    }
  }

  const message: Record<string, unknown> = { role, content: content || null }
  if (reasoning) message["reasoning"] = reasoning
  if (reasoningContent) message["reasoning_content"] = reasoningContent
  if (toolCalls.size > 0) {
    message["tool_calls"] = [...toolCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([index, tc]) => ({
        id: tc.id ?? `call_${index}`,
        type: tc.type,
        function: tc.function,
      }))
  }
  const completion = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason ?? "stop" }],
    ...(usage ? { usage } : {}),
  }
  return new Response(JSON.stringify(completion), { status: 200, headers: JSON_HEADERS })
}

/** Aggregate a legacy text-completion SSE stream into one `text_completion` JSON body. */
async function aggregateCompletionSseToJson(res: Response, requestBody: Record<string, unknown>): Promise<Response> {
  let text: string
  try {
    text = await res.text()
  } catch (err) {
    return openaiError(502, `ulcode: upstream stream failed: ${err instanceof Error ? err.message : String(err)}`)
  }
  const jsonPassthrough = passthroughJson(text)
  if (jsonPassthrough) return jsonPassthrough

  let id = `cmpl-${Date.now()}`
  let created = Math.floor(Date.now() / 1000)
  let model = typeof requestBody["model"] === "string" ? (requestBody["model"] as string) : "unknown"
  let completion = ""
  let finishReason: string | null = null
  let usage: unknown = undefined

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("data:")) continue
    const data = line.slice(5).trim()
    if (!data || data === "[DONE]") continue
    try {
      const chunk = JSON.parse(data) as {
        id?: string
        created?: number
        model?: string
        usage?: unknown
        choices?: Array<{ text?: string; finish_reason?: string | null }>
      }
      if (typeof chunk.id === "string" && chunk.id) id = chunk.id
      if (typeof chunk.created === "number") created = chunk.created
      if (typeof chunk.model === "string" && chunk.model) model = chunk.model
      if (chunk.usage) usage = chunk.usage
      const c = chunk.choices?.[0]
      if (c) {
        if (typeof c.finish_reason === "string") finishReason = c.finish_reason
        if (typeof c.text === "string") completion += c.text
      }
    } catch {
      // ignore malformed chunk lines
    }
  }

  const body = {
    id,
    object: "text_completion",
    created,
    model,
    choices: [{ text: completion, index: 0, logprobs: null, finish_reason: finishReason ?? "stop" }],
    ...(usage ? { usage } : {}),
  }
  return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS })
}

/** If an upstream returned a plain JSON body despite stream:true, pass it through untouched. */
function passthroughJson(text: string): Response | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) return null
  try {
    JSON.parse(trimmed)
    return new Response(trimmed, { status: 200, headers: JSON_HEADERS })
  } catch {
    return null
  }
}

/** Rebuild a fresh Response from already-read text (the original body is consumed),
 * preserving important upstream headers such as retry-after. */
function rebuild(text: string, res: Response): Response {
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (!headers.has("content-type")) headers.set("content-type", "application/json")
  return new Response(text, { status: res.status, headers })
}

/**
 * Forward GET /v1/models to the upstream gateway (no rotation needed — it is not quota-bound).
 * Falls back to an OpenAI-shaped list built from the synced catalog if the gateway is down.
 */
export async function proxyModels(fallback: { id: string; name: string }[]): Promise<Response> {
  try {
    const res = await egressRaw({ url: `${upstreamBase()}/models`, method: "GET", timeoutMs: 20_000 })
    if (res.status === 200) return res
  } catch {
    // fall through to the catalog-built list
  }
  const now = Math.floor(Date.now() / 1000)
  const data = fallback.map((m) => ({ id: m.id, object: "model", created: now, owned_by: "opencode", name: m.name }))
  return new Response(JSON.stringify({ object: "list", data }), { status: 200, headers: JSON_HEADERS })
}
