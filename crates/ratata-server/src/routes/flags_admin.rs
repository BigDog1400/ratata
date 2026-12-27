//! Admin Feature Flags & A/B Experiments CRUD + Statistical Results routes:
//! - `GET/POST           /api/admin/projects/{pid}/flags`
//! - `GET/PATCH/DELETE   /api/admin/projects/{pid}/flags/{flag_key}`
//! - `GET/POST           /api/admin/projects/{pid}/experiments`
//! - `GET/PATCH/DELETE   /api/admin/projects/{pid}/experiments/{eid}`
//! - `GET                /api/admin/projects/{pid}/experiments/{eid}/results`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{
    deserialize_double_option, ensure_project_exists, parse_enum_param,
    parse_flexible_timestamp_ms, ApiJson, ApiQuery, DeletedResponse,
};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use chrono::{DateTime, Utc};
use ratata_core::models::{DEFAULT_EXPERIMENT_ALPHA, DEFAULT_MIN_SAMPLE_SIZE};
use ratata_core::{
    Experiment, ExperimentId, ExperimentMetricType, ExperimentStatus, ExperimentVariantSpec,
    FeatureFlag, FlagFilters, ProjectId,
};
use ratata_storage::{
    CreateExperimentInput, CreateFlagInput, ExperimentContinuousAggregation,
    ExperimentResultsQuery, ExperimentResultsResponse, UpdateExperimentInput, UpdateFlagInput,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Default)]
pub struct ListFlagsQuery {
    #[serde(default)]
    pub include_deleted: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct FlagsListResponse {
    pub flags: Vec<FeatureFlag>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PatchFlagRequest {
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub name: Option<Option<String>>,
    #[serde(default)]
    pub active: Option<bool>,
    #[serde(default)]
    pub ensure_experience_continuity: Option<bool>,
    #[serde(default)]
    pub filters: Option<FlagFilters>,
}

#[derive(Debug, Serialize)]
pub struct ExperimentsListResponse {
    pub experiments: Vec<Experiment>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ExperimentMetricCompat {
    #[serde(rename = "type", default)]
    pub metric_type: Option<ExperimentMetricType>,
    #[serde(default)]
    pub event_name: Option<String>,
    #[serde(default)]
    pub property_name: Option<String>,
}

fn default_control_variant() -> String {
    "control".to_owned()
}
fn default_experiment_alpha() -> f64 {
    DEFAULT_EXPERIMENT_ALPHA
}
fn default_experiment_min_sample_size() -> u64 {
    DEFAULT_MIN_SAMPLE_SIZE
}

#[derive(Debug, Deserialize)]
pub struct CreateExperimentRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub feature_flag_key: String,
    #[serde(default)]
    pub metric_type: Option<ExperimentMetricType>,
    #[serde(default)]
    pub goal_event: Option<String>,
    #[serde(default, alias = "metric_property")]
    pub goal_property: Option<String>,
    #[serde(default)]
    pub metric: Option<ExperimentMetricCompat>,
    #[serde(default = "default_control_variant")]
    pub control_variant: String,
    #[serde(default)]
    pub variants: Vec<ExperimentVariantSpec>,
    #[serde(default)]
    pub status: ExperimentStatus,
    #[serde(default = "default_experiment_alpha")]
    pub alpha: f64,
    #[serde(default = "default_experiment_min_sample_size")]
    pub min_sample_size: u64,
    #[serde(default, alias = "start_date")]
    pub start_at: Option<DateTime<Utc>>,
    #[serde(default, alias = "end_date")]
    pub end_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PatchExperimentRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub metric_type: Option<ExperimentMetricType>,
    #[serde(default)]
    pub goal_event: Option<String>,
    #[serde(
        default,
        alias = "metric_property",
        deserialize_with = "deserialize_double_option"
    )]
    pub goal_property: Option<Option<String>>,
    #[serde(default)]
    pub control_variant: Option<String>,
    #[serde(default)]
    pub variants: Option<Vec<ExperimentVariantSpec>>,
    #[serde(default)]
    pub status: Option<ExperimentStatus>,
    #[serde(default)]
    pub alpha: Option<f64>,
    #[serde(default)]
    pub min_sample_size: Option<u64>,
    #[serde(
        default,
        alias = "start_date",
        deserialize_with = "deserialize_double_option"
    )]
    pub start_at: Option<Option<DateTime<Utc>>>,
    #[serde(
        default,
        alias = "end_date",
        deserialize_with = "deserialize_double_option"
    )]
    pub end_at: Option<Option<DateTime<Utc>>>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ExperimentResultsQueryParams {
    #[serde(alias = "start_date")]
    pub start_at: Option<String>,
    #[serde(alias = "end_date")]
    pub end_at: Option<String>,
    pub alpha: Option<f64>,
    pub min_sample_size: Option<u64>,
    pub aggregation: Option<String>,
}

