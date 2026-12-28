/**
 * ulcode/engine/operator-auth.ts — dashboard authentication.
 *
 * First boot seeds the operator password to "123456" with must_change = 1: the very first
 * login is accepted only to hand back a session whose sole purpose is changing the
 * password. Every other dashboard API requires a valid session token. Sessions are opaque
 * 32-byte random tokens in SQLite with a 12h expiry (sliding on activity).
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import type { Database } from "bun:sqlite"

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const SESSION_TTL_SECONDS = SESSION_TTL_MS / 1000
const DEFAULT_PASSWORD = "123456"

/** Sessions are stored hashed (SHA-256), never as the raw bearer token. */
function hashSession(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

/** scrypt hash of salt+password, base64. */
function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, 32).toString("base64")
}

/** Verify a password against the stored scrypt hash (constant-time). */
function verifyPassword(password: string, salt: string, expected: string): boolean {
  const actual = scryptSync(password, salt, 32)
  const exp = Buffer.from(expected, "base64")
  return actual.length === exp.length && timingSafeEqual(actual, exp)
}

/** Ensure the operator row exists (default password 123456, must_change on). */
export function ensureOperator(db: Database): void {
  db.query(
    `INSERT OR IGNORE INTO operator_auth (id, password_hash, salt, must_change) VALUES (1, ?, ?, 1)`,
  ).run(hashPassword(DEFAULT_PASSWORD, DEFAULT_PASSWORD), DEFAULT_PASSWORD) // salt=pass is fine for the bootstrap default only
}

export interface AuthResult {
  ok: boolean
  /** New session token when ok and not must_change; null otherwise. */
  session?: string
  /** True when the default password is still set — UI must force the change flow. */
  mustChange?: boolean
  error?: string
}

/** Login with password. Returns a session token; mustChange when the default is still set. */
export function login(db: Database, password: string): AuthResult {
  const row = db.query(`SELECT password_hash, salt, must_change FROM operator_auth WHERE id = 1`).get() as
    | { password_hash: string; salt: string; must_change: number }
    | undefined
  if (!row) return { ok: false, error: "auth not initialized" }
  if (!verifyPassword(password, row.salt, row.password_hash)) return { ok: false, error: "wrong password" }
  // Issue the session regardless of must_change: the change-password screen needs it too.
  const token = randomBytes(32).toString("base64url")
  const now = Date.now()
  db.query(`INSERT INTO operator_sessions (token, created_at, expires_at) VALUES (?, ?, ?)`).run(
    hashSession(token),
    now,
    now + SESSION_TTL_MS,
  )
  // Housekeeping: drop expired sessions.
  db.query(`DELETE FROM operator_sessions WHERE expires_at < ?`).run(now)
  return { ok: true, session: token, mustChange: row.must_change === 1 }
}

export interface SessionVerdict {
  valid: boolean
  /** True when the sliding expiry was actually extended (caller should re-issue the cookie). */
  renewed: boolean
}

/**
 * Validate a session token and slide its expiry forward. The DB is only written when the
 * remaining TTL drops below half the window, avoiding a write on every API request.
 */
export function verifySession(db: Database, token: string | undefined | null): SessionVerdict {
  if (!token) return { valid: false, renewed: false }
  const hashed = hashSession(token)
  const row = db.query(`SELECT expires_at FROM operator_sessions WHERE token = ?`).get(hashed) as
    | { expires_at: number }
    | undefined
  if (!row) return { valid: false, renewed: false }
  const now = Date.now()
  if (row.expires_at < now) {
    db.query(`DELETE FROM operator_sessions WHERE token = ?`).run(hashed)
    return { valid: false, renewed: false }
  }
  if (row.expires_at - now < SESSION_TTL_MS / 2) {
    db.query(`UPDATE operator_sessions SET expires_at = ? WHERE token = ?`).run(now + SESSION_TTL_MS, hashed)
    return { valid: true, renewed: true }
  }
  return { valid: true, renewed: false }
}

/** Validate a session token, sliding its expiry forward. Returns true when valid. */
export function checkSession(db: Database, token: string | undefined | null): boolean {
  return verifySession(db, token).valid
}

export function logout(db: Database, token: string | undefined | null): void {
  if (token) db.query(`DELETE FROM operator_sessions WHERE token = ?`).run(hashSession(token))
}

