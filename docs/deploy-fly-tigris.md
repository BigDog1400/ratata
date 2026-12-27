# Deploying Ratata on Fly.io + Tigris (< $5/month)

Ratata compiles its Rust + Axum backend, split SQLite WAL engine, Datasette-hardened SQL Console, Read-Only MCP server, and compiled React + TanStack Dashboard SPA into a **single static binary** inside an ultra-slim non-root distroless container (`gcr.io/distroless/cc-debian12:nonroot`). It requires **zero external infrastructure** (no Kafka, ClickHouse, Redis, or separate frontend server) and runs comfortably inside a single **256 MB RAM Fly.io machine** + **5 GB NVMe volume** + **Tigris** object storage for well under **US$5.00/month**.

---

## 1. Monthly Cost Breakdown (Verified Dec 2026 Fly.io + Tigris Rates)

Ratata's live health endpoint (`GET /api/admin/health` and MCP `get_server_health`) uses these exact Dec 2026 rates (`crates/ratata-mcp/src/health.rs`):

| Cost Component | Unit Rate | Notes |
| --- | --- | --- |
| Fly.io `shared-cpu-1x` (256 MB RAM) — **US regions** (`iad`, `ewr`, `ord`, `sjc`, etc.) | **`$2.19 / 30 days`** | Default `FLY_REGION=iad` |
| Fly.io `shared-cpu-1x` (256 MB RAM) — **EU regions** (`fra`, `ams`, `cdg`, `lhr`, `mad`, `arn`, `otp`, `waw`) | **`$2.53 / 30 days`** | Automatically detected from `FLY_REGION` |
| Fly.io Persistent NVMe Volume (`5 GB`) | **`$0.15 / GB / mo` (`$0.75 / mo`)** | Configured via `[[mounts]]` (`initial_size = "5gb"`) |
| Fly.io Outbound Bandwidth (NA/EU) | **`$0.02 / GB`** | Compressed SPA + JSON API + `.rpack` uploads |
| Tigris Object Storage | **`$0.02 / GB / mo`** above **5 GB free tier** | 7-day replay TTL + daily compressed SQLite backups |
| Tigris Class A Operations (`PUT` / `LIST`) | **`$0.005 / 1,000 ops`** above **10,000 / mo free tier** | `.rpack` compaction keeps PUTs minimal (~8,640/mo at 5-min intervals) |
| Tigris Class B Operations (`GET` / `HEAD`) | **`$0.0005 / 1,000 ops`** above **100,000 / mo free tier** | HTTP byte-range streaming for replay playback |

### Projected Monthly Totals (All Strictly `< $5.00 / mo`)

| Deployment Profile | Machine | 5 GB NVMe | Egress + Tigris Overages | Projected Monthly Total |
| --- | ---: | ---: | ---: | ---: |
| **Idle / Low-Traffic US (`iad`)** | `$2.19` | `$0.75` | `$0.00` | **`$2.94 / mo`** |
| **Steady-State Target US (`iad`)** (~4M events/mo, 100k replays/mo, 7d TTL) | `$2.19` | `$0.75` | `$0.34` | **`$3.28 / mo`** |
| **EU Stress Profile (`fra`/`ams`)** | `$2.53` | `$0.75` | `$0.95` | **`$4.23 / mo`** |

---

## 2. 256 MB RAM & 5 GB NVMe Architecture

Running product analytics, bursts up to `400–1,000 events/s`, session replay compaction, SQL queries, and daily backups reliably inside a **256 MB RAM / 0 swap** cgroup (targeting **`< 150 MiB` peak RSS**) relies on strict memory bounds throughout `ratata-storage` and `ratata-server`:

