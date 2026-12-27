# ulcode egress worker — isolated IP connection layer.
# Minimal Bun image; runs the proxy-aware fetch worker on its own network namespace.
FROM oven/bun:1-alpine

WORKDIR /app
COPY docker/egress/egress.ts ./egress.ts

ENV EGRESS_PORT=28090
EXPOSE 28090

# Run as non-root to limit blast radius if the worker is compromised.
USER bun
CMD ["bun", "run", "egress.ts"]
