/**
 * ulcode/engine/docker.ts — async Docker CLI wrapper + batched container inspection.
 *
 * Uses Bun.spawn instead of spawnSync so managing sibling containers never blocks the
 * event loop (status polling runs every 6s and `/vpn/down`/`/warp/down` can take a while).
 */
export interface DockerResult {
  ok: boolean
  out: string
  err: string
}

export async function docker(args: string[], timeoutMs = 30_000): Promise<DockerResult> {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env } })
  } catch (err) {
    return { ok: false, out: "", err: err instanceof Error ? err.message : String(err) }
  }
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill()
    } catch {
      /* already gone */
    }
  }, timeoutMs)
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
      proc.exited,
    ])
    return {
      ok: code === 0 && !timedOut,
      out: out.trim(),
      err: (err || (timedOut ? "timeout" : "")).trim(),
    }
  } catch (err) {
    return { ok: false, out: "", err: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

export interface ContainerState {
  running: boolean
  /** Docker health status: "healthy" | "unhealthy" | "starting" | "none". */
  health: string
}

const INSPECT_FORMAT = "{{.Name}}|{{.State.Running}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}"

/** Inspect several containers in one `docker inspect` call (async, non-blocking). */
export async function inspectContainers(names: string[]): Promise<Map<string, ContainerState>> {
  const out = new Map<string, ContainerState>()
  if (names.length === 0) return out
  for (const name of names) out.set(name, { running: false, health: "none" })
  const r = await docker(["inspect", "-f", INSPECT_FORMAT, ...names], 10_000)
  for (const line of r.out.split(/\r?\n/)) {
    const parts = line.split("|")
    if (parts.length < 3) continue
    const rawName = (parts[0] ?? "").replace(/^\//, "")
    const name = names.find((n) => n === rawName || n === `/${rawName}`) ?? rawName
    out.set(name, { running: parts[1] === "true", health: (parts[2] ?? "none") || "none" })
  }
  return out
}

export async function containerRunning(name: string): Promise<boolean> {
  const states = await inspectContainers([name])
  return states.get(name)?.running === true
}
