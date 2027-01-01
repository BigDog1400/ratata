//! Axum `0.8.9` router composition, shared HTTP extractors/parsers, CORS, security headers,
//! secret-safe tracing, and clean M4/M6 extension boundaries.

pub mod analytics;
pub mod auth;
pub mod backups;
pub mod dashboard;
pub mod explorer;
pub mod flags_admin;
pub mod flags_public;
pub mod health;
pub mod ingest;
pub mod projects;
pub mod replays;
pub mod spa;
pub mod sql_console;
pub mod warehouse;

use crate::auth::{require_admin_auth, require_mcp_auth, X_RATATA_API_KEY};
use crate::compression::{
    check_content_length_limit, read_bounded_http_body_chunks, MAX_INGEST_WIRE_BYTES,
};
use crate::error::ApiError;
use crate::health_telemetry::record_admin_query_latency;
use crate::json_guard::parse_api_json_bounded;
use crate::state::AppState;
use axum::body::{Body, HttpBody};
use axum::extract::rejection::QueryRejection;
use axum::extract::{DefaultBodyLimit, FromRequest, FromRequestParts, Query, Request};
use axum::http::header::{self, HeaderMap, HeaderName, HeaderValue};
use axum::http::request::Parts;
use axum::http::{Method, Response, StatusCode};
use axum::routing::{any, delete, get, post};
use axum::{middleware, Router};
use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, TimeZone, Utc};
use ratata_core::{parse_timestamp_str, ProjectId};
use ratata_mcp::{build_streamable_http_service, RatataMcpServer};
use ratata_storage::{DateRange, Storage, StorageError};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tower::limit::ConcurrencyLimitLayer;
use tower::ServiceBuilder;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::classify::ServerErrorsFailureClass;
use tower_http::compression::predicate::{DefaultPredicate, NotForContentType, Predicate};
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::TraceLayer;
use tracing::Span;

/// Minimum valid UTC timestamp (`1970-01-01T00:00:00.000Z`).
pub const MIN_VALID_TS_MS: i64 = 0;
/// Maximum valid UTC timestamp (`9998-12-31T23:59:59.999Z`), avoiding ISO-week year overflow at `9999-12-31`.
pub const MAX_VALID_TS_MS: i64 = 253_370_764_799_999;
/// Maximum allowed analytics date-range span (`3,660` days ≈ 10 years, bounding bucket allocation).
pub const MAX_ANALYTICS_RANGE_DAYS: i64 = 3_660;
/// Maximum allowed analytics date-range span in milliseconds (`3,660 * 86_400_000`).
pub const MAX_ANALYTICS_RANGE_MS: i64 = MAX_ANALYTICS_RANGE_DAYS * 86_400_000;

/// Standard deletion confirmation response across all admin `DELETE` routes.
#[derive(Debug, Serialize)]
pub struct DeletedResponse {
    pub deleted: bool,
}

/// Tight wire-body cap (`64 KiB`) for unauthenticated auth routes (`/api/auth/setup`, `/api/auth/login`),
/// preventing multi-MB password strings from queuing behind Argon2id's `Semaphore(2)`.
pub const MAX_AUTH_BODY_BYTES: usize = 64 * 1024;

/// Custom JSON extractor returning structured JSON [`ApiError`] (`400`/`413`/`415`/`429`) instead
/// of Axum's default plain-text rejections, enforcing global in-flight `body_byte_budget` (`12 MiB`),
/// per-route `MAX_BYTES` (default `4 MiB`), and streaming JSON structural & weighted-heap limits
/// (`MAX_JSON_NODES = 65_536`, `MAX_JSON_DEPTH = 32`, `MAX_ESTIMATED_JSON_HEAP_BYTES = 6 MiB`)
/// before typed deserialization on [`crate::json_guard::JsonWorkPool`].
pub struct ApiJson<T, const MAX_BYTES: usize = MAX_INGEST_WIRE_BYTES>(pub T);

fn is_json_content_type(headers: &HeaderMap) -> bool {
    let Some(val) = headers.get(header::CONTENT_TYPE) else {
        return false;
    };
    let Ok(s) = val.to_str() else {
        return false;
    };
    let essence = s.split(';').next().unwrap_or("").trim();
    let Some((ty, sub)) = essence.split_once('/') else {
        return false;
    };
    if !ty.trim().eq_ignore_ascii_case("application") {
        return false;
    }
    let sub = sub.trim();
    sub.eq_ignore_ascii_case("json")
        || sub
            .rsplit_once('+')
            .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("json"))
}

