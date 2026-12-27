/** ulcode/web/components/KeysPage.tsx — upstream provider keys. */
import { useEffect, useState } from "react"
import { api, type ApiKeyRow } from "../api.ts"
import { Card, CardHead, Button, Modal, Field, Toast, StatusText, IconButton, Empty } from "./ui.tsx"
import { IconShield, IconPlus, IconTrash, IconLock, IconUnlock } from "../icons.tsx"

export default function KeysPage() {
  const [keys, setKeys] = useState<ApiKeyRow[]>([])
  const [open, setOpen] = useState(false)
  const [label, setLabel] = useState("")
  const [secret, setSecret] = useState("")
  const [freeTier, setFreeTier] = useState(false)
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(null)

  const load = async () => {
    try {
      setKeys((await api.keys()).keys)
    } catch {
      /* keep */
    }
  }
  useEffect(() => {
    load()
  }, [])

  async function add() {
    try {
      await api.addKey(label.trim() || "key", secret.trim(), "opencode", freeTier)
      setOpen(false)
      setLabel("")
      setSecret("")
      setFreeTier(false)
      await load()
      setMsg({ text: "Key stored and added to rotation.", tone: "success" })
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    }
  }

  async function toggle(k: ApiKeyRow) {
    setMsg(null)
    try {
      await api.lockKey(k.id, k.locked !== 1)
      await load()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    }
  }

  async function del(k: ApiKeyRow) {
    setMsg(null)
    try {
      await api.deleteKey(k.id)
      await load()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    }
  }

  return (
    <div className="space-y-5">
      {msg && <Toast message={msg.text} tone={msg.tone} />}

      <Card>
        <CardHead
          title="Upstream keys"
          sub="optional — without keys /v1 rides the gateway's anonymous free credential"
          icon={<IconShield size={15} />}
          right={
            <Button size="sm" variant="primary" onClick={() => setOpen(true)} icon={<IconPlus size={13} />}>
              Add key
            </Button>
          }
        />
        <table>
          <thead>
            <tr>
              <th>key</th>
              <th>provider</th>
              <th>state</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td className="mono">{k.key_preview || "•••"}</td>
                <td>{k.provider}</td>
                <td>
                  <StatusText status={k.locked === 1 ? "warn" : "ok"}>{k.locked === 1 ? "locked" : "in rotation"}</StatusText>
                  {k.free_tier === 1 && <span className="sub ml-2">free tier</span>}
                </td>
                <td>
                  <div className="flex justify-end gap-1.5">
                    <IconButton
                      title={k.locked === 1 ? "Unlock" : "Lock"}
                      onClick={() => toggle(k)}
                      tone={k.locked === 1 ? undefined : "bad"}
                    >
                      {k.locked === 1 ? <IconUnlock size={13} /> : <IconLock size={13} />}
                    </IconButton>
                    <IconButton title="Delete" onClick={() => del(k)} tone="bad">
                      <IconTrash size={13} />
                    </IconButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {keys.length === 0 && <Empty icon={<IconShield size={18} />} text="no vault keys — free tier works without them" />}
      </Card>

      <Modal open={open} title="Add upstream key" onClose={() => setOpen(false)}>
        <div className="space-y-3">
          <Field label="Label" placeholder="my key" value={label} onChange={(e) => setLabel(e.target.value)} />
          <Field label="Secret" placeholder="sk-…" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} />
          <label className="flex items-center gap-2 text-[12px]">
            <input type="checkbox" checked={freeTier} onChange={(e) => setFreeTier(e.target.checked)} style={{ accentColor: "var(--brand)" }} />
            free-tier key (preferred for rotation)
          </label>
        </div>
        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={add} disabled={!secret.trim()} icon={<IconPlus size={13} />}>
            Store
          </Button>
        </div>
      </Modal>
    </div>
  )
}
