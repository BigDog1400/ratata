//! Admin Projects & API Keys CRUD routes:
//! - `GET    /api/admin/projects`
//! - `POST   /api/admin/projects`
//! - `GET    /api/admin/projects/{pid}/keys`
//! - `POST   /api/admin/projects/{pid}/keys`
//! - `DELETE /api/admin/projects/{pid}/keys/{kid}`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{ensure_project_exists, ApiJson, ApiQuery, DeletedResponse};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use ratata_core::ProjectId;
use ratata_storage::{
    generate_api_key, ApiKeyRecord, ApiKeyType, CreateApiKeyInput, CreateProjectInput,
    ProjectRecord,
};
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Serialize)]
pub struct ProjectsListResponse {
    pub projects: Vec<ProjectRecord>,
}

#[derive(Debug, Deserialize)]
pub struct CreateProjectRequest {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub retention_days: Option<i64>,
    #[serde(default)]
    pub replay_ttl_days: Option<i64>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ListKeysQuery {
    #[serde(default)]
    pub include_revoked: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct KeysListResponse {
    pub keys: Vec<ApiKeyRecord>,
}

#[derive(Debug, Deserialize)]
pub struct CreateApiKeyRequest {
    pub name: String,
    #[serde(alias = "type")]
    pub key_type: String,
}

/// Response returned ONCE at `POST /api/admin/projects/{pid}/keys` (`201 Created`).
#[derive(Serialize)]
pub struct CreatedApiKeyResponse {
    pub id: i64,
    pub project_id: Option<ProjectId>,
    pub key_type: ApiKeyType,
    pub name: String,
    pub key_prefix: String,
    pub key_last4: String,
    pub key: String,
    pub created_at: DateTime<Utc>,
}

impl fmt::Debug for CreatedApiKeyResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CreatedApiKeyResponse")
            .field("id", &self.id)
            .field("project_id", &self.project_id)
            .field("key_type", &self.key_type)
            .field("name", &self.name)
            .field("key_prefix", &self.key_prefix)
            .field("key_last4", &self.key_last4)
            .field("key", &"[REDACTED]")
            .field("created_at", &self.created_at)
            .finish()
    }
}

/// `GET /api/admin/projects`
pub async fn list_projects(
    _auth: AdminAuth,
    State(state): State<AppState>,
) -> Result<Json<ProjectsListResponse>, ApiError> {
    let storage = state.storage.clone();
    let projects = run_storage(move || storage.list_projects()).await?;
    Ok(Json(ProjectsListResponse { projects }))
}

/// `POST /api/admin/projects`
pub async fn create_project(
    _auth: AdminAuth,
    State(state): State<AppState>,
    ApiJson(req): ApiJson<CreateProjectRequest>,
) -> Result<(StatusCode, Json<ProjectRecord>), ApiError> {
    let input = CreateProjectInput {
        name: req.name,
        slug: req.slug,
        timezone: req.timezone,
        retention_days: req.retention_days,
        replay_ttl_days: req.replay_ttl_days,
    };
    let storage = state.storage.clone();
    let now = Utc::now();
    let project = run_storage(move || storage.create_project(&input, now)).await?;
    Ok((StatusCode::CREATED, Json(project)))
}

/// `GET /api/admin/projects/{pid}/keys`
pub async fn list_keys(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(query): ApiQuery<ListKeysQuery>,
) -> Result<Json<KeysListResponse>, ApiError> {
    let include_revoked = query.include_revoked.unwrap_or(false);
    let storage = state.storage.clone();
    let keys = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_api_keys(pid, include_revoked)
    })
    .await?;
    Ok(Json(KeysListResponse { keys }))
}

/// `POST /api/admin/projects/{pid}/keys`
pub async fn create_key(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<CreateApiKeyRequest>,
) -> Result<(StatusCode, Json<CreatedApiKeyResponse>), ApiError> {
    let key_type = ApiKeyType::parse(req.key_type.trim().to_ascii_lowercase().as_str())?;
    let generated = generate_api_key(key_type);
    let raw_key = generated.raw_key.clone();

    let input = CreateApiKeyInput {
        project_id: Some(pid),
        key_type,
        name: req.name,
        key_prefix: generated.key_prefix,
        key_last4: generated.key_last4,
        key_hash: generated.key_hash,
    };

    let storage = state.storage.clone();
    let now = Utc::now();
    let rec = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.create_api_key(&input, now)
    })
    .await?;

    Ok((
        StatusCode::CREATED,
        Json(CreatedApiKeyResponse {
            id: rec.id,
            project_id: rec.project_id,
            key_type: rec.key_type,
            name: rec.name,
            key_prefix: rec.key_prefix,
            key_last4: rec.key_last4,
            key: raw_key,
            created_at: rec.created_at,
        }),
    ))
}

/// `DELETE /api/admin/projects/{pid}/keys/{kid}` — revokes key and IMMEDIATELY invalidates `KeyCache`!
pub async fn delete_key(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, kid)): Path<(ProjectId, i64)>,
) -> Result<Json<DeletedResponse>, ApiError> {
    let storage = state.storage.clone();
    let now = Utc::now();
    let revoked = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.revoke_api_key(pid, kid, now)
    })
    .await?;

    if !revoked {
        return Err(ApiError::not_found(format!("API key {kid} not found")));
    }

    // Instant revocation: immediately evict from bounded KeyCache so the very next request fails with 401!
    state.key_cache.invalidate_key_id(kid);

    Ok(Json(DeletedResponse { deleted: true }))
}
