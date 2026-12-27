//! Datasette-hardened Read-Only SQL Console HTTP routes (`Feature #17`):
//! - `POST /api/admin/projects/{pid}/sql/query` (with RAII cancel-on-disconnect `sqlite3_interrupt`)
//! - `GET /api/admin/projects/{pid}/sql/schema`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{ensure_project_exists, ApiJson};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::Json;
use ratata_core::ProjectId;
use ratata_storage::{
    SqlConsoleError, SqlQueryCancelToken, SqlQueryRequest, SqlQueryResponse, SqlSchemaResponse,
};

/// RAII guard cancelling an in-flight SQL Console query via `sqlite3_interrupt` immediately
/// when the HTTP client disconnects (future dropped before `disarm()`).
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

/// `POST /api/admin/projects/{pid}/sql/query` — executes a Datasette-hardened read-only SQL query
/// with 3-second progress-handler timeout, 1,000-row truncation cap, and immediate cancel-on-disconnect.
pub async fn run_query(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<SqlQueryRequest>,
) -> Result<Json<SqlQueryResponse>, ApiError> {
    let storage_check = state.storage.clone();
    run_storage(move || ensure_project_exists(&storage_check, pid)).await?;

    let cancel_token = SqlQueryCancelToken::new();
    let mut cancel_guard = CancelOnDrop::new(cancel_token.clone());

    let storage = state.storage.clone();
    let res = tokio::task::spawn_blocking(move || {
        storage.query_sql_scoped_cancellable(pid, &req, Some(&cancel_token))
    })
    .await?;
    cancel_guard.disarm();

    let response = res.map_err(ApiError::from)?;
    Ok(Json(response))
}

/// `GET /api/admin/projects/{pid}/sql/schema` — bounded project-scoped schema introspection
/// excluding all secret/internal tables (`api_keys`, `admin_users`, `admin_sessions`,
/// `warehouse_sources`, `sqlite_*`, `*__staging`).
pub async fn get_schema(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path(pid): Path<ProjectId>,
) -> Result<Json<SqlSchemaResponse>, ApiError> {
    let storage = state.storage.clone();
    let schema =
        tokio::task::spawn_blocking(move || -> Result<SqlSchemaResponse, SqlConsoleError> {
            ensure_project_exists(&storage, pid)?;
            storage.sql_schema(pid)
        })
        .await?
        .map_err(ApiError::from)?;

    Ok(Json(schema))
}
