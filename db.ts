/**
 * ulcode/db.ts — SQLite persistence via bun:sqlite.
 * One file database holds the live proxy pool, the locked API keys, the model
 * registry, and the rotation state. Every engine module reads/writes through here
 * so state survives restarts and the dashboard always sees the same truth.
 */
import { Database } from "bun:sqlite"
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { projectPath } from "./paths.ts"

export interface ProxyRow {
  id: number
  ip: string
  port: number
  username: string | null
  password: string | null
  source: string
  protocol: string
  latency_ms: number | null
  successes: number
  failures: number
  alive: number // 1 = validated alive, 0 = dead/unprobed
  /** Epoch ms until which the gateway's free-tier bucket for this exit is exhausted. */
  quota_until: number | null
  last_checked: string | null
  created_at: string
}

export interface ApiKeyRow {
  id: number
  label: string
  provider: string
  key_hash: string
  key_preview: string
  /** The raw secret, obfuscated at rest, so the autopilot can attach it to requests. */
  secret: string | null
  locked: number // 1 = locked (unusable), 0 = unlocked
  free_tier: number
  created_at: string
  updated_at: string
}

export interface ModelRow {
  id: number
  provider_id: string
  model_id: string
  name: string
  free: number
  context: number | null
  cost_input: number | null
  cost_output: number | null
  enabled: number
  /** Result of the last quota test: "ok" | "limited" | "unavailable" | "auth" | "unknown". */
  quota_state: string
  tested_at: string | null
  /** Default reasoning effort injected server-side when the client sends none: "default" | "off" | "low" | "medium" | "high" | "max". */
  reasoning_effort: string
  updated_at: string
}

export interface RotationRow {
  id: number
  current_proxy_id: number | null
  rotations: number
  epoch: string
  rotated_at: string | null
  last_error: string | null
}

const DB_PATH = projectPath("ULCODE_DB", "ulcode.sqlite")

// At-rest encryption for stored API secrets (AES-256-GCM). The key comes from
// ULCODE_SECRET_KEY (hashed to 32 bytes) when configured; otherwise a random per-process key
// is used so secrets are never protected by a hardcoded constant. Legacy XOR rows (no v2:
// prefix) remain readable for migration.
const LEGACY_XOR_KEY = Buffer.from("ulcode-egress", "utf8")
const SECRET_KEY: Buffer = process.env["ULCODE_SECRET_KEY"]
  ? createHash("sha256").update(process.env["ULCODE_SECRET_KEY"]).digest()
  : randomBytes(32)
const SECRET_PREFIX = "v2:"

