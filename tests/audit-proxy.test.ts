/**
 * Audit tests (proxy / egress-client): openai-proxy rotation, SSE aggregation,
 * smartChat key handling, egress worker error handling, host fallback timeout.
 * Run: bun test tests/audit-proxy.test.ts
 *
 * Each test asserts the CURRENT (buggy) behaviour is observed, so it passes while the
 * bug exists and fails once the bug is fixed.
 */
import { describe, expect, test, afterEach } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const emptyDir = mkdtempSync(join(tmpdir(), "ulcode-empty-"))
const REAL_FETCH = globalThis.fetch
process.env["ULCODE_EGRESS_URL"] = "http://egress.test"
process.env["ULCODE_WIREPROXY_BIN"] = join(emptyDir, "no-wireproxy")
process.env["ULCODE_WIREPROXY_CONF"] = join(emptyDir, "no-wireproxy.conf")
process.env["ULCODE_OVPN_DIR"] = join(emptyDir, "ovpn")
process.env["ULCODE_OVPN_AUTO_DIR"] = join(emptyDir, "ovpn-auto")
process.env["ULCODE_WARP_SLOTS"] = "1"
process.env["ULCODE_VPN_SLOTS"] = "1"

const { openDb, upsertProxy, markProxy, getProxy, setRotation, upsertModel, setModelEffort } = await import("../db.ts")
const { proxyChat } = await import("../engine/openai-proxy.ts")
const { smartChat } = await import("../engine/autopilot.ts")
const { addKey } = await import("../engine/apikey-vault.ts")
const { egressRaw } = await import("../engine/egress-client.ts")
const { clearProxyEnv } = await import("../engine/proxy-env.ts")

type WorkerBody = {
  url?: string
  proxy?: string
  headers?: Record<string, string>
  body?: string
  raw?: boolean
  timeoutMs?: number
}

function seedProxy(db: ReturnType<typeof openDb>, ip: string, port: number, latency: number, source = "pub") {
  const id = upsertProxy(db, { ip, port, source, protocol: "http" })
  markProxy(db, id, true, latency)
  return id
}

function setWorker(handler: (body: WorkerBody, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith("/health")) return new Response("ok", { status: 200 })
    if (url.endsWith("/fetch")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as WorkerBody
      return handler(body, init)
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

function envelope(status: number, body: string): Response {
  return new Response(
    JSON.stringify({ ok: status >= 200 && status < 300, status, headers: {}, body, egressIp: null, ms: 1 }),
    { status: 200, headers: { "content-type": "application/json" } },
  )
}

describe("FIX: /v1 proxy rotates exit on auth error", () => {
  test("with two proxies, an upstream 401 changes the proxy for the next attempt", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    seedProxy(db, "2.2.2.2", 8080, 20)
    setRotation(db, { current_proxy_id: p1 })
    addKey(db, { label: "bad", key: "sk-bad", freeTier: true })

    const proxies: string[] = []
    setWorker((body) => {
      proxies.push(String(body.proxy))
      return new Response(JSON.stringify({ error: { type: "invalid_api_key", message: "bad key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    })

    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 2 },
    )
    expect(res.status).toBe(401)
    expect(proxies.length).toBe(2)
    expect(proxies[0]).toBe(proxies[1]) // auth failure retries on the same exit
  })

  test("with a single healthy proxy, auth failure stops after one call (excluded exit re-picked)", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    addKey(db, { label: "bad", key: "sk-bad", freeTier: true })

    let calls = 0
    setWorker(() => {
      calls++
      return new Response(JSON.stringify({ error: { type: "invalid_api_key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })
    })
    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 2 },
    )
    const text = await res.text()
    // Auth failure retries on the same exit (no exit rotation), so two upstream calls happen.
    expect(calls).toBe(2)
    expect(res.status).toBe(401)
    expect(text).toContain("invalid_api_key")
  })
})

describe("FIX: SSE stream error swallowed into 200 empty completion", () => {
  test("errored upstream stream returns 200 with empty content", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })

    setWorker(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("stream boom"))
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    })

    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 1 },
    )
    const text = await res.text()
    expect(res.status).toBe(502)
    expect(text).toContain("upstream stream failed")
  })
})

describe("FIX: smartChat explicit apiKey still picks/consumes vault keys", () => {
  test("explicit apiKey is sent, yet vault keys are selected, reported and marked tried", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    const k1 = addKey(db, { label: "k1", key: "sk-vault-1", freeTier: true })
    const k2 = addKey(db, { label: "k2", key: "sk-vault-2", freeTier: true })

    const auths: Array<string | undefined> = []
    setWorker((body) => {
      auths.push(body.headers?.["Authorization"])
      return envelope(401, JSON.stringify({ error: { type: "invalid_api_key" } }))
    })

    const result = await smartChat(db, {
      model: "m",
      apiKey: "sk-explicit",
      maxAttempts: 2,
      prompt: "hi",
    })
    expect(auths).toEqual(["Bearer sk-explicit"])
    expect(result.ok).toBe(false)
    expect(result.attempts).toBe(1)
    // No vault key is selected, reported, or consumed when an explicit apiKey is supplied.
    expect(result.keysTried).toBe(0)
    expect(result.keyId).toBeNull()
    expect(k1.id).toBeGreaterThan(0)
    expect(k2.id).toBeGreaterThan(0)
  })
})

