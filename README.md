# ulcode

Egress control engine + dashboard for bypassing OpenCode free-tier quotas. It scrapes fresh
exit IPs from multiple platforms, validates them through a **Docker-isolated** connection layer,
rotates the live exit, locks API keys in a vault, and tracks the available model catalog — all
data-driven, nothing hardcoded.

## Why Docker for IP connections

Every outbound IP connection (scraping proxy lists, validating exits, probing the gateway) is
dispatched to a dedicated **egress worker** running in its own container with a private network
namespace, memory/CPU limits, and a restart policy. If a proxy hangs or leaks a socket, only the
worker container dies and Docker restarts it — the host's SSH and the VPS never lose direction.

```
host (app)  ──HTTP──▶  ulcode-egress container  ──▶  proxy exit  ──▶  internet
```

When the worker is unreachable (local dev without Docker), the app falls back to a time-boxed
host fetch so development still works.

## Stack

- **Backend:** Bun + Hono + `bun:sqlite` (WAL mode). REST API on port **20789**.
- **Frontend:** Vite + React 18 + Tailwind v4 dashboard (served as static assets by the app).
- **Egress worker:** Bun HTTP service (`docker/egress/egress.ts`) on port 28090.
- **Model catalog:** pulled live from the OpenCode gateway (`/inference/openai/v1/models`) — only the
  models OpenCode actually routes, with real `limit.context` and cost; free = zero input+output price.
- **Quota testing:** each model is probed with a minimal chat completion to detect whether it is
  currently `limited` (429 FreeUsageLimitError), `ok`, `unavailable`, or `auth`.

## Layout (no `src/` — every file has a role)

```
ulcode/
  server.ts              # Hono app + Bun.serve on :20789, serves web/dist
  paths.ts               # project-local runtime path resolution (env-overridable)
  db.ts                  # SQLite schema + queries (proxies, apikeys, models, rotation_state)
  .env.example           # template for the egress token and optional overrides
  warp/                  # WARP onboarding: register.ts, wireproxy.conf.example, README.md
  engine/
    egress-client.ts     # the single door: Docker worker primary, host fallback
    scraper.ts           # pull + parse proxy lists from the platform registry
    validator.ts         # prove exits alive, measure latency, rank fastest
    rotator.ts           # pick next exit, apply env + persist rotation state/epoch
    proxy-env.ts         # mirror the live exit into HTTP(S)_PROXY env vars
    apikey-vault.ts      # hash, store, lock/unlock, recover secret, pick next key
    models.ts            # data-driven catalog sync from the OpenCode gateway
    quota-test.ts        # probe each model for free-tier quota limits
    autopilot.ts         # background health loop + smartChat auto IP/key rotation
    openai-proxy.ts      # /v1 forwarder: IP+key rotation, SSE raw passthrough
    proxy-env.ts         # mirror the live exit into HTTP(S)_PROXY env vars
  routes/
    ip.ts                # /api/ip/*  (status, scrape, validate, list, rotate, direct, egress)
    apikey.ts            # /api/keys/* (list, add, lock, delete)
    model.ts             # /api/models/* (list, sync, test, toggle)
    autopilot.ts         # /api/autopilot/* (status, start, stop, cycle, chat)
    openai.ts            # /v1/* (models, chat/completions, completions)
  docker/
    egress/
      egress.ts          # isolated worker: POST /fetch, GET /ip, GET /health
      Dockerfile         # oven/bun:1-alpine, non-root
  docker-compose.yml     # app + egress services, limits, restart, healthchecks
  Dockerfile             # app image
  docker/app-entrypoint.sh  # chowns mounted dirs, drops privileges, keeps socket group
  web/                   # dashboard (flat, no src/)
    main.tsx  App.tsx  api.ts  index.css  index.html
    components/  ui.tsx  OverviewPage.tsx  ExitsPage.tsx  TokensPage.tsx
                 ModelsPage.tsx  KeysPage.tsx
    vite.config.ts  tailwindcss via @tailwindcss/vite
```

## Run

### With Docker (recommended — isolated IP connections)

```bash
# Required shared secret between the app and the internal egress worker.
cp .env.example .env
# Edit .env and set ULCODE_EGRESS_TOKEN (e.g. `openssl rand -hex 32`).
# .env is git-ignored.

# Host directories for WARP/VPN runtime assets (project-local, git-ignored).
mkdir -p warp ovpn ovpn-auto

docker compose up --build
# dashboard + API: http://localhost:20789
# egress worker:   internal Docker network only (no host port published)
```

