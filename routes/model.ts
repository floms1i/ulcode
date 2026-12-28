/**
 * ulcode/routes/model.ts — available-model registry surface: list, sync, toggle, and
 * quota testing. The catalog is data-driven from the OpenCode gateway; "test" probes each
 * model to see whether it is currently limited by the free-tier quota.
 */
import { Hono } from "hono"
import { models, summary, syncFromGateway, toggle } from "../engine/models.ts"
import { testAll, testModel } from "../engine/quota-test.ts"
import { setModelEffort } from "../db.ts"
import { jsonObject } from "./body.ts"
import type { Database } from "bun:sqlite"

export function modelRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /api/models — list with optional filters (provider, free, enabled, quota).
  app.get("/", (c) => {
    const providerId = c.req.query("provider") ?? undefined
    const freeOnly = c.req.query("free") === "1"
    const enabledOnly = c.req.query("enabled") === "1"
    const quotaState = c.req.query("quota") ?? undefined
    return c.json({
      ok: true,
      models: models(db, { providerId, freeOnly, enabledOnly, quotaState }),
      summary: summary(db),
    })
  })

  // POST /api/models/sync — refresh the catalog from the OpenCode gateway via egress.
  app.post("/sync", async (c) => {
    const result = await syncFromGateway(db)
    return c.json({ ok: result.error === undefined, ...result, summary: summary(db) })
  })

  // POST /api/models/test — probe every (or only free) model for quota limits.
  app.post("/test", async (c) => {
    const body = await jsonObject(c)
    const result = await testAll(db, { freeOnly: body["freeOnly"] === true })
    return c.json({
      ok: true,
      tested: result.tested,
      okCount: result.ok,
      limited: result.limited,
      unavailable: result.unavailable,
      auth: result.auth,
      unknown: result.unknown,
      summary: summary(db),
    })
  })

  // POST /api/models/:model/test — probe a single model.
  app.post("/:model/test", async (c) => {
    const modelId = c.req.param("model")
    const result = await testModel(db, modelId)
    return c.json({ ok: true, ...result })
  })

  // POST /api/models/:provider/:model/toggle — enable/disable routability.
  app.post("/:provider/:model/toggle", async (c) => {
    const provider = c.req.param("provider")
    const model = c.req.param("model")
    const body = await jsonObject(c)
    const enabled = body["enabled"] !== false
    const ok = toggle(db, provider, model, enabled)
    return c.json({ ok, provider, model, enabled }, ok ? 200 : 404)
  })

  // POST /api/models/:provider/:model/effort — set the server-side default reasoning effort
  // injected for this model when a client does not send its own. Body: { effort: "default"|"off"|"low"|"medium"|"high"|"max" }.
  app.post("/:provider/:model/effort", async (c) => {
    const provider = c.req.param("provider")
    const model = c.req.param("model")
    const body = await jsonObject(c)
    const allowed = new Set(["default", "off", "low", "medium", "high", "max"])
    const effort = typeof body["effort"] === "string" ? body["effort"] : ""
    if (!allowed.has(effort)) {
      return c.json({ ok: false, error: `effort must be one of: ${[...allowed].join(", ")}` }, 400)
    }
    // "off" stores as "off" and injects "none"-style low effort; "default" clears the override.
    const ok = setModelEffort(db, provider, model, effort)
    return c.json({ ok, provider, model, effort }, ok ? 200 : 404)
  })

  return app
}