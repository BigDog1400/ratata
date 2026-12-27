//! Admin Backup HTTP endpoints (`Feature #19`):
//! - `POST /api/admin/backups/run` (accepts empty POST body OR optional JSON)
//! - `GET /api/admin/backups` (`?limit=50`, `?backup_type=core|events`)

use crate::auth::AdminAuth;
use crate::backups::{BackupRunRequest, BackupRunResult, BackupScope};
use crate::compression::read_bounded_http_body;
use crate::error::{run_storage, ApiError};
use crate::routes::ApiQuery;
use crate::state::AppState;
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap};
use axum::Json;
use chrono::NaiveDate;
use ratata_storage::{BackupRecord, BackupType};
use serde::{Deserialize, Serialize};

const MAX_BACKUP_RUN_BODY_BYTES: usize = 64 * 1024;
const DEFAULT_BACKUPS_LIST_LIMIT: usize = 50;

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct BackupRunHttpPayload {
    #[serde(default)]
    scope: Option<BackupScope>,
    #[serde(default)]
    backup_type: Option<BackupScope>,
    #[serde(default)]
    date: Option<String>,
    #[serde(default)]
    force: Option<bool>,
}

fn is_optional_json_content_type(headers: &HeaderMap) -> bool {
    let Some(val) = headers.get(header::CONTENT_TYPE) else {
        return true;
    };
    let Ok(s) = val.to_str() else {
        return false;
    };
    let essence = s.split(';').next().unwrap_or("").trim();
    if essence.is_empty() {
        return true;
    }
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

/// `POST /api/admin/backups/run` — triggers an immediate online backup (`core.db` + `events.db`).
///
/// Explicitly accepts an empty POST body (with or without `Content-Type`) OR an optional JSON
/// object `{ "scope"?: "all"|"core"|"events", "backup_type"?: ..., "date"?: "YYYY-MM-DD", "force"?: bool }`.
pub async fn run_backup(
    State(state): State<AppState>,
    _auth: AdminAuth,
    headers: HeaderMap,
    body: Body,
) -> Result<Json<BackupRunResult>, ApiError> {
    let bounded = read_bounded_http_body(
        &headers,
        body,
        MAX_BACKUP_RUN_BODY_BYTES,
        &state.body_byte_budget,
        &state.large_body_semaphore,
    )
    .await?;

    let req = if bounded.bytes.iter().all(|b| b.is_ascii_whitespace()) {
        BackupRunRequest::default()
    } else {
        if !is_optional_json_content_type(&headers) {
            return Err(ApiError::unsupported_media_type(
                "expected Content-Type: application/json for non-empty backup request body",
            ));
        }
        let payload: BackupRunHttpPayload = serde_json::from_slice(&bounded.bytes)
            .map_err(|e| ApiError::bad_request(format!("invalid JSON backup request: {e}")))?;

        let scope = match (payload.scope, payload.backup_type) {
            (Some(a), Some(b)) if a != b => {
                return Err(ApiError::bad_request(
                    "conflicting 'scope' and 'backup_type' values",
                ));
            }
            (Some(s), _) | (None, Some(s)) => s,
            (None, None) => BackupScope::All,
        };

        let date = match payload
            .date
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => {
                let parsed = NaiveDate::parse_from_str(raw, "%Y-%m-%d").map_err(|_| {
                    ApiError::bad_request(format!("invalid date '{raw}' (expected YYYY-MM-DD)"))
                })?;
                Some(parsed)
            }
            None => None,
        };

        BackupRunRequest {
            scope,
            date,
            force: payload.force.unwrap_or(false),
        }
    };

    drop(bounded);

    let result = state.backup_service.run_backup(req, false).await?;
    Ok(Json(result))
}

#[derive(Debug, Default, Deserialize)]
pub struct ListBackupsQueryParams {
    pub limit: Option<usize>,
    pub backup_type: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ListBackupsResponse {
    pub backups: Vec<BackupRecord>,
    pub total: usize,
}

/// `GET /api/admin/backups` — lists recorded backup runs ordered newest-first.
pub async fn list_backups(
    State(state): State<AppState>,
    _auth: AdminAuth,
    ApiQuery(params): ApiQuery<ListBackupsQueryParams>,
) -> Result<Json<ListBackupsResponse>, ApiError> {
    if params.limit == Some(0) {
        return Err(ApiError::bad_request("limit must be >= 1"));
    }
    let limit = params
        .limit
        .unwrap_or(DEFAULT_BACKUPS_LIST_LIMIT)
        .clamp(1, 500);
    let backup_type = match params
        .backup_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(BackupType::parse(raw).map_err(ApiError::from)?),
        None => None,
    };

    let storage = state.storage.clone();
    let backups = run_storage(move || storage.list_backups(backup_type, limit)).await?;
    let total = backups.len();

    Ok(Json(ListBackupsResponse { backups, total }))
}