function obfuscate(plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", SECRET_KEY, iv)
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${SECRET_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`
}
function deobfuscate(stored: string): string {
  if (stored.startsWith(SECRET_PREFIX)) {
    const [ivB64, tagB64, ctB64] = stored.slice(SECRET_PREFIX.length).split(":")
    if (!ivB64 || !tagB64 || !ctB64) throw new Error("corrupt encrypted secret")
    const decipher = createDecipheriv("aes-256-gcm", SECRET_KEY, Buffer.from(ivB64, "base64"))
    decipher.setAuthTag(Buffer.from(tagB64, "base64"))
    return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8")
  }
  // Legacy XOR obfuscation (pre-v2 rows).
  const buf = Buffer.from(stored, "base64")
  const out = Buffer.alloc(buf.length)
  for (let i = 0; i < buf.length; i++) out[i] = buf[i]! ^ LEGACY_XOR_KEY[i % LEGACY_XOR_KEY.length]!
  return out.toString("utf8")
}

/** Open (creating if needed) the SQLite database and apply the schema. */
export function openDb(path: string = DB_PATH): Database {
  const dir = dirname(path)
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true })
  const db = new Database(path, { create: true })
  db.exec("PRAGMA journal_mode = WAL;")
  db.exec("PRAGMA busy_timeout = 5000;")
  migrate(db)
  return db
}

/** Create all tables and indexes if they do not exist yet. */
export function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proxies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ip TEXT NOT NULL,
      port INTEGER NOT NULL,
      username TEXT,
      password TEXT,
      source TEXT NOT NULL DEFAULT '',
      protocol TEXT NOT NULL DEFAULT 'http',
      latency_ms INTEGER,
      successes INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      alive INTEGER NOT NULL DEFAULT 0,
      last_checked TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(ip, port, source)
    );

    CREATE TABLE IF NOT EXISTS apikeys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      label TEXT NOT NULL,
      provider TEXT NOT NULL DEFAULT 'opencode',
      key_hash TEXT NOT NULL,
      key_preview TEXT NOT NULL DEFAULT '',
      secret TEXT,
      locked INTEGER NOT NULL DEFAULT 0,
      free_tier INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS models (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      free INTEGER NOT NULL DEFAULT 0,
      context INTEGER,
      cost_input REAL,
      cost_output REAL,
      enabled INTEGER NOT NULL DEFAULT 1,
      quota_state TEXT NOT NULL DEFAULT 'unknown',
      tested_at TEXT,
      reasoning_effort TEXT NOT NULL DEFAULT 'default',
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(provider_id, model_id)
    );

    CREATE TABLE IF NOT EXISTS rotation_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      current_proxy_id INTEGER,
      rotations INTEGER NOT NULL DEFAULT 0,
      epoch TEXT NOT NULL DEFAULT '',
      rotated_at TEXT,
      last_error TEXT
    );

    -- One row per gluetun tunnel slot: which .ovpn config it runs and the exit IP it got.
    CREATE TABLE IF NOT EXISTS vpn_slots (
      slot INTEGER PRIMARY KEY,
      config TEXT NOT NULL DEFAULT '',
      exit_ip TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Exit IPs the gateway has refused with FreeUsageLimitError; skipped until the timestamp in "until".
    CREATE TABLE IF NOT EXISTS burned_ips (
      ip TEXT PRIMARY KEY,
      reason TEXT NOT NULL DEFAULT 'free-limit',
      burned_at INTEGER NOT NULL,
      until INTEGER NOT NULL
    );

    -- Learned mapping .ovpn config -> observed residential exit IP. Lets the pool skip a
    -- config whose exit IP is already burned without paying for a container start.
    CREATE TABLE IF NOT EXISTS ovpn_exit_cache (
      config TEXT PRIMARY KEY,
      exit_ip TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Observed egress IPv6 of each Cloudflare WARP slot. A WARP WireGuard session gets a
    -- different egress IPv6 on every reconnect, so the slot's identity for quota purposes is
    -- the IPv6, not the container name.
    CREATE TABLE IF NOT EXISTS warp_slots (
      slot INTEGER PRIMARY KEY,
      exit_ip TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS access_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      token_preview TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT 'coding cli',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_used TEXT,
      requests INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    -- Dashboard operator auth. password_hash = scrypt(salt+password); the default install
    -- password is "123456" and must be changed at first login (must_change = 1).
    CREATE TABLE IF NOT EXISTS operator_auth (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      must_change INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Bearer sessions for the dashboard (opaque random token, 12h sliding window).
    CREATE TABLE IF NOT EXISTS operator_sessions (
      token TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    -- Fail2ban: failed dashboard-login attempts per source IP with escalating lockout.
    CREATE TABLE IF NOT EXISTS login_guard (
      ip TEXT PRIMARY KEY,
      fails INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER,
      last_fail INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_proxies_alive ON proxies(alive);
    CREATE INDEX IF NOT EXISTS idx_proxies_latency ON proxies(latency_ms);
    CREATE INDEX IF NOT EXISTS idx_proxies_source_alive ON proxies(source, alive);
    CREATE INDEX IF NOT EXISTS idx_burned_until ON burned_ips(until);
    CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider_id);
  `)
  // API keys must be unique by hash; tolerate pre-existing duplicate rows on upgrade.
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_apikeys_key_hash ON apikeys(key_hash)")
  } catch {
    /* legacy DB contains duplicate key hashes — leave without the unique index */
  }
  // Ensure the singleton rotation row exists.
  db.query("INSERT OR IGNORE INTO rotation_state (id) VALUES (1)").run()
  // Add columns introduced after the first release to databases that already exist.
  ensureColumn(db, "models", "quota_state", "TEXT NOT NULL DEFAULT 'unknown'")
  ensureColumn(db, "models", "reasoning_effort", "TEXT NOT NULL DEFAULT 'default'")
  ensureColumn(db, "models", "tested_at", "TEXT")
  ensureColumn(db, "apikeys", "secret", "TEXT")
  ensureColumn(db, "proxies", "quota_until", "INTEGER")
}

