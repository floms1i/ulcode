/**
 * ulcode/engine/egress-client.ts — the single door every outbound IP connection takes.
 *
 * Primary path: the Docker-isolated egress worker (ULCODE_EGRESS_URL). This is what keeps
 * the VPS alive — a hung proxy lives and dies inside the container, not on the host.
 * Fallback path: a host-side fetch with a hard AbortController timeout, used only when the
 * worker is unreachable (e.g. local dev without Docker). It is strictly time-boxed so it
 * cannot block the event loop the way an unbounded socket would.
 */

export interface EgressRequest {
  url: string
  method?: string
  /** Proxy URL to route through; omit for the worker's own/default exit. */
  proxy?: string | null
  headers?: Record<string, string>
  body?: string | null
  timeoutMs?: number
  /** Ask the worker to also report its observed public egress IP (extra ipify call). */
  wantEgressIp?: boolean
}

export interface EgressResult {
  ok: boolean
  status: number
  headers: Record<string, string>
  body: string
  /** The public egress IP the worker observed, when it could determine one. */
  egressIp: string | null
  ms: number
  error?: string
}

const EGRESS_URL = process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090"
const WORKER_TIMEOUT_MS = 35_000
const HEALTH_TTL_MS = 4_000

/** Thrown when the egress worker itself rejects a request (auth/validation error), as
 * opposed to an upstream HTTP response passed through from the target server. */
export class EgressWorkerError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "EgressWorkerError"
    this.status = status
  }
}

/** Authorization header for the worker when ULCODE_EGRESS_TOKEN is configured. */
export function egressAuthHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = process.env["ULCODE_EGRESS_TOKEN"] ?? process.env["EGRESS_TOKEN"]
  return token ? { Authorization: `Bearer ${token}`, ...extra } : { ...extra }
}

/** Normalize worker payloads so every result has the full EgressResult contract. */
function normalizeEgressResult(raw: Partial<EgressResult> | null, started: number, fallbackError?: string): EgressResult {
  const error = typeof raw?.error === "string" && raw.error ? raw.error : fallbackError
  return {
    ok: raw?.ok === true,
    status: typeof raw?.status === "number" ? raw.status : 502,
    headers: raw?.headers && typeof raw.headers === "object" ? raw.headers : {},
    body: typeof raw?.body === "string" ? raw.body : "",
    egressIp: typeof raw?.egressIp === "string" ? raw.egressIp : null,
    ms: typeof raw?.ms === "number" ? raw.ms : Date.now() - started,
    ...(error ? { error } : {}),
  }
}

// Cached health state: status endpoints may probe occasionally, but request paths talk to
// /fetch directly and never pay an extra /health roundtrip.
let healthOk = false
let healthAt = 0
let healthInFlight: Promise<boolean> | null = null

/** True when the Docker egress worker answers its health check (cached, single-flight). */
export async function egressAvailable(force = false): Promise<boolean> {
  const now = Date.now()
  if (!force && healthAt > 0 && now - healthAt < HEALTH_TTL_MS) return healthOk
  if (healthInFlight) return healthInFlight
  healthInFlight = (async () => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_000)
    try {
      const res = await fetch(`${EGRESS_URL}/health`, { signal: controller.signal, headers: egressAuthHeaders() })
      healthOk = res.ok
    } catch {
      healthOk = false
    } finally {
      clearTimeout(timer)
      healthAt = Date.now()
    }
    return healthOk
  })()
  try {
    return await healthInFlight
  } finally {
    healthInFlight = null
  }
}

/** True when a fetch rejection means the worker socket itself is unreachable (not a timeout
 * or a mid-request abort, which must never silently fall back to a host connection). */
