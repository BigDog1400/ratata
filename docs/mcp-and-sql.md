# Read-Only SQL Console & MCP Server Guide

Ratata provides two first-class ways for product teams and AI coding/analytics agents to explore live product events, feature flags, experiments, session replays, and synced external PostgreSQL warehouse tables safely inside the 256 MB RAM budget:

1. **Datasette-Hardened Read-Only SQL Console** (`POST /api/admin/projects/:pid/sql/query` & `GET /api/admin/projects/:pid/sql/schema`), built into the dashboard at `/sql` and accessible via HTTP.
2. **Model Context Protocol (MCP) Server** (`rmcp`, protocol version **`2025-11-25`**) over both **Remote Streamable HTTP** (`POST /mcp`) and **Local Stdio** (`ratata-server mcp-stdio`), exposing **8 strictly read-only tools**.

---

## 1. Read-Only SQL Console HTTP API

Both SQL Console endpoints require **Admin authentication** (either an authenticated dashboard `ratata_session` cookie or an `Authorization: Bearer rat_sk_*` admin secret key). Public (`rat_pk_*`) and MCP (`rat_mcp_*`) keys are rejected with `403 Forbidden`.

### `GET /api/admin/projects/:pid/sql/schema`

Returns bounded project-scoped schema introspection covering `events_v`, `events_db.events`, `events_db.events_raw_v`, core analytics tables, and synced `wh_<source>_<table>` warehouse tables owned by project `:pid` (with approximate row counts capped at `100,000` rows / `200 ms` per table). Secret and internal tables are strictly excluded.

```bash
curl -sS \
  -H "Authorization: Bearer rat_sk_your_admin_key" \
  https://analytics.example.com/api/admin/projects/1/sql/schema
```

### `POST /api/admin/projects/:pid/sql/query`

Executes a single read-only SQLite `SELECT` / `WITH` / `EXPLAIN` query with optional positional or named bind parameters and a configurable row limit (`1..=1000`, default `1000`).

#### Request Body

```json
{
  "sql": "SELECT event, COUNT(*) AS cnt FROM events_v WHERE project_id = :pid AND ts_ms >= :since GROUP BY event ORDER BY cnt DESC",
  "params": {
    ":pid": 1,
    ":since": 1735689600000
  },
  "limit": 100
}
```

Positional bind parameters are also supported (`"params": [1, 1735689600000]` with `?1`, `?2` or `?`).

#### Response Body (`200 OK`)

```json
{
  "columns": ["event", "cnt"],
  "rows": [
    ["$pageview", 48210],
    ["checkout_started", 3190]
  ],
  "row_count": 2,
  "truncated": false,
  "elapsed_ms": 14
}
```

#### Error Status Codes

| HTTP Status | `code` | Cause |
| --- | --- | --- |
| `400 Bad Request` | `sql_invalid` | Empty SQL, multi-statement SQL, syntax error, NUL bytes, SQL `> 64 KiB`, `> 256` bind parameters, `limit == 0`, or result payload `> 8 MiB`. |
| `403 Forbidden` | `sql_forbidden` | Write/DDL/`PRAGMA`/`ATTACH`, blocked secret/system table, blocked SQLite function, or cross-project table access under scoped `rat_mcp_*`. |
| `408 Request Timeout` | `sql_timeout` | Query exceeded the hard `3,000 ms` execution limit or was cancelled upon client disconnect. |
| `503 Service Unavailable` | `sql_pool_busy` | Both dedicated SQL Console connections were busy for longer than the `5,000 ms` checkout wait. |

---

## 2. Analytics Schema (`events_v`), UDFs & Warehouse Joins

Every read-only SQL connection automatically attaches `events.db` as `events_db`, registers two `SQLITE_INNOCUOUS` scalar UDFs, and defines `TEMP VIEW events_v`:

### `events_v` (14 Columns)

