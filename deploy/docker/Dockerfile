FROM oven/bun:1.5.0-slim

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY src/protocol ./src/protocol
COPY src/platform ./src/platform
COPY src/core ./src/core
COPY src/runtime ./src/runtime
COPY src/connectors ./src/connectors
COPY src/bun-daemon ./src/bun-daemon
COPY src/web ./src/web

RUN bun install --frozen-lockfile --ignore-scripts && bun run build:web

VOLUME ["/app/.pipa-v3-data", "/app/.pipa-v3-data-worktrees"]
EXPOSE 7421

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:' + (process.env.PIPA_PORT || 7421) + '/healthz'); process.exit(r.ok ? 0 : 1)"

STOPSIGNAL SIGTERM
CMD ["bun", "src/bun-daemon/src/index.ts"]