impl<T, const MAX_BYTES: usize> FromRequest<AppState> for ApiJson<T, MAX_BYTES>
where
    T: DeserializeOwned + Send + 'static,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, Self::Rejection> {
        let (parts, body) = req.into_parts();
        check_content_length_limit(&parts.headers, MAX_BYTES)?;
        if !is_json_content_type(&parts.headers) {
            return Err(ApiError::unsupported_media_type(
                "expected Content-Type: application/json",
            ));
        }
        let bounded = read_bounded_http_body_chunks(
            &parts.headers,
            body,
            MAX_BYTES,
            &state.body_byte_budget,
            &state.large_body_semaphore,
        )
        .await?;
        let value = parse_api_json_bounded::<T>(bounded, &state.json_work_pool).await?;
        Ok(Self(value))
    }
}

/// Custom Query extractor returning structured JSON `400 Bad Request` on query parse errors.
pub struct ApiQuery<T>(pub T);

impl<S, T> FromRequestParts<S> for ApiQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match Query::<T>::from_request_parts(parts, state).await {
            Ok(Query(value)) => Ok(Self(value)),
            Err(QueryRejection::FailedToDeserializeQueryString(err)) => Err(ApiError::bad_request(
                format!("invalid query parameters: {err}"),
            )),
            Err(err) => Err(ApiError::bad_request(format!(
                "invalid query parameters: {err}"
            ))),
        }
    }
}

/// Flexible timestamp value accepted in JSON analytics request bodies (RFC 3339, `YYYY-MM-DD`,
/// relative `-7d`/`-24h`, or integer epoch milliseconds).
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum FlexibleTimestamp {
    Millis(i64),
    Text(String),
}

/// Borrowed view used internally when normalizing `Option<&str>` query params alongside JSON values.
pub enum FlexibleTimestampRef<'a> {
    Owned(&'a FlexibleTimestamp),
    Text(&'a str),
}

impl FlexibleTimestamp {
    pub fn from_str_ref(s: &str) -> FlexibleTimestampRef<'_> {
        FlexibleTimestampRef::Text(s)
    }

    pub fn as_ref(&self) -> FlexibleTimestampRef<'_> {
        FlexibleTimestampRef::Owned(self)
    }
}

/// Verifies `project_id` exists in SQLite (`core.db`), returning `StorageError::NotFound` (`404`) if absent.
pub fn ensure_project_exists(storage: &Storage, project_id: ProjectId) -> Result<(), StorageError> {
    if storage.get_project(project_id)?.is_none() {
        return Err(StorageError::NotFound(format!(
            "project {project_id} not found"
        )));
    }
    Ok(())
}

/// Deserializes nullable PATCH fields:
/// - Omitted field -> `None` (no change)
/// - `"field": null` -> `Some(None)` (explicitly clear to NULL)
/// - `"field": value` -> `Some(Some(value))` (update to new value)
pub fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Parses a snake_case enum query string value using Serde.
pub fn parse_enum_param<T: DeserializeOwned>(param_name: &str, raw: &str) -> Result<T, ApiError> {
    let normalized = raw.trim().to_ascii_lowercase();
    serde_json::from_value(serde_json::Value::String(normalized)).map_err(|_| {
        ApiError::bad_request(format!(
            "invalid value '{raw}' for query parameter '{param_name}'"
        ))
    })
}

/// Validates that a UTC epoch-millisecond timestamp lies within `[MIN_VALID_TS_MS, MAX_VALID_TS_MS]`
/// (`1970-01-01T00:00:00.000Z..=9998-12-31T23:59:59.999Z`), returning `400 Bad Request` otherwise.
pub fn validate_timestamp_ms(ts_ms: i64) -> Result<i64, ApiError> {
    if !(MIN_VALID_TS_MS..=MAX_VALID_TS_MS).contains(&ts_ms) {
        return Err(ApiError::bad_request(format!(
            "timestamp {ts_ms} is outside valid UTC range [1970-01-01, 9998-12-31]"
        )));
    }
    Ok(ts_ms)
}

