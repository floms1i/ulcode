/**
 * ulcode/routes/ip.ts — the IP/egress API surface.
 * Scrape new exits from platforms, validate the pool, list what is alive, rotate the
 * live exit, and report engine + worker status. All outbound work goes through the
 * Docker egress layer, so these endpoints never put a raw socket on the host.
 */
import { Hono } from "hono"
import { scrape } from "../engine/scraper.ts"
import { validateAll } from "../engine/validator.ts"
import { sweepQuota } from "../engine/quota-sweep.ts"
import { rotate, clearExit, currentExit } from "../engine/rotator.ts"
import { egressAvailable, workerEgressIp } from "../engine/egress-client.ts"
import { ensureTunnels, listOvpnConfigs, ovpnDir, rotateTunnel, slotStatus, stopAllTunnels } from "../engine/vpn-pool.ts"
import { ensureWarpTunnels, rotateWarpExit, stopAllWarp, warpSlotStatus } from "../engine/warp-pool.ts"
import { autoConfigCount, replenishOvpnConfigs } from "../engine/vpn-gate.ts"
import { getRotation, listProxies } from "../db.ts"
import type { Database } from "bun:sqlite"

export function ipRoutes(db: Database): Hono {
  const app = new Hono()

  // GET /api/ip/status — engine + worker health and current exit.
  app.get("/status", async (c) => {
    const worker = await egressAvailable()
    return c.json({
      workerOnline: worker,
      rotation: getRotation(db),
      currentExit: currentExit(db),
      aliveCount: listProxies(db, true, 1000).length,
      totalCount: listProxies(db, false, 1000).length,
    })
  })

  // POST /api/ip/scrape — pull fresh exits from the platform registry.
  app.post("/scrape", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const selected = Array.isArray(body.sources) ? body.sources.map(String) : undefined
    const outcome = await scrape(db, selected)
    return c.json({ ok: true, ...outcome })
  })

  // POST /api/ip/validate — prove which exits are alive and rank them.
  app.post("/validate", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const result = await validateAll(db, {
      onlyAlive: body.onlyAlive === true,
      maxLatencyMs: typeof body.maxLatencyMs === "number" ? body.maxLatencyMs : undefined,
      limit: typeof body.limit === "number" ? body.limit : undefined,
    })
    return c.json({ ok: true, ...result })
  })

  // POST /api/ip/sweep — probe every alive exit with the CLI harness fingerprint and find
  // the ones whose free-tier quota bucket is still fresh (200). 429s stamp the retry-after
  // window on the exit so the rotator ranks fresh buckets first.
  app.post("/sweep", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const result = await sweepQuota(db, {
      limit: typeof body.limit === "number" ? body.limit : undefined,
      concurrency: typeof body.concurrency === "number" ? body.concurrency : undefined,
    })
    return c.json({ ok: true, swept: result.swept, fresh: result.fresh, limited: result.limited, dead: result.dead, winners: result.winners })
  })

  // GET /api/ip/list — the pool, alive-only by default.
  app.get("/list", (c) => {
    const onlyAlive = c.req.query("alive") !== "0"
    const limit = Number(c.req.query("limit") ?? 200)
    return c.json({ ok: true, proxies: listProxies(db, onlyAlive, limit) })
  })

  // POST /api/ip/rotate — move the live exit to the next fastest alive proxy.
  app.post("/rotate", (c) => {
    const result = rotate(db)
    return c.json({ ...result }, result.ok ? 200 : 409)
  })

  // POST /api/ip/direct — drop the proxy and go direct.
  app.post("/direct", (c) => {
    const rotation = clearExit(db)
    return c.json({ ok: true, rotation })
  })

  // GET /api/ip/egress — the worker's observed public egress IP.
  app.get("/egress", async (c) => {
    const ip = await workerEgressIp()
    return c.json({ ok: true, ip })
  })

  // ---- residential VPN tunnel pool (gluetun containers from .ovpn configs) ----

  // GET /api/ip/vpn — every tunnel slot, its config and exit IP.
  app.get("/vpn", (c) => {
    return c.json({
      ok: true,
      dir: ovpnDir(),
      configs: listOvpnConfigs().length,
      autoConfigs: autoConfigCount(),
      slots: slotStatus(db),
    })
  })

  // POST /api/ip/vpn/replenish — pull fresh .ovpn configs from VPN Gate (body: { maxNew? }).
  app.post("/vpn/replenish", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const maxNew = typeof body.maxNew === "number" ? Math.max(1, Math.min(body.maxNew, 100)) : 30
    const result = await replenishOvpnConfigs(db, { maxNew })
    return c.json({ ok: result.error === null, ...result, configs: listOvpnConfigs().length, autoConfigs: autoConfigCount() })
  })

  // POST /api/ip/vpn/up — bring the tunnel pool up (body: { count? }).
  app.post("/vpn/up", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const count = typeof body.count === "number" ? Math.max(1, Math.min(body.count, 16)) : 2
    const slots = await ensureTunnels(db, count)
    return c.json({ ok: slots.some((s) => s.status === "running"), slots })
  })

  // POST /api/ip/vpn/down — stop every tunnel container.
  app.post("/vpn/down", (c) => {
    stopAllTunnels(db)
    return c.json({ ok: true, slots: slotStatus(db) })
  })

  // POST /api/ip/vpn/rotate — restart the live tunnel on the next .ovpn config (new IP).
  app.post("/vpn/rotate", async (c) => {
    const cur = currentExit(db)
    const slot = await rotateTunnel(db, cur)
    if (!slot || slot.status !== "running") {
      return c.json({ ok: false, message: slot?.message ?? "no config available", slots: slotStatus(db) }, 409)
    }
    return c.json({ ok: true, slot, slots: slotStatus(db) })
  })

  // ---- Cloudflare WARP pool (wireproxy containers, fresh egress IPv6 per session) ----

  // GET /api/ip/warp — every WARP slot and its current egress IPv6.
  app.get("/warp", (c) => {
    return c.json({ ok: true, slots: warpSlotStatus(db) })
  })

  // POST /api/ip/warp/up — bring the WARP pool up (body: { count? }).
  app.post("/warp/up", async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const count = typeof body.count === "number" ? Math.max(1, Math.min(body.count, 16)) : 2
    const slots = await ensureWarpTunnels(db, count)
    return c.json({ ok: slots.some((s) => s.status === "running"), slots })
  })

  // POST /api/ip/warp/rotate — roll the live WARP slot to a fresh egress IPv6.
  app.post("/warp/rotate", async (c) => {
    const r = await rotateWarpExit(db, new Set())
    return c.json({ ok: r.ok, message: r.message, proxy: r.proxy, slots: warpSlotStatus(db) }, r.ok ? 200 : 409)
  })

  // POST /api/ip/warp/down — stop every WARP container.
  app.post("/warp/down", (c) => {
    stopAllWarp(db)
    return c.json({ ok: true, slots: warpSlotStatus(db) })
  })

  return app
}
