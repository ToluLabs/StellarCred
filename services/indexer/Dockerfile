# syntax=docker/dockerfile:1.7
# Multi-stage, distroless build for @stellarcred/indexer (#1099).
#
# Stage 1 (prod-deps): compiles native production dependencies (better-sqlite3)
#                      for Debian 12 glibc and prunes dev/doc artifacts.
# Stage 2 (build):     compiles TypeScript sources into dist/.
# Stage 3 (production): gcr.io/distroless/nodejs20-debian12:nonroot — no shell,
#                       no package manager, no build toolchain (<150MB).

# ── Stage 1: Production dependencies (glibc-matched to distroless) ──────────
FROM node:20-bookworm-slim AS prod-deps

WORKDIR /app

# Native addon build tools (only in this throwaway stage; never shipped).
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./

RUN npm ci --omit=dev --ignore-scripts=false && \
    npm cache clean --force && \
    find node_modules -type f \( -name "*.md" -o -name "*.map" -o -name "*.d.ts" \) -delete && \
    mkdir -p /app/data && \
    chown -R 65532:65532 /app/data

# ── Stage 2: TypeScript build ───────────────────────────────────────────────
FROM node:20-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./

RUN npm ci --ignore-scripts

COPY src ./src

RUN npm run build && \
    find dist -type f \( -name "*.test.js" -o -name "*.test.d.ts" -o -name "*.map" \) -delete

# ── Stage 3: Distroless runtime (<150MB, zero shell utilities) ──────────────
FROM gcr.io/distroless/nodejs20-debian12:nonroot AS production

ENV NODE_ENV=production
WORKDIR /app

# Copy minimal runtime files owned by nonroot (UID/GID 65532).
COPY --from=prod-deps --chown=65532:65532 /app/package.json ./package.json
COPY --from=prod-deps --chown=65532:65532 /app/node_modules ./node_modules
COPY --from=prod-deps --chown=65532:65532 /app/data ./data
COPY --from=build --chown=65532:65532 /app/dist ./dist

# Run as unprivileged nonroot user (UID 65532).
USER nonroot

EXPOSE 3001

# Exec-form healthcheck (no /bin/sh required in distroless).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://localhost:3001/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

# Distroless nodejs20 ENTRYPOINT is ["/nodejs/bin/node"].
CMD ["dist/index.js"]