/// Parses a flexible UTC timestamp string into epoch milliseconds within
/// `[MIN_VALID_TS_MS, MAX_VALID_TS_MS]`:
/// - Date-only `YYYY-MM-DD` (start of UTC day `00:00:00.000Z` if `!is_end`, else `23:59:59.999Z`)
/// - Relative offsets `-Nd` / `-Nh` / `-Nm` (strictly ASCII digits, overflow-safe via `checked_sub_signed`)
/// - Integer milliseconds (`>= 10^11` or `0`; 10-digit seconds handled via `parse_timestamp_str`)
/// - RFC 3339 / ISO 8601 / RFC 2822 via `ratata_core::parse_timestamp_str`
pub fn parse_flexible_timestamp_ms(
    raw: &str,
    is_end: bool,
    now: DateTime<Utc>,
) -> Result<i64, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request(
            "timestamp parameter must not be empty",
        ));
    }

    // 1. Date-only YYYY-MM-DD -> full-day inclusive bounds!
    if trimmed.len() == 10 && trimmed.as_bytes()[4] == b'-' && trimmed.as_bytes()[7] == b'-' {
        if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
            let naive_dt = if is_end {
                date.and_hms_milli_opt(23, 59, 59, 999)
                    .expect("valid end-of-day time")
            } else {
                date.and_hms_milli_opt(0, 0, 0, 0)
                    .expect("valid start-of-day time")
            };
            return validate_timestamp_ms(Utc.from_utc_datetime(&naive_dt).timestamp_millis());
        }
    }

    // 2. Relative shorthand (-7d, -24h, -30m) — strictly ASCII digits, checked arithmetic (never panics!).
    if let Some(rest) = trimmed.strip_prefix('-') {
        if rest.is_ascii() && rest.len() >= 2 {
            let (num_str, unit) = rest.split_at(rest.len() - 1);
            if matches!(unit, "d" | "D" | "h" | "H" | "m" | "M") {
                if num_str.is_empty() || !num_str.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(ApiError::bad_request(format!(
                        "invalid relative timestamp '{trimmed}'"
                    )));
                }
                let amount = num_str.parse::<i64>().map_err(|_| {
                    ApiError::bad_request(format!("relative timestamp out of range: '{trimmed}'"))
                })?;
                let delta = match unit {
                    "d" | "D" => ChronoDuration::try_days(amount),
                    "h" | "H" => ChronoDuration::try_hours(amount),
                    "m" | "M" => ChronoDuration::try_minutes(amount),
                    _ => None,
                }
                .ok_or_else(|| {
                    ApiError::bad_request(format!("relative timestamp out of range: '{trimmed}'"))
                })?;
                let resolved = now.checked_sub_signed(delta).ok_or_else(|| {
                    ApiError::bad_request(format!("relative timestamp out of range: '{trimmed}'"))
                })?;
                return validate_timestamp_ms(resolved.timestamp_millis());
            }
        }
    }

    // 3. Plain integer epoch ms (if `>= 10^11` or `<= -10^11` or `0`; 10-digit seconds handled by parse_timestamp_str)
    if let Ok(val) = trimmed.parse::<i64>() {
        if val.unsigned_abs() >= 100_000_000_000 || val == 0 {
            return validate_timestamp_ms(val);
        }
    }

    // 4. General RFC 3339 / ISO 8601 / epoch parser from `ratata-core`.
    let dt = parse_timestamp_str(trimmed)
        .ok_or_else(|| ApiError::bad_request(format!("invalid timestamp '{trimmed}'")))?;
    validate_timestamp_ms(dt.timestamp_millis())
}

fn validate_analytics_date_range(from_ms: i64, to_ms: i64) -> Result<DateRange, ApiError> {
    let from_ms = validate_timestamp_ms(from_ms)?;
    let to_ms = validate_timestamp_ms(to_ms)?;
    let dr = DateRange::new(from_ms, to_ms).map_err(ApiError::from)?;
    let span_ms = dr.to_ms - dr.from_ms;
    if span_ms > MAX_ANALYTICS_RANGE_MS {
        return Err(ApiError::bad_request(format!(
            "analytics date range exceeds maximum allowed span of {MAX_ANALYTICS_RANGE_DAYS} days"
        )));
    }
    Ok(dr)
}

