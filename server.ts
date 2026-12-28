/**
 * ulcode/server.ts — the API + dashboard host.
 * Mounts the IP, API-key, and model routers, serves the built web dashboard, and listens
 * on PORT (default 20789). The database is opened and seeded on boot so the engine is
 * ready the moment the first request arrives.
 */
import { serveStatic } from "hono/bun"
import { Hono, type Context } from "hono"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { getCookie, setCookie } from "hono/cookie"
import { bodyLimit } from "hono/body-limit"
import { openDb } from "./db.ts"
import { syncFromGateway } from "./engine/models.ts"
import { startAutoPilot } from "./engine/autopilot.ts"
import { ensureTunnels, listOvpnConfigs } from "./engine/vpn-pool.ts"
import { ensureWarpTunnels } from "./engine/warp-pool.ts"
import { ensureOperator, login, logout, verifySession, SESSION_TTL_SECONDS, changePassword, mustChangePassword, guardCheck, guardFail, guardClear, guardSnapshot } from "./engine/operator-auth.ts"
import { ipRoutes } from "./routes/ip.ts"
import { apikeyRoutes } from "./routes/apikey.ts"
import { modelRoutes } from "./routes/model.ts"
import { autopilotRoutes } from "./routes/autopilot.ts"
import { openaiRoutes } from "./routes/openai.ts"
import { jsonObject } from "./routes/body.ts"

const PORT = Number(process.env["PORT"] ?? 20789)
const WEB_DIST = join(import.meta.dir, "web", "dist")

const db = openDb()

// Operator auth bootstrap: default password "123456", must be changed at first login.
ensureOperator(db)

// Kick off an initial catalog sync in the background so the dashboard has the gateway's
// live model list (with real context windows) without waiting on a manual action.
void syncFromGateway(db).then((r) => {
  if (r.error) console.warn(`[ulcode] initial model sync failed: ${r.error}`)
  else console.log(`[ulcode] synced ${r.synced} gateway models (${r.free} free)`)
})

// Bring the Cloudflare WARP pool up first: each WireGuard session gets a fresh egress IPv6
// and a fresh free-tier bucket, so it is the primary unlimited exit source.
if ((process.env["ULCODE_WARP_POOL"] ?? "1") !== "0") {
  void ensureWarpTunnels(db, 2).then((slots) => {
    const up = slots.filter((s) => s.status === "running")
    if (up.length > 0) {
      console.log(`[ulcode] warp pool: ${up.map((s) => `${s.container}->${s.exitIp ?? "?"}`).join(", ")}`)
    } else {
      console.warn(`[ulcode] warp pool: no tunnel came up (${slots.map((s) => s.message).filter(Boolean).join("; ") || "wireproxy unavailable"})`)
    }
  })
}

// Bring the residential VPN tunnel pool up when .ovpn configs are available. These
// gluetun containers (in the egress Docker network) are a secondary fresh-exit source
// and a fallback when WARP is unavailable.
if ((process.env["ULCODE_VPN_POOL"] ?? "1") !== "0" && listOvpnConfigs().length > 0) {
  void ensureTunnels(db, 2).then((slots) => {
    const up = slots.filter((s) => s.status === "running")
    if (up.length > 0) {
      console.log(`[ulcode] vpn pool: ${up.map((s) => `${s.container}->${s.exitIp ?? "?"}`).join(", ")}`)
    } else {
      console.warn(`[ulcode] vpn pool: no tunnel came up (${slots.map((s) => s.message).filter(Boolean).join("; ") || "no configs"})`)
    }
  })
}

// Start the hands-off autopilot: keeps the exit pool scraped/validated and rotates away from
// dead exits on its own. Disable with ULCODE_AUTOPILOT=0.
if ((process.env["ULCODE_AUTOPILOT"] ?? "1") !== "0") {
  const s = startAutoPilot(db)
  console.log(`[ulcode] autopilot started (every ${Math.round(s.intervalMs / 1000)}s)`)
}

const app = new Hono()

// Bound JSON body size on every API surface so an oversized payload cannot exhaust memory.
const MAX_BODY_BYTES = 2 * 1024 * 1024
app.use(
  "/api/*",
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ ok: false, error: "request body too large" }, 413) }),
)
app.use(
  "/v1/*",
  bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => c.json({ error: { message: "ulcode: request body too large", type: "invalid_request_error" } }, 413) }),
)

// ---------- operator auth ----------
const COOKIE = "ulcode_session"
/** The Bun server handles — declared early so auth routes can resolve the client IP.
 *  Loopback-only by default: binds BOTH 127.0.0.1 and ::1 so clients whose
 *  runtime resolves localhost to IPv6 (undici, many Node/Bun tools) still
 *  connect. Set ULCODE_BIND (e.g. 0.0.0.0) to expose deliberately. */
