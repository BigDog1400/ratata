# Ratata — Wire Protocol, Auth, Feature Flags, `RTRP` v1 & `.rpack` Specification

> **Single Source of Truth (SSOT)** for HTTP ingestion, feature flag evaluation, authentication isolation, the unified **`RTRP` v1** binary session replay wire format, and the **`.rpack`** multi-session Tigris packfile container.
> Every byte offset, bitmask, limit, and error code in this document matches `crates/ratata-core/src/{timestamp,identity,flags,rtrp,rpack}.rs` and `spec/rtrp-vectors/` bit-for-bit.

---

## 1. Authentication, Key Classes & Router Isolation

Ratata enforces strict separation between public write keys and administrative/agent read credentials via dedicated Axum sub-routers and extractors.

### 1.1 Credential Classes
| Class | Format / Mechanism | Permitted Endpoints | Forbidden Endpoints (HTTP Status) |
|---|---|---|---|
| **Public Project Write Key** | `rat_pk_<32+ hex chars>` via `X-Ratata-Api-Key`, `Authorization: Bearer`, JSON `api_key`, or query `?api_key=` (for browser `sendBeacon` unload) | `POST /api/v1/capture`, `POST /api/v1/batch`, `POST /api/v1/flags/evaluate`, `POST /api/v1/replay/ingest` | ALL `/api/admin/*` and `/mcp` (`401 Unauthorized` / `403 Forbidden`) |
| **Admin Secret Key** | `rat_sk_<32+ hex chars>` via `Authorization: Bearer rat_sk_...` | ALL `/api/admin/*` and read-only `/mcp` | — |
| **MCP Read-Only Agent Key** | `rat_mcp_<32+ hex chars>` via `Authorization: Bearer rat_mcp_...` | `/mcp` (Streamable HTTP, strictly read-only tools) | ALL `/api/admin/*` write/config endpoints (`403 Forbidden`) |
| **Dashboard Session Cookie** | Signed `HttpOnly; SameSite=Lax` (`Secure` over HTTPS) cookie issued by `POST /api/auth/login` | ALL `/api/admin/*`, `GET /api/auth/me`, `POST /api/auth/logout` | — |
| **Unauthenticated Probe** | None | `GET /healthz` (`200 OK { "status": "ok" }` ONLY) | Detailed RSS/disk/cost telemetry is strictly on authenticated `GET /api/admin/health` |

### 1.2 Bootstrap & Cryptographic Storage
- **Initial Admin Bootstrap**: Created automatically from `RATATA_ADMIN_EMAIL` + `RATATA_ADMIN_PASSWORD` on first boot, or via `POST /api/auth/setup` strictly when zero admin users exist.
- **Key Hashing**: Raw API keys (`rat_pk_*`, `rat_sk_*`, `rat_mcp_*`) are returned once at creation and stored strictly as **SHA-256** digests (plus a short display prefix), verified in constant time (`subtle::ConstantTimeEq`).
- **Passwords & Warehouse DSNs**: Admin passwords use **Argon2id**; external PostgreSQL DSNs are encrypted at rest with **ChaCha20-Poly1305** (`RATATA_ENCRYPTION_KEY`).

---

## 2. Event Ingestion Protocol (`POST /api/v1/capture` & `POST /api/v1/batch`)

### 2.1 Transport & Framing
- **Endpoints**: `POST /api/v1/capture` (single event or batch) and `POST /api/v1/batch` (batch envelope).
- **Content-Type**: `application/json` or `text/plain` (CORS-simple request for browser `navigator.sendBeacon` / `fetch(..., { keepalive: true })` unload without preflight).
- **Content-Encoding**: `identity` (uncompressed), `gzip`, or `zstd`.
- **Hard Body Limit**: **`4 MiB` (`4,194,304` bytes)** → exceeding returns `413 Payload Too Large`.

### 2.2 Request & Response Schema
```json
{
  "api_key": "rat_pk_0123456789abcdef0123456789abcdef",
  "sent_at": "2026-12-21T04:00:00.000Z",
  "batch": [
    {
      "uuid": "01941234-5678-7abc-8def-0123456789ab",
      "event": "$pageview",
      "distinct_id": "user_123",
      "timestamp": "2026-12-21T03:59:58.000Z",
      "offset": null,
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

- **Field Rules**:
  - `uuid`: Client-generated immutable **UUIDv7** string (server generates UUIDv7 only if omitted; SDKs MUST always generate and persist `uuid` on capture so offline retries deduplicate cleanly).
  - `event`: Non-empty UTF-8 string (max 256 chars).
  - `distinct_id`: Non-empty UTF-8 string (max 400 chars).
  - `timestamp` (optional): RFC 3339 / ISO 8601 / RFC 2822 / `YYYY-MM-DD` / Unix epoch seconds or milliseconds string.
  - `offset` (optional): Milliseconds elapsed before `now` (`i64`).
  - `seq` (optional): Monotonic `u64` per-session sequence tie-breaker used alongside `(ts_ms, seq, uuid)` (`EventOrderKey`).
- **Reserved Special Events & Properties**:
  - Events: `$pageview`, `$pageleave`, `$screen` (`$screen_name`), `$identify`, `$create_alias` (`alias`), `$groupidentify` (`$group_type`, `$group_key`, `$group_set`), `$feature_flag_called` (`$feature_flag`, `$feature_flag_response`).
  - Properties: `$session_id`, `$window_id`, `$device_id`, `$groups`, `$set`, `$set_once`, `$anon_distinct_id`, `$ignore_sent_at`, `$active_feature_flags`, `$feature/<key>`, plus 44 `$initial_*` write-once mappings (`$browser`, `$os`, `$os_version`, `$device_type`, `$current_url`, `$pathname`, `$referrer`, `$referring_domain`, `$screen_width`, `$screen_height`, `$viewport_width`, `$viewport_height`, `$app_*`, `utm_*`, `gclid`, `fbclid`, `msclkid`, `ttclid`, etc.) and `$os <-> $os_name` mirroring.
- **HTTP Responses**:
  - `202 Accepted`: `{ "accepted": N, "deduplicated": M, "warnings": ["..."] }`
  - `400 Bad Request`: Malformed JSON or missing required fields.
  - `401 Unauthorized`: Invalid or missing `rat_pk_*`.
  - `413 Payload Too Large`: Body exceeds `4 MiB`.
  - `429 Too Many Requests`: Bounded ingest channel (`4,096` events) saturated; includes `Retry-After: <seconds>`.

### 2.3 Clock-Skew Resolution Algorithm (With 5-Second Deadband)
Given `(timestamp, offset_ms, sent_at, ignore_sent_at, server_now)` and `TimestampConfig` (`transit_deadband_ms = 5_000`, `future_clamp_cutoff_ms = 300_000` [5 min default; `posthog_compat = 23h`], `min_year = 1970`, `max_year = 9999`):

1. **Precedence 1 (`offset_ms`)**: If `offset_ms` is present and `server_now.checked_sub_signed(TimeDelta::try_milliseconds(offset_ms))` succeeds → `ts = server_now - offset_ms` (`source = offset`). Out-of-range overflow offsets are ignored gracefully and fall through.
2. **Precedence 2 (`timestamp` + `sent_at`, `!ignore_sent_at`)**:
   - Parse `timestamp` via zero-panic UTF-8-safe parser.
   - Compute `skew = sent_at - server_now` (`skew_ms = skew.num_milliseconds()`).
   - **5,000 ms Deadband (`PostHog#98250` fix)**: If `skew_ms.unsigned_abs() <= transit_deadband_ms` → keep `ts = client_ts` (`source = client_timestamp`, `skew_applied = false`).
   - Otherwise → `ts = client_ts.checked_sub_signed(skew)` (`source = sent_at_skew`, `skew_applied = true`). Overflow falls back to `client_ts`.
