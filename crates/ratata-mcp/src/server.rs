//! `RatataMcpServer`: `rmcp 3.16.0` `ServerHandler` and all 8 read-only MCP tools.

use crate::auth::{
    check_caller_allowed, check_project_scope_allowed, extract_auth_context, map_sql_console_error,
    map_storage_error, resolve_project_id, McpToolError,
};
use crate::health::{McpHealthProvider, StandaloneHealthProvider};
use chrono::{DateTime, Utc};
use ratata_core::rtrp::{CaptureMode, Platform};
use ratata_core::{ExperimentId, GroupTypeIndex, PersonId, ProjectId, PropertyOperator};
use ratata_storage::{
    parse_flexible_timestamp_ms, resolve_date_range, validate_timestamp_ms, AnalyticsFilterScope,
    AnalyticsPropertyFilter, ApiKeyType, BreakdownType, ExperimentContinuousAggregation,
    ExperimentResultsQuery, FlexibleTimestamp, FunnelOrderType, FunnelQuery, FunnelStepSpec,
    OverviewQuery, ReplaysListQuery, SqlParams, SqlQueryCancelToken, SqlQueryRequest, Storage,
};
use rmcp::handler::server::tool::{ToolCallContext, ToolRouter};
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ErrorCode, Implementation,
    ListToolsResult, PaginatedRequestParams, ProtocolVersion, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{tool, tool_handler, tool_router, ErrorData, RoleServer, ServerHandler};
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::sync::Arc;

/// Canonical alphabetically sorted names of all 8 read-only MCP tools exposed by [`RatataMcpServer`].
pub const MCP_TOOL_NAMES: &[&str; 8] = &[
    "get_analytics_overview",
    "get_experiment_results",
    "get_server_health",
    "list_feature_flags",
    "list_sessions",
    "list_tables_and_schema",
    "run_funnel_query",
    "run_readonly_sql",
];

const DEFAULT_FUNNEL_WINDOW_SECONDS: u64 = 1_209_600; // 14 days
const DEFAULT_SESSIONS_LIMIT: usize = 50;
const MAX_SESSIONS_LIMIT: usize = 200;

// ============================================================================
// MCP Tool Input Schemas (`Deserialize + schemars::JsonSchema`)
// ============================================================================

/// Flexible timestamp input accepted by MCP analytics, experiment, and session tools:
/// RFC 3339, date-only `YYYY-MM-DD`, relative (`-7d`, `-24h`, `-30m`), or integer epoch ms.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum McpTimestamp {
    Millis(i64),
    Text(String),
}

impl McpTimestamp {
    fn to_storage(&self) -> FlexibleTimestamp {
        match self {
            Self::Millis(ms) => FlexibleTimestamp::Millis(*ms),
            Self::Text(s) => FlexibleTimestamp::Text(s.clone()),
        }
    }

    fn resolve_ms(&self, is_end: bool, now: DateTime<Utc>) -> Result<Option<i64>, McpToolError> {
        match self {
            Self::Millis(ms) => validate_timestamp_ms(*ms)
                .map(Some)
                .map_err(map_storage_error),
            Self::Text(s) => {
                if s.trim().is_empty() {
                    Ok(None)
                } else {
                    parse_flexible_timestamp_ms(s, is_end, now)
                        .map(Some)
                        .map_err(map_storage_error)
                }
            }
        }
    }
}

/// Bind parameters for `run_readonly_sql`: either a positional JSON array (`[1, "a"]`)
/// or a named parameter object (`{ ":pid": 1, "event": "$pageview" }`).
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum McpSqlParams {
    Positional(Vec<Value>),
    Named(Map<String, Value>),
}

impl From<McpSqlParams> for SqlParams {
    fn from(value: McpSqlParams) -> Self {
        match value {
            McpSqlParams::Positional(v) => SqlParams::Positional(v),
            McpSqlParams::Named(m) => SqlParams::Named(m),
        }
    }
}

fn deserialize_default_on_null<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de> + Default,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

fn parse_i64_str<E: serde::de::Error>(s: &str) -> Result<i64, E> {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Err(E::custom(
            "expected integer or decimal integer string, got empty string",
        ));
    }
    trimmed.parse::<i64>().map_err(|_| {
        E::custom(format!(
            "expected integer or decimal integer string, got '{s}'"
        ))
    })
}

fn deserialize_i64_or_str<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct I64OrStrVisitor;

    impl serde::de::Visitor<'_> for I64OrStrVisitor {
        type Value = i64;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a 64-bit signed integer or decimal integer string")
        }

        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(v)
        }

        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            i64::try_from(v).map_err(|_| E::custom(format!("integer {v} out of i64 range")))
        }

        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            parse_i64_str(v)
        }
    }

    deserializer.deserialize_any(I64OrStrVisitor)
}

fn deserialize_opt_i64_or_str<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct OptI64OrStrVisitor;

    impl<'de> serde::de::Visitor<'de> for OptI64OrStrVisitor {
        type Value = Option<i64>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("null, a 64-bit signed integer, or a decimal integer string")
        }

        fn visit_none<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_unit<E: serde::de::Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_some<D2: serde::Deserializer<'de>>(
            self,
            deserializer: D2,
        ) -> Result<Self::Value, D2::Error> {
            deserialize_i64_or_str(deserializer).map(Some)
        }

        fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
            Ok(Some(v))
        }

        fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
            i64::try_from(v)
                .map(Some)
                .map_err(|_| E::custom(format!("integer {v} out of i64 range")))
        }

        fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
            parse_i64_str(v).map(Some)
        }
    }

    deserializer.deserialize_option(OptI64OrStrVisitor)
}

