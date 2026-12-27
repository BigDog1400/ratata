//! Admin Data Warehouse External PostgreSQL Sync routes wired to [`ratata_pgsync::PgSyncCoordinator`]:
//! - `GET    /api/admin/projects/{pid}/warehouse/sources`
//! - `POST   /api/admin/projects/{pid}/warehouse/sources`
//! - `GET    /api/admin/projects/{pid}/warehouse/sources/{sid}`
//! - `PATCH  /api/admin/projects/{pid}/warehouse/sources/{sid}`
//! - `DELETE /api/admin/projects/{pid}/warehouse/sources/{sid}` (`?drop_tables=true|false`)
//! - `POST   /api/admin/projects/{pid}/warehouse/sources/{sid}/sync`
//! - `GET    /api/admin/projects/{pid}/warehouse/sources/{sid}/runs` (`?limit=...`)
//! - `GET    /api/admin/projects/{pid}/warehouse/tables`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{ensure_project_exists, ApiJson, ApiQuery, DeletedResponse};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use ratata_core::ProjectId;
use ratata_pgsync::{
    parse_and_redact_dsn, validate_config_pg_ident, validate_source_name, CreateSourceRequest,
    SecretDsn, SourceSyncReport, TableSyncConfig, UpdateSourceRequest, WarehouseSourceView,
};
use ratata_storage::{SyncedWarehouseTableInfo, WarehouseSyncRunRecord};
use serde::{Deserialize, Serialize};
use std::fmt;

const DEFAULT_SYNC_INTERVAL_SECS: i64 = 3600;
const DEFAULT_RUNS_LIMIT: usize = 50;

#[derive(Deserialize)]
pub struct CreateWarehouseSourceBody {
    pub name: String,
    pub dsn: String,
    #[serde(default = "default_schema_name", alias = "schema")]
    pub schema_name: String,
    #[serde(default)]
    pub tables: Vec<TableSyncConfig>,
    #[serde(default)]
    pub auto_discover: bool,
    #[serde(default)]
    pub sync_interval_secs: Option<i64>,
    #[serde(default)]
    pub sync_interval_minutes: Option<i64>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl fmt::Debug for CreateWarehouseSourceBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreateWarehouseSourceBody")
            .field("name", &self.name)
            .field("dsn", &"[REDACTED]")
            .field("schema_name", &self.schema_name)
            .field("tables", &self.tables)
            .field("auto_discover", &self.auto_discover)
            .field("sync_interval_secs", &self.sync_interval_secs)
            .field("sync_interval_minutes", &self.sync_interval_minutes)
            .field("enabled", &self.enabled)
            .finish()
    }
}

#[derive(Deserialize, Default)]
pub struct PatchWarehouseSourceBody {
    #[serde(default)]
    pub dsn: Option<String>,
    #[serde(default, alias = "schema")]
    pub schema_name: Option<String>,
    #[serde(default)]
    pub tables: Option<Vec<TableSyncConfig>>,
    #[serde(default)]
    pub auto_discover: bool,
    #[serde(default)]
    pub sync_interval_secs: Option<i64>,
    #[serde(default)]
    pub sync_interval_minutes: Option<i64>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

impl fmt::Debug for PatchWarehouseSourceBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PatchWarehouseSourceBody")
            .field("dsn", &self.dsn.as_ref().map(|_| "[REDACTED]"))
            .field("schema_name", &self.schema_name)
            .field("tables", &self.tables)
            .field("auto_discover", &self.auto_discover)
            .field("sync_interval_secs", &self.sync_interval_secs)
            .field("sync_interval_minutes", &self.sync_interval_minutes)
            .field("enabled", &self.enabled)
            .finish()
    }
}

fn default_schema_name() -> String {
    "public".to_owned()
}
fn default_true() -> bool {
    true
}

