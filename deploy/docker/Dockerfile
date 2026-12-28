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

RUN bun install --ignore-scripts && bun run build:web

VOLUME ["/app/.pipa-v3-data"]
EXPOSE 7421

CMD ["bun", "src/bun-daemon/src/index.ts"]
