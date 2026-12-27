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
import { openDb } from "./db.ts"
import { syncFromGateway } from "./engine/models.ts"
import { startAutoPilot } from "./engine/autopilot.ts"
import { ensureTunnels, listOvpnConfigs } from "./engine/vpn-pool.ts"
import { ensureWarpTunnels } from "./engine/warp-pool.ts"
import { ensureOperator, login, logout, checkSession, changePassword, mustChangePassword, guardCheck, guardFail, guardClear, guardSnapshot } from "./engine/operator-auth.ts"
import { ipRoutes } from "./routes/ip.ts"
import { apikeyRoutes } from "./routes/apikey.ts"
import { modelRoutes } from "./routes/model.ts"
import { autopilotRoutes } from "./routes/autopilot.ts"
import { openaiRoutes } from "./routes/openai.ts"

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
  void ensureWarpTunnels(db, Number(process.env["ULCODE_WARP_SLOTS"] ?? 2)).then((slots) => {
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
  void ensureTunnels(db, Number(process.env["ULCODE_VPN_SLOTS"] ?? 2)).then((slots) => {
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

// ---------- operator auth ----------
const COOKIE = "ulcode_session"
/** The Bun server handle — declared early so auth routes can resolve the client IP.
 *  Loopback-only by default: binds BOTH 127.0.0.1 and ::1 so clients whose
 *  runtime resolves localhost to IPv6 (undici, many Node/Bun tools) still
 *  connect. Set ULCODE_BIND (e.g. 0.0.0.0) to expose deliberately. */
const servers = process.env["ULCODE_BIND"]
  ? [Bun.serve({ hostname: process.env["ULCODE_BIND"], port: PORT, fetch: app.fetch })]
  : [
      Bun.serve({ hostname: "127.0.0.1", port: PORT, fetch: app.fetch }),
      Bun.serve({ hostname: "::1", port: PORT, fetch: app.fetch }),
    ]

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

function authed(c: Context): boolean {
  // Session rides an httpOnly cookie (browser) or a Bearer token (API/script use).
  const bearer = c.req.header("authorization")
  const token = bearer?.startsWith("Bearer ") ? bearer.slice(7) : undefined
  return checkSession(db, token ?? getCookie(c, COOKIE))
}

// /api/auth/* — login, logout, session state, password change.
const auth = new Hono()
auth.get("/state", (c) => c.json({ authed: authed(c), mustChange: mustChangePassword(db), lockouts: guardSnapshot(db) }))
auth.post("/login", async (c) => {
  // fail2ban: escalating lockout per source IP before touching the password check.
  const realIp =
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ||
    c.req.header("x-real-ip") ||
    clientIP(c.req.raw) ||
    "unknown"
  const verdict = guardCheck(db, realIp)
  if (!verdict.allowed) {
    return c.json({ ok: false, error: `too many attempts — locked for ${verdict.retryAfterSec}s` }, 429)
  }
  const body = await c.req.json().catch(() => ({}))
  const res = login(db, typeof body.password === "string" ? body.password : "")
  if (!res.ok) {
    guardFail(db, realIp)
    return c.json({ ok: false, error: res.error }, 401)
  }
  guardClear(db, realIp)
  if (res.session) setCookie(c, COOKIE, res.session, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: 12 * 3600 })
  return c.json({ ok: true, mustChange: res.mustChange === true, token: res.session })
})
auth.post("/logout", (c) => {
  const h = c.req.header("authorization")
  logout(db, h?.startsWith("Bearer ") ? h.slice(7) : undefined)
  setCookie(c, COOKIE, "", { maxAge: 0, path: "/" })
  return c.json({ ok: true })
})
auth.post("/password", async (c) => {
  const body = await c.req.json().catch(() => ({}))
  // The very first change may ride the fresh login session; afterwards a valid session is required.
  if (!mustChangePassword(db) && !authed(c)) return c.json({ ok: false, error: "unauthorized" }, 401)
  const res = changePassword(db, typeof body.current === "string" ? body.current : "", typeof body.next === "string" ? body.next : "")
  if (!res.ok) return c.json({ ok: false, error: res.error }, 400)
  return c.json({ ok: true })
})
app.route("/api/auth", auth)

// ---------- dashboard gate ----------
// Everything under /api (except /api/health and /api/auth/*) needs a valid session.
app.use("/api/*", async (c, next) => {
  const p = c.req.path
  if (p === "/api/health" || p.startsWith("/api/auth/")) return next()
  if (!authed(c)) return c.json({ ok: false, error: "unauthorized — login at the dashboard" }, 401)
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
// hit /v1 cross-origin and need preflight answers with the right headers —
// without them every request is blocked before it ever reaches the handler,
// which clients report as an unhelpful "Invalid". The dashboard (/api) stays
// same-origin and needs none of this.
app.use("/v1/*", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    const pre = c.req.header("origin")
    if (pre) {
      c.header("Access-Control-Allow-Origin", pre)
      c.header("Vary", "Origin")
      c.header("Access-Control-Allow-Credentials", "true")
    }
    c.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    c.header("Access-Control-Allow-Headers", "authorization, content-type, x-api-key")
    c.header("Access-Control-Max-Age", "86400")
    return c.body(null, 204)
  }
  await next()
  // Set CORS headers on the finalized response (handler Responses don't
  // inherit headers set before next()).
  const origin = c.req.header("origin")
  if (origin && c.res) {
    c.res.headers.set("Access-Control-Allow-Origin", origin)
    c.res.headers.append("Vary", "Origin")
    c.res.headers.set("Access-Control-Allow-Credentials", "true")
  }
})

// OpenAI-compatible /v1 surface — point any OpenAI SDK / opencode client here.
app.route("/v1", openaiRoutes(db))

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
  const index = join(WEB_DIST, "index.html")
  if (existsSync(index)) {
    return c.html(Bun.file(index).text())
  }
  return c.text("not found", 404)
})

console.log(`[ulcode] dashboard + API on http://localhost:${PORT} (${servers.length} loopback listener${servers.length > 1 ? "s" : ""})`)
console.log(`[ulcode] egress worker: ${process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090 (host fallback)"}`)
