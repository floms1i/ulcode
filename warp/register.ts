/**
 * warp/register.ts — register a Cloudflare WARP identity and write the local wireproxy config.
 *
 * Run from the repository root:
 *   bun run warp/register.ts
 *
 * Writes warp/profile.json and warp/wireproxy.conf (both git-ignored). The private key never
 * leaves this machine except to Cloudflare's registration endpoint.
 */
import { generateKeyPairSync } from "node:crypto"
import { chmodSync } from "node:fs"
import { join } from "node:path"

const WARP_DIR = import.meta.dir
const PROFILE_PATH = join(WARP_DIR, "profile.json")
const CONF_PATH = join(WARP_DIR, "wireproxy.conf")

const { publicKey, privateKey } = generateKeyPairSync("x25519")
const pub = Buffer.from(publicKey.export({ type: "spki", format: "der" })).subarray(-32).toString("base64")
const priv = Buffer.from(privateKey.export({ type: "pkcs8", format: "der" })).subarray(-32).toString("base64")

const payload = {
  key: pub,
  install_id: "",
  fcm_token: "",
  tos: new Date().toISOString(),
  model: "PC",
  serial_number: "",
  locale: "en_US",
  type: "Linux",
  warp_enabled: true,
}

const res = await fetch("https://api.cloudflareclient.com/v0a2158/reg", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "CF-Client-Version": "a-6.10-2158",
    "User-Agent": "okhttp/3.12.1",
    Accept: "application/json",
  },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(20_000),
})
const text = await res.text()
if (!res.ok) {
  console.error(`WARP registration failed: HTTP ${res.status}: ${text.slice(0, 300)}`)
  process.exit(1)
}

const body = JSON.parse(text) as {
  config?: {
    interface?: { addresses?: { v4?: string; v6?: string } }
    peers?: Array<{ public_key?: string; endpoint?: { host?: string; port?: number } }>
  }
}
const peer = body.config?.peers?.[0]
const v4 = body.config?.interface?.addresses?.v4
const v6 = body.config?.interface?.addresses?.v6
if (!v4 || !v6 || !peer?.public_key) {
  console.error("WARP registration response did not contain interface addresses / peer key")
  process.exit(1)
}

const peerHost = peer.endpoint?.host ?? "162.159.192.1"
const peerPort = peer.endpoint?.port ?? 2408
const endpoint = peerHost.includes(":") ? peerHost : `${peerHost}:${peerPort}`

const profile = { priv, pub, v4, v6, peerKey: peer.public_key, endpoint }
await Bun.write(PROFILE_PATH, JSON.stringify(profile, null, 2))
chmodSync(PROFILE_PATH, 0o600)

const conf = `[Interface]
Address = ${v4}/32, ${v6}/128
PrivateKey = ${priv}
DNS = 1.1.1.1
MTU = 1280

[Peer]
PublicKey = ${peer.public_key}
Endpoint = ${endpoint}
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 15

[HTTP]
BindAddress = 0.0.0.0:24001
`
await Bun.write(CONF_PATH, conf)
chmodSync(CONF_PATH, 0o600)
console.log(`Wrote ${PROFILE_PATH}`)
console.log(`Wrote ${CONF_PATH}`)
console.log(`WARP interface: v4=${v4} v6=${v6} peer=${peer.public_key} endpoint=${endpoint}`)
