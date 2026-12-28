/**
 * Audit tests (autopilot + server bootstrap): hardcoded slot count 2, env slots used as
 * boot count, and server trust-proxy / Secure-cookie header handling.
 * Run: bun test tests/audit-autopilot.test.ts
 */
import { describe, expect, test, mock } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// --- Part 1: autopilot hardcodes ensureWarpTunnels/ensureTunnels count to 2 ---
process.env["ULCODE_WARP_POOL"] = "1"
process.env["ULCODE_VPN_POOL"] = "1"
process.env["ULCODE_WARP_SLOTS"] = "3"
process.env["ULCODE_VPN_SLOTS"] = "3"

let warpCount: number | undefined
let vpnCount: number | undefined

mock.module("../engine/warp-pool.ts", () => ({
  ensureWarpTunnels: async (_db: unknown, count: number) => {
    warpCount = count
    return []
  },
  refreshBurnedWarp: async () => [],
  rotateWarpExit: async () => ({ ok: false, proxy: null, message: "no warp" }),
  burnWarpExit: () => {},
  pickWarpExit: () => null,
}))
mock.module("../engine/vpn-pool.ts", () => ({
  ensureTunnels: async (_db: unknown, count: number) => {
    vpnCount = count
    return []
  },
  listOvpnConfigs: () => Array.from({ length: 40 }, (_, i) => `c${i}.ovpn`),
  refreshBurnedTunnels: async () => [],
  rotateExit: async () => ({ ok: false, proxy: null, message: "no vpn" }),
  burnVpnExit: () => {},
  pickVpnExit: () => null,
}))
mock.module("../engine/vpn-gate.ts", () => ({
  replenishOvpnConfigs: async () => ({ fetched: 0, written: 0, skipped: 0, error: null }),
}))
mock.module("../engine/scraper.ts", () => ({
  scrape: async () => ({ discovered: 0, inserted: 0, duplicates: 0, perSource: {}, errors: [] }),
}))
mock.module("../engine/validator.ts", () => ({
  validateAll: async () => ({ validated: 0, dead: 0, fastest: null }),
  proxyUrl: () => "",
}))
mock.module("../engine/rotator.ts", () => ({
  currentExit: () => null,
  exitIdentity: () => "",
  rotate: async () => ({ ok: false, proxy: null, message: "" }),
}))
mock.module("../engine/models.ts", () => ({
  GATEWAY_CHAT: "http://gateway.test/chat/completions",
}))
mock.module("../engine/quota-test.ts", () => ({
  classify: () => "unknown",
}))
mock.module("../engine/egress-client.ts", () => ({
  egress: async () => {
    throw new Error("not used")
  },
}))
mock.module("../engine/harness.ts", () => ({
  mintSessionId: () => "ses_test",
  harnessHeaders: () => ({}),
  dressRequestBody: (b: unknown) => b,
}))
mock.module("../engine/apikey-vault.ts", () => ({
  pickKey: () => null,
  secret: () => null,
}))

const { openDb } = await import("../db.ts")
const { runCycle } = await import("../engine/autopilot.ts")

describe("FIX: autopilot hardcodes 2 slots instead of configured slot count", () => {
  test("runCycle calls ensureWarpTunnels(db,2) and ensureTunnels(db,2) with *_SLOTS=3", async () => {
    const db = openDb(":memory:")
    await runCycle(db)
    expect(warpCount).toBe(3)
    expect(vpnCount).toBe(3)
  })

  test("server boot passes *_SLOTS as count while README claims pool boots 2", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs")
    const repo = join(import.meta.dir, "..")
    const serverSrc = readFileSync(join(repo, "server.ts"), "utf8")
    const readme = readFileSync(join(repo, "README.md"), "utf8")
    expect(serverSrc).toContain("ensureWarpTunnels(db, 2)")
    expect(serverSrc).toContain("ensureTunnels(db, 2)")
    expect(readme).toContain("max WARP tunnel slots")
    expect(readme).toMatch(/`ULCODE_WARP_SLOTS` \| `4` \(pool boots `2`\)/)
  })
})

// --- Part 2: server subprocess tests ---
async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") })
  const p = s.port
  s.stop(true)
  return p
}

async function startServer(extraEnv: Record<string, string>) {
  const repo = join(import.meta.dir, "..")
  const port = await freePort()
  const dir = mkdtempSync(join(tmpdir(), "ulcode-srv-"))
  const proc = Bun.spawn(["bun", "server.ts"], {
    cwd: repo,
    env: {
      ...process.env,
      PORT: String(port),
      ULCODE_BIND: "127.0.0.1",
      ULCODE_DB: join(dir, "test.sqlite"),
      ULCODE_AUTOPILOT: "0",
      ULCODE_WARP_POOL: "0",
      ULCODE_VPN_POOL: "0",
      ULCODE_EGRESS_URL: "http://127.0.0.1:1",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  let up = false
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`)
      if (r.ok) {
        up = true
        break
      }
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  if (!up) {
    const err = await new Response(proc.stderr).text().catch(() => "")
    proc.kill()
    throw new Error(`server did not start: ${err.slice(0, 500)}`)
  }
  return { proc, port }
}

describe("FIX: X-Forwarded-For trusted from any peer when ULCODE_TRUST_PROXY=1", () => {
  test("lockout keyed on spoofable header; changing XFF bypasses the lockout", async () => {
    const { proc, port } = await startServer({ ULCODE_TRUST_PROXY: "1" })
    try {
      const login = (xff: string) =>
        fetch(`http://127.0.0.1:${port}/api/auth/login`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": xff },
          body: JSON.stringify({ password: "wrong" }),
        })
      for (let i = 0; i < 5; i++) {
        expect((await login("1.2.3.4")).status).toBe(401)
      }
      expect((await login("1.2.3.4")).status).toBe(429) // locked for the real peer
      // Spoofing a different XFF from the same untrusted peer does not bypass the lockout.
      expect((await login("5.6.7.8")).status).toBe(429)
    } finally {
      proc.kill()
    }
  })
})

describe("FIX: isSecureRequest trusts X-Forwarded-Proto without ULCODE_TRUST_PROXY", () => {
  test("login with x-forwarded-proto: https gets Secure cookie even with trust proxy off", async () => {
    const { proc, port } = await startServer({ ULCODE_TRUST_PROXY: "0" })
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-proto": "https" },
        body: JSON.stringify({ password: "123456" }),
      })
      expect(res.status).toBe(200)
      const cookie = res.headers.get("set-cookie") ?? ""
      expect(cookie).not.toContain("Secure")
    } finally {
      proc.kill()
    }
  })
})

describe("FIX: app JSON routes have no body size limit", () => {
  test("a 5 MiB JSON body to /api/auth/login is accepted (401, not 413)", async () => {
    const { proc, port } = await startServer({ ULCODE_TRUST_PROXY: "0" })
    try {
      const big = JSON.stringify({ password: "wrong", padding: "x".repeat(5 * 1024 * 1024) })
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: big,
      })
      expect(res.status).toBe(413)
    } finally {
      proc.kill()
    }
  })
})