fn resolve_sync_interval_secs(
    secs: Option<i64>,
    minutes: Option<i64>,
) -> Result<Option<i64>, ApiError> {
    let from_minutes = match minutes {
        Some(m) => {
            if m < 0 {
                return Err(ApiError::bad_request("sync_interval_minutes must be >= 0"));
            }
            let converted = m.checked_mul(60).ok_or_else(|| {
                ApiError::bad_request("sync_interval_minutes overflows i64 seconds")
            })?;
            Some(converted)
        }
        None => None,
    };
    if let Some(s) = secs {
        if s < 0 {
            return Err(ApiError::bad_request("sync_interval_secs must be >= 0"));
        }
    }
    match (secs, from_minutes) {
        (Some(s), Some(m_secs)) if s != m_secs => Err(ApiError::bad_request(
            "conflicting sync_interval_secs and sync_interval_minutes values",
        )),
        (Some(s), _) => Ok(Some(s)),
        (None, Some(m_secs)) => Ok(Some(m_secs)),
        (None, None) => Ok(None),
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct DeleteSourceQuery {
    #[serde(default)]
    pub drop_tables: Option<bool>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ListRunsQuery {
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct WarehouseSourcesListResponse {
    pub sources: Vec<WarehouseSourceView>,
}

#[derive(Debug, Serialize)]
pub struct WarehouseRunsListResponse {
    pub runs: Vec<WarehouseSyncRunRecord>,
}

#[derive(Debug, Serialize)]
pub struct WarehouseTablesListResponse {
    pub tables: Vec<SyncedWarehouseTableInfo>,
}

async fn verify_project(state: &AppState, pid: ProjectId) -> Result<(), ApiError> {
    let storage = state.storage.clone();
    run_storage(move || ensure_project_exists(&storage, pid)).await
}

fn parse_warehouse_source_id(raw: &str) -> Result<i64, ApiError> {
    if raw.is_empty() || raw.starts_with('0') || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::not_found("warehouse source not found"));
    }
    match raw.parse::<i64>() {
        Ok(id) if id > 0 => Ok(id),
        _ => Err(ApiError::not_found("warehouse source not found")),
    }
}

/// `GET /api/admin/projects/{pid}/warehouse/sources`
pub async fn list_sources(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
) -> Result<Json<WarehouseSourcesListResponse>, ApiError> {
    verify_project(&state, pid).await?;
    let sources = state.pgsync.list_sources(pid).await?;
    Ok(Json(WarehouseSourcesListResponse { sources }))
}

/// `POST /api/admin/projects/{pid}/warehouse/sources`
pub async fn create_source(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(body): ApiJson<CreateWarehouseSourceBody>,
) -> Result<(StatusCode, Json<WarehouseSourceView>), ApiError> {
    verify_project(&state, pid).await?;
    validate_source_name(&body.name)?;
    validate_config_pg_ident(&body.schema_name, "schema")?;
    let dsn = SecretDsn::new(body.dsn);
    let _ = parse_and_redact_dsn(&dsn)?;
    if body.tables.is_empty() && !body.auto_discover {
        return Err(ApiError::bad_request_with_code(
            "at least one table must be configured unless auto_discover is true",
            "invalid_warehouse_input",
        ));
    }
    if body.auto_discover && !body.tables.is_empty() {
        return Err(ApiError::bad_request_with_code(
            "auto_discover cannot be true when explicit tables are provided",
            "invalid_warehouse_input",
        ));
    }
    let sync_interval_secs =
        resolve_sync_interval_secs(body.sync_interval_secs, body.sync_interval_minutes)?
            .unwrap_or(DEFAULT_SYNC_INTERVAL_SECS);
    let req = CreateSourceRequest {
        name: body.name,
        dsn,
        schema_name: body.schema_name,
        tables: body.tables,
        sync_interval_secs,
        enabled: body.enabled,
    };
    let created = state.pgsync.create_source(pid, req).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// `GET /api/admin/projects/{pid}/warehouse/sources/{sid}`
pub async fn get_source(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, raw_sid)): Path<(ProjectId, String)>,
) -> Result<Json<WarehouseSourceView>, ApiError> {
    verify_project(&state, pid).await?;
    let sid = parse_warehouse_source_id(&raw_sid)?;
    let source = state.pgsync.get_source(pid, sid).await?;
    match source {
        Some(s) => Ok(Json(s)),
        None => Err(ApiError::not_found(format!(
            "warehouse source {sid} not found"
        ))),
    }
}

/// `PATCH /api/admin/projects/{pid}/warehouse/sources/{sid}`
pub async fn patch_source(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, raw_sid)): Path<(ProjectId, String)>,
    ApiJson(body): ApiJson<PatchWarehouseSourceBody>,
) -> Result<Json<WarehouseSourceView>, ApiError> {
    verify_project(&state, pid).await?;
    let sid = parse_warehouse_source_id(&raw_sid)?;
    let tables = match body.tables {
        Some(ref t) if t.is_empty() && !body.auto_discover => {
            return Err(ApiError::bad_request_with_code(
                "at least one table must be configured unless auto_discover is true",
                "invalid_warehouse_input",
            ));
        }
        Some(ref t) if !t.is_empty() && body.auto_discover => {
            return Err(ApiError::bad_request_with_code(
                "auto_discover cannot be true when explicit tables are provided",
                "invalid_warehouse_input",
            ));
        }
        None if body.auto_discover => Some(Vec::new()),
        other => other,
    };
    let sync_interval_secs =
        resolve_sync_interval_secs(body.sync_interval_secs, body.sync_interval_minutes)?;
    let req = UpdateSourceRequest {
        dsn: body.dsn.map(SecretDsn::new),
        schema_name: body.schema_name,
        tables,
        sync_interval_secs,
        enabled: body.enabled,
    };
    let updated = state.pgsync.update_source(pid, sid, req).await?;
    Ok(Json(updated))
}