- **Split SQLite WAL Databases (`core.db` + `events.db`)**:
  - `core.db` writer page cache: **`8 MiB`** (`PRAGMA cache_size = -8192`).
  - `events.db` writer page cache: **`16 MiB`** (`PRAGMA cache_size = -16384`).
  - Analytics reader pool: **`4` readers × `4 MiB`** (`1 MiB` `core.db` + `3 MiB` `events.db` per reader = `16 MiB` total).
  - Dedicated Datasette SQL Console pool: **`2` read-only connections × `2 MiB`** (`1 MiB` `core.db` + `1 MiB` `events.db` = `4 MiB` total).
  - **`PRAGMA mmap_size = 0`** on every connection (prevents kernel page-cache RSS inflation).
  - **`PRAGMA temp_store = FILE`** with **`SQLITE_TMPDIR=<data_dir>/tmp`** set single-threaded before Tokio startup (keeps temporary sort/hash spills on NVMe, never RAM).
  - **`PRAGMA auto_vacuum = INCREMENTAL`** + **WAL `1,000`-page checkpoint** + **`64 MiB` `journal_size_limit`** (`67,108,864 B`) to prevent unbounded WAL growth during offline reconnection bursts.
- **Allocator Tuning**:
  - `mimalloc` global allocator with **`MIMALLOC_PURGE_DELAY=100`** (`100 ms` aggressive return of unused pages to the OS).
- **Session Replay `.rpack` Compaction Pipeline**:
  - Incoming `RTRP` v1 chunks stage onto NVMe under `<data_dir>/replay_staging` with a hard **`64 MiB`** staging cap (returns `429 Too Many Requests` with `Retry-After: 5` if object storage is unreachable and staging fills up).
  - Background compactor streams staged chunks into multi-session `.rpack` containers every **`5 minutes`** (`300 s`) or **`8 MiB`** staged bytes — reducing hundreds of thousands of micro-PUTs down to a few thousand Class A PUTs per month while using $O(1)$ RAM.

---

## 3. Step-by-Step Fly.io + Tigris Deployment

### Prerequisites

