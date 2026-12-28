/**
 * ulcode/engine/scraper.ts — pull raw proxy lists from every platform through the
 * Docker egress layer and persist the normalised entries into SQLite. Parsing mirrors
 * the source format so CSV headers, JSON envelopes, and credential-suffixed lines all
 * land as clean {ip, port} rows.
 */
import { egress } from "./egress-client.ts"
import { upsertProxy } from "../db.ts"
import type { Database } from "bun:sqlite"

export interface SourceDef {
  id: string
  label: string
  url: string
  format: "ip-port" | "ip-port-auth" | "csv" | "html-table" | "json-array" | "json-object" | "txt-list"
  headers?: Record<string, string>
  enabled?: boolean
}

/** The default platform registry; override via ULCODE_SOURCES to select a subset. */
export const SOURCES: readonly SourceDef[] = [
  { id: "the-proxy-list", label: "The Proxy List (GitHub)", url: "https://raw.githubusercontent.com/The-Proxy/List/main/proxy_list.txt", format: "ip-port" },
  { id: "proxyscrape", label: "ProxyScrape", url: "https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=8000&country=all&ssl=all&anonymity=all", format: "ip-port" },
  { id: "proxyscrape-v4", label: "ProxyScrape v4", url: "https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text", format: "ip-port" },
  { id: "speedx", label: "TheSpeedX (GitHub)", url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt", format: "ip-port" },
  { id: "monosans", label: "monosans (GitHub)", url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt", format: "ip-port" },
  { id: "proxyspace", label: "ProxySpace", url: "https://proxyspace.pro/http.txt", format: "ip-port" },
  { id: "aliilapro", label: "ALIILAPRO (GitHub)", url: "https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt", format: "ip-port" },
  { id: "clarketm", label: "clarketm (GitHub)", url: "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt", format: "ip-port" },
  { id: "roosterkid", label: "roosterkid (GitHub)", url: "https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt", format: "ip-port" },
  { id: "openproxylist", label: "OpenProxyList.xyz", url: "https://openproxylist.xyz/http.txt", format: "ip-port" },
  { id: "jetkai", label: "jetkai (GitHub)", url: "https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-http.txt", format: "ip-port" },
  { id: "mmpx12", label: "mmpx12 (GitHub)", url: "https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt", format: "ip-port" },
  { id: "zloi-user", label: "zloi-user (GitHub)", url: "https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt", format: "ip-port" },
  { id: "github-proxy-list-https", label: "ShiftyTR (GitHub)", url: "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/https.txt", format: "ip-port" },
  { id: "spys", label: "Spys.me", url: "https://spys.me/proxy.txt", format: "txt-list" },
  { id: "free-proxy-list", label: "Free-Proxy List", url: "https://free-proxy-list.net/", format: "html-table", headers: { "User-Agent": "Mozilla/5.0 (compatible; ulcode/1.0)" } },
  { id: "proxy-list-download", label: "Proxy List Download", url: "https://www.proxy-list.download/api/v1/get?type=http", format: "ip-port" },
  { id: "geonode", label: "GeoNode", url: "https://proxylist.geonode.com/api/proxy-list?limit=500&page=1&sort_by=lastChecked&sort_type=desc", format: "json-object" },
  { id: "openproxy-space", label: "OpenProxy Space", url: "https://openproxy.space/list/http", format: "json-array" },
]

export interface ScrapeOutcome {
  discovered: number
  inserted: number
  duplicates: number
  perSource: Record<string, number>
  errors: string[]
}

function isIp(v: string): boolean {
  const parts = v.split(".")
  if (parts.length !== 4) return false
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

/** A parsed proxy entry; username/password are present only for credential-suffixed sources. */
interface ParsedProxy {
  ip: string
  port: number
  username?: string
  password?: string
}

function parseLines(raw: string, withAuth: boolean): ParsedProxy[] {
  const out: ParsedProxy[] = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith("#")) continue
    const parts = t.split(":")
    if (parts.length < 2) continue
    const ip = parts[0]
    // Some sources append metadata after the port (`ip:port COUNTRY`), so take the leading
    // integer token rather than Number() over the whole field.
    const port = Number((parts[1] ?? "").trim().split(/\s+/)[0])
    if (!ip || !isIp(ip) || !isValidPort(port)) continue
    if (withAuth && parts.length >= 4) out.push({ ip, port, username: parts[2], password: parts[3] })
    else out.push({ ip, port })
  }
  return out
}

function parseHtmlTable(raw: string): ParsedProxy[] {
  const out: ParsedProxy[] = []
  const rows = raw.match(/<tr[\s\S]*?<\/tr>/gi) ?? []
  for (const row of rows) {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
      (m[1] ?? "").replace(/<[^>]+>/g, "").trim(),
    )
    if (cells.length < 2) continue
    const ip = cells[0] ?? ""
    const port = Number((cells[1] ?? "").trim())
    if (isIp(ip) && isValidPort(port)) out.push({ ip, port })
  }
  return out
}

