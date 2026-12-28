/**
 * Audit tests (IP routes): unclamped limit/maxLatencyMs/concurrency pass-through.
 * Run: bun test tests/audit-routes-ip.test.ts
 */
import { describe, expect, test, mock } from "bun:test"

let validateOpts: Record<string, unknown> | undefined
let sweepOpts: Record<string, unknown> | undefined

mock.module("../engine/validator.ts", () => ({
  validateAll: async (_db: unknown, opts: Record<string, unknown>) => {
    validateOpts = opts
    return { validated: 0, dead: 0, fastest: null }
  },
}))

mock.module("../engine/quota-sweep.ts", () => ({
  sweepQuota: async (_db: unknown, opts: Record<string, unknown>) => {
    sweepOpts = opts
    return { swept: 0, fresh: 0, limited: 0, dead: 0, winners: [] }
  },
}))

const { openDb } = await import("../db.ts")
const { ipRoutes } = await import("../routes/ip.ts")

describe("FIX: /api/ip/validate & /api/ip/sweep accept negative/unbounded limits", () => {
  test("/validate forwards limit=-1 and maxLatencyMs=-5 unchanged", async () => {
    const db = openDb(":memory:")
    const app = ipRoutes(db)
    const res = await app.request("http://local/validate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: -1, maxLatencyMs: -5 }),
    })
    expect(res.status).toBe(200)
    expect(validateOpts?.limit).toBe(1)
    expect(validateOpts?.maxLatencyMs).toBe(1)
  })

  test("/sweep forwards limit=-1 and concurrency=-3 unchanged", async () => {
    const db = openDb(":memory:")
    const app = ipRoutes(db)
    const res = await app.request("http://local/sweep", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ limit: -1, concurrency: -3 }),
    })
    expect(res.status).toBe(200)
    expect(sweepOpts?.limit).toBe(1)
    expect(sweepOpts?.concurrency).toBe(1)
  })
})
