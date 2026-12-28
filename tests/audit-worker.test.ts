/**
 * Audit test (egress worker): every non-raw /fetch makes an extra api.ipify.org call.
 * Run: bun test tests/audit-worker.test.ts
 */
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("x") })
  const p = s.port
  s.stop(true)
  return p
}

describe("FIX: worker calls echoIp (api.ipify.org) on every non-raw /fetch", () => {
  test("one non-raw fetch triggers one extra ipify request; raw fetch does not", async () => {
    const repo = join(import.meta.dir, "..")
    const port = await freePort()
    const target = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello") })
    const countFile = join(mkdtempSync(join(tmpdir(), "ulcode-worker-")), "count.txt")

    const proc = Bun.spawn(
      ["bun", "--preload", join(import.meta.dir, "worker-preload.ts"), "docker/egress/egress.ts"],
      {
        cwd: repo,
        env: {
          ...process.env,
          EGRESS_PORT: String(port),
          EGRESS_HOST: "127.0.0.1",
          ULCODE_TEST_COUNT_FILE: countFile,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    try {
      let up = false
      for (let i = 0; i < 60; i++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/health`)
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
        throw new Error(`worker did not start: ${err.slice(0, 500)}`)
      }
      expect(up).toBe(true)

      const targetUrl = `http://127.0.0.1:${target.port}/`
      const res1 = await fetch(`http://127.0.0.1:${port}/fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: targetUrl, method: "GET" }),
      })
      const json1 = (await res1.json()) as { ok: boolean; egressIp: string | null }
      expect(json1.ok).toBe(true)
      expect(json1.egressIp).toBeNull() // echoIp is opt-in
      expect(existsSync(countFile)).toBe(false)

      // Opt-in egressIp triggers exactly one ipify call.
      const res3 = await fetch(`http://127.0.0.1:${port}/fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: targetUrl, method: "GET", wantEgressIp: true }),
      })
      const json3 = (await res3.json()) as { ok: boolean; egressIp: string | null }
      expect(json3.egressIp).toBe("203.0.113.9")
      expect(await Bun.file(countFile).text()).toBe("1")

      // Raw mode must not call ipify again.
      const res2 = await fetch(`http://127.0.0.1:${port}/fetch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: targetUrl, method: "GET", raw: true }),
      })
      expect(await res2.text()).toBe("hello")
      expect(await Bun.file(countFile).text()).toBe("1")
    } finally {
      proc.kill()
      target.stop(true)
    }
  })
})