3. **Precedence 3 (`timestamp` alone / `$ignore_sent_at == true` / missing `sent_at`)**: `ts = client_ts` (`source = client_timestamp`).
4. **Precedence 4 (Fallback)**: `ts = server_now` (`source = now`).
5. **Post-Guards (Strict Order)**:
   - **Future clamp**: If `ts > server_now + future_clamp_cutoff_ms` → clamp `ts = server_now` (`clamped_future = true`).
   - **Year bounds**: If `ts.year() < min_year || ts.year() > max_year` → clamp `ts = UNIX_EPOCH` (`clamped_bounds = true`).

### 2.4 Idempotent Deduplication (`PostHog#5356` Fix)
Events are deduplicated strictly on **`(project_id, uuid_bytes_16)`** in `events.db`'s `WITHOUT ROWID` table `event_dedup`. Re-sending an offline event hours later with a new `sent_at` never creates a duplicate row.

### 2.5 Identity Blocklist & Merge Invariants
- **Case-Insensitive Illegal `distinct_id`s** (bare, `'single-quoted'`, or `"double-quoted"`, with both outer and inner whitespace trimmed around matching quote pairs — e.g. `"  anonymous  "`, `" 'null' "`, `"' null '"`): `anonymous`, `guest`, `distinctid`, `distinct_id`, `id`, `not_authenticated`, `email`, `undefined`, `true`, `false`.
- **Case-Sensitive Illegal `distinct_id`s** (bare, `'...'`, or `"..."`, trimmed outer & inner): `[object Object]`, `NaN`, `None`, `none`, `null`, `0`, `undefined`, `$posthog_cookieless`, `$ratata_cookieless`, plus whitespace-only strings.
- **Unmergeable Condition**: Illegal OR contains `\0` OR `> 400` Unicode scalar values.
- **Person Merge Invariant**: On `$identify` / `$create_alias` between `primary` and `secondary`:
  - If either `distinct_id` is unmergeable → `RejectIllegalDistinctId` + warning.
  - If `secondary` resolves to an already-identified person (`secondary.is_identified == true`) — whether `primary` resolves to a different existing person `(Some(p), Some(s))` OR is brand new `(None, Some(s))` → **`RefuseAlreadyIdentified { primary_person_id: Option<PersonId>, secondary_person_id, warning }`** (NEVER merge two distinct already-identified users or hijack-attach a new `distinct_id` onto an already-identified secondary person).
  - If `secondary.is_identified == false` → `AttachDistinctId` (when `primary` is `None`) or `MergeIntoPrimary` (when `primary` is `Some(p)`; `primary` wins `$set` conflicts; earlier `created_at` wins `$initial_*` write-once keys).

---

## 3. Feature Flag Evaluation Protocol (`POST /api/v1/flags/evaluate`)

### 3.1 HTTP Contract
- **Auth**: `rat_pk_*` (single-actor evaluation only; cannot list or mutate flags).
- **Request**:
  ```json
  {
    "api_key": "rat_pk_...",
    "distinct_id": "user_123",
    "anon_distinct_id": "01941234-...",
    "groups": { "company": "acme" },
    "person_properties": { "plan": "pro", "app_version": "2.4.1" },
    "group_properties": { "company": { "seats": 25 } },
    "only_evaluate_flags": ["flag_a", "exp_b"]
  }
  ```
- **Response (`200 OK`)**:
  ```json
  {
    "flags": { "flag_a": true, "exp_b": "variant_1" },
    "payloads": { "exp_b": { "color": "blue" } },
    "errors_while_computing_flags": false,
    "request_id": "01941234-..."
  }
  ```

### 3.2 Deterministic 60-Bit SHA-1 Bucketing
```text
LONG_SCALE = 0x0fff_ffff_ffff_ffff  (1_152_921_504_606_846_975)
hash_input = "{prefix}.{hashed_identifier}{salt}"   // UTF-8 bytes
digest     = SHA1(hash_input)                       // 20 bytes
hash_val   = u64::from_be_bytes(digest[0..8]) >> 4  // top 15 hex nibbles (60 bits)
float_hash = (hash_val as f64) / (LONG_SCALE as f64) // in [0.0, 1.0]
```
- **Verified Golden Test Vectors**:
  - `flag_hash("my-flag", "user_123", "")` → `hash_val = 140_752_823_262_074_654` (`0x1f40df26fab571e`), `float_hash = 0.1220836134113677`.
  - `flag_hash("my-flag", "user_123", "variant")` → `hash_val = 485_276_232_410_491_136` (`0x6bc0c298ac46900`), `float_hash = 0.4209100363480280`.
- **Rollout Check (`salt = ""`)**: Non-finite or `<= 0.0` → `false`; `>= 100.0` → `true` (short-circuit); else `float_hash <= percentage / 100.0`.
- **Multivariate Selection (`salt = "variant"`)**: Accumulate `cumulative_pct += v.rollout_percentage` across positive finite variants in order; select first variant with `float_hash < cumulative_pct / 100.0` (mapping the right boundary `float_hash == 1.0` to the final positive variant when `cumulative_pct >= 100.0 - 1e-12`).
- **Holdout Check**: Hashes `"holdout.{actor}"` via `holdout_hash(actor, "")` (prefix `"holdout"`, empty salt) and returns variant key `"holdout-{id}"` when bucketed inside `exclusion_percentage`.