| # | Column | SQLite Type | Description |
| --- | --- | --- | --- |
| 1 | `id` | `INTEGER` | Auto-incrementing event row ID |
| 2 | `project_id` | `INTEGER` | Owning Ratata project ID |
| 3 | `uuid` | `TEXT` | Canonical hyphenated UUID string decoded via `ratata_uuid(e.uuid)` |
| 4 | `event` | `TEXT` | Human-readable event name joined from `main.event_names` |
| 5 | `event_name_id` | `INTEGER` | Interned foreign key into `main.event_names` |
| 6 | `person_id` | `INTEGER` | Canonical person ID in `main.persons` |
| 7 | `ts_ms` | `INTEGER` | UTC event timestamp in epoch milliseconds |
| 8 | `seq` | `INTEGER` | Per-session monotonic client sequence number |
| 9 | `group_id_0` | `INTEGER` | Nullable group ID for group type slot 0 |
| 10 | `group_id_1` | `INTEGER` | Nullable group ID for group type slot 1 |
| 11 | `group_id_2` | `INTEGER` | Nullable group ID for group type slot 2 |
| 12 | `group_id_3` | `INTEGER` | Nullable group ID for group type slot 3 |
| 13 | `group_id_4` | `INTEGER` | Nullable group ID for group type slot 4 |
| 14 | `properties` | `TEXT` | Decompressed JSON object string decoded via `ratata_json(e.props_zstd)` |

### Built-In `SQLITE_INNOCUOUS` UDFs

- **`ratata_json(props_zstd)`**: Decompresses Zstd-encoded event properties from `events_db.events.props_zstd` into a valid UTF-8 JSON string usable directly with SQLite's `json_extract(...)`, `json_each(...)`, and `json_tree(...)`.
- **`ratata_uuid(uuid)`**: Formats a 16-byte `BLOB` UUID from `events_db.events.uuid` into canonical lowercase `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` text.

### Practical Copy-Paste SQL Examples

#### Top Pages & Referrers (Using `events_v` + `json_extract`)

```sql
SELECT
  json_extract(properties, '$.$pathname') AS path,
  COUNT(*) AS views,
  COUNT(DISTINCT person_id) AS unique_users
FROM events_v
WHERE project_id = :pid
  AND event = '$pageview'
  AND ts_ms >= (CAST(strftime('%s', 'now') AS INTEGER) - 7 * 86400) * 1000
GROUP BY path
ORDER BY views DESC
LIMIT 25;
```

#### Join Product Events with Synced External PostgreSQL Warehouse Tables (`wh_<source>_<table>`)

External PostgreSQL tables synced by `ratata-pgsync` are materialized locally in `core.db` under deterministic names `wh_<source>_<table>` so you can join product usage directly against billing/CRM tables in milliseconds:

```sql
SELECT
  g.group_key AS company_id,
  sub.plan_tier,
  sub.mrr_cents / 100.0 AS mrr_usd,
  COUNT(e.id) AS weekly_events,
  COUNT(DISTINCT e.person_id) AS weekly_active_seats
FROM groups g
JOIN wh_billing_subscriptions sub
  ON sub.company_id = g.group_key
LEFT JOIN events_v e
  ON e.project_id = g.project_id
  AND e.group_id_0 = g.id
  AND e.ts_ms >= (CAST(strftime('%s', 'now') AS INTEGER) - 7 * 86400) * 1000
WHERE g.project_id = :pid
  AND g.group_type_index = 0
GROUP BY g.group_key, sub.plan_tier, sub.mrr_cents
ORDER BY mrr_usd DESC
LIMIT 50;
```

#### Inspect Person Properties & Recent Events

```sql
SELECT
  p.id AS person_id,
  json_extract(p.properties, '$.email') AS email,
  e.event,
  datetime(e.ts_ms / 1000, 'unixepoch') AS occurred_at_utc
FROM events_v e
JOIN persons p ON p.id = e.person_id AND p.project_id = e.project_id
WHERE e.project_id = :pid
ORDER BY e.ts_ms DESC
LIMIT 100;
```

---

## 3. Datasette Defense-in-Depth Guardrails

Ratata's SQL Console isolates untrusted or agent-generated queries behind **six independent defense-in-depth layers** (`crates/ratata-storage/src/sql_console.rs`):

