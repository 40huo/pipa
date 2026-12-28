FROM oven/bun:1.4.5-slim

WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY src/protocol ./src/protocol
COPY src/platform ./src/platform
COPY src/core ./src/core
COPY src/runtime ./src/runtime
COPY src/connectors ./src/connectors
COPY src/bun-daemon ./src/bun-daemon
COPY src/edge ./src/edge

RUN bun install --frozen-lockfile --ignore-scripts

VOLUME ["/app/.pipa-v2-data"]
EXPOSE 7421

CMD ["bun", "src/bun-daemon/src/index.ts"]
