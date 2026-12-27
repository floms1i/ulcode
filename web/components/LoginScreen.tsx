/** ulcode/web/components/LoginScreen.tsx — first gate: login + forced password change. */
import { useState, type ReactNode } from "react"
import { authApi } from "../api.ts"
import { IconKey, IconLock, IconShield, IconArrow } from "../icons.tsx"

function Panel({ children }: { children: ReactNode }) {
  return (
    <div
      className="flex min-h-screen items-center justify-center px-4"
      style={{ background: "var(--bg)" }}
    >
      <div className="w-full max-w-[380px]">
        <div className="mb-7 flex flex-col items-center gap-3">
          <svg width="44" height="44" viewBox="0 0 32 32" fill="none">
            <rect x="1" y="1" width="30" height="30" rx="9" fill="var(--brand)" />
            <path
              d="M10 21V11h5.2c2.2 0 3.5 1.2 3.5 3.1 0 1.5-.9 2.6-2.3 3l2.9 3.9h-2.8l-2.5-3.5H12.2V21H10Zm2.2-5.2h2.7c1.1 0 1.8-.6 1.8-1.6s-.7-1.5-1.8-1.5h-2.7v3.1Z"
              fill="#fff"
            />
            <circle cx="23.5" cy="19.5" r="2" fill="#fff" fillOpacity="0.85" />
          </svg>
          <div className="text-center">
            <div className="text-[17px] font-bold tracking-tight" style={{ color: "var(--text)" }}>
              ulcode
            </div>
            <div className="text-[12px]" style={{ color: "var(--text-3)" }}>
              inference bypass console
            </div>
          </div>
        </div>
        <div className="card px-6 py-6">{children}</div>
      </div>
    </div>
  )
}

export function LoginScreen({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    setErr(null)
    try {
      await authApi.login(password)
      onDone()
    } catch (ex) {
      const msg = ex instanceof Error ? ex.message : String(ex)
      setErr(msg.includes("wrong password") ? "Wrong password." : msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-8 w-8 items-center justify-center rounded-[9px]"
            style={{ background: "var(--brand-weak)", color: "var(--brand)" }}
          >
            <IconLock size={15} />
          </div>
          <div>
            <div className="h-section">Sign in</div>
            <div className="sub">operator access to the dashboard</div>
          </div>
        </div>
        <label className="block">
          <span className="label mb-1.5 block">Password</span>
          <input
            className="input mono"
            type="password"
            autoFocus
            placeholder="••••••••"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {err && (
          <div className="rounded-[9px] px-3 py-2 text-[12px]" style={{ background: "var(--bad-weak)", color: "var(--bad)" }}>
            {err}
          </div>
        )}
        <button className="btn btn-primary w-full" disabled={busy || !password}>
          {busy ? "Signing in…" : "Sign in"}
          <IconArrow size={14} />
        </button>
        <div className="text-center text-[11.5px]" style={{ color: "var(--text-3)" }}>
          first install? the default password is <span className="mono">123456</span>
        </div>
      </form>
    </Panel>
  )
}

export function ChangePasswordScreen({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [confirm, setConfirm] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (next !== confirm) {
      setErr("Passwords do not match.")
      return
    }
    setBusy(true)
    setErr(null)
    try {
      await authApi.changePassword(current, next)
      onDone()
    } catch (ex) {
      const msg = ex instanceof Error ? ex.message : String(ex)
      setErr(
        msg
          .replace(/^\d+\s*/, "")
          .replace(/^\{.*"error":\s*"([^"]+)".*\}$/, "$1")
          .replace(/"error":"([^"]+)".*/, "$1") || msg,
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel>
      <form onSubmit={submit} className="space-y-4">
        <div className="flex items-center gap-2.5">
          <div
            className="flex h-8 w-8 items-center justify-center rounded-[9px]"
            style={{ background: "var(--warn-weak)", color: "var(--warn)" }}
          >
            <IconShield size={15} />
          </div>
          <div>
            <div className="h-section">Set a new password</div>
            <div className="sub">the default password must be replaced before use</div>
          </div>
        </div>
        <label className="block">
          <span className="label mb-1.5 block">Current password</span>
          <input className="input mono" type="password" autoFocus value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="block">
          <span className="label mb-1.5 block">New password</span>
          <input
            className="input mono"
            type="password"
            placeholder="min. 8 characters, not 123456"
            value={next}
            onChange={(e) => setNext(e.target.value)}
          />
        </label>
        <label className="block">
          <span className="label mb-1.5 block">Confirm new password</span>
          <input className="input mono" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {err && (
          <div className="rounded-[9px] px-3 py-2 text-[12px]" style={{ background: "var(--bad-weak)", color: "var(--bad)" }}>
            {err}
          </div>
        )}
        <button className="btn btn-primary w-full" disabled={busy || !current || !next || !confirm}>
          {busy ? "Saving…" : "Save password"}
          <IconKey size={14} />
        </button>
      </form>
    </Panel>
  )
}
