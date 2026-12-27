//! Read-only Model Context Protocol (MCP) server for Ratata built on `rmcp 3.16.0`.
//!
//! Exposes 8 strictly read-only, idempotent MCP tools over both stateless Streamable HTTP
//! (`/mcp`) and stdio (`ratata-server mcp-stdio`), plus shared server health telemetry and
//! Fly.io + Tigris monthly cost projection helpers reused by `ratata-server`.

#![forbid(unsafe_code)]

pub mod auth;
pub mod health;
pub mod http;
pub mod server;
pub mod stdio;

pub use auth::{
    check_caller_allowed, check_project_scope_allowed, extract_auth_context, map_sql_console_error,
    map_storage_error, resolve_project_id, McpAuthContext, McpToolError,
};
pub use health::{
    compute_projected_monthly_cost, dir_size_bytes, parse_proc_status_memory,
    read_proc_self_status_memory, sample_process_memory, CostProjection, DiskTelemetry,
    IngestTelemetry, McpHealthProvider, MemoryTelemetry, ObjectStorageTelemetry, ProcStatusMemory,
    QueryLatencySnapshot, ServerHealthSnapshot, StandaloneHealthConfig, StandaloneHealthProvider,
    FLY_EGRESS_USD_PER_GB, FLY_MACHINE_USD_EU_30D, FLY_MACHINE_USD_US_30D, FLY_VOLUME_USD_PER_GB,
    MEMORY_LIMIT_BYTES, MEMORY_TARGET_BYTES, MIN_COST_EXTRAPOLATION_SECS, MONTHLY_BUDGET_USD,
    MONTH_SECS, QUERY_LATENCY_SLA_MS, TIGRIS_CLASS_A_USD_PER_1K, TIGRIS_CLASS_B_USD_PER_1K,
    TIGRIS_FREE_CLASS_A_PER_MO, TIGRIS_FREE_CLASS_B_PER_MO, TIGRIS_FREE_STORAGE_GB,
    TIGRIS_STORAGE_USD_PER_GB,
};
pub use http::build_streamable_http_service;
pub use server::{
    GetAnalyticsOverviewInput, GetExperimentResultsInput, GetServerHealthInput,
    ListFeatureFlagsInput, ListSessionsInput, ListTablesAndSchemaInput, McpAnalyticsFilter,
    McpFunnelStep, McpSqlParams, McpTimestamp, RatataMcpServer, RunFunnelQueryInput,
    RunReadonlySqlInput, MCP_TOOL_NAMES,
};
pub use stdio::{run_stdio, serve_io, McpStdioError};
