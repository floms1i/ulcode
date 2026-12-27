/** ulcode/web/components/OverviewPage.tsx — key numbers, current exit, autopilot. */
import { useEffect, useState } from "react"
import { api, type Status, type WarpSlot, type VpnSlot, type ModelSummary, type AutoPilotState } from "../api.ts"
import { Card, CardHead, Button, Toast, StatusText } from "./ui.tsx"
import { IconCloud, IconWifi, IconGlobe, IconCpu, IconZap, IconPlay, IconPause, IconRotate, IconArrow } from "../icons.tsx"

interface Props {
  status: Status | null
  warp: WarpSlot[]
  vpn: VpnSlot[]
  summary: ModelSummary | null
  onGo: (p: "overview" | "exits" | "tokens" | "models" | "keys") => void
}

function Metric({
  label,
  value,
  sub,
  icon,
  tint,
}: {
  label: string
  value: string | number
  sub?: string
  icon: React.ReactNode
  tint: string
}) {
  return (
    <div className="card card-hover px-4 py-4">
      <div className="flex items-start justify-between">
        <div className="label">{label}</div>
        <div className="flex h-8 w-8 items-center justify-center rounded-[9px]" style={{ background: tint, color: "var(--brand)" }}>
          {icon}
        </div>
      </div>
      <div className="mono mt-2 text-[24px] font-semibold leading-none tracking-tight" style={{ color: "var(--text)" }}>
        {value}
      </div>
      {sub && <div className="sub mt-1.5">{sub}</div>}
    </div>
  )
}

export default function OverviewPage({ status, warp, vpn, summary, onGo }: Props) {
  const [ap, setAp] = useState<AutoPilotState | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(null)

  useEffect(() => {
    api.autopilotStatus()
      .then((r) => setAp(r.autopilot))
      .catch(() => {})
    const t = setInterval(() => {
      api.autopilotStatus()
        .then((r) => setAp(r.autopilot))
        .catch(() => {})
    }, 8000)
    return () => clearInterval(t)
  }, [])

  const warpUp = warp.filter((s) => s.status === "running" && s.exitIp).length
  const vpnUp = vpn.filter((s) => s.status === "running" && s.exitIp).length

  async function cycle() {
    setBusy(true)
    try {
      const r = await api.autopilotCycle()
      setAp(r.autopilot)
      if (r.autopilot.lastError) {
        setMsg({ text: `Cycle finished with error: ${r.autopilot.lastError}`, tone: "error" })
      } else {
        setMsg({ text: "Cycle finished — pools refreshed and rotated.", tone: "success" })
      }
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(false)
    }
  }

  async function toggleAp() {
    setBusy(true)
    try {
      if (ap?.running) await api.autopilotStop()
      else await api.autopilotStart()
      const r = await api.autopilotStatus()
      setAp(r.autopilot)
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(false)
    }
  }

  const exit = status?.currentExit

  return (
    <div className="space-y-5">
      {msg && <Toast message={msg.text} tone={msg.tone} />}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Metric label="WARP slots fresh" value={warpUp} sub={`of ${warp.length || "0"} slots`} icon={<IconCloud size={15} />} tint="var(--brand-weak)" />
        <Metric label="VPN tunnels up" value={vpnUp} sub={`of ${vpn.length || "0"} slots`} icon={<IconWifi size={15} />} tint="var(--ok-weak)" />
        <Metric label="Alive exits" value={status ? status.aliveCount : "—"} sub={status ? `of ${status.totalCount}` : undefined} icon={<IconGlobe size={15} />} tint="var(--warn-weak)" />
        <Metric label="Free models" value={summary ? summary.free : "—"} sub={summary ? `${summary.ok} verified` : undefined} icon={<IconCpu size={15} />} tint="var(--bad-weak)" />
      </div>

      <Card>
        <CardHead
          title="Current exit"
          sub="the exit the next request rides"
          icon={<IconArrow size={15} />}
          right={
            <Button size="sm" onClick={() => onGo("exits")}>
              Manage
            </Button>
          }
        />
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2 px-5 pb-4">
          {exit ? (
            <>
              <span className="mono rounded-[8px] px-2.5 py-1 text-[13px]" style={{ background: "var(--surface-2)" }}>
                {exit.ip}:{exit.port}
              </span>
              <span className="sub">{exit.source}</span>
              {exit.latency_ms != null && <span className="sub mono">{exit.latency_ms} ms</span>}
              {exit.quota_until && exit.quota_until > Date.now() ? <StatusText status="warn">bucket drained</StatusText> : <StatusText status="ok">fresh</StatusText>}
            </>
          ) : (
            <span className="sub">none</span>
          )}
        </div>
      </Card>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <Card>
          <CardHead
            title="WARP pool"
            sub="fresh IPv6 per WireGuard session"
            icon={<IconCloud size={15} />}
            right={
              <Button size="sm" onClick={() => onGo("exits")}>
                Details
              </Button>
            }
          />
          <div className="px-5 pb-4">
            {warp.length === 0 && <div className="sub">pool starting…</div>}
            {warp.map((s) => (
              <div key={s.slot} className="flex items-center justify-between rounded-[8px] px-2 py-2 text-[12.5px] transition-colors" style={{ background: "transparent" }}>
                <StatusText status={s.status === "running" && s.exitIp ? "ok" : s.status === "error" ? "bad" : "idle"}>{s.container}</StatusText>
                <span className="mono sub">{s.exitIp ?? "—"}</span>
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <CardHead
            title="Autopilot"
            sub={ap ? `${ap.cycles} cycles · every ${Math.round(ap.intervalMs / 1000)}s` : "…"}
            icon={<IconZap size={15} />}
            right={
              <div className="flex gap-2">
                <Button size="sm" onClick={toggleAp} disabled={busy} icon={ap?.running ? <IconPause size={12} /> : <IconPlay size={12} />}>
                  {ap?.running ? "Pause" : "Resume"}
                </Button>
                <Button size="sm" variant="primary" onClick={cycle} disabled={busy} icon={<IconRotate size={12} />}>
                  Cycle
                </Button>
              </div>
            }
          />
          <div className="space-y-2 px-5 pb-4 text-[12.5px]">
            <div className="flex items-center justify-between rounded-[8px] px-2 py-1.5" style={{ background: "var(--surface-2)" }}>
              <span className="sub">loop</span>
              <StatusText status={ap?.running ? "ok" : "warn"}>{ap?.running ? "running" : "paused"}</StatusText>
            </div>
            {ap?.lastScrape && (
              <div className="flex justify-between px-2 py-1">
                <span className="sub">last scrape</span>
                <span className="mono">+{ap.lastScrape.inserted}</span>
              </div>
            )}
            {ap?.lastValidate && (
              <div className="flex justify-between px-2 py-1">
                <span className="sub">last validate</span>
                <span className="mono">
                  {ap.lastValidate.validated} ok / {ap.lastValidate.dead} dead
                </span>
              </div>
            )}
            {ap?.lastError && <div className="sub px-2" style={{ color: "var(--bad)" }}>{ap.lastError}</div>}
          </div>
        </Card>
      </div>
    </div>
  )
}