### 3.3 Evaluation Precedence & Property Operators
1. **Cycle & Dependency Safety**: DFS `visiting` set + memoization across flag dependencies (`FlagEvaluatesTo`) in BOTH `super_groups` and `groups`; dependency errors (`cycle_detected`, `missing_dependency`) short-circuit BEFORE `filter.negation` (never inverted to `true`), and `cycle_detected` aborts evaluation immediately returning `Bool(false)` (`reason = cycle_detected`, `errors_while_computing_flags = true`) without falling through or being overwritten by `missing_dependency`.
2. **Active Check**: `!active || deleted` → `Bool(false)` (`flag_disabled`).
3. **Super Conditions (`super_groups`)** → **Holdout (`holdout`)** → **Release Conditions (`groups`)** with **variant-override conditions prioritized** ahead of default-rollout conditions while preserving original indices.
4. **Actor Identifier Resolution**: Group key (if condition or flag `aggregation_group_type_index ∈ 0..=4`) → `hash_key_overrides[flag_key]` (if `ensure_experience_continuity`) → `distinct_id`.
5. **Property Operators**: `exact` (exact 64-bit integer comparison before float fallback), `is_not`, `icontains`, `not_icontains`, `starts_with`, `not_starts_with`, `ends_with`, `not_ends_with`, `regex`, `not_regex` (exact compiled-automaton ReDoS protection with two-stage pre-HIR syntax-only AST class validation and zero AST repeat-cost heuristics on linear patterns: standard linear patterns enforce structural anti-HIR-bomb bounds `MAX_REGEX_PATTERN_LEN = 4_096`, `MAX_REGEX_HAYSTACK_LEN = 16_384`, `MAX_REGEX_AST_DEPTH = 64`, `MAX_LINEAR_AST_NODES = 1_024`, `MAX_LINEAR_CHAR_CLASSES = 64`, `MAX_LINEAR_CHAR_CLASS_BYTES = 256`, two-stage `regex_syntax::ast::parse::ParserBuilder` pre-translation validation (`MAX_PARSED_NESTED_BRACKETS = 4` globally and `0` under case-insensitive Unicode, `MAX_PARSED_CLASS_SET_OPS = 4` globally and `0` under case-insensitive Unicode, `MAX_LINEAR_PARSED_CLASS_ATOMS = 16`, `MAX_PARSED_CLASS_ITEMS = 256`, case-insensitive Unicode guards rejecting wide ranges `> MAX_CASEI_RANGE_SPAN = 4_096`, all nested brackets, negated bracketed Perl/ASCII classes, negated or full-plane Unicode properties, measuring canonicalized merged-class fold scalars prior to case-folding, and capping cumulative `MAX_LINEAR_CASEI_UNICODE_CLASS_FOLDS = 4` / `MAX_LINEAR_CASEI_FOLD_SCALARS = 40_000`) prior to `TranslatorBuilder` + `MAX_PARSED_CLASS_RANGES = 2_400`, compile directly from HIR to a `REGEX_SIZE_LIMIT_BYTES = 64 KiB` forward Thompson `NFA` (`WhichCaptures::None`, `utf8 = true`), execute through a step-budgeted zero-clear lazy `hybrid::dfa::DFA` (`REGEX_DFA_SIZE_LIMIT_BYTES = 256 KiB` strict cache, `minimum_cache_clear_count = 0`, `minimum_bytes_per_state = None`, `unicode_word_boundary = true`, `specialize_start_states = false`, explicit `next_eoi_state`, `MAX_DFA_BYTE_STEPS = 65_536`, `MAX_DFA_DETERMINIZE_WORK = 48_000` charging `nfa_transition_cost + alphabet_len + 96` on every cache miss), and fall back after dropping the DFA+cache to a pure-Rust runtime-step-counted Thompson NFA simulator sharing one combined work ceiling (`MAX_NFA_RUNTIME_STEPS = 120_000` minus `2×` spent DFA determinization work and DFA byte steps, binary-searched `Sparse` probes, `4×` Unicode word-boundary weight, exact `utf8empty` char-boundary parity, zero unbounded PikeVM fallback); fancy patterns using lookarounds/backreferences/atomic groups enforce `MAX_FANCY_PATTERN_LEN = 512`, `MAX_FANCY_HAYSTACK_LEN = 1_024`, `MAX_FANCY_AST_NODES = 64`, `MAX_FANCY_CHAR_CLASSES = 16`, `MAX_FANCY_CHAR_CLASS_BYTES = 128`, `MAX_FANCY_REPEATS = 8`, `MAX_FANCY_REPEAT_BOUND = 32`, `MAX_FANCY_EXPANDED_COST = 64`, `MAX_REGEX_LOOKAROUNDS = 2` non-nested/non-repeated lookarounds without unbounded quantifiers, no nested repeats or repeated `\K`/`\R`/`\G`/`\Z`/backref/fancy-assertion constructs, exact `tree.backrefs` parity for `BackrefExistsCondition`, pre-HIR AST validation on every `Expr::Delegate` (including `hard == true` and `{0}` repeats, with `MAX_FANCY_PARSED_CLASS_ATOMS = 8`, `MAX_FANCY_CASEI_UNICODE_CLASS_FOLDS = 2`, `MAX_FANCY_CASEI_FOLD_SCALARS = 32_768` with `2×`/`3×` `BackwardsDelegate` multi-parse scalar accounting for non-capturing/capturing variable lookbehinds, and `MAX_PARSED_CLASS_RANGES = 2_400` charged per occurrence), and compile every delegatable forward/reverse sub-expression via `thompson::Compiler` with `.optimize(false)` + `.seek(false)` enforcing `MAX_FANCY_DELEGATE_COUNT = 8`, `MAX_FANCY_DELEGATE_NFA_STATES = 1_024` (preventing `BoundedBacktracker -> PikeVM` fallback), `MAX_FANCY_TOTAL_NFA_STATES = 1_536`, `MAX_FANCY_TOTAL_NFA_BYTES = 48 KiB`, `REGEX_FANCY_SIZE_LIMIT_BYTES = 32 KiB`, tightly sized `REGEX_FANCY_DFA_SIZE_LIMIT_BYTES = 64 KiB` (`clamp(32 * states + 6 KiB, 8 KiB..=64 KiB)`), `REGEX_MAX_PROG_SIZE = 1_000`, and dynamic `effective_backtrack_limit = (MAX_FANCY_WORK_BUDGET / per_segment_work).saturating_sub(1).min(REGEX_BACKTRACK_LIMIT)` (`MAX_FANCY_WORK_BUDGET = 750_000`, `REGEX_BACKTRACK_LIMIT = 2_000`, `3×`/`8×` forward non-`ClassSeq` delegate weighting doubled when capturing, and `6×` reverse-lookbehind forward capture-extraction weighting); invalid, disallowed, oversized, or budget-exceeded patterns/haystacks fail closed returning `false` for **both** `regex` and `not_regex`), `gt`, `gte`, `lt`, `lte`, `between`, `not_between`, `semver_{eq,neq,gt,gte,lt,lte,tilde,caret,wildcard}` (SemVer 2.0.0 §10 build-metadata precedence invariance; bare `semver_wildcard` without `*`/`x` matches exact version), `is_set`, `is_not_set`, `is_date_{exact,before,after}` (ISO 8601 + epoch + relative `-7d`/`-24h`/`-3m`/`-1y`), `in`, `not_in`, `cohort`, `flag_evaluates_to`.
6. **Payload Lookup**: `FlagValue::Variant(k)` → `payloads[k]`; `FlagValue::Bool(true)` → `payloads["true"]`; `FlagValue::Bool(false)` → `None`.

