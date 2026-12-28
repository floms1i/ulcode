/**
 * ulcode/routes/openai.ts — the OpenAI-compatible /v1 surface.
 * Any OpenAI SDK / opencode client can set its base URL to ulcode and call these; the
 * exit-IP + key rotation happens underneath, transparently.
 */
import { Hono } from "hono"
import { proxyChat, proxyCompletions, proxyModels } from "../engine/openai-proxy.ts"
import { models } from "../engine/models.ts"
import { resolveAccessToken, listAccessTokens, mintAccessToken, setTokenRevoked, removeAccessToken } from "../engine/access-vault.ts"
import { jsonObject } from "./body.ts"
import type { Database } from "bun:sqlite"

function bearerFrom(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const auth = c.req.header("authorization")
  if (auth) return auth
  const xKey = c.req.header("x-api-key")?.trim()
  return xKey ? `Bearer ${xKey}` : null
}

function clampAttempts(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined
  const n = Number(raw)
  if (!Number.isFinite(n)) return undefined
  return Math.max(1, Math.min(10, Math.floor(n)))
}

export function openaiRoutes(db: Database): Hono {
  const app = new Hono()

  // POST /v1/tokens — operator-only: take an access token (plaintext shown once).
  app.post("/tokens", async (c) => {
    const body = await jsonObject(c)
    const label = typeof body["label"] === "string" && body["label"].trim() ? body["label"].trim() : "coding cli"
    const { token, row } = mintAccessToken(db, label)
    return c.json({ ok: true, token, ...row }, 201)
  })

  // GET /v1/tokens — dashboard view (previews only, never the plaintext).
  app.get("/tokens", (c) => c.json({ ok: true, tokens: listAccessTokens(db) }))

  // POST /v1/tokens/:id/lock — revoke or re-enable a token.
  app.post("/tokens/:id/lock", async (c) => {
    const id = Number(c.req.param("id"))
    const body = await jsonObject(c)
    const ok = setTokenRevoked(db, id, body["revoked"] !== false)
    return c.json({ ok }, ok ? 200 : 404)
  })

  // DELETE /v1/tokens/:id — remove a token.
  app.delete("/tokens/:id", (c) => {
    const ok = removeAccessToken(db, Number(c.req.param("id")))
    return c.json({ ok }, ok ? 200 : 404)
  })

  // GET /v1/models — live upstream list, with a catalog-built fallback. Requires a token.
  app.get("/models", (c) => {
    const token = resolveAccessToken(db, bearerFrom(c))
    if (!token) {
      return c.json(
        {
          error: {
            message:
              'ulcode: missing or invalid access token. Take one: curl -X POST http://<host>:20789/v1/tokens -d \'{"label":"my cli"}\' — then send Authorization: Bearer <token>.',
            type: "invalid_request_error",
          },
        },
        401,
      )
    }
    const fallback = models(db, { enabledOnly: true }).map((m) => ({ id: m.model_id, name: m.name }))
    return proxyModels(fallback)
  })

  // POST /v1/chat/completions — forward with auto IP/key rotation on limit.
  app.post("/chat/completions", async (c) => {
    const token = resolveAccessToken(db, bearerFrom(c))
    if (!token) {
      return c.json(
        {
          error: {
            message:
              'ulcode: missing or invalid access token. Take one: curl -X POST http://<host>:20789/v1/tokens -d \'{"label":"my cli"}\' — then send Authorization: Bearer <token>.',
            type: "invalid_request_error",
          },
        },
        401,
      )
    }
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { message: "ulcode: invalid JSON body", type: "invalid_request_error" } }, 400)
    }
    return proxyChat(db, body, {
      maxAttempts: clampAttempts(c.req.header("x-ulcode-max-attempts")),
    })
  })

  // POST /v1/completions — legacy completions path, forwarded the same way.
  app.post("/completions", async (c) => {
    const token = resolveAccessToken(db, bearerFrom(c))
    if (!token) {
      return c.json(
        {
          error: {
            message:
              'ulcode: missing or invalid access token. Take one: curl -X POST http://<host>:20789/v1/tokens -d \'{"label":"my cli"}\' — then send Authorization: Bearer <token>.',
            type: "invalid_request_error",
          },
        },
        401,
      )
    }
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: { message: "ulcode: invalid JSON body", type: "invalid_request_error" } }, 400)
    }
    return proxyCompletions(db, body, {
      maxAttempts: clampAttempts(c.req.header("x-ulcode-max-attempts")),
    })
  })

  return app
}