/** Add a column to a table if it is missing; no-op when the column already exists. */
function ensureColumn(db: Database, table: string, column: string, definition: string): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

// ---- proxy pool ----

/** Insert or update a discovered proxy; returns its row id. */
export function upsertProxy(
  db: Database,
  p: { ip: string; port: number; source: string; protocol?: string; username?: string; password?: string },
): number {
  const row = db
    .query(
      `INSERT INTO proxies (ip, port, source, protocol, username, password)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(ip, port, source) DO UPDATE SET
         protocol = excluded.protocol,
         username = COALESCE(excluded.username, proxies.username),
         password = COALESCE(excluded.password, proxies.password)
       RETURNING id`,
    )
    .get(p.ip, p.port, p.source, p.protocol ?? "http", p.username ?? null, p.password ?? null) as { id: number }
  return row.id
}

/** Mark a proxy alive with a fresh latency, or dead. */
export function markProxy(db: Database, id: number, alive: boolean, latencyMs: number | null): void {
  const now = new Date().toISOString()
  if (alive) {
    db.query(
      `UPDATE proxies SET alive = 1, latency_ms = ?, successes = successes + 1, failures = 0, last_checked = ? WHERE id = ?`,
    ).run(latencyMs, now, id)
  } else {
    db.query(`UPDATE proxies SET alive = 0, failures = failures + 1, last_checked = ? WHERE id = ?`).run(now, id)
  }
}

/**
 * Mark every row sharing this ip:port dead. The pool stores one row per (ip, port, source), so
 * the same host can appear multiple times; killing a single row would let the rotator pick the
 * duplicate and "rotate" to the same dead IP.
 */
export function markProxyHostDead(db: Database, ip: string, port: number): void {
  const now = new Date().toISOString()
  db.query(`UPDATE proxies SET alive = 0, failures = failures + 1, last_checked = ? WHERE ip = ? AND port = ?`).run(
    now,
    ip,
    port,
  )
}

/**
 * Record that the gateway rate-limited this exit: its free-tier bucket is exhausted until
 * `retryAfterSec` from now (default 1 hour when the gateway gave no hint). All rows sharing
 * the host are stamped so the rotator cannot "rotate" to the same limited IP.
 */
export function markProxyQuota(db: Database, ip: string, port: number, retryAfterSec?: number | null): number {
  const ttlMs = Math.max(1, Math.round(retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec : 3600)) * 1000
  const until = Date.now() + ttlMs
  db.query(`UPDATE proxies SET quota_until = ? WHERE ip = ? AND port = ?`).run(until, ip, port)
  return until
}

/** Clear an exit's quota stamp (a request through it succeeded, so its bucket is fresh). */
export function clearProxyQuota(db: Database, ip: string, port: number): void {
  db.query(`UPDATE proxies SET quota_until = NULL WHERE ip = ? AND port = ?`).run(ip, port)
}

/**
 * List proxies, optionally only alive ones. Ordering favours exits whose free-tier bucket is
 * fresh (not quota-exhausted) over ones still inside their retry-after window, then fastest
 * first. This is what makes rotation actually find a usable bucket instead of bouncing
 * between the lowest-latency (already drained) exits.
 */
function clampLimit(limit: number, fallback = 500, max = 1000): number {
  if (!Number.isFinite(limit)) return fallback
  return Math.max(1, Math.min(max, Math.floor(limit)))
}

export function listProxies(db: Database, onlyAlive = false, limit = 500): ProxyRow[] {
  const where = onlyAlive ? "WHERE alive = 1" : ""
  const now = Date.now()
  return db
    .query(
      `SELECT * FROM proxies ${where}
       ORDER BY (quota_until IS NOT NULL AND quota_until > ?) ASC,
                (latency_ms IS NULL), latency_ms ASC, id ASC
       LIMIT ?`,
    )
    .all(now, clampLimit(limit)) as ProxyRow[]
}

