//! Authenticated dashboard library for a single project.

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{ensure_project_exists, ApiJson};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::Json;
use ratata_core::ProjectId;
use ratata_storage::{ReportLibrary, ReportLibraryChange};

pub async fn library(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
) -> Result<Json<ReportLibrary>, ApiError> {
    let storage = state.storage.clone();
    let library = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.report_library(pid)
    })
    .await?;
    Ok(Json(library))
}

pub async fn change_library(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(change): ApiJson<ReportLibraryChange>,
) -> Result<Json<ReportLibrary>, ApiError> {
    let storage = state.storage.clone();
    let library = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.change_report_library(pid, change)
    })
    .await?;
    Ok(Json(library))
}