1. **Dedicated Read-Only Pool**: Separate **2-connection** pool (`DEFAULT_SQL_CONSOLE_POOL_SIZE = 2`, never competing with ingestion or dashboard readers), opened with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`, `1 MiB` `main` + `1 MiB` `events_db` page cache (`2 MiB` total per connection), `mmap_size = 0`, `temp_store = FILE`, `busy_timeout = 2,000 ms`, `PRAGMA query_only = 1`, and `PRAGMA trusted_schema = 0`.
2. **All 12 Runtime `SQLITE_LIMIT_*` Resource Caps**:

| SQLite Limit | Enforced Value | Protection |
| --- | ---: | --- |
| `SQLITE_LIMIT_LENGTH` | `1,048,576` (`1 MiB`) | Prevents giant `zeroblob()` / `printf()` string-bomb allocations |
| `SQLITE_LIMIT_SQL_LENGTH` | `65,536` (`64 KiB`) | Caps raw SQL query text size |
| `SQLITE_LIMIT_COLUMN` | `128` | Caps SELECT/table column width |
| `SQLITE_LIMIT_EXPR_DEPTH` | `64` | Prevents deeply nested expression stack exhaustion |
| `SQLITE_LIMIT_COMPOUND_SELECT` | `16` | Caps `UNION` / `INTERSECT` / `EXCEPT` chains |
| `SQLITE_LIMIT_VDBE_OP` | `50,000` | Caps compiled SQLite bytecode program size |
| `SQLITE_LIMIT_FUNCTION_ARG` | `32` | Caps scalar/aggregate function argument count |
| `SQLITE_LIMIT_ATTACHED` | `1` | Strictly allows only pre-attached `events_db` (blocks further `ATTACH`) |
| `SQLITE_LIMIT_LIKE_PATTERN_LENGTH` | `512` | Prevents catastrophic `LIKE` backtracking |
| `SQLITE_LIMIT_VARIABLE_NUMBER` | `256` | Caps positional/named bind parameters |
| `SQLITE_LIMIT_WORKER_THREADS` | `0` | Disables SQLite background sorter worker threads (predictable 256 MB RAM) |
| `SQLITE_LIMIT_CTES` | `16` | Caps CTE count per query |

3. **Fail-Closed SQLite Authorizer (`set_authorizer`)**:
   - Permits **only** `Select`, `Recursive`, non-blocked `Read`, and non-blocked `Function`. Returns `Authorization::Deny` (never `Ignore`) for all 29 write, DDL, `PRAGMA`, `ATTACH`, `DETACH`, transaction, and virtual-table actions.
   - **11 Blocked Tables**: `api_keys`, `admin_users`, `admin_sessions`, `warehouse_sources`, `dbstat`, `dbpage`, `bytecode`, `tables_used`, `fts3tokenize`, `fts5vocab`, `fts4aux`.
   - **3 Blocked Table Patterns**: `sqlite_*`, `pragma_*`, `*__staging`.
   - **9 Blocked SQLite Functions**: `load_extension`, `fts3_tokenizer`, `fts5_source_id`, `icu_load_collation`, `sqlite_compileoption_get`, `sqlite_compileoption_used`, `sqlite_log`, `sqlite_source_id`, `sqlite_offset`.
4. **Two-Level CSPRNG-Nonce `TEMP VIEW` Tenant Isolation (for Scoped `rat_mcp_*` Keys)**:
   - When a project-scoped `rat_mcp_*` key executes `run_readonly_sql`, Ratata creates per-query inner views named `__rs_<128-bit-CSPRNG-nonce>_<table>` filtered strictly by `WHERE project_id = <pid>` and shadows every multi-tenant table (`events_v`, `events`, `persons`, `groups`, `feature_flags`, etc.) with outer `TEMP VIEW`s.
   - The authorizer allows base-table reads **only** when SQLite expands the unpredictable nonce-prefixed view (defeating CTE-name spoofing such as `WITH events_v AS (SELECT * FROM events_db.events) ...`) plus the caller project's own `wh_*` warehouse tables.
5. **Hard Timeout & Disconnect Cancellation**:
   - `progress_handler(1_000)` enforces a **`3,000 ms`** hard execution deadline (`408 sql_timeout`).
   - An RAII `CancelOnDrop` guard invokes `sqlite3_interrupt()` immediately if the HTTP client disconnects or the MCP request context is cancelled.
6. **Bounded Output Caps**:
   - Single-statement preparation + `!stmt.readonly()` verification, **`1,000`-row** hard cap (`truncated: true` if row 1,001 exists), **`8 MiB`** cumulative JSON cell byte ceiling, **`64 KiB`** SQL length cap, and **`256`** bind parameter cap.

---

## 4. MCP Server (`rmcp`, Protocol `2025-11-25`)

Ratata implements the Model Context Protocol (`2025-11-25`) using `rmcp`, supporting two transports with identical tool schemas and strictly read-only annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`).

### Transport A: Remote Streamable HTTP (`POST /mcp`)

