# Cloudflare WARP setup

`engine/warp-pool.ts` runs one `wireproxy` container per slot. You need two local files in
this directory:

- `wireproxy` — the wireproxy binary (not committed; download a release and `chmod +x`).
- `wireproxy.conf` — your WireGuard/WARP registration config (not committed; contains a
  private key).

## 1. Download wireproxy

```bash
# Example for linux/amd64; adjust the version/arch as needed.
curl -L -o warp/wireproxy \
  https://github.com/vaibhavkhulkar/wireproxy/releases/latest/download/wireproxy-linux-amd64
chmod +x warp/wireproxy
```

The project was originally tested with wireproxy **v1.1.3** (`warp/wireproxy --version`).
The example config uses the canonical WARP peer key
`bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=` at endpoint `162.159.192.1:2408`; a fresh
registration may return a different peer key/endpoint, which `register.ts` writes verbatim.

## 2. Register a WARP identity and write the config

```bash
bun run warp/register.ts
```

This calls Cloudflare's WARP registration endpoint, writes `warp/profile.json` (ignored by
git), and generates `warp/wireproxy.conf` with:

- `[Interface]` `Address` (IPv4 + IPv6), `PrivateKey`, `DNS = 1.1.1.1`, `MTU = 1280`
- `[Peer]` the assigned peer public key and endpoint
- `[HTTP] BindAddress = 0.0.0.0:24001` so the app can reach the slot over the Docker network
  at `http://ulcode-warp-N:24001`

Alternatively copy `wireproxy.conf.example` to `wireproxy.conf` and fill in the values from
your own `wgcf` profile. Never commit `wireproxy.conf` or `profile.json`.

## 3. Verify

```bash
./warp/wireproxy -c warp/wireproxy.conf
# In another shell:
curl -x http://127.0.0.1:24001 https://api64.ipify.org
```

A working WARP session may return either IPv6 or IPv4 depending on host networking, DNS
resolution, and the wireproxy release. For example, `api64.ipify.org` has been observed to
return an IPv6 address on some hosts and a shared `104.28.x.x` IPv4 address on others even
with the same config. The app treats either family as a liveness signal and uses the gateway
chat probe to decide whether the exit is fresh (`200`) or quota-drained (`429`); it no longer
discards a slot solely because the exit check returned IPv4. Set `ULCODE_WARP_IP_CHECK` /
`ULCODE_WARP_IP_CHECK_V4` to override the two check endpoints.

### Known upstream wireproxy v1.1.3 limitations

These were observed while testing the "fresh IPv6 per session" design:

- `api6.ipify.org` (AAAA-only) can fail with `no such host` because of the resolver path.
- An IPv6 literal in an HTTP proxy request (`http://[2606:4700:4700::1111]/`) can fail with
  `missing port in address`.

Because of those, `probeWarpExitIp` tries `ULCODE_WARP_IP_CHECK` (`https://api64.ipify.org`
by default) and falls back to `ULCODE_WARP_IP_CHECK_V4` (`https://api.ipify.org`) rather than
requiring an IPv6 result. A slot is only registered after the gateway chat probe returns
`200`; a `429` burns the observed exit IP and rolls a new session.

If you need to debug a slot, inspect `docker logs ulcode-warp-N`; the app now includes the
last container log line in the slot error message when the tunnel probe times out.