fn parse_json_i64_or_str(val: &Value) -> Option<i64> {
    match val {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

/// Property or cohort filter accepted by `run_funnel_query`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct McpAnalyticsFilter {
    /// Property key (or cohort ID when `type` is `"cohort"`).
    pub key: String,
    /// Comparison operand value (scalar or array depending on `operator`).
    #[serde(default)]
    pub value: Option<Value>,
    /// Comparison operator (e.g. `"exact"`, `"is_not"`, `"icontains"`, `"gt"`, `"gte"`, `"lt"`,
    /// `"lte"`, `"in"`, `"not_in"`, `"is_set"`, `"is_not_set"`, `"regex"`). Defaults to `"exact"`.
    #[serde(default)]
    pub operator: Option<String>,
    /// Filter target scope: `"event"` (default), `"person"`, `"group"`, or `"cohort"`.
    #[serde(rename = "type", alias = "scope", default)]
    pub scope: Option<String>,
    /// Negates the predicate when `true`.
    #[serde(default, deserialize_with = "deserialize_default_on_null")]
    pub negation: bool,
    /// B2B group type index (`0..=4`) when `type` is `"group"`.
    #[serde(default)]
    pub group_type_index: Option<GroupTypeIndex>,
}

impl McpAnalyticsFilter {
    fn into_storage(self) -> Result<AnalyticsPropertyFilter, McpToolError> {
        if self.key.trim().is_empty() {
            return Err(McpToolError::invalid_input("filter key must not be empty"));
        }
        if let Some(gti) = self.group_type_index {
            if gti >= 5 {
                return Err(McpToolError::invalid_input(
                    "filter group_type_index must be in 0..=4",
                ));
            }
        }
        let operator: PropertyOperator = match self.operator.as_deref() {
            Some(raw) if !raw.trim().is_empty() => parse_enum_str("operator", raw)?,
            _ => PropertyOperator::Exact,
        };
        let scope: AnalyticsFilterScope = match self.scope.as_deref() {
            Some(raw) if !raw.trim().is_empty() => parse_enum_str("type", raw)?,
            _ => AnalyticsFilterScope::Event,
        };
        Ok(AnalyticsPropertyFilter {
            key: self.key,
            value: self.value,
            operator,
            scope,
            negation: self.negation,
            group_type_index: self.group_type_index,
        })
    }
}

/// Funnel step accepted by `run_funnel_query`: either a plain event-name string (`"$pageview"`)
/// or a structured object `{ event, name?, filters? }`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum McpFunnelStep {
    EventName(String),
    Detailed {
        event: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default, deserialize_with = "deserialize_default_on_null")]
        filters: Vec<McpAnalyticsFilter>,
    },
}

impl McpFunnelStep {
    fn into_storage(self) -> Result<FunnelStepSpec, McpToolError> {
        match self {
            Self::EventName(event) => {
                if event.trim().is_empty() {
                    return Err(McpToolError::invalid_input(
                        "funnel step event name must not be empty",
                    ));
                }
                Ok(FunnelStepSpec {
                    event,
                    name: None,
                    filters: Vec::new(),
                })
            }
            Self::Detailed {
                event,
                name,
                filters,
            } => {
                if event.trim().is_empty() {
                    return Err(McpToolError::invalid_input(
                        "funnel step event name must not be empty",
                    ));
                }
                let converted_filters = filters
                    .into_iter()
                    .map(McpAnalyticsFilter::into_storage)
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(FunnelStepSpec {
                    event,
                    name,
                    filters: converted_filters,
                })
            }
        }
    }
}

/// Input parameters for `list_tables_and_schema`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
pub struct ListTablesAndSchemaInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
}

/// Input parameters for `run_readonly_sql`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct RunReadonlySqlInput {
    /// Single read-only SQLite SELECT/WITH/EXPLAIN query (max 64 KiB).
    pub sql: String,
    /// Optional positional array (`[1, "a"]`) or named object (`{ ":pid": 1 }`) bind parameters.
    #[serde(default)]
    pub params: Option<McpSqlParams>,
    /// Optional row cap (`1..=1000`, default `1000`). Values above `1000` are capped at `1000`.
    #[serde(default, alias = "max_rows")]
    pub limit: Option<usize>,
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
}

/// Input parameters for `get_analytics_overview`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
pub struct GetAnalyticsOverviewInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
    /// Range start (`YYYY-MM-DD`, RFC 3339, relative `-7d`/`-24h`, or epoch ms). Defaults to last 30 days.
    #[serde(default, alias = "date_from")]
    pub from: Option<McpTimestamp>,
    /// Range end (`YYYY-MM-DD`, RFC 3339, relative `-1h`, or epoch ms). Defaults to now.
    #[serde(default, alias = "date_to")]
    pub to: Option<McpTimestamp>,
    /// Explicit UTC epoch millisecond range start (takes precedence over `from`).
    #[serde(default)]
    pub from_ms: Option<i64>,
    /// Explicit UTC epoch millisecond range end (takes precedence over `to`).
    #[serde(default)]
    pub to_ms: Option<i64>,
    /// Maximum number of top events to return (`1..=50`, default `10`).
    #[serde(default)]
    pub top_events_limit: Option<usize>,
}