---

## 4. Unified Binary Session Replay Protocol (`RTRP` v1)

### 4.1 HTTP Ingestion Endpoint (`POST /api/v1/replay/ingest`)
- **Content-Type**: `application/vnd.ratata.rtrp+bin` (preferred), `application/octet-stream`, or `text/plain` (raw binary bytes for browser unload `sendBeacon` with `?api_key=rat_pk_...`).
- **Headers**: `X-Ratata-Api-Key: rat_pk_...` (or `Authorization: Bearer rat_pk_...` / `?api_key=...`), optional `Idempotency-Key: <session_id>:<window_id>:<chunk_seq>`.
- **Body**: Single complete binary **`RTRP` v1** chunk.
- **Responses**:
  - `202 Accepted`: `{ "session_id": "...", "window_id": "...", "chunk_seq": N, "deduplicated": false }`
  - `400 Bad Request`: Invalid magic/version/flags/header/CRC-32/UTF-8/privacy invariant.
  - `413 Payload Too Large`: `compressed_len > 524,288` or `uncompressed_len > 2,097,152` or actual decompressed overflow (zip bomb).
  - `429 Too Many Requests`: Backpressure (`Retry-After`).

### 4.2 Hard Limits & Primitive Wire Encodings
| Constant | Value | Rationale |
|---|---:|---|
| `RTRP_MAGIC` | `b"RTRP"` (`0x52 0x54 0x52 0x50`) | Fast 4-byte framing check |
| `RTRP_VERSION` | `1` (`0x01`) | Wire format version |
| `RTRP_MIN_HEADER_LEN` | `69` bytes (`+ sdk_ver_len`) | Fixed uncompressed metadata fields |
| `MAX_UNCOMPRESSED_LEN` | `2,097,152` bytes (2 MiB) | Anti-OOM zip-bomb cap on 256 MB server |
| `MAX_COMPRESSED_LEN` | `524,288` bytes (512 KiB) | Single-chunk ingress cap |
| `MAX_SDK_VER_LEN` | `32` bytes | Bounded UTF-8 SDK version string |
| `ZSTD_WINDOW_LOG_MAX` | `22` (4 MiB sliding window) | Defeats Zstd 2 GB window-memory bombs |
| `MAX_DECOMPRESS_INITIAL_CAP` | `65,536` bytes (64 KiB) | Caps initial `Vec::with_capacity` before reading payload |
| `MAX_RECORDS_PER_CHUNK` | `65,536` | Anti-OOM collection bound |
| `MAX_WINDOWS_PER_KEYFRAME` | `64` | Anti-OOM collection bound |
| `MAX_NODES_PER_WINDOW` | `4,096` | Anti-OOM collection bound |
| `MAX_MASK_REGIONS_PER_RECORD` | `1,024` | Anti-OOM collection bound |
| `MAX_TILES_PER_FRAME` | `256` | Anti-OOM collection bound |
| `MAX_STRINGS_PER_APPEND` | `4,096` (each `<= 4,096` UTF-8 bytes) | Anti-OOM collection bound |

- **Fixed-width integers**: **Little-Endian** (`u16 LE`, `u32 LE`, `u64 LE`).
- **Colors (`rgba: u32 LE`)**: Logically packed `0xRR_GG_BB_AA` (`R = v >> 24`, `G = (v >> 16) & 0xFF`, `B = (v >> 8) & 0xFF`, `A = v & 0xFF`), transmitted as 4 little-endian bytes `[A, B, G, R]`.
- **`uvarint` (Unsigned LEB128 for `u64`)**: 7 payload bits/byte, MSB `0x80` continuation bit, 1–10 bytes canonical minimal encoding. Decoder rejects `i == 9 && byte > 0x01` (`varint_overflow`) and EOF mid-sequence (`unexpected_eof`). Narrowing to `u32` rejects `> u32::MAX` (`integer_out_of_range`).
- **`svarint` (ZigZag Signed LEB128 for `i64` / `i32`)**:
  - `zigzag_encode(v: i64) -> u64 = ((v << 1) ^ (v >> 63)) as u64`
  - `zigzag_decode(u: u64) -> i64 = ((u >> 1) as i64) ^ 0i64.wrapping_sub((u & 1) as i64)`
  - Narrowing to `i32` validates `i32::try_from(v)` (`integer_out_of_range`).
- **Checksum (`crc32: u32 LE`)**: IEEE 802.3 / ISO 3309 CRC-32 (`0xEDB88320`, `crc32fast`).

### 4.3 Envelope Byte Layout

#### 1. Fixed Prefix (`6` bytes, offsets `0..6`)
| Offset | Size | Field | Type | Specification |
|---|---:|---|---|---|
| `0..4` | 4 | `magic` | `[u8; 4]` | `b"RTRP"` (`0x52, 0x54, 0x52, 0x50`) → else `invalid_magic` |
| `4` | 1 | `version` | `u8` | `0x01` → else `unsupported_version` |
| `5` | 1 | `flags` | `u8` | Bit layout below |

**`flags: u8` Bit Layout**:
- `bits 1:0` (`flags & 0x03`): `compression` — `0 = none`, `1 = zstd`, `2 = deflate_raw` (RFC 1951), `3 = gzip` (RFC 1952).
- `bits 3:2` (`(flags >> 2) & 0x03`): `capture_mode` — `0 = mobile_wireframe`, `1 = mobile_wireframe_tiles`, `2 = web_rrweb_ndjson`, `3 = reserved` (MUST reject → `invalid_capture_mode`).
- `bit 4` (`0x10`): `has_crc32` (`1` = 4-byte IEEE CRC-32 trailer present; `0` = absent).
- `bit 5` (`0x20`): `is_final` (`1` = final chunk of session/window).
- `bit 6` (`0x40`): `has_full_snapshot` (`1` = chunk contains at least one `Keyframe` or web `FullSnapshot`).
- `bit 7` (`0x80`): `reserved` — MUST be `0` (MUST reject non-zero → `reserved_flag_bit_set`).