All runtime config paths are project-local (relative to the repository root), never tied to a
machine-specific home directory. The app container mounts the Docker socket and these host
directories at `/app/warp`, `/app/ovpn`, and `/app/ovpn-auto` so it can manage sibling
`ulcode-warp-*`/`ulcode-vpn-*` containers. The container entrypoint runs as root only long
enough to `chown` `/data` and `/app/ovpn-auto` to the app user (uid 1000), then drops
privileges to `bun` while preserving the Docker socket group, so first-boot VPN Gate
replenishment does not hit `EACCES`.

Use `DOCKER_GID`, `ULCODE_WARP_HOST_DIR`, `ULCODE_OVPN_HOST_DIR`, and
`ULCODE_OVPN_AUTO_HOST_DIR` to override the host directories. Set `ULCODE_WARP_POOL=0`
and/or `ULCODE_VPN_POOL=0` to run without those pools.

#### WARP onboarding

WARP needs a local `wireproxy` binary and a WireGuard registration config in `./warp/`:

```bash
# 1. Download the wireproxy binary (linux/amd64 example; see warp/README.md).
curl -L -o warp/wireproxy \
  https://github.com/vaibhavkhulkar/wireproxy/releases/latest/download/wireproxy-linux-amd64
chmod +x warp/wireproxy

# 2. Register a WARP identity and generate warp/wireproxy.conf.
bun run warp/register.ts

# 3. Smoke-test the tunnel locally.
./warp/wireproxy -c warp/wireproxy.conf &
curl -x http://127.0.0.1:24001 https://api64.ipify.org
```

`warp/wireproxy.conf.example` documents the required `[Interface]` / `[Peer]` / `[HTTP]`
sections, and `warp/README.md` covers the registration flow, the default peer key/endpoint,
and known wireproxy limitations. Never commit `wireproxy`, `wireproxy.conf`, or
`profile.json`.

### Without Docker (host fallback)

```bash
bun install
bun run --cwd web install
bun run --cwd web build      # produce web/dist
bun run server.ts            # :20789, egress falls back to host fetch
```

## API

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/health` | app health |
| GET  | `/api/ip/status` | worker online, current exit, alive/total, rotations |
| POST | `/api/ip/scrape` | pull fresh exits from the platform registry |
| POST | `/api/ip/validate` | prove which exits are alive, rank by latency |
| POST | `/api/ip/sweep` | probe alive exits with the CLI fingerprint; find fresh free-tier buckets (200) and stamp `quota_until` on 429s |
| GET  | `/api/ip/list` | the pool (`?alive=1`, `?limit=`) |
| POST | `/api/ip/rotate` | move the live exit to the next fastest alive proxy |
| POST | `/api/ip/direct` | drop the proxy, go direct |
| GET  | `/api/ip/egress` | the worker's observed public egress IP |
| GET  | `/api/ip/warp` | Cloudflare WARP tunnel slots and their current egress IPv6 |
| POST | `/api/ip/warp/up` | bring the WARP pool up (`{count?}`) |
| POST | `/api/ip/warp/rotate` | roll the live WARP slot to a fresh egress IPv6 |
| POST | `/api/ip/warp/down` | stop every WARP container |
| GET  | `/api/ip/vpn` | residential VPN tunnel slots (config, exit IP, health) |
| POST | `/api/ip/vpn/up` | bring the VPN tunnel pool up (`{count?}`) |
| POST | `/api/ip/vpn/down` | stop every VPN tunnel container |
| POST | `/api/ip/vpn/rotate` | restart the live tunnel on the next `.ovpn` config (new IP) |
| GET  | `/api/keys` | list vault keys |
| POST | `/api/keys` | add a key (`{label, key, provider, freeTier}`) |
| POST | `/api/keys/:id/lock` | lock/unlock (`{locked}`) |
| DELETE | `/api/keys/:id` | remove a key |
| GET  | `/api/models` | list models (`?free=1`, `?provider=`, `?quota=limited`) |
| POST | `/api/models/sync` | refresh catalog from the OpenCode gateway |
| POST | `/api/models/test` | probe models for quota limits (`{freeOnly}`) |
| POST | `/api/models/:model/test` | probe a single model |
| POST | `/api/models/:provider/:model/toggle` | enable/disable (`{enabled}`) |
| POST | `/api/models/:provider/:model/effort` | default reasoning effort injected when the client sends none (`{effort}`: `default`/`low`/`medium`/`high`/`max`) |
| GET  | `/api/autopilot/status` | is the health loop running, last cycle results |
| POST | `/api/autopilot/start` | begin the background scrape/validate/rotate loop (`{intervalMs}`) |
| POST | `/api/autopilot/stop` | pause the loop |
| POST | `/api/autopilot/cycle` | run one health cycle now |
| POST | `/api/autopilot/chat` | one gateway call that auto-rotates IP + key on limit (`{model, maxAttempts}`) |
| GET  | `/v1/models` | OpenAI-compatible model list (upstream live, catalog fallback) |
| POST | `/v1/chat/completions` | OpenAI-compatible chat — auto-rotates exit IP + vault key on limit (`stream` supported) |
| POST | `/v1/completions` | legacy completions path, same rotation behavior |

## OpenAI-compatible `/v1`

Point any OpenAI SDK or opencode client at ulcode:

```bash
# curl
curl http://localhost:20789/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"big-pickle","messages":[{"role":"user","content":"hi"}],"stream":true}'