- Install [`flyctl`](https://fly.io/docs/flyctl/install/) and authenticate (`fly auth login`).
- Clone the Ratata repository and edit `fly.toml` to replace `app = "ratata"` with your own globally unique Fly app name (e.g. `app = "acme-ratata"`).

### Step 1: Create the Fly App & 5 GB Persistent NVMe Volume

```bash
# 1. Create the Fly app (match the `app = "..."` name in fly.toml)
fly apps create acme-ratata

# 2. Provision the 5 GB NVMe volume in your primary region (e.g. iad or fra)
fly volumes create ratata_data --size 5 --region iad --app acme-ratata
```

### Step 2: Provision Tigris Object Storage

```bash
# 3. Create & attach a Tigris bucket (automatically sets AWS_ENDPOINT_URL_S3,
#    BUCKET_NAME, AWS_REGION, AWS_ACCESS_KEY_ID, and AWS_SECRET_ACCESS_KEY)
fly storage create --app acme-ratata
```

> **CRITICAL — Keep Tigris Soft Delete OFF:**
> Ratata automatically applies a **7-day S3 Lifecycle Expiration rule** (configurable via `RATATA_REPLAY_TTL_DAYS`) on the `replays/` prefix at startup so expired Session Replay `.rpack` objects vanish automatically. If Tigris **Soft Delete** is enabled on the bucket, expired objects continue accumulating billable storage bytes until soft-delete retention expires. Ensure **Soft Delete remains OFF** in the Tigris bucket settings to stay strictly within the `< $5/mo` budget.

### Step 3: Set Required Secrets

Generate a strong 32-byte hex master encryption key (used to encrypt external PostgreSQL warehouse DSNs at rest with ChaCha20-Poly1305 and sign admin session cookies with HMAC-SHA256):

```bash
# 4. Set the master encryption key (required for persistent cookie & DSN keys across deploys)
fly secrets set \
  RATATA_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  --app acme-ratata

# Optional: bootstrap the initial admin account on first boot (or use the web /setup flow)
# fly secrets set \
#   RATATA_ADMIN_EMAIL="admin@acme.dev" \
#   RATATA_ADMIN_PASSWORD="change-me-to-a-strong-passphrase" \
#   --app acme-ratata
```

### Step 4: Deploy & Verify

```bash
# 5. Build multi-stage Docker image & deploy
fly deploy --app acme-ratata

# 6. Verify liveness probe & embedded dashboard SPA
curl -fsS https://acme-ratata.fly.dev/healthz
# Expected: {"status":"ok"}
```

Open `https://acme-ratata.fly.dev/` in your browser to complete initial admin setup (if `RATATA_ADMIN_EMAIL`/`RATATA_ADMIN_PASSWORD` were not set), create your first project, and issue `rat_pk_*` (SDK ingestion) and `rat_mcp_*` (AI agent) keys.

---

## 4. Complete Environment Variable & CLI Reference

### CLI Subcommands (`ratata-server`)

| Subcommand | Purpose |
| --- | --- |
| `ratata-server serve` | Starts the HTTP server (Axum + embedded Dashboard SPA + ingestion + replay compactor + SQL console + MCP HTTP + scheduled backups). Default container `CMD`. |
| `ratata-server mcp-stdio [--data-dir DIR] [--project ID]` | Runs the read-only MCP server over stdio (safe to run concurrently against a live `serve` data directory; logs strictly to `stderr`). |
| `ratata-server backup-now [--data-dir DIR] [--scope all\|core\|events] [--date YYYY-MM-DD] [--force]` | Triggers an immediate online backup to S3/Tigris or local filesystem blob store and prints JSON summary to `stdout`. |
| `ratata-server restore --data-dir DIR [--from latest\|YYYY-MM-DD\|KEY\|PATH] [--date YYYY-MM-DD] [--force]` | Restores `core.db` and rebuilds `events.db` from compressed S3/Tigris backups into `--data-dir`. |

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RATATA_BIND` | `0.0.0.0:8080` | TCP bind address for HTTP server. |
| `RATATA_DATA_DIR` | `./data` (`/data` in Docker/Fly) | Persistent directory holding `core.db`, `events.db`, `tmp/`, and `replay_staging/`. |
| `RATATA_ENCRYPTION_KEY` | *(ephemeral if unset)* | 32-byte hex/base64 key or passphrase for warehouse DSN encryption & session cookie HMAC. **Always set in production.** |
| `RATATA_ADMIN_EMAIL` | *(unset)* | Optional initial admin email for first-boot bootstrap (only applies when 0 admin users exist). |
| `RATATA_ADMIN_PASSWORD` | *(unset)* | Optional initial admin password for first-boot bootstrap (never logged). |
| `RATATA_COOKIE_SECURE` | `false` (`true` in `fly.toml`) | Forces `; Secure` on `ratata_session` cookies (also auto-enabled when `X-Forwarded-Proto: https`). |
| `RATATA_CORS_ORIGIN` | *(unset)* | Comma-separated allowed origins for `/api/admin/*`, `/api/auth/*`, and `/mcp` (when dashboard is hosted on a separate origin). |
| `RATATA_LOG_FORMAT` | `compact` (`json` in `fly.toml`) | Structured tracing output format (`compact` or `json`). |
| `RATATA_RETENTION_INTERVAL_SECS` | `21600` (`6 h`) | Background raw-event retention pruning interval. |
| `RATATA_PGSYNC_INTERVAL_SECS` | `60` (`1 min`) | Background external PostgreSQL warehouse due-source sync tick. |
| `RATATA_REPLAY_FLUSH_INTERVAL_SECS` | `300` (`5 min`) | Session Replay `.rpack` compactor flush interval. |
| `RATATA_REPLAY_FLUSH_BYTES` | `8388608` (`8 MiB`) | Staged replay bytes threshold triggering immediate `.rpack` upload (fallback alias `RATATA_REPLAY_FLUSH_MAX_BYTES`). |
| `RATATA_REPLAY_STAGING_MAX_BYTES` | `67108864` (`64 MiB`) | Hard NVMe replay staging ceiling (`429 Retry-After: 5` when exceeded). |
| `RATATA_REPLAY_TTL_DAYS` | `7` | Replay retention TTL in days applied to S3 Lifecycle XML and metadata pruning. |
| `RATATA_REPLAY_PRUNE_INTERVAL_SECS` | `3600` (`1 h`) | Background expired replay metadata & staging pruner interval. |
| `RATATA_BACKUP_INTERVAL_SECS` | `86400` (`24 h`) | Scheduled online SQLite-to-Tigris backup interval (`0` disables periodic backups). |
| `FLY_REGION` | `iad` | Fly.io region code used for cost telemetry (`fra, ams, cdg, lhr, mad, arn, otp, waw` priced at EU `$2.53/mo`, others US `$2.19/mo`). |
| `RATATA_VOLUME_SIZE_GB` | `5` | Persistent NVMe volume size in GB used for disk budget and monthly cost projection. |
| `MIMALLOC_PURGE_DELAY` | `100` (Docker/Fly) | Milliseconds before `mimalloc` purges freed segments back to the OS. |
| `RATATA_S3_ENDPOINT` / `AWS_ENDPOINT_URL_S3` | *(unset -> local FS)* | S3/Tigris endpoint URL (e.g. `https://fly.storage.tigris.dev`). |
| `RATATA_S3_BUCKET` / `BUCKET_NAME` | *(required when S3 set)* | Target S3/Tigris bucket name. |
| `RATATA_S3_REGION` / `AWS_REGION` | `auto` | S3/Tigris signing region (`auto` for Tigris). |
| `RATATA_S3_ACCESS_KEY` / `AWS_ACCESS_KEY_ID` | *(unset)* | S3/Tigris access key ID (redacted in logs). |
| `RATATA_S3_SECRET_KEY` / `AWS_SECRET_ACCESS_KEY` | *(unset)* | S3/Tigris secret access key (redacted in logs). |
| `RATATA_S3_PATH_STYLE` | `true` | Path-style S3 addressing (`/{bucket}/{key}`), required for Tigris and MinIO. |
| `RATATA_S3_LOCAL_DIR` | `<data_dir>/blob_store` | Local filesystem blob store directory when `RATATA_S3_ENDPOINT` is unset. |

---

## 5. Automated Backups & Disaster Recovery Runbook

### How Online Backups Work

Every 24 hours (or on demand), Ratata performs a zero-downtime online backup without blocking ingestion or dashboard queries:

- **`core.db` snapshot (`backups/core/YYYY-MM-DD.db.zst`)**: Uses SQLite `VACUUM INTO` to create a consistent, compacted snapshot compressed as a standard RFC 8878 Zstd frame (level 3) and uploaded to object storage.
- **`events.db` daily partitions (`backups/events/YYYY-MM-DD.rbin.zst`)**: Streams daily event rows directly into a Zstd-compressed binary `.rbin.zst` archive using bounded 64 KiB channel buffers (`512 KiB` peak RAM, zero extra local disk) with adaptive single-PUT (`<= 8 MiB`) or S3 Multipart Upload (`> 8 MiB`).

### Triggering & Listing Backups

```bash
# Via Admin HTTP API:
curl -sS -X POST https://acme-ratata.fly.dev/api/admin/backups/run \
  -H "Authorization: Bearer rat_sk_your_admin_key" \
  -H "Content-Type: application/json" \
  -d '{"scope":"all"}'

curl -sS https://acme-ratata.fly.dev/api/admin/backups \
  -H "Authorization: Bearer rat_sk_your_admin_key"

# Via CLI inside container or host:
ratata-server backup-now --data-dir /data --scope all
```

### Full Disaster Recovery (`ratata-server restore`)

If a Fly.io NVMe volume is lost or you migrate to a new region, restore cleanly onto an empty `/data` volume (empty directories succeed without `--force`; pass `--force` only to overwrite an existing database):

```bash
# Restore latest core.db snapshot + all daily events/*.rbin.zst partitions into /data:
ratata-server restore \
  --data-dir /data \
  --from latest

# Or restore a specific UTC cutoff date:
ratata-server restore \
  --data-dir /data \
  --date 2026-12-27

# Overwrite an existing populated /data directory (stop `serve` first!):
ratata-server restore \
  --data-dir /data \
  --from latest \
  --force
```

On Fly.io, you can run `restore` against a freshly mounted volume before starting `serve`, or run it locally against Tigris credentials (`AWS_ENDPOINT_URL_S3`, `BUCKET_NAME`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`) and inspect the JSON summary printed to `stdout`:

```json
{
  "status": "restored",
  "data_dir": "/data",
  "core_source": "backups/core/2026-12-27.db.zst",
  "cutoff_date": "2026-12-27",
  "event_files_restored": 1,
  "event_keys": ["backups/events/2026-12-27.rbin.zst"],
  "events_decoded": 1000,
  "events_inserted": 1000,
  "events_deduplicated": 0,
  "elapsed_ms": 168
}
```

---

## 6. Local 256 MB Docker & `docker-compose.dev.yml` Guide

### Full Local Development Stack (`docker-compose.dev.yml`)

`docker-compose.dev.yml` boots a complete local production-parity stack:
- **`postgres`** (`postgres:16-alpine`, port `5432`) — external PostgreSQL warehouse target for testing `ratata-pgsync`.
- **`s3`** (`minio/minio:latest`, API `9000`, console `9001`) + **`s3-init`** (`minio/mc:latest`) — local S3-compatible object store with auto-created `ratata-dev` bucket.
- **`ratata`** (`ratata:e2e`, port `8080`, strictly capped at **`mem_limit: 256m`**, **`memswap_limit: 256m`**).

```bash
# Validate compose configuration
docker compose -f docker-compose.dev.yml config

# Build and start the entire stack
docker compose -f docker-compose.dev.yml up --build

# Open the embedded dashboard SPA at http://localhost:8080
```

### Standalone 256 MB Production Image Build & Run

```bash
# Build the 3-stage image (`node:22-bookworm-slim` -> `rust:1.100-bookworm` -> `gcr.io/distroless/cc-debian12:nonroot`)
docker build -t ratata:e2e .

# Run strictly constrained to 256 MB RAM and 0 swap (matching Fly.io shared-cpu-1x 256mb)
docker volume create ratata_data
docker run -d --name ratata \
  --memory=256m --memory-swap=256m --cpus=1 \
  -p 8080:8080 \
  -v ratata_data:/data \
  -e RATATA_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  ratata:e2e serve
```

### Verified Image Size & Live 256 MB / 0 Swap Measurements (`ratata:e2e`)

Measured directly on `x86_64/linux` (Docker `29.10.0`, cgroup v2 `memory.max = 268435456`, `memory.swap.max = 0`):

| Metric | Measured Value | Target / Budget |
| --- | --- | --- |
| Runtime Base & User | `gcr.io/distroless/cc-debian12:nonroot`, UID/GID `65532:65532` | Non-root distroless |
| Single Binary Size (`ratata-server` + 19-file embedded SPA) | **`27.6 MB`** | Single binary |
| Unpacked Image Layers (`docker history` sum) | **`55.6 MB`** | `< 60 MB` |
| Compressed OCI Image Pull Size (`CONTENT SIZE`) | **`20.9 MB`** | Ultra-fast cold pull |
| Docker 29 Containerd Disk Usage (`docker image inspect --format '{{.Size}}'`) | **`76,490,733 B` (`76.5 MB`)** *(55.6 MB unpacked + 20.9 MB blobs)* | Recorded verbatim |
| Live Peak Process RSS (`VmHWM`, after SPA + auth + 1,000 events + flag eval + RTRP replay + SQL + MCP + backup) | **`56.58 MiB` (`57,936 kB`)** | `< 150 MiB` (`within_target: true`) |
| Live Cgroup v2 Peak Memory (`memory.peak`) | **`44.79 MiB` (`46,960,640 B`)** | `< 150 MiB` |
| Live `docker stats` Memory Usage | **`38.43 MiB / 256 MiB` (`15.01%`)** | `< 256 MiB` |
| Post-Stop OOM & Exit Status | **`OOMKilled: false`, `ExitCode: 0`** | Zero OOM / clean SIGTERM |
| Disaster Recovery `restore` under `--memory=256m --memory-swap=256m` | **`168 ms`**, `1,000 / 1,000` events & flag/project 100% parity; Container #2 peak RSS **`49.55 MiB`**, `OOMKilled: false` | Full DR verified |
| Projected Monthly Cost (`GET /api/admin/health`, `iad`, 5 GB NVMe) | **`$2.94 / mo`** (`within_budget: true`) | `< $5.00 / mo` |
