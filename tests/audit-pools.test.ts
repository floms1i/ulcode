/**
 * Audit tests (exit pools): WARP roll stale-alive, env pool flags ignored on-demand,
 * hardcoded probe model, healthcheck handling, batched/async docker inspect.
 * Run: bun test tests/audit-pools.test.ts
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ulcode-pools-"))
const binDir = join(dir, "bin")
const stateDir = join(dir, "docker-state")
const wireproxyBin = join(dir, "wireproxy")
const wireproxyConf = join(dir, "wireproxy.conf")
const ovpnDir = join(dir, "ovpn")
const ovpnAutoDir = join(dir, "ovpn-auto")
mkdirSync(binDir, { recursive: true })
mkdirSync(stateDir, { recursive: true })
writeFileSync(wireproxyBin, "#!/bin/sh\n")
writeFileSync(wireproxyConf, "[Interface]\n")
mkdirSync(ovpnDir, { recursive: true })
mkdirSync(ovpnAutoDir, { recursive: true })
writeFileSync(join(ovpnDir, "test.ovpn"), "remote 1.2.3.4 1194\nproto udp\n")

// Fake docker CLI: state kept as files under FAKE_DOCKER_STATE, calls appended to calls.log.
const dockerScript = `#!/bin/sh
STATE="$FAKE_DOCKER_STATE"
cmd="$1"; shift
echo "$cmd $*" >> "$STATE/calls.log"
case "$cmd" in
  rm)
    name=""
    for a in "$@"; do name="$a"; done
    rm -f "$STATE/run_$name" "$STATE/nh_$name"
    exit 0;;
  create)
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--name" ]; then : > "$STATE/created_$a"; fi
      prev="$a"
    done
    exit 0;;
  cp) exit 0;;
  start)
    : > "$STATE/run_$1"
    exit 0;;
  inspect)
    if [ "$1" = "-f" ]; then shift 2; fi
    for name in "$@"; do
      if [ -f "$STATE/run_$name" ]; then running=true; else running=false; fi
      if [ -f "$STATE/nh_$name" ]; then health=none; elif [ -f "$STATE/run_$name" ]; then health=healthy; else health=none; fi
      echo "$name|$running|$health"
    done
    exit 0;;
  logs) exit 0;;
esac
exit 0
`
writeFileSync(join(binDir, "docker"), dockerScript)
chmodSync(join(binDir, "docker"), 0o755)
process.env["PATH"] = `${binDir}:${process.env["PATH"] ?? ""}`
process.env["FAKE_DOCKER_STATE"] = stateDir

const REAL_FETCH = globalThis.fetch
process.env["ULCODE_EGRESS_URL"] = "http://egress.test"
process.env["ULCODE_WIREPROXY_BIN"] = wireproxyBin
process.env["ULCODE_WIREPROXY_CONF"] = wireproxyConf
process.env["ULCODE_OVPN_DIR"] = ovpnDir
process.env["ULCODE_OVPN_AUTO_DIR"] = ovpnAutoDir
process.env["ULCODE_WARP_SLOTS"] = "1"
process.env["ULCODE_VPN_SLOTS"] = "1"
process.env["ULCODE_WARP_POOL"] = "0"
process.env["ULCODE_VPN_POOL"] = "0"

const { openDb, upsertModel } = await import("../db.ts")
const { rollWarpSlot, rotateWarpExit, registerWarpSlot } = await import("../engine/warp-pool.ts")
const { rotateExit, slotStatus } = await import("../engine/vpn-pool.ts")
const { clearProxyEnv } = await import("../engine/proxy-env.ts")

const chatModels: string[] = []

function hasContainer(name: string): boolean {
  return existsSync(join(stateDir, `run_${name}`))
}

function addContainer(name: string): void {
  writeFileSync(join(stateDir, `run_${name}`), "")
}

function setNoHealth(name: string): void {
  writeFileSync(join(stateDir, `nh_${name}`), "")
}

function dockerCalls(): string[] {
  const file = join(stateDir, "calls.log")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
}

function setFetch(ip: string, chatStatus = 200) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    if (url.endsWith("/health")) return new Response("ok", { status: 200 })
    if (url.endsWith("/fetch")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { url?: string; body?: string }
      if ((body.url ?? "").includes("ipify")) return new Response(ip, { status: 200 })
      if ((body.url ?? "").includes("chat/completions")) {
        try {
          const parsed = JSON.parse(body.body ?? "{}") as { model?: string }
          if (parsed.model) chatModels.push(parsed.model)
        } catch {
          /* ignore */
        }
        return new Response(chatStatus === 200 ? "ok" : "{}", { status: chatStatus })
      }
      return new Response("ok", { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

beforeEach(() => {
  rmSync(stateDir, { recursive: true, force: true })
  mkdirSync(stateDir, { recursive: true })
  chatModels.length = 0
  process.env["ULCODE_WARP_POOL"] = "0"
  process.env["ULCODE_VPN_POOL"] = "0"
})

describe("FIX: WARP roll clears proxies.alive when new exit is drained/same", () => {
  test("rollWarpSlot removes container, clears slot, and marks proxy dead", async () => {
    const db = openDb(":memory:")
    registerWarpSlot(db, 1, "9.9.9.9")
    setFetch("9.9.9.9") // every reconnect yields the same drained IPv6

    const result = await rollWarpSlot(db, 1, { avoidExitIp: "9.9.9.9", maxTries: 1 })
    expect(result.status).toBe("error")
    const proxy = db.query("SELECT alive FROM proxies WHERE ip = 'ulcode-warp-1'").get() as { alive: number }
    const slot = db.query("SELECT exit_ip FROM warp_slots WHERE slot = 1").get() as { exit_ip: string | null }
    expect(slot.exit_ip).toBeNull()
    expect(hasContainer("ulcode-warp-1")).toBe(false)
    expect(proxy.alive).toBe(0)
  })
})

describe("FIX: ULCODE_WARP_POOL=0 / ULCODE_VPN_POOL=0 respected on-demand", () => {
  test("rotateWarpExit does not create a WARP container when ULCODE_WARP_POOL=0", async () => {
    expect(process.env["ULCODE_WARP_POOL"]).toBe("0")
    const db = openDb(":memory:")
    setFetch("7.7.7.7", 200)

    const r = await rotateWarpExit(db, new Set())
    expect(r.ok).toBe(false)
    expect(dockerCalls().some((c) => c.startsWith("create") && c.includes("ulcode-warp-1"))).toBe(false)
    expect(chatModels.length).toBe(0)
  })

  test("rotateExit does not create a gluetun VPN container when ULCODE_VPN_POOL=0", async () => {
    expect(process.env["ULCODE_VPN_POOL"]).toBe("0")
    const db = openDb(":memory:")
    setFetch("8.8.8.8", 200)

    const r = await rotateExit(db, new Set())
    expect(r.ok).toBe(false)
    expect(dockerCalls().some((c) => c.startsWith("create") && c.includes("ulcode-vpn-1"))).toBe(false)
    expect(chatModels.length).toBe(0)
  })
})

describe("FIX: chat probes use a catalog model, not hardcoded big-pickle", () => {
  test("rotateWarpExit probes with the seeded model", async () => {
    process.env["ULCODE_WARP_POOL"] = "1"
    const db = openDb(":memory:")
    upsertModel(db, { providerId: "opencode", modelId: "probe-model", name: "Probe", free: true })
    setFetch("7.7.7.7", 200)
    const r = await rotateWarpExit(db, new Set())
    expect(r.ok).toBe(true)
    expect(chatModels).toContain("probe-model")
    expect(chatModels).not.toContain("big-pickle")
  })

  test("rotateExit probes with the seeded model", async () => {
    process.env["ULCODE_VPN_POOL"] = "1"
    const db = openDb(":memory:")
    upsertModel(db, { providerId: "opencode", modelId: "probe-model", name: "Probe", free: true })
    setFetch("8.8.8.8", 200)
    const r = await rotateExit(db, new Set())
    expect(r.ok).toBe(true)
    expect(chatModels).toContain("probe-model")
    expect(chatModels).not.toContain("big-pickle")
  })
})

describe("FIX: containerHealthy treats missing healthcheck as unhealthy", () => {
  test("running container with Health=none is reported as error", async () => {
    const db = openDb(":memory:")
    addContainer("ulcode-vpn-1")
    setNoHealth("ulcode-vpn-1")
    const slots = await slotStatus(db)
    expect(slots.find((s) => s.slot === 1)?.status).toBe("error")
  })
})

describe("PERF FIX: slotStatus batches async docker inspect calls", () => {
  test("slotStatus with one running slot triggers a single inspect call", async () => {
    const db = openDb(":memory:")
    addContainer("ulcode-vpn-1")
    const slots = await slotStatus(db)
    expect(slots.length).toBe(1)
    const inspects = dockerCalls().filter((c) => c.startsWith("inspect "))
    expect(inspects.length).toBe(1)
  })
})

afterEach(() => {
  clearProxyEnv()
  globalThis.fetch = REAL_FETCH
})
