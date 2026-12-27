//! Unauthenticated liveness probe (`GET /healthz`) and authenticated live resource,
//! ingestion, query latency, object storage, backup, and cost telemetry (`GET /api/admin/health`).
//!
//! `GET /healthz` intentionally exposes ONLY `{ "status": "ok" }` (strictly 1 key) with zero
//! RSS, disk, cost, or secret data.

use crate::auth::AdminAuth;
use crate::error::ApiError;
use crate::state::AppState;
use axum::extract::State;
use axum::Json;
use ratata_mcp::ServerHealthSnapshot;
use serde::Serialize;
use std::sync::Arc;

#[derive(Debug, Serialize)]
pub struct HealthzResponse {
    pub status: &'static str,
}

/// `GET /healthz` — unauthenticated `200 OK { "status": "ok" }`.
pub async fn healthz() -> Json<HealthzResponse> {
    Json(HealthzResponse { status: "ok" })
}

/// `GET /api/admin/health` — authenticated live server health, memory/disk utilization,
/// ingest throughput, query latency R-7 percentiles, object storage stats, backup summary,
/// and Fly.io + Tigris projected monthly USD cost.
pub async fn admin_health(
    State(state): State<AppState>,
    _auth: AdminAuth,
) -> Result<Json<ServerHealthSnapshot>, ApiError> {
    let snapshot = state
        .health
        .collect_snapshot(
            state.storage.clone(),
            Arc::clone(&state.blob_store),
            state.batch_writer.clone(),
        )
        .await?;
    Ok(Json(snapshot))
}
