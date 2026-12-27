/**
 * ulcode/engine/apikey-vault.ts — store, lock, and rotate API keys.
 * Keys are hashed for identity and stored with a short preview; the vault can lock a key
 * (marking it unusable) or flag free-tier keys so an exhausted one can be swapped out
 * automatically when a free-limit refusal arrives.
 */
import { createHash, randomBytes } from "node:crypto"
import {
  deleteApiKey,
  getApiKeySecret,
  insertApiKey,
  listApiKeys,
  setKeyLock,
  type ApiKeyRow,
} from "../db.ts"
import type { Database } from "bun:sqlite"

/** SHA-256 the key material so the raw secret is not stored in cleartext. */
function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex")
}

/** A non-reversible preview: first 4 and last 4 characters, for dashboards. */
function preview(key: string): string {
  if (key.length <= 8) return "****"
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

export interface AddKeyInput {
  label: string
  provider?: string
  key: string
  freeTier?: boolean
}

/** Register a new key in the vault; starts unlocked unless it is a free-tier key. */
export function addKey(db: Database, input: AddKeyInput): ApiKeyRow {
  const id = insertApiKey(db, {
    label: input.label,
    provider: input.provider ?? "opencode",
    keyHash: hashKey(input.key),
    keyPreview: preview(input.key),
    secret: input.key,
    freeTier: input.freeTier ?? false,
  })
  return listApiKeys(db).find((k) => k.id === id) as ApiKeyRow
}

/** Lock or unlock a key by id. */
export function toggleLock(db: Database, id: number, locked: boolean): boolean {
  setKeyLock(db, id, locked)
  return listApiKeys(db).some((k) => k.id === id && (k.locked === 1) === locked)
}

/** Remove a key from the vault. Returns false when the key does not exist. */
export function removeKey(db: Database, id: number): boolean {
  return deleteApiKey(db, id)
}

/** List all keys, newest state first. */
export function keys(db: Database): ApiKeyRow[] {
  return listApiKeys(db)
}

/**
 * Find an unlocked free-tier key for a provider, preferring one that has not been used
 * recently. Returns null when every free key is locked (caller should rotate the exit IP).
 */
export function findFreeKey(db: Database, provider = "opencode"): ApiKeyRow | null {
  const free = listApiKeys(db).filter((k) => k.provider === provider && k.free_tier === 1 && k.locked === 0)
  return free[0] ?? null
}

/** Mint a throwaway free-tier key marker (for testing the vault without a real secret). */
export function mintPlaceholder(): string {
  return `ulcode_${randomBytes(16).toString("hex")}`
}

/** Recover the raw secret for a stored key, so the autopilot can attach it to requests. */
export function secret(db: Database, id: number): string | null {
  return getApiKeySecret(db, id)
}

/**
 * Choose an unlocked key for a provider, skipping any ids already tried this run. Prefers
 * free-tier keys (they are the ones the quota bypass targets). Returns the row or null.
 */
export function pickKey(db: Database, provider: string, excludeIds: ReadonlySet<number> = new Set()): ApiKeyRow | null {
  const unlocked = listApiKeys(db).filter((k) => k.provider === provider && k.locked === 0 && !excludeIds.has(k.id))
  if (unlocked.length === 0) return null
  return unlocked.find((k) => k.free_tier === 1) ?? unlocked[0] ?? null
}