function parseCsv(raw: string) {
  const lines = raw.split(/\r?\n/).filter((l) => l.trim())
  if (lines.length === 0) return []
  const header = lines[0].toLowerCase().split(",").map((h) => h.trim())
  const ipIdx = header.findIndex((h) => h.includes("ip") || h === "host" || h === "address")
  const portIdx = header.findIndex((h) => h.includes("port"))
  const useHeader = ipIdx >= 0 && portIdx >= 0
  const out: ParsedProxy[] = []
  for (let i = useHeader ? 1 : 0; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim())
    const ip = useHeader ? cols[ipIdx] : cols[0]
    const port = Number(useHeader ? cols[portIdx] : cols[1])
    if (ip && isIp(ip) && isValidPort(port)) out.push({ ip, port })
  }
  return out
}

function parseJsonArray(raw: string) {
  try {
    const data = JSON.parse(raw)
    if (!Array.isArray(data)) return []
    const out: ParsedProxy[] = []
    for (const item of data) {
      if (typeof item === "string") out.push(...parseLines(item, false))
      else if (item && typeof item === "object") {
        const r = item as Record<string, unknown>
        const ip = String(r["ip"] ?? r["address"] ?? r["host"] ?? "").trim()
        const port = Number(r["port"] ?? 0)
        if (ip && isIp(ip) && isValidPort(port)) out.push({ ip, port })
      }
    }
    return out
  } catch {
    return []
  }
}

function parseJsonObject(raw: string) {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>
    const list = Array.isArray(data["data"]) ? (data["data"] as Record<string, unknown>[]) : []
    const out: ParsedProxy[] = []
    for (const r of list) {
      const ip = String(r["ip"] ?? r["address"] ?? "").trim()
      const port = Number(r["port"] ?? 0)
      if (ip && isIp(ip) && isValidPort(port)) out.push({ ip, port })
    }
    return out
  } catch {
    return []
  }
}

function parse(format: SourceDef["format"], raw: string): ParsedProxy[] {
  switch (format) {
    case "ip-port":
    case "txt-list":
      return parseLines(raw, false)
    case "ip-port-auth":
      return parseLines(raw, true)
    case "csv":
      return parseCsv(raw)
    case "html-table":
      return parseHtmlTable(raw)
    case "json-array":
      return parseJsonArray(raw)
    case "json-object":
      return parseJsonObject(raw)
  }
}

/**
 * Scrape the selected (or all enabled) sources through the egress layer and upsert every
 * discovered proxy into the database. Returns a per-source breakdown for the dashboard.
 */
export async function scrape(db: Database, selected?: string[]): Promise<ScrapeOutcome> {
  const active = SOURCES.filter(
    (s) => s.enabled !== false && (selected === undefined || selected.length === 0 || selected.includes(s.id)),
  )
  const errors: string[] = []
  const perSource: Record<string, number> = {}
  let discovered = 0
  let inserted = 0
  const seen = new Set<string>()

  await Promise.all(
    active.map(async (source) => {
      try {
        const res = await egress({ url: source.url, headers: source.headers, timeoutMs: 10_000 })
        if (!res.ok) {
          errors.push(`${source.id}: HTTP ${res.status}`)
          perSource[source.id] = 0
          return
        }
        const entries = parse(source.format, res.body)
        perSource[source.id] = entries.length
        discovered += entries.length
        for (const e of entries) {
          const key = `${source.id}|${e.ip}:${e.port}`
          if (seen.has(key)) continue
          seen.add(key)
          const existing = db
            .query("SELECT 1 AS n FROM proxies WHERE ip = ? AND port = ? AND source = ?")
            .get(e.ip, e.port, source.id) as { n: number } | null
          upsertProxy(db, { ip: e.ip, port: e.port, source: source.id, username: e.username, password: e.password })
          if (!existing) inserted++
        }
      } catch (err) {
        errors.push(`${source.id}: ${err instanceof Error ? err.message : String(err)}`)
        perSource[source.id] = 0
      }
    }),
  )

  return { discovered, inserted, duplicates: discovered - inserted, perSource, errors }
}