fn validate_min_sample_size(min_sample_size: Option<u64>) -> Result<(), ApiError> {
    if let Some(n) = min_sample_size {
        if n > i64::MAX as u64 {
            return Err(ApiError::bad_request(format!(
                "min_sample_size ({n}) must be <= {}",
                i64::MAX
            )));
        }
    }
    Ok(())
}

/// `GET /api/admin/projects/{pid}/flags`
pub async fn list_flags(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<ListFlagsQuery>,
) -> Result<Json<FlagsListResponse>, ApiError> {
    let include_deleted = params.include_deleted.unwrap_or(false);
    let storage = state.storage.clone();
    let flags = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_feature_flags(pid, include_deleted)
    })
    .await?;
    Ok(Json(FlagsListResponse { flags }))
}

/// `POST /api/admin/projects/{pid}/flags`
pub async fn create_flag(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(input): ApiJson<CreateFlagInput>,
) -> Result<(StatusCode, Json<FeatureFlag>), ApiError> {
    let storage = state.storage.clone();
    let now = Utc::now();
    let flag = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.create_feature_flag(pid, &input, now)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(flag)))
}

/// `GET /api/admin/projects/{pid}/flags/{flag_key}`
pub async fn get_flag(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, flag_key)): Path<(ProjectId, String)>,
) -> Result<Json<FeatureFlag>, ApiError> {
    let storage = state.storage.clone();
    let key_for_err = flag_key.clone();
    let flag = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.get_feature_flag(pid, &flag_key)
    })
    .await?;

    match flag {
        Some(f) => Ok(Json(f)),
        None => Err(ApiError::not_found(format!(
            "feature flag '{key_for_err}' not found"
        ))),
    }
}

/// `PATCH /api/admin/projects/{pid}/flags/{flag_key}`
pub async fn patch_flag(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, flag_key)): Path<(ProjectId, String)>,
    ApiJson(req): ApiJson<PatchFlagRequest>,
) -> Result<Json<FeatureFlag>, ApiError> {
    let input = UpdateFlagInput {
        name: req.name,
        active: req.active,
        ensure_experience_continuity: req.ensure_experience_continuity,
        filters: req.filters,
    };
    let storage = state.storage.clone();
    let now = Utc::now();
    let updated = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.update_feature_flag(pid, &flag_key, &input, now)
    })
    .await?;
    Ok(Json(updated))
}

/// `DELETE /api/admin/projects/{pid}/flags/{flag_key}`
pub async fn delete_flag(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, flag_key)): Path<(ProjectId, String)>,
) -> Result<Json<DeletedResponse>, ApiError> {
    let storage = state.storage.clone();
    let key_for_err = flag_key.clone();
    let now = Utc::now();
    let deleted = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.delete_feature_flag(pid, &flag_key, now)
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found(format!(
            "feature flag '{key_for_err}' not found"
        )));
    }
    Ok(Json(DeletedResponse { deleted: true }))
}

/// `GET /api/admin/projects/{pid}/experiments`
pub async fn list_experiments(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
) -> Result<Json<ExperimentsListResponse>, ApiError> {
    let storage = state.storage.clone();
    let experiments = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_experiments(pid)
    })
    .await?;
    Ok(Json(ExperimentsListResponse { experiments }))
}

/// `POST /api/admin/projects/{pid}/experiments`
pub async fn create_experiment(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<CreateExperimentRequest>,
) -> Result<(StatusCode, Json<Experiment>), ApiError> {
    validate_min_sample_size(Some(req.min_sample_size))?;
    let metric = req.metric.unwrap_or_default();
    let metric_type = req.metric_type.or(metric.metric_type).unwrap_or_default();
    let goal_event = req
        .goal_event
        .or(metric.event_name)
        .ok_or_else(|| ApiError::bad_request("missing field `goal_event`"))?;
    let goal_property = req.goal_property.or(metric.property_name);
    let input = CreateExperimentInput {
        name: req.name,
        description: req.description,
        feature_flag_key: req.feature_flag_key,
        metric_type,
        goal_event,
        goal_property,
        control_variant: req.control_variant,
        variants: req.variants,
        status: req.status,
        alpha: req.alpha,
        min_sample_size: req.min_sample_size,
        start_at: req.start_at,
        end_at: req.end_at,
    };
    let storage = state.storage.clone();
    let now = Utc::now();
    let exp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.create_experiment(pid, &input, now)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(exp)))
}

/// `GET /api/admin/projects/{pid}/experiments/{eid}`
pub async fn get_experiment(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, eid)): Path<(ProjectId, ExperimentId)>,
) -> Result<Json<Experiment>, ApiError> {
    let storage = state.storage.clone();
    let exp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.get_experiment(pid, eid)
    })
    .await?;
    match exp {
        Some(e) => Ok(Json(e)),
        None => Err(ApiError::not_found(format!("experiment {eid} not found"))),
    }
}