- **Stateless transport** (`NeverSessionManager`): zero per-client server session state in RAM.
- **Allowed methods**: `POST /mcp` (and `POST /mcp/`); `GET` and `DELETE` return `405 Method Not Allowed`.
- **Required headers**:
  - `Authorization: Bearer rat_mcp_...` (project-scoped MCP key) **or** `Authorization: Bearer rat_sk_...` (admin secret key).
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream`
- **Fail-closed auth enforcement**: Public keys (`rat_pk_*`) and unbound/misconfigured `rat_mcp_*` keys are rejected with HTTP **`403 Forbidden`** (`{"error": "...", "code": "forbidden_key_scope"}`). Revoked keys immediately return `401 Unauthorized`.

#### `curl` JSON-RPC 2.0 Examples

**1. Initialize handshake:**

```bash
curl -sS -X POST https://analytics.example.com/mcp \
  -H "Authorization: Bearer rat_mcp_your_project_key" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {
      "protocolVersion": "2025-11-25",
      "capabilities": {},
      "clientInfo": { "name": "curl-test", "version": "1.0.0" }
    }
  }'
```

**2. List all 8 read-only tools:**

```bash
curl -sS -X POST https://analytics.example.com/mcp \
  -H "Authorization: Bearer rat_mcp_your_project_key" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

**3. Invoke a tool (`get_server_health`):**

```bash
curl -sS -X POST https://analytics.example.com/mcp \
  -H "Authorization: Bearer rat_mcp_your_project_key" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 3,
    "method": "tools/call",
    "params": {
      "name": "get_server_health",
      "arguments": {}
    }
  }'
```

### Transport B: Local Stdio (`ratata-server mcp-stdio`)

Run Ratata's MCP server directly against a local data directory (even **concurrently** alongside a running `ratata-server serve` instance!):

```bash
ratata-server mcp-stdio --data-dir /path/to/data --project 1
```

- Opens `core.db` and `events.db` strictly **read-only** (`Storage::open_readonly`) so it never contends with live ingestion writes.
- Writes **strictly JSON-RPC 2.0 frames to `stdout`**; all diagnostic logs go exclusively to `stderr`.
- Optional `--project <id>` (alias `--project-id`, env `RATATA_MCP_PROJECT`) sets the default project when omitted from tool arguments (if omitted and only 1 project exists, that project is chosen automatically).

#### Claude Desktop Configuration (`claude_desktop_config.json`)

Local Stdio:

```json
{
  "mcpServers": {
    "ratata-local": {
      "command": "/usr/local/bin/ratata-server",
      "args": ["mcp-stdio", "--data-dir", "/var/lib/ratata/data", "--project", "1"]
    }
  }
}
```

Remote Streamable HTTP (using an MCP HTTP bridge or native remote MCP client):

```json
{
  "mcpServers": {
    "ratata-prod": {
      "url": "https://analytics.example.com/mcp",
      "headers": {
        "Authorization": "Bearer rat_mcp_your_project_key"
      }
    }
  }
}
```

#### Cursor Configuration (`.cursor/mcp.json`)

Supports both Remote Streamable HTTP and Local Stdio side-by-side:

```json
{
  "mcpServers": {
    "ratata-remote": {
      "url": "https://analytics.example.com/mcp",
      "headers": {
        "Authorization": "Bearer rat_mcp_your_project_key"
      }
    },
    "ratata-local": {
      "command": "ratata-server",
      "args": ["mcp-stdio", "--data-dir", "./data", "--project", "1"]
    }
  }
}
```

---

## 5. Complete Reference for All 8 Read-Only MCP Tools

All 8 tools advertise identical safety annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) and return structured JSON payloads.

### Shared `McpTimestamp` Formats

Whenever a tool accepts a timestamp (`from`, `to`, `start_at`, `end_at`), it supports all four formats:

- **Epoch milliseconds** (integer): `1735689600000`
- **Date-only UTC (`YYYY-MM-DD`)**: `"2026-12-01"` (expands to `00:00:00.000Z` for start bounds and `23:59:59.999Z` for end bounds)
- **RFC 3339 / ISO 8601**: `"2026-12-01T12:30:00Z"`
- **Relative shorthand**: `"-7d"`, `"-24h"`, `"-30m"`

---

### 1. `list_tables_and_schema`

Inspects available read-only SQLite analytics views/tables (`events_v`, `events`, `events_raw_v`, `persons`, `groups`, `daily_*_rollups`) and synced `wh_*` warehouse tables for a project. Excludes all authentication/secret tables.