const servers: Array<ReturnType<typeof Bun.serve>> = []
if (process.env["ULCODE_BIND"]) {
  servers.push(Bun.serve({ hostname: process.env["ULCODE_BIND"], port: PORT, fetch: app.fetch }))
} else {
  servers.push(Bun.serve({ hostname: "127.0.0.1", port: PORT, fetch: app.fetch }))
  try {
    servers.push(Bun.serve({ hostname: "::1", port: PORT, fetch: app.fetch }))
  } catch (err) {
    console.warn(
      `[ulcode] IPv6 loopback bind failed (continuing on IPv4): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

/** Client IP for the login guard — whichever server handle took the connection. */
function clientIP(req: Request): string | undefined {
  for (const s of servers) {
    try {
      const ip = s.requestIP(req)
      if (ip) return ip.address
    } catch {
      /* not this handle's connection */
    }
  }
  return undefined
}

/** Trusted reverse-proxy peer addresses (comma-separated). Forwarded headers are honoured
 * only when ULCODE_TRUST_PROXY=1 AND the direct peer is listed here — trusting XFF from any
 * peer lets an attacker spoof the header to bypass login lockouts. */
function trustedForwarder(c: Context): boolean {
  if ((process.env["ULCODE_TRUST_PROXY"] ?? "0") !== "1") return false
  const peerRaw = clientIP(c.req.raw)
  if (!peerRaw) return false
  const peer = peerRaw.startsWith("::ffff:") ? peerRaw.slice(7) : peerRaw
  const trusted = (process.env["ULCODE_TRUSTED_PROXIES"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return trusted.includes(peer) || trusted.includes(peerRaw)
}

/** Source IP for the login guard. Forwarded headers are only trusted from known proxies. */
function loginSourceIp(c: Context): string {
  if (trustedForwarder(c)) {
    const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim()
    if (xff) return xff
    const real = c.req.header("x-real-ip")?.trim()
    if (real) return real
  }
  return clientIP(c.req.raw) ?? "unknown"
}

/** Extract a case-insensitive `Authorization: Bearer ...` token. */
function bearerToken(c: Context): string | undefined {
  const header = c.req.header("authorization")
  if (!header) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match?.[1]?.trim() || undefined
}

/** Session token from the API bearer header or the dashboard cookie. */
function sessionToken(c: Context): string | undefined {
  return bearerToken(c) ?? getCookie(c, COOKIE) ?? undefined
}

function authed(c: Context): boolean {
  return verifySession(db, sessionToken(c)).valid
}

/** Mark the session cookie Secure when the request arrived over HTTPS / a trusted TLS proxy. */
function isSecureRequest(c: Context): boolean {
  if ((process.env["ULCODE_COOKIE_SECURE"] ?? "0") === "1") return true
  if (trustedForwarder(c)) {
    const forwardedProto = (c.req.header("x-forwarded-proto") ?? "").split(",")[0]?.trim().toLowerCase()
    if (forwardedProto) return forwardedProto === "https"
  }
  try {
    return new URL(c.req.url).protocol === "https:"
  } catch {
    return false
  }
}

/** Re-issue the sliding session cookie with the same TTL as the DB expiry. */
function issueSessionCookie(c: Context, token: string): void {
  setCookie(c, COOKIE, token, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
    secure: isSecureRequest(c),
  })
}

/** Allowed cross-origin callers for /v1. Defaults to localhost (any port). */
function allowedCorsOrigin(c: Context): string | null {
  const origin = c.req.header("origin")
  if (!origin) return null
  const configured = (process.env["ULCODE_CORS_ORIGINS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  if (configured.length > 0) return configured.includes(origin) ? origin : null
  try {
    const parsed = new URL(origin)
    const self = new URL(c.req.url).origin
    if (parsed.origin === self) return origin
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsed.hostname) ? origin : null
  } catch {
    return null
  }
}

// /api/auth/* — login, logout, session state, password change.
const auth = new Hono()
auth.get("/state", (c) => {
  const ok = authed(c)
  return c.json({
    authed: ok,
    mustChange: mustChangePassword(db),
    ...(ok ? { lockouts: guardSnapshot(db) } : {}),
  })
})
auth.post("/login", async (c) => {
  // fail2ban: escalating lockout per source IP before touching the password check.
  const realIp = loginSourceIp(c)
  const verdict = guardCheck(db, realIp)
  if (!verdict.allowed) {
    return c.json({ ok: false, error: `too many attempts — locked for ${verdict.retryAfterSec}s` }, 429)
  }
  const body = await jsonObject(c)
  const res = login(db, typeof body["password"] === "string" ? body["password"] : "")
  if (!res.ok) {
    guardFail(db, realIp)
    return c.json({ ok: false, error: res.error }, 401)
  }
  guardClear(db, realIp)
  if (res.session) issueSessionCookie(c, res.session)
  return c.json({ ok: true, mustChange: res.mustChange === true, token: res.session })
})
auth.post("/logout", (c) => {
  // Revoke whichever session credentials the caller presented — both the Bearer token and
  // the dashboard cookie — so no copied/stale credential survives a logout.
  const bearer = bearerToken(c)
  const cookie = getCookie(c, COOKIE)
  if (bearer) logout(db, bearer)
  if (cookie && cookie !== bearer) logout(db, cookie)
  setCookie(c, COOKIE, "", {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: 0,
    secure: isSecureRequest(c),
  })
  return c.json({ ok: true })
})
auth.post("/password", async (c) => {
  const body = await jsonObject(c)
  // A valid login session is always required (even for the first-boot password change).
  if (!authed(c)) return c.json({ ok: false, error: "unauthorized" }, 401)
  const res = changePassword(
    db,
    typeof body["current"] === "string" ? body["current"] : "",
    typeof body["next"] === "string" ? body["next"] : "",
    sessionToken(c),
  )
  if (!res.ok) return c.json({ ok: false, error: res.error }, 400)
  return c.json({ ok: true })
})
app.route("/api/auth", auth)

// ---------- dashboard gate ----------
// Everything under /api (except /api/health and /api/auth/*) needs a valid session and a
// changed password. While the default password is active only the auth routes work.
app.use("/api/*", async (c, next) => {
  const p = c.req.path
  if (p === "/api/health" || p.startsWith("/api/auth/")) return next()
  const token = sessionToken(c)
  const verdict = verifySession(db, token)
  if (!verdict.valid) return c.json({ ok: false, error: "unauthorized — login at the dashboard" }, 401)
  if (verdict.renewed && token && getCookie(c, COOKIE)) issueSessionCookie(c, token)
  if (mustChangePassword(db)) return c.json({ ok: false, error: "password change required before using the API" }, 403)
  return next()
})

// Health probe for the app itself (the worker has its own /health inside Docker).
app.get("/api/health", (c) => c.json({ ok: true, service: "ulcode", port: PORT }))

// Feature routers.
app.route("/api/ip", ipRoutes(db))
app.route("/api/keys", apikeyRoutes(db))
app.route("/api/models", modelRoutes(db))
app.route("/api/autopilot", autopilotRoutes(db))

// ---------- CORS for the /v1 surface ----------
// Browser-based clients (e.g. router dashboards served on another localhost port)
// hit /v1 cross-origin and need preflight answers with the right headers. Only
// allowlisted origins are reflected (localhost by default, override with
// ULCODE_CORS_ORIGINS). Never enable credentialed CORS here: /v1 uses bearer tokens,
// while the dashboard cookie surface is same-origin only.
app.use("/v1/*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    const origin = allowedCorsOrigin(c)
    if (origin) {
      c.header("Access-Control-Allow-Origin", origin)
      c.header("Vary", "Origin")
    }
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
    c.header("Access-Control-Allow-Headers", "authorization, content-type, x-api-key")
    c.header("Access-Control-Max-Age", "86400")
    return c.body(null, 204)
  }
  await next()
  // Set CORS headers on the finalized response (handler Responses don't
  // inherit headers set before next()).
  const origin = allowedCorsOrigin(c)
  if (origin && c.res) {
    c.res.headers.set("Access-Control-Allow-Origin", origin)
    c.res.headers.append("Vary", "Origin")
  }
})

// Token management on /v1/tokens is operator-only (dashboard session), not a public mint.
const requireOperator = async (c: Context, next: () => Promise<void>) => {
  if (!authed(c)) return c.json({ ok: false, error: "unauthorized — login at the dashboard" }, 401)
  if (mustChangePassword(db)) return c.json({ ok: false, error: "password change required before using the API" }, 403)
  return next()
}
app.use("/v1/tokens", requireOperator)
app.use("/v1/tokens/*", requireOperator)

// OpenAI-compatible /v1 surface — point any OpenAI SDK / opencode client here.
app.route("/v1", openaiRoutes(db))

// Unknown API paths must always return JSON 404 (never the SPA/static fallback).
app.all("/api/*", (c) => c.json({ ok: false, error: "not found" }, 404))
app.all("/v1/*", (c) => c.json({ error: { message: "not found", type: "invalid_request_error" } }, 404))

// Serve the dashboard. Built assets take priority; fall back to a hint when absent.
// The SPA itself is public (login screen lives in the app); data is gated at /api.
if (existsSync(WEB_DIST)) {
  app.use("/*", serveStatic({ root: WEB_DIST }))
  app.get("*", serveStatic({ path: join(WEB_DIST, "index.html"), root: WEB_DIST }))
} else {
  app.get("*", (c) =>
    c.text("ulcode API is running. Build the dashboard with `bun run web:build` to serve the UI.", 200),
  )
}

// SPA fallback: unknown non-API paths return the dashboard shell.
app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ ok: false, error: "not found" }, 404)
  if (c.req.path.startsWith("/v1/")) return c.json({ error: { message: "not found", type: "invalid_request_error" } }, 404)
  const index = join(WEB_DIST, "index.html")
  if (existsSync(index)) {
    return c.html(Bun.file(index).text())
  }
  return c.text("not found", 404)
})

console.log(`[ulcode] dashboard + API on http://localhost:${PORT} (${servers.length} loopback listener${servers.length > 1 ? "s" : ""})`)
console.log(`[ulcode] egress worker: ${process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090 (host fallback)"}`)