/// `PATCH /api/admin/projects/{pid}/experiments/{eid}`
pub async fn patch_experiment(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, eid)): Path<(ProjectId, ExperimentId)>,
    ApiJson(req): ApiJson<PatchExperimentRequest>,
) -> Result<Json<Experiment>, ApiError> {
    validate_min_sample_size(req.min_sample_size)?;
    let input = UpdateExperimentInput {
        name: req.name,
        description: req.description,
        metric_type: req.metric_type,
        goal_event: req.goal_event,
        goal_property: req.goal_property,
        control_variant: req.control_variant,
        variants: req.variants,
        status: req.status,
        alpha: req.alpha,
        min_sample_size: req.min_sample_size,
        start_at: req.start_at,
        end_at: req.end_at,
    };
    let storage = state.storage.clone();
    let now = Utc::now();
    let updated = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.update_experiment(pid, eid, &input, now)
    })
    .await?;
    Ok(Json(updated))
}

/// `DELETE /api/admin/projects/{pid}/experiments/{eid}`
pub async fn delete_experiment(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, eid)): Path<(ProjectId, ExperimentId)>,
) -> Result<Json<DeletedResponse>, ApiError> {
    let storage = state.storage.clone();
    let deleted = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.delete_experiment(pid, eid)
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found(format!("experiment {eid} not found")));
    }
    Ok(Json(DeletedResponse { deleted: true }))
}

/// `GET /api/admin/projects/{pid}/experiments/{eid}/results`
pub async fn experiment_results(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, eid)): Path<(ProjectId, ExperimentId)>,
    ApiQuery(params): ApiQuery<ExperimentResultsQueryParams>,
) -> Result<Json<ExperimentResultsResponse>, ApiError> {
    let now = Utc::now();
    let start_at = match params.start_at.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            let ms = parse_flexible_timestamp_ms(raw, false, now)?;
            Some(DateTime::from_timestamp_millis(ms).ok_or_else(|| {
                ApiError::bad_request(format!("start_at timestamp out of range: '{raw}'"))
            })?)
        }
        _ => None,
    };
    let end_at = match params.end_at.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            let ms = parse_flexible_timestamp_ms(raw, true, now)?;
            Some(DateTime::from_timestamp_millis(ms).ok_or_else(|| {
                ApiError::bad_request(format!("end_at timestamp out of range: '{raw}'"))
            })?)
        }
        _ => None,
    };
    if let (Some(s), Some(e)) = (start_at, end_at) {
        if s > e {
            return Err(ApiError::bad_request("start_at must be <= end_at"));
        }
    }
    validate_min_sample_size(params.min_sample_size)?;
    let aggregation: ExperimentContinuousAggregation = match params.aggregation.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_enum_param("aggregation", raw)?,
        _ => ExperimentContinuousAggregation::SumPerUser,
    };

    let query = ExperimentResultsQuery {
        start_at,
        end_at,
        alpha: params.alpha,
        min_sample_size: params.min_sample_size,
        aggregation,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.compute_experiment_results(pid, eid, &query, now)
    })
    .await?;

    Ok(Json(resp))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_and_patch_experiment_requests_accept_metric_and_date_aliases() {
        let req: CreateExperimentRequest = serde_json::from_str(
            r#"{
                "name": "Revenue Test",
                "feature_flag_key": "exp_rev",
                "metric_type": "continuous",
                "goal_event": "order_completed",
                "metric_property": "revenue",
                "metric": {
                    "type": "continuous",
                    "event_name": "order_completed",
                    "property_name": "revenue"
                },
                "start_date": "2026-12-27T00:00:00Z"
            }"#,
        )
        .expect("create experiment compat");
        assert_eq!(req.metric_type, Some(ExperimentMetricType::Continuous));
        assert_eq!(req.goal_event.as_deref(), Some("order_completed"));
        assert_eq!(req.goal_property.as_deref(), Some("revenue"));
        assert!(req.start_at.is_some());

        let nested_only: CreateExperimentRequest = serde_json::from_str(
            r#"{
                "name": "Nested Metric Only",
                "feature_flag_key": "exp_rev",
                "metric": {
                    "type": "continuous",
                    "event_name": "purchase",
                    "property_name": "amount"
                }
            }"#,
        )
        .expect("nested metric fallback");
        let metric = nested_only.metric.unwrap_or_default();
        assert_eq!(
            nested_only.metric_type.or(metric.metric_type),
            Some(ExperimentMetricType::Continuous)
        );
        assert_eq!(
            nested_only.goal_event.or(metric.event_name).as_deref(),
            Some("purchase")
        );
        assert_eq!(
            nested_only
                .goal_property
                .or(metric.property_name)
                .as_deref(),
            Some("amount")
        );

        let patch: PatchExperimentRequest = serde_json::from_str(
            r#"{
                "metric_property": "total_cents",
                "start_date": "2026-12-27T00:00:00Z",
                "end_date": null
            }"#,
        )
        .expect("patch experiment aliases");
        assert_eq!(patch.goal_property, Some(Some("total_cents".to_owned())));
        assert!(matches!(patch.start_at, Some(Some(_))));
        assert_eq!(patch.end_at, Some(None));
    }
}
