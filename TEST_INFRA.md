# Ratata E2E Test Infrastructure Specification (`TEST_INFRA.md`)

> **Opaque-Box, Requirement-Driven End-to-End Verification Specification for Ratata**
> Single Rust + Axum + SQLite + Tigris binary (`< US$5/mo` on Fly.io in `256 MB RAM`) providing Product Analytics, External PostgreSQL Data Warehouse Sync, Feature Flags & A/B Experiments, Web + Mobile Session Replay (`RTRP` v1 + `.rpack`), TanStack Web Dashboard SPA, Datasette-Hardened Read-Only SQL Console, and MCP Server (Streamable HTTP + stdio).

---

## 1. Test Philosophy

1. **Requirement-Driven & Strictly Opaque-Box**:
   - Every test case is authored directly from `ORIGINAL_REQUEST.md` and `PROJECT.md § Interface Contracts (§ 1–§ 7)` — HTTP endpoints (`/api/v1/*`, `/api/auth/*`, `/api/admin/*`, `/healthz`, `/mcp`), auth key prefixes (`rat_pk_*`, `rat_sk_*`, `rat_mcp_*`, HttpOnly session cookies), binary wire framing (`RTRP` v1 and `.rpack`), CLI subcommands (`serve`, `mcp-stdio`, `backup-now`, `restore`), public SDK methods (15 required methods across `@ratata/core`, `@ratata/web`, `@ratata/react-native`), MCP tool schemas, and container hardware limits (`256 MB` RAM / `0` swap).
   - Tests **NEVER** import internal Rust crates, private TypeScript source modules, or private SQLite internal DDL outside explicitly documented read-only views/tables (`events_v`, `wh_*`).
2. **Zero Implementation Mirroring**:
   - Feature Areas (`FA-01` through `FA-13`) represent user-facing product capabilities rather than internal Rust crate or package boundaries.
3. **Real System Under Test (SUT)**:
   - `ratata-server` executes as a real compiled binary (`target/release/ratata-server` or `--binary` / `--base-url`) or inside a real Docker image (`ratata:e2e`) constrained by `--memory=256m --memory-swap=256m`.
   - External PostgreSQL Warehouse Sync runs against a real ephemeral `postgres:16-alpine` Docker container (`pg-docker.ts`) with a genuine read-only PostgreSQL role.
   - Only external cloud object storage (Tigris/S3) is hosted locally via a built-in zero-dependency HTTP S3/Tigris mock (`s3-mock.ts`) implementing SigV4 validation/verification, RFC 9110 `Range` requests, Lifecycle XML, ListObjectsV1/V2, Multipart Upload, exact Class A/B/bytes telemetry, and fault injection.
4. **Progressive Testability Without False Greens**:
   - Every test declares explicit `TestRequirements` (`requiresServer`, `requiresDocker`, `requiresPostgres`, `requiresS3Mock`, `requiresSdkBuild`, `requiresDashboardDist`, `isolatedServer`).
   - Teams can inspect, filter, and run subsets progressively (`--list`, `--tier`, `--filter`, `--base-url`) as milestones land, **but live execution STRICTLY FAILS (exit code `1`, NEVER auto-passes or silently skips)** whenever any selected test's SUT binary, external server, Docker image, PostgreSQL daemon, or compiled SDK package is unavailable.
5. **Deterministic Isolation & Zero-Leak Teardown**:
   - Each managed server receives an ephemeral free port on `127.0.0.1`, a fresh `mkdtemp` `RATATA_DATA_DIR`, sanitized environment variables (all inherited host `RATATA_*` stripped), a per-test `AbortSignal` timeout, and guaranteed LIFO teardown (`SIGTERM` -> `SIGKILL`, `docker rm -f -v`, `closeAllConnections()`, `rm -rf`) even on assertion failure, timeout, or `SIGINT`/`SIGTERM`.
   - If a test body passes but a registered cleanup hook throws, the runner marks the test `error` (`CLEANUP_FAILED`) so resource leaks are never masked.

---

## 2. Complete Requirement Feature Inventory (`N = 13` Feature Areas -> All 26 `PROJECT.md` Features)

