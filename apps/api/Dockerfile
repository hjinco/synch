# Build from the repository root. The web build uses the workspace's Node
# toolchain. Only Bun, the server bundle and production dependencies ship.
FROM node:24-bookworm-slim AS base
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/package.json

FROM base AS builder
RUN pnpm install --frozen-lockfile --filter @synch/api...
COPY apps/api apps/api
RUN pnpm -C apps/api build:bun

FROM base AS production-deps
RUN pnpm install --frozen-lockfile --filter @synch/api... --prod

FROM oven/bun:1.5.0-slim AS runtime
ENV NODE_ENV=production DATA_DIR=/data
COPY --from=production-deps /app/node_modules /app/node_modules
COPY --from=production-deps /app/apps/api/node_modules /app/apps/api/node_modules
COPY --from=builder /app/apps/api/dist /app/apps/api/dist
WORKDIR /app/apps/api

EXPOSE 8787
VOLUME /data
CMD ["bun", "--no-env-file", "dist/server.mjs"]
