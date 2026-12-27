/** ulcode/web/components/ModelsPage.tsx — gateway catalog. */
import { useEffect, useState } from "react"
import { api, type ModelRow, type ModelSummary } from "../api.ts"
import { Card, CardHead, Button, StatusText, Toast, Empty } from "./ui.tsx"
import { IconCpu, IconRefresh, IconZap, IconLock } from "../icons.tsx"

interface Props {
  summary: ModelSummary | null
  onChanged: () => void
}

export default function ModelsPage({ summary, onChanged }: Props) {
  const [rows, setRows] = useState<ModelRow[]>([])
  const [freeOnly, setFreeOnly] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(null)

  const load = async (free: boolean) => {
    try {
      setRows((await api.models(free)).models)
    } catch {
      /* keep */
    }
  }
  useEffect(() => {
    load(freeOnly)
  }, [freeOnly])

  async function run(key: string, fn: () => Promise<unknown>, okMsg: string) {
    setBusy(key)
    setMsg(null)
    try {
      await fn()
      setMsg({ text: okMsg, tone: "success" })
      await load(freeOnly)
      onChanged()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(null)
    }
  }

  const quotaStatus = (s: string): "ok" | "warn" | "bad" | "idle" =>
    s === "ok" ? "ok" : s === "limited" ? "warn" : s === "unavailable" ? "bad" : "idle"

  return (
    <div className="space-y-5">
      {msg && <Toast message={msg.text} tone={msg.tone} />}

      <Card>
        <CardHead
          title="Model catalog"
          sub={
            summary
              ? `${summary.total} models · ${summary.free} free · ${summary.ok} verified · effort = reasoning depth injected for CLI calls that send none`
              : "loading…"
          }
          icon={<IconCpu size={15} />}
          right={
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => run("sync", () => api.syncModels(), "Catalog synced.")} disabled={busy !== null} icon={<IconRefresh size={12} />}>
                {busy === "sync" ? "Syncing…" : "Sync"}
              </Button>
              <Button size="sm" onClick={() => run("test", () => api.testModels(freeOnly), "Quota probe finished.")} disabled={busy !== null} icon={<IconZap size={12} />}>
                {busy === "test" ? "Probing…" : "Probe quota"}
              </Button>
              <label
                className="btn btn-sm btn-quiet"
                style={{ cursor: "pointer", color: freeOnly ? "var(--brand)" : undefined, borderColor: freeOnly ? "var(--brand)" : undefined }}
              >
                <input type="checkbox" checked={freeOnly} onChange={(e) => setFreeOnly(e.target.checked)} style={{ accentColor: "var(--brand)" }} />
                free only
              </label>
            </div>
          }
        />
        <div style={{ maxHeight: 520, overflowY: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>model</th>
                <th>context</th>
                <th>cost in / out</th>
                <th>quota</th>
                <th>effort</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((m) => (
                <tr key={m.id}>
                  <td>
                    <div className="flex items-center gap-2">
                      <span className="mono">{m.model_id}</span>
                      {m.free === 1 && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px] font-bold"
                          style={{ background: "var(--ok-weak)", color: "var(--ok)" }}
                        >
                          FREE
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="mono">{m.context ? `${Math.round(m.context / 1000)}k` : "—"}</td>
                  <td className="mono">{m.cost_input === 0 && m.cost_output === 0 ? "0 / 0" : `${m.cost_input ?? "?"} / ${m.cost_output ?? "?"}`}</td>
                  <td>
                    <StatusText status={quotaStatus(m.quota_state)}>{m.quota_state || "unknown"}</StatusText>
                  </td>
                  <td>
                    <select
                      className="input mono"
                      style={{ width: 96, padding: "4px 26px 4px 9px", fontSize: 11.5, borderRadius: 8 }}
                      value={m.reasoning_effort || "default"}
                      onChange={(e) =>
                        run(`ef-${m.id}`, () => api.setModelEffort(m.provider_id, m.model_id, e.target.value), `Effort for ${m.model_id} set to ${e.target.value}.`)
                      }
                      disabled={busy !== null}
                    >
                      <option value="default">default</option>
                      <option value="off">off</option>
                      <option value="low">low</option>
                      <option value="medium">medium</option>
                      <option value="high">high</option>
                      <option value="max">max</option>
                    </select>
                  </td>
                  <td style={{ textAlign: "right" }}>
                    <Button size="sm" onClick={() => run(`tg-${m.id}`, () => api.toggleModel(m.provider_id, m.model_id, m.enabled !== 1), "Toggled.")} icon={m.enabled === 1 ? undefined : <IconLock size={11} />}>
                      {m.enabled === 1 ? "Disable" : "Enable"}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && <Empty icon={<IconCpu size={18} />} text="no models — sync the catalog first" />}
      </Card>
    </div>
  )
}
