/** ulcode/web/components/ExitsPage.tsx — WARP, VPN, public proxies. */
import { useEffect, useState } from "react"
import { api, type WarpSlot, type VpnSlot, type ProxyRow } from "../api.ts"
import { Card, CardHead, Button, StatusText, Toast, Empty } from "./ui.tsx"
import { IconCloud, IconWifi, IconGlobe, IconPlus, IconRotate, IconPause, IconRefresh, IconBoxes } from "../icons.tsx"

interface Props {
  warp: WarpSlot[]
  vpn: VpnSlot[]
  onChanged: () => void
}

export default function ExitsPage({ warp, vpn, onChanged }: Props) {
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(null)
  const [proxies, setProxies] = useState<ProxyRow[]>([])
  const [showDead, setShowDead] = useState(false)

  const load = async () => {
    try {
      const r = await api.listProxies(showDead)
      setProxies(r.proxies.filter((p) => !["warp", "vpn-ovpn"].includes(p.source)))
    } catch {
      /* keep */
    }
  }
  useEffect(() => {
    load()
    const t = setInterval(load, 6000)
    return () => clearInterval(t)
  }, [showDead])

  async function run(key: string, fn: () => Promise<unknown>, okMsg: string) {
    setBusy(key)
    setMsg(null)
    try {
      await fn()
      setMsg({ text: okMsg, tone: "success" })
      onChanged()
      await load()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-5">
      {msg && <Toast message={msg.text} tone={msg.tone} />}

      <Card>
        <CardHead
          title="WARP pool"
          sub="one wireproxy container per slot · reconnect mints a fresh egress IPv6"
          icon={<IconCloud size={15} />}
          right={
            <div className="flex gap-2">
              <Button
                size="sm"
                onClick={() =>
                  run(
                    "up",
                    () => api.warpUp(warp.filter((s) => s.status === "running").length + 1),
                    "Slot starting…",
                  )
                }
                disabled={busy !== null}
                icon={<IconPlus size={12} />}
              >
                Add slot
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => run("rot", () => api.warpRotate(), "Rolled to a new IPv6.")}
                disabled={busy !== null}
                icon={<IconRotate size={12} />}
              >
                {busy === "rot" ? "Rolling…" : "Roll IPv6"}
              </Button>
              <Button size="sm" onClick={() => run("down", () => api.warpDown(), "Pool stopped.")} disabled={busy !== null} icon={<IconPause size={12} />}>
                Stop
              </Button>
            </div>
          }
        />
        <table>
          <thead>
            <tr>
              <th>slot</th>
              <th>exit IPv6</th>
              <th>state</th>
            </tr>
          </thead>
          <tbody>
            {warp.map((s) => (
              <tr key={s.slot}>
                <td className="mono">{s.container}</td>
                <td className="mono">{s.exitIp ?? "—"}</td>
                <td>
                  <StatusText status={s.status === "running" && s.exitIp ? "ok" : s.status === "error" ? "bad" : "idle"}>
                    {s.status}
                    {s.status !== "running" && s.message ? ` — ${s.message}` : ""}
                  </StatusText>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {warp.length === 0 && <Empty icon={<IconCloud size={18} />} text="no slots — add one to get a fresh IPv6" />}
      </Card>

      <Card>
        <CardHead
          title="VPN tunnels"
          sub="gluetun · VPN Gate residential exits · fallback"
          icon={<IconWifi size={15} />}
          right={
            <Button size="sm" onClick={() => run("vpn", () => api.vpnRotate(), "Rotated to the next config.")} disabled={busy !== null} icon={<IconRotate size={12} />}>
              {busy === "vpn" ? "Rotating…" : "Rotate"}
            </Button>
          }
        />
        <table>
          <thead>
            <tr>
              <th>slot</th>
              <th>config</th>
              <th>exit IP</th>
              <th>state</th>
            </tr>
          </thead>
          <tbody>
            {vpn.map((s) => (
              <tr key={s.slot}>
                <td className="mono">{s.container}</td>
                <td className="sub">{s.config?.split("/").pop() ?? "—"}</td>
                <td className="mono">{s.exitIp ?? "—"}</td>
                <td>
                  <StatusText status={s.status === "running" && s.exitIp ? "ok" : s.status === "error" ? "bad" : "idle"}>{s.status}</StatusText>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {vpn.length === 0 && <Empty icon={<IconWifi size={18} />} text="no tunnels — VPN pool is optional" />}
      </Card>

      <Card>
        <CardHead
          title="Public proxies"
          sub="scraped exits · mostly burned at the gateway · last resort"
          icon={<IconGlobe size={15} />}
          right={
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => run("scrape", () => api.scrape(), "Scrape finished.")} disabled={busy !== null} icon={<IconRefresh size={12} />}>
                {busy === "scrape" ? "Scraping…" : "Scrape"}
              </Button>
              <Button size="sm" onClick={() => run("validate", () => api.validate(true), "Validation finished.")} disabled={busy !== null} icon={<IconBoxes size={12} />}>
                {busy === "validate" ? "Validating…" : "Validate"}
              </Button>
              <label
                className="btn btn-sm btn-quiet"
                style={{ cursor: "pointer", color: showDead ? "var(--brand)" : undefined, borderColor: showDead ? "var(--brand)" : undefined }}
              >
                <input type="checkbox" checked={showDead} onChange={(e) => setShowDead(e.target.checked)} style={{ accentColor: "var(--brand)" }} />
                dead
              </label>
            </div>
          }
        />
        <div style={{ maxHeight: 320, overflowY: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>exit</th>
                <th>latency</th>
                <th>ok / fail</th>
                <th>state</th>
              </tr>
            </thead>
            <tbody>
              {proxies.slice(0, 150).map((p) => (
                <tr key={p.id}>
                  <td className="mono">
                    {p.ip}:{p.port}
                  </td>
                  <td className="mono">{p.latency_ms != null ? `${p.latency_ms} ms` : "—"}</td>
                  <td className="mono">
                    {p.successes} / {p.failures}
                  </td>
                  <td>
                    <StatusText status={p.alive === 1 ? "ok" : "idle"}>{p.alive === 1 ? "alive" : "dead"}</StatusText>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {proxies.length === 0 && <Empty icon={<IconGlobe size={18} />} text="no public proxies — scrape to fill the pool" />}
      </Card>
    </div>
  )
}
