# Charon application image — multi-stage.
#
# Builder compiles TypeScript + the Prisma client; the runtime stage ships only
# dist/ + production deps on a slim base with postgresql-client (pg_dump/psql
# for backups) and tini (PID 1 / signal forwarding), plus the Go toolchain and
# the agent's source: the server builds the Charon Agent itself
# (Integrations → Agents → Build; src/services/agentBuildService.ts).
#
# PQC note: nginx (the TLS-terminating service in docker-compose) is where
# hybrid KEX is offered; that image needs OpenSSL 3.5+/oqs-provider (see
# deploy/nginx/Dockerfile.pqc). This app image's Node uses its bundled OpenSSL
# for OUTBOUND TLS (to FortiGate/Graph), hybrid where the peer supports it.

# ── Go toolchain ──────────────────────────────────────────────────────────────
# Source of the Go toolchain copied into the runtime stage for the in-app agent
# build, and of the pre-downloaded module cache. Pinned to major.minor so it
# follows upstream Go security patches; must satisfy agent/go.mod's `go` line.
# The official image rather than the distro package: Debian trixie ships a Go
# older than the agent needs.
FROM golang:1.26-trixie AS gotoolchain
WORKDIR /agent
COPY agent/go.mod agent/go.sum ./
# Fetch the agent's modules at image-build time so a build inside the running
# container needs no network access (GOFLAGS=-mod=mod is NOT set: go.sum stays
# authoritative).
RUN GOMODCACHE=/gomodcache go mod download

# ── Builder ───────────────────────────────────────────────────────────────────
FROM node:24-trixie AS builder
WORKDIR /app

# Native build deps for @node-rs/argon2 fallback compile (prebuilt usually, but
# keep the toolchain so npm ci never fails on a missing binary).
RUN apt-get update && apt-get install -y --no-install-recommends python3 build-essential && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts ./
# DATABASE_URL is only needed for `prisma generate` to resolve the config; a
# dummy value is fine — no DB connection is made at generate time.
ENV DATABASE_URL=postgresql://charon:charon@localhost:5432/charon
RUN npm ci --include=dev

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ── Runtime ───────────────────────────────────────────────────────────────────
FROM node:24-trixie-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production CHARON_IN_DOCKER=1 CHARON_STATE_DIR=/app/state

# postgresql-client-17 by NAME, not the unversioned metapackage: pg_dump refuses
# a server newer than itself, so the client must be >= the compose server major
# and must not drift with the base image. Debian trixie carries 17 natively.
RUN apt-get update && apt-get install -y --no-install-recommends \
      postgresql-client-17 ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

# Build arg → baked commit count so version.ts works without a .git dir.
ARG CHARON_BUILD_COMMIT_COUNT=0
ENV CHARON_BUILD_COMMIT_COUNT=${CHARON_BUILD_COMMIT_COUNT}

COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/generated ./src/generated
COPY package.json prisma.config.ts ./
COPY prisma ./prisma
COPY public ./public
COPY deploy ./deploy
# The committed end-of-life dataset — read at runtime by the Maintenance tab's
# Platform Lifecycle card (services/platformLifecycleService.ts).
COPY scripts/data ./scripts/data
COPY docker-entrypoint.sh ./

# Go + the agent's Go source + its module cache, for the in-app agent build.
# GOTOOLCHAIN=local: never download a different toolchain at build time.
COPY --from=gotoolchain /usr/local/go /usr/local/go
COPY --from=gotoolchain /gomodcache /opt/charon/gomodcache
ENV PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOMODCACHE=/opt/charon/gomodcache GOFLAGS=-modcacherw
COPY agent ./agent

# State dirs (bind-mounted in compose); pre-create so first run doesn't race.
RUN mkdir -p /app/state/data/backups /app/state/data/agents /app/state/public/uploads /app/state/certs \
    && chmod +x docker-entrypoint.sh

EXPOSE 3000 3001
ENTRYPOINT ["/usr/bin/tini", "--", "./docker-entrypoint.sh"]