/// Input parameters for `run_funnel_query`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct RunFunnelQueryInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
    /// Ordered sequence of 2..=16 funnel steps (each either an event-name string or `{ event, name?, filters? }`).
    pub steps: Vec<McpFunnelStep>,
    /// Range start (`YYYY-MM-DD`, RFC 3339, relative `-7d`/`-24h`, or epoch ms). Defaults to last 30 days.
    #[serde(default, alias = "date_from")]
    pub from: Option<McpTimestamp>,
    /// Range end (`YYYY-MM-DD`, RFC 3339, relative `-1h`, or epoch ms). Defaults to now.
    #[serde(default, alias = "date_to")]
    pub to: Option<McpTimestamp>,
    /// Explicit UTC epoch millisecond range start (takes precedence over `from`).
    #[serde(default)]
    pub from_ms: Option<i64>,
    /// Explicit UTC epoch millisecond range end (takes precedence over `to`).
    #[serde(default)]
    pub to_ms: Option<i64>,
    /// Step ordering constraint: `"ordered"` (default), `"strict"`, or `"unordered"`.
    #[serde(default, alias = "order")]
    pub order_type: Option<String>,
    /// Maximum conversion window in seconds (alias `conversion_window_seconds`; default `1_209_600` = 14 days).
    #[serde(alias = "conversion_window_seconds", default)]
    pub window_seconds: Option<u64>,
    /// Optional breakdown property key.
    #[serde(default)]
    pub breakdown: Option<String>,
    /// Breakdown scope: `"event"` (default), `"person"`, `"group"`, or `"cohort"`.
    #[serde(default)]
    pub breakdown_type: Option<String>,
    /// B2B group type index (`0..=4`) when `breakdown_type` is `"group"`.
    #[serde(default)]
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    /// Maximum number of breakdown cohorts returned.
    #[serde(default)]
    pub breakdown_limit: Option<usize>,
    /// Optional B2B group type index (`0..=4`) to aggregate funnel actors by group instead of person.
    #[serde(default)]
    pub aggregation_group_type_index: Option<GroupTypeIndex>,
    /// Optional global property/cohort filters applied across all funnel steps.
    #[serde(default, deserialize_with = "deserialize_default_on_null")]
    pub filters: Vec<McpAnalyticsFilter>,
}

/// Input parameters for `list_feature_flags`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
pub struct ListFeatureFlagsInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
    /// Include soft-deleted feature flags when `true` (default `false`).
    #[serde(default, deserialize_with = "deserialize_default_on_null")]
    pub include_deleted: bool,
}

/// Input parameters for `get_experiment_results`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
pub struct GetExperimentResultsInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
    /// Experiment ID (alias `id`).
    #[serde(alias = "id", deserialize_with = "deserialize_i64_or_str")]
    pub experiment_id: ExperimentId,
    /// Optional evaluation window start override (`YYYY-MM-DD`, RFC 3339, `-7d`, or epoch ms).
    #[serde(default, alias = "start_date", alias = "date_from")]
    pub start_at: Option<McpTimestamp>,
    /// Optional evaluation window end override (`YYYY-MM-DD`, RFC 3339, `-1h`, or epoch ms).
    #[serde(default, alias = "end_date", alias = "date_to")]
    pub end_at: Option<McpTimestamp>,
    /// Optional significance threshold override `(0.0, 1.0)` (default `0.05`).
    #[serde(default)]
    pub alpha: Option<f64>,
    /// Optional minimum sample size per variant override.
    #[serde(default)]
    pub min_sample_size: Option<u64>,
    /// Continuous metric aggregation mode: `"sum_per_user"` (default) or `"avg_per_user"`.
    #[serde(default)]
    pub aggregation: Option<String>,
}

/// Input parameters for `list_sessions`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
pub struct ListSessionsInput {
    /// Target project ID (validated against bound project for scoped `rat_mcp_*` keys).
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub project_id: Option<ProjectId>,
    /// Optional platform filter: `"android"`, `"ios"`, `"web"`, `"rn_android"`, `"rn_ios"`.
    #[serde(default)]
    pub platform: Option<String>,
    /// Optional capture mode filter: `"mobile_wireframe"`, `"mobile_wireframe_tiles"`, `"web_rrweb_ndjson"`.
    #[serde(default)]
    pub capture_mode: Option<String>,
    /// Optional canonical or pre-merge person ID filter.
    #[serde(default, deserialize_with = "deserialize_opt_i64_or_str")]
    pub person_id: Option<PersonId>,
    /// Optional distinct ID filter.
    #[serde(default)]
    pub distinct_id: Option<String>,
    /// Optional session start lower bound (`YYYY-MM-DD`, RFC 3339, `-7d`, or epoch ms).
    #[serde(default, alias = "date_from")]
    pub from: Option<McpTimestamp>,
    /// Optional session start upper bound (`YYYY-MM-DD`, RFC 3339, `-1h`, or epoch ms).
    #[serde(default, alias = "date_to")]
    pub to: Option<McpTimestamp>,
    /// Explicit UTC epoch millisecond lower bound (takes precedence over `from`).
    #[serde(default)]
    pub from_ms: Option<i64>,
    /// Explicit UTC epoch millisecond upper bound (takes precedence over `to`).
    #[serde(default)]
    pub to_ms: Option<i64>,
    /// Optional minimum session duration in milliseconds (`>= 0`).
    #[serde(default)]
    pub min_duration_ms: Option<i64>,
    /// Maximum sessions per page (`1..=200`, default `50`).
    #[serde(default)]
    pub limit: Option<usize>,
    /// Keyset pagination cursor returned by a previous `list_sessions` response.
    #[serde(default)]
    pub cursor: Option<String>,
}

/// Input parameters for `get_server_health` (empty object; both `{}` and omitted arguments are accepted).
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
pub struct GetServerHealthInput {}

// ============================================================================
// Parsing, Validation & Cancellation Helpers
// ============================================================================