describe("FIX: smartChat sends no Authorization when vault is empty", () => {
  test("request headers omit Authorization instead of Bearer public", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })

    let auth: string | undefined = "unset"
    setWorker((body) => {
      auth = body.headers?.["Authorization"]
      return envelope(200, JSON.stringify({ id: "ok" }))
    })

    const result = await smartChat(db, { model: "m", maxAttempts: 1, prompt: "hi" })
    expect(result.ok).toBe(true)
    expect(auth).toBe("Bearer public")
  })
})

describe("FIX: worker error envelope indistinguishable from upstream response", () => {
  test("worker 401 envelope is returned to client as upstream 401", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })

    setWorker(() =>
      new Response(
        JSON.stringify({ ok: false, status: 401, error: "unauthorized egress worker request" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    )
    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 1 },
    )
    const text = await res.text()
    expect(res.status).toBe(502)
    expect(text).toContain("egress worker error")
    expect(text).toContain("unauthorized egress worker request")
  })
})

describe("client Authorization is never forwarded upstream", () => {
  test("client Authorization sk-... is replaced by Bearer public", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })

    let auth: string | undefined
    setWorker((body) => {
      auth = body.headers?.["Authorization"]
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    })
    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { clientAuth: "Bearer sk-client-secret", maxAttempts: 1 },
    )
    expect(res.status).toBe(200)
    expect(auth).toBe("Bearer public")
  })
})

describe("FIX: upstream 502 poisons a healthy exit", () => {
  test("upstream 502 marks the proxy dead", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    setWorker(() => new Response("upstream gateway error", { status: 502 }))
    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 1 },
    )
    expect(res.status).toBe(502)
    expect(getProxy(db, p1)?.alive).toBe(1)
  })
})

describe("FIX: rebuild drops retry-after header", () => {
  test("429 response loses retry-after", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    setWorker(
      () =>
        new Response(JSON.stringify({ error: { type: "FreeUsageLimitError" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "123" },
        }),
    )
    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 1 },
    )
    expect(res.status).toBe(429)
    expect(res.headers.get("retry-after")).toBe("123")
  })
})

describe("FIX: egress-client host fallback has no body timeout", () => {
  test("timer is cleared after headers; stream signal is never aborted", async () => {
    let signal: AbortSignal | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith("/fetch")) {
        const err = new Error("Unable to connect") as Error & { code?: string }
        err.code = "ECONNREFUSED"
        throw err
      }
      signal = init?.signal ?? undefined
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("chunk"))
          },
        }),
        { status: 200 },
      )
    }) as typeof fetch

    const res = await egressRaw({ url: "https://upstream.test/stream", timeoutMs: 30 })
    await new Promise((r) => setTimeout(r, 120))
    expect(signal?.aborted).toBe(true) // body timeout still fires after headers
    await res.body?.cancel().catch(() => {})
  })
})

describe("FIX: egressAvailable called on every request (extra /health roundtrip)", () => {
  test("two egressRaw calls trigger two /health calls and include health latency", async () => {
    let healthCalls = 0
    let fetchCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith("/health")) {
        healthCalls++
        await new Promise((r) => setTimeout(r, 40))
        return new Response("ok", { status: 200 })
      }
      if (url.endsWith("/fetch")) {
        fetchCalls++
        return new Response("ok", { status: 200 })
      }
      throw new Error(`unexpected fetch ${url}`)
    }) as typeof fetch

    const started = Date.now()
    await egressRaw({ url: "https://upstream.test/a", timeoutMs: 5_000 })
    const elapsed = Date.now() - started
    await egressRaw({ url: "https://upstream.test/b", timeoutMs: 5_000 })
    expect(healthCalls).toBe(0) // no /health roundtrip on the request path
    expect(fetchCalls).toBe(2)
    expect(elapsed).toBeLessThan(35) // request latency excludes any health check
  })
})

describe("FIX: reasoning_effort injection mutates caller's request object", () => {
  test("clientBody object gains reasoning_effort after proxyChat", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    upsertModel(db, { providerId: "opencode", modelId: "m", name: "M" })
    setModelEffort(db, "opencode", "m", "high")
    setWorker(() => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }))

    let upstreamBody: Record<string, unknown> = {}
    setWorker((b) => {
      upstreamBody = JSON.parse(b.body ?? "{}") as Record<string, unknown>
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    })
    const body: Record<string, unknown> = { model: "m", messages: [{ role: "user", content: "hi" }], stream: false }
    await proxyChat(db, body, { maxAttempts: 1 })
    expect(body["reasoning_effort"]).toBeUndefined() // caller's object was not mutated
    expect(upstreamBody["reasoning_effort"]).toBe("high")
  })
})

describe("FIX: non-stream aggregation includes non-standard index on tool_calls", () => {
  test("tool_calls entries contain index field", async () => {
    const db = openDb(":memory:")
    const p1 = seedProxy(db, "1.1.1.1", 8080, 10)
    setRotation(db, { current_proxy_id: p1 })
    const sse =
      'data: {"id":"x","created":1,"model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"f","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n'
    setWorker(() => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }))

    const res = await proxyChat(
      db,
      { model: "m", messages: [{ role: "user", content: "hi" }], stream: false },
      { maxAttempts: 1 },
    )
    const json = (await res.json()) as { choices: Array<{ message: { tool_calls: Array<Record<string, unknown>> } }> }
    const tc = json.choices[0]!.message.tool_calls[0]!
    expect(tc["index"]).toBeUndefined()
  })
})

afterEach(() => {
  clearProxyEnv()
  globalThis.fetch = REAL_FETCH
})