/// Resolves an analytics [`DateRange`] from optional nested `range`, flexible `from`/`to`,
/// or `from_ms`/`to_ms`, defaulting to `DateRange::last_30_days(now)`, enforcing valid UTC
/// bounds `[1970-01-01, 9998-12-31]` and maximum span `<= 3,660` days BEFORE storage dispatch.
pub fn resolve_date_range(
    range: Option<DateRange>,
    from: Option<FlexibleTimestampRef<'_>>,
    to: Option<FlexibleTimestampRef<'_>>,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    now: DateTime<Utc>,
) -> Result<DateRange, ApiError> {
    if let Some(r) = range {
        return validate_analytics_date_range(r.from_ms, r.to_ms);
    }

    let parsed_from = match from_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match from {
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Millis(ms))) => {
                Some(validate_timestamp_ms(*ms)?)
            }
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Text(s)))
                if !s.trim().is_empty() =>
            {
                Some(parse_flexible_timestamp_ms(s, false, now)?)
            }
            Some(FlexibleTimestampRef::Text(s)) if !s.trim().is_empty() => {
                Some(parse_flexible_timestamp_ms(s, false, now)?)
            }
            _ => None,
        },
    };

    let parsed_to = match to_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match to {
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Millis(ms))) => {
                Some(validate_timestamp_ms(*ms)?)
            }
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Text(s)))
                if !s.trim().is_empty() =>
            {
                Some(parse_flexible_timestamp_ms(s, true, now)?)
            }
            Some(FlexibleTimestampRef::Text(s)) if !s.trim().is_empty() => {
                Some(parse_flexible_timestamp_ms(s, true, now)?)
            }
            _ => None,
        },
    };

    let default_range = DateRange::last_30_days(now);
    let final_from = parsed_from.unwrap_or(default_range.from_ms);
    let final_to = parsed_to.unwrap_or(default_range.to_ms);
    validate_analytics_date_range(final_from, final_to)
}

