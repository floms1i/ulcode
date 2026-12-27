# ulcode app — API server + dashboard host.

# ---- build the React dashboard ----
FROM oven/bun:1-alpine AS web-build
WORKDIR /web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile
COPY web/ ./
RUN bun run build

# ---- runtime image ----
FROM oven/bun:1-alpine
WORKDIR /app
# Docker CLI lets the app manage WARP/VPN sibling containers via the mounted socket.
# util-linux provides setpriv for dropping privileges while preserving supplementary groups
# (the mounted Docker socket group) in the entrypoint.
RUN apk add --no-cache docker-cli util-linux
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
COPY --from=web-build /web/dist ./web/dist
# Pre-create /data owned by the runtime user so the named volume is writable by `bun`.
RUN mkdir -p /data && chown -R bun:bun /data
COPY docker/app-entrypoint.sh /usr/local/bin/ulcode-entrypoint
RUN chmod +x /usr/local/bin/ulcode-entrypoint

ENV PORT=20789
EXPOSE 20789

ENTRYPOINT ["/usr/local/bin/ulcode-entrypoint"]
CMD ["bun", "run", "server.ts"]