- **Input Schema:**
  ```json
  {
    "project_id": 1
  }
  ```
  - `project_id` (`integer`, optional): Target project ID (validated against bound project for `rat_mcp_*` keys).
- **Output Schema:** `{ project_id, tables: [{ name, schema, qualified_name, table_type, category, source_name?, pg_schema?, pg_table?, columns: [{ name, column_type, not_null, primary_key }], row_count_approx, row_count_truncated }] }`.

---

### 2. `run_readonly_sql`

Executes a single Datasette-hardened read-only SQLite `SELECT` / `WITH` / `EXPLAIN` query with a 3-second timeout, 1,000-row cap, 8 MiB payload cap, and automatic 2-level CSPRNG-nonce tenant isolation for `rat_mcp_*` keys.

- **Input Schema:**
  ```json
  {
    "sql": "SELECT event, COUNT(*) AS total FROM events_v WHERE ts_ms >= :since GROUP BY event ORDER BY total DESC",
    "params": { ":since": 1735689600000 },
    "limit": 50,
    "project_id": 1
  }
  ```
  - `sql` (`string`, **required**): Single read-only SQL query (max `64 KiB`).
  - `params` (`array | object`, optional): Positional array (`[1, "a"]`) or named object (`{ ":since": 1735689600000 }`), max `256` entries.
  - `limit` (`integer`, optional): Row cap `1..=1000` (default `1000`, clamped to `1000`).
  - `project_id` (`integer`, optional): Target project ID.
- **Output Schema:** `{ columns: string[], rows: any[][], row_count: number, truncated: boolean, elapsed_ms: number }`.

---

### 3. `get_analytics_overview`

Returns pre-aggregated overview KPIs (total events, persons, groups, DAU/WAU/MAU, daily active user time series, and top events) over a UTC date range (defaults to the last 30 days).

- **Input Schema:**
  ```json
  {
    "project_id": 1,
    "from": "-7d",
    "to": "2026-12-27",
    "top_events_limit": 10
  }
  ```
  - `project_id` (`integer`, optional)
  - `from` / `to` (`McpTimestamp`, optional): Flexible range bounds.
  - `from_ms` / `to_ms` (`integer`, optional): Explicit UTC epoch ms bounds (take precedence over `from`/`to`).
  - `top_events_limit` (`integer`, optional): `1..=50` (default `10`).
- **Output Schema:** `{ from, to, total_events, total_persons, total_groups, dau, wau, mau, dau_series: [{ date, count }], top_events: [{ event, count }] }`.

---

### 4. `run_funnel_query`

Computes a 2..=16 step conversion funnel with per-step conversion rates, drop-off, step timing percentiles (`avg` / `median` / `p90`), property/cohort filters, breakdowns, and optional B2B group aggregation.

- **Input Schema:**
  ```json
  {
    "project_id": 1,
    "steps": [
      "$pageview",
      {
        "event": "signup_completed",
        "name": "Signed Up",
        "filters": [
          { "key": "plan", "operator": "exact", "value": "pro", "type": "event" }
        ]
      },
      "first_project_created"
    ],
    "from": "-14d",
    "order_type": "ordered",
    "window_seconds": 604800,
    "breakdown": "$os",
    "breakdown_type": "event"
  }
  ```
  - `steps` (`array`, **required**, `2..=16` items): Each step is either an event name string or `{ event, name?, filters? }`.
  - `from`, `to`, `from_ms`, `to_ms` (optional): Date range (default last 30 days).
  - `order_type` (`string`, optional): `"ordered"` (default), `"strict"`, or `"unordered"`.
  - `window_seconds` (`integer`, optional, alias `conversion_window_seconds`): Conversion window in seconds (default `1,209,600` = 14 days).
  - `breakdown` (`string`, optional), `breakdown_type` (`"event" | "person" | "group" | "cohort"`), `breakdown_group_type_index` (`0..=4`), `breakdown_limit` (`integer`).
  - `aggregation_group_type_index` (`0..=4`, optional): Aggregate actors by B2B group instead of person.
  - `filters` (`McpAnalyticsFilter[]`, optional): Global filters (`key`, `value`, `operator`, `type`/`scope`, `negation`, `group_type_index`).
- **Output Schema:** `{ order_type, window_seconds, steps: [{ step_index, event, name, count, conversion_rate_from_start, conversion_rate_from_previous, avg_time_to_convert_ms?, median_time_to_convert_ms?, p90_time_to_convert_ms? }], breakdowns: [{ breakdown_value, steps }] }`.