#### 2. Uncompressed O(1) Header (`2 + header_len` bytes, offsets `6 .. 8 + header_len`)
| Abs Offset | Rel Offset | Size | Field | Type | Validation |
|---|---|---:|---|---|---|
| `6..8` | — | 2 | `header_len` | `u16 LE` | Must satisfy `header_len >= 69 + sdk_ver_len` → else `header_too_short` |
| `8..24` | `0..16` | 16 | `session_id` | `[u8; 16]` | Raw UUIDv7 bytes (RFC 9562 big-endian order) |
| `24..40` | `16..32` | 16 | `window_id` | `[u8; 16]` | Raw UUIDv7 bytes, or `[0u8; 16]` when unset |
| `40..44` | `32..36` | 4 | `chunk_seq` | `u32 LE` | Monotonic sequence `0, 1, 2, ...` per `(session_id, window_id)` |
| `44..52` | `36..44` | 8 | `base_ts_ms` | `u64 LE` | UTC epoch ms of chunk start |
| `52..60` | `44..52` | 8 | `end_ts_ms` | `u64 LE` | UTC epoch ms of chunk end; MUST satisfy `end_ts_ms >= base_ts_ms` → else `invalid_time_range` |
| `60` | `52` | 1 | `platform` | `u8` | `1=android, 2=ios, 3=web, 4=rn_android, 5=rn_ios` → else `invalid_platform` |
| `61..63` | `53..55` | 2 | `viewport_w` | `u16 LE` | Logical width (dp/pt/CSS px) |
| `63..65` | `55..57` | 2 | `viewport_h` | `u16 LE` | Logical height (dp/pt/CSS px) |
| `65..67` | `57..59` | 2 | `density_x100` | `u16 LE` | Pixel density × 100 (e.g., `275` = 2.75x) |
| `67` | `59` | 1 | `orientation` | `u8` | `0=portrait, 1=landscape_left, 2=portrait_upside_down, 3=landscape_right` → else `invalid_orientation` |
| `68` | `60` | 1 | `sdk_ver_len` | `u8` | `<= 32` → else `sdk_version_too_long` |
| `69 .. 69+L` | `61 .. 61+L` | `L` | `sdk_ver` | `[u8; L]` | Valid UTF-8 → else `invalid_utf8` |
| `69+L .. 73+L` | `61+L .. 65+L` | 4 | `uncompressed_len` | `u32 LE` | `<= 2,097,152` → else `uncompressed_too_large` |
| `73+L .. 77+L` | `65+L .. 69+L` | 4 | `compressed_len` | `u32 LE` | `<= 524,288` → else `compressed_too_large`; when `compression==0`, MUST equal `uncompressed_len` → else `length_mismatch` |
| `77+L .. 8+header_len` | `69+L .. header_len` | `E` | `extensions` | `[u8; E]` | Optional unknown future header bytes; decoders skip cleanly & preserve for inspection |

#### 3. Compressed Payload & 4. Optional CRC-32 Trailer
- `payload_start = 8 + header_len`, `payload_end = payload_start + compressed_len`, `total_wire_len = payload_end + (4 if has_crc32 else 0)`.
- Single-chunk decode rejects `< total_wire_len` (`truncated`) and `> total_wire_len` (`trailing_bytes`).
- **Mandatory Validation Order**:
  1. Prefix & `flags` (`magic`, `version`, `reserved`, `capture_mode`).
  2. Header bounds, fields, hard caps (`uncompressed_len`, `compressed_len`, `None` equality), total length.
  3. **IEEE CRC-32 BEFORE decompression** (when `has_crc32 == 1`): `crc32fast::hash(&frame[..payload_end])` MUST equal trailing `u32 LE` → else `crc_mismatch`.
  4. **Streaming Zip-Bomb-Safe Decompression**:
     - `cap = min(header.uncompressed_len, MAX_UNCOMPRESSED_LEN)`.
     - Allocate `Vec::with_capacity(min(cap, 65_536))` and read via a fixed 8 KiB stack buffer with capped exact growth (`out.capacity() <= cap <= 2,097,152`, strictly `<= 2.00 MiB`, never doubling to `4 MiB`).
     - When `out.len() == cap`, probe 1 sentinel byte on the stack; if `read(&mut probe) > 0` → `decompressed_overflow`.
     - Reject empty compressed streams (`compressed_len == 0`) for all compressed codecs (`decompression_failed`).
     - For `gzip`, decode all RFC 1952 members (`MultiGzDecoder`) under the same hard cap (defeating multi-member zip-bomb / privacy-bypass smuggling).
     - For `zstd`, require standard frame magic (`0xFD2FB528`, rejecting leading skippable frames), `window_log_max(22)`, and `single_frame()`.
     - After clean EOF, verify **zero unconsumed trailing bytes** remain in `compressed` across `deflate_raw`, `gzip`, and `zstd` → else `decompression_failed`.
     - If `decompressed.len() < header.uncompressed_len` → `decompressed_length_mismatch`.
  5. Payload schema decode & hard privacy invariant validation.

### 4.4 Payload Mode `2`: `web_rrweb_ndjson`
- Valid UTF-8 (`invalid_utf8`). Empty payload (`0` bytes) yields an empty event list.
- Each `\n`-delimited line (trailing `\n` stripped, optional `\r` tolerated on decode; encoders MUST emit `\n` after every line) MUST parse as a JSON Object (`Value::Object(_)`) representing `@rrweb/types` `eventWithTime` → else `invalid_ndjson`.

### 4.5 Payload Modes `0 | 1`: Mobile Binary Record Stream
Sequential frames until exact EOF:
```text
[record_type: u8] [delta_ts_ms: uvarint(u64)] [payload_len: uvarint(u32)] [payload: [u8; payload_len]]
```
- Known record types (`0x00..=0x0A`, `0x0F`) MUST consume all `payload_len` bytes → else `trailing_record_bytes`.
- Unknown record types (`0x0B..=0x0E`, `0x10..=0xFF`) MUST be preserved as `Unknown { record_type, raw_payload }` and skipped by advancing `payload_len` bytes (forward compatibility). Encoders MUST reject `Unknown` carrying any defined known record tag (`0x00..=0x0A`, `0x0F`) → `invalid_enum_value`.

#### `WireframeNode` Binary Layout
Core fields (always present in exact order):
`node_id: uvarint(u32)`, `parent_id: uvarint(u32)` (`0` = root), `kind: u8`, `flags: u16 LE`, `x: svarint(i32)`, `y: svarint(i32)`, `w: uvarint(u32)`, `h: uvarint(u32)`.

`NodeKind` (`kind: u8`): `0=container, 1=text, 2=input, 3=button, 4=image, 5=scroll, 6=switch, 7=check_radio, 8=slider, 9=web_view, 10=modal, 11=nav_bar, 12=icon, 13=masked, 14=media_surface, 15=list_item, 16..=255=unknown_<N>`.

