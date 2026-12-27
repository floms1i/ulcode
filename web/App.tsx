/**
 * ulcode/web/App.tsx — dashboard shell. Sidebar + glass header, five pages, hash routing.
 * Visual language: warm cream canvas, white cards w/ soft shadow, coral accent, SVG icons.
 */
import { useCallback, useEffect, useState } from "react"
import { api, authApi, setUnauthorizedHandler, type Status, type WarpSlot, type VpnSlot, type ModelSummary } from "./api.ts"
import { Dot } from "./components/ui.tsx"
import {
  IconGauge,
  IconGlobe,
  IconKey,
  IconCpu,
  IconShield,
  IconRefresh,
  IconSun,
  IconMoon,
  IconNetwork,
  IconLogout,
} from "./icons.tsx"
import { IconTerminal } from "./icons.tsx"
import { LoginScreen, ChangePasswordScreen } from "./components/LoginScreen.tsx"
import ExitsPage from "./components/ExitsPage.tsx"
import TokensPage from "./components/TokensPage.tsx"
import ModelsPage from "./components/ModelsPage.tsx"
import KeysPage from "./components/KeysPage.tsx"
import OverviewPage from "./components/OverviewPage.tsx"

type Page = "overview" | "exits" | "tokens" | "models" | "keys"
type Gate = "checking" | "login" | "change" | "ready"

const NAV: { id: Page; label: string; group: string; icon: React.ReactNode }[] = [
  { id: "overview", label: "Overview", group: "", icon: <IconGauge size={16} /> },
  { id: "exits", label: "Exit Pools", group: "Egress", icon: <IconGlobe size={16} /> },
  { id: "tokens", label: "Access Tokens", group: "Serving", icon: <IconKey size={16} /> },
  { id: "models", label: "Models", group: "Serving", icon: <IconCpu size={16} /> },
  { id: "keys", label: "Key Vault", group: "Serving", icon: <IconShield size={16} /> },
]

const META: Record<Page, { title: string; sub: string }> = {
  overview: { title: "Overview", sub: "System pulse at a glance" },
  exits: { title: "Exit Pools", sub: "WARP sessions, VPN tunnels, public proxies" },
  tokens: { title: "Access Tokens", sub: "Client apikeys for the /v1 endpoint" },
  models: { title: "Models", sub: "Gateway catalog and quota state" },
  keys: { title: "Key Vault", sub: "Upstream provider keys" },
}

function Logo() {
  return (
    <div className="flex items-center gap-2.5 px-2.5">
      <svg width="26" height="26" viewBox="0 0 32 32" fill="none">
        <rect x="1" y="1" width="30" height="30" rx="9" fill="var(--brand)" />        <path
          d="M10 21V11h5.2c2.2 0 3.5 1.2 3.5 3.1 0 1.5-.9 2.6-2.3 3l2.9 3.9h-2.8l-2.5-3.5H12.2V21H10Zm2.2-5.2h2.7c1.1 0 1.8-.6 1.8-1.6s-.7-1.5-1.8-1.5h-2.7v3.1Z"
          fill="#fff"
        />
        <circle cx="23.5" cy="19.5" r="2" fill="#fff" fillOpacity="0.85" />
      </svg>
      <div>
        <div className="text-[14.5px] font-bold tracking-tight" style={{ color: "var(--text)" }}>
          ulcode
        </div>
        <div className="text-[10px] font-medium" style={{ color: "var(--text-3)" }}>
          inference bypass
        </div>
      </div>
    </div>
  )
}

