/**
 * ulcode/paths.ts — project-local runtime path resolution.
 *
 * Runtime assets (SQLite DB, WARP wireproxy files, VPN `.ovpn` configs) default to paths
 * relative to the repository root, never to a machine-specific home directory. Environment
 * overrides may be absolute or relative; relative overrides resolve against PROJECT_ROOT too.
 */
import { resolve } from "node:path"

export const PROJECT_ROOT = resolve(import.meta.dir)

export function projectPath(envName: string, fallback: string): string {
  const raw = process.env[envName]?.trim()
  return resolve(PROJECT_ROOT, raw || fallback)
}
