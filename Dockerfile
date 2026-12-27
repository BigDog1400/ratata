# syntax=docker/dockerfile:1.7

# =============================================================================
# Stage 1: Build the React + TanStack Dashboard SPA (`apps/dashboard/dist`)
# =============================================================================
FROM node:22-bookworm-slim AS frontend

WORKDIR /src

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

# Copy workspace manifests first for deterministic dependency layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/dashboard/package.json ./apps/dashboard/package.json
COPY packages/replay-protocol/package.json ./packages/replay-protocol/package.json
COPY packages/sdk-core/package.json ./packages/sdk-core/package.json
COPY packages/sdk-web/package.json ./packages/sdk-web/package.json
COPY packages/sdk-react-native/package.json ./packages/sdk-react-native/package.json

RUN pnpm install --frozen-lockfile --ignore-scripts --filter @ratata/dashboard...

# Copy only the frontend packages required to build the dashboard SPA
COPY packages/replay-protocol ./packages/replay-protocol
COPY apps/dashboard ./apps/dashboard

RUN pnpm --filter @ratata/replay-protocol build \
    && pnpm --filter @ratata/dashboard build

# =============================================================================
# Stage 2: Compile the single Rust binary with embedded dashboard SPA
# =============================================================================
FROM rust:1.100-bookworm AS builder

WORKDIR /src

# Copy full Cargo workspace (all 7 members) + locked dependency graph
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY benches ./benches

# Embed the freshly built React + TanStack SPA via `rust-embed`
COPY --from=frontend /src/apps/dashboard/dist /src/apps/dashboard/dist

RUN cargo build --release --locked --bin ratata-server \
    && mkdir -p /staging-data \
    && chown 65532:65532 /staging-data \
    && chmod 0775 /staging-data

# =============================================================================
# Stage 3: Ultra-slim non-root distroless runtime (< 50-60 MB total image)
# =============================================================================
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime

COPY --from=builder /src/target/release/ratata-server /usr/local/bin/ratata-server
COPY --from=builder --chown=65532:65532 /staging-data /data

ENV RATATA_BIND=0.0.0.0:8080 \
    RATATA_DATA_DIR=/data \
    MIMALLOC_PURGE_DELAY=100

EXPOSE 8080
USER 65532:65532
WORKDIR /data

ENTRYPOINT ["/usr/local/bin/ratata-server"]
CMD ["serve"]
