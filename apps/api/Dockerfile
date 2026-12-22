# Build from the repository root on the target architecture for Bun and libSQL.
FROM oven/bun:1.5.0-slim AS bun

FROM node:24-bookworm-slim AS builder
RUN corepack enable
WORKDIR /app
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/package.json
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN pnpm install --frozen-lockfile --filter @synch/api...
COPY apps/api apps/api
RUN pnpm -C apps/api build:bun
RUN pnpm -C apps/api exec bun --no-env-file scripts/build-docker.mjs

FROM debian:trixie-slim AS runtime
# Preserve the optional user override supported by the Bun image.
RUN groupadd --gid 1000 bun && useradd --uid 1000 --gid bun --create-home --shell /bin/sh bun
COPY --from=bun /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV NODE_ENV=production DATA_DIR=/data
WORKDIR /app/apps/api
COPY --from=builder /app/apps/api/dist/synch ./
COPY --from=builder /app/apps/api/dist/node_modules ./node_modules
COPY --from=builder /app/apps/api/dist/drizzle ./drizzle
COPY --from=builder /app/apps/api/dist/drizzle-do ./drizzle-do
COPY --from=builder /app/apps/api/dist/public ./public

EXPOSE 8787
VOLUME /data
CMD ["./synch"]
