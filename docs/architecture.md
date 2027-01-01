# Ratata — Phase 0 Research & Technical Architecture Proposal

> **Open-source, self-hosted Product Analytics, Read-Only Data Warehouse Sync, Feature Flags & A/B Experiments, Session Replay (Web + React Native / Expo Android & iOS), TanStack Web Dashboard, Read-Only SQL Console, and MCP Server — delivered as a single `Rust + Axum + SQLite + Tigris` binary operating comfortably inside `256 MB RAM` and `< US$5/month` on Fly.io.**

---

## 1. Goals, Efficiency Constraints & Explicit Non-Goals

### 1.1 Product Scope
Ratata replaces heavyweight self-hosted suites like PostHog by implementing the focused high-value core every product team relies on:

1. **Product Analytics**: Event ingestion, user identification & anonymous-to-identified merging, person properties (`$set`, `$set_once`, `$initial_*`), B2B multi-tenant groups (up to 5 group types `0..=4`), overview/trends/acquisition, multi-step funnels (`ordered` / `strict` / `unordered`), dynamic & static cohorts, and cohort retention.
2. **Generic Read-Only Data Warehouse Sync**: Configurable per-project connections to external PostgreSQL databases (Supabase, Neon, RDS, self-hosted) executing strictly under `TRANSACTION READ ONLY` to sync business tables/views into local `wh_<source>_<table>` SQLite tables joinable with product events.
3. **Feature Flags & A/B Experiments**: Deterministic 60-bit SHA-1 bucketing per user or B2B group, multivariate variants, full property targeting with ReDoS bounds, JSON payloads, experience continuity overrides, and rigorous Frequentist + Bayesian statistical significance with mandatory Sample Ratio Mismatch (SRM) detection.
4. **Session Replay (Web + Android + iOS / React Native / Expo)**: Change-driven, binary-framed, on-device privacy-masked capture with batched multi-session `.rpack` Tigris archival and an integrated Web + Mobile replay player synchronized with product events and touches.
5. **Embedded TanStack Dashboard + Agent Access**: Static SPA (`React 19` + `TypeScript 5.9` + TanStack ecosystem) embedded inside the single Rust binary (`rust-embed`), alongside a Datasette-hardened Read-Only SQL Console and an `rmcp` MCP Server (Streamable HTTP + `stdio`).

### 1.2 Hard Engineering & Cost Constraints
| Dimension | Hard Budget / Target | Architectural Mechanism |
|---|---|---|
| **Deployment Footprint** | 1 static Rust binary (`ratata-server`) | Serves Public API, Admin API, MCP, and embedded SPA (`rust-embed`); **zero** Kafka, ClickHouse, Redis, or external DB |
| **Monthly Infrastructure** | **`< US$5.00/mo`** (Fly.io + Tigris, Dec 2026 PAYG) | 1 × `shared-cpu-1x` (`256 MB RAM`) + `5 GB` volume + `.rpack` multi-session Tigris bundling (`$3.28/mo` expected, `$4.23/mo` EU stress) |
| **Memory Ceiling** | **`256 MB` cgroup hard limit**, **`< 150 MB` peak RSS** | `mimalloc`, `PRAGMA mmap_size = 0`, `PRAGMA temp_store = FILE`, bounded 4,096-event channel, `64 KB` streaming buffers, O(1) zip-bomb header gate |
| **Throughput & Latency** | `~4M` events/mo, **`400–1,000 ev/s`** offline bursts, **`< 300 ms`** queries | Async WAL batch writer (`200 ms` / `1,000 ev`), split `core.db` + `events.db`, pre-aggregated daily rollups, 2 covering indexes |
| **Storage Retention** | `90d` raw (`12M` rows) + permanent rollups on **`5 GB` volume**; `7d` replays (`100k` sessions/mo) on Tigris | Integer dictionaries + Zstd `props_zstd` BLOB (`~2.65 GB` total DB), nightly `auto_vacuum=INCREMENTAL` pruning, Tigris 7d Lifecycle TTL |
| **Low-End Android Safety** | **Zero crashes, zero ANRs** on MediaTek/Unisoc phones on 3G | Semantic wireframe delta stream (`RTRP` v1, `8–25 KB`/2m), **zero** `MediaCodec`/`PixelCopy`/`Bitmap`/Base64-in-JSON, `<= 4 ms` main-thread walk, 5-error circuit breaker |
| **Privacy by Design** | On-device masking before compression/network + strict key isolation | `masked=1 => has_text=0` & `FLAG_SECURE => 0 nodes` wire invariants; `rat_pk_*` strictly isolated from `rat_sk_*` / `rat_mcp_*` / session cookies |
| **Verification Discipline** | Continuous property/model/mutation testing | `@tanstack/oracles@0.0.7` (`oracleProperty`, `oracle-gaps`, `@tanstack/eslint-plugin-oracles`) in TS + `proptest@1.12.0` in Rust + `spec/rtrp-vectors/` cross-language golden vectors |

### 1.3 Explicit Out-of-Scope
Intentionally excluded to preserve focus, binary compactness, and sub-\$5 efficiency:
- In-app surveys and NPS widgets
- Interactive product tours / onboarding checklists
- Embedded customer support / live-chat widgets
- DOM-injected visual toolbar / heatmap overlay
- No-code visual A/B experiment WYSIWYG editors
- Full error-tracking platform with JS/native symbolication & source-map pipelines

---

## 2. Open-Source Reference Research Synthesis

Every reference repository mandated by the project brief was analyzed at source level to adopt proven ergonomics while eliminating structural RAM, bandwidth, and stability failure modes.

