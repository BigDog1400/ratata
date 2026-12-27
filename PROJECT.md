# Project: Ratata

> **Open-Source Self-Hosted Product Analytics, Data Warehouse Sync, Feature Flags / A/B Experiments, Session Replay (Web + React Native / Expo Android & iOS), TanStack Web Dashboard, Read-Only SQL Console, and MCP Server — running as a single Rust + Axum + SQLite + Tigris binary for `< US$5/mo` on Fly.io in `256 MB RAM`.**

---

## Architecture

### System Overview & Data Flow

```text
┌─────────────────────────────┐  ┌──────────────────────────────┐  ┌───────────────────────────────┐
│  @ratata/web (Browser SDK)  │  │ @ratata/react-native (Expo)  │  │ External PostgreSQL (RO Sync) │
│  - <12KB core + offline IDB │  │ - Bounded disk queue (2MB)   │  │ (Supabase / Neon / RDS)       │
│  - sendBeacon/keepalive     │  │ - Expo Go graceful fallback  │  │ TRANSACTION READ ONLY         │
│  - Lazy rrweb 2.4.1 -> RTRP │  │ - Kotlin/Swift Wireframe RTRP│  │ cursor / staging swap         │
└──────────────┬──────────────┘  └──────────────┬───────────────┘  └──────────────┬────────────────┘
               │ Public Write Key (rat_pk_*)    │                                 │ Periodic pull
               ▼                                ▼                                 ▼
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│                 ratata-server (Single Rust Binary, mimalloc, 256 MB RAM Fly.io)                 │
│                                                                                                  │
│  Public Router (rat_pk_*)                       Admin / Agent Router (rat_sk_* / rat_mcp_* /     │
│  ├─ POST /api/v1/capture, /batch                  HttpOnly Session Cookie)                       │
│  ├─ POST /api/v1/flags/evaluate                 ├─ /api/admin/{analytics,funnels,retention,      │
│  └─ POST /api/v1/replay/ingest (RTRP binary)       experiments,flags,events,persons,groups,      │
│             │                                      cohorts,warehouse,replays,sql,backups,health} │
│             ▼                                   ├─ /mcp (rmcp Streamable HTTP + CLI mcp-stdio)   │
│  Bounded Async Writer (4,096 ev, 200ms/1k)      └─ /* Embedded TanStack SPA (rust-embed)         │
│             │                                                  │                                 │
│  ┌──────────┴───────────────────┐               ┌──────────────┴───────────────────────────────┐ │
│  │ SQLite WAL (mmap_size=0,     │               │ NVMe Replay Staging (/data/replay_staging/)  │ │
│  │ temp_store=FILE) on 5GB Vol  │               │ 5-min / 8 MB Zstd .rpack Bundler             │ │
│  │ ├─ core.db (~200 MB)         │               │   └─ 1 PUT/bundle -> Tigris S3 (7d TTL)      │ │
│  │ └─ events.db (~2.45 GB @12M) │               │   └─ 64 KB Auth Range-GET Proxy + live stage │ │
│  └──────────────────────────────┘               │ Daily Backups -> Tigris (core.db + events)   │ │
│                                                 └──────────────────────────────────────────────┘ │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Hard Efficiency & Cost Budgets (Verified Dec 2026)

1. **Monthly Cost `< US$5/mo` (Fly.io + Tigris, Developer PAYG, zero free credits)**:
   - Fly Machine `shared-cpu-1x` (256 MB RAM): `$2.19/30d` (`iad`/`ewr`, post-Oct 2026 rate; `$2.53` `fra`).
   - Fly Persistent Volume (5 GB): `$0.75/mo`.
   - Fly Outbound Egress (`$0.02/GB` NA/EU, including Fly→Tigris uploads): `~17 GB/mo` expected (`$0.34/mo`).
   - Tigris Storage (`$0.02/GB`, 5 GB free), Class A PUTs (`$0.005/1k`, 10k free), Class B GETs (`$0.0005/1k`, 100k free), Egress (`$0`), 7-day Lifecycle TTL (`$0`, Soft Delete OFF):
     - Multi-session `.rpack` compaction (5 min / 8 MB) reduces ~1.8M raw replay chunks/mo to **`~8,640 PUTs/mo`** (`$0.00/mo` Class A) and **`~3.07 GB`** steady-state 7-day storage (`$0.00/mo` storage).
   - **Verified Totals**: **`$3.28/mo` expected** (`$3.35` in 31d) and **`$4.23/mo` EU stress case** (25 GB replays) — strictly `< US$5.00/mo`.
2. **256 MB RAM Hard Limit (`< 150 MB` Peak RSS Under 400–1,000 ev/s Bursts)**:
   - Global allocator: `mimalloc` (`MIMALLOC_PURGE_DELAY=100`).
   - SQLite connections: `PRAGMA mmap_size = 0` (avoids cgroup v2 virtual-mapping OOM), `PRAGMA temp_store = FILE` (spills large CTEs/sorts to `/data/tmp`), bounded page caches (`core.db` 8 MB, `events.db` 16 MB, 4 readers × 4 MB, 2 SQL Console/MCP × 2 MB).
   - Bounded async ingest channel (`4,096` events / `8 MB`, flush every `200 ms` or `1,000` events, HTTP `429 Retry-After` backpressure).
   - `ConcurrencyLimitLayer(128)`, `RequestBodyLimitLayer(4 MB)`, `64 KB` replay Range-GET streaming buffers, O(1) `RTRP` header zip-bomb validation (`compressed <= 512 KB`, `uncompressed <= 2 MB`).
   - Total budgeted peak RSS under 1,000 ev/s burst: **`~128 MB`** (`< 150 MB` target, `> 120 MB` headroom under 256 MB cgroup).
3. **5 GB Volume Budget at 90-Day Saturation (`12,000,000` Raw Events)**:
   - Split **`core.db`** (`~200 MB`) + **`events.db`** (`~2.45 GB` at 12M rows): integer dictionary normalization (`event_names`, `persons`, `groups`) + Zstd-compressed `props_zstd BLOB` (~75 B avg; exposed via `ratata_json(props_zstd)` UDF and `events_v` view) + **exactly 2 covering indexes** (`idx_events_proj_type_ts`, `idx_events_proj_person_ts`) + `WITHOUT ROWID` 16-byte raw UUID `event_dedup`.
   - Total steady-state DB footprint `~2.65 GB`, leaving `~2.35 GB` free for WAL (`<= 64 MB`), replay staging (`<= 64 MB`), temp spill, and daily `core.db` `VACUUM INTO` backup (`~200 MB`) + streaming daily events export (`0` extra disk).
   - `PRAGMA auto_vacuum = INCREMENTAL` on `events.db` with nightly 10k-row batched retention pruning.
4. **Low-End Android Zero-Crash / Zero-ANR Architecture**:
   - **Zero `MediaCodec`/`MediaMuxer`/`AVAssetWriter`**, **Zero `PixelCopy`**, **Zero per-frame `Bitmap` allocations**, **Zero Base64-in-JSON**.
   - Default mobile capture is a change-driven **Semantic View-Tree Wireframe Delta Stream (`RTRP` v1, `deflate-raw`)** (~8–25 KB per 2-min session — 100×–400× smaller than PostHog base64-in-JSON).
   - Single-pass synchronous masking (`<= 4 ms` wall-clock budget, max 512 nodes / depth 32, `<= 4–8 MB` heap, `onTrimMemory`/battery/thermal throttling, `try/catch(Throwable)` + 5-error circuit breaker, 4 MB atomic cache spool).
   - `<RatataMask>` uses `<View collapsable={false} nativeID="__ratata_mask__:...">` (zero Fabric Paper-interop corruption, zero VoiceOver/TalkBack interference, zero RN `RCTRecursiveAccessibilityLabel` infinite loops, zero-crash Expo Go degradation).
5. **Verification Discipline**:
   - **TypeScript Stack**: `@tanstack/oracles@0.0.7` (`oracleProperty`, `scheduleFrom`, `useOracleClock`, `oracle-gaps` AST single-copy mutant switching, `oracle-replay`) + `@tanstack/eslint-plugin-oracles@0.0.1` across `replay-protocol`, `sdk-core`, `sdk-web`, `sdk-react-native`, and `dashboard` pure logic.
   - **Rust Stack**: `proptest@1.12.0` for ingestion/dedup, clock-skew, flag hashing/monotonicity/uniformity, funnel/retention oracle equivalence, `RTRP`/`.rpack` fuzzing/zip-bomb rejection, and SQL Console authorizer security fuzzing.
   - **Native Mobile & Cross-Language**: Shared golden vectors (`spec/rtrp-vectors/`) verified identically across Rust, TS, Kotlin JVM (Gradle + Robolectric on Linux CI), and Swift Pure Core.

---

## Code Layout

### Verified Toolchain & Critical Version Pins
- **Rust**: `rustc 1.100.0`, `resolver = "2"`, `axum 0.8.9`, `tower-http 0.7.1`, `tokio 1.55.0`, `rusqlite 0.44.0` (`bundled`, `hooks`, `limits`, `backup`, `column_decltype`, `modern_sqlite`), `rust-embed 8.14.0`, `tokio-postgres 0.7.19`, `tokio-postgres-rustls 0.14.0`, `pgwire 0.44.0`, `reqwest 0.13.5`, `aws-sigv4 1.7.1`, `rmcp 3.16.0`, `zstd 0.14.5`, `flate2 1.1.11`, `crc32fast`, `sha1 0.11.0`, `sha2 0.11.3`, `chacha20poly1305`, `argon2`, `uuid 1.29.3`, `chrono 0.4.46`, `mimalloc 0.1.52`, `sysinfo 0.40.5`, `proptest 1.12.0`.
- **Node / pnpm Workspace** (`node v22.23.5`, `pnpm 12.21.0`):
  - **CRITICAL PINS**: **`typescript@5.9.3`** (REQUIRED for `@typescript-eslint/parser@8.76.0` `<6.1.0` & oracle ESLint; DO NOT use TS 7.x!) and **`fast-check@4.11.1`** (REQUIRED for `@tanstack/oracles@0.0.7` peerDep `^4.0.0`; DO NOT use fast-check 5.x!).
  - Testing/Lint: `vitest@5.1.2`, `@tanstack/oracles@0.0.7`, `@tanstack/eslint-plugin-oracles@0.0.1`, `eslint@10.17.0`, `@typescript-eslint/parser@8.76.0`.
  - Web & Replay: `@rrweb/record@2.4.1`, `@rrweb/replay@2.4.1`, `@rrweb/types@2.4.1`, `fflate@0.8.4`, `fzstd` (for browser Zstd `.rpack`/mobile chunks).
  - Dashboard: `react@19.3.1`, `react-dom@19.3.1`, `vite@8.4.4`, `@vitejs/plugin-react@6.3.1`, `@tanstack/react-router@1.171.0`, `@tanstack/router-plugin@1.170.1` (`tanstackRouter`), `@tanstack/react-query@5.108.9`, **`@tanstack/react-table@9.3.3` (V9 `useTable` + `tableFeatures(...)`, NOT V8 `useReactTable`!)**, `@tanstack/react-virtual@3.15.4`, `@tanstack/react-form@1.33.6`, `tailwindcss@4.3.5`, `@tailwindcss/vite@4.3.5`.

### Monorepo Directory Structure & Milestone Write Ownership

```text
ratata/
├── Cargo.toml                           # [M1] Rust workspace root (updated by M2/M4 as crates register)
├── pnpm-workspace.yaml                  # [M1] TS workspace config
├── package.json                         # [M1] Root scripts & pinned devDeps
├── tsconfig.base.json                   # [M1] Base TS 5.9.3 config
├── eslint.config.mjs                    # [M1] Flat config with @tanstack/eslint-plugin-oracles
├── PROJECT.md                           # [Orchestrator] Global architecture & milestone SSOT
├── TEST_INFRA.md / TEST_READY.md        # [E2E Track] E2E test spec & completion signal
├── Dockerfile                           # [M6] Multi-stage single-binary image (tested under 256MB)
├── fly.toml                             # [M6] Fly.io 256MB VM + 5GB volume /data
├── docker-compose.dev.yml               # [M6] Optional local postgres:16-alpine + S3/minio dev stack
├── spec/
│   └── rtrp-vectors/                    # [M1] Canonical cross-language RTRP v1 golden binary vectors
├── docs/
│   ├── architecture.md                  # [M1] Fase 0 Research & Architecture Proposal
│   ├── protocol.md                      # [M1] Ingest, Flags, RTRP v1 & .rpack wire protocol spec
│   ├── deploy-fly-tigris.md             # [M6] Fly.io + Tigris <$5/mo deployment & backup guide
│   ├── sdk-web.md                       # [M6] Web SDK & Replay integration guide
│   ├── sdk-react-native.md              # [M6] React Native / Expo integration & privacy guide
│   └── mcp-and-sql.md                   # [M6] Read-Only SQL Console & MCP Server agent guide
├── crates/
│   ├── ratata-core/                     # [M1] Domain types, clock-skew, flags eval, A/B stats, RTRP/.rpack codec
│   ├── ratata-storage/                  # [M2] core.db/events.db WAL pools, rollups, funnels/retention/cohorts, prune
│   │                                    # [M4 extends] Datasette read-only SQL Console pool, replay_segments, backups
│   ├── ratata-pgsync/                   # [M2] Generic read-only external PostgreSQL sync engine
│   ├── ratata-s3/                       # [M4] BlobStore trait (Tigris/S3 SigV4, FS, InMemory)
│   ├── ratata-mcp/                      # [M4] rmcp MCP Server (Streamable HTTP + stdio)
│   └── ratata-server/                   # [M2] Axum server, auth, batch ingest, analytics/flags/pgsync routes
│                                        # [M4 extends] Replay ingest/compaction/Range-GET proxy, SQL/MCP/backup/health
│                                        # [M6 extends] Embedded compiled dashboard SPA assets (rust-embed)
├── packages/
│   ├── replay-protocol/                 # [M1] @ratata/replay-protocol: TS RTRP v1 codec, reconstructor, privacy verifier
│   ├── sdk-core/                        # [M3] @ratata/core: Zero-dep TS core SDK + TanStack Oracles
│   ├── sdk-web/                         # [M3] @ratata/web + lazy @ratata/web-replay (rrweb 2.4.1 -> RTRP)
│   └── sdk-react-native/                # [M5] @ratata/react-native + android/ (Kotlin+Gradle+Robolectric) + ios/ (Swift)
├── apps/
│   └── dashboard/                       # [M6] React + TS + TanStack SPA (10 views + Web/Mobile Replay Player)
├── benches/                             # [M2] 12M-event seeder + >=500–1,000 ev/s burst harness + 256MB Docker script
└── tests/
    └── e2e/                             # [E2E Track] Opaque-box E2E test infrastructure & Tiers 1–4 (+ Tier 5)