---

### 5. `list_feature_flags`

Lists feature flags for a project including active status, `ensure_experience_continuity`, rollout targeting conditions, multivariate allocations, and JSON payloads.

- **Input Schema:**
  ```json
  {
    "project_id": 1,
    "include_deleted": false
  }
  ```
  - `project_id` (`integer`, optional)
  - `include_deleted` (`boolean`, optional, default `false`)
- **Output Schema:** `{ project_id, flags: [{ id, project_id, key, name?, active, deleted, ensure_experience_continuity, filters: { groups, super_groups, holdout?, multivariate?, aggregation_group_type_index?, payloads } }] }`.

---

### 6. `get_experiment_results`

Computes statistical A/B experiment results with per-variant exposures, conversion or continuous metrics, two-proportion z-test or Welch t-test p-values, 95% confidence intervals, Holm-Bonferroni multiple-comparison correction, Bayesian probability to beat control, and Sample Ratio Mismatch (SRM) chi-square check.

- **Input Schema:**
  ```json
  {
    "project_id": 1,
    "experiment_id": 7,
    "start_at": "2026-12-01",
    "end_at": "2026-12-27",
    "alpha": 0.05,
    "min_sample_size": 100,
    "aggregation": "sum_per_user"
  }
  ```
  - `experiment_id` (`integer`, **required**, alias `id`)
  - `project_id` (`integer`, optional)
  - `start_at` / `end_at` (`McpTimestamp`, optional): Evaluation window overrides.
  - `alpha` (`number`, optional): Significance level `(0.0, 1.0)` (default `0.05`).
  - `min_sample_size` (`integer`, optional): Minimum exposures per variant.
  - `aggregation` (`string`, optional): `"sum_per_user"` (default) or `"avg_per_user"` for continuous metrics.
- **Output Schema:**
  - Top-level: `{ experiment_id, name, feature_flag_key, metric_type, status, goal_event, goal_property?, total_exposures, multiple_variant_exposures, control_key, variants, omnibus?, srm, alpha, min_sample_size }`
    - `omnibus?`: present on conversion experiments (`{ chi_squared, degrees_of_freedom, p_value }` when `variants.length > 2`, otherwise `null`); omitted on continuous experiments.
    - `srm`: `{ chi_squared, degrees_of_freedom, p_value, srm_detected, expected_counts }`
  - Conversion variant (`metric_type: "conversion"`): `{ key, is_control, exposures, conversions, conversion_rate, absolute_lift, relative_lift, z_score, p_value, adjusted_p_value, confidence_interval: { lower, upper, level } | null, bayesian_prob_beat_control, status }`
  - Continuous variant (`metric_type: "continuous"`): `{ key, is_control, count, mean, variance, absolute_lift, relative_lift, t_statistic, degrees_of_freedom, p_value, adjusted_p_value, confidence_interval: { lower, upper, level } | null, status }`
  - `status`: `"significant_positive" | "significant_negative" | "not_significant" | "insufficient_data"` (nullable numeric comparison fields serialize as `null` for control or insufficient samples).

---

### 7. `list_sessions`

Lists non-expired Web and Mobile Session Replay recordings with keyset cursor pagination and filters.

- **Input Schema:**
  ```json
  {
    "project_id": 1,
    "platform": "rn_android",
    "capture_mode": "mobile_wireframe",
    "from": "-7d",
    "min_duration_ms": 5000,
    "limit": 25
  }
  ```
  - `project_id` (`integer`, optional)
  - `platform` (`string`, optional): `"android"`, `"ios"`, `"web"`, `"rn_android"`, `"rn_ios"`.
  - `capture_mode` (`string`, optional): `"mobile_wireframe"`, `"mobile_wireframe_tiles"`, `"web_rrweb_ndjson"`.
  - `person_id` (`integer`, optional) / `distinct_id` (`string`, optional).
  - `from`, `to`, `from_ms`, `to_ms` (optional).
  - `min_duration_ms` (`integer >= 0`, optional).
  - `limit` (`integer`, optional): `1..=200` (default `50`).
  - `cursor` (`string`, optional): Keyset pagination cursor from a previous response's `next_cursor`.
