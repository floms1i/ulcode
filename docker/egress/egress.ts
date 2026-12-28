/**
 * ulcode/docker/egress/egress.ts — the isolated egress worker.
 *
 * This runs INSIDE its own Docker container with a private network namespace and
 * resource limits. Every outbound IP connection (scraping proxy lists, validating
 * exits, probing the OpenCode gateway) is dispatched here so a hung TCP handshake or
 * a leaked socket only kills this container — never the host's SSH or the VPS itself.
 *
 * Endpoints:
 *   GET  /health        -> { ok: true }
 *   GET  /ip            -> the container's current public egress IP (JSON)
 *   POST /fetch         -> { url, method?, proxy?, headers?, body?, timeoutMs? }
 *                         makes the request through `proxy` when given, and returns
 *                         { ok, status, headers, body (truncated), egressIp, ms }.
 *
 * When ULCODE_EGRESS_TOKEN is set, /ip and /fetch require `Authorization: Bearer <token>`.
 */
import { timingSafeEqual } from "node:crypto"

const MAX_BODY = 16 * 1024 * 1024 // 16 MiB cap so a large catalog (models.dev ~7 MiB) survives intact
const DEFAULT_TIMEOUT = 8_000
const EGRESS_TOKEN = process.env["ULCODE_EGRESS_TOKEN"] ?? process.env["EGRESS_TOKEN"] ?? ""
const EGRESS_HOST = process.env["EGRESS_HOST"] ?? (EGRESS_TOKEN ? "0.0.0.0" : "127.0.0.1")
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"])
if (!EGRESS_TOKEN && !LOOPBACK_HOSTS.has(EGRESS_HOST)) {
  throw new Error("ULCODE_EGRESS_TOKEN is required when the egress worker binds a non-loopback interface")
}

interface FetchRequest {
  url: string
  method?: string
  proxy?: string | null
  headers?: Record<string, string>
  body?: string | null
  timeoutMs?: number
  /** When true, pipe the raw upstream response (status + content-type + body) instead of the JSON envelope. */
  raw?: boolean
  /** Opt-in: report the worker's observed egress IP (costs one extra api.ipify.org call). */
  wantEgressIp?: boolean
}

/** Read the request body with a hard byte cap; throws when the cap is exceeded. */
async function readBody(req: Request): Promise<string> {
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    if (total + value.byteLength > MAX_BODY) {
      await reader.cancel().catch(() => {})
      throw new Error("request body too large")
    }
    chunks.push(value)
    total += value.byteLength
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))))
}

/** Read an upstream response stream with a hard byte cap (never buffers the whole body first). */
async function readTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ""
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = maxBytes - total
      if (remaining <= 0) {
        await reader.cancel().catch(() => {})
        break
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining))
        total += remaining
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch (err) {
    if (chunks.length === 0) throw err
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))))
}

/** Echo the worker's own public IP, used to confirm a rotation actually changed the exit. */
async function echoIp(proxy?: string | null): Promise<string | null> {
  try {
    const ip = await fetchText("https://api.ipify.org?format=json", proxy, 6_000)
    const parsed = JSON.parse(ip) as { ip?: string }
    return parsed.ip ?? null
  } catch {
    return null
  }
}

/** Minimal fetch-through-proxy helper shared by /fetch and /ip. */
async function fetchText(url: string, proxy: string | null | undefined, timeoutMs: number): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const init: RequestInit & { proxy?: string } = { signal: controller.signal }
    if (proxy) init.proxy = proxy
    const res = await fetch(url, init)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** Constant-time bearer-token check for worker endpoints when a token is configured. */
