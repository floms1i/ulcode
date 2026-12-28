/**
 * ulcode/engine/proxy-env.ts — mirror the live exit into the conventional proxy env vars.
 * Anything that reads HTTP_PROXY/HTTPS_PROXY/ALL_PROXY (subprocesses, tools, the AI SDK's
 * own fetch when configured) follows the rotated exit from here.
 */

// Tracked in-process instead of mutating process.env: Bun's global fetch honours
// HTTP_PROXY/HTTPS_PROXY, so writing them would hijack internal fetches (egress worker,
// localhost requests) and route them through the rotated exit. Callers that need the live
// exit pass it explicitly (proxy option) or read currentProxyEnv().
let current: string | null = null

/** Point the live exit target at `target`. */
export function applyProxyEnv(target: string): void {
  current = target
}

/** Clear the live exit target, returning the process to a direct exit. */
export function clearProxyEnv(): void {
  current = null
}

/** The proxy target currently in effect, if any. */
export function currentProxyEnv(): string | null {
  return current
}