**`WireframeNode.flags: u16 LE` & Strict Ascending Optional Fields (`bit 4` → `bit 12`)**:
| Bit | Mask | Constant | Optional Wire Fields (emitted ONLY when bit == 1) |
|---:|---|---|---|
| `0` | `0x0001` | `NODE_FLAG_VISIBLE` | *(flag only)* |
| `1` | `0x0002` | `NODE_FLAG_MASKED` | *(flag only — **HARD INVARIANT: bit 1 == 1 ⇒ bit 9 MUST be 0**)* |
| `2` | `0x0004` | `NODE_FLAG_CLIPPED` | *(flag only)* |
| `3` | `0x0008` | `NODE_FLAG_CLICKABLE` | *(flag only)* |
| `4` | `0x0010` | `NODE_FLAG_HAS_BG` | `bg_rgba: u32 LE` |
| `5` | `0x0020` | `NODE_FLAG_HAS_FG` | `fg_rgba: u32 LE` |
| `6` | `0x0040` | `NODE_FLAG_HAS_BORDER` | `border_rgba: u32 LE`, `border_w_dp: u8` |
| `7` | `0x0080` | `NODE_FLAG_HAS_RADIUS` | `radius_dp: u8` |
| `8` | `0x0100` | `NODE_FLAG_OPACITY_LT_1` | `opacity: u8` (`0..=255`) |
| `9` | `0x0200` | `NODE_FLAG_HAS_TEXT` | `text_sid: uvarint(u32)`, `font_sp: u8`, `text_style: u8` (`bits 1:0 align` [0=start,1=center,2=end,3=justify], `bit 2 bold`, `bit 3 italic`, `bit 4 underline`, `bit 5 strikethrough`, `bits 7:6 reserved=0`) |
| `10` | `0x0400` | `NODE_FLAG_HAS_SCROLL` | `scroll_x: svarint(i32)`, `scroll_y: svarint(i32)` |
| `11` | `0x0800` | `NODE_FLAG_HAS_TEST_ID` | `test_id_sid: uvarint(u32)` |
| `12` | `0x1000` | `NODE_FLAG_HAS_MASK_REASON` | `mask_reason: u8` (`0=unspecified, 1=password_input, 2=sensitive_input, 3=text_input_default, 4=explicit_mask, 5=flag_secure, 6=web_view_or_media, 7=all_text_policy, 8=all_images_policy, 9=pii_scrubber, 10=fail_closed_error, 11..=255=unknown_<N>`) |
| `13` | `0x2000` | `NODE_FLAG_FOCUSED` | *(flag only)* |
| `14` | `0x4000` | `NODE_FLAG_CHECKED` | *(flag only)* |
| `15` | `0x8000` | `NODE_FLAG_DISABLED` | *(flag only)* |

#### Hard Privacy Invariants (Enforced on Encode AND Decode → `privacy_violation`)
1. `WireframeNode`: `(flags & NODE_FLAG_MASKED) != 0` AND `(flags & NODE_FLAG_HAS_TEXT) != 0` (or `text.is_some()`) → **`Err(PrivacyViolation { node_id })`**.
2. `WindowSnapshot` (`Keyframe`): `(win_flags & 0x02 /* WIN_FLAG_SECURE */) != 0` AND `node_count > 0` → **`Err(PrivacyViolation { node_id: 0 })`**.
3. `NodeUpdate` (`DeltaFrame`): `CHG_FLAGS` sets `NODE_FLAG_MASKED` AND (`NODE_FLAG_HAS_TEXT` is set OR `CHG_TEXT` is set) → **`Err(PrivacyViolation { node_id })`**.

#### All 12 Mobile Record Schemas
1. **`0x00 SessionMeta`**: `os_ver_sid: uvarint(u32)`, `device_model_sid: uvarint(u32)`, `app_ver_sid: uvarint(u32)`, `total_ram_mb: uvarint(u32)`, `device_flags: u8` (`bit0=low_ram, bit1=power_save, bit2=thermal_throttled`), `mask_policy: u8` (`bit0=mask_all_text_inputs, bit1=mask_all_text, bit2=mask_all_images, bit3=pii_scrubber`), `clock_skew_hint_ms: svarint(i64)`.
2. **`0x01 Keyframe`**: `window_count: uvarint(u32)` (`<= 64`), repeated `WindowSnapshot`: `win_id: uvarint(u32)`, `win_flags: u8` (`bit0=is_dialog, bit1=is_secure [MUST have node_count==0], bit2=has_dim_backdrop, bit3=is_focused`), `x: svarint(i32)`, `y: svarint(i32)`, `w: uvarint(u32)`, `h: uvarint(u32)`, `dim_alpha: u8`, `node_count: uvarint(u32)` (`<= 4096`), `nodes: [WireframeNode; node_count]`.
3. **`0x02 DeltaFrame`**: `win_id: uvarint(u32)`, `removed_count: uvarint(u32)` + `removed_ids: [uvarint(u32)]`, `added_count: uvarint(u32)` + `added_nodes: [WireframeNode]`, `updated_count: uvarint(u32)` + `updated_nodes: [NodeUpdate]`. Application order: **(1) remove → (2) add → (3) update**.
   - `NodeUpdate`: `node_id: uvarint(u32)`, `changed_mask: u16 LE`, changed fields strictly in ascending bit order `bit 0` → `bit 13`:

   | Bit | Mask | Constant | Wire Fields |
   |---:|---|---|---|
   | `0` | `0x0001` | `CHG_PARENT` | `parent_id: uvarint(u32)` |
   | `1` | `0x0002` | `CHG_KIND` | `kind: u8` |
   | `2` | `0x0004` | `CHG_FLAGS` | `flags: u16 LE` *(clearing a `NODE_FLAG_HAS_*` bit clears that attribute)* |
   | `3` | `0x0008` | `CHG_POS` | `x: svarint(i32)`, `y: svarint(i32)` |
   | `4` | `0x0010` | `CHG_SIZE` | `w: uvarint(u32)`, `h: uvarint(u32)` |
   | `5` | `0x0020` | `CHG_BG` | `bg_rgba: u32 LE` |
   | `6` | `0x0040` | `CHG_FG` | `fg_rgba: u32 LE` |
   | `7` | `0x0080` | `CHG_BORDER` | `border_rgba: u32 LE`, `border_w_dp: u8` |
   | `8` | `0x0100` | `CHG_RADIUS` | `radius_dp: u8` |
   | `9` | `0x0200` | `CHG_OPACITY` | `opacity: u8` |
   | `10` | `0x0400` | `CHG_TEXT` | `text_sid: uvarint(u32)`, `font_sp: u8`, `text_style: u8` |
   | `11` | `0x0800` | `CHG_SCROLL` | `scroll_x: svarint(i32)`, `scroll_y: svarint(i32)` |
   | `12` | `0x1000` | `CHG_TEST_ID` | `test_id_sid: uvarint(u32)` |
   | `13` | `0x2000` | `CHG_MASK_REASON` | `mask_reason: u8` |
   | `14..15` | `0xC000` | *(reserved)* | MUST be `0` → else `reserved_delta_mask_bit_set` |

   - Consistency (checked AFTER the `NODE_FLAG_MASKED` privacy invariant): whenever `CHG_FLAGS` is present, for ALL 9 optional attribute flags (`NODE_FLAG_HAS_BG` ↔ `CHG_BG`, `NODE_FLAG_HAS_FG` ↔ `CHG_FG`, `NODE_FLAG_HAS_BORDER` ↔ `CHG_BORDER`, `NODE_FLAG_HAS_RADIUS` ↔ `CHG_RADIUS`, `NODE_FLAG_OPACITY_LT_1` ↔ `CHG_OPACITY`, `NODE_FLAG_HAS_TEXT` ↔ `CHG_TEXT`, `NODE_FLAG_HAS_SCROLL` ↔ `CHG_SCROLL`, `NODE_FLAG_HAS_TEST_ID` ↔ `CHG_TEST_ID`, `NODE_FLAG_HAS_MASK_REASON` ↔ `CHG_MASK_REASON`), if a `CHG_*` field is set while its corresponding bit in `flags` is `0` → `inconsistent_delta_flags`.