function authorized(req: Request): boolean {
  if (!EGRESS_TOKEN) return true
  const provided = req.headers.get("authorization") ?? ""
  const expected = `Bearer ${EGRESS_TOKEN}`
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Full error envelope so callers always get the documented EgressResult shape. */
function errorEnvelope(started: number, error: string, status = 502): Response {
  return Response.json(
    {
      ok: false,
      status,
      headers: {},
      body: "",
      egressIp: null,
      ms: Date.now() - started,
      error,
    },
    { status, headers: { "x-ulcode-egress-error": "1" } },
  )
}

const server = Bun.serve({
  hostname: EGRESS_HOST,
  port: Number(process.env["EGRESS_PORT"] ?? 28090),
  async fetch(req) {
    const url = new URL(req.url)

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true })
    }

    if ((req.method === "GET" && url.pathname === "/ip") || (req.method === "POST" && url.pathname === "/fetch")) {
      if (!authorized(req)) {
        return errorEnvelope(Date.now(), "unauthorized egress worker request", 401)
      }
    }

    if (req.method === "GET" && url.pathname === "/ip") {
      const ip = await echoIp()
      return Response.json({ ip })
    }

    if (req.method === "POST" && url.pathname === "/fetch") {
      const started = Date.now()
      let body: FetchRequest
      try {
        body = JSON.parse(await readBody(req)) as FetchRequest
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return errorEnvelope(started, msg === "request body too large" ? msg : "invalid json body", msg === "request body too large" ? 413 : 400)
      }
      if (!body || typeof body.url !== "string" || !body.url) return errorEnvelope(started, "url is required", 400)
      try {
        const target = new URL(body.url)
        if (target.protocol !== "http:" && target.protocol !== "https:") {
          return errorEnvelope(started, "only http(s) urls are allowed", 400)
        }
      } catch {
        return errorEnvelope(started, "invalid url", 400)
      }

      const timeoutMs = Math.max(1, Math.min(body.timeoutMs ?? DEFAULT_TIMEOUT, 30_000))
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const init: RequestInit & { proxy?: string } = {
          method: body.method ?? "GET",
          headers: { "User-Agent": "Mozilla/5.0 (compatible; ulcode-egress/1.0)", ...(body.headers ?? {}) },
          signal: controller.signal,
        }
        if (body.body) init.body = body.body
        if (body.proxy) init.proxy = body.proxy

        const res = await fetch(body.url, init)

        // Raw mode: pipe the upstream response straight through (for SSE streaming or exact
        // passthrough). Reset an idle timeout for the body stream so a stalled stream cannot
        // hang the worker forever after headers have arrived.
        if (body.raw) {
          clearTimeout(timer)
          const headers = new Headers()
          const ct = res.headers.get("content-type")
          if (ct) headers.set("content-type", ct)
          // Keep the rate-limit hint so callers can stamp the exit's quota window.
          const ra = res.headers.get("retry-after")
          if (ra) headers.set("retry-after", ra)
          if (!res.body) return new Response(null, { status: res.status, statusText: res.statusText, headers })

          const reader = res.body.getReader()
          let idleTimer: ReturnType<typeof setTimeout> | null = null
          const clearIdle = () => {
            if (idleTimer) clearTimeout(idleTimer)
            idleTimer = null
          }
          const armIdle = () => {
            clearIdle()
            idleTimer = setTimeout(() => {
              controller.abort()
              void reader.cancel().catch(() => {})
            }, timeoutMs)
          }
          const stream = new ReadableStream<Uint8Array>({
            start(ctrl) {
              armIdle()
              void ctrl
            },
            async pull(ctrl) {
              try {
                const { done, value } = await reader.read()
                clearIdle()
                if (done) {
                  ctrl.close()
                  return
                }
                armIdle()
                if (value) ctrl.enqueue(value)
              } catch (err) {
                clearIdle()
                ctrl.error(err)
              }
            },
            async cancel(reason) {
              clearIdle()
              controller.abort()
              await reader.cancel(reason).catch(() => {})
            },
          })
          return new Response(stream, { status: res.status, statusText: res.statusText, headers })
        }

        const text = await readTextCapped(res, MAX_BODY)
        return Response.json({
          ok: res.ok,
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: text,
          egressIp: body.wantEgressIp === true ? await echoIp(body.proxy) : null,
          ms: Date.now() - started,
        })
      } catch (err) {
        return errorEnvelope(started, err instanceof Error ? err.message : String(err), 502)
      } finally {
        clearTimeout(timer)
      }
    }

    return errorEnvelope(Date.now(), "not found", 404)
  },
})

console.log(`[ulcode-egress] listening on :${server.port}`)