fn parse_enum_str<T: DeserializeOwned>(param_name: &str, raw: &str) -> Result<T, McpToolError> {
    let normalized = raw.trim().to_ascii_lowercase();
    serde_json::from_value(Value::String(normalized)).map_err(|_| {
        McpToolError::invalid_input(format!(
            "invalid value '{raw}' for parameter '{param_name}'"
        ))
    })
}

fn parse_platform(raw: &str) -> Result<u8, McpToolError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "android" => Ok(Platform::Android.to_u8()),
        "ios" => Ok(Platform::Ios.to_u8()),
        "web" => Ok(Platform::Web.to_u8()),
        "rn_android" | "react_native_android" => Ok(Platform::ReactNativeAndroid.to_u8()),
        "rn_ios" | "react_native_ios" => Ok(Platform::ReactNativeIos.to_u8()),
        _ => Err(McpToolError::invalid_input(format!(
            "invalid platform '{raw}' (expected one of: android, ios, web, rn_android, rn_ios)"
        ))),
    }
}

fn parse_capture_mode(raw: &str) -> Result<u8, McpToolError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "mobile_wireframe" => Ok(CaptureMode::MobileWireframe.to_u8()),
        "mobile_wireframe_tiles" => Ok(CaptureMode::MobileWireframeTiles.to_u8()),
        "web_rrweb_ndjson" => Ok(CaptureMode::WebRrwebNdjson.to_u8()),
        _ => Err(McpToolError::invalid_input(format!(
            "invalid capture_mode '{raw}' (expected one of: mobile_wireframe, mobile_wireframe_tiles, web_rrweb_ndjson)"
        ))),
    }
}

fn to_structured_result<T: serde::Serialize>(payload: T) -> Result<CallToolResult, ErrorData> {
    let value = serde_json::to_value(payload).map_err(|err| {
        tracing::warn!(error = %err, "failed to serialize MCP tool response");
        ErrorData::internal_error("failed to serialize tool response", None)
    })?;
    Ok(CallToolResult::structured(value))
}

/// RAII guard cancelling an in-flight SQL Console query if the owning async future is dropped
/// (e.g., on HTTP client disconnect or request timeout) before the blocking task finishes.
struct CancelOnDrop {
    token: SqlQueryCancelToken,
    armed: bool,
}

impl CancelOnDrop {
    fn new(token: SqlQueryCancelToken) -> Self {
        Self { token, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if self.armed {
            self.token.cancel();
        }
    }
}

// ============================================================================
// RatataMcpServer & 8 Read-Only MCP Tools
// ============================================================================

/// Read-only Model Context Protocol server exposing Ratata analytics, Datasette-hardened SQL,
/// feature flags, A/B experiment results, session replay metadata, and server health telemetry.
#[derive(Clone)]
pub struct RatataMcpServer {
    storage: Storage,
    health: Arc<dyn McpHealthProvider>,
    default_project_id: Option<ProjectId>,
    tool_router: ToolRouter<Self>,
}

impl RatataMcpServer {
    /// Creates a new [`RatataMcpServer`] backed by `storage` and an injected [`McpHealthProvider`].
    pub fn new(
        storage: Storage,
        health: Arc<dyn McpHealthProvider>,
        default_project_id: Option<ProjectId>,
    ) -> Self {
        Self {
            storage,
            health,
            default_project_id,
            tool_router: Self::tool_router(),
        }
    }

    /// Creates a standalone [`RatataMcpServer`] wired with [`StandaloneHealthProvider`]
    /// (for `ratata-server mcp-stdio` and self-contained tests).
    pub fn with_standalone_health(storage: Storage, default_project_id: Option<ProjectId>) -> Self {
        let health = Arc::new(StandaloneHealthProvider::new(storage.clone()));
        Self::new(storage, health, default_project_id)
    }