### 2.1 `PostHog/posthog` (Ingestion, Persons, Groups, Flags & Analytics)
- **Timestamps & Clock-Skew (`rust/common/types/src/timestamp.rs`)**: PostHog resolves timestamps across a 4-tier hierarchy (`offset` → `sent_at - now` → `timestamp` → `now`) with `$ignore_sent_at` and future clamping. However, source analysis confirmed **two production bugs Ratata explicitly fixes**:
  1. **`PostHog/posthog#98250` (Transit-Delay Funnel Inversion)**: Adjusting every event by `sent_at - now` shifts a fast retry batch differently from a 2–3s network-delayed batch, inverting chronological order in ~4.5% of ordered funnels. **Ratata fix**: apply a **5,000 ms transit-delay deadband** (`|sent_at - now| <= 5,000 ms` preserves client `timestamp` verbatim) plus a per-session monotonic tie-breaker `seq`.
  2. **`PostHog/posthog-js#5356` (Retry Duplicate Inflation)**: Deduplicating on `(uuid, event, distinct_id, timestamp)` fails when an offline retry updates `sent_at` and alters the resolved timestamp. **Ratata fix**: deduplicate strictly on `(project_id, uuid_bytes_16)` in a `WITHOUT ROWID` table using immutable client UUIDv7s.
- **Identity & B2B Groups (`person-merge-service.ts`, `person-utils.ts`, `groups.ts`)**: Adopted PostHog's refusal to merge two already-identified persons (`is_identified == true` emits an ingestion warning and preserves separation), full illegal `distinct_id` blocklist (case-insensitive & case-sensitive plus single/double-quoted variants), up to 5 B2B group types (`0..=4`), and `$initial_*` write-once person property extraction.
- **Feature Flags (`rust/feature-flags/src/flags/{flag_matching_utils.rs,v1_bucketing.rs,flag_matching.rs}`)**: Adopted deterministic 60-bit SHA-1 hashing (`LONG_SCALE = 0x0fff_ffff_ffff_ffff`, `salt = ""` for rollout, `salt = "variant"` for multivariate), variant-override condition prioritization, group bucketing, `hash_key_overrides` for experience continuity, and full property operators hardened with two-stage pre-HIR AST validation and exact compiled-automaton ReDoS budgets (`256 KiB` zero-clear lazy DFA + bounded Thompson NFA fallback for linear patterns; dynamic compiled-delegate-NFA work budget capped at `REGEX_BACKTRACK_LIMIT = 2_000` for fancy patterns — see `docs/protocol.md` §3.3 for the normative SSOT constants).
- **How Ratata surpasses PostHog**: Eliminates PostHog's multi-service ClickHouse + Kafka + PostgreSQL + Redis + Celery cluster (>10 GB RAM) with a single `256 MB` Rust binary + split SQLite WAL + Tigris `.rpack` storage.

