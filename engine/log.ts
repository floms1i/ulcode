/**
 * ulcode/engine/log.ts — tiny level-aware logger. Per-attempt chatter is debug-only so
 * normal operation isn't flooded with one line per request.
 */
const LEVEL = (process.env["ULCODE_LOG_LEVEL"] ?? (process.env["ULCODE_DEBUG"] === "1" ? "debug" : "info")).toLowerCase()

export function debugEnabled(): boolean {
  return LEVEL === "debug"
}

export function debugLog(...args: unknown[]): void {
  if (debugEnabled()) console.log(...args)
}