# OpenAI SDK (python)
#   base_url="http://localhost:20789/v1", api_key=anything
```

Every `/v1` call runs the rotation engine underneath: on a free-tier `429` the exit IP rotates
(and the next unlocked vault key is attached), on a dead proxy the exit is marked dead and
rotated, and each attempt mints a fresh session identity. Streaming (`stream: true`) is
piped through the egress worker's raw mode untouched — SSE chunks and `text/event-stream`
content-type survive end to end. Cap the retry budget with the `x-ulcode-max-attempts` header
(default 6).

Non-streaming client calls (`stream: false` or omitted) are supported too: the free-tier gate
requires `stream: true` upstream, so ulcode dresses the call as streaming and aggregates the SSE
chunks back into a single JSON `chat.completion` response.

### Server-side reasoning effort (no CLI config needed)

Reasoning depth is a **per-model setting in the dashboard** (Models page → `effort` column) —
clients never configure anything. When a call arrives without its own reasoning parameters,
ulcode injects the model's configured effort into the upstream body (`reasoning_effort`).
Client-sent parameters are never overridden: a call that carries `reasoning_effort`,
`reasoning`, or an Anthropic-style `thinking` object passes through untouched (verified at the
wire level — see the capture below). Set the column to `default` to disable injection for that
model.

Wire-level proof (upstream = capture endpoint, full production path
client → ulcode → egress → WARP → https):

| call from client | upstream received |
|------------------|-------------------|
| no reasoning params | `reasoning_effort: high` (injected from the model's setting) |
| `reasoning_effort: "low"` | `reasoning_effort: "low"` (client wins) |
| `thinking: {budget_tokens}` | `thinking` object untouched |

Note on effect: for the gateway's free models (e.g. `opencode/big-pickle`), measured reasoning
spend is dominated by server-side adaptive thinking — the injected effort is accepted without
error but token counts stay noisy (42–774 across identical prompts). It still guarantees a
floor for clients that want one, and models that do honor the parameter (glm, minimax, ...)
get the real behavior.

### Free-tier gate (reverse-engineered)

The OpenCode gateway only grants a free-tier quota bucket to requests that look like the real
`opencode` CLI. Verified against the live gateway (see `engine/harness.ts`):

| Signal | Required value |
|--------|----------------|
| `x-opencode-session` | `ses_` + 12 hex + 14 base62 (the CLI's own generator; a random `ses_<64 hex>` falls back to the anonymous IP bucket) |
| `user-agent` | `opencode/latest/<ver>/cli` |
| `stream` | `true` (non-streaming is refused on the free tier) |
| `tools` | ≥5 entries with the real OpenCode tool names (`edit`, `glob`, `grep`, `question`, `read`, ...) |
| system prompt | must carry the harness tail (`</available_skills>` + `<env>` block) |
| `authorization` | `Bearer public` (the CLI's anonymous credential) |

The free bucket is keyed to the **exit IP** (not the session id): a fresh exit answers 200,
then drains after ~39 requests and returns 429 with a `retry-after` (~1h–74min). A fresh
session id on a drained exit still 429s — only rotating the exit resets the bucket. Every 429
stamps `quota_until` on the exit and records its real IP in `burned_ips`, so the rotator ranks
fresh exits ahead of drained ones and never re-tries a burned residential IP (`POST
/api/ip/sweep` refreshes this proactively).

### Cloudflare WARP exit pool (primary, unlimited fresh IPv6)

The gateway accepts IPv6, and Cloudflare WARP assigns a **different egress IPv6 to every
WireGuard session** — reconnecting the tunnel changes the exit IPv6 even with the same
registration and the same wireproxy config. The free-tier bucket is keyed to that IPv6, so
each fresh session gets the full ~39-request bucket; ~40% of reconnects land on a fresh
(non-drained) IPv6. That makes WARP an effectively unbounded fresh-exit source.

`engine/warp-pool.ts` runs one `wireproxy` container per slot (`ulcode-warp-N`) on the same
Docker network as the egress worker (`ulcode_ulcode-net`), exposed as an HTTP proxy on
`:24001`. Each slot is a separate WireGuard session, so slots get distinct IPv6s even when
they share one registration. A slot is only registered after a disposable-session chat probe
returns 200; a 429 burns the real egress IP and the slot immediately reconnects for a new
session.

Exit-IP discovery tries the IPv6-preferring check (`api64.ipify.org`) first and falls back to
`api.ipify.org`. Either IPv4 or IPv6 proves the tunnel is alive; the gateway chat probe is the
authority on whether that exit is fresh. This matters because wireproxy v1.1.3 does not always
return IPv6 through its HTTP proxy (see `warp/README.md` for the known resolver / IPv6-literal
limitations).

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/ip/warp` | every WARP slot and its current egress IPv6 |
| POST | `/api/ip/warp/up` | bring the WARP pool up (`{count?}`) |
| POST | `/api/ip/warp/rotate` | roll the live WARP slot to a fresh egress IPv6 |
| POST | `/api/ip/warp/down` | stop every WARP container |