- **Output Schema:** `{ project_id, sessions: [{ session_id, project_id, person_id?, distinct_id?, platform, capture_mode, start_ts_ms, end_ts_ms, duration_ms, chunk_count, total_bytes, viewport_w, viewport_h, has_full_snapshot, expires_at_ms }], next_cursor: string | null, has_more: boolean }`.

---

### 8. `get_server_health`

Returns live process memory (`VmRSS` / `VmHWM` vs `150 MiB` target / `256 MiB` limit), SQLite + WAL + replay staging disk usage vs volume budget, event ingestion throughput, dashboard query latency percentiles (`p50`/`p95`/`p99` vs `300 ms` SLA), object storage counters, backup health summary, and 30-day projected Fly.io + Tigris monthly USD cost vs the `$5.00/mo` budget. Exposes the exact same schema as `GET /api/admin/health`.

- **Input Schema:** `{}` (empty object or omitted arguments).
- **Output Schema:**
  ```json
  {
    "status": "ok",
    "version": "0.1.0",
    "uptime_secs": 86400,
    "timestamp": "2026-12-27T10:00:00Z",
    "memory": {
      "rss_bytes": 42000000,
      "peak_rss_bytes": 58000000,
      "target_bytes": 157286400,
      "limit_bytes": 268435456,
      "rss_mb": 40.05,
      "peak_rss_mb": 55.31,
      "utilization_pct": 15.65,
      "within_target": true
    },
    "disk": {
      "core_db_bytes": 1048576,
      "core_wal_bytes": 0,
      "core_shm_bytes": 0,
      "events_db_bytes": 2097152,
      "events_wal_bytes": 0,
      "events_shm_bytes": 0,
      "sqlite_total_bytes": 3145728,
      "replay_staging_bytes": 0,
      "tmp_bytes": 0,
      "total_bytes": 3145728,
      "budget_bytes": 5000000000,
      "used_pct": 0.06
    },
    "ingest": {
      "events_per_sec": 12.4,
      "events_per_sec_10s": 12.4,
      "events_per_sec_1m": 10.1,
      "queue_depth_events": 0,
      "queue_depth_bytes": 0,
      "max_queue_events": 10000,
      "max_queue_bytes": 16777216,
      "total_accepted": 15420,
      "total_deduplicated": 42,
      "total_rejected_backpressure": 0,
      "total_flushes": 312,
      "total_errors": 0
    },
    "query_latency": {
      "sample_count": 64,
      "total_queries": 64,
      "over_sla_count": 0,
      "sla_ms": 300.0,
      "p50_ms": 3.2,
      "p95_ms": 14.8,
      "p99_ms": 22.1,
      "max_ms": 24.5,
      "mean_ms": 4.9
    },
    "object_storage": {
      "backend": "s3",
      "bucket": "ratata-prod",
      "put_count": 12,
      "list_count": 2,
      "get_count": 4,
      "head_count": 1,
      "delete_count": 0,
      "multipart_requests": 0,
      "bytes_uploaded": 8421000,
      "bytes_downloaded": 524288,
      "estimated_storage_bytes": 8421000
    },
    "backups": {
      "total_count": 2,
      "succeeded_count": 2,
      "failed_count": 0,
      "total_succeeded_bytes": 1245184,
      "last_core_backup": {
        "id": 1,
        "backup_type": "core",
        "object_key": "backups/core/2026-12-27.db.zst",
        "size_bytes": 262144,
        "status": "succeeded",
        "started_at": "2026-12-27T00:00:00Z",
        "finished_at": "2026-12-27T00:00:02Z"
      },
      "last_events_backup": {
        "id": 2,
        "backup_type": "events",
        "object_key": "backups/events/2026-12-27.rbin.zst",
        "size_bytes": 983040,
        "status": "succeeded",
        "started_at": "2026-12-27T00:00:02Z",
        "finished_at": "2026-12-27T00:00:05Z"
      }
    },
    "cost": {
      "region": "iad",
      "budget_usd": 5.0,
      "within_budget": true,
      "extrapolation_window_secs": 86400,
      "fly_machine_usd": 2.19,
      "fly_volume_usd": 0.75,
      "fly_egress_usd": 0.01,
      "tigris_storage_usd": 0.0,
      "tigris_class_a_usd": 0.0,
      "tigris_class_b_usd": 0.0,
      "projected_monthly_usd": 2.95
    }
  }
  ```
  - Optional fields omitted when absent: `object_storage.bucket`, `backups.last_core_backup`, `backups.last_events_backup`, and per-backup `error_message` / `finished_at`.
