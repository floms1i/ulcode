/** ulcode/web/components/ui.tsx — shared building blocks (9router-flavored). */
import { useEffect, useRef, useState, type ReactNode } from "react"
import { IconCopy, IconCheck, IconX } from "../icons.tsx"

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`card ${className}`}>{children}</div>
}

export function CardHead({ title, sub, icon, right }: { title: string; sub?: string; icon?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 px-5 pt-4.5 pb-3.5">
      <div className="flex items-center gap-3">
        {icon && (
          <div
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px]"
            style={{ background: "var(--brand-weak)", color: "var(--brand)" }}
          >
            {icon}
          </div>
        )}
        <div>
          <div className="h-section">{title}</div>
          {sub && <div className="sub mt-0.5">{sub}</div>}
        </div>
      </div>
      {right && <div className="flex shrink-0 items-center gap-2">{right}</div>}
    </div>
  )
}

export function Dot({ status }: { status: "ok" | "warn" | "bad" | "idle" }) {
  const color =
    status === "ok" ? "var(--ok)" : status === "warn" ? "var(--warn)" : status === "bad" ? "var(--bad)" : "var(--text-3)"
  return <span className="dot" style={{ background: color }} />
}

export function StatusText({ status, children }: { status: "ok" | "warn" | "bad" | "idle"; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-2">
      <Dot status={status} />
      <span style={{ color: "var(--text-2)" }}>{children}</span>
    </span>
  )
}

export function Badge({ tone = "neutral", children }: { tone?: "brand" | "ok" | "warn" | "bad" | "neutral"; children: ReactNode }) {
  const map: Record<string, { bg: string; fg: string }> = {
    brand: { bg: "var(--brand-weak)", fg: "var(--brand)" },
    ok: { bg: "var(--ok-weak)", fg: "var(--ok)" },
    warn: { bg: "var(--warn-weak)", fg: "var(--warn)" },
    bad: { bg: "var(--bad-weak)", fg: "var(--bad)" },
    neutral: { bg: "var(--surface-2)", fg: "var(--text-2)" },
  }
  const s = map[tone]
  return (
    <span
      className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold"
      style={{ background: s.bg, color: s.fg }}
    >
      {children}
    </span>
  )
}

export function Button({
  children,
  onClick,
  variant = "quiet",
  size,
  disabled,
  title,
  icon,
}: {
  children?: ReactNode
  onClick?: () => void
  variant?: "primary" | "quiet" | "ghost"
  size?: "sm"
  disabled?: boolean
  title?: string
  icon?: ReactNode
}) {
  return (
    <button
      className={`btn ${variant === "primary" ? "btn-primary" : variant === "ghost" ? "" : "btn-quiet"} ${size === "sm" ? "btn-sm" : ""}`}
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {icon}
      {children}
    </button>
  )
}

export function IconButton({ onClick, title, children, tone, style, disabled }: { onClick?: () => void; title?: string; children: ReactNode; tone?: "bad"; style?: React.CSSProperties; disabled?: boolean }) {
  return (
    <button
      className="inline-flex h-7 w-7 items-center justify-center rounded-lg border transition-colors"
      style={{ borderColor: "var(--border)", background: "var(--surface)", color: tone === "bad" ? "var(--bad)" : "var(--text-2)", opacity: disabled ? 0.4 : 1, ...style }}
      onClick={onClick}
      title={title}
      disabled={disabled}
    >
      {children}
    </button>
  )
}

export function Toast({ message, tone }: { message: string; tone: "info" | "error" | "success" }) {
  const map = {
    info: { bg: "var(--surface-2)", fg: "var(--text-2)" },
    error: { bg: "var(--bad-weak)", fg: "var(--bad)" },
    success: { bg: "var(--ok-weak)", fg: "var(--ok)" },
  }[tone]
  return (
    <div
      className="card mb-4 flex items-center gap-2.5 px-4 py-3 text-[12.5px]"
      style={{ background: map.bg, borderColor: "transparent", color: map.fg }}
    >
      {message}
    </div>
  )
}

export function CopyRow({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [])
  return (
    <button
      className="flex w-full items-center justify-between gap-3 rounded-[10px] px-3.5 py-2.5 text-left transition-colors"
      style={{ background: "var(--surface-2)" }}
      onClick={async () => {
        try {
          if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable")
          await navigator.clipboard.writeText(text)
          setCopied(true)
          if (timerRef.current) clearTimeout(timerRef.current)
          timerRef.current = setTimeout(() => setCopied(false), 1400)
        } catch {
          setCopied(false)
        }
      }}
      title="Click to copy"
    >
      <span className="mono truncate" style={{ color: "var(--text)" }}>
        {text}
      </span>
      <span className="flex shrink-0 items-center gap-1 text-[11px] font-medium" style={{ color: copied ? "var(--ok)" : "var(--text-3)" }}>
        {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        {copied ? "copied" : "copy"}
      </span>
    </button>
  )
}

export function Modal({ open, title, onClose, children }: { open: boolean; title: string; onClose: () => void; children: ReactNode }) {
  if (!open) return null
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="card w-full max-w-md p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <div className="h-section">{title}</div>
          <IconButton onClick={onClose} title="Close">
            <IconX size={14} />
          </IconButton>
        </div>
        {children}
      </div>
    </div>
  )
}

export function Field({ label, ...props }: { label: string } & React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <label className="block">
      <span className="label mb-1.5 block">{label}</span>
      <input className="input mono" {...props} />
    </label>
  )
}

export function Empty({ icon, text }: { icon?: ReactNode; text: string }) {
  return (
    <div className="flex flex-col items-center gap-2 py-10" style={{ color: "var(--text-3)" }}>
      {icon && (
        <div
          className="flex h-11 w-11 items-center justify-center rounded-xl"
          style={{ background: "var(--surface-2)" }}
        >
          {icon}
        </div>
      )}
      <span className="text-[12.5px]">{text}</span>
    </div>
  )
}