/** Total number of proxies (optionally alive only), without a list limit. */
export function countProxies(db: Database, onlyAlive = false): number {
  const where = onlyAlive ? "WHERE alive = 1" : ""
  const row = db.query(`SELECT COUNT(*) AS n FROM proxies ${where}`).get() as { n: number } | null
  return Number(row?.n ?? 0)
}

/**
 * Validation candidates: never-checked proxies first, then the ones checked longest ago.
 * Without this, a large scraped pool would only ever re-test the low-latency subset and
 * newly scraped exits (latency NULL) would sit unvalidated at the back of the queue.
 */
export function listProxiesToValidate(db: Database, onlyAlive: boolean, limit: number): ProxyRow[] {
  const where = onlyAlive ? "WHERE alive = 1" : ""
  return db
    .query(
      `SELECT * FROM proxies ${where}
       ORDER BY (last_checked IS NOT NULL) ASC, last_checked ASC, id ASC
       LIMIT ?`,
    )
    .all(clampLimit(limit, 500)) as ProxyRow[]
}

/** Fetch one proxy by id. */
export function getProxy(db: Database, id: number): ProxyRow | null {
  return (db.query("SELECT * FROM proxies WHERE id = ?").get(id) as ProxyRow | null) ?? null
}

// ---- burned exit IPs (gateway refused with FreeUsageLimitError) ----

/** True when the gateway has refused this exit IP within its retry-after window. */
export function isExitIpBurned(db: Database, ip: string): boolean {
  const row = db.query("SELECT until FROM burned_ips WHERE ip = ?").get(ip) as { until: number } | null
  return row !== null && row.until > Date.now()
}

/** Remember that the gateway rate-limited this exit IP, until `retryAfterSec` from now. */
export function burnExitIp(db: Database, ip: string, retryAfterSec?: number | null): number {
  const ttl = Math.max(60, Math.round(retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec : 3600)) * 1000
  const until = Date.now() + ttl
  db.query(
    `INSERT INTO burned_ips (ip, reason, burned_at, until) VALUES (?, 'free-limit', ?, ?)
     ON CONFLICT(ip) DO UPDATE SET burned_at = excluded.burned_at, until = excluded.until`,
  ).run(ip, Date.now(), until)
  return until
}

// ---- .ovpn config -> exit IP cache ----

/** Record the exit IP a config produced, so its burned status can be checked up front. */
export function rememberConfigExit(db: Database, config: string, exitIp: string): void {
  db.query(
    `INSERT INTO ovpn_exit_cache (config, exit_ip, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(config) DO UPDATE SET exit_ip = excluded.exit_ip, updated_at = datetime('now')`,
  ).run(config, exitIp)
}

/** Cached exit IP for a config, or null when it has never been observed. */
export function cachedConfigExit(db: Database, config: string): string | null {
  const row = db.query("SELECT exit_ip FROM ovpn_exit_cache WHERE config = ?").get(config) as
    | { exit_ip: string }
    | null
  return row?.exit_ip ?? null
}

// ---- rotation state ----

export function getRotation(db: Database): RotationRow {
  return db.query("SELECT * FROM rotation_state WHERE id = 1").get() as RotationRow
}

export function setRotation(db: Database, patch: Partial<RotationRow>): void {
  const cur = getRotation(db)
  const next = { ...cur, ...patch }
  db.query(
    `UPDATE rotation_state SET current_proxy_id = ?, rotations = ?, epoch = ?, rotated_at = ?, last_error = ? WHERE id = 1`,
  ).run(next.current_proxy_id, next.rotations, next.epoch, next.rotated_at, next.last_error)
}

// ---- api keys ----

export function listApiKeys(db: Database): ApiKeyRow[] {
  return db.query("SELECT * FROM apikeys ORDER BY locked ASC, id ASC").all() as ApiKeyRow[]
}