Every single item (`#1`..`#26`) in `PROJECT.md § Feature Inventory` and every requirement in `ORIGINAL_REQUEST.md` is mapped below with **zero unassigned features**:

| ID | Requirement Feature Area | Mapped `PROJECT.md` Features | Core Opaque-Box Contracts Verified | Tier 1 Min | Tier 2 Min |
|---|---|---|---|---|---|
| `FA-01` | Event Ingestion, Batching, Compression & Idempotency | `#4` (clock-skew), `#5` (dedup), `#6` (capture/batch/429) | `POST /api/v1/capture` & `/batch` (JSON, `gzip`, `zstd`, `text/plain`), all 4 public key placements (`X-Ratata-Api-Key`, `Bearer`, body `api_key`, `?api_key=`), `(project_id, uuid)` idempotent dedup, PostHog clock-skew correction w/ 5s transit deadband & `seq`, `$initial_*`, `413` (>4 MB), `429 Retry-After` | `>= 5` | `>= 5` |
| `FA-02` | Identity Resolution, Persons, Aliases & Session Lifecycle | `#7` (persons, `$identify`, `$create_alias`, `$set`, `$set_once`, illegal IDs, merge guard) | Anonymous -> identified person merges, refusal to merge two already `is_identified=true` persons with warning, PostHog illegal `distinct_id` blocklist, `$set` overwrite vs `$set_once` immutability, `$session_id` boundaries | `>= 5` | `>= 5` |
| `FA-03` | B2B Multi-Tenant Groups & Group Identification | `#7` (`$groups`, `$groupidentify`, up to 5 group types `0..4`) | Multi-tenant `$groups` attachment on events, `$groupidentify` group properties, `/api/admin/projects/:pid/groups` explorer & group-level analytics, 5-group-type cap enforcement, cross-project isolation | `>= 5` | `>= 5` |
| `FA-04` | Product Analytics Queries & Explorer | `#8` (Overview, Trends, Acquisition, Funnels, Retention, Cohorts, Explorer), `#12` (`< 300 ms` query SLA) | Overview (DAU/WAU/MAU), Trends, Acquisition (UTMs/referrers/landing pages), Funnels (`ordered`/`strict`/`unordered`, conversion window, breakdowns, time-to-convert), Cohort Retention (`day`/`week`/`month`, `first_time`/`recurring`, rolling/fixed), Dynamic & Static Cohorts, cursor-paginated Events/Persons/Groups Explorer, `< 300 ms` latency SLA | `>= 5` | `>= 5` |
| `FA-05` | Feature Flags Evaluation, Targeting, Payloads & Management | `#4` (SHA-1 `LONG_SCALE` bucketing, property ops, 10k regex ReDoS cap), `#9` (flag eval & Admin CRUD) | `POST /api/v1/flags/evaluate`, deterministic rollout & multivariate bucketing, JSON payloads, person/group property targeting & overrides, experience continuity (`hash_key_overrides`) across `$identify`, regex ReDoS cap protection, Admin CRUD & kill switch | `>= 5` | `>= 5` |
| `FA-06` | A/B Experiments, Exposure Tracking & Statistical Significance | `#4` (two-proportion z-test, Newcombe-Wilson 95% CI, Welch's t-test, chi-square omnibus + Holm-Bonferroni, SRM, Bayesian Beta), `#9` (Experiments API) | `$feature_flag_called` exposure deduplication, Admin Experiment CRUD + `GET .../experiments/:id/results`, exact Frequentist & Bayesian statistical invariants, mandatory Sample Ratio Mismatch (SRM `p < 0.001`) detection | `>= 5` | `>= 5` |
| `FA-07` | External PostgreSQL Data Warehouse Read-Only Sync | `#10` (encrypted DSN, `TRANSACTION READ ONLY`, 30s timeout, streaming incremental cursor & atomic staging-swap full sync) | Real `postgres:16-alpine` tables (`customers`, `orders`, `subscriptions`) & views (`active_mrr_view`) synced into `wh_<source>_<table>`, incremental cursor updates, atomic full-sync swap, zero writes to external PG, joins with `events_v` | `>= 5` | `>= 5` |
| `FA-08` | Client SDKs (`@ratata/core`, `@ratata/web`, `@ratata/react-native`) Offline-First & Expo Go Fallback | `#2` (TS workspace/SDK builds), `#13` (15 core methods, offline queue, `identityEpoch`), `#14` (keepalive/beacon/storage chain), `#21` (RN/Expo offline, Expo Go graceful degradation, `<RatataMask>`) | All 15 public SDK methods against live `ratata-server`, offline queue persistence & idempotent retry/dedup, `identityEpoch` flag race isolation across `reset()`/`identify()`, `text/plain` `sendBeacon` unload & 64 KiB keepalive budget, zero-crash Expo Go degradation (`getReplayStatus().available === false`), `<RatataMask>` `collapsable={false}` + `nativeID` props | `>= 5` | `>= 5` |
| `FA-09` | Session Replay (`RTRP` v1 Codec, Ingest, `.rpack` Compaction, Range-GET & Privacy Masking) | `#3` (`RTRP` v1 wire spec), `#15` (Web `rrweb`->RTRP), `#16` (Tigris `.rpack` + Range-GET + 7d TTL), `#21` (`<RatataMask>`), `#22`/`#23` (Android/iOS wireframe privacy & zero base64-in-JSON), `#25` (playback streaming + timeline sync) | `POST /api/v1/replay/ingest`, O(1) header/CRC-32/zip-bomb (`<= 512 KiB` compressed / `<= 2 MiB` uncompressed), deceptive zip-bomb streaming cap, idempotent `(session_id, window_id, chunk_seq)`, multi-session `.rpack` single-PUT compaction to S3 mock, 7-day lifecycle XML, authenticated `Range: bytes=...` playback + live staging merge, `WireframeNode` `masked=1 => has_text=0`, zero base64 images in JSON, zero-leak multi-encoding byte scans, password-length invariance | `>= 5` | `>= 5` |
| `FA-10` | Read-Only SQL Console (Datasette-Hardened Security & Introspection) | `#17` (read-only pool, `set_authorizer`, secret-table blocking, 3s progress timeout, 1,000-row cap, `events_v` & `ratata_json`) | `POST /api/admin/projects/:pid/sql/query` & `GET .../sql/schema`, parameterized `SELECT`/`WITH`/`EXPLAIN`, `ratata_json(props_zstd)` & `events_v`, hard blocking of DDL/DML/CTE writes/`ATTACH`/`PRAGMA`/secret tables (`api_keys`, `admin_users`, `admin_sessions`, `warehouse_sources`), 3s progress timeout, `truncated: true` above 1,000 rows | `>= 5` | `>= 5` |
| `FA-11` | MCP Server (Streamable HTTP `/mcp` & `mcp-stdio` Agent Access) | `#18` (`rmcp` Streamable HTTP + `ratata-server mcp-stdio` + all 8 read-only tools) | Authenticated `/mcp` (`Bearer rat_mcp_*` / `rat_sk_*`, ProtocolVersion `2025-11-25`, JSON + SSE `text/event-stream`) AND `ratata-server mcp-stdio --data-dir <dir> --project <id>`, `tools/list`, all 8 read-only tools (`list_tables_and_schema`, `run_readonly_sql`, `get_analytics_overview`, `run_funnel_query`, `list_feature_flags`, `get_experiment_results`, `list_sessions`, `get_server_health`), strict read-only & auth refusal | `>= 5` | `>= 5` |
| `FA-12` | Auth Key Separation & Embedded TanStack Dashboard SPA | `#11` (strict public/admin/MCP router isolation, Argon2id/SHA-256), `#24` (10 dashboard views), `#25` (unified player routes), `#26` (embedded SPA via `rust-embed`) | `rat_pk_*` rejected (`401`/`403`) on `/api/admin/*` and `/mcp`, `rat_mcp_*` rejected on admin mutations, `POST /api/auth/setup` (zero admins only) & `POST /api/auth/login` (`HttpOnly; SameSite=Lax`), unauthenticated `GET /healthz`, embedded SPA `GET /`, immutable `/assets/*`, deep client-side route fallback to `index.html` | `>= 5` | `>= 5` |
| `FA-13` | Operations, Backups/Restore, Retention Pruning, Health/Cost Telemetry & 256 MB Docker Limit | `#1` (`< $5/mo` cost model), `#5` (90d retention pruning), `#12` (400–1,000 ev/s bursts & `< 150 MB` RSS), `#19` (Tigris backups & `restore`), `#20` (`/api/admin/health`), `#26` (`Dockerfile` under `--memory=256m --memory-swap=256m`) | `GET /api/admin/health` (RSS, DB/WAL sizes, ingest/query latency, Tigris PUT/GET/bytes, projected monthly USD `< $5/mo`), `POST /api/admin/backups/run` + CLI `backup-now` + wipe + `restore`, retention pruning preserving rollups, Docker `--memory=256m --memory-swap=256m` sustained burst (`memory.peak < 150 MiB`, zero OOM kills) | `>= 5` | `>= 5` |

### Intentional Out-of-Scope Exclusions (`ORIGINAL_REQUEST.md § 1`)
The following capabilities are intentionally excluded from Ratata to preserve the `< US$5/mo` and `256 MB RAM` envelope and are NOT expected or tested as features:
- In-app surveys
- Product tours
- Support/chat widgets
- DOM-injected toolbars
- No-code visual experiment editors
- Full error tracking with source-map symbolication

---

## 3. Test Architecture & CLI Contract

### 3.1 Isolated Directory Layout (`tests/e2e/`)
`tests/e2e/` is 100% self-contained and isolated from the root Rust/pnpm workspace. Dependencies are installed strictly inside `tests/e2e/` via `npm install --no-workspaces` (producing local `tests/e2e/package-lock.json` and `tests/e2e/node_modules/` with zero changes to root `Cargo.toml`, `package.json`, `pnpm-workspace.yaml`, or `pnpm-lock.yaml`).

```text
tests/e2e/
├── package.json              # Standalone Node 22 ESM package (typescript@5.9.3, eslint@10.17.0, vitest@5.1.2, fzstd@0.1.1)
├── package-lock.json         # Strictly local lockfile
├── tsconfig.json             # Standalone strict TS 5.9.3 config (NodeNext + verbatimModuleSyntax)
├── eslint.config.mjs         # ESLint 10 flat config (strict no-explicit-any, no-floating-promises)
├── vitest.config.ts          # Vitest configuration for deterministic self-test suites
└── src/
    ├── cli.ts                # CLI flag parser, --list / --json output, >64 KiB pipe-drained stdout/stderr + EPIPE guard, exit codes (0/1/2)
    ├── registry.ts           # Central 4-tier test registry (158 tests) & structural validator
    ├── tiers/
    │   ├── types.ts          # Strongly typed contracts (TierNumber, FeatureAreaId, TestContext, SuiteSummary)
    │   ├── helpers.ts        # Shared opaque-box HTTP, analytics, SQL, MCP & UTC time assertion helpers
    │   ├── tier1/            # [E2E-2] 68 isolated happy-path feature tests across FA-01..FA-13 (fa01..fa13 + index.ts)
    │   ├── tier2/            # [E2E-3] 67 boundary, corner & negative security tests across FA-01..FA-13 (fa01..fa13 + index.ts)
    │   ├── tier3/            # [E2E-4] 16 cross-feature pairwise interaction tests (T3-01..T3-16: shared, analytics-identity, flags-experiments-warehouse, replay-mcp-ops, index)
    │   └── tier4/            # [E2E-4] 7 real-world end-to-end application workloads (t4-01..t4-07 + index.ts)
    ├── harness/
    │   ├── assertions.ts     # Opaque-box HTTP, JSON shape, statistical tolerance, SLA & multi-encoding zero-leak scans
    │   ├── http-client.ts    # Typed fetch client (4 public key transports, gzip/zstd/text/plain/RTRP, CookieJar, admin APIs)
    │   ├── server.ts         # Ephemeral-port ratata-server launcher, mkdtemp dataDir, /healthz race, CLI runner, SIGTERM->SIGKILL
    │   ├── s3-mock.ts        # Built-in zero-dep S3/Tigris HTTP mock (SigV4, Range 206/416, Lifecycle XML, Multipart, telemetry, faults)
    │   ├── rtrp.ts           # Byte-exact RTRP v1 codec, all 12 mobile records, Web NDJSON, adversarial zip-bombs, .rpack & privacy scanner
    │   ├── pg-docker.ts      # Ephemeral postgres:16-alpine container manager with RO role & realistic seeded schema
    │   ├── docker-256m.ts    # Strict --memory=256m --memory-swap=256m container runner with distroless-safe host cgroup v2 metrics
    │   ├── mcp-client.ts     # Unified Streamable HTTP (JSON + SSE) & Stdio MCP JSON-RPC 2.0 client (2025-11-25)
    │   ├── sdk-bridge.ts     # Opaque-box workspace SDK loader (fail-loud), 15-method contract verifier, live Browser & RN/Expo Go mocks
    │   ├── signal-cleanup.ts # Shared idempotent SIGINT/SIGTERM/exit sync resource cleanup coordinator
    │   └── runner.ts         # Deterministic tier/regex runner, per-test timeout, LIFO teardown, diagnostics & JSON summary
    └── self-test/            # Deterministic Vitest self-tests (8 files, 99 tests) verifying harness & full suite integrity without needing ratata-server
        ├── harness.self.test.ts
        ├── s3-mock.self.test.ts
        ├── rtrp.self.test.ts
        ├── mcp-client.self.test.ts
        ├── docker-pg.self.test.ts
        ├── tier1-contract.self.test.ts
        ├── tier2-contract.self.test.ts
        └── suite-integrity.self.test.ts
```

### 3.2 CLI Invocation & Flags
```bash
# Run from repo root:
npm --prefix tests/e2e run e2e -- [options]

# Or from tests/e2e/:
npm run e2e -- [options]
```

| Flag | Values / Default | Semantics |
|---|---|---|
| `--tier <val>` | `1 \| 2 \| 3 \| 4 \| all` (default: `all`) | Filters tests to a single tier or all tiers (supports `--tier 1` and `--tier=1`). |
| `--filter <regex>` | Case-insensitive regex (optional) | Matches against test `id`, `name`, `featureArea`, `featureAreas`, and `tags`. |
| `--list` | boolean (default: `false`) | Lists selected tests (human table or `--json`) and exits `0` without launching SUT. |
| `--json` | boolean (default: `false`) | Emits strictly parseable JSON (`SuiteSummary` or list payload) to `stdout`; progress logs go to `stderr`. |
| `--fail-fast` | boolean (default: `false`) | Stops executing further tests immediately after the first failure or error (`abortedEarly: true`). |
| `--timeout <ms>` | Integer `>= 100` (default: `30000`) | Overrides per-test timeout budget in milliseconds. |
| `--binary <path>` | Executable path (optional) | Explicit path to `ratata-server` binary (overrides `RATATA_E2E_BINARY` and `target/{release,debug}/ratata-server`). |
| `--base-url <url>` | `http://` or `https://` URL (optional) | Attaches to an already-running `ratata-server` instance instead of spawning a shared local server. |
| `--help`, `-h` | boolean | Displays CLI usage and exits `0`. |

### 3.3 Deterministic Exit Codes
- **`0`**: All selected tests passed (`passed === selected && failed === 0 && errored === 0`), OR `--list` / `--help` succeeded.
- **`1`**: One or more selected tests failed (`E2EAssertionError`) or errored (including missing `ratata-server` binary, unreachable `--base-url`, unavailable Docker/Postgres, unbuilt SDK package, test timeout, or cleanup error).
- **`2`**: Usage or configuration error — unknown flag, missing flag value, invalid `--tier`, invalid `--filter` regex, invalid `--timeout`, invalid `--base-url`, duplicate registered test IDs, or zero tests selected during a live run (without `--list`).

### 3.4 Interface Contract Summary Expected by the Harness
All E2E helpers enforce `PROJECT.md § Interface Contracts § 1–§ 7`:
- **Public Write / Flag Eval (`/api/v1/*`)**: `POST /api/v1/capture`, `POST /api/v1/batch`, `POST /api/v1/flags/evaluate`, `POST /api/v1/replay/ingest` accepting `rat_pk_*` via `X-Ratata-Api-Key`, `Authorization: Bearer`, JSON `api_key`, or `?api_key=`.
- **Auth & Admin (`/api/auth/*`, `/api/admin/*`)**: `POST /api/auth/setup`, `POST /api/auth/login` (`HttpOnly; SameSite=Lax`), `POST /api/auth/logout`, `GET /api/auth/me`, Projects & Keys, Analytics (`analytics/overview`, `analytics/trends`, `analytics/acquisition`, `analytics/funnels`, `analytics/retention`, `cohorts`), Explorer (`events`, `persons`, `groups`), Flags & Experiments (`results`), Warehouse PG Sync (`sources`, `sync`, `tables`), Replays (`replays`, `meta`, `stream`, `events`), SQL Console (`query`, `schema`), Backups (`run`, list), and Health (`/api/admin/health`).
- **Liveness**: Unauthenticated `GET /healthz` returning `200 { "status": "ok" }`.
- **MCP (`/mcp` & `mcp-stdio`)**: Streamable HTTP (`Bearer rat_mcp_*` or `rat_sk_*`, ProtocolVersion `2025-11-25`, JSON & SSE) and CLI `ratata-server mcp-stdio --data-dir <dir> --project <id>` exposing the 8 read-only tools.
- **RTRP v1 & `.rpack` Binary Protocol (`docs/protocol.md § 4–§ 5`)**: Little-endian `"RTRP"` v1 envelope, uncompressed O(1) header (`end_ts_ms >= base_ts_ms`, `uncompressed_len <= 2,097,152`, `compressed_len <= 524,288`, `compression=none => compressed_len == uncompressed_len`), IEEE CRC-32 trailer, all 12 LEB128/ZigZag mobile records (`0x00`..`0x0A`, `0x0F` with 1-based string table where `sid=0 == ""`), `WireframeNode` `masked=1 => has_text=0`, `WIN_FLAG_SECURE` (`0x02`) zero-node invariant, and `.rpack` bundles (`"RPAK"`/`"KAPR"` footer-indexed containers + multi-frame concatenated Zstd streams at `replays/{pid}/{YYYY}/{MM}/{DD}/{ulid}.rpack`).

---

## 4. Tier 4 Real-World Application Scenarios (All 7 End-to-End Workloads)

| ID | Scenario Title | Feature Areas Exercised | End-to-End Journey & Concrete Pass Criteria |
|---|---|---|---|
| `T4-01` | **B2B SaaS Multi-Tenant Full Analytics Lifecycle, Offline Burst Dedup & SQL Parity** | `FA-04, FA-01, FA-02, FA-03, FA-05, FA-10` | Simulate 3 B2B orgs (`acme`, `globex`, `initech`) and 30 users across 8 UTC days -> send `gzip` & `zstd` bursts with duplicate offline retries & `+2h` skewed client clock -> `$identify` anonymous visitors preserving `$set_once` -> attach `$groups` & `$groupidentify` -> evaluate group-targeted flag -> create dynamic cohort -> query all 5 analytics endpoints (Overview, Trends, Acquisition, 5-step Funnel `[30, 24, 18, 12, 6]`, D0..D7 Retention `[24, 18, 15, 12, 9, 9, 6, 6]`) + Read-Only SQL Console.<br>**Pass**: 0 duplicate events; corrected skewed timestamp; stitched person history; deterministic group flag; exact analytics counts all `< 300 ms`; exact SQL parity across `events_v`, `persons`, `groups`. |
| `T4-02` | **Live Feature Flag Rollout, Conversion & Revenue A/B Experiment Decision Loop & Winner Ship** | `FA-06, FA-05, FA-02, FA-04` | Live SHA-1 50/50 checkout flag evaluated across `N = 400` users with JSON payloads -> `$feature_flag_called` exposures + differentiated conversions (`10%` vs `22%`) -> separate continuous revenue experiment (`N = 240`, `$24` vs `$34`) -> experience continuity across `$identify` -> ship winning `variant_a` to 100% (`40/40`) -> mandatory 80/20 SRM guardrail experiment.<br>**Pass**: Valid z-test (`p < 0.05`), Newcombe-Wilson 95% CI excluding `0`, Bayesian `P(beat control) > 0.99`, Welch's t-test (`p < 0.05`), continuity preserved, 100% post-ship winner delivery, balanced `srmDetected === false`, skewed 80/20 triggers SRM (`p < 0.001`). |
| `T4-03` | **External PostgreSQL Billing Sync, Product-Revenue SQL Join & Incremental Refresh** | `FA-07, FA-01, FA-03, FA-10` | Connect to real `postgres:16-alpine` read-only role (`customers`, `orders`, `subscriptions`, `active_mrr_view`) -> verify DSN redaction across responses & server logs -> run initial full + incremental sync into `wh_billing_*` -> ingest live B2B activation events -> join synced billing tables with `events_v` in Read-Only SQL (`$1,498` activated vs `$298` unactivated MRR = `$1,796`) -> verify external PG immutability (`TRANSACTION READ ONLY`) -> insert incremental PG order + trigger refresh + block `DELETE` in SQL Console.<br>**Pass**: Exact baseline & post-refresh revenue totals (`$949 -> $1,500`), zero duplicate rows, zero external PG writes, zero credential leaks, write SQL rejected. |
| `T4-04` | **AI Agent End-to-End Investigation Over MCP Streamable HTTP & CLI `mcp-stdio` With Prompt-Injection Defense** | `FA-11, FA-04, FA-05, FA-06, FA-07, FA-09, FA-10, FA-12, FA-13` | Seed drop-off funnel `[8, 5, 2]`, A/B experiment `(20/4 vs 20/12)`, Web+Mobile replays, and external PG `active_mrr_view` (`$1,796`) -> probe auth boundaries (`rat_pk_*` on `/mcp`, `rat_mcp_*` on admin writes) -> run complete AI-agent investigation invoking ALL 8 read-only MCP tools + 7 adversarial prompt-injected SQL attacks (`DELETE`, `DROP`, secret tables, `ATTACH`, `PRAGMA`) + zero-leak checks over BOTH Streamable HTTP `/mcp` AND CLI `ratata-server mcp-stdio`.<br>**Pass**: All 8 tools return accurate structured data; all 7 attacks rejected with zero secret leakage; post-attack liveness intact; HTTP and stdio produce identical results. |
| `T4-05` | **Mobile & Web Session Replay Privacy, `.rpack` Compaction, Range-GET Playback & 7-Day Lifecycle** | `FA-09, FA-01, FA-12, FA-13` | Ingest 2-chunk Web `rrweb` session (plus idempotent retry), Mobile wireframe (`capture_mode=0`, all 11 core records, `WIN_FLAG_SECURE`), Mobile dirty-tile (`capture_mode=1`, `DirtyTileFrame 0x08`), and deterministic short-vs-long password invariance pair + correlated events -> push `> 8 MiB` filler chunks triggering `.rpack` compaction to `s3Mock` -> inspect raw `.rpack` objects -> stream back via authenticated RFC 9110 `Range`-GET proxy & `/events` timeline -> verify 7-day Lifecycle XML.<br>**Pass**: `putCount < 30`; 7-encoding `scanBytesForCanaries` clean across raw + decompressed layers; zero base64 images; `assertPasswordLengthInvariance` passes; `rat_pk_*`/unauth rejected (`401`/`403`); Range-GET increments; 7-day `replays/` Lifecycle XML active. |
| `T4-06` | **Real `@ratata/web` & `@ratata/react-native` (Expo Go) SDKs Under Offline Outages, 503s, Quota Fallback & Auth Boundaries** | `FA-08, FA-01, FA-02, FA-03, FA-05, FA-12` | Load compiled `@ratata/web` in `BrowserEnvMock` (`localStorage` `QuotaExceededError` fallback, offline outage, `503` burst, recovery flush, live flag reload, `text/plain` `sendBeacon` unload) and compiled `@ratata/react-native` in `ReactNativeEnvMock` (Expo Go absent native module, `<RatataMask>` Fabric-safe props, offline disk queue, reconnect + `503` retry + flag reload) -> probe `rat_pk_*` rejection on `/api/admin/*` -> read back strictly via Admin HttpOnly Session Cookie.<br>**Pass**: Zero crashes in Expo Go (`available === false`); `<RatataMask>` valid; all 6 Web+RN events, 2 persons & group delivered with 0 duplicate UUIDs; `rat_pk_*` strictly blocked on admin routes. |
| `T4-07` | **Production Fly.io 256 MB Single-Binary Operations, Disaster Recovery & `< $5/mo` Cost Proof** | `FA-13, FA-01, FA-02, FA-04, FA-05, FA-09, FA-10, FA-12` | Launch `ratata:e2e` container under `--memory=256m --memory-swap=256m` wired to `0.0.0.0`-bound S3 mock (`host.docker.internal`) -> verify embedded TanStack SPA (`GET /`, immutable `/assets/*`, `/funnels` fallback) -> run concurrent production workload (`2,041` events, flags, replays, 16 analytics queries) -> measure 16 post-burst SLA queries (`P95 < 300 ms`) & host cgroup v2 `memory.peak < 150 MiB` -> check `/api/admin/health` `< $5.00/mo` -> run Zstd backup (`zlib === fzstd`) -> destroy container -> restore under 256 MB limit into fresh `/data` -> reboot Container #2 & verify 100% state parity.<br>**Pass**: `memory.max === 268,435,456`, `memory.swap.max === 0`, `OOMKilled === false`, `memory.peak < 150 MiB`, P95 `< 300 ms`, projected cost `< $5.00/mo`, post-restore counts (`2,041` events, `[500, 400, 300]` funnel, flag & VIP person) match 100%. |

---

## 5. Coverage Thresholds & Sub-Milestone Gates (`N = 13`)

| Tier | Description | Formula | Minimum Required | Target | Implemented |
|---|---|---|---|---|---|
| **Tier 1** | Feature Coverage (isolated happy-path) | `>= 5 × N` (`>= 5` per FA) | **`65`** | `65–70` | **`68`** |
| **Tier 2** | Boundary, Corner & Negative Security Cases | `>= 5 × N` (`>= 5` per FA) | **`65`** | `65–72` | **`67`** |
| **Tier 3** | Cross-Feature Pairwise Combinations | `>= N` | **`13`** | `16` | **`16`** |
| **Tier 4** | Real-World End-to-End Application Scenarios | `>= max(5, ceil(N / 2))` | **`7`** | `7` | **`7`** |
| **Total E2E** | Genuine Opaque-Box E2E Suite | `>= 11 × N + 7` | **`150`** | `155–165` | **`158`** |
| **Self-Tests** | Deterministic Vitest Harness & Suite Integrity Verification (8 test files) | All harness modules + registry integrity | **`>= 50`** | `~60+` | **`99`** |

### Sub-Milestone Delivery Progression
1. **E2E-1**: `TEST_INFRA.md` + isolated `tests/e2e/` setup + all 11 harness modules + CLI/Runner/Registry + full Vitest self-test suite.
2. **E2E-2**: Tier 1 Feature Coverage suite (`68` tests across `FA-01`..`FA-13`).
3. **E2E-3**: Tier 2 Boundary & Corner Cases suite (`67` tests across `FA-01`..`FA-13`).
4. **E2E-4**: Tier 3 (`16` pairs, `T3-01`..`T3-16`) + Tier 4 (`7` real-world scenarios, `T4-01`..`T4-07`) + `cli.ts` >64 KiB pipe-drain fix + `suite-integrity.self.test.ts` -> Integrated 5-Verifier Gate -> publish `TEST_READY.md`.
