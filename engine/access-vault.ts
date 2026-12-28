/**
 * ulcode/engine/access-vault.ts — client access tokens for the /v1 surface.
 *
 * A user "joins" ulcode by taking one token and pointing any OpenAI-compatible CLI at it:
 *
 *   export OPENAI_BASE_URL=http://<host>:20789/v1
 *   export OPENAI_API_KEY=<token>
 *
 * Everything after that is automatic: exit rotation, WARP IPv6 rolls, session identity,
 * free-tier burn handling. Tokens are stored hashed (SHA-256) with a preview, never plain.
 */
import { createHash, randomBytes } from "node:crypto"
import type { Database } from "bun:sqlite"

export interface AccessToken {
  id: number
  label: string
  preview: string
  created_at: string
  last_used: string | null
  requests: number
  revoked: boolean
}

const hash = (t: string) => createHash("sha256").update(t).digest("hex")

/** Mint a fresh token: returns the plaintext ONCE (never stored), plus its vault row. */
export function mintAccessToken(db: Database, label = "coding cli"): { token: string; row: AccessToken } {
  const token = `ulc_${randomBytes(24).toString("base64url")}`
  db.query(
    `INSERT INTO access_tokens (token_hash, token_preview, label) VALUES (?, ?, ?)`,
  ).run(hash(token), `${token.slice(0, 10)}…${token.slice(-4)}`, label)
  const row = db.query(`SELECT * FROM access_tokens WHERE token_hash = ?`).get(hash(token)) as Record<string, unknown>
  return { token, row: toView(row) }
}

// Usage counters are buffered in memory and flushed periodically so the hot /v1 path does
// not write SQLite on every request.
interface PendingUsage {
  requests: number
  lastUsed: string
}
const pendingUsage = new WeakMap<Database, Map<number, PendingUsage>>()
const pendingDbs = new Set<Database>()
let flushTimer: ReturnType<typeof setInterval> | null = null

function pendingFor(db: Database): Map<number, PendingUsage> {
  let m = pendingUsage.get(db)
  if (!m) {
    m = new Map()
    pendingUsage.set(db, m)
  }
  if (!flushTimer) {
    flushTimer = setInterval(() => {
      for (const dbRef of pendingDbs) flushAccessCounters(dbRef)
    }, 5_000)
    ;(flushTimer as { unref?: () => void }).unref?.()
  }
  pendingDbs.add(db)
  return m
}

/** Flush buffered request counters for one database into SQLite. */
export function flushAccessCounters(db: Database): void {
  const m = pendingUsage.get(db)
  if (!m || m.size === 0) return
  const stmt = db.query(`UPDATE access_tokens SET last_used = datetime('now'), requests = requests + ? WHERE id = ?`)
  db.transaction(() => {
    for (const [id, p] of m) stmt.run(p.requests, id)
  })()
  m.clear()
}

/** Resolve an Authorization header value to a live token row (usage counter buffered). */
export function resolveAccessToken(db: Database, auth: string | null | undefined): AccessToken | null {
  if (!auth) return null
  const m = /^Bearer\s+(.+)$/i.exec(auth.trim())
  const raw = m?.[1]?.trim()
  if (!raw || raw.length < 8) return null
  const row = db.query(`SELECT * FROM access_tokens WHERE token_hash = ? AND revoked = 0`).get(hash(raw)) as
    | Record<string, unknown>
    | undefined
  if (!row) return null
  const id = Number(row["id"])
  const pending = pendingFor(db)
  const cur = pending.get(id) ?? { requests: 0, lastUsed: new Date().toISOString() }
  cur.requests++
  cur.lastUsed = new Date().toISOString()
  pending.set(id, cur)
  const view = toView(row)
  view.requests += cur.requests
  return view
}

/** Revoke (disable) or re-enable a token by id. */
export function setTokenRevoked(db: Database, id: number, revoked: boolean): boolean {
  const r = db.query(`UPDATE access_tokens SET revoked = ? WHERE id = ?`).run(revoked ? 1 : 0, id)
  return r.changes > 0
}

/** Delete a token by id. */
export function removeAccessToken(db: Database, id: number): boolean {
  const r = db.query(`DELETE FROM access_tokens WHERE id = ?`).run(id)
  return r.changes > 0
}

/** List tokens for the dashboard (never includes the plaintext). */
export function listAccessTokens(db: Database): AccessToken[] {
  flushAccessCounters(db)
  return (db.query(`SELECT * FROM access_tokens ORDER BY id DESC`).all() as Record<string, unknown>[]).map(toView)
}

function toView(row: Record<string, unknown>): AccessToken {
  return {
    id: Number(row["id"]),
    label: String(row["label"] ?? ""),
    preview: String(row["token_preview"] ?? ""),
    created_at: String(row["created_at"] ?? ""),
    last_used: row["last_used"] === null || row["last_used"] === undefined ? null : String(row["last_used"]),
    requests: Number(row["requests"] ?? 0),
    revoked: Number(row["revoked"] ?? 0) === 1,
  }
}