/// Builds the complete Axum `0.8.9` application [`Router`] with strict Public/Admin isolation,
/// secret-redacting tracing, zip-bomb-safe ingestion, CORS, security headers, and clean M4/M6 slots.
pub fn build_router(state: AppState) -> Router {
    let admin_cors = build_admin_cors(&state.config.cors_origins);
    let public_cors = build_public_cors();

    // 1. Unauthenticated liveness probe (`/healthz` ONLY — zero sensitive data).
    let health_router = Router::new().route("/healthz", get(health::healthz));

    // 2. Authentication router nested strictly under `/api/auth` (so admin CORS never leaks to root fallback
    //    or unmatched `/api/auth/*` 404 responses, and unmatched subpaths never fall through to the SPA).
    let mut auth_router = Router::new()
        .route("/status", get(auth::auth_status))
        .route("/setup", post(auth::auth_setup))
        .route("/login", post(auth::auth_login))
        .route("/logout", post(auth::auth_logout))
        .route("/me", get(auth::auth_me));
    if let Some(cors) = admin_cors.clone() {
        auth_router = auth_router.route_layer(cors);
    }
    let auth_router = auth_router.fallback(|| async { ApiError::not_found("not found") });

    // 3. Public ingestion & flag evaluation sub-router nested strictly under `/api/v1` (strictly `rat_pk_*` ONLY).
    //    NEVER mount `RequestDecompressionLayer` here — zip-bomb-safe decompression is handled
    //    inside `compression::extract_ingest_body` and `ratata_core::rtrp::decode_chunk_detailed`.
    //    `route_layer(public_cors)` wraps all matched endpoints (including `OPTIONS` preflights) while
    //    ensuring unmatched `/api/v1/*` fallbacks return strict JSON 404 without leaking `ACAO: *`.
    let public_v1_router = Router::new()
        .route("/capture", post(ingest::capture))
        .route("/batch", post(ingest::batch))
        .route("/flags/evaluate", post(flags_public::evaluate_flags))
        .route("/replay/ingest", post(replays::ingest_replay))
        .route_layer(public_cors)
        .fallback(|| async { ApiError::not_found("not found") });

    // 4. Admin sub-router nested strictly under `/api/admin` and protected by BOTH router-level
    //    `require_admin_auth` middleware AND typed `AdminAuth` extractor in every handler
    //    (defense-in-depth). Mounting via `.nest("/api/admin", ...)` ensures `require_admin_auth`
    //    guards `/api/admin` and `/api/admin/*` (including unknown admin subpaths) WITHOUT shadowing
    //    unmatched non-admin routes (`/`, `/nonexistent`, `/favicon.ico`, `/api/v1/nonexistent`)
    //    or M6's root `.fallback_service(spa_service)`!
    //    M4 hooks: add `/replays`, `/sql`, `/backups`, `/health` routes cleanly here.
    let mut admin_router = Router::new()
        // Explicit `/` route guarantees `.nest("/api/admin", ...)` also routes exact `/api/admin`
        // through `require_admin_auth` (`401` unauth, `403` wrong-scope, `404` authenticated).
        .route("/", any(|| async { StatusCode::NOT_FOUND }))
        // Projects & API keys
        .route(
            "/projects",
            get(projects::list_projects).post(projects::create_project),
        )
        .route(
            "/projects/{pid}/keys",
            get(projects::list_keys).post(projects::create_key),
        )
        .route("/projects/{pid}/keys/{kid}", delete(projects::delete_key))
        // Project dashboards
        .route(
            "/projects/{pid}/report-library",
            get(dashboard::library).patch(dashboard::change_library),
        )
        // Analytics & Cohorts
        .route(
            "/projects/{pid}/analytics/overview",
            get(analytics::overview),
        )
        .route(
            "/projects/{pid}/analytics/trends",
            get(analytics::trends_get).post(analytics::trends_post),
        )
        .route(
            "/projects/{pid}/analytics/acquisition",
            get(analytics::acquisition),
        )
        .route(
            "/projects/{pid}/analytics/funnels",
            post(analytics::funnels),
        )
        .route("/projects/{pid}/funnels", post(analytics::funnels))
        .route(
            "/projects/{pid}/analytics/retention",
            post(analytics::retention),
        )
        .route("/projects/{pid}/retention", post(analytics::retention))
        .route(
            "/projects/{pid}/cohorts",
            get(analytics::list_cohorts).post(analytics::create_cohort),
        )
        .route(
            "/projects/{pid}/cohorts/{cid}",
            delete(analytics::delete_cohort),
        )
        .route(
            "/projects/{pid}/cohorts/{cid}/recompute",
            post(analytics::recompute_cohort),
        )
        // Cursor-Paginated Explorer
        .route("/projects/{pid}/events", get(explorer::list_events))
        .route("/projects/{pid}/persons", get(explorer::list_persons))
        .route(
            "/projects/{pid}/persons/{person_id}",
            get(explorer::get_person),
        )
        .route("/projects/{pid}/groups", get(explorer::list_groups))
        // Feature Flags & A/B Experiments
        .route(
            "/projects/{pid}/flags",
            get(flags_admin::list_flags).post(flags_admin::create_flag),
        )
        .route(
            "/projects/{pid}/flags/{flag_key}",
            get(flags_admin::get_flag)
                .patch(flags_admin::patch_flag)
                .delete(flags_admin::delete_flag),
        )
        .route(
            "/projects/{pid}/experiments",
            get(flags_admin::list_experiments).post(flags_admin::create_experiment),
        )
        .route(
            "/projects/{pid}/experiments/{eid}",
            get(flags_admin::get_experiment)
                .patch(flags_admin::patch_experiment)
                .delete(flags_admin::delete_experiment),
        )
        .route(
            "/projects/{pid}/experiments/{eid}/results",
            get(flags_admin::experiment_results),
        )
        // Data Warehouse External PostgreSQL Sync
        .route(
            "/projects/{pid}/warehouse/sources",
            get(warehouse::list_sources).post(warehouse::create_source),
        )
        .route(
            "/projects/{pid}/warehouse/sources/{sid}",
            get(warehouse::get_source)
                .patch(warehouse::patch_source)
                .delete(warehouse::delete_source),
        )
        .route(
            "/projects/{pid}/warehouse/sources/{sid}/sync",
            post(warehouse::sync_source),
        )
        .route(
            "/projects/{pid}/warehouse/sources/{sid}/runs",
            get(warehouse::list_runs),
        )
        .route(
            "/projects/{pid}/warehouse/tables",
            get(warehouse::list_tables),
        )
        // Session Replays (Feature #16)
        .route("/projects/{pid}/replays", get(replays::list_replays))
        .route(
            "/projects/{pid}/replays/{session_id}/meta",
            get(replays::get_replay_meta),
        )
        .route(
            "/projects/{pid}/replays/{session_id}/stream",
            get(replays::stream_replay),
        )
        .route(
            "/projects/{pid}/replays/{session_id}/events",
            get(replays::list_replay_events),
        )
        // Datasette-Hardened Read-Only SQL Console (Feature #17)
        .route("/projects/{pid}/sql/query", post(sql_console::run_query))
        .route("/projects/{pid}/sql/schema", get(sql_console::get_schema))
        // Online SQLite-to-Tigris Backups (Feature #19)
        .route("/backups", get(backups::list_backups))
        .route("/backups/run", post(backups::run_backup))
        // Authenticated Live Health, Resource & Cost Telemetry (Feature #20)
        .route("/health", get(health::admin_health))
        // Explicit fallback inside the nested `/api/admin` sub-router ensures unknown
        // `/api/admin/*` subpaths still pass through `require_admin_auth` (`401`/`403`/`404`)
        // without affecting the root router's fallback (`/`, `/nonexistent`, `/favicon.ico`, M6 SPA).
        .fallback(|| async { StatusCode::NOT_FOUND })
        // Path-filtered query latency recording runs strictly INSIDE `require_admin_auth` so
        // unauthenticated 401/403 requests never pollute dashboard query latency percentiles,
        // and `/backups`, `/warehouse/.../sync`, `/health` are explicitly excluded.
        .layer(middleware::from_fn_with_state(
            state.clone(),
            record_admin_query_latency,
        ))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            require_admin_auth,
        ));
    if let Some(cors) = admin_cors.clone() {
        admin_router = admin_router.layer(cors);
    }

    // Axum 0.8 `.nest("/api/admin", ...)` matches `/api/admin` and `/api/admin/{*rest}` (`rest`
    // non-empty), NOT the exact trailing-slash `/api/admin/`. Guard `/api/admin/` through the
    // exact same `require_admin_auth` + optional `admin_cors` layers using `.route_layer(...)`
    // (NEVER `.layer(...)`, which would convert `admin_trailing_slash`'s default fallback into a
    // layered fallback and overwrite the root router's fallback upon `.merge(...)`!). Because
    // `any(...)` matches all HTTP methods including `OPTIONS`, `admin_cors` still handles
    // `OPTIONS /api/admin/` preflights cleanly while preserving `default_fallback == true` on the
    // root router for `/` -> `404` and M6 `.fallback_service(spa_service)`!
    let mut admin_trailing_slash = Router::new()
        .route("/api/admin/", any(|| async { StatusCode::NOT_FOUND }))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_admin_auth,
        ));
    if let Some(cors) = admin_cors.clone() {
        admin_trailing_slash = admin_trailing_slash.route_layer(cors);
    }

    // 5. Read-only MCP Streamable HTTP sub-router (`/mcp` and `/mcp/`, Feature #18).
    //    Mounted strictly with `.route_service(...)` + `.route_layer(...)` (NEVER `.layer(...)`)
    //    so root `default_fallback == true` is preserved intact for `/` -> `404` & M6 SPA fallback!
    let mcp_server = RatataMcpServer::new(state.storage.clone(), state.mcp_health_provider(), None);
    let mcp_service = build_streamable_http_service(mcp_server, state.mcp_shutdown_ct.clone());
    let mut mcp_router = Router::new()
        .route_service("/mcp", mcp_service.clone())
        .route_service("/mcp/", mcp_service)
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_mcp_auth,
        ));
    if let Some(cors) = admin_cors {
        mcp_router = mcp_router.route_layer(cors);
    }

    // Secret-safe HTTP TraceLayer: logs ONLY method & path (NEVER query string `?api_key=`,
    // NEVER Authorization, X-Ratata-Api-Key, Cookie, or Set-Cookie headers!) and tracks outbound
    // HTTP response bytes for Fly.io monthly egress cost projection.
    #[derive(Clone)]
    struct RedactedOnResponse {
        http_egress_bytes: Arc<AtomicU64>,
    }

    impl<B: HttpBody> tower_http::trace::OnResponse<B> for RedactedOnResponse {
        fn on_response(self, res: &Response<B>, latency: Duration, _span: &Span) {
            let bytes = res
                .headers()
                .get(header::CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or_else(|| {
                    let hint = res.body().size_hint();
                    hint.exact().unwrap_or_else(|| hint.lower())
                });
            if bytes > 0 {
                self.http_egress_bytes.fetch_add(bytes, Ordering::Relaxed);
            }
            tracing::info!(
                status = res.status().as_u16(),
                latency_ms = latency.as_millis() as u64,
                "finished processing request"
            );
        }
    }

    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|req: &Request<Body>| {
            tracing::info_span!(
                "http_request",
                method = %req.method(),
                path = %req.uri().path(),
            )
        })
        .on_request(|_req: &Request<Body>, _span: &Span| {
            tracing::debug!("started processing request");
        })
        .on_response(RedactedOnResponse {
            http_egress_bytes: state.health.http_egress_counter(),
        })
        .on_failure(
            |error: ServerErrorsFailureClass, latency: Duration, _span: &Span| {
                tracing::error!(
                    classification = %error,
                    latency_ms = latency.as_millis() as u64,
                    "request failed"
                );
            },
        );

    let catch_panic_layer = CatchPanicLayer::custom(|_err| {
        tracing::error!("handler panicked; returning 500 JSON response");
        Response::builder()
            .status(StatusCode::INTERNAL_SERVER_ERROR)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"error":"internal server error","code":"internal_error"}"#,
            ))
            .expect("valid panic JSON response")
    });

    // M2 Advisory #2: explicit CompressionLayer predicate preventing double-compression and
    // preserving `Accept-Ranges` + `Content-Length` on RTRP replay streams, binary downloads,
    // SSE streams, and RFC 9110 `206 Partial Content` responses!
    let compression_predicate = DefaultPredicate::new()
        .and(NotForContentType::const_new(
            "application/vnd.ratata.rtrp+bin",
        ))
        .and(NotForContentType::const_new("application/octet-stream"))
        .and(
            |status: StatusCode,
             _version: axum::http::Version,
             headers: &HeaderMap,
             _extensions: &axum::http::Extensions| {
                if status == StatusCode::PARTIAL_CONTENT
                    || headers.contains_key(header::CONTENT_ENCODING)
                {
                    return false;
                }
                if let Some(ct) = headers
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                {
                    let essence = ct.split(';').next().unwrap_or("").trim();
                    if essence.eq_ignore_ascii_case("application/vnd.ratata.rtrp+bin")
                        || essence.eq_ignore_ascii_case("application/octet-stream")
                        || essence.eq_ignore_ascii_case("text/event-stream")
                    {
                        return false;
                    }
                }
                true
            },
        );
    let compression_layer = CompressionLayer::new()
        .gzip(true)
        .br(true)
        .compress_when(compression_predicate);

    let concurrency_limit = state.config.concurrency_limit.max(1);
    let request_timeout = state.config.request_timeout;

    // Embedded dashboard SPA fallback (`rust-embed 8.14.0`) attached cleanly at root without
    // shadowing `/api/*`, `/mcp`, or `/healthz`, sitting INSIDE the outer security/compression stack.
    //
    // Layer ordering invariant:
    // - `SetResponseHeaderLayer` (`nosniff`, `DENY`) sits OUTSIDE `catch_panic_layer`,
    //   `ConcurrencyLimitLayer`, and `TimeoutLayer` so EVERY HTTP response (`200`, `206`, `304`,
    //   `400`, `401`, `403`, `404`, `405`, `408`, `413`, `415`, `416`, `429`, `500`) ALWAYS carries
    //   both security headers!
    // - Body size limits (`MAX_INGEST_WIRE_BYTES = 4 MiB`) are enforced inside `public_cors` /
    //   `admin_cors` via `DefaultBodyLimit::max(4 MiB)`, `extract_ingest_body`, and `ApiJson` so
    //   `413 Payload Too Large` responses carry structured JSON `{ "error", "code" }`, CORS headers,
    //   and security headers!
    Router::new()
        .merge(health_router)
        .nest("/api/auth", auth_router)
        .nest("/api/v1", public_v1_router)
        .nest("/api/admin", admin_router)
        .merge(admin_trailing_slash)
        .merge(mcp_router)
        .fallback(spa::spa_fallback)
        .with_state(state)
        .layer(DefaultBodyLimit::max(MAX_INGEST_WIRE_BYTES))
        .layer(
            ServiceBuilder::new()
                .layer(trace_layer)
                .layer(SetResponseHeaderLayer::overriding(
                    header::X_CONTENT_TYPE_OPTIONS,
                    HeaderValue::from_static("nosniff"),
                ))
                .layer(SetResponseHeaderLayer::overriding(
                    header::X_FRAME_OPTIONS,
                    HeaderValue::from_static("DENY"),
                ))
                .layer(catch_panic_layer)
                .layer(ConcurrencyLimitLayer::new(concurrency_limit))
                .layer(TimeoutLayer::with_status_code(
                    StatusCode::REQUEST_TIMEOUT,
                    request_timeout,
                ))
                .layer(compression_layer),
        )
}

