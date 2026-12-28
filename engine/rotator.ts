/**
 * ulcode/engine/rotator.ts — choose the next exit and make it live.
 * Rotation picks the fastest not-yet-used alive proxy, applies it to the process env
 * (for anything that reads HTTP_PROXY), and records the change in rotation_state. The
 * epoch marker is bumped on every change so session-identity hashing rotates with the IP.
 */
import { randomUUID } from "node:crypto"
import { applyProxyEnv, clearProxyEnv } from "./proxy-env.ts"
import { getProxy, getRotation, listProxies, setRotation, type ProxyRow, type RotationRow } from "../db.ts"
import type { Database } from "bun:sqlite"

/** Stable host identity for an exit (ip:port), used to avoid re-picking the same host. */
export function exitKey(p: { ip: string; port: number }): string {
  return `${p.ip}:${p.port}`
}

/**
 * Identity of an exit for a single request's "already tried" set. For a VPN tunnel this is
 * its real residential exit IP, not the container name: rotating a slot restarts the same
 * container (`ulcode-vpn-1`) with a new IP, so keying by container would wrongly mark the
 * fresh tunnel as already tried and abort the request.
 */
export function exitIdentity(db: Database, p: ProxyRow): string {
  if (p.source === "vpn-ovpn") {
    const m = /^ulcode-vpn-(\d+)$/.exec(p.ip)
    if (m) {
      const row = db.query("SELECT exit_ip FROM vpn_slots WHERE slot = ?").get(Number(m[1])) as
        | { exit_ip: string | null }
        | null
      if (row?.exit_ip) return `vpn:${row.exit_ip}`
    }
  }
  if (p.source === "warp") {
    const m = /^ulcode-warp-(\d+)$/.exec(p.ip)
    if (m) {
      const row = db.query("SELECT exit_ip FROM warp_slots WHERE slot = ?").get(Number(m[1])) as
        | { exit_ip: string | null }
        | null
      if (row?.exit_ip) return `warp:${row.exit_ip}`
    }
  }
  return exitKey(p)
}

/**
 * Pick the next alive proxy that is neither the current exit nor an already-tried host,
 * preferring exits whose free-tier quota bucket is still fresh (not inside a retry-after
 * window), then low latency. Falls back to any untried alive proxy, then to the whole pool,
 * so a thin pool still yields something rather than nothing.
 */
export function pickNext(db: Database, excludeHosts?: Set<string>): ProxyRow | null {
  const current = currentExit(db)
  const alive = listProxies(db, true, 500)
  if (alive.length === 0) return null
  const now = Date.now()
  const isCurrent = (p: ProxyRow) => current !== null && p.ip === current.ip && p.port === current.port
  const isExcluded = (p: ProxyRow) => excludeHosts !== undefined && excludeHosts.has(exitIdentity(db, p))
  const isQuotaStamped = (p: ProxyRow) => p.quota_until !== null && p.quota_until > now

  // Fresh exits that actually get a free-tier bucket: Cloudflare WARP (new egress IPv6 every
  // reconnect) and real VPN tunnels (gluetun, residential IPs). Public proxies are burned at
  // the gateway, so they are only a last resort.
  const warp = alive.filter((p) => p.source === "warp")
  const vpn = alive.filter((p) => p.source === "vpn-ovpn")
  const publicPool = alive.filter((p) => p.source !== "warp" && p.source !== "vpn-ovpn")
  const pickFrom = (pool: ProxyRow[]): ProxyRow | null => {
    const others = pool.filter((p) => !isCurrent(p) && !isExcluded(p))
    if (others.length > 0) return others.find((p) => !isQuotaStamped(p)) ?? others[0] ?? null
    const untried = pool.filter((p) => !isExcluded(p))
    if (untried.length > 0) return untried.find((p) => !isQuotaStamped(p)) ?? untried[0] ?? null
    return null
  }
  return pickFrom(warp) ?? pickFrom(vpn) ?? pickFrom(publicPool) ?? null
}

/** Apply a proxy as the live exit: env vars + persisted rotation state. */
export function applyExit(db: Database, proxy: ProxyRow): RotationRow {
  applyProxyEnv(proxyUrlOf(proxy))
  const rotation = getRotation(db)
  const next: RotationRow = {
    ...rotation,
    current_proxy_id: proxy.id,
    rotations: rotation.rotations + 1,
    epoch: randomUUID(),
    rotated_at: new Date().toISOString(),
    last_error: null,
  }
  setRotation(db, {
    current_proxy_id: next.current_proxy_id,
    rotations: next.rotations,
    epoch: next.epoch,
    rotated_at: next.rotated_at,
    last_error: next.last_error,
  })
  return next
}

/**
 * Rotate to a fresh exit. Returns the new state, or the unchanged state with an error
 * when no alive proxy is available (caller should scrape+validate first).
 */
export function rotate(db: Database, excludeHosts?: Set<string>): { ok: boolean; rotation: RotationRow; proxy: ProxyRow | null; message: string } {
  const next = pickNext(db, excludeHosts)
  if (next === null) {
    const rotation = getRotation(db)
    const failed = { ...rotation, last_error: "no alive proxies; run scrape + validate first" }
    setRotation(db, { last_error: failed.last_error })
    return { ok: false, rotation: failed, proxy: null, message: "No alive proxies. Scrape and validate first." }
  }
  const rotation = applyExit(db, next)
  return { ok: true, rotation, proxy: next, message: `Rotated to ${next.ip}:${next.port} (epoch ${rotation.epoch.slice(0, 8)})` }
}

/** Drop the exit back to a direct connection (no proxy). */
export function clearExit(db: Database): RotationRow {
  clearProxyEnv()
  const rotation = getRotation(db)
  const next: RotationRow = {
    ...rotation,
    current_proxy_id: null,
    rotations: rotation.rotations + 1,
    epoch: randomUUID(),
    rotated_at: new Date().toISOString(),
    last_error: null,
  }
  setRotation(db, {
    current_proxy_id: next.current_proxy_id,
    rotations: next.rotations,
    epoch: next.epoch,
    rotated_at: next.rotated_at,
    last_error: next.last_error,
  })
  return next
}

/** The proxy currently in use, or null when direct. */
export function currentExit(db: Database): ProxyRow | null {
  const current = getRotation(db).current_proxy_id
  if (current === null) return null
  return getProxy(db, current)
}

function proxyUrlOf(p: ProxyRow): string {
  const auth =
    p.username && p.password
      ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password)}@`
      : p.username
        ? `${encodeURIComponent(p.username)}@`
        : ""
  const scheme = p.protocol === "socks5" || p.protocol === "socks4" ? p.protocol : "http"
  return `${scheme}://${auth}${p.ip}:${p.port}`
}
