/**
 * ulcode/routes/apikey.ts — API key vault surface: list, add, lock/unlock, remove.
 */
import { Hono } from "hono"
import { addKey, keys, removeKey, toggleLock } from "../engine/apikey-vault.ts"
import type { Database } from "bun:sqlite"

export function apikeyRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /api/keys — every key with its lock state and preview.
  app.get("/", (c) => c.json({ ok: true, keys: keys(db) }))

  // POST /api/keys — register a new key.
  app.post("/", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    if (!body.key || typeof body.key !== "string") return c.json({ ok: false, error: "key is required" }, 400)
    const row = addKey(db, {
      label: typeof body.label === "string" ? body.label : "ulcode key",
      provider: typeof body.provider === "string" ? body.provider : "opencode",
      key: body.key,
      freeTier: body.freeTier === true,
    })
    return c.json({ ok: true, key: row }, 201)
  })

  // POST /api/keys/:id/lock — lock or unlock a key.
  app.post("/:id/lock", async (c) => {
    const id = Number(c.req.param("id"))
    const body = await c.req.json().catch(() => ({}))
    const locked = body.locked !== false
    const ok = toggleLock(db, id, locked)
    return c.json({ ok, locked }, ok ? 200 : 404)
  })

  // DELETE /api/keys/:id — remove a key.
  app.delete("/:id", (c) => {
    const id = Number(c.req.param("id"))
    const ok = removeKey(db, id)
    return c.json({ ok }, ok ? 200 : 404)
  })

  return app
}