fn build_public_cors() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([Method::POST, Method::OPTIONS])
        .allow_headers([
            header::CONTENT_TYPE,
            header::AUTHORIZATION,
            HeaderName::from_static(X_RATATA_API_KEY),
            header::CONTENT_ENCODING,
            HeaderName::from_static("idempotency-key"),
        ])
        .max_age(Duration::from_secs(3600))
}

fn build_admin_cors(origins: &[String]) -> Option<CorsLayer> {
    if origins.is_empty() {
        return None;
    }
    let parsed: Vec<HeaderValue> = origins
        .iter()
        .filter_map(|o| HeaderValue::from_str(o).ok())
        .collect();
    if parsed.is_empty() {
        return None;
    }
    Some(
        CorsLayer::new()
            .allow_origin(AllowOrigin::list(parsed))
            .allow_credentials(true)
            .allow_methods([
                Method::GET,
                Method::POST,
                Method::PATCH,
                Method::PUT,
                Method::DELETE,
                Method::OPTIONS,
            ])
            .allow_headers([
                header::CONTENT_TYPE,
                header::AUTHORIZATION,
                header::RANGE,
                HeaderName::from_static(X_RATATA_API_KEY),
                HeaderName::from_static("mcp-session-id"),
                HeaderName::from_static("mcp-protocol-version"),
            ])
            .expose_headers([
                header::CONTENT_RANGE,
                header::ACCEPT_RANGES,
                HeaderName::from_static("mcp-session-id"),
                HeaderName::from_static("mcp-protocol-version"),
            ])
            .max_age(Duration::from_secs(3600)),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn max_valid_ts_matches_9998_12_31_utc() {
        let expected = NaiveDate::from_ymd_opt(9998, 12, 31)
            .unwrap()
            .and_hms_milli_opt(23, 59, 59, 999)
            .unwrap()
            .and_utc()
            .timestamp_millis();
        assert_eq!(MAX_VALID_TS_MS, expected);
    }

    #[test]
    fn relative_timestamp_overflow_and_malformed_sign_return_400_without_panic() {
        let now = Utc::now();
        for bad in [
            "-100000000d",
            "-2400000000h",
            "-144000000000m",
            "-106751991d",
            "-+7d",
            "--7d",
            "-7é",
            "0001-01-01",
            "9999-12-31",
            "9223372036854775807",
            "-1000000000000",
        ] {
            let err = parse_flexible_timestamp_ms(bad, false, now).unwrap_err();
            assert_eq!(
                err.status_code(),
                StatusCode::BAD_REQUEST,
                "input '{bad}' should return 400 Bad Request"
            );
        }

        // Valid relative & calendar bounds succeed cleanly.
        assert!(parse_flexible_timestamp_ms("-7d", false, now).is_ok());
        assert!(parse_flexible_timestamp_ms("-24h", false, now).is_ok());
        assert!(parse_flexible_timestamp_ms("-30m", false, now).is_ok());
        assert_eq!(
            parse_flexible_timestamp_ms("1970-01-01", false, now).unwrap(),
            MIN_VALID_TS_MS
        );
        assert_eq!(
            parse_flexible_timestamp_ms("9998-12-31", true, now).unwrap(),
            MAX_VALID_TS_MS
        );
    }

    #[test]
    fn resolve_date_range_caps_span_and_bounds() {
        let now = Utc::now();

        // Unbounded raw ms -> 400
        let err_max =
            resolve_date_range(None, None, None, Some(0), Some(i64::MAX), now).unwrap_err();
        assert_eq!(err_max.status_code(), StatusCode::BAD_REQUEST);

        // 0001-01-01..9999-12-31 -> 400
        let err_wide = resolve_date_range(
            None,
            Some(FlexibleTimestamp::from_str_ref("0001-01-01")),
            Some(FlexibleTimestamp::from_str_ref("9999-12-31")),
            None,
            None,
            now,
        )
        .unwrap_err();
        assert_eq!(err_wide.status_code(), StatusCode::BAD_REQUEST);

        // Span just above MAX_ANALYTICS_RANGE_MS -> 400; exact MAX_ANALYTICS_RANGE_MS -> Ok
        let start = 1_700_000_000_000i64;
        assert!(resolve_date_range(
            None,
            None,
            None,
            Some(start),
            Some(start + MAX_ANALYTICS_RANGE_MS),
            now
        )
        .is_ok());
        let err_over = resolve_date_range(
            None,
            None,
            None,
            Some(start),
            Some(start + MAX_ANALYTICS_RANGE_MS + 1),
            now,
        )
        .unwrap_err();
        assert_eq!(err_over.status_code(), StatusCode::BAD_REQUEST);

        // Nested DateRange also enforces span and bounds!
        let err_nested = resolve_date_range(
            Some(DateRange {
                from_ms: 0,
                to_ms: i64::MAX,
            }),
            None,
            None,
            None,
            None,
            now,
        )
        .unwrap_err();
        assert_eq!(err_nested.status_code(), StatusCode::BAD_REQUEST);
    }
}
