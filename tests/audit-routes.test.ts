/**
 * Audit tests (routes): unclamped maxAttempts from HTTP inputs, x-api-key mismatch.
 * Run: bun test tests/audit-routes.test.ts
 */
import { describe, expect, test, mock } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

let capturedOpenAiOpts: Record<string, unknown> | undefined
let capturedSmartChatOpts: Record<string, unknown> | undefined

mock.module("../engine/openai-proxy.ts", () => ({
  proxyChat: async (_db: unknown, _body: unknown, opts: Record<string, unknown>) => {
    capturedOpenAiOpts = opts
    return Response.json({ ok: true })
  },
  proxyCompletions: async (_db: unknown, _body: unknown, opts: Record<string, unknown>) => {
    capturedOpenAiOpts = opts
    return Response.json({ ok: true })
  },
  proxyModels: async () => Response.json({ object: "list", data: [] }),
}))

mock.module("../engine/autopilot.ts", () => ({
  autopilotStatus: () => ({ running: false }),
  clampIntervalMs: (v: number | undefined) => v ?? 1000,
  runCycle: async () => ({ running: false }),
  smartChat: async (_db: unknown, opts: Record<string, unknown>) => {
    capturedSmartChatOpts = opts
    return { ok: true }
  },
  startAutoPilot: () => ({ running: true }),
  stopAutoPilot: () => ({ running: false }),
}))

const { openDb } = await import("../db.ts")
const { mintAccessToken } = await import("../engine/access-vault.ts")
const { openaiRoutes } = await import("../routes/openai.ts")
const { autopilotRoutes } = await import("../routes/autopilot.ts")

describe("FIX: maxAttempts from client is not clamped", () => {
  test("x-ulcode-max-attempts: 999999 reaches proxyChat unchanged", async () => {
    const db = openDb(":memory:")
    const { token } = mintAccessToken(db, "test")
    const app = openaiRoutes(db)
    const res = await app.request("http://local/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-ulcode-max-attempts": "999999",
      },
      body: JSON.stringify({ model: "m", messages: [] }),
    })
    expect(res.status).toBe(200)
    expect(capturedOpenAiOpts?.maxAttempts).toBe(10)
  })

  test("/api/autopilot/chat maxAttempts: 999999 reaches smartChat unchanged", async () => {
    const db = openDb(":memory:")
    const app = autopilotRoutes(db)
    const res = await app.request("http://local/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", maxAttempts: 999999 }),
    })
    expect(res.status).toBe(200)
    expect(capturedSmartChatOpts?.maxAttempts).toBe(10)
  })
})

describe("FIX: /v1 CORS allows x-api-key but routes only accept Authorization", () => {
  test("valid access token in x-api-key header is accepted", async () => {
    const db = openDb(":memory:")
    const { token } = mintAccessToken(db, "test")
    const app = openaiRoutes(db)
    const res = await app.request("http://local/models", {
      headers: { "x-api-key": token },
    })
    expect(res.status).toBe(200)
  })

  test("server CORS and openai routes both support x-api-key", () => {
    const serverSrc = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8")
    const routesSrc = readFileSync(join(import.meta.dir, "..", "routes", "openai.ts"), "utf8")
    expect(serverSrc).toContain("authorization, content-type, x-api-key")
    expect(routesSrc).toContain("x-api-key")
  })
})
