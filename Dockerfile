# ulcode app — API server + dashboard host.
FROM oven/bun:1-alpine

WORKDIR /app
COPY package.json ./
RUN bun install --production || true

COPY . .

ENV PORT=20789
EXPOSE 20789

USER bun
CMD ["bun", "run", "server.ts"]
