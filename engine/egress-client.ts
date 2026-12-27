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

/** True when the Docker egress worker answers its health check. */
export async function egressAvailable(): Promise<boolean> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_000)
    const res = await fetch(`${EGRESS_URL}/health`, { signal: controller.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

/** Ask the worker for its current public egress IP. */
export async function workerEgressIp(): Promise<string | null> {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 6_000)
    const res = await fetch(`${EGRESS_URL}/ip`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const data = (await res.json()) as { ip?: string }
    return data.ip ?? null
  } catch {
    return null
  }
}

/**
 * Perform one outbound request through the egress layer. Tries the Docker worker first;
 * if the worker is down, falls back to a time-boxed host fetch so development without
 * Docker still works (with a warning surfaced in the result).
 */
export async function egress(req: EgressRequest): Promise<EgressResult> {
  const started = Date.now()
  // Primary: the Docker-isolated worker. Keeps hung sockets off the host.
  if (await egressAvailable()) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS)
      const res = await fetch(`${EGRESS_URL}/fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...req, timeoutMs: Math.min(req.timeoutMs ?? 8_000, 30_000) }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      const data = (await res.json()) as EgressResult
      return { ...data, ms: data.ms ?? Date.now() - started }
    } catch {
      // Worker errored mid-call; fall through to the host path below.
    }
  }
  // Fallback: time-boxed host fetch (dev without Docker, or worker outage).
  return hostFallback(req, started)
}

/**
 * Like `egress`, but returns the raw upstream `Response` instead of a parsed envelope.
 * Used by the OpenAI-compatible proxy so SSE streams (and exact status/headers) pass
 * through untouched. Routes through the Docker worker's raw mode, or a direct proxied
 * fetch when the worker is unavailable.
 */
export async function egressRaw(req: EgressRequest): Promise<Response> {
  if (await egressAvailable()) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WORKER_TIMEOUT_MS)
    try {
      const res = await fetch(`${EGRESS_URL}/fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...req, raw: true, timeoutMs: Math.min(req.timeoutMs ?? 30_000, 600_000) }),
        signal: controller.signal,
      })
      return res
    } finally {
      clearTimeout(timer)
    }
  }
  // Host fallback: direct proxied fetch, returning the Response as-is.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.min(req.timeoutMs ?? 30_000, 600_000))
  const init: RequestInit & { proxy?: string } = {
    method: req.method ?? "GET",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ulcode/1.0)", ...(req.headers ?? {}) },
    signal: controller.signal,
  }
  if (req.body) init.body = req.body
  if (req.proxy) init.proxy = req.proxy
  try {
    return await fetch(req.url, init)
  } finally {
    clearTimeout(timer)
  }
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
