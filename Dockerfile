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
RUN apk add --no-cache docker-cli
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY . .
COPY --from=web-build /web/dist ./web/dist
# Pre-create /data owned by the runtime user so the named volume is writable by `bun`.
RUN mkdir -p /data && chown -R bun:bun /data

ENV PORT=20789
EXPOSE 20789

USER bun
CMD ["bun", "run", "server.ts"]