```

---

## Feature Inventory

Every single feature discovered across Step 0 Survey (`survey_1`, `survey_2`, `survey_3`) and `ORIGINAL_REQUEST.md` is mapped to an explicit milestone below (**zero unassigned**).

| # | Feature | Description | Milestone | Source |
|---|---|---|---|---|
| 1 | Fase 0 Research & Architecture Spec | Written synthesis of PostHog, Sentry, OpenReplay, rrweb, Datasette, TanStack Oracles, Fly.io & Tigris pricing (`< $5/mo` math), 256 MB RAM/5 GB disk design, `RTRP` v1 protocol, and benchmark plan in `docs/architecture.md` & `docs/protocol.md` | M1 | ORIGINAL_REQUEST §4–5, survey_1/2/3 |
| 2 | Monorepo Scaffolding & TanStack Oracles Harness | Cargo workspace + pnpm workspace with pinned `typescript@5.9.3`, `fast-check@4.11.1`, `vitest@5.1.2`, `@tanstack/oracles@0.0.7` (`oracleProperty`, `scheduleFrom`, `useOracleClock`, `oracle-gaps`, `oracle-replay`, `./route`, `work` bounds), and `@tanstack/eslint-plugin-oracles@0.0.1` flat ESLint config | M1 | survey_2 (#1–7) |
| 3 | Unified `RTRP` v1 Binary Replay Codec & Golden Vectors | Little-endian `"RTRP"` v1 envelope, uncompressed O(1) header (UUIDv7 `session_id`/`window_id`, `chunk_seq`, `base_ts_ms`/`end_ts_ms`, `platform`, `capture_mode` 0=wireframe/1=wireframe+tiles/2=web_rrweb_ndjson, `compression` 0=none/1=zstd/2=deflate-raw/3=gzip, `uncompressed_len <= 2MB`, `compressed_len <= 512KB`), IEEE CRC-32, LEB128/ZigZag records `0x00`–`0x0F`, extensible `DirtyTileFrame (0x08)`, `.rpack` multi-session container, shared Rust + TS codecs & `spec/rtrp-vectors/` | M1 | survey_1, survey_2 (#27), survey_3 (#13–14) |
| 4 | Pure Domain Engines (`ratata-core`) + Rust `proptest` | PostHog-compatible clock-skew correction with 5s transit-delay deadband (`#98250` fix) & monotonic `seq`, deterministic SHA-1 `LONG_SCALE = 0xfffffffffffffff` flag bucketing (`salt=""`/`"variant"`, full property operator set w/ 10k regex ReDoS cap, JSON payloads, group bucketing), A/B statistical significance engine (two-proportion z-test + Newcombe-Wilson 95% CI, Welch's t-test, $\chi^2$ omnibus + Holm-Bonferroni, mandatory SRM $\chi^2$ $p<0.001$, Bayesian Beta $P(\text{beat control})$) + `proptest` suites | M1 | survey_1, survey_2 (#21, #32) |
| 5 | Split SQLite WAL Storage Engine (`core.db` + `events.db`) | `mmap_size=0`, `temp_store=FILE`, `auto_vacuum=INCREMENTAL`, `journal_size_limit=64MB`, integer dictionary normalization (`event_names`, `persons`, `groups`), Zstd `props_zstd` BLOB, 2 covering indexes (`idx_events_proj_type_ts`, `idx_events_proj_person_ts`), 16-byte raw UUID `event_dedup` (`#5356` fix), nightly 10k-row retention pruning (90d raw + permanent daily rollups) | M2 | survey_1 |
| 6 | Event Ingestion API & Bounded Async Batch Writer | `POST /api/v1/capture` & `/api/v1/batch` (JSON/gzip/zstd), bounded channel (`4,096` ev, `200ms`/`1k` batch flush, HTTP `429 Retry-After`), idempotent `(project_id, uuid)` dedup, clock-skew resolution, `$initial_*` auto-population, atomic pre-aggregated daily rollups | M2 | survey_1, ORIGINAL_REQUEST §1.1, §2 |
| 7 | Identity Resolution, Persons & B2B Groups | `persons` + `person_distinct_ids`, `$identify` / `$create_alias` merge semantics (refuses merging two `is_identified=true` persons with warning; PostHog illegal distinct_id blocklist), `$set` / `$set_once` patching, up to 5 B2B group types (`0..4`) via `$groups` & `$groupidentify`, experience continuity `hash_key_overrides` | M2 | survey_1, ORIGINAL_REQUEST §1.1 |
| 8 | Product Analytics Query Engine (`< 300ms`) | Overview, Trends, Acquisition (UTMs, referrers, landing pages), Multi-step Funnels (`ordered`/`strict`/`unordered`, conversion window, breakdowns, time-to-convert), Cohort Retention (`day`/`week`/`month`, `first_time`/`recurring`, rolling/fixed), Dynamic & Static Cohorts (`cohort_memberships`), Events/Persons/Groups cursor-paginated explorer APIs — oracle-tested via Rust `proptest` | M2 | survey_1, survey_2 (#30–31, #34) |
| 9 | Feature Flags & A/B Experiments API | Public `POST /api/v1/flags/evaluate` (`rat_pk_*`, single-actor, group/property overrides) + Admin CRUD (`/api/admin/flags`, `/api/admin/experiments`), `$feature_flag_called` exposure tracking, experiment conversion & continuous results with Frequentist/Bayesian significance & SRM | M2 | survey_1, ORIGINAL_REQUEST §1.3 |
| 10 | Generic Read-Only External PostgreSQL Data Warehouse Sync | Configurable per-project external PG sources (`tokio-postgres` + `rustls`, DSN encrypted with ChaCha20-Poly1305), `TRANSACTION READ ONLY` + `30s` statement timeout, streaming `FETCH 1000` incremental cursor (`updated_at`/`id`) & atomic staging-swap full sync into `wh_<source>_<table>` joinable with product events; verified against real `postgres:16-alpine` | M2 | survey_1, ORIGINAL_REQUEST §1.2 |
| 11 | Strict Auth & Public/Admin API Key Separation | Separate Axum routers & extractors isolating `rat_pk_*` (write-only ingest + single-actor flag eval + rate-limited) from `rat_sk_*` / `rat_mcp_*` / HttpOnly dashboard sessions; SHA-256 key hashing, Argon2id admin passwords, constant-time checks | M2 | survey_1, ORIGINAL_REQUEST §2 |
| 12 | Real Scale & Burst Benchmarks (`benches/`) | Seed 12M synthetic events (90d @ 4M/mo) + 500k persons + 5k groups (`< 3.0 GB` disk); sustain `>= 500–1,000 ev/s` reconnection bursts + concurrent dashboard queries verifying `< 150 MB` peak RSS, `< 50 ms` ingest P95, `< 300 ms` query P95 | M2 | survey_1, ORIGINAL_REQUEST §2, §5 |
| 13 | Core TS SDK (`@ratata/core`) + Oracles | Zero-dep TS core implementing all 15 methods (`init`, `capture`, `screen`, `identify`, `setPersonProperties`, `group`, `register`/`registerOnce`/`unregister`, `reset`, `flush`, `getFeatureFlag`, `getFeatureFlagPayload`, `isFeatureEnabled`, `onFeatureFlags`/`reloadFeatureFlags`, `startReplay`, `stopReplay`), Session Manager (30m idle / 24h cap), bounded offline queue (ack-by-entry-ID, backoff+jitter+`Retry-After`, offline pause), `identityEpoch` flag cache isolation (`#2623` fix), UUIDv7 + `sent_at` + `seq`, verified by `@tanstack/oracles` + `oracle-gaps` | M3 | survey_2 (#8–22) |
| 14 | Web SDK (`@ratata/web`) + Keepalive/Beacon Transport + Oracles | Lightweight `< 12 KB` gzipped core bundle, IndexedDB→localStorage→memory storage chain (resilient to `QuotaExceededError`/private mode), global `pendingKeepaliveBytes < 52,428` keepalive tracking, CORS-simple `text/plain` `sendBeacon` unload prioritizing events before replay & recursive halving, verified by `@tanstack/oracles` + `oracle-gaps` | M3 | survey_2 (#23–25) |
| 15 | Lazy Web Session Replay (`@ratata/web-replay` via `rrweb@2.4.1`) | Dynamically imported on `startReplay()`, wraps `@rrweb/record@2.4.1` with safe-by-default `maskAllInputs: true` (all 16 input types), `ratata-block`/`ratata-mask`/`[data-sensitive]` selectors, `slimDOMOptions: 'all'`, `recordCanvas: false`, `checkoutEveryNms: 300000` / `checkoutEveryNth: 500`, `flushBeforeIdentityReset` on `reset()`, compresses NDJSON chunks via `CompressionStream('gzip')`/`fflate` into binary `RTRP` (`capture_mode=2`) frames | M3 | survey_2 (#25–27) |
| 16 | Tigris/S3 Storage Client (`ratata-s3`) & Replay `.rpack` Pipeline | `BlobStore` trait (SigV4 S3/Tigris PUT/Range-GET/DELETE/Lifecycle XML + local FS + `InMemory`), `POST /api/v1/replay/ingest` (O(1) header + zip-bomb `<= 2MB` cap + CRC-32 + idempotent `(session_id, window_id, chunk_seq)`), NVMe staging in `/data/replay_staging/`, 5-min / 8-MB `.rpack` multi-session Zstd bundler -> 1 Tigris `PUT`, 7-day lifecycle TTL (Soft Delete OFF) + SQLite segment prune, authenticated `64 KB` Range-GET streaming proxy merging Tigris + live staging | M4 | survey_1, survey_2 (#27), survey_3 (#15) |
| 17 | Datasette-Hardened Read-Only SQL Console API | Dedicated `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only=1` pool attaching `events.db`, `set_authorizer` allowing ONLY `SELECT`/`READ`/`FUNCTION`/`RECURSIVE` & blocking writes/`ATTACH`/`PRAGMA`/secret tables (`api_keys`, `admin_users`, `admin_sessions`, `warehouse_sources`), `set_progress_handler(1000, 3s)`, `fetchmany(1001)` truncation, `ratata_json(props_zstd)` UDF + `events_v` view, bounded schema introspection (`LIMIT 100001`, 200ms) + Rust `proptest` security fuzzer | M4 | survey_1, survey_2 (#35) |
| 18 | MCP Server (`ratata-mcp`, Streamable HTTP + stdio) | Built on `rmcp = "3.16.0"`; mounted at `/mcp` (stateless Streamable HTTP, `rat_mcp_*`/`rat_sk_*` bearer auth) + `ratata mcp-stdio` CLI; exposes safe read-only tools for schema, SQL query (via Datasette guardrails), overview/trends/funnels/retention, flags/experiments, persons/groups, and replay listing | M4 | survey_1, ORIGINAL_REQUEST §1.5, §5 |
| 19 | Automated SQLite-to-Tigris Online Backups & Restore | Daily `core.db` `VACUUM INTO` -> Zstd -> 1 Tigris `PUT` (`backups/core/YYYY-MM-DD.db.zst`) + daily streaming previous-day `events.db` export (`backups/events/YYYY-MM-DD.rbin.zst`, 0 extra disk) + `ratata restore` CLI + manual backup trigger endpoint | M4 | survey_1, ORIGINAL_REQUEST §3.1, §5 |
| 20 | Server Health, Resource & Projected Cost Telemetry API | `/api/admin/health` exposing live process RSS (`sysinfo`) vs 256 MB/150 MB targets, `core.db`/`events.db`/WAL sizes vs 5 GB disk, ingest ev/s & queue depth, query p50/p95/p99 latency vs 300ms SLA, Tigris PUT/GET/storage bytes, backup status, and live projected monthly Fly.io + Tigris USD cost vs `< $5/mo` | M4 | survey_1, survey_2 (#36) |
| 21 | React Native / Expo SDK (`@ratata/react-native`) + Expo Go Fallback | Extends `@ratata/core` with pluggable `StorageAdapter` (custom MMKV → `expo-file-system` atomic `.tmp` → `AsyncStorage` → memory, 100ms debounce, 1k ev / 2 MB cap), optional NetInfo/`expo-network` + `AppState` lifecycle flushing, `useNavigationTracker` (React Navigation & Expo Router), `<RatataProvider>` + hooks, **zero-crash Expo Go graceful degradation** (`getReplayStatus()`), `<RatataMask>`/`<RatataUnmask>` (`nativeID` + `collapsable={false}`, no Paper interop, no `absoluteFillObject`), dual `expo-module.config.json` + RN `TurboModule` spec (`UnsafeObject` boxed params) + `@tanstack/oracles` + `oracle-gaps` | M5 | survey_3 (#1–6) |
| 22 | Native Android (Kotlin) Ultra-Efficient Replay Engine + Robolectric CI | Pure-core `RatataReplayCore` + Android API 24+ view/Compose extractor (`OnDrawListener`, reusable `NodePool[2]`, `<= 4 ms` main-thread walk budget, max 512 nodes/depth 32, zero `MediaCodec`/zero `PixelCopy`/zero `Bitmap`), P0/P1/P2 synchronous masking (`FLAG_SECURE`, passwords/sensitive `EditText`, `<RatataMask>` `nativeID`, `adjustPan` offset, zero password-length side-channel, fail-closed), `FixedWindowCallback` with `inert()`, `ActivityLifecycleCallbacks` rotation guard, `onTrimMemory`/battery/thermal/low-RAM throttling, 4 MB atomic cache spool, `try/catch(Throwable)` + 5-error circuit breaker — compiled & verified via Gradle JVM + Robolectric + `spec/rtrp-vectors/` on Linux CI | M5 | survey_3 (#7–9, #12, #17) |
| 23 | Native iOS (Swift) Ultra-Efficient Replay Engine | Pure-core `RatataReplayCore` + `CFRunLoopObserver` UIKit/RN (`RCTTextView`/`RCTParagraphComponentView`)/SwiftUI extractor (`<= 4 ms` budget, zero `drawHierarchy` stalls, zero 25MB Metal mirror), P0/P1/P2 synchronous masking (`isSecureTextEntry`, 23 `UITextContentType` sensitive types, `UIView.nativeID` avoiding `RCTRecursiveAccessibilityLabel` loop, no raw private Apple class literals), `ExtractedTouchData` with `ObjectIdentifier` `orphanedTouches` safety, `beginBackgroundTask` flush, `didReceiveMemoryWarningNotification`/thermal throttling, Expo Module & TurboModule `.mm`/`.podspec` | M5 | survey_3 (#10–12, #17) |
| 24 | TanStack Web Dashboard SPA (All 10 Product Views) | React `19.3.1` + Vite `8.4.4` + `@tanstack/react-router@1.171.0` + `@tanstack/react-query@5.108.9` + `@tanstack/react-table@9.3.3` (V9 `useTable` + `tableFeatures`) + `@tanstack/react-virtual@3.15.4` + `@tanstack/react-form@1.33.6` + `tailwindcss@4.3.5`: Login/Auth gate, Overview, Acquisition, Activation Funnels, Cohort Retention heatmap, A/B Experiments (stats + CI + SRM banner), Feature Flag Manager (rules/JSON payloads/kill switch), Events/Persons/Groups Explorer, Unified Session Replay Player, Read-Only SQL Console + Postgres Sync Manager, and Server Health / Cost Monitor + `@tanstack/oracles` tests for stats/player/formatters | M6 | survey_2 (#28–36) |
| 25 | Unified Web + Mobile Session Replay Player | Custom React + TanStack player unifying Web DOM (`@rrweb/replay@2.4.1` `Replayer` sandboxed iframe, `UNSAFE_replayCanvas: false`, guarded `< 2` events) AND Mobile `RTRP` HTML5 `<canvas>` wireframe renderer (O(log K) Keyframe seek `< 2 ms`, hatched privacy mask overlays + reason tooltips, 600 ms touch ripples & swipe trails, soft-keyboard overlay, element inspector) with shared scrubber, `0.5x–8x` speed, skip-inactivity, and clickable virtualized product-event timeline | M6 | survey_2 (#28), survey_3 (#16) |
| 26 | Single-Binary Embedded SPA, Multi-Stage Docker (256 MB Verified), Fly.io & Docs | Embed compiled `apps/dashboard/dist` into `ratata-server` via `rust-embed` (immutable `/assets/*` + SPA `index.html` fallback), multi-stage `Dockerfile` (`< 30–50 MB` image), `fly.toml`, `docker-compose.dev.yml`, complete integration & deploy docs (`docs/deploy-fly-tigris.md`, `docs/sdk-web.md`, `docs/sdk-react-native.md`, `docs/mcp-and-sql.md`), and end-to-end verification under **`docker run --memory=256m --memory-swap=256m`** confirming `memory.peak < 150 MiB` under load | M6 | survey_1, survey_2 (#29), ORIGINAL_REQUEST §2–3, §5 |

---

## Milestones

| # | Name | Scope | Dependencies | Status | Sub-orchestrator Conv ID |
|---|---|---|---|---|---|
| M1 | Foundation, Phase 0 Architecture, `ratata-core` & `RTRP` Protocol | Workspace configs, `docs/architecture.md`, `docs/protocol.md`, `crates/ratata-core`, `packages/replay-protocol`, `spec/rtrp-vectors/`, TanStack Oracles & ESLint setup, Rust `proptest` | none | DONE (5/5 UNANIMOUS PASS — `77/77` Rust, `1,011/1,011` TS, `3,858/3,858` `oracle-gaps`, `20/20` golden vectors, `50,277/50,277` fuzz/interop) | 166b06c9835de3fa24b8cad2270bd425 |
| M2 | Backend Core, SQLite Storage, Analytics, Flags, PG Sync & Scale Benchmarks | `crates/ratata-storage`, `crates/ratata-pgsync`, `crates/ratata-server` core APIs + auth, `benches/` (12M events + >=500–1,000 ev/s bursts, `< 150 MB` RSS, `< 300 ms` queries) | M1 | DONE (5/5 UNANIMOUS PASS across all 6 gates — `251/251` debug & `--release --locked`, 8/8 Auditor `CLEAN`, **7/7 genuine 12M SLAs GREEN**: `2.643 GB`, `1,000.0 ev/s`, `100.000%` dedup, `26.59 ms` ingest P95, `221.36 ms` query P95, `142.61 MiB` Peak `VmHWM`) | 65167cf42f78c98b2fc61c3d819415a6 |
| M3 | TypeScript Core SDK, Web SDK & Lazy Web Session Replay | `packages/sdk-core`, `packages/sdk-web` (+ lazy `rrweb@2.4.1` `RTRP` replay), full `@tanstack/oracles` + `oracle-gaps` verification | M1 | DONE (5/5 UNANIMOUS PASS Wave 10 — `4,564/4,564` `oracle-gaps` `0` gaps [`24/24` files], `407+248` tests, `166/166` `dist/` SHA-256 `ZERO_DIFF`, `6/6` Vite `8.4.4` shapes `< 12,288 B` [`dist/index.js = 12,004 B`, `full15 = 12,149 B`, `0` replay leaks], `20/20` golden vectors, `107`-canary privacy `0` viol) | 71355edadae36a09729f1e150564264f |
| M4 | Replay Storage (Tigris `.rpack`), Read-Only SQL Console, MCP Server & Ops | `crates/ratata-s3`, replay ingest/compaction/Range-GET proxy, Datasette-hardened SQL Console, `crates/ratata-mcp`, SQLite-to-Tigris backups, `/api/admin/health` cost telemetry | M2 | DONE (5/5 UNANIMOUS PASS Wave 4 — `351/351` debug, `97+23+86` `--release --locked -j 2`, `0` clippy/fmt warnings, Auditor `CLEAN`, live 8×–16× burst Peak `VmHWM = 107.88 MiB < 150 MiB`, `ulimit -n 1024` `80/80` `0 EMFILE`, `0` TOCTOU aborts, `187/187` RTRP torture, `766/766` live SQL/MCP security probes) | 378aca942f2a1aa3a94b2241e18360fe |
| M5 | React Native / Expo SDK & Native Android (Kotlin) + iOS (Swift) Replay | `packages/sdk-react-native`, Expo Go graceful fallback, `<RatataMask>`, Android Kotlin `RatataReplayCore` + Robolectric CI, iOS Swift `RatataReplayCore` + UIKit/SwiftUI/TurboModule, `@tanstack/oracles` + golden vectors | M1, M3 | DONE (5/5 UNANIMOUS PASS Wave 3 — `314/314` TS tests, `310/310` oracles, `2,813/2,813` `oracle-gaps` `0/0/0`, `130/130 ZERO_DIFF`, `117/117` Android Gradle+Robolectric `0` warn + AAR `minSdk=24`/`0` Expo, `42/42` iOS Swift `6.0.3` `0` warn, `336/336` Kotlin↔Swift parity, `139/139` PII parity, `20/20` golden vectors, `1,666/1,666` M1/M3 zero-regression) | ca98f42c031bcb0c5eaac90546ba53c8 |
| M6 | TanStack Web Dashboard, Unified Replay Player, Single-Binary Docker (256 MB) & Docs | `apps/dashboard` (all 10 views + Web/Mobile player), `rust-embed` into `ratata-server`, multi-stage `Dockerfile` tested under `--memory=256m --memory-swap=256m`, `fly.toml`, `docs/` | M3, M4, M5 | DONE (5/5 UNANIMOUS PASS across M6-A, M6-B, M6-C & Integrated Final Gate — `2,468/2,468` TS tests, `2,338/2,338` oracles, `2,758/2,758` dashboard `oracle-gaps` `0` gaps, `357/357` Rust tests, `0` lint/clippy/fmt warnings, `19/19` deterministic embedded SPA assets, `ratata:e2e` `55.54 MB` / `20.9 MB` OCI non-root, live 256 MB stress `12,904 ev/s` `66.96 MiB` peak `< 150 MiB`, `$2.94/mo`, real headless Chrome replay `0` XSS, `O(log K)` seek `p95=0.0383 ms`, `159/159` security torture, 100% DR restore parity, 4 guides verified) | 9f391c07ff85981b1f4afeede6256c30 |
| M7 | Final Milestone: E2E Pass (Tiers 1–4) + Tier 5 Adversarial Hardening | Phase 1: Sequential Tiers 1→2→3→4 E2E pass after `TEST_READY.md`; Phase 2: Tier 5 white-box adversarial coverage hardening (Challenger-initiated loop) | M6, E2E Track | IN_PROGRESS (`sub_orch_m7` dispatched: Phase 1 sequential `M7-T1 -> M7-T2 -> M7-T3 -> M7-T4` across all `158` E2E tests + `99` self-tests -> Phase 2 Tier 5 white-box adversarial Challenger-initiated hardening -> Whole-Project 5/5 Final Gate) | 7a3fa3bedcecacd3b1b3c0c0fdf57ae1 |
| E2E | E2E Testing Track (Parallel) | Opaque-box requirement-driven E2E harness & Tiers 1–4 test suite (`tests/e2e/`, `TEST_INFRA.md` -> `TEST_READY.md`) covering all 26 Feature Inventory items | PROJECT.md | DONE (158 E2E tests, 99/99 self-tests, `TEST_READY.md` published) | 56cc8b725eec0c64b98eed0d1298cfa1 |

---

## Interface Contracts

### 1. Authentication & Key Separation (`ratata-server`)
- **Public Write / Flag Eval Endpoints (`/api/v1/*`)**: Require project public key `rat_pk_<hex>` via `X-Ratata-Api-Key` header, `Authorization: Bearer rat_pk_...`, JSON body `api_key`, or query `?api_key=...` (for `sendBeacon` unload). **Cannot** read analytics, list persons/replays, run SQL, or mutate flags/config (returns `401`/`403`).
- **Admin / Dashboard Endpoints (`/api/admin/*`)**: Require admin secret key `rat_sk_<hex>` (`Authorization: Bearer rat_sk_...`) OR signed `HttpOnly; SameSite=Lax` session cookie obtained via `POST /api/auth/login` (initial bootstrap via env `RATATA_ADMIN_EMAIL`/`RATATA_ADMIN_PASSWORD` or `POST /api/auth/setup` when zero admin users exist).
- **MCP Endpoint (`/mcp`)**: Requires `Authorization: Bearer rat_mcp_<hex>` or `rat_sk_<hex>`. Always strictly read-only.
- **Health Probe**: `GET /healthz` (unauthenticated lightweight liveness `{ "status": "ok" }` for Fly.io); detailed metrics & cost telemetry ONLY on authenticated `GET /api/admin/health`.

### 2. Public Ingestion & Flags HTTP Contract (`/api/v1/*`)
- **`POST /api/v1/capture`** & **`POST /api/v1/batch`** (supports `Content-Encoding: gzip | zstd`, `Content-Type: application/json | text/plain`):
  - Request body:
    ```json
    {
      "api_key": "rat_pk_...",
      "sent_at": "2026-12-21T04:00:00.000Z",
      "batch": [
        {
          "uuid": "01941234-5678-7abc-8def-0123456789ab",
          "event": "$pageview",
          "distinct_id": "user_123",
          "timestamp": "2026-12-21T03:59:58.000Z",
          "seq": 42,
          "properties": {
            "$session_id": "01941234-0000-7000-8000-000000000001",
            "$window_id": "01941234-0000-7000-8000-000000000002",
            "$groups": { "company": "acme" },
            "$set": { "plan": "pro" },
            "$set_once": { "signup_source": "organic" }
          }
        }
      ]
    }
    ```
  - Responses: `202 Accepted` `{ "accepted": N, "deduplicated": M, "warnings": [...] }`; `400` malformed; `401` invalid key; `413` body > 4 MB; `429` backpressure with `Retry-After` header.
- **`POST /api/v1/flags/evaluate`**:
  - Request: `{ "api_key"?: "...", "distinct_id": "...", "anon_distinct_id"?: "...", "groups"?: { "company": "acme" }, "person_properties"?: {}, "group_properties"?: { "company": {} }, "only_evaluate_flags"?: [...] }`
  - Response `200`: `{ "flags": { "flag_a": true, "exp_b": "variant_1" }, "payloads": { "exp_b": { "color": "blue" } }, "errors_while_computing_flags": false, "request_id": "..." }`
- **`POST /api/v1/replay/ingest`**:
  - `Content-Type: application/vnd.ratata.rtrp+bin` (or `application/octet-stream`, or `text/plain` raw binary for browser unload beacon with `?api_key=...`).
  - Headers: `X-Ratata-Api-Key: rat_pk_...`, optional `Idempotency-Key: <session_id>:<window_id>:<chunk_seq>`.
  - Body: Raw binary **`RTRP` v1** chunk (`compressed_len <= 524,288`, `uncompressed_len <= 2,097,152`).
  - Responses: `202 Accepted` `{ "session_id": "...", "chunk_seq": N, "deduplicated": false }`; `400` invalid magic/version/CRC; `413` zip-bomb / cap exceeded.

### 3. Unified `RTRP` v1 Binary Wire Protocol Contract
Little-endian integers, unsigned LEB128 (`uvarint`), ZigZag signed LEB128 (`svarint`):
- **Prefix (6 bytes)**: `magic[4] = "RTRP"` (`0x52 0x54 0x52 0x50`), `version: u8 = 1`, `flags: u8` (`bits 1:0 compression` [0=none, 1=zstd, 2=deflate-raw, 3=gzip], `bits 3:2 capture_mode` [0=mobile_wireframe, 1=mobile_wireframe_tiles, 2=web_rrweb_ndjson], `bit 4 has_crc32`, `bit 5 is_final`, `bit 6 has_full_snapshot`, `bit 7 reserved=0`).
- **Uncompressed O(1) Header**: `header_len: u16 LE`, `session_id: [u8; 16]` (raw UUIDv7), `window_id: [u8; 16]` (raw UUIDv7 or zeros), `chunk_seq: u32 LE`, `base_ts_ms: u64 LE`, `end_ts_ms: u64 LE`, `platform: u8` (`1=android, 2=ios, 3=web, 4=rn_android, 5=rn_ios`), `viewport_w: u16 LE`, `viewport_h: u16 LE`, `density_x100: u16 LE`, `orientation: u8` (`0..3`), `sdk_ver_len: u8 + utf8[<=32]`, `uncompressed_len: u32 LE` (`<= 2,097,152`), `compressed_len: u32 LE` (`<= 524,288`).
- **Compressed Payload (`compressed_len` bytes)**:
  - For `capture_mode = 2` (`web_rrweb_ndjson`): decompressed bytes are UTF-8 NDJSON lines of `@rrweb/types` `eventWithTime` JSON objects.
  - For `capture_mode = 0 | 1` (`mobile_wireframe` / `mobile_wireframe_tiles`): decompressed bytes are sequential records `[type: u8][delta_ts_ms: uvarint][payload_len: uvarint][payload[payload_len]]` covering types `0x00 SessionMeta`, `0x01 Keyframe`, `0x02 DeltaFrame`, `0x03 TouchEvent`, `0x04 ScrollEvent`, `0x05 NavigationEvent`, `0x06 ViewportEvent`, `0x07 MaskRegion`, `0x08 DirtyTileFrame`, `0x09 LifecycleEvent`, `0x0A CustomMarker`, `0x0F StringTableAppend`. Unknown record types MUST be skipped by `payload_len`. Hard invariant: if `WireframeNode.flags.masked == 1`, `has_text` MUST be `0`.
- **Optional Trailer (4 bytes when `flags.has_crc32 == 1`)**: `crc32: u32 LE` (IEEE CRC-32 over prefix + header + compressed payload).
- **`.rpack` Multi-Session Tigris Bundle**: Concatenated per-session Zstd-compressed `RTRP` chunk streams stored at `replays/{project_id}/{YYYY}/{MM}/{DD}/{ulid}.rpack` with SQLite index `replay_segments(project_id, session_id, window_id, chunk_seq, object_key, byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode, has_full_snapshot, expires_at_ms)` enabling exact `Range: bytes=offset-(offset+len-1)` playback.

### 4. Admin, Analytics, SQL Console, Warehouse, Replay & Health HTTP Contract (`/api/admin/*`)
- **Projects & Keys**: `GET/POST /api/admin/projects`, `GET/POST /api/admin/projects/:pid/keys`, `DELETE /api/admin/projects/:pid/keys/:kid`
- **Analytics (canonical under `/analytics/*`, plus `/funnels` & `/retention` aliases mounted by M2)**:
  - `GET /api/admin/projects/:pid/analytics/overview`
  - `GET /api/admin/projects/:pid/analytics/trends`
  - `GET /api/admin/projects/:pid/analytics/acquisition`
  - `POST /api/admin/projects/:pid/analytics/funnels` *(alias: `POST /api/admin/projects/:pid/funnels`)*
  - `POST /api/admin/projects/:pid/analytics/retention` *(alias: `POST /api/admin/projects/:pid/retention`)*
  - `GET/POST /api/admin/projects/:pid/cohorts`, `DELETE /api/admin/projects/:pid/cohorts/:cid`
- **Explorer**:
  - `GET /api/admin/projects/:pid/events`
  - `GET /api/admin/projects/:pid/persons`, `GET /api/admin/projects/:pid/persons/:person_id`
  - `GET /api/admin/projects/:pid/groups`
- **Feature Flags & Experiments**:
  - `GET/POST /api/admin/projects/:pid/flags`, `PATCH/DELETE /api/admin/projects/:pid/flags/:flag_key`
  - `GET/POST /api/admin/projects/:pid/experiments`, `PATCH/DELETE /api/admin/projects/:pid/experiments/:eid`, `GET /api/admin/projects/:pid/experiments/:eid/results`
- **Data Warehouse PG Sync**:
  - `GET/POST /api/admin/projects/:pid/warehouse/sources`, `PATCH/DELETE /api/admin/projects/:pid/warehouse/sources/:sid`
  - `POST /api/admin/projects/:pid/warehouse/sources/:sid/sync`
  - `GET /api/admin/projects/:pid/warehouse/tables`
- **Session Replays**:
  - `GET /api/admin/projects/:pid/replays`
  - `GET /api/admin/projects/:pid/replays/:session_id/meta`
  - `GET /api/admin/projects/:pid/replays/:session_id/stream` (binary stream of ordered `RTRP` chunks)
  - `GET /api/admin/projects/:pid/replays/:session_id/events` (synced product-event timeline)
- **Read-Only SQL Console**:
  - `POST /api/admin/projects/:pid/sql/query` (`{ "sql": "...", "params"?: [...], "limit"?: 1000 }` -> `{ "columns": [...], "rows": [...], "truncated": bool, "elapsed_ms": u64 }`)
  - `GET /api/admin/projects/:pid/sql/schema`
- **Backups & Health**:
  - `POST /api/admin/backups/run`, `GET /api/admin/backups`
  - `GET /api/admin/health` (RSS, disk, WAL, ingest ev/s, queue depth, query latencies, Tigris PUT/GET/bytes, projected monthly USD cost)

### 5. TypeScript SDK Public API Contract (`@ratata/core`, `@ratata/web`, `@ratata/react-native`)
All 15 required methods identically named across Web & RN:
- `init(apiKey, config?)`
- `capture(event, properties?, options?)`
- `screen(name, properties?, options?)`
- `identify(distinctId, setProps?, setOnceProps?)`
- `setPersonProperties(setProps?, setOnceProps?)`
- `group(groupType, groupKey, groupProperties?)`
- `register(properties)` (plus `registerOnce`, `unregister`)
- `reset(options?)`
- `flush(): Promise<void>`
- `getFeatureFlag(key, options?): boolean | string | undefined`
- `getFeatureFlagPayload(key, defaultValue?): JsonValue | undefined`
- `isFeatureEnabled(key, options?): boolean | undefined`
- `onFeatureFlags(callback): () => void`
- `startReplay(options?)`
- `stopReplay()` (plus `isReplayActive()` / `getReplayStatus()`)

### 6. MCP Server Tools Contract (`ratata-mcp`)
Transports: Streamable HTTP at `POST/GET/DELETE /mcp` (authenticated via `rat_mcp_*` or `rat_sk_*`) AND stdio via `ratata mcp-stdio --data-dir <dir> --project <id>`.
Read-only tools:
- `list_tables_and_schema` — returns SQLite analytics + synced `wh_*` warehouse tables & columns (excludes secret auth/credential tables)
- `run_readonly_sql` — executes Datasette-hardened read-only SQL (authorizer + 3s progress timeout + 1,000-row cap)
- `get_analytics_overview` — DAU/WAU/MAU, top events, retention summary
- `run_funnel_query` — computes conversion funnel for given steps & window
- `list_feature_flags` & `get_experiment_results` — inspects flags and A/B statistical significance + SRM status
- `list_sessions` & `get_server_health` — inspects replay sessions and server RSS/disk/cost telemetry

### 7. E2E Testing Entry Points (For Parallel E2E Testing Track)
- **Server Binary**: `target/release/ratata-server` (or `cargo run --release -p ratata-server -- serve`) configured via env: `RATATA_BIND`, `RATATA_DATA_DIR`, `RATATA_ADMIN_EMAIL`, `RATATA_ADMIN_PASSWORD`, `RATATA_ENCRYPTION_KEY`, `RATATA_S3_ENDPOINT`, `RATATA_S3_BUCKET`, `RATATA_S3_ACCESS_KEY`, `RATATA_S3_SECRET_KEY` (supports local FS or in-memory/S3 mock endpoint for deterministic offline E2E runs).
- **Docker Container**: `docker build -t ratata:e2e .` run under `--memory=256m --memory-swap=256m`.
- **CLI Modes**: `ratata-server serve`, `ratata-server mcp-stdio`, `ratata-server restore`, `ratata-server backup-now`.
- **SDK Packages**: `packages/sdk-core`, `packages/sdk-web`, `packages/sdk-react-native`, `packages/replay-protocol` tested against live `ratata-server` HTTP endpoints.
- **External Postgres Integration**: Docker `postgres:16-alpine` container synced into `wh_*` tables and queried via Analytics + SQL Console + MCP.
