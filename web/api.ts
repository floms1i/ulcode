/**
 * ulcode/web/src/api.ts — typed client for the ulcode API.
 * Every dashboard action funnels through here so the UI stays declarative.
 */

export interface ProxyRow {
  id: number
  ip: string
  port: number
  source: string
  protocol: string
  latency_ms: number | null
  successes: number
  failures: number
  alive: number
  /** Epoch ms until which this exit's free-tier bucket is exhausted, if stamped. */
  quota_until?: number | null
  last_checked: string | null
}

/** One Cloudflare WARP tunnel slot: a wireproxy container whose egress IPv6 changes on
 * every reconnect (each fresh IPv6 gets a full ~40-request free-tier bucket). */
export interface WarpSlot {
  slot: number
  container: string
  exitIp: string | null
  status: "running" | "stopped" | "starting" | "error"
  message: string | null
}

export interface VpnSlot {
  slot: number
  container: string
  config: string | null
  exitIp: string | null
  status: "running" | "stopped" | "starting" | "error"
  message: string | null
}

export interface AccessTokenRow {
  id: number
  label: string
  preview: string
  created_at: string
  last_used: string | null
  requests: number
  revoked: boolean
}

export interface RotationState {
  current_proxy_id: number | null
  rotations: number
  epoch: string
  rotated_at: string | null
  last_error: string | null
}

export interface Status {
  workerOnline: boolean
  rotation: RotationState
  currentExit: ProxyRow | null
  aliveCount: number
  totalCount: number
}

export interface ModelRow {
  id: number
  provider_id: string
  model_id: string
  name: string
  free: number
  context: number | null
  cost_input: number | null
  cost_output: number | null
  enabled: number
  quota_state: string
  tested_at: string | null
  /** Server-side default reasoning effort: "default" | "off" | "low" | "medium" | "high" | "max". */
  reasoning_effort: string
}

export interface ModelSummary {
  total: number
  free: number
  paid: number
  enabled: number
  ok: number
  limited: number
  unavailable: number
}

export interface ApiKeyRow {
  id: number
  label: string
  provider: string
  key_preview: string
  locked: number
  free_tier: number
}

export interface ScrapeOutcome {
  discovered: number
  inserted: number
  duplicates: number
  perSource: Record<string, number>
  errors: string[]
}

export interface AutoPilotState {
  running: boolean
  startedAt: string | null
  intervalMs: number
  cycles: number
  lastCycleAt: string | null
  lastScrape: { discovered: number; inserted: number } | null
  lastValidate: { validated: number; dead: number } | null
  lastRotation: string | null
  lastError: string | null
}

export interface SmartChatResult {
  ok: boolean
  model: string
  attempts: number
  rotations: number
  status: number
  exitIp: string | null
  keyId: number | null
  keysTried: number
  state: string
  detail: string
  body?: string
  error?: string
}

/** Registered by App so a dead session flips the UI to the login screen (no reload). */
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    ...init,
  })
  if (res.status === 401 && !path.startsWith("/api/auth")) {
    onUnauthorized?.()
    throw new Error("unauthorized")
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "")
    throw new Error(`${res.status} ${text || res.statusText}`)
  }
  return (await res.json()) as T
}

export const authApi = {
  state: () => req<{ authed: boolean; mustChange: boolean }>("/api/auth/state"),
  login: (password: string) =>
    req<{ ok: boolean; mustChange: boolean; token: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),
  logout: () => req<{ ok: boolean }>("/api/auth/logout", { method: "POST" }),
  changePassword: (current: string, next: string) =>
    req<{ ok: boolean }>("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({ current, next }),
    }),
}