4. **`0x03 TouchEvent`**: `phase: u8` (`0=down, 1=move, 2=up, 3=cancel, 4=tap, 5=long_press, 6=swipe`), `pointer_id: u8`, `x_dp: svarint(i32)`, `y_dp: svarint(i32)`, `[if phase == 6: end_x_dp: svarint(i32), end_y_dp: svarint(i32), direction: u8 (0=up,1=down,2=left,3=right)]`, `target_node_id: uvarint(u32)`.
5. **`0x04 ScrollEvent`**: `node_id: uvarint(u32)`, `scroll_x: svarint(i32)`, `scroll_y: svarint(i32)`, `viewport_h: uvarint(u32)`, `content_h: uvarint(u32)`.
6. **`0x05 NavigationEvent`**: `route_sid: uvarint(u32)`, `prev_route_sid: uvarint(u32)`, `nav_type: u8` (`0=push, 1=pop, 2=replace, 3=tab, 4=modal, 5=deep_link`).
7. **`0x06 ViewportEvent`** (`10` bytes fixed): `w_dp: u16 LE`, `h_dp: u16 LE`, `orientation: u8` (`0..=3`), `kb_visible: u8` (`0|1`), `kb_h_dp: u16 LE`, `safe_top: u8`, `safe_bottom: u8`.
8. **`0x07 MaskRegion`**: `win_id: uvarint(u32)`, `count: uvarint(u32)` (`<= 1024`), repeated `MaskBox`: `x: svarint(i32)`, `y: svarint(i32)`, `w: uvarint(u32)`, `h: uvarint(u32)`, `reason: u8` (`MaskReason`).
9. **`0x08 DirtyTileFrame`**: `win_id: uvarint(u32)`, `fmt: u8` (`1=webp, 2=png`), `scale_x100: u16 LE`, `tile_count: uvarint(u32)` (`<= 256`), repeated `DirtyTile`: `x: u16 LE`, `y: u16 LE`, `w: u16 LE`, `h: u16 LE`, `data_len: uvarint(u32)`, `data: [u8; data_len]`.
10. **`0x09 LifecycleEvent`**: `state: u8` (`0=foreground, 1=background, 2=inactive, 3=low_memory_throttle, 4=low_battery_throttle, 5=paused, 6=resumed, 7=frames_dropped`), `dropped_count: uvarint(u32)`.
11. **`0x0A CustomMarker`**: `event_uuid: [u8; 16]`, `event_name_sid: uvarint(u32)`.
12. **`0x0F StringTableAppend`**: `count: uvarint(u32)` (`<= 4096`), repeated `[byte_len: uvarint(u32) (<= 4096), utf8_bytes: [u8; byte_len]]`. Chunk-local: `sid = 0` is ALWAYS `""`; appended strings receive `sid = 1, 2, ...` monotonically within the chunk and reset on the next chunk. `byte_len` is strictly **UTF-8 byte length** (never UTF-16 code units).

### 4.6 Canonical `RtrpError` Codes (Cross-Language Contract)
Shared identically across Rust (`ratata-core`), TypeScript (`@ratata/replay-protocol`), Kotlin, Swift, and `spec/rtrp-vectors/manifest.json`:

`invalid_magic`, `unsupported_version`, `reserved_flag_bit_set`, `invalid_capture_mode`, `header_too_short`, `header_too_long`, `invalid_time_range`, `invalid_platform`, `invalid_orientation`, `sdk_version_too_long`, `invalid_utf8`, `uncompressed_too_large`, `compressed_too_large`, `length_mismatch`, `truncated`, `trailing_bytes`, `crc_mismatch`, `decompressed_overflow`, `decompressed_length_mismatch`, `decompression_failed`, `compression_failed`, `varint_overflow`, `unexpected_eof`, `integer_out_of_range`, `invalid_enum_value`, `collection_limit_exceeded`, `trailing_record_bytes`, `privacy_violation`, `reserved_delta_mask_bit_set`, `inconsistent_delta_flags`, `invalid_touch_swipe`, `invalid_ndjson`, `payload_mode_mismatch`.

---

## 5. `.rpack` Multi-Session Tigris Container Specification

Stored in Tigris at `replays/{project_id}/{YYYY}/{MM}/{DD}/{ulid}.rpack` (7-day Lifecycle TTL, Soft Delete OFF). Grouping chunks by `(session_id, window_id, chunk_seq)` makes all chunks of a session byte-contiguous so playback fetches an entire session in **one HTTP `Range: bytes=start-end` GET**.

### 5.1 Binary Layout (`MIN_LEN = 44` bytes)

#### 1. File Header (`16` bytes, offsets `0..16`)
| Offset | Size | Field | Type | Specification |
|---|---:|---|---|---|
| `0..4` | 4 | `magic` | `[u8; 4]` | `b"RPAK"` (`0x52, 0x50, 0x41, 0x4B`) |
| `4` | 1 | `version` | `u8` | `0x01` |
| `5` | 1 | `flags` | `u8` | `bit 0`: `has_index_crc32` (default `1`); `bits 7:1`: reserved (`0`, reject non-zero) |
| `6..8` | 2 | `reserved` | `[u8; 2]` | `[0x00, 0x00]` (reject non-zero) |
| `8..16` | 8 | `created_at_ms` | `u64 LE` | UTC epoch ms when `.rpack` was created |

#### 2. Data Region (`16 .. index_offset`)
Back-to-back concatenation of `N` complete, independently valid `RTRP` v1 frames (`[chunk_0][chunk_1]...[chunk_{N-1}]`) with **zero per-entry framing overhead**, so any S3 `Range` slice returns pure `RTRP` v1 bytes decodable directly via `rtrp::decode_chunk` or `rtrp::decode_stream`.