export function insertApiKey(
  db: Database,
  k: { label: string; provider: string; keyHash: string; keyPreview: string; secret?: string; freeTier?: boolean },
): number {
  const row = db
    .query(
      `INSERT INTO apikeys (label, provider, key_hash, key_preview, secret, free_tier) VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .get(k.label, k.provider, k.keyHash, k.keyPreview, k.secret ? obfuscate(k.secret) : null, k.freeTier ? 1 : 0) as { id: number }
  return row.id
}

/** Return the raw secret for a key, deobfuscating it; null when none was stored. */
export function getApiKeySecret(db: Database, id: number): string | null {
  const row = db.query("SELECT secret FROM apikeys WHERE id = ?").get(id) as { secret: string | null } | null
  if (!row || !row.secret) return null
  return deobfuscate(row.secret)
}

export function getApiKey(db: Database, id: number): ApiKeyRow | null {
  return (db.query("SELECT * FROM apikeys WHERE id = ?").get(id) as ApiKeyRow | null) ?? null
}

export function getApiKeyByHash(db: Database, keyHash: string): ApiKeyRow | null {
  return (db.query("SELECT * FROM apikeys WHERE key_hash = ? LIMIT 1").get(keyHash) as ApiKeyRow | null) ?? null
}

export function setKeyLock(db: Database, id: number, locked: boolean): boolean {
  return db.query("UPDATE apikeys SET locked = ?, updated_at = datetime('now') WHERE id = ?").run(locked ? 1 : 0, id).changes > 0
}

export function deleteApiKey(db: Database, id: number): boolean {
  return db.query("DELETE FROM apikeys WHERE id = ?").run(id).changes > 0
}

// ---- models ----

export function listModels(db: Database, onlyEnabled = false): ModelRow[] {
  const where = onlyEnabled ? "WHERE enabled = 1" : ""
  return db.query(`SELECT * FROM models ${where} ORDER BY provider_id ASC, model_id ASC`).all() as ModelRow[]
}

/** Remove catalogue rows for a provider that are no longer served by the upstream. */
export function pruneModels(db: Database, providerId: string, keepIds: ReadonlySet<string>): number {
  const rows = db.query(`SELECT model_id FROM models WHERE provider_id = ?`).all(providerId) as { model_id: string }[]
  const del = db.query(`DELETE FROM models WHERE provider_id = ? AND model_id = ?`)
  let removed = 0
  db.transaction(() => {
    for (const r of rows) {
      if (!keepIds.has(r.model_id)) {
        del.run(providerId, r.model_id)
        removed++
      }
    }
  })()
  return removed
}

export function upsertModel(
  db: Database,
  m: {
    providerId: string
    modelId: string
    name?: string
    free?: boolean
    context?: number
    costInput?: number
    costOutput?: number
    enabled?: boolean
  },
): void {
  db.query(
    `INSERT INTO models (provider_id, model_id, name, free, context, cost_input, cost_output, enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(provider_id, model_id) DO UPDATE SET
       name = excluded.name, free = excluded.free, context = excluded.context,
       cost_input = excluded.cost_input, cost_output = excluded.cost_output,
       updated_at = datetime('now')`,
  ).run(
    m.providerId,
    m.modelId,
    m.name ?? "",
    m.free ? 1 : 0,
    m.context ?? null,
    m.costInput ?? null,
    m.costOutput ?? null,
    m.enabled === false ? 0 : 1,
  )
}

export function setModelEnabled(db: Database, providerId: string, modelId: string, enabled: boolean): boolean {
  const r = db
    .query("UPDATE models SET enabled = ?, updated_at = datetime('now') WHERE provider_id = ? AND model_id = ?")
    .run(enabled ? 1 : 0, providerId, modelId)
  return r.changes > 0
}

/** Record the outcome of a quota test for one model. */
export function setModelQuota(db: Database, providerId: string, modelId: string, state: string): void {
  db.query(
    `UPDATE models SET quota_state = ?, tested_at = datetime('now') WHERE provider_id = ? AND model_id = ?`,
  ).run(state, providerId, modelId)
}

/** Set the default reasoning effort injected for a model when the client does not send one. */
export function setModelEffort(db: Database, providerId: string, modelId: string, effort: string): boolean {
  const r = db.query(`UPDATE models SET reasoning_effort = ?, updated_at = datetime('now') WHERE provider_id = ? AND model_id = ?`).run(
    effort,
    providerId,
    modelId,
  )
  return r.changes > 0
}

// Allow `bun run db.ts --migrate` to create/upgrade the database schema.
if (import.meta.main) {
  const db = openDb()
  db.close()
  console.log(`[ulcode] database ready/migrated: ${DB_PATH}`)
}
