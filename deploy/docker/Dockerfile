FROM oven/bun:1.4.5-slim

WORKDIR /app
COPY package.json bun.lock tsconfig.v2.json ./
COPY packages ./packages
COPY apps/bun-daemon ./apps/bun-daemon
COPY apps/edge ./apps/edge

RUN bun install --frozen-lockfile --ignore-scripts

VOLUME ["/app/.pipa-v2-data"]
EXPOSE 7421

CMD ["bun", "apps/bun-daemon/src/index.ts"]