function workerUnreachable(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string; message?: string }; message?: string; name?: string }
  if (e?.name === "AbortError") return false
  const code = e?.code ?? e?.cause?.code ?? ""
  const msg = `${e?.message ?? ""} ${e?.cause?.message ?? ""}`
  if (["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "ECONNRESET"].includes(code)) return true
  return /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|unable to connect|connection refused/i.test(msg)
}

/** Ask the worker for its current public egress IP. */
export async function workerEgressIp(): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 6_000)
  try {
    const res = await fetch(`${EGRESS_URL}/ip`, { signal: controller.signal, headers: egressAuthHeaders() })
    if (!res.ok) return null
    const data = (await res.json()) as { ip?: string }
    return data.ip ?? null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Perform one outbound request through the egress layer. Talks directly to the worker's
 * /fetch; only when the worker socket is unreachable does it fall back to a time-boxed host
 * fetch so development without Docker still works. A mid-call worker error never falls back
 * to the host (that would break the Docker isolation guarantee).
 */
export async function egress(req: EgressRequest): Promise<EgressResult> {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS)
  try {
    const res = await fetch(`${EGRESS_URL}/fetch`, {
      method: "POST",
      headers: egressAuthHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ ...req, timeoutMs: Math.min(req.timeoutMs ?? 8_000, 30_000) }),
      signal: controller.signal,
    })
    const raw = (await res.json().catch(() => null)) as Partial<EgressResult> | null
    const result = normalizeEgressResult(raw, started, res.ok ? undefined : `egress worker HTTP ${res.status}`)
    if (!res.ok && raw && raw.ok === false && typeof raw.error === "string") {
      result.error = `egress worker error: ${raw.error}`
    }
    return result
  } catch (err) {
    if (workerUnreachable(err)) {
      clearTimeout(timer)
      return hostFallback(req, started)
    }
    // Worker was healthy but failed mid-call: stay isolated, surface the failure.
    return normalizeEgressResult(
      null,
      started,
      `egress worker request failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  } finally {
    clearTimeout(timer)
  }
}

/** True when a non-2xx worker response is the worker's own JSON error envelope rather than
 * an upstream response piped through raw mode. */
async function workerErrorFrom(res: Response): Promise<EgressWorkerError | null> {
  const flagged = res.headers.get("x-ulcode-egress-error") === "1"
  const ct = res.headers.get("content-type") ?? ""
  if (!flagged && !ct.includes("application/json")) return null
  const clone = res.clone()
  const reader = clone.body?.getReader()
  if (!reader) return null
  let parsed: Record<string, unknown> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const readAll = (async () => {
      let text = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) text += new TextDecoder().decode(value)
      }
      return text
    })()
    const text = await Promise.race([
      readAll,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 250)
      }),
    ])
    if (text === null) {
      // Cancel the reader (not the locked stream) so the tee branch releases; do not await
      // the cancel promise itself (it settles only once the original branch is cancelled).
      void reader.cancel().catch(() => {})
      return null
    }
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (
    parsed &&
    parsed["ok"] === false &&
    typeof parsed["error"] === "string" &&
    typeof parsed["status"] === "number"
  ) {
    return new EgressWorkerError(parsed["error"], Number(parsed["status"]) || res.status)
  }
  return null
}

/**
 * Like `egress`, but returns the raw upstream `Response` instead of a parsed envelope.
 * Used by the OpenAI-compatible proxy so SSE streams (and exact status/headers) pass
 * through untouched. Routes through the Docker worker's raw mode, or a direct proxied
 * fetch when the worker is unavailable.
 */
export async function egressRaw(req: EgressRequest): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS)
  try {
    const res = await fetch(`${EGRESS_URL}/fetch`, {
      method: "POST",
      headers: egressAuthHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ ...req, raw: true, timeoutMs: Math.min(req.timeoutMs ?? 30_000, 600_000) }),
      signal: controller.signal,
    })
    if (!res.ok) {
      const workerErr = await workerErrorFrom(res)
      if (workerErr) {
        await res.body?.cancel().catch(() => {})
        throw workerErr
      }
    }
    return res
  } catch (err) {
    if (err instanceof EgressWorkerError) throw err
    if (!workerUnreachable(err)) throw err
    clearTimeout(timer)
    return hostFallbackRaw(req)
  } finally {
    clearTimeout(timer)
  }
}

/** Host fallback: direct proxied fetch with a timeout that also bounds the response body.
 * Returns a Response whose stream is aborted if the timeout fires after headers arrive. */
async function hostFallbackRaw(req: EgressRequest): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(req.timeoutMs ?? 30_000, 600_000))
  const init: RequestInit & { proxy?: string } = {
    method: req.method ?? "GET",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ulcode/1.0)", ...(req.headers ?? {}) },
    signal: controller.signal,
  }
  if (req.body) init.body = req.body
  if (req.proxy) init.proxy = req.proxy
  let res: Response
  try {
    res = await fetch(req.url, init)
  } catch (err) {
    clearTimeout(timer)
    throw err
  }
  if (!res.body) {
    clearTimeout(timer)
    return res
  }
  const reader = res.body.getReader()
  const stream = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          clearTimeout(timer)
          ctrl.close()
          return
        }
        if (value) ctrl.enqueue(value)
      } catch (err) {
        clearTimeout(timer)
        ctrl.error(err)
      }
    },
    async cancel(reason) {
      clearTimeout(timer)
      controller.abort()
      await reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers })
}

/** Time-boxed host-side fetch used only when the Docker worker is unavailable. */
async function hostFallback(req: EgressRequest, started: number): Promise<EgressResult> {
  const timeoutMs = Math.min(req.timeoutMs ?? 8_000, 30_000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const init: RequestInit & { proxy?: string } = {
      method: req.method ?? "GET",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; ulcode/1.0)", ...(req.headers ?? {}) },
      signal: controller.signal,
    }
    if (req.body) init.body = req.body
    // Bun's fetch honours `proxy`; Node ignores it unless a dispatcher is wired.
    if (req.proxy) init.proxy = req.proxy
    const res = await fetch(req.url, init)
    const body = (await res.text()).slice(0, 16 * 1024 * 1024)
    return {
      ok: res.ok,
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body,
      egressIp: null,
      ms: Date.now() - started,
    }
  } catch (err) {
    return {
      ok: false,
      status: 502,
      headers: {},
      body: "",
      egressIp: null,
      ms: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}