    /// Returns the configured fallback project ID (used in stdio mode or single-project setups).
    pub fn default_project_id(&self) -> Option<ProjectId> {
        self.default_project_id
    }
}

#[tool_router]
impl RatataMcpServer {
    #[tool(
        name = "list_tables_and_schema",
        description = "Inspect available read-only SQLite analytics views/tables (events_v, events_db.events, persons, groups, rollups) and synced external PostgreSQL wh_* warehouse tables with columns and bounded approximate row counts. Excludes all secret authentication and credential tables.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_tables_and_schema(
        &self,
        Parameters(req): Parameters<ListTablesAndSchemaInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            let is_scoped_mcp_key = auth_ctx
                .as_ref()
                .is_some_and(|a| a.key_type == ApiKeyType::Mcp);
            let res = if is_scoped_mcp_key {
                storage.sql_schema_scoped(pid)
            } else {
                storage.sql_schema(pid)
            };
            res.map_err(|err| map_sql_console_error(err, false))
        })
        .await;

        match outcome {
            Ok(Ok(schema)) => to_structured_result(schema),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "list_tables_and_schema blocking task failed");
                Ok(McpToolError::internal("schema introspection task failed")
                    .into_call_tool_result())
            }
        }
    }

    #[tool(
        name = "run_readonly_sql",
        description = "Execute a single Datasette-hardened read-only SQLite SELECT/WITH/EXPLAIN query against analytics tables (events_v, persons, groups, daily_*_rollups) and synced wh_* warehouse tables. Enforces strict read-only authorizer blocking writes/DDL/PRAGMA/ATTACH/secret tables, a 3-second execution timeout, and a 1,000-row cap.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn run_readonly_sql(
        &self,
        Parameters(req): Parameters<RunReadonlySqlInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }
        if ctx.ct.is_cancelled() {
            return Ok(McpToolError::cancelled("SQL query cancelled").into_call_tool_result());
        }

        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;
        let sql_req = SqlQueryRequest {
            sql: req.sql,
            params: req.params.map(SqlParams::from).unwrap_or_default(),
            limit: req.limit,
        };

        let cancel_token = SqlQueryCancelToken::new();
        let cancel_for_blocking = cancel_token.clone();
        let mut drop_guard = CancelOnDrop::new(cancel_token.clone());

        let mut join = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            let is_scoped_mcp_key = auth_ctx
                .as_ref()
                .is_some_and(|a| a.key_type == ApiKeyType::Mcp);
            let res = if is_scoped_mcp_key {
                storage.query_sql_scoped_cancellable(pid, &sql_req, Some(&cancel_for_blocking))
            } else {
                storage.query_sql_cancellable(&sql_req, Some(&cancel_for_blocking))
            };
            res.map_err(|err| map_sql_console_error(err, cancel_for_blocking.is_cancelled()))
        });

        let outcome = tokio::select! {
            biased;
            _ = ctx.ct.cancelled() => {
                cancel_token.cancel();
                drop_guard.disarm();
                return Ok(McpToolError::cancelled("SQL query cancelled").into_call_tool_result());
            }
            res = &mut join => {
                drop_guard.disarm();
                res
            }
        };

        match outcome {
            Ok(Ok(resp)) => to_structured_result(resp),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "run_readonly_sql blocking task failed");
                Ok(McpToolError::internal("SQL query task failed").into_call_tool_result())
            }
        }
    }

    #[tool(
        name = "get_analytics_overview",
        description = "Retrieve pre-aggregated product analytics overview metrics for a project: total events, persons, groups, DAU/WAU/MAU, daily active user series, and top events over a UTC date range (defaults to the last 30 days).",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_analytics_overview(
        &self,
        Parameters(req): Parameters<GetAnalyticsOverviewInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        if req.top_events_limit == Some(0) {
            return Ok(McpToolError::invalid_input("top_events_limit must be >= 1")
                .into_call_tool_result());
        }

        let now = Utc::now();
        let from_storage = req.from.as_ref().map(McpTimestamp::to_storage);
        let to_storage = req.to.as_ref().map(McpTimestamp::to_storage);
        let range = match resolve_date_range(
            None,
            from_storage.as_ref().map(FlexibleTimestamp::as_ref),
            to_storage.as_ref().map(FlexibleTimestamp::as_ref),
            req.from_ms,
            req.to_ms,
            now,
        ) {
            Ok(r) => r,
            Err(err) => return Ok(map_storage_error(err).into_call_tool_result()),
        };

        let query = OverviewQuery {
            range,
            top_events_limit: req.top_events_limit,
        };
        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            storage
                .query_overview(pid, &query)
                .map_err(map_storage_error)
        })
        .await;

        match outcome {
            Ok(Ok(resp)) => to_structured_result(resp),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "get_analytics_overview blocking task failed");
                Ok(
                    McpToolError::internal("analytics overview task failed")
                        .into_call_tool_result(),
                )
            }
        }
    }

    #[tool(
        name = "run_funnel_query",
        description = "Compute a multi-step conversion funnel (ordered, strict, or unordered) with conversion rates, step timing percentiles (avg/median/p90), optional property/cohort filters, breakdowns, and B2B group aggregation.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn run_funnel_query(
        &self,
        Parameters(req): Parameters<RunFunnelQueryInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        let steps = match req
            .steps
            .into_iter()
            .map(McpFunnelStep::into_storage)
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(s) => s,
            Err(err) => return Ok(err.into_call_tool_result()),
        };

        let order_type: FunnelOrderType = match req.order_type.as_deref() {
            Some(raw) if !raw.trim().is_empty() => match parse_enum_str("order_type", raw) {
                Ok(v) => v,
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            _ => FunnelOrderType::Ordered,
        };

        let breakdown_type: BreakdownType = match req.breakdown_type.as_deref() {
            Some(raw) if !raw.trim().is_empty() => match parse_enum_str("breakdown_type", raw) {
                Ok(v) => v,
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            _ => BreakdownType::Event,
        };

        if let Some(gti) = req.breakdown_group_type_index {
            if gti >= 5 {
                return Ok(McpToolError::invalid_input(
                    "breakdown_group_type_index must be in 0..=4",
                )
                .into_call_tool_result());
            }
        }

        let filters = match req
            .filters
            .into_iter()
            .map(McpAnalyticsFilter::into_storage)
            .collect::<Result<Vec<_>, _>>()
        {
            Ok(f) => f,
            Err(err) => return Ok(err.into_call_tool_result()),
        };

        let now = Utc::now();
        let from_storage = req.from.as_ref().map(McpTimestamp::to_storage);
        let to_storage = req.to.as_ref().map(McpTimestamp::to_storage);
        let range = match resolve_date_range(
            None,
            from_storage.as_ref().map(FlexibleTimestamp::as_ref),
            to_storage.as_ref().map(FlexibleTimestamp::as_ref),
            req.from_ms,
            req.to_ms,
            now,
        ) {
            Ok(r) => r,
            Err(err) => return Ok(map_storage_error(err).into_call_tool_result()),
        };

        let window_seconds = req.window_seconds.unwrap_or(DEFAULT_FUNNEL_WINDOW_SECONDS);
        if window_seconds == 0 {
            return Ok(
                McpToolError::invalid_input("window_seconds must be > 0").into_call_tool_result()
            );
        }

        let query = FunnelQuery {
            steps,
            range,
            order_type,
            window_seconds,
            breakdown: req
                .breakdown
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            breakdown_type,
            breakdown_group_type_index: req.breakdown_group_type_index,
            breakdown_limit: req.breakdown_limit,
            aggregation_group_type_index: req.aggregation_group_type_index,
            filters,
        };

        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            storage
                .query_funnel(pid, &query, now)
                .map_err(map_storage_error)
        })
        .await;

        match outcome {
            Ok(Ok(resp)) => to_structured_result(resp),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "run_funnel_query blocking task failed");
                Ok(McpToolError::internal("funnel query task failed").into_call_tool_result())
            }
        }
    }

    #[tool(
        name = "list_feature_flags",
        description = "List configured feature flags for a project including active state, experience continuity flag, rollout targeting rules, multivariate allocations, and JSON payloads.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_feature_flags(
        &self,
        Parameters(req): Parameters<ListFeatureFlagsInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;
        let include_deleted = req.include_deleted;

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            let flags = storage
                .list_feature_flags(pid, include_deleted)
                .map_err(map_storage_error)?;
            Ok::<_, McpToolError>(json!({
                "project_id": pid,
                "flags": flags,
            }))
        })
        .await;

        match outcome {
            Ok(Ok(payload)) => Ok(CallToolResult::structured(payload)),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "list_feature_flags blocking task failed");
                Ok(
                    McpToolError::internal("list feature flags task failed")
                        .into_call_tool_result(),
                )
            }
        }
    }

    #[tool(
        name = "get_experiment_results",
        description = "Compute A/B experiment statistical results including per-variant exposures, conversion/continuous metrics, two-proportion z-test or Welch t-test p-values, 95% confidence intervals, Holm-Bonferroni correction, Bayesian probability to beat control, and Sample Ratio Mismatch (SRM) check.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_experiment_results(
        &self,
        Parameters(req): Parameters<GetExperimentResultsInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        let now = Utc::now();
        let start_at = match req.start_at.as_ref() {
            Some(ts) => match ts.resolve_ms(false, now) {
                Ok(Some(ms)) => match DateTime::from_timestamp_millis(ms) {
                    Some(dt) => Some(dt),
                    None => {
                        return Ok(
                            McpToolError::invalid_input("start_at timestamp out of range")
                                .into_call_tool_result(),
                        );
                    }
                },
                Ok(None) => None,
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            None => None,
        };
        let end_at = match req.end_at.as_ref() {
            Some(ts) => match ts.resolve_ms(true, now) {
                Ok(Some(ms)) => match DateTime::from_timestamp_millis(ms) {
                    Some(dt) => Some(dt),
                    None => {
                        return Ok(McpToolError::invalid_input("end_at timestamp out of range")
                            .into_call_tool_result());
                    }
                },
                Ok(None) => None,
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            None => None,
        };
        if let (Some(s), Some(e)) = (start_at, end_at) {
            if s > e {
                return Ok(McpToolError::invalid_input("start_at must be <= end_at")
                    .into_call_tool_result());
            }
        }
        if let Some(alpha) = req.alpha {
            if !alpha.is_finite() || alpha <= 0.0 || alpha >= 1.0 {
                return Ok(McpToolError::invalid_input(
                    "alpha must be a finite number strictly between 0 and 1",
                )
                .into_call_tool_result());
            }
        }
        if let Some(min_n) = req.min_sample_size {
            if min_n > i64::MAX as u64 {
                return Ok(McpToolError::invalid_input(format!(
                    "min_sample_size ({min_n}) must be <= {}",
                    i64::MAX
                ))
                .into_call_tool_result());
            }
        }
        let aggregation: ExperimentContinuousAggregation = match req.aggregation.as_deref() {
            Some(raw) if !raw.trim().is_empty() => match parse_enum_str("aggregation", raw) {
                Ok(v) => v,
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            _ => ExperimentContinuousAggregation::SumPerUser,
        };

        let query = ExperimentResultsQuery {
            start_at,
            end_at,
            alpha: req.alpha,
            min_sample_size: req.min_sample_size,
            aggregation,
        };
        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;
        let experiment_id = req.experiment_id;

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            storage
                .compute_experiment_results(pid, experiment_id, &query, now)
                .map_err(map_storage_error)
        })
        .await;

        match outcome {
            Ok(Ok(resp)) => to_structured_result(resp),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "get_experiment_results blocking task failed");
                Ok(
                    McpToolError::internal("experiment results task failed")
                        .into_call_tool_result(),
                )
            }
        }
    }

    #[tool(
        name = "list_sessions",
        description = "List non-expired Web and Mobile Session Replay recordings for a project with keyset cursor pagination and filters by platform, capture mode, person_id, distinct_id, time range, and minimum duration.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_sessions(
        &self,
        Parameters(req): Parameters<ListSessionsInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        let auth_ctx = extract_auth_context(&ctx).cloned();
        if let Err(err) = check_project_scope_allowed(auth_ctx.as_ref(), req.project_id) {
            return Ok(err.into_call_tool_result());
        }

        let platform = match req.platform.as_deref() {
            Some(raw) if !raw.trim().is_empty() => match parse_platform(raw) {
                Ok(p) => Some(p),
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            _ => None,
        };
        let capture_mode = match req.capture_mode.as_deref() {
            Some(raw) if !raw.trim().is_empty() => match parse_capture_mode(raw) {
                Ok(cm) => Some(cm),
                Err(err) => return Ok(err.into_call_tool_result()),
            },
            _ => None,
        };
        if let Some(min_dur) = req.min_duration_ms {
            if min_dur < 0 {
                return Ok(McpToolError::invalid_input("min_duration_ms must be >= 0")
                    .into_call_tool_result());
            }
        }
        let limit = match req.limit {
            Some(0) => {
                return Ok(
                    McpToolError::invalid_input("limit must be >= 1").into_call_tool_result()
                );
            }
            Some(n) => n.min(MAX_SESSIONS_LIMIT),
            None => DEFAULT_SESSIONS_LIMIT,
        };

        let now = Utc::now();
        let from_ms = match req.from_ms {
            Some(ms) => match validate_timestamp_ms(ms) {
                Ok(valid) => Some(valid),
                Err(err) => return Ok(map_storage_error(err).into_call_tool_result()),
            },
            None => match req.from.as_ref() {
                Some(ts) => match ts.resolve_ms(false, now) {
                    Ok(opt) => opt,
                    Err(err) => return Ok(err.into_call_tool_result()),
                },
                None => None,
            },
        };
        let to_ms = match req.to_ms {
            Some(ms) => match validate_timestamp_ms(ms) {
                Ok(valid) => Some(valid),
                Err(err) => return Ok(map_storage_error(err).into_call_tool_result()),
            },
            None => match req.to.as_ref() {
                Some(ts) => match ts.resolve_ms(true, now) {
                    Ok(opt) => opt,
                    Err(err) => return Ok(err.into_call_tool_result()),
                },
                None => None,
            },
        };
        if let (Some(f), Some(t)) = (from_ms, to_ms) {
            if f > t {
                return Ok(
                    McpToolError::invalid_input("from must be <= to").into_call_tool_result()
                );
            }
        }

        let query = ReplaysListQuery {
            platform,
            capture_mode,
            person_id: req.person_id,
            distinct_id: req
                .distinct_id
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
            from_ms,
            to_ms,
            min_duration_ms: req.min_duration_ms,
            limit: Some(limit),
            cursor: req
                .cursor
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
        };

        let storage = self.storage.clone();
        let default_pid = self.default_project_id;
        let arg_pid = req.project_id;
        let now_ms = now.timestamp_millis();

        let outcome = tokio::task::spawn_blocking(move || {
            let pid = resolve_project_id(&storage, auth_ctx.as_ref(), default_pid, arg_pid)?;
            let page = storage
                .list_replays(pid, &query, now_ms)
                .map_err(map_storage_error)?;
            Ok::<_, McpToolError>(json!({
                "project_id": pid,
                "sessions": page.items,
                "next_cursor": page.next_cursor,
                "has_more": page.has_more,
            }))
        })
        .await;

        match outcome {
            Ok(Ok(payload)) => Ok(CallToolResult::structured(payload)),
            Ok(Err(tool_err)) => Ok(tool_err.into_call_tool_result()),
            Err(join_err) => {
                tracing::warn!(error = %join_err, "list_sessions blocking task failed");
                Ok(McpToolError::internal("list sessions task failed").into_call_tool_result())
            }
        }
    }

    #[tool(
        name = "get_server_health",
        description = "Inspect live Ratata server health, process memory RSS vs 150 MB/256 MB limits, SQLite/WAL/staging disk usage vs 5 GB volume budget, ingest throughput, query latencies, object storage metrics, backup status, and projected monthly Fly.io + Tigris USD cost vs the $5/month budget.",
        annotations(
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_server_health(
        &self,
        Parameters(_req): Parameters<GetServerHealthInput>,
        ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResult, ErrorData> {
        if let Err(err) = check_caller_allowed(extract_auth_context(&ctx)) {
            return Ok(err.into_call_tool_result());
        }

        match self.health.health_snapshot().await {
            Ok(snapshot) => Ok(CallToolResult::structured(snapshot)),
            Err(err) => {
                tracing::warn!(error = %err, "get_server_health provider failed");
                Ok(
                    McpToolError::internal("failed to collect server health snapshot")
                        .into_call_tool_result(),
                )
            }
        }
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for RatataMcpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_protocol_version(ProtocolVersion::V_2025_11_25)
            .with_server_info(Implementation::new("ratata-mcp", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Read-only Ratata analytics, SQL console, feature flags, A/B experiments, \
                 session replay, and server health MCP server. All tools are strictly read-only \
                 and idempotent.",
            )
    }

    fn supported_protocol_versions(&self) -> Cow<'static, [ProtocolVersion]> {
        Cow::Borrowed(ProtocolVersion::known_up_to(&ProtocolVersion::V_2025_11_25))
    }

    async fn list_tools(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        if let Err(err) = check_caller_allowed(extract_auth_context(&context)) {
            return Err(ErrorData::invalid_request(
                format!("forbidden: {}", err.message),
                Some(json!({
                    "code": err.code,
                    "error": err.message,
                })),
            ));
        }

        rmcp::handler::server::common::reject_cursor(request.as_ref())?;
        Ok(ListToolsResult::with_all_items(self.tool_router.list_all()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        let auth_ctx = extract_auth_context(&context);
        if let Err(err) = check_caller_allowed(auth_ctx) {
            return Ok(err.into_call_tool_result().into());
        }

        let name = request.name.as_ref();
        if self.tool_router.is_disabled(name) {
            return Err(ErrorData::new(
                ErrorCode::METHOD_NOT_FOUND,
                format!("unknown tool '{name}'"),
                None,
            ));
        }
        let Some(route) = self.tool_router.map.get(name) else {
            return Err(ErrorData::new(
                ErrorCode::METHOD_NOT_FOUND,
                format!("unknown tool '{name}'"),
                None,
            ));
        };

        // Pre-deserialization project-scope guard for all 7 project-scoped tools:
        // prevents scoped `rat_mcp_*` cross-project calls from returning `-32602`
        // when paired with malformed or missing tool parameters.
        if name != "get_server_health" {
            if let Some(arg_pid) = request
                .arguments
                .as_ref()
                .and_then(|args| args.get("project_id"))
                .and_then(parse_json_i64_or_str)
            {
                if let Err(err) = check_project_scope_allowed(auth_ctx, Some(arg_pid)) {
                    return Ok(err.into_call_tool_result().into());
                }
            }
        }

        let tcc = ToolCallContext::new(self, request, context);
        (route.call)(tcc).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratata_storage::StorageConfig;
    use tempfile::TempDir;

    #[test]
    fn tool_router_registers_all_8_readonly_tools_with_valid_object_schemas() {
        let dir = TempDir::new().expect("tempdir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
        let server = RatataMcpServer::with_standalone_health(storage, None);

        let tools = server.tool_router.list_all();
        let names: Vec<&str> = tools.iter().map(|t| t.name.as_ref()).collect();
        assert_eq!(names, MCP_TOOL_NAMES);

        for tool in &tools {
            assert_eq!(
                tool.input_schema.get("type").and_then(Value::as_str),
                Some("object"),
                "tool {} input_schema must have root type 'object'",
                tool.name
            );
            let ann = tool
                .annotations
                .as_ref()
                .expect("every tool must expose read-only annotations");
            assert_eq!(ann.read_only_hint, Some(true), "tool={}", tool.name);
            assert_eq!(ann.destructive_hint, Some(false), "tool={}", tool.name);
            assert_eq!(ann.idempotent_hint, Some(true), "tool={}", tool.name);
            assert_eq!(ann.open_world_hint, Some(false), "tool={}", tool.name);
        }

        let info = server.get_info();
        assert_eq!(info.protocol_version, ProtocolVersion::V_2025_11_25);
        assert_eq!(info.server_info.name, "ratata-mcp");
        assert!(info.capabilities.tools.is_some());
        assert!(server
            .supported_protocol_versions()
            .contains(&ProtocolVersion::V_2025_11_25));
    }

    #[test]
    fn mcp_inputs_accept_string_or_integer_ids_aliases_and_reject_invalid_values() {
        let schema_str: ListTablesAndSchemaInput =
            serde_json::from_value(json!({ "project_id": "54" })).expect("string project_id");
        assert_eq!(schema_str.project_id, Some(54));

        let schema_int: ListTablesAndSchemaInput =
            serde_json::from_value(json!({ "project_id": 54 })).expect("int project_id");
        assert_eq!(schema_int.project_id, Some(54));

        let schema_null: ListTablesAndSchemaInput =
            serde_json::from_value(json!({ "project_id": null })).expect("null project_id");
        assert_eq!(schema_null.project_id, None);

        assert!(
            serde_json::from_value::<ListTablesAndSchemaInput>(json!({ "project_id": "" }))
                .is_err()
        );
        assert!(
            serde_json::from_value::<ListTablesAndSchemaInput>(json!({ "project_id": "abc" }))
                .is_err()
        );
        assert!(
            serde_json::from_value::<ListTablesAndSchemaInput>(json!({ "project_id": 1.5 }))
                .is_err()
        );
        assert!(
            serde_json::from_value::<ListTablesAndSchemaInput>(json!({ "project_id": true }))
                .is_err()
        );

        let exp_str: GetExperimentResultsInput = serde_json::from_value(json!({
            "project_id": "56",
            "experiment_id": "12",
            "start_date": "2026-12-01",
            "end_date": "2026-12-27"
        }))
        .expect("string experiment_id + date aliases");
        assert_eq!(exp_str.project_id, Some(56));
        assert_eq!(exp_str.experiment_id, 12);
        assert!(exp_str.start_at.is_some());
        assert!(exp_str.end_at.is_some());

        let exp_alias: GetExperimentResultsInput =
            serde_json::from_value(json!({ "id": " 99 " })).expect("id alias trimmed");
        assert_eq!(exp_alias.experiment_id, 99);
        assert!(serde_json::from_value::<GetExperimentResultsInput>(
            json!({ "experiment_id": "1.5" })
        )
        .is_err());

        let funnel: RunFunnelQueryInput = serde_json::from_value(json!({
            "project_id": "55",
            "steps": [{"event": "a"}, {"event": "b"}],
            "order": "unordered",
            "date_from": "2026-12-01",
            "date_to": "2026-12-27"
        }))
        .expect("funnel aliases");
        assert_eq!(funnel.project_id, Some(55));
        assert_eq!(funnel.order_type.as_deref(), Some("unordered"));
        assert!(funnel.from.is_some());
        assert!(funnel.to.is_some());

        let sessions: ListSessionsInput = serde_json::from_value(json!({
            "project_id": "56",
            "person_id": "77",
            "date_from": "2026-12-01",
            "date_to": "2026-12-27"
        }))
        .expect("sessions string person_id + date aliases");
        assert_eq!(sessions.project_id, Some(56));
        assert_eq!(sessions.person_id, Some(77));
        assert!(sessions.from.is_some());
        assert!(sessions.to.is_some());

        // Pre-deserialization scope guard parses both integer and string project_id cleanly
        assert_eq!(parse_json_i64_or_str(&json!(42)), Some(42));
        assert_eq!(parse_json_i64_or_str(&json!("42")), Some(42));
        assert_eq!(parse_json_i64_or_str(&json!(" 42 ")), Some(42));
        assert_eq!(parse_json_i64_or_str(&json!("abc")), None);
        assert_eq!(parse_json_i64_or_str(&json!(1.5)), None);
        assert_eq!(parse_json_i64_or_str(&json!(true)), None);
    }
}