export default function App() {
  const [gate, setGate] = useState<Gate>("checking")
  const [page, setPage] = useState<Page>(() => {
    const h = window.location.hash.replace("#", "")
    return (NAV.some((n) => n.id === h) ? h : "overview") as Page
  })
  const [dark, setDark] = useState(() => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true)
  const [status, setStatus] = useState<Status | null>(null)
  const [warp, setWarp] = useState<WarpSlot[]>([])
  const [vpn, setVpn] = useState<VpnSlot[]>([])
  const [summary, setSummary] = useState<ModelSummary | null>(null)

  // Auth gate: check session on mount; show login / forced change / dashboard accordingly.
  useEffect(() => {
    setUnauthorizedHandler(() => setGate("login"))
    authApi
      .state()
      .then((s) => setGate(s.authed ? (s.mustChange ? "change" : "ready") : "login"))
      .catch(() => setGate("login"))
  }, [])

  const onAuthed = useCallback(() => {
    // After login (or password change) re-check state and open the dashboard.
    authApi
      .state()
      .then((s) => setGate(s.authed ? (s.mustChange ? "change" : "ready") : "login"))
      .catch(() => setGate("login"))
  }, [])

  async function onLogout() {
    await authApi.logout().catch(() => {})
    setGate("login")
  }

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark)
  }, [dark])

  useEffect(() => {
    window.location.hash = page
  }, [page])

  useEffect(() => {
    const onHashChange = () => {
      const h = window.location.hash.replace("#", "")
      setPage((NAV.some((n) => n.id === h) ? h : "overview") as Page)
    }
    window.addEventListener("hashchange", onHashChange)
    return () => window.removeEventListener("hashchange", onHashChange)
  }, [])

  const refresh = useCallback(async () => {
    const r = await Promise.allSettled([api.status(), api.warpSlots(), api.vpnSlots(), api.models(false)])
    if (r[0].status === "fulfilled") setStatus(r[0].value)
    if (r[1].status === "fulfilled") setWarp(r[1].value.slots)
    if (r[2].status === "fulfilled") setVpn(r[2].value.slots)
    if (r[3].status === "fulfilled") setSummary(r[3].value.summary)
  }, [])

  // Data polling only runs while the dashboard is actually open (never while gated).
  useEffect(() => {
    if (gate !== "ready") return
    refresh()
    const t = setInterval(refresh, 6000)
    return () => clearInterval(t)
  }, [refresh, gate])

  // Auth gates render standalone screens.
  if (gate === "checking") {
    return (
      <div className="flex min-h-screen items-center justify-center" style={{ background: "var(--bg)", color: "var(--text-3)" }}>
        <span className="text-[13px]">loading…</span>
      </div>
    )
  }
  if (gate === "login") return <LoginScreen onDone={onAuthed} />
  if (gate === "change") return <ChangePasswordScreen onDone={onAuthed} />

  return (
    <div className="flex min-h-screen" style={{ background: "var(--bg)" }}>
      <aside
        className="fixed inset-y-0 left-0 z-40 flex w-[224px] flex-col border-r px-3 py-5"
        style={{ background: "var(--surface)", borderColor: "var(--border-subtle)" }}
      >
        <div className="mb-6">
          <Logo />
        </div>

        <nav className="flex-1">
          {NAV.map((item, i) => (
            <div key={item.id}>
              {item.group && (i === 0 || NAV[i - 1].group !== item.group) && (
                <div className="label mb-1.5 mt-5 px-3">{item.group}</div>
              )}
              <button className={`nav-item ${page === item.id ? "active" : ""}`} onClick={() => setPage(item.id)}>
                {item.icon}
                {item.label}
              </button>
            </div>
          ))}
        </nav>

        <div className="mt-4 space-y-1">
          <div
            className="flex items-center gap-2 rounded-[10px] px-3 py-2 text-[12px]"
            style={{ background: "var(--surface-2)", color: "var(--text-2)" }}
          >
            <Dot status={status?.workerOnline ? "ok" : "bad"} />
            egress {status?.workerOnline ? "online" : "down"}
          </div>
          <button className="nav-item" onClick={() => setDark(!dark)}>
            {dark ? <IconSun size={15} /> : <IconMoon size={15} />}
            {dark ? "Light mode" : "Dark mode"}
          </button>
          <button className="nav-item" onClick={onLogout} style={{ color: "var(--bad)" }}>
            <IconLogout size={15} />
            Sign out
          </button>
        </div>
      </aside>

      <main className="ml-[224px] flex-1" style={{ background: "var(--bg)" }}>
        <header
          className="glass sticky top-0 z-30 border-b px-7 py-3.5"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[15px] font-bold tracking-tight">{META[page].title}</div>
              <div className="sub">{META[page].sub}</div>
            </div>
            <div className="flex items-center gap-3 text-[12px]" style={{ color: "var(--text-2)" }}>
              {status && (
                <>
                  <span className="flex items-center gap-1.5">
                    <IconNetwork size={13} />
                    <span className="mono">{status.aliveCount}</span>
                    <span style={{ color: "var(--text-3)" }}>/ {status.totalCount} exits</span>
                  </span>
                  <span className="flex items-center gap-1.5">
                    <IconRefresh size={13} />
                    <span className="mono">{status.rotation.rotations}</span>
                    <span style={{ color: "var(--text-3)" }}>rotations</span>
                  </span>
                </>
              )}
              <button className="btn btn-sm btn-quiet" onClick={refresh}>
                <IconRefresh size={13} />
                Refresh
              </button>
            </div>
          </div>
        </header>

        <div className="mx-auto max-w-[1020px] px-7 py-7">
          {page === "overview" && <OverviewPage status={status} warp={warp} vpn={vpn} summary={summary} onGo={setPage} />}
          {page === "exits" && <ExitsPage warp={warp} vpn={vpn} onChanged={refresh} />}
          {page === "tokens" && <TokensPage onChanged={refresh} />}
          {page === "models" && <ModelsPage summary={summary} onChanged={refresh} />}
          {page === "keys" && <KeysPage />}
        </div>

        <footer className="flex items-center gap-2 px-7 pb-7 text-[11px]" style={{ color: "var(--text-3)" }}>
          <IconTerminal size={12} />
          Docker-isolated egress · SQLite · OpenAI-compatible /v1
        </footer>
      </main>
    </div>
  )
}