/// `DELETE /api/admin/projects/{pid}/warehouse/sources/{sid}`
pub async fn delete_source(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, raw_sid)): Path<(ProjectId, String)>,
    ApiQuery(params): ApiQuery<DeleteSourceQuery>,
) -> Result<Json<DeletedResponse>, ApiError> {
    verify_project(&state, pid).await?;
    let sid = parse_warehouse_source_id(&raw_sid)?;
    let drop_tables = params.drop_tables.unwrap_or(true);
    let deleted = state.pgsync.delete_source(pid, sid, drop_tables).await?;
    if !deleted {
        return Err(ApiError::not_found(format!(
            "warehouse source {sid} not found"
        )));
    }
    Ok(Json(DeletedResponse { deleted: true }))
}

/// `POST /api/admin/projects/{pid}/warehouse/sources/{sid}/sync`
pub async fn sync_source(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, raw_sid)): Path<(ProjectId, String)>,
) -> Result<Json<SourceSyncReport>, ApiError> {
    verify_project(&state, pid).await?;
    let sid = parse_warehouse_source_id(&raw_sid)?;
    let report = state.pgsync.sync_source(pid, sid).await?;
    Ok(Json(report))
}

/// `GET /api/admin/projects/{pid}/warehouse/sources/{sid}/runs`
pub async fn list_runs(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, raw_sid)): Path<(ProjectId, String)>,
    ApiQuery(params): ApiQuery<ListRunsQuery>,
) -> Result<Json<WarehouseRunsListResponse>, ApiError> {
    verify_project(&state, pid).await?;
    let sid = parse_warehouse_source_id(&raw_sid)?;
    let limit = params.limit.unwrap_or(DEFAULT_RUNS_LIMIT).clamp(1, 500);
    let runs = state.pgsync.list_sync_runs(pid, sid, limit).await?;
    Ok(Json(WarehouseRunsListResponse { runs }))
}

/// `GET /api/admin/projects/{pid}/warehouse/tables`
pub async fn list_tables(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
) -> Result<Json<WarehouseTablesListResponse>, ApiError> {
    verify_project(&state, pid).await?;
    let tables = state.pgsync.list_tables(pid).await?;
    Ok(Json(WarehouseTablesListResponse { tables }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_sync_interval_secs_handles_minutes_secs_conflicts_and_bounds() {
        assert_eq!(resolve_sync_interval_secs(None, None).unwrap(), None);
        assert_eq!(
            resolve_sync_interval_secs(Some(1800), None).unwrap(),
            Some(1800)
        );
        assert_eq!(
            resolve_sync_interval_secs(None, Some(60)).unwrap(),
            Some(3600)
        );
        assert_eq!(
            resolve_sync_interval_secs(Some(7200), Some(120)).unwrap(),
            Some(7200)
        );
        assert_eq!(
            resolve_sync_interval_secs(Some(-1), None)
                .unwrap_err()
                .status_code(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            resolve_sync_interval_secs(None, Some(-5))
                .unwrap_err()
                .status_code(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            resolve_sync_interval_secs(None, Some(i64::MAX))
                .unwrap_err()
                .status_code(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            resolve_sync_interval_secs(Some(3600), Some(120))
                .unwrap_err()
                .status_code(),
            StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn parse_warehouse_source_id_accepts_positive_canonical_ids_and_returns_404_otherwise() {
        assert_eq!(parse_warehouse_source_id("1").unwrap(), 1);
        assert_eq!(parse_warehouse_source_id("99999").unwrap(), 99999);
        assert_eq!(
            parse_warehouse_source_id(&i64::MAX.to_string()).unwrap(),
            i64::MAX
        );

        for invalid in [
            "",
            "0",
            "01",
            "-1",
            "+1",
            "nonexistent_src_999",
            "12abc",
            " 1",
            "1 ",
            "9223372036854775808",
        ] {
            assert_eq!(
                parse_warehouse_source_id(invalid)
                    .unwrap_err()
                    .status_code(),
                StatusCode::NOT_FOUND,
                "expected 404 for raw_sid={invalid:?}"
            );
        }
    }
}
