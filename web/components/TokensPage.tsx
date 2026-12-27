/** ulcode/web/components/TokensPage.tsx — client apikeys for /v1. */
import { useEffect, useState } from "react"
import { api, type AccessTokenRow } from "../api.ts"
import { Card, CardHead, Button, Modal, Field, Toast, CopyRow, StatusText, IconButton, Empty } from "./ui.tsx"
import { IconKey, IconPlus, IconTrash, IconLock, IconUnlock, IconCheck } from "../icons.tsx"

export default function TokensPage({ onChanged }: { onChanged: () => void }) {
  const [tokens, setTokens] = useState<AccessTokenRow[]>([])
  const [open, setOpen] = useState(false)
  const [label, setLabel] = useState("")
  const [minted, setMinted] = useState<string | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  const [msg, setMsg] = useState<{ text: string; tone: "info" | "error" | "success" } | null>(null)

  const load = async () => {
    try {
      setTokens((await api.tokens()).tokens)
    } catch {
      /* keep */
    }
  }
  useEffect(() => {
    load()
  }, [])

  const base = `${window.location.origin}/v1`

  async function mint() {
    try {
      const r = await api.mintToken(label.trim() || "coding cli")
      setMinted(r.token)
      setOpen(false)
      setLabel("")
      await load()
      onChanged()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    }
  }

  async function toggle(t: AccessTokenRow) {
    setBusy(t.id)
    setMsg(null)
    try {
      await api.revokeToken(t.id, !t.revoked)
      await load()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(null)
    }
  }

  async function del(t: AccessTokenRow) {
    setBusy(t.id)
    setMsg(null)
    try {
      await api.deleteToken(t.id)
      await load()
      onChanged()
    } catch (err) {
      setMsg({ text: err instanceof Error ? err.message : String(err), tone: "error" })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-5">
      {msg && <Toast message={msg.text} tone={msg.tone} />}

      {minted && (
        <Card>
          <CardHead
            title="Token created"
            sub="Copy it now — shown once, stored hashed."
            icon={<IconCheck size={15} />}
            right={
              <Button size="sm" onClick={() => setMinted(null)}>
                Done
              </Button>
            }
          />
          <div className="code-bed mx-5 mb-3 px-4 py-3">{minted}</div>
          <div className="space-y-2 px-5 pb-5">
            <CopyRow text={`export OPENAI_BASE_URL=${base}`} />
            <CopyRow text={`export OPENAI_API_KEY=${minted}`} />
          </div>
        </Card>
      )}

      <Card>
        <CardHead
          title="Access tokens"
          sub="point any OpenAI-compatible CLI at ulcode with one of these"
          icon={<IconKey size={15} />}
          right={
            <Button size="sm" variant="primary" onClick={() => setOpen(true)} icon={<IconPlus size={13} />}>
              New token
            </Button>
          }
        />
        <table>
          <thead>
            <tr>
              <th>token</th>
              <th>label</th>
              <th>requests</th>
              <th>last used</th>
              <th>state</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id}>
                <td className="mono">{t.preview}</td>
                <td>{t.label}</td>
                <td className="mono">{t.requests}</td>
                <td className="sub mono">{t.last_used ? t.last_used.slice(0, 19).replace("T", " ") : "never"}</td>
                <td>
                  <StatusText status={t.revoked ? "bad" : "ok"}>{t.revoked ? "revoked" : "active"}</StatusText>
                </td>
                <td>
                  <div className="flex justify-end gap-1.5">
                    <IconButton
                      title={t.revoked ? "Restore" : "Revoke"}
                      onClick={() => toggle(t)}
                      data-busy={busy === t.id}
                      tone={t.revoked ? undefined : "bad"}
                      disabled={busy === t.id}
                    >
                      {t.revoked ? <IconUnlock size={13} /> : <IconLock size={13} />}
                    </IconButton>
                    <IconButton title="Delete" onClick={() => del(t)} tone="bad" disabled={busy === t.id}>
                      <IconTrash size={13} />
                    </IconButton>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {tokens.length === 0 && <Empty icon={<IconKey size={18} />} text="no tokens yet — mint one to connect a CLI" />}
      </Card>

      <Modal open={open} title="New access token" onClose={() => setOpen(false)}>
        <Field label="Label" placeholder="laptop opencode" value={label} onChange={(e) => setLabel(e.target.value)} />
        <div className="mt-4 flex justify-end">
          <Button variant="primary" onClick={mint} icon={<IconPlus size={13} />}>
            Create
          </Button>
        </div>
      </Modal>
    </div>
  )
}
