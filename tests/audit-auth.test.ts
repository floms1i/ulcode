/**
 * Audit tests (operator auth): plaintext session token, DB write on every session check,
 * cookie lifetime not sliding.
 * Run: bun test tests/audit-auth.test.ts
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { join } from "node:path"

process.env["ULCODE_EGRESS_URL"] = "http://egress.test"

const { openDb } = await import("../db.ts")
const { ensureOperator, login, checkSession } = await import("../engine/operator-auth.ts")

describe("FIX: operator session token stored plaintext & expiry written every request", () => {
  test("operator_sessions.token equals the raw session token", () => {
    const db = openDb(":memory:")
    ensureOperator(db)
    const res = login(db, "123456")
    expect(res.ok).toBe(true)
    expect(res.session).toBeTruthy()
    const row = db.query("SELECT token FROM operator_sessions").get() as { token: string }
    const expected = createHash("sha256").update(res.session!).digest("hex")
    expect(row.token).toBe(expected)
    expect(row.token).not.toBe(res.session!)
  })

  test("checkSession rewrites expires_at on every call", async () => {
    const db = openDb(":memory:")
    ensureOperator(db)
    const res = login(db, "123456")
    const token = res.session!
    expect(checkSession(db, token)).toBe(true)
    const hashed = createHash("sha256").update(token).digest("hex")
    const first = (db.query("SELECT expires_at FROM operator_sessions WHERE token = ?").get(hashed) as { expires_at: number }).expires_at
    await new Promise((r) => setTimeout(r, 15))
    expect(checkSession(db, token)).toBe(true)
    const second = (db.query("SELECT expires_at FROM operator_sessions WHERE token = ?").get(hashed) as { expires_at: number }).expires_at
    expect(second).toBe(first) // no DB write when remaining TTL is above half the window
  })

  test("session TTL slides in DB, but cookie maxAge is fixed at 12h", () => {
    const authSrc = readFileSync(join(import.meta.dir, "..", "engine", "operator-auth.ts"), "utf8")
    const serverSrc = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8")
    expect(authSrc).toContain("SESSION_TTL_MS = 12 * 60 * 60 * 1000")
    // Cookie maxAge is tied to the shared sliding session TTL constant.
    expect(serverSrc).toContain("maxAge: SESSION_TTL")
    expect(serverSrc).not.toContain("maxAge: 12 * 3600")
  })
})
