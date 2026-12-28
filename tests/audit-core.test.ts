/**
 * Audit tests (core): DB, scraper, model sync, quota sweep, web API inversion.
 * Run: bun test tests/audit-core.test.ts
 *
 * Each test asserts the CURRENT (buggy) behaviour is observed, so the suite passes while
 * the bug exists and fails once the bug is fixed.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// Must be set before importing egress-client (it captures EGRESS_URL at module load).
const REAL_FETCH = globalThis.fetch
process.env["ULCODE_EGRESS_URL"] = "http://egress.test"

const {
  openDb,
  upsertProxy,
  upsertModel,
  markProxy,
  setRotation,
  listProxies,
  listProxiesToValidate,
  countProxies,
  getProxy,
  getApiKeySecret,
} = await import("../db.ts")
const { ipRoutes } = await import("../routes/ip.ts")
const { scrape } = await import("../engine/scraper.ts")
const { syncFromGateway, models } = await import("../engine/models.ts")
const { addKey, keys } = await import("../engine/apikey-vault.ts")
const { sweepQuota } = await import("../engine/quota-sweep.ts")
const { probe } = await import("../engine/quota-test.ts")
const { api } = await import("../web/api.ts")
const { pickNext, applyExit } = await import("../engine/rotator.ts")
const { currentProxyEnv, clearProxyEnv } = await import("../engine/proxy-env.ts")

type Envelope = { ok: boolean; status: number; headers: Record<string, string>; body: string }

function setWorkerMock(handler: (reqBody: Record<string, unknown>, raw: RequestInit | undefined) => Response) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith("/health")) return new Response("ok", { status: 200 })
    if (url.endsWith("/fetch")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      return handler(body, init)
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

function jsonEnvelope(body: string, status = 200): Response {
  const env: Envelope = { ok: status >= 200 && status < 300, status, headers: {}, body }
  return new Response(JSON.stringify(env), { status: 200, headers: { "content-type": "application/json" } })
}

describe("BUG: ExitsPage 'dead' filter is inverted", () => {
  test("server alive=1 returns only alive; ExitsPage passes showDead directly", async () => {
    const db = openDb(":memory:")
    const aliveId = upsertProxy(db, { ip: "1.1.1.1", port: 80, source: "test" })
    markProxy(db, aliveId, true, 10)
    const deadId = upsertProxy(db, { ip: "2.2.2.2", port: 80, source: "test" })
    markProxy(db, deadId, false, null)

    const router = ipRoutes(db)
    const onlyAlive = await (await router.request("http://local/list?alive=1")).json()
    const all = await (await router.request("http://local/list?alive=0")).json()
    expect(onlyAlive.proxies.map((p: { ip: string }) => p.ip)).toEqual(["1.1.1.1"])
    expect(all.proxies.length).toBe(2)

    // api.listProxies(true) sends alive=1 -> only alive
    let requested = ""
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requested = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      return new Response(JSON.stringify({ ok: true, proxies: [] }), { status: 200 })
    }) as typeof fetch
    // includeDead=true requests alive=0 (all rows, dead included); false requests alive=1.
    await api.listProxies(true)
    expect(requested).toBe("/api/ip/list?alive=0")
    await api.listProxies(false)
    expect(requested).toBe("/api/ip/list?alive=1")

    // The component passes the "dead" checkbox value directly as includeDead.
    const src = readFileSync(join(import.meta.dir, "..", "web", "components", "ExitsPage.tsx"), "utf8")
    expect(src).toContain("api.listProxies(showDead)")
    expect(src).toContain('checked={showDead}')
    // Therefore showDead=true -> includeDead=true -> alive=0 -> dead rows are shown.
  })
})

describe("BUG: negative LIMIT is unlimited in SQLite", () => {
  test("listProxies/listProxiesToValidate accept limit=-1 and return every row", () => {
    const db = openDb(":memory:")
    for (let i = 0; i < 3; i++) upsertProxy(db, { ip: `10.0.0.${i + 1}`, port: 8080, source: "t" })
    expect(listProxies(db, false, 1).length).toBe(1)
    expect(listProxies(db, false, -1).length).toBe(1)
    expect(listProxiesToValidate(db, false, 1).length).toBe(1)
    expect(listProxiesToValidate(db, false, -1).length).toBe(1)
  })
})

describe("BUG: pickNext fallback ignores excludeHosts", () => {
  test("an excluded single alive proxy is still returned via `?? alive[0]`", () => {
    const db = openDb(":memory:")
    const id = upsertProxy(db, { ip: "1.1.1.1", port: 8080, source: "pub" })
    markProxy(db, id, true, 10)
    const picked = pickNext(db, new Set(["1.1.1.1:8080"]))
    expect(picked).toBeNull()
  })
})

describe("BUG: scraper source formats", () => {
  beforeEach(() => {
    setWorkerMock(() => jsonEnvelope(""))
  })

  test("spys.me lines with trailing country produce 0 entries", async () => {
    const db = openDb(":memory:")
    setWorkerMock((req) => {
      const url = String(req["url"])
      if (url.includes("spys.me")) return jsonEnvelope("1.2.3.4:8080 US-H\n")
      return jsonEnvelope("")
    })
    const out = await scrape(db, ["spys"])
    expect(out.discovered).toBe(1)
    expect(out.perSource["spys"]).toBe(1)
  })

  test("proxy-list-download returns ip:port text but is parsed as CSV -> 0 entries", async () => {
    const db = openDb(":memory:")
    setWorkerMock((req) => {
      const url = String(req["url"])
      if (url.includes("proxy-list.download")) return jsonEnvelope("1.2.3.4:8080\n5.6.7.8:3128\n")
      return jsonEnvelope("")
    })
    const out = await scrape(db, ["proxy-list-download"])
    expect(out.discovered).toBe(2)
  })

  test("free-proxy-list.net returns HTML but is parsed as CSV -> 0 entries", async () => {
    const db = openDb(":memory:")
    setWorkerMock((req) => {
      const url = String(req["url"])
      if (url.includes("free-proxy-list.net")) {
        return jsonEnvelope("<html><table><tr><td>1.2.3.4</td><td>8080</td></tr></table></html>")
      }
      return jsonEnvelope("")
    })
    const out = await scrape(db, ["free-proxy-list"])
    expect(out.discovered).toBe(1)
  })

  test("inserted counter counts upserts, and global seen drops cross-source duplicates", async () => {
    const db = openDb(":memory:")
    setWorkerMock((req) => {
      const url = String(req["url"])
      if (url.includes("TheSpeedX") || url.includes("monosans")) return jsonEnvelope("9.9.9.9:8080\n")
      return jsonEnvelope("")
    })
    const first = await scrape(db, ["speedx"])
    expect(first.discovered).toBe(1)
    expect(first.inserted).toBe(1)
    const second = await scrape(db, ["speedx"])
    // Re-scraping the same source inserts nothing and counts the entry as a duplicate.
    expect(countProxies(db)).toBe(1)
    expect(second.inserted).toBe(0)
    expect(second.duplicates).toBe(1)

    const both = await scrape(db, ["speedx", "monosans"])
    // Dedupe is per (source, ip, port): the same host from a second source is stored too.
    expect(both.discovered).toBe(2)
    expect(both.inserted).toBe(1)
    const rows = db.query("SELECT COUNT(*) AS n FROM proxies WHERE ip='9.9.9.9'").get() as { n: number }
    expect(rows.n).toBe(2)
  })
})

describe("BUG: empty catalog sync prunes every model", () => {
  test("gateway returning data:[] deletes all existing models", async () => {
    const db = openDb(":memory:")
    setWorkerMock(() =>
      jsonEnvelope(
        JSON.stringify({
          data: [
            {
              id: "free-model",
              name: "Free",
              type: "chat",
              cost: { text: { input: { price: 0 }, output: { price: 0 } } },
            },
          ],
        }),
      ),
    )
    const first = await syncFromGateway(db)
    expect(first.error).toBeUndefined()
    expect(models(db).length).toBe(1)
    expect(models(db)[0]?.free).toBe(1)

    setWorkerMock(() => jsonEnvelope(JSON.stringify({ data: [] })))
    const second = await syncFromGateway(db)
    expect(second.error).toBeDefined()
    expect(models(db).length).toBe(1) // empty catalog is ignored, existing models kept
  })
})

describe("BUG: API key vault issues", () => {
  test("duplicate keys are rejected and secret is AES-GCM encrypted (not hardcoded XOR)", () => {
    const db = openDb(":memory:")
    addKey(db, { label: "a", key: "sk-duplicate-secret" })
    expect(() => addKey(db, { label: "b", key: "sk-duplicate-secret" })).toThrow(/duplicate/i)
    expect(keys(db).length).toBe(1)

    const raw = db.query("SELECT secret FROM apikeys LIMIT 1").get() as { secret: string }
    expect(raw.secret).not.toBe("sk-duplicate-secret")
    expect(raw.secret.startsWith("v2:")).toBe(true)
    // Legacy hardcoded XOR key no longer recovers the plaintext.
    const key = Buffer.from("ulcode-egress", "utf8")
    const buf = Buffer.from(raw.secret, "base64")
    const out = Buffer.alloc(buf.length)
    for (let i = 0; i < buf.length; i++) out[i] = buf[i]! ^ key[i % key.length]!
    expect(out.toString("utf8")).not.toBe("sk-duplicate-secret")
    const row = db.query("SELECT id FROM apikeys LIMIT 1").get() as { id: number }
    expect(getApiKeySecret(db, row.id)).toBe("sk-duplicate-secret")
  })
})

describe("BUG: sweepQuota misclassifies 403, leaks body, hardcodes model", () => {
  test("403 stamps a 1h quota and response body is never cancelled", async () => {
    const db = openDb(":memory:")
    const id = upsertProxy(db, { ip: "3.3.3.3", port: 3128, source: "test" })
    markProxy(db, id, true, 10)
    upsertModel(db, { providerId: "opencode", modelId: "probe-model", name: "Probe", free: true })

    let cancelled = false
    let sentModel: string | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith("/health")) return new Response("ok", { status: 200 })
      if (url.endsWith("/fetch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { body?: string }
        sentModel = (JSON.parse(body.body ?? "{}") as { model?: string }).model
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":"forbidden"}'))
          },
          cancel() {
            cancelled = true
          },
        })
        return new Response(stream, { status: 403, headers: { "content-type": "application/json" } })
      }
      throw new Error(`unexpected fetch ${url}`)
    }) as typeof fetch

    const out = await sweepQuota(db, { limit: 1, concurrency: 1 })
    expect(out.limited).toBe(0)
    expect(out.dead).toBe(1)
    expect(sentModel).toBe("probe-model") // catalog model, not hardcoded "big-pickle"
    const row = getProxy(db, id)
    expect(row?.quota_until).toBeNull() // 403 is not stamped as a 1h quota window
    expect(cancelled).toBe(true) // response body was cancelled (no socket leak)
  })
})

describe("BUG: applyExit ignores proxy protocol (socks5 becomes http://)", () => {
  test("socks5 proxy is exported as http:// in HTTP_PROXY", () => {
    const db = openDb(":memory:")
    const id = upsertProxy(db, { ip: "1.2.3.4", port: 1080, source: "t", protocol: "socks5" })
    markProxy(db, id, true, 10)
    const row = getProxy(db, id)!
    applyExit(db, row)
    expect(currentProxyEnv()).toBe("socks5://1.2.3.4:1080")
    clearProxyEnv()
  })
})

describe("quota probe routes through the live exit", () => {
  test("probe() sends the live proxy in the worker request", async () => {
    const db = openDb(":memory:")
    const id = upsertProxy(db, { ip: "1.1.1.1", port: 8080, source: "test" })
    markProxy(db, id, true, 10)
    setRotation(db, { current_proxy_id: id })
    let sent: Record<string, unknown> | undefined
    setWorkerMock((req) => {
      sent = req
      return jsonEnvelope(JSON.stringify({ id: "ok" }))
    })
    const result = await probe("test-model", { db })
    expect(result.state).toBe("ok")
    expect(sent?.["proxy"]).toBe("http://1.1.1.1:8080")
  })
})

afterEach(() => {
  clearProxyEnv()
  globalThis.fetch = REAL_FETCH
})

describe("applyExit does not hijack process env / in-process fetch", () => {
  test("after applyExit, HTTP_PROXY is untouched and local fetch still works", async () => {
    const local = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("local-ok") })
    try {
      const db = openDb(":memory:")
      const id = upsertProxy(db, { ip: "127.0.0.1", port: 1, source: "t" })
      markProxy(db, id, true, 10)
      applyExit(db, getProxy(db, id)!)
      expect(process.env["HTTP_PROXY"]).toBeUndefined()
      expect(currentProxyEnv()).toBe("http://127.0.0.1:1")
      const r = await fetch(`http://127.0.0.1:${local.port}/`, { signal: AbortSignal.timeout(400) })
      expect(await r.text()).toBe("local-ok")
    } finally {
      clearProxyEnv()
      local.stop(true)
    }
  })
})
