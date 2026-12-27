/**
 * ulcode/server.ts — the API + dashboard host.
 * Mounts the IP, API-key, and model routers, serves the built web dashboard, and listens
 * on PORT (default 20789). The database is opened and seeded on boot so the engine is
 * ready the moment the first request arrives.
 */
import { serveStatic } from "hono/bun"
import { Hono } from "hono"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { openDb } from "./db.ts"
import { syncFromGateway } from "./engine/models.ts"
import { startAutoPilot } from "./engine/autopilot.ts"
import { ensureTunnels, listOvpnConfigs } from "./engine/vpn-pool.ts"
import { ensureWarpTunnels } from "./engine/warp-pool.ts"
import { ipRoutes } from "./routes/ip.ts"
import { apikeyRoutes } from "./routes/apikey.ts"
import { modelRoutes } from "./routes/model.ts"
import { autopilotRoutes } from "./routes/autopilot.ts"
import { openaiRoutes } from "./routes/openai.ts"

const PORT = Number(process.env["PORT"] ?? 20789)
const WEB_DIST = join(import.meta.dir, "web", "dist")

const db = openDb()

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

// Health probe for the app itself (the worker has its own /health inside Docker).
app.get("/api/health", (c) => c.json({ ok: true, service: "ulcode", port: PORT }))

// Feature routers.
app.route("/api/ip", ipRoutes(db))
app.route("/api/keys", apikeyRoutes(db))
app.route("/api/models", modelRoutes(db))
app.route("/api/autopilot", autopilotRoutes(db))

// OpenAI-compatible /v1 surface — point any OpenAI SDK / opencode client here.
app.route("/v1", openaiRoutes(db))

// Serve the dashboard. Built assets take priority; fall back to a hint when absent.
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

const server = Bun.serve({
  port: PORT,
  fetch: app.fetch,
})

console.log(`[ulcode] dashboard + API on http://localhost:${server.port}`)
console.log(`[ulcode] egress worker: ${process.env["ULCODE_EGRESS_URL"] ?? "http://localhost:28090 (host fallback)"}`)
