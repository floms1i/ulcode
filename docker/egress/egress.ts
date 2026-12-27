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
 */

const MAX_BODY = 16 * 1024 * 1024 // 16 MiB cap so a large catalog (models.dev ~7 MiB) survives intact
const DEFAULT_TIMEOUT = 8_000

interface FetchRequest {
  url: string
  method?: string
  proxy?: string | null
  headers?: Record<string, string>
  body?: string | null
  timeoutMs?: number
  /** When true, pipe the raw upstream response (status + content-type + body) instead of the JSON envelope. */
  raw?: boolean
}

/** Read the request body with a hard byte cap. */
async function readBody(req: Request): Promise<string> {
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    chunks.push(value)
    total += value.byteLength
    if (total > MAX_BODY) {
      await reader.cancel().catch(() => {})
      break
    }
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

const server = Bun.serve({
  port: Number(process.env["EGRESS_PORT"] ?? 28090),
  async fetch(req) {
    const url = new URL(req.url)

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true })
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
      } catch {
        return Response.json({ ok: false, error: "invalid json body" }, { status: 400 })
      }
      if (!body.url) return Response.json({ ok: false, error: "url is required" }, { status: 400 })

      const timeoutMs = Math.min(body.timeoutMs ?? DEFAULT_TIMEOUT, 30_000)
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
        // passthrough). Headers are received by now, so clear the abort timer to avoid cutting
        // a long-lived stream; only content-type is preserved (Bun already decoded encoding).
        if (body.raw) {
          clearTimeout(timer)
          const headers = new Headers()
          const ct = res.headers.get("content-type")
          if (ct) headers.set("content-type", ct)
          // Keep the rate-limit hint so callers can stamp the exit's quota window.
          const ra = res.headers.get("retry-after")
          if (ra) headers.set("retry-after", ra)
          return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
        }

        const text = (await res.text()).slice(0, MAX_BODY)
        return Response.json({
          ok: res.ok,
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: text,
          egressIp: await echoIp(body.proxy),
          ms: Date.now() - started,
        })
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - started },
          { status: 502 },
        )
      } finally {
        clearTimeout(timer)
      }
    }

    return Response.json({ ok: false, error: "not found" }, { status: 404 })
  },
})

console.log(`[ulcode-egress] listening on :${server.port}`)