### Residential exit pool (VPN tunnels)

Public proxies are burned at the gateway (all 429 even on the first request), so the exits
that actually get a fresh free bucket are WARP (primary) and real VPN tunnels (secondary).
`engine/vpn-pool.ts` runs each verified `.ovpn` config (VPN Gate JP, default `./ovpn`,
auto-replenished from VPN Gate into `./ovpn-auto`) inside its own `gluetun` container
attached to the same Docker network as the egress worker (`ulcode_ulcode-net`), so the
worker can use `http://ulcode-vpn-N:28888` as its HTTP proxy. A tunnel is only registered in
the pool after a disposable-session chat probe returns 200; a 429 burns the real exit IP. On
a 429 the rotator restarts the slot on the next config to get a new residential IP. The pool
is used as a fallback when WARP is unavailable, and the rotator prefers WARP first.

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/ip/vpn` | every tunnel slot, its config, exit IP and health |
| POST | `/api/ip/vpn/up` | bring the tunnel pool up (`{count?}`) |
| POST | `/api/ip/vpn/down` | stop every tunnel container |
| POST | `/api/ip/vpn/rotate` | restart the live tunnel on the next `.ovpn` config (new IP) |

## Hands-off autopilot

You only set the API key(s) in the vault; everything else runs by itself:

- **Background loop** (starts at boot, every 5 min): keeps the WARP pool alive (fresh egress
  IPv6 per session — the primary unlimited exit source), rolls any WARP slot whose IPv6 is
  drained, replenishes and keeps the residential VPN tunnel pool up as a fallback, scrapes
  fresh exits when the pool runs thin, validates liveness/latency, and rotates the live exit
  away from a dead one.
- **Smart chat** (`POST /api/autopilot/chat`): sends one gateway call that, on a free-tier limit
  (429 `FreeUsageLimitError`) or a dead proxy, automatically burns the exit IP, rotates to a
  fresh WARP IPv6 (or VPN tunnel), switches to the next unlocked key, mints a new `ses_`
  session id, and retries — up to `maxAttempts`. The caller supplies only the model.

Vault keys are stored obfuscated at rest so the autopilot can re-attach them as `Authorization`
bears; when every key is depleted it falls back to anonymous (IP-only) bypass.

## Free-quota bypass flow

1. **WARP pool** — bring up wireproxy containers; each WireGuard session gets a fresh egress
   IPv6 and is chat-probed before entering the pool. Rolling the tunnel (reconnect) gives a
   new IPv6; ~40% land fresh, each with the full ~39-request free bucket.
2. **VPN tunnels** — gluetun containers from the verified `.ovpn` configs (auto-replenished
   from VPN Gate) as a secondary pool; each gets a residential exit IP and is chat-probed
   before entering the pool.
3. **Validate** scraped public exits through the egress layer as a last-resort fallback pool
   (the gateway has burned most of them).
4. **Sweep** (`POST /api/ip/sweep`) with the CLI fingerprint to find exits whose free bucket is
   still fresh; 429s stamp `quota_until` from the gateway's `retry-after`.
5. **Rotate** the live exit (env + persisted state, epoch bumped so session identity re-hashes).
   On a WARP 429 the slot reconnects for a new IPv6; on a VPN 429 the slot restarts on the next
   `.ovpn` config for a new residential IP.
6. On a `provider.free-limit` refusal, burn the exit IP, rotate to a fresh exit + fresh `ses_`
   identity and retry — the gateway sees a different IP, so the drained quota bucket is left
   behind. Measured: ~39 successful requests per fresh WARP IPv6 or residential IP.

## Config (env)

| Var | Default | Meaning |
|-----|---------|---------|
| `PORT` | `20789` | app/dashboard port |
| `ULCODE_EGRESS_URL` | `http://localhost:28090` | egress worker URL |
| `ULCODE_EGRESS_TOKEN` | unset (loopback-only worker) | shared bearer secret for the egress worker's `/fetch` and `/ip` |
| `ULCODE_DB` | `./ulcode.sqlite` (project root) | SQLite path |
| `ULCODE_UPSTREAM` | OpenCode gateway | OpenAI-compatible base URL for `/v1` inference |
| `ULCODE_GATEWAY_MODELS` | OpenCode gateway | live model catalogue URL |
| `ULCODE_PROBE_URL` | OpenCode gateway | exit-liveness probe URL |
| `ULCODE_AUTOPILOT` | `1` | set `0` to disable the background loop |
| `ULCODE_WARP_POOL` | `1` | set `0` to disable the Cloudflare WARP pool |
| `ULCODE_WARP_SLOTS` | `4` (pool boots `2`) | max WARP tunnel slots |
| `ULCODE_WIREPROXY_BIN` | `./warp/wireproxy` (project root) | wireproxy binary copied into WARP containers |
| `ULCODE_WIREPROXY_CONF` | `./warp/wireproxy.conf` (project root) | WireGuard registration config |
| `ULCODE_WARP_HOST_DIR` | `./warp` | host directory mounted at `/app/warp` by Compose |
| `ULCODE_WARP_IP_CHECK` | `https://api64.ipify.org` | IPv6-preferring exit IP check |
| `ULCODE_WARP_IP_CHECK_V4` | `https://api.ipify.org` | IPv4 fallback exit IP check for WARP slots |
| `ULCODE_VPN_POOL` | `1` | set `0` to disable the gluetun VPN tunnel pool |
| `ULCODE_VPN_SLOTS` | `4` (pool boots `2`) | max VPN tunnel slots |
| `ULCODE_OVPN_DIR` | `./ovpn` (project root) | verified `.ovpn` config directory |
| `ULCODE_OVPN_AUTO_DIR` | `./ovpn-auto` (project root) | auto-replenished VPN Gate configs |
| `ULCODE_OVPN_AUTO_MAX` | `200` | cap on auto-replenished configs kept on disk |
| `ULCODE_SECRET_KEY` | random per process | key material for AES-GCM encryption of vault API keys |
| `ULCODE_OVPN_HOST_DIR` | `./ovpn` | host directory mounted at `/app/ovpn` by Compose |
| `ULCODE_OVPN_AUTO_HOST_DIR` | `./ovpn-auto` | host directory mounted at `/app/ovpn-auto` by Compose |
| `ULCODE_VPNGATE_COUNTRIES` | `JP,KR,TH,VN,ID,SG,TW,US` | preferred VPN Gate countries (in order) |
| `ULCODE_DOCKER_NETWORK` | `ulcode_ulcode-net` | Docker network shared with the egress worker |
| `ULCODE_TRUST_PROXY` | `0` | honour forwarded headers from peers listed in `ULCODE_TRUSTED_PROXIES` |
| `ULCODE_TRUSTED_PROXIES` | unset | comma-separated reverse-proxy peer IPs allowed to supply `X-Forwarded-*` |
| `EGRESS_PORT` |  `28090` | worker port (inside Docker) |
| `EGRESS_HOST` | `0.0.0.0` with token, else `127.0.0.1` | worker bind address |

## Disclaimer

ulcode is a research project that demonstrates how client fingerprinting and
per-IP quota buckets can be trivially bypassed. It abuses the OpenCode free tier
by rotating exit IPs — which violates the OpenCode terms of service. Use it to
understand the weakness, not to run free inference in production. The authors
take no responsibility for account restrictions or bans.
