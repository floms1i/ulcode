/**
 * ulcode/routes/apikey.ts — API key vault surface: list, add, lock/unlock, remove.
 */
import { Hono } from "hono"
import { addKey, keys, removeKey, toggleLock } from "../engine/apikey-vault.ts"
import { jsonObject } from "./body.ts"
import type { ApiKeyRow } from "../db.ts"
import type { Database } from "bun:sqlite"

/** Strip the secret and key hash before sending a vault key to the dashboard. */
function publicKey(k: ApiKeyRow): Omit<ApiKeyRow, "secret" | "key_hash"> {
  const { secret: _secret, key_hash: _hash, ...rest } = k
  return rest
}

export function apikeyRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /api/keys — every key with its lock state and preview (no secret material).
  app.get("/", (c) => c.json({ ok: true, keys: keys(db).map(publicKey) }))

  // POST /api/keys — register a new key.
  app.post("/", async (c) => {
    const body = await jsonObject(c)
    if (typeof body["key"] !== "string" || !body["key"]) {
      return c.json({ ok: false, error: "key is required" }, 400)
    }
    try {
      const row = addKey(db, {
        label: typeof body["label"] === "string" ? body["label"] : "ulcode key",
        provider: typeof body["provider"] === "string" ? body["provider"] : "opencode",
        key: body["key"],
        freeTier: body["freeTier"] === true,
      })
      return c.json({ ok: true, key: publicKey(row) }, 201)
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 409)
    }
  })

  // POST /api/keys/:id/lock — lock or unlock a key.
  app.post("/:id/lock", async (c) => {
    const id = Number(c.req.param("id"))
    const body = await jsonObject(c)
    const locked = body["locked"] !== false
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