export const api = {
  status: () => req<Status & { ok?: boolean }>("/api/ip/status"),
  scrape: (sources?: string[]) =>
    req<{ ok: boolean } & ScrapeOutcome>("/api/ip/scrape", {
      method: "POST",
      body: JSON.stringify({ sources }),
    }),
  validate: (onlyAlive?: boolean) =>
    req<{ ok: boolean; validated: number; dead: number; fastest: ProxyRow | null }>("/api/ip/validate", {
      method: "POST",
      body: JSON.stringify({ onlyAlive }),
    }),
  // includeDead=true requests alive=0 (server returns the whole pool, dead rows included).
  listProxies: (includeDead = false) =>
    req<{ ok: boolean; proxies: ProxyRow[] }>(`/api/ip/list?alive=${includeDead ? 0 : 1}`),
  rotate: () => req<{ ok: boolean; message: string; proxy: ProxyRow | null }>("/api/ip/rotate", { method: "POST" }),
  direct: () => req<{ ok: boolean }>("/api/ip/direct", { method: "POST" }),
  egressIp: () => req<{ ok: boolean; ip: string | null }>("/api/ip/egress"),

  // Cloudflare WARP pool — fresh egress IPv6 per session, the primary free-tier exit source.
  warpSlots: () => req<{ ok: boolean; slots: WarpSlot[] }>("/api/ip/warp"),
  warpUp: (count = 2) =>
    req<{ ok: boolean; slots: WarpSlot[] }>("/api/ip/warp/up", { method: "POST", body: JSON.stringify({ count }) }),
  warpRotate: () =>
    req<{ ok: boolean; message: string; proxy: ProxyRow | null; slots: WarpSlot[] }>("/api/ip/warp/rotate", {
      method: "POST",
    }),
  warpDown: () => req<{ ok: boolean; slots: WarpSlot[] }>("/api/ip/warp/down", { method: "POST" }),

  // VPN tunnel pool (gluetun) — residential fallback exits.
  vpnSlots: () => req<{ ok: boolean; slots: VpnSlot[]; configs: number; autoConfigs: number }>("/api/ip/vpn"),
  vpnRotate: () =>
    req<{ ok: boolean; message: string; slots: VpnSlot[] }>("/api/ip/vpn/rotate", { method: "POST" }),

  // /v1 access tokens (client apikeys).
  tokens: () => req<{ ok: boolean; tokens: AccessTokenRow[] }>("/v1/tokens"),
  mintToken: (label: string) =>
    req<{ ok: boolean; token: string; id: number; label: string; preview: string }>("/v1/tokens", {
      method: "POST",
      body: JSON.stringify({ label }),
    }),
  revokeToken: (id: number, revoked: boolean) =>
    req<{ ok: boolean }>(`/v1/tokens/${id}/lock`, { method: "POST", body: JSON.stringify({ revoked }) }),
  deleteToken: (id: number) => req<{ ok: boolean }>(`/v1/tokens/${id}`, { method: "DELETE" }),

  models: (freeOnly = false) =>
    req<{ ok: boolean; models: ModelRow[]; summary: ModelSummary }>(`/api/models?free=${freeOnly ? 1 : 0}`),
  syncModels: () =>
    req<{ ok: boolean; synced: number; free: number; summary: ModelSummary }>(`/api/models/sync`, { method: "POST" }),
  testModels: (freeOnly: boolean) =>
    req<{ ok: boolean; tested: number; okCount: number; limited: number; unavailable: number; summary: ModelSummary }>(
      `/api/models/test`,
      { method: "POST", body: JSON.stringify({ freeOnly }) },
    ),
  testModel: (modelId: string) =>
    req<{ ok: boolean; modelId: string; state: string; detail: string }>(
      `/api/models/${encodeURIComponent(modelId)}/test`,
      { method: "POST" },
    ),
  toggleModel: (provider: string, model: string, enabled: boolean) =>
    req<{ ok: boolean }>(`/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(model)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    }),
  setModelEffort: (provider: string, model: string, effort: string) =>
    req<{ ok: boolean; effort: string }>(
      `/api/models/${encodeURIComponent(provider)}/${encodeURIComponent(model)}/effort`,
      { method: "POST", body: JSON.stringify({ effort }) },
    ),

  keys: () => req<{ ok: boolean; keys: ApiKeyRow[] }>("/api/keys"),
  addKey: (label: string, key: string, provider: string, freeTier: boolean) =>
    req<{ ok: boolean; key: ApiKeyRow }>("/api/keys", {
      method: "POST",
      body: JSON.stringify({ label, key, provider, freeTier }),
    }),
  lockKey: (id: number, locked: boolean) =>
    req<{ ok: boolean }>(`/api/keys/${id}/lock`, { method: "POST", body: JSON.stringify({ locked }) }),
  deleteKey: (id: number) => req<{ ok: boolean }>(`/api/keys/${id}`, { method: "DELETE" }),

  autopilotStatus: () => req<{ ok: boolean; autopilot: AutoPilotState }>("/api/autopilot/status"),
  autopilotStart: (intervalMs?: number) =>
    req<{ ok: boolean; autopilot: AutoPilotState }>("/api/autopilot/start", {
      method: "POST",
      body: JSON.stringify({ intervalMs }),
    }),
  autopilotStop: () => req<{ ok: boolean; autopilot: AutoPilotState }>("/api/autopilot/stop", { method: "POST" }),
  autopilotCycle: () => req<{ ok: boolean; autopilot: AutoPilotState }>("/api/autopilot/cycle", { method: "POST" }),
  smartChat: (model: string, opts: { provider?: string; maxAttempts?: number } = {}) =>
    req<SmartChatResult>("/api/autopilot/chat", {
      method: "POST",
      body: JSON.stringify({ model, ...opts }),
    }),
}
