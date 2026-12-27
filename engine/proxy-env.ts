/**
 * ulcode/engine/proxy-env.ts — mirror the live exit into the conventional proxy env vars.
 * Anything that reads HTTP_PROXY/HTTPS_PROXY/ALL_PROXY (subprocesses, tools, the AI SDK's
 * own fetch when configured) follows the rotated exit from here.
 */

const KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"] as const

/** Point every proxy env var at `target`, making it the live egress for env-aware clients. */
export function applyProxyEnv(target: string): void {
  if (typeof process === "undefined" || !process.env) return
  for (const k of KEYS) process.env[k] = target
}

/** Remove every proxy env var, returning the process to a direct exit. */
export function clearProxyEnv(): void {
  if (typeof process === "undefined" || !process.env) return
  for (const k of KEYS) delete process.env[k]
}

/** The proxy target currently in effect, if any. */
export function currentProxyEnv(): string | null {
  if (typeof process === "undefined" || !process.env) return null
  return process.env["HTTPS_PROXY"] ?? process.env["HTTP_PROXY"] ?? process.env["ALL_PROXY"] ?? null
}