#### 3. Footer Index Table (`index_offset .. file_len - 24`, exact size `4 + N * 72` bytes)
- `entry_count: u32 LE` (`N <= MAX_RPACK_ENTRIES = 1_048_576`).
- `N` fixed **72-byte** `RpackIndexEntry` records:

| Rel Offset | Size | Field | Type | SQLite `replay_segments` Mapping |
|---|---:|---|---|---|
| `0..16` | 16 | `session_id` | `[u8; 16]` | `replay_segments.session_id` |
| `16..32` | 16 | `window_id` | `[u8; 16]` | `replay_segments.window_id` |
| `32..36` | 4 | `chunk_seq` | `u32 LE` | `replay_segments.chunk_seq` |
| `36..40` | 4 | `byte_len` | `u32 LE` | `replay_segments.byte_len` (`>= 77`, minimum valid `RTRP` v1 frame length) |
| `40..48` | 8 | `byte_offset` | `u64 LE` | `replay_segments.byte_offset` (`>= 16`, `offset + len <= index_offset`) |
| `48..56` | 8 | `start_ts_ms` | `u64 LE` | `replay_segments.start_ts_ms` |
| `56..64` | 8 | `end_ts_ms` | `u64 LE` | `replay_segments.end_ts_ms` (`>= start_ts_ms`) |
| `64` | 1 | `capture_mode` | `u8` | `0 \| 1 \| 2` |
| `65` | 1 | `compression` | `u8` | `0 \| 1 \| 2 \| 3` |
| `66` | 1 | `chunk_flags` | `u8` | `bit 0 = has_full_snapshot`, `bit 1 = is_final`, `bits 7:2 = 0` |
| `67` | 1 | `platform` | `u8` | `1..=5` |
| `68..72` | 4 | `chunk_crc32` | `u32 LE` | IEEE CRC-32 over exact `byte_len` entry bytes at `byte_offset` |

#### 4. Fixed Tail Descriptor (`24` bytes, `EOF - 24 .. EOF`)
| Rel Offset | Size | Field | Type | Specification |
|---|---:|---|---|---|
| `0..8` | 8 | `index_offset` | `u64 LE` | Start of Footer Index Table (`>= 16`) |
| `8..12` | 4 | `index_len` | `u32 LE` | Exact byte length (`4 + entry_count * 72`); MUST satisfy `index_offset + index_len == file_len - 24` |
| `12..16` | 4 | `index_crc32` | `u32 LE` | IEEE CRC-32 over the exact `index_len` Footer Index Table bytes when `header.flags & 1 != 0`; MUST be `0` when `header.flags & 1 == 0` (reject non-zero) |
| `16..20` | 4 | `tail_magic` | `[u8; 4]` | `b"KAPR"` (`0x4B, 0x41, 0x50, 0x52`) |
| `20` | 1 | `tail_version` | `u8` | `0x01` (MUST match header version) |
| `21..24` | 3 | `tail_reserved` | `[u8; 3]` | `[0x00, 0x00, 0x00]` (reject non-zero) |

---

## 6. Admin, Analytics, SQL Console, Warehouse, Replay, Health & MCP Summary

### 6.1 Authenticated Admin & Dashboard HTTP Endpoints (`/api/admin/*`)
| Domain | Endpoints |
|---|---|
| **Auth** | `POST /api/auth/setup`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me` |
| **Projects & Keys** | `GET/POST /api/admin/projects`, `GET/POST/DELETE /api/admin/projects/:pid/keys` |
| **Boards & reports** | `GET /api/admin/projects/:pid/report-library`, `PATCH /api/admin/projects/:pid/report-library` |
| **Analytics** | `GET /api/admin/projects/:pid/analytics/{overview,trends,acquisition}`, `POST .../analytics/{funnels,retention}` (aliases: `POST /api/admin/projects/:pid/funnels`, `POST /api/admin/projects/:pid/retention`), `GET/POST/DELETE .../cohorts` |
| **Explorer** | `GET /api/admin/projects/:pid/{events,persons,persons/:id,groups}` |
| **Flags & Experiments** | `GET/POST/PATCH/DELETE /api/admin/projects/:pid/flags`, `GET/POST/PATCH/DELETE .../experiments`, `GET .../experiments/:id/results` |
| **Warehouse PG Sync** | `GET/POST/PATCH/DELETE /api/admin/projects/:pid/warehouse/sources`, `POST .../sources/:id/sync`, `GET .../warehouse/tables` |
| **Session Replays** | `GET /api/admin/projects/:pid/replays`, `GET .../replays/:session_id/{meta,stream,events}` (64 KB Range-GET proxy merging Tigris `.rpack` + live NVMe staging) |
| **Read-Only SQL Console** | `POST /api/admin/projects/:pid/sql/query` (`{ sql, params?, limit? }` → `{ columns, rows, truncated, elapsed_ms }`), `GET .../sql/schema` |
| **Backups & Health** | `POST /api/admin/backups/run`, `GET /api/admin/backups`, `GET /api/admin/health` |

#### Project report library

`GET` returns the project's `boards` and `reports` for an authenticated dashboard session or admin key. Each board has an ordered array of `items` with a `reportId` and a `wide` flag. A board's optional `dateRange` overrides the dates shown on its cards. The saved report keeps its own dates and settings.

`PATCH` applies one change in a SQLite transaction and returns the updated library.

| `action` | Additional fields | Effect |
|---|---|---|
| `save_board` | `board` | Saves the name, color, optional date range and ordered items. |
| `save_report` | `report`, `boardIds`, optional `newBoard` | Saves an Insights, Funnel or Retention definition and sets its board memberships. Include the new board's ID in `boardIds` when creating one inline. |
| `delete_board` | `id` | Removes the board and keeps its reports. |
| `delete_report` | `id` | Removes the report and its cards from every board in the project. |
| `import` | `library` | Imports previous browser data. Existing IDs retain their server versions. A different board with a matching name receives a numeric suffix. |

When a project first opens after the upgrade, the dashboard imports the previous browser library or, if absent, its older saved charts. The browser removes the previous entries only after the server confirms the import. Each browser that holds local reports must open the corresponding project once to transfer them.

### 6.2 MCP Server Contract (`ratata-mcp`)
- **Transports**: Streamable HTTP (`POST/GET/DELETE /mcp`, authenticated via `rat_mcp_*` or `rat_sk_*`) AND stdio (`ratata-server mcp-stdio --data-dir <dir> --project <id>`).
- **Read-Only Tools**: `list_tables_and_schema`, `run_readonly_sql`, `get_analytics_overview`, `run_funnel_query`, `list_feature_flags`, `get_experiment_results`, `list_sessions`, `get_server_health`.
