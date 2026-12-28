/**
 * Audit test (vpn-gate): sanitized filename truncation collides and silently overwrites.
 * Run: bun test tests/audit-vpngate.test.ts
 */
import { describe, expect, test, afterEach } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ulcode-vpngate-"))
const autoDir = join(dir, "ovpn-auto")
const staticDir = join(dir, "ovpn")
mkdirSync(autoDir, { recursive: true })
mkdirSync(staticDir, { recursive: true })

const REAL_FETCH = globalThis.fetch
process.env["ULCODE_EGRESS_URL"] = "http://egress.test"
process.env["ULCODE_OVPN_AUTO_DIR"] = autoDir
process.env["ULCODE_OVPN_DIR"] = staticDir

const { openDb } = await import("../db.ts")
const { replenishOvpnConfigs, AUTO_OVPN_DIR } = await import("../engine/vpn-gate.ts")

function csvFor(configs: Array<{ host: string; remoteHost: string }>): string {
  const header = "HostName,IP,Score,Ping,CountryLong,CountryShort,OpenVPN_ConfigData_Base64"
  const rows = configs.map((c, i) => {
    const cfg = `client\nremote ${c.remoteHost} 1194\nproto udp\n`
    const b64 = Buffer.from(cfg, "utf8").toString("base64")
    return [c.host, `10.0.0.${i + 1}`, "100", "10", "United States", "US", b64].join(",")
  })
  return [header, ...rows, "*"].join("\n")
}

describe("FIX: vpn-gate filename truncation collides and overwrites config", () => {
  test("two different servers produce one file; written=2 but only 1 file exists", async () => {
    const longHost = "a".repeat(40)
    const longRemoteA = "r".repeat(48) + "one"
    const longRemoteB = "r".repeat(48) + "two"
    const csv = csvFor([
      { host: `${longHost}ONE`, remoteHost: longRemoteA },
      { host: `${longHost}TWO`, remoteHost: longRemoteB },
    ])

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith("/health")) return new Response("ok", { status: 200 })
      if (url.endsWith("/fetch")) {
        return new Response(
          JSON.stringify({ ok: true, status: 200, headers: {}, body: csv, egressIp: null, ms: 1 }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      throw new Error(`unexpected fetch ${url}`)
    }) as typeof fetch

    const out = await replenishOvpnConfigs(openDb(":memory:"), { maxNew: 5 })
    expect(out.error).toBeNull()
    expect(out.written).toBe(2)
    const files = readdirSync(AUTO_OVPN_DIR).filter((f) => f.endsWith(".ovpn"))
    expect(files.length).toBe(2) // distinct hashed filenames — no overwrite
  })
})

afterEach(() => {
  globalThis.fetch = REAL_FETCH
})
