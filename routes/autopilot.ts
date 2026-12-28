/**
 * ulcode/routes/autopilot.ts — control surface for the hands-off engine.
 * Start/stop the background health loop, trigger a cycle on demand, and fire a smart
 * gateway chat that rotates IP + key automatically on a free-tier limit.
 */
import { Hono } from "hono"
import { autopilotStatus, clampIntervalMs, runCycle, smartChat, startAutoPilot, stopAutoPilot } from "../engine/autopilot.ts"
import { jsonObject } from "./body.ts"
import type { Database } from "bun:sqlite"

export function autopilotRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /api/autopilot/status — is the loop running, and what did it last do?
  app.get("/status", (c) => c.json({ ok: true, autopilot: autopilotStatus() }))

  // POST /api/autopilot/start — begin (or resume) the background health loop.
  app.post("/start", async (c) => {
    const body = await jsonObject(c)
    const intervalMs =
      typeof body["intervalMs"] === "number" ? clampIntervalMs(body["intervalMs"]) : undefined
    const s = startAutoPilot(db, { intervalMs })
    return c.json({ ok: true, autopilot: s })
  })

  // POST /api/autopilot/stop — pause the background loop.
  app.post("/stop", (c) => c.json({ ok: true, autopilot: stopAutoPilot() }))

  // POST /api/autopilot/cycle — run one scrape+validate+rotate health cycle now.
  app.post("/cycle", async (c) => {
    const s = await runCycle(db)
    return c.json({ ok: true, autopilot: s })
  })

  // POST /api/autopilot/chat — one gateway call that auto-rotates IP + key on limit.
  app.post("/chat", async (c) => {
    const body = await jsonObject(c)
    if (typeof body["model"] !== "string" || !body["model"]) {
      return c.json({ ok: false, error: "model is required" }, 400)
    }
    const rawAttempts = body["maxAttempts"]
    const maxAttempts =
      typeof rawAttempts === "number" && Number.isFinite(rawAttempts)
        ? Math.max(1, Math.min(10, Math.floor(rawAttempts)))
        : undefined
    const result = await smartChat(db, {
      model: body["model"],
      provider: typeof body["provider"] === "string" ? body["provider"] : "opencode",
      apiKey: typeof body["apiKey"] === "string" ? body["apiKey"] : undefined,
      maxAttempts,
      prompt: typeof body["prompt"] === "string" ? body["prompt"] : undefined,
    })
    return c.json({ ...result })
  })

  return app
}