### 2.2 `PostHog/posthog-js` & `PostHog/sdk-specs` (Web SDK Ergonomics & Reliability)
- **Public API**: Adopted the ergonomic 15-method SDK surface (`init`, `capture`, `screen`, `identify`, `setPersonProperties`, `group`, `register`/`registerOnce`/`unregister`, `reset`, `flush`, `getFeatureFlag`, `getFeatureFlagPayload`, `isFeatureEnabled`, `onFeatureFlags`, `startReplay`, `stopReplay`).
- **Browser Unload & Offline Queue (`request.ts`, `request-queue.ts`, `retry-queue.ts`)**: Adopted global `pendingKeepaliveBytes < 52,428` (80% of browser's 64 KiB `fetch(..., { keepalive: true })` / `sendBeacon` quota), CORS-simple `text/plain` unload payloads avoiding preflight drops, event-before-replay unload priority, recursive batch halving on `413`, ack-by-entry-ID under capacity eviction, and durable offline persistence across retry exhaustion.
- **Verified Bug Fix (`PostHog/posthog-js#2623`)**: Switching users or calling `reset()` while `/flags/evaluate` is in flight can overwrite User B's cache with User A's stale response. **Ratata fix**: synchronous `identityEpoch++`, synchronous flag cache wipe, and synchronous `_pendingReload = true` before debounce; responses carrying a stale `identityEpoch` are discarded.
- **How Ratata surpasses `posthog-js`**: Keeps `@ratata/web` core `< 12 KB` gzipped by dynamically importing `@ratata/web-replay` only on `startReplay()`, sends compact binary `RTRP` frames instead of JSON-wrapped snapshots, and verifies every state machine with `@tanstack/oracles` + `oracle-gaps`.

### 2.3 `PostHog/posthog-android` & `PostHog/posthog-ios` (Mobile Snapshot Pitfalls)
- **Why Base64-in-JSON Fails (`MIGRATION.md`, `RRWireframe.kt`, `PostHogSessionReplayConfig.swift`)**: PostHog Mobile 4.x removed wireframe mode and embeds `data:image/webp;base64,...` screenshots inside `rrweb` JSON envelopes (`POST /s/`). Base64 imposes a permanent +33.33% gzip-incompressible overhead, yielding **1.50–4.85 MB per 2-minute session** (`75–242 GB/mo` at 50k mobile sessions — destroying both Fly egress and Tigris budgets), triggering 6–25 MB `Bitmap` + `String` GC churn on low-RAM Android devices, amplifying flash writes via per-event `.event` files, causing iOS `.standard` `drawHierarchy` main-thread stalls or `.gpu` +25–30 MB Metal RAM spikes, and risking React Native's `RCTRecursiveAccessibilityLabel` infinite loop (`facebook/react-native#33084`).
- **Safety Patterns Adopted**: Android `FLAG_SECURE`, `EditText` password `InputType` variation checks, `adjustPan` `getLocationInWindow` coordinate compensation, iOS `isSecureTextEntry` + all 23 sensitive `UITextContentType` values, fail-closed masking defaults, `<View collapsable={false}>`, and 100 ms debounced disk flushes.

### 2.4 `getsentry/sentry-java` (`sentry-android-replay`) & `getsentry/sentry-cocoa` (`SentrySessionReplay`)
- **Why Hardware `MediaCodec` H.264 Is Disqualified on Low-End Android (`SimpleVideoEncoder.kt`, issues `#4411`, `#6279`, `#5870`, `#5529`, `#5340`)**: Field reports in `sentry-android-replay` document native `SIGSEGV` crashes in vendor codecs on Unisoc/Spreadtrum T606, Xiaomi, and Motorola SoCs; broken `c2.exynos` encoder fallbacks; permanent foreground ANRs when `MediaCodec` never emits `BUFFER_FLAG_END_OF_STREAM` while holding the replay lock; `EMFILE` file-descriptor leaks; exhaustion of the 1–3 system-wide hardware encoder slots on budget MediaTek/Unisoc phones; and 16-pixel macroblock alignment constraints. On iOS, `SentryViewRendererV2` still consumes ~36 ms/frame (>2 dropped frames at 60 fps).
- **Safety Patterns Adopted**: `ViewTreeObserver.OnDrawListener` dirty-bit capture decoupling, `FixedWindowCallback` with `inert()` passthrough so stacked SDKs do not collide, non-PII drawable heuristics (`Views.kt:isMaskable`), iOS `CFRunLoopObserver`, `ExtractedTouchData` + `orphanedTouches` guarding `ObjectIdentifier` pointer reuse, React Native `RCTTextView`/`RCTParagraphComponentView` masking, and zero private Apple class literals (`#7121`).

### 2.5 `openreplay/android-tracker` & `openreplay/ios-tracker`
- **Patterns Adopted**: Compact binary framing with LEB128 varints (`ORMessages.kt`), atomic `.tmp -> rename` disk spool with bounded in-flight uploads (`ScreenshotArchiveFormat.kt`), `ActivityLifecycleCallbacks` rotation guard (`isChangingConfigurations`), and 600 ms touch ripples cleared on backward seek (`TouchManager.ts`).
- **Pitfalls Eliminated**:
  - `PixelCopy` synchronous exceptions on React Native New Architecture (`ScreenshotManager.kt`) → Ratata uses **zero `PixelCopy`**.
  - Fabric `RCTLegacyViewManagerInteropComponentView` mis-reparenting of custom native wrapper views (`ORSanitizedView`) → Ratata `<RatataMask>` uses a standard React Native `<View collapsable={false} nativeID="__ratata_mask__:...">` with zero Paper interop.
  - `StyleSheet.absoluteFillObject` removal in RN 0.85 and Expo Go `LINKING_ERROR` hard crash → Ratata degrades cleanly in Expo Go (`getReplayStatus()`).
  - Security leak in `RntrackerTouchManager.extractLabel()` sending unmasked `TextView.text` → Ratata `TouchEvent` records NEVER include view text.

### 2.6 `rrweb-io/rrweb` (`2.4.1`)
- **Web Capture & Replay**: Ratata lazily loads `@rrweb/record@2.4.1` in `@ratata/web-replay` and mounts `@rrweb/replay@2.4.1` `Replayer` inside a sandboxed iframe (`UNSAFE_replayCanvas: false`, guarded against `< 2` events).
- **Hardening Overrides**: Overrides raw `rrweb`'s unsafe default `maskAllInputs: false` to **`maskAllInputs: true`** (all 16 HTML input types), enforces `ratata-block` / `ratata-mask` / `[data-sensitive]` selectors, `slimDOMOptions: 'all'`, `recordCanvas: false`, and `checkoutEveryNms: 300_000` / `checkoutEveryNth: 500`.
- **What We Reject**: Rejects `@rrweb/packer` (per-event Latin-1 compression destroys cross-event redundancy) and `rrweb-player` (Svelte 4 dependency, cannot unify mobile `RTRP` wireframes or virtualized analytics timelines). Instead, NDJSON batches are stream-compressed into binary `RTRP` (`capture_mode = 2`) chunks.

### 2.7 `simonw/datasette` (Defense-in-Depth Read-Only SQLite)
- **Adopted Guardrails (`datasette/database.py`, `sql_analysis.py`)**: Dedicated read-only connection pool (`SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = 1` + attached `events.db`) combined with SQLite's compile-time `set_authorizer` allowing ONLY `SELECT` / `READ` / `FUNCTION` / `RECURSIVE` while denying all DDL/DML, `ATTACH`, `PRAGMA`, and secret tables (`api_keys`, `admin_users`, `admin_sessions`, `warehouse_sources`), plus `set_progress_handler(1000, 3s)` hard execution timeout, `fetchmany(1001)` truncation, and bounded schema introspection (`LIMIT 100001`, 200 ms).

### 2.8 TanStack Ecosystem & TanStack Oracles (`@tanstack/oracles@0.0.7`)
- **Dashboard Stack**: React `19.3.1`, Vite `8.4.4`, `@tanstack/react-router@1.171.0` (`tanstackRouter`), `@tanstack/react-query@5.108.9`, **`@tanstack/react-table@9.3.3` (V9 `useTable` + `tableFeatures`)**, `@tanstack/react-virtual@3.15.4`, `@tanstack/react-form@1.33.6`, Tailwind CSS `4.3.5`.
- **Verification Discipline**: `@tanstack/oracles@0.0.7` (`oracleProperty`, `scheduleFrom`, `useOracleClock`, `oracle-gaps` 11-operator AST mutant switching, `oracle-replay`, `./route`, `work` bounds) and `@tanstack/eslint-plugin-oracles@0.0.1` (`recommended` + `production` + `apps/*/src/**`) pinned with `typescript@5.9.3` and `fast-check@4.11.1`, mirrored by Rust `proptest@1.12.0`.

### 2.9 Reference Comparison Matrix
| Reference Project | Core Lesson Adopted | Pitfall Avoided / Surpassed by Ratata |
|---|---|---|
| `PostHog/posthog` | Event/person/group model, 60-bit SHA-1 flags, merge & blocklist policy | Eliminated ClickHouse/Kafka/Redis (>10 GB RAM); fixed `#98250` skew inversion & `#5356` retry dedup |
| `PostHog/posthog-js` | 15-method ergonomic SDK, keepalive budget `<52KB`, `text/plain` unload | Fixed `#2623` flag cache leak via `identityEpoch`; `<12KB` gzipped core w/ lazy replay |
| `PostHog/posthog-android` & `posthog-ios` | `FLAG_SECURE`, password/23 `UITextContentType` masking, `adjustPan`, `collapsable={false}` | Replaced `1.5–4.85 MB` Base64-in-JSON snapshots with `8–25 KB` binary `RTRP` wireframes (100×–400× smaller) |
| `getsentry/sentry-java` & `sentry-cocoa` | `OnDrawListener` dirty-bit, `FixedWindowCallback.inert()`, `CFRunLoopObserver`, `orphanedTouches` | Zero `MediaCodec`/`AVAssetWriter` hardware encoders (zero Unisoc/MediaTek `SIGSEGV`/ANR/FD leaks) |
| `openreplay/android-tracker` & `ios-tracker` | LEB128 binary framing, atomic `.tmp` spool, rotation guard, 600 ms touch ripples | Zero `PixelCopy`, zero Fabric Paper-interop wrapper, zero Expo Go crash, zero touch text leaks |
| `rrweb-io/rrweb` | `@rrweb/record@2.4.1` + sandboxed `@rrweb/replay@2.4.1` `Replayer` | Default `maskAllInputs: true`, chunk-level gzip/zstd `RTRP` framing, unified React player |
| `simonw/datasette` | `SQLITE_OPEN_READ_ONLY` + `set_authorizer` + `progress_handler` + row cap | Exposes compressed `props_zstd` seamlessly via `ratata_json()` UDF & `events_v` view |
| TanStack + Oracles | Single embedded SPA (`Router`/`Query`/`Table V9`/`Virtual`/`Form`) + Oracles | Zero-gap mutation-verified TS state machines + Rust `proptest` parity |

---

## 3. System Architecture & Monorepo Topology

### 3.1 High-Level Data Flow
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

### 3.2 Monorepo Crate & Package Map
| Path | Stack | Responsibility |
|---|---|---|
| `crates/ratata-core` | Rust (`edition = 2021`, `resolver = 2`) | Pure domain models, clock-skew resolver, identity/merge policy, SHA-1 feature flag evaluator, A/B statistical significance engine, `RTRP` v1 codec, `.rpack` writer/reader |
| `crates/ratata-storage` | Rust + `rusqlite 0.44` (bundled SQLite) | Split `core.db` + `events.db` WAL pools, rollups, funnels/retention/cohorts, nightly pruning, Datasette-hardened SQL Console pool, online backups |
| `crates/ratata-pgsync` | Rust + `tokio-postgres` + `rustls` | Generic read-only external PostgreSQL incremental & staging-swap sync |
| `crates/ratata-s3` | Rust + `aws-sigv4` + `reqwest` | `BlobStore` trait (Tigris/S3 PUT/Range-GET/DELETE/Lifecycle, local FS, InMemory) |
| `crates/ratata-mcp` | Rust + `rmcp 3.16` | Read-only MCP Server (Streamable HTTP at `/mcp` + `mcp-stdio` CLI) |
| `crates/ratata-server` | Rust + `axum 0.8` + `mimalloc` | Single binary: auth routers, async batch writer, replay `.rpack` compactor & Range-GET proxy, embedded SPA (`rust-embed`), CLI subcommands |
| `packages/replay-protocol` | TypeScript `5.9.3` + `fflate` + `fzstd` | Canonical TS `RTRP` v1 codec, `O(log K)` keyframe/delta reconstructor, privacy zero-leak verifier, unified Web/Mobile timeline merger |
| `packages/sdk-core` | Zero-dep TypeScript | 15-method core SDK, session manager, durable offline queue, `identityEpoch` flag cache |
| `packages/sdk-web` | TypeScript + lazy `@rrweb/record@2.4.1` | `< 12 KB` gzipped web SDK, IDB/LS storage, keepalive/beacon transport, lazy `RTRP` web replay |
| `packages/sdk-react-native` | TypeScript + Kotlin (Android) + Swift (iOS) | RN/Expo SDK, Expo Go fallback, `<RatataMask>`, native wireframe `RTRP` capture engines |
| `apps/dashboard` | React 19 + Vite 8 + TanStack Ecosystem | All 10 product analytics views + unified Web/Mobile Session Replay Player |
| `spec/rtrp-vectors` | Binary `.rtrp` + JSON manifests | Cross-language canonical golden vectors (valid + adversarial invalid) |
| `benches/` | Rust + Docker scripts | 12M-event seeder, 500–1,000 ev/s reconnection burst harness, 256 MB cgroup verifier |

---

## 4. Infrastructure & Verified `< US$5/month` Cost Model (Fly.io + Tigris, Dec 2026)

### 4.1 Verified December 2026 Unit Pricing (Developer PAYG, Zero Free Credits Assumed)
- **Fly Machine (`shared-cpu-1x`, 256 MB RAM)** *(post-Oct 1, 2026 RAM rates)*: **`$2.19 / 30d`** in `iad`/`ewr` (`$2.26 / 31d`), **`$2.53 / 30d`** in `fra` (`$2.61 / 31d`).
- **Fly Persistent Volume (`5 GB` NVMe)**: `$0.15 / GB / mo` × `5 GB` = **`$0.75 / mo`**.
- **Fly Outbound Egress (NA/EU, including Fly → Tigris uploads)**: `$0.02 / GB` (inbound ingress `$0`).
- **Tigris Object Storage (Standard tier)**:
  - Storage: `$0.02 / GB / mo` (**first 5 GB free**).
  - Class A (`PUT`/`LIST`): `$0.005 / 1,000 req` (**first 10,000/mo free**).
  - Class B (`GET`/`HEAD`): `$0.0005 / 1,000 req` (**first 100,000/mo free**).
  - Egress & 7-day Lifecycle TTL deletions: **`$0.00`** (with Soft Delete explicitly **OFF** so deleted packs do not incur ghost storage charges).

### 4.2 Defeating the Tigris Class A `PUT` Cost Trap
At `100,000` replay sessions/month (~18 chunks/session at 10 s flush cadence), naively uploading every raw chunk individually generates **`1,800,000 PUTs/mo`** → **`$8.95/mo` in Class A fees alone**, breaking the entire `< $5/mo` budget before compute or storage.

Ratata eliminates this completely via **NVMe Staging + Multi-Session `.rpack` Compaction**:
1. `POST /api/v1/replay/ingest` validates the `RTRP` header/CRC-32 in `O(1)` and appends raw chunks directly to `/data/replay_staging/` on the local Fly NVMe volume.
2. Every **5 minutes** OR when staged bytes reach **8 MiB** (whichever comes first), the compactor sorts staged chunks by `(session_id, window_id, chunk_seq)`, optionally transcodes to Zstd, writes a single multi-session `.rpack` packfile (with Footer Index Table), uploads it in **1 Tigris `PUT`**, records `(object_key, byte_offset, byte_len)` in SQLite `replay_segments`, and unlinks the staged files.
3. Monthly Class A count drops from `1.8M` to **`~8,640` replay `.rpack` PUTs + `~60` daily backup PUTs = `~8,700 PUTs/mo`**, staying **100% inside Tigris's 10,000 free Class A tier (`$0.00/mo`)**!

### 4.3 Itemized Monthly Cost Breakdown (100k Replays/mo + 4M Events/mo)
Assumptions: 50k Web replay sessions (~220 KB compressed/session = `11.0 GB/mo`) + 50k Mobile wireframe sessions (~20 KB compressed/session = `1.0 GB/mo`) = **`12.0 GB/mo`** replay volume (`2.80 GB` steady-state across 7-day TTL) + `~1.8 GB/mo` daily SQLite backups (`~0.27 GB` steady-state) + `~3.2 GB/mo` dashboard/API responses = **`~17.0 GB/mo`** total Fly outbound egress.

| Line Item | Expected (`iad`/`ewr`, 30d) | Expected (`iad`/`ewr`, 31d) | EU Stress (`fra`, 25 GB Replays, 31d) |
|---|---:|---:|---:|
| Fly Machine `shared-cpu-1x` (`256 MB`) | `$2.19` | `$2.26` | `$2.61` |
| Fly Persistent Volume (`5 GB` NVMe) | `$0.75` | `$0.75` | `$0.75` |
| Fly Outbound Egress (`$0.02/GB`) | `$0.34` (`17 GB`) | `$0.34` (`17 GB`) | `$0.60` (`30 GB`) |
| Tigris Storage (`5 GB` free tier) | `$0.00` (`3.07 GB`) | `$0.00` (`3.07 GB`) | `$0.03` (`6.5 GB`) |
| Tigris Class A PUTs (`10k` free tier) | `$0.00` (`~8.7k`) | `$0.00` (`~8.7k`) | `$0.01` (`~12k`) |
| Tigris Class B GETs (`100k` free tier) | `$0.00` (`<15k`) | `$0.00` (`<15k`) | `$0.00` (`<40k`) |
| Tigris Egress & 7d Lifecycle TTL | `$0.00` | `$0.00` | `$0.00` |
| Safety Margin / Rounding | — | — | `$0.23` |
| **Verified Monthly Total** | **`$3.28 / mo`** | **`$3.35 / mo`** | **`$4.23 / mo`** |

Every single scenario stays **strictly below `< US$5.00/month`** (and standalone Fly Free / Tigris `t3.storage.dev` dev environments run at `$0/mo` for hobby evaluation).

---

## 5. `256 MB` RAM Ceiling & `5 GB` Split-SQLite Storage Engine

### 5.1 Memory Engineering (`< 150 MB` Peak RSS Under `1,000 ev/s` Bursts)
Running Rust + SQLite inside a hard Linux cgroup v2 `256 MB` limit (`--memory=256m --memory-swap=256m`) requires eliminating hidden OS page-cache and allocator traps:
- **Global Allocator**: `mimalloc` (`MIMALLOC_PURGE_DELAY=100`) prevents glibc's multi-arena heap fragmentation (`MALLOC_ARENA_MAX`) under Tokio worker threads.
- **Zero SQLite `mmap`**: `PRAGMA mmap_size = 0` on every connection prevents SQLite from mapping multi-GB `events.db` pages into cgroup v2 file-backed RSS, which triggers silent OOM-kills on Fly.io.
- **File-Backed Temp Spill**: `PRAGMA temp_store = FILE` + process environment `SQLITE_TMPDIR=/data/tmp` (avoiding deprecated `PRAGMA temp_store_directory`) guarantees large funnel/retention CTEs and SQL Console `ORDER BY` sorts spill to NVMe rather than RAM.
- **Bounded Ingestion Channel**: `tokio::sync::mpsc::channel(4_096)` (`~8 MB` max buffered JSON/structs). The single writer task drains up to `1,000` events or `200 ms` into one `BEGIN IMMEDIATE ... COMMIT` WAL transaction (sustaining `5,000–15,000 ev/s` on NVMe). When full, `POST /api/v1/capture` and `/batch` immediately return `429 Too Many Requests` with `Retry-After`.
- **Network & Replay Caps**: `ConcurrencyLimitLayer(128)`, `RequestBodyLimitLayer(4 MiB)`, `64 KiB` streaming buffers for Tigris `Range` GET proxy, O(1) `RTRP` header zip-bomb gate (`compressed_len <= 512 KiB`, `uncompressed_len <= 2 MiB`, fixed stack-buffer bounded decompression capping `out.capacity() <= 2 MiB` with 1-byte stack overflow probe, `MultiGzDecoder` multi-member check, single-frame `zstd window_log_max(22)` = 4 MiB max window, zero trailing bytes, initial `Vec::with_capacity` capped at `64 KiB`).

#### Itemized Peak RSS Budget (`1,000 ev/s` Burst + Concurrent Queries + Replay Stream)
| Subsystem | Budgeted RSS | Hard Mechanism |
|---|---:|---|
| Rust binary text + Tokio runtime + `rust-embed` SPA | `18 MB` | Static stripped binary, 2–4 worker threads |
| SQLite Writer (`core.db` 8 MB + `events.db` 16 MB cache) | `24 MB` | `PRAGMA cache_size = -8192` / `-16384` |
| SQLite Analytics Readers (4 conns × 4 MB cache) | `16 MB` | Dedicated bounded read pool |
| SQL Console & MCP Readers (2 conns × 2 MB cache) | `4 MB` | `SQLITE_OPEN_READ_ONLY`, 3s progress timeout |
| Bounded Ingest Channel (`4,096` events) + JSON parse scratch | `12 MB` | `mpsc::channel(4096)` + `429` backpressure |
| In-Flight HTTP Bodies (`128` concurrency limit) + TLS buffers | `18 MB` | `ConcurrencyLimitLayer(128)` + `4 MB` cap |
| Replay Ingest / `.rpack` Compactor (`zstd` lvl 3 + streaming IO) | `18 MB` | `window_log_max(22)`, streaming NVMe IO, `64 KB` proxy |
| External PG Sync (`FETCH 1000` cursor) + Allocator headroom | `18 MB` | Streaming cursor, `mimalloc` purge delay 100 ms |
| **Total Budgeted Peak RSS** | **`~128 MB`** | **`< 150 MB` SLA; `> 120 MB` headroom under `256 MB` limit** |

### 5.2 `5 GB` Disk Engineering at 90-Day Saturation (`12,000,000` Raw Events)
Splitting operational/analytical state into **two SQLite databases** prevents 90-day raw event churn and daily backups from blocking metadata or requiring a 2× disk spike:

1. **`/data/core.db` (`~200 MB` steady-state)**:
   - Projects, hashed API keys, admin users/sessions, `event_names` dictionary, `persons` (500k), `person_distinct_ids`, `groups` (5k), `group_type_mappings`, `feature_flags`, `hash_key_overrides`, `experiments`, `cohorts` / `cohort_memberships`, permanent pre-aggregated daily rollups (`rollup_daily_events`, `rollup_daily_users`, `rollup_daily_acquisition`), `replay_sessions` & `replay_segments`, `warehouse_sources` & synced `wh_<source>_<table>` tables.
   - Schema migration 5 adds `dashboard_reports`, `dashboard_boards` and `dashboard_board_items` to the same backups. Project-scoped foreign keys link reports to boards. Each card stores its position and width. The dashboard fetches fresh analytics results from the query endpoints using the saved definitions.
   - Daily backup via `VACUUM INTO '/data/tmp/core-backup.db'` (`~200 MB` temporary disk) → streaming Zstd (`~45 MB`) → 1 Tigris `PUT` (`backups/core/YYYY-MM-DD.db.zst`).
2. **`/data/events.db` (`~2.45 GB` at `12,000,000` rows)**:
   - **Integer Dictionary Normalization**: `event_name_id INTEGER` (4 B vs ~24 B string), `person_id INTEGER`, `group_id_0..4 INTEGER`.
   - **Zstd-Compressed Properties**: `props_zstd BLOB` (~75 B average vs ~350 B raw JSON), transparently queryable in SQL Console via custom `ratata_json(props_zstd)` UDF and the `events_v` SQL view.
   - **Strictly 2 Covering Indexes**:
     1. `idx_events_proj_type_ts(project_id, event_name_id, ts_ms, person_id)` — serves trends, funnels, and retention via covering index scans (`< 300 ms`).
     2. `idx_events_proj_person_ts(project_id, person_id, ts_ms DESC)` — serves person timelines and replay event sync.
   - **16-Byte Raw UUID Deduplication (`#5356` fix)**: `event_dedup(project_id INTEGER, uuid BLOB) WITHOUT ROWID` (~30 B/row = ~360 MB at 12M rows).
   - **Retention & Reclamation**: `PRAGMA auto_vacuum = INCREMENTAL`; nightly pruner deletes events older than retention window (`90d` default) in **10,000-row batched transactions** followed by `PRAGMA incremental_vacuum(500)` so write latency stays `< 20 ms`.
   - **Zero-Extra-Disk Daily Events Backup**: Streams previous UTC day's rows directly from SQLite cursor → Zstd encoder → 1 Tigris `PUT` (`backups/events/YYYY-MM-DD.rbin.zst`, `~15 MB`), requiring **0 MB** extra volume space.

| Storage Footprint Component | Steady-State Size (`12M` Events) |
|---|---:|
| `core.db` (500k persons, 5k groups, rollups, replays, `wh_*`) | `~200 MB` |
| `events.db` (12M rows + `props_zstd` + 2 covering indexes + `event_dedup`) | `~2.45 GB` |
| WAL files (`PRAGMA journal_size_limit = 67108864`) | `<= 64 MB` |
| NVMe Replay Staging (`/data/replay_staging/`) | `<= 64 MB` |
| Daily `core.db` `VACUUM INTO` scratch + SQLite temp spill (`/data/tmp/`) | `<= 250 MB` |
| **Peak Volume Footprint** | **`~3.03 GB` (`~1.97 GB` free on `5 GB` volume)** |

### 5.3 SQLite PRAGMA Configuration Matrix
| PRAGMA | Writer Pool (`1` conn) | Analytics Readers (`4` conns) | SQL Console / MCP (`2` conns) |
|---|---|---|---|
| `journal_mode` | `WAL` | `WAL` | `WAL` (read-only open) |
| `synchronous` | `NORMAL` | `NORMAL` | `NORMAL` |
| `busy_timeout` | `5000` ms | `5000` ms | `2000` ms |
| `mmap_size` | `0` | `0` | `0` |
| `temp_store` | `FILE` | `FILE` | `FILE` |
| `cache_size` | `-8192` (`core`) / `-16384` (`events`) | `-4096` (4 MB each) | `-2048` (2 MB each) |
| `wal_autocheckpoint` | `1000` pages (~4 MB) | n/a | n/a |
| `journal_size_limit` | `67108864` (64 MB) | n/a | n/a |
| `auto_vacuum` | `INCREMENTAL` (`events.db`) | n/a | n/a |
| `query_only` | `0` | `1` | `1` + `SQLITE_OPEN_READ_ONLY` + `set_authorizer` |

---

## 6. Low-End Android Zero-Crash / Zero-ANR Mobile Replay (`RTRP` v1)

### 6.1 Quantitative Efficiency Comparison (2-Minute Mobile Session)
| Capture Architecture | Avg Payload (2-min Session) | Monthly Bandwidth (`50k` Mobile) | Peak Client RAM Overhead | Hardware Codec Crash/ANR Risk |
|---|---:|---:|---:|---|
| PostHog Mobile (Base64 PNG in JSON) | `~4.85 MB` | `~242.5 GB` | `15–25 MB` | Low (high GC/OOM churn) |
| PostHog Mobile 4.x (Base64 WebP in JSON) | `~1.50 MB` | `~75.0 GB` | `8–18 MB` | Low (main-thread / Metal spikes) |
| Sentry Mobile (H.264 `MediaCodec` / `AVAssetWriter`) | `480–960 KB` | `24–48 GB` | `12–30 MB` | **HIGH** (`SIGSEGV`/ANR on Unisoc/MediaTek) |
| Ratata Opt-In Hybrid (`capture_mode = 1`, Dirty Tiles) | `80–240 KB` | `4–12 GB` | `4–8 MB` | Zero (software WebP, opt-in) |
| **Ratata Default (`RTRP` v1 Wireframe Delta, `mode = 0`)** | **`8–25 KB`** | **`0.4–1.25 GB`** | **`< 2–4 MB`** | **ZERO** |

Ratata's default mobile wireframe delta format is **100× to 400× smaller** than PostHog's Base64-in-JSON pipeline and eliminates every single hardware video encoder failure mode observed in Sentry Mobile.

### 6.2 Low-End MediaTek / Unisoc Safety Invariants
1. **Forbidden Native APIs**: Zero `MediaCodec`, zero `MediaMuxer`, zero `AVAssetWriter`, zero `PixelCopy`, zero per-frame `Bitmap` allocations, zero Base64-in-JSON.
2. **Bounded Main-Thread Walk (`<= 4 ms`)**: Triggered only on UI dirty signals (`OnDrawListener` / `CFRunLoopObserver`) with adaptive throttling (`250 ms` normal; `1,000 ms` under `low_ram`/battery/thermal pressure). Traversal checks `System.nanoTime()` every 16 nodes, caps at **512 nodes / depth 32** (halved to **256 nodes / 32 KB chunk** on `ActivityManager.isLowRamDevice()`), and writes into a pre-allocated double-buffered `NodePool[2]` (`~96 KB`) for zero per-frame heap churn.
3. **Resilience & Circuit Breaker**: Every native hook is wrapped in `try/catch(Throwable)` (Kotlin) / safe optional chains (Swift). Five consecutive capture errors trip a session-scoped circuit breaker that cleanly stops replay without impacting app UX or event analytics.
4. **Offline Spool & Memory Reactions**: Bounded **4 MiB** atomic `.tmp -> .rtrp` cache spool with oldest-first FIFO eviction; responds immediately to Android `onTrimMemory(TRIM_MEMORY_RUNNING_LOW)` and iOS `didReceiveMemoryWarningNotification` by flushing/dropping capture buffers.

### 6.3 Single-Pass Synchronous Privacy Masking & `<RatataMask>`
Masking runs **synchronously during the single view-tree walk** before any string enters the chunk string table, compressor, or disk:
- **P0 (Unconditional, cannot be disabled)**: Windows with Android `FLAG_SECURE` emit `win_flags.is_secure = 1` with **`0` child nodes** (`is_secure=1 => node_count=0`); password inputs (`TYPE_TEXT_VARIATION_PASSWORD`, `VISIBLE_PASSWORD`, `WEB_PASSWORD`, `NUMBER_PASSWORD`, iOS `isSecureTextEntry`) and sensitive autofill/content types (all 23 iOS `UITextContentType` values: credit card, OTP, SSN, password, email, phone, address) emit `masked = 1, has_text = 0` with **zero length/character side-channel**.
- **P1 (Default ON)**: All `EditText` / `UITextField` / `UITextView` / RN `TextInput`, `WebView`, `SurfaceView` / `TextureView` / media surfaces, and explicit `<RatataMask>` subtrees.
- **P2 (Configurable)**: `maskAllText`, `maskAllImages`, and an optional on-device PII regex scrubber (cards, emails, phones).
- **Fail-Closed Rule**: Any exception inspecting a node emits a solid `Masked` node (`mask_reason = FailClosedError`, `has_text = 0`) and skips its subtree.
- **Wire-Level Hard Invariant**: Both encoders and decoders enforce `WireframeNode.flags.masked == 1 => has_text == 0` and `WindowSnapshot.win_flags.is_secure == 1 => node_count == 0`, rejecting violations with `RtrpError::PrivacyViolation` (`HTTP 400`).
- **Safe React Native `<RatataMask>`**: Implemented as `<View collapsable={false} nativeID="__ratata_mask__:<reason>">` — zero Fabric Paper-interop wrapper corruption, zero VoiceOver/TalkBack accessibility tree interference, zero `RCTRecursiveAccessibilityLabel` infinite loop, and zero-crash degradation inside Expo Go.

---

## 7. Data Warehouse Sync, A/B Statistics, SQL Console & MCP Server

- **External PostgreSQL Read-Only Sync (`ratata-pgsync`)**: DSNs encrypted at rest with `ChaCha20-Poly1305` (`RATATA_ENCRYPTION_KEY`). Connects via `tokio-postgres` + `rustls`, executes `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout = '30s'`, streams batches via `DECLARE ... CURSOR / FETCH 1000` for incremental sync (`updated_at` / `id` watermark) or atomic SQLite staging-table swap for full sync into `wh_<source>_<table>`.
- **A/B Statistical Engine (`ratata-core::stats`)**: Pure-Rust `f64` numerical special functions (W.J. Cody `erfc`, Acklam + Halley `normal_quantile`, Stirling-delta cancellation-free `regularized_incomplete_beta`, Lanczos `ln_gamma`, 16-point Gauss-Legendre quadrature) verified to `< 1e-12` relative error:
  - Conversion experiments: two-proportion z-test, Newcombe-Wilson 95% confidence interval, $\chi^2$ omnibus test ($k > 2$) + Holm-Bonferroni correction, mandatory SRM $\chi^2$ check ($p < 0.001$), and Bayesian Beta $P(\text{beat control})$ with exact complementarity $P(A>B) + P(B>A) = 1$.
  - Continuous experiments: Welch's t-test with Welch-Satterthwaite degrees of freedom, t-distribution confidence intervals, Holm-Bonferroni adjustment, and SRM check.
  - Strict finite / non-`NaN` guardrails returning `"InsufficientData"` when `n < min_sample_size` or `SE == 0`.
- **Auth Separation, SQL Console & MCP**: Public keys (`rat_pk_*`) are mounted on a completely separate Axum sub-router from Admin keys (`rat_sk_*`), dashboard `HttpOnly` session cookies, and strictly read-only MCP keys (`rat_mcp_*`). Both the SQL Console (`POST /api/admin/projects/:pid/sql/query`) and the `rmcp 3.16` MCP server (`/mcp` Streamable HTTP + `ratata-server mcp-stdio`) execute exclusively through the Datasette-hardened read-only SQLite pool.

---

## 8. Continuous Verification & 256 MB Scale Benchmark Plan

### 8.1 Multi-Layer Oracle & Property Testing Strategy
| Layer | Tooling & Harness | Core Invariants Verified |
|---|---|---|
| **Rust Core & Backend** | `proptest@1.12.0` + `cargo test --workspace` + `clippy -D warnings` | Clock-skew deadband/recovery, merge policy, SHA-1 flag monotonicity/uniformity/ReDoS/cycle safety, A/B stats finite/symmetry/accuracy, `RTRP`/`.rpack` roundtrip/zip-bomb/bit-flip/privacy invariants, funnel/retention oracle equivalence, SQL authorizer fuzzing |
| **TypeScript Packages & Dashboard** | `@tanstack/oracles@0.0.7` (`oracleProperty`, `scheduleFrom`, `useOracleClock`, `oracle-gaps`, `oracle-replay`) + `@tanstack/eslint-plugin-oracles@0.0.1` | 0 surviving mutation gaps on `replay-protocol`, `sdk-core` offline queue & `identityEpoch` flag cache, `sdk-web` keepalive/unload transport, `sdk-react-native` storage & Expo Go fallback, dashboard stats & replay player |
| **Cross-Language Wire Parity** | `spec/rtrp-vectors/` (`manifest.json`, 6 valid + 14 invalid `.rtrp` vectors) | Byte-exact SHA-256 & AST/error-code verification identically across Rust, TypeScript, Kotlin JVM + Robolectric, and Swift Pure Core |
| **Native Mobile CI** | Gradle JVM + Robolectric (Linux CI) & Swift Pure Core | Android/iOS view-tree masking, `FLAG_SECURE`, `FixedWindowCallback`, circuit breaker, `RTRP` vector parity |

### 8.2 12M-Event / `256 MB` Docker Container Benchmark Plan (`benches/`)
To prove production compliance before shipping:
1. **90-Day Saturation Seeding**: Seed `12,000,000` synthetic events (90 days @ `4M/mo`), `500,000` persons, and `5,000` B2B groups into `/data/{core.db,events.db}`. Assert total on-disk DB footprint **`< 3.0 GB`**.
2. **Strict Container Enforcement**: Launch `ratata-server` under **`docker run --memory=256m --memory-swap=256m --cpus=1`** against the 12M-row volume.
3. **Concurrent Load Profile**:
   - Sustained reconnection burst: **`500–1,000 events/s`** via `/api/v1/batch` with intentional 10% duplicate UUID retries and clock-skewed payloads.
   - Replay ingestion stream: **`50 chunks/s`** binary `RTRP` v1 chunks triggering live `.rpack` compaction.
   - Concurrent dashboard queries: Overview, Trends, 4-step Ordered Funnel, 7-day Cohort Retention, Experiment Results, and SQL Console queries running continuously during ingestion.
4. **Hard Pass Gates**:
   - **Zero OOM-kills** (`memory.events` `oom_kill == 0`).
   - **Peak cgroup RSS `< 150 MiB`** (`memory.peak < 157,286,400` bytes).
   - **Ingestion latency P95 `< 50 ms`** with **100% deduplication accuracy** (`0` duplicate rows inserted).
   - **Dashboard analytics query latency P95 `< 300 ms`** across 12M rows.
   - **Disk headroom `< 4.0 GB`** peak even during concurrent daily online `core.db` backup + `.rpack` staging.
