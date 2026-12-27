#!/bin/sh
# Prepare mounted runtime directories, then drop privileges to the non-root app user.
# Works when started as root (normal Compose) and when already running unprivileged.
set -eu

mkdir -p /data /app/ovpn-auto 2>/dev/null || true

if [ "$(id -u)" = "0" ]; then
  # Host bind mounts (notably ./ovpn-auto) are created root-owned by Docker. Hand them to
  # the app user so VPN Gate replenishment and SQLite writes do not fail with EACCES.
  chown -R bun:bun /data /app/ovpn-auto 2>/dev/null || true

  # Keep supplementary groups from the container (e.g. the Docker socket group added via
  # group_add) while running as the unprivileged bun user.
  groups="$(id -G | tr ' ' ',' | sed 's/,$//')"
  export HOME=/home/bun
  exec setpriv --reuid=1000 --regid=1000 --groups="$groups" --inh-caps=-all -- "$@"
fi

exec "$@"
