# Build from the monorepo root: docker build -f apps/gateway/Dockerfile .
# Pin the digest: the version tag is republished when the base image rebuilds.
# checkov:skip=CKV_DOCKER_7:BUN_IMAGE defaults to a version and immutable digest; the scanner does not resolve ARG in FROM.
ARG BUN_IMAGE=oven/bun:1.4.4-alpine@sha256:4cf82f5686b196504fe119db3fcd9185b191f82ece82c40680e597228ec6070a
FROM ${BUN_IMAGE} AS deps
WORKDIR /app
COPY package.json bun.lock ./
COPY patches ./patches
COPY apps/core/package.json ./apps/core/
COPY apps/dashboard/package.json ./apps/dashboard/
COPY apps/discord-forwarder/package.json ./apps/discord-forwarder/
COPY apps/docs/package.json ./apps/docs/
COPY apps/edge/package.json ./apps/edge/
COPY apps/gateway/package.json ./apps/gateway/
COPY packages/ai-sdk-sandbox/package.json ./packages/ai-sdk-sandbox/
COPY packages/convex/package.json ./packages/convex/
COPY packages/broods/package.json ./packages/broods/
RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS builder
COPY packages/broods ./packages/broods
COPY apps/core/src/shared/env.ts ./apps/core/src/shared/env.ts
COPY apps/core/src/shared/http.ts ./apps/core/src/shared/http.ts
COPY apps/core/src/harness/isolate/runner/pinned-fetch.mjs ./apps/core/src/harness/isolate/runner/pinned-fetch.mjs
COPY apps/core/src/shared/machine-socket.ts ./apps/core/src/shared/machine-socket.ts
COPY apps/core/src/shared/nats.ts ./apps/core/src/shared/nats.ts
COPY apps/core/src/shared/readiness.ts ./apps/core/src/shared/readiness.ts
COPY packages/convex/model/requestId.ts ./packages/convex/model/requestId.ts
COPY packages/convex/model/apiError.ts ./packages/convex/model/apiError.ts
COPY packages/convex/model/clientError.ts ./packages/convex/model/clientError.ts
COPY packages/convex/model/httpJson.ts ./packages/convex/model/httpJson.ts
COPY packages/convex/model/serviceBridge.ts ./packages/convex/model/serviceBridge.ts
COPY apps/edge/src/origins.ts ./apps/edge/src/origins.ts
COPY apps/core/src/shared/terminal-ticket.ts ./apps/core/src/shared/terminal-ticket.ts
COPY apps/gateway ./apps/gateway
RUN bun build apps/gateway/src/main.ts --compile --minify --outfile /out/gateway

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runner
WORKDIR /app
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000
RUN apk add --no-cache ca-certificates libgcc libstdc++ \
    && addgroup --system --gid 1001 gateway \
    && adduser --system --uid 1001 gateway
COPY --from=builder --chown=1001:1001 /out/gateway ./gateway
USER 1001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget -q -T 4 -O /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1
CMD ["./gateway"]