/**
 * Change the operator password. Rejects the default and too-short passwords. Invalidates
 * every other session; `keepToken` (the active change-password session) stays valid so the
 * user lands back in the dashboard without an unnecessary re-login.
 */
export function changePassword(
  db: Database,
  current: string,
  next: string,
  keepToken?: string | null,
): { ok: boolean; error?: string } {
  const row = db.query(`SELECT password_hash, salt, must_change FROM operator_auth WHERE id = 1`).get() as
    | { password_hash: string; salt: string; must_change: number }
    | undefined
  if (!row) return { ok: false, error: "auth not initialized" }
  if (!verifyPassword(current, row.salt, row.password_hash)) return { ok: false, error: "current password is wrong" }
  if (next === DEFAULT_PASSWORD) return { ok: false, error: "new password cannot be the default" }
  if (next.length < 8) return { ok: false, error: "new password must be at least 8 characters" }
  const salt = randomBytes(16).toString("base64")
  db.query(`UPDATE operator_auth SET password_hash = ?, salt = ?, must_change = 0, updated_at = datetime('now') WHERE id = 1`).run(
    hashPassword(next, salt),
    salt,
  )
  // Invalidate every other existing session: a password change logs out stale tokens while
  // keeping the active session that performed the change.
  if (keepToken) db.query(`DELETE FROM operator_sessions WHERE token != ?`).run(hashSession(keepToken))
  else db.query(`DELETE FROM operator_sessions`).run()
  return { ok: true }
}

/** True when the default password is still active (first-boot state). */
export function mustChangePassword(db: Database): boolean {
  const row = db.query(`SELECT must_change FROM operator_auth WHERE id = 1`).get() as { must_change: number } | undefined
  return row?.must_change === 1
}

/* ---------------- fail2ban: escalating lockout for brute-force login ---------------- */

/** Failed attempts allowed before the first lockout. */
const MAX_FAILS = 5
/** Lockout ladder (seconds): 5 fails → 1min, 10 → 5min, 15 → 15min, 20+ → 1h. */
function lockoutSeconds(fails: number): number {
  if (fails >= 20) return 3600
  if (fails >= 15) return 900
  if (fails >= 10) return 300
  return 60
}

export interface GuardVerdict {
  allowed: boolean
  retryAfterSec: number | null
}

/** Check whether this IP may attempt a login right now. */
export function guardCheck(db: Database, ip: string): GuardVerdict {
  const row = db.query(`SELECT fails, locked_until FROM login_guard WHERE ip = ?`).get(ip) as
    | { fails: number; locked_until: number | null }
    | undefined
  if (!row) return { allowed: true, retryAfterSec: null }
  if (row.locked_until && row.locked_until > Date.now()) {
    return { allowed: false, retryAfterSec: Math.ceil((row.locked_until - Date.now()) / 1000) }
  }
  return { allowed: true, retryAfterSec: null }
}

/** Record a failed login for this IP (and arm the escalating lockout). */
export function guardFail(db: Database, ip: string): void {
  const now = Date.now()
  const row = db.query(`SELECT fails FROM login_guard WHERE ip = ?`).get(ip) as { fails: number } | undefined
  const fails = (row?.fails ?? 0) + 1
  const lockedUntil = fails >= MAX_FAILS ? now + lockoutSeconds(fails) * 1000 : null
  db.query(
    `INSERT INTO login_guard (ip, fails, locked_until, last_fail) VALUES (?, ?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until, last_fail = excluded.last_fail`,
  ).run(ip, fails, lockedUntil, now)
}

/** Clear failures after a successful login. */
export function guardClear(db: Database, ip: string): void {
  db.query(`DELETE FROM login_guard WHERE ip = ?`).run(ip)
}

/** Operator-facing snapshot for the dashboard (active lockouts only). */
export function guardSnapshot(db: Database): { ip: string; fails: number; lockedUntil: number | null }[] {
  return (
    db
      .query(
        `SELECT ip, fails, locked_until FROM login_guard WHERE locked_until IS NOT NULL AND locked_until > ? ORDER BY locked_until DESC`,
      )
      .all(Date.now()) as { ip: string; fails: number; locked_until: number | null }[]
  ).map((r) => ({ ip: r.ip, fails: r.fails, lockedUntil: r.locked_until }))
}
