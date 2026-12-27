//! Admin Product Analytics & Cohorts routes:
//! - `GET  /api/admin/projects/{pid}/analytics/overview`
//! - `GET  /api/admin/projects/{pid}/analytics/trends`
//! - `POST /api/admin/projects/{pid}/analytics/trends`
//! - `GET  /api/admin/projects/{pid}/analytics/acquisition`
//! - `POST /api/admin/projects/{pid}/analytics/funnels` (+ alias `POST .../funnels`)
//! - `POST /api/admin/projects/{pid}/analytics/retention` (+ alias `POST .../retention`)
//! - `GET  /api/admin/projects/{pid}/cohorts`
//! - `POST /api/admin/projects/{pid}/cohorts`
//! - `DELETE /api/admin/projects/{pid}/cohorts/{cid}`
//! - `POST /api/admin/projects/{pid}/cohorts/{cid}/recompute`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::json_guard::{validate_json_budget, JsonBudgetError};
use crate::routes::{
    ensure_project_exists, parse_enum_param, resolve_date_range, ApiJson, ApiQuery,
    DeletedResponse, FlexibleTimestamp,
};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::Json;
use chrono::Utc;
use ratata_core::{
    CohortId, GroupTypeIndex, PersonId, ProjectId, PropertyFilter, PropertyOperator,
};
use ratata_storage::{
    AcquisitionDimension, AcquisitionQuery, AcquisitionResponse, AnalyticsFilterScope,
    AnalyticsPropertyFilter, BreakdownType, CohortDefinition, CohortLogic, CohortRecord,
    CohortRule, CreateCohortInput, DateRange, FunnelOrderType, FunnelQuery, FunnelResponse,
    FunnelStepSpec, OverviewQuery, OverviewResponse, RetentionQuery, RetentionResponse,
    RetentionType, RetentionWindowType, TimeInterval, TrendsMath, TrendsQuery, TrendsResponse,
};
use serde::{Deserialize, Serialize};

const DEFAULT_FUNNEL_WINDOW_SECONDS: u64 = 1_209_600;
const DEFAULT_RETENTION_PERIODS_COUNT: usize = 8;

#[derive(Debug, Deserialize, Default)]
pub struct OverviewQueryParams {
    #[serde(alias = "date_from")]
    pub from: Option<String>,
    #[serde(alias = "date_to")]
    pub to: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub top_events_limit: Option<usize>,
}

#[derive(Debug, Deserialize, Default)]
pub struct TrendsQueryParams {
    pub event: Option<String>,
    #[serde(alias = "date_from")]
    pub from: Option<String>,
    #[serde(alias = "date_to")]
    pub to: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub interval: Option<String>,
    pub math: Option<String>,
    pub math_group_type_index: Option<GroupTypeIndex>,
    pub math_property: Option<String>,
    pub breakdown: Option<String>,
    pub breakdown_type: Option<String>,
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    pub breakdown_limit: Option<usize>,
    pub cohort_id: Option<CohortId>,
    pub filters: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct TrendsPostRequest {
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub range: Option<DateRange>,
    #[serde(default, alias = "date_from")]
    pub from: Option<FlexibleTimestamp>,
    #[serde(default, alias = "date_to")]
    pub to: Option<FlexibleTimestamp>,
    #[serde(default)]
    pub from_ms: Option<i64>,
    #[serde(default)]
    pub to_ms: Option<i64>,
    #[serde(default)]
    pub interval: TimeInterval,
    #[serde(default)]
    pub math: TrendsMath,
    #[serde(default)]
    pub math_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub math_property: Option<String>,
    #[serde(default)]
    pub breakdown: Option<String>,
    #[serde(default)]
    pub breakdown_type: BreakdownType,
    #[serde(default)]
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub breakdown_limit: Option<usize>,
    #[serde(default)]
    pub cohort_id: Option<CohortId>,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

#[derive(Debug, Deserialize, Default)]
pub struct AcquisitionQueryParams {
    #[serde(alias = "date_from")]
    pub from: Option<String>,
    #[serde(alias = "date_to")]
    pub to: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub dimension: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct FunnelPostRequest {
    pub steps: Vec<FunnelStepSpec>,
    #[serde(default)]
    pub range: Option<DateRange>,
    #[serde(default, alias = "date_from")]
    pub from: Option<FlexibleTimestamp>,
    #[serde(default, alias = "date_to")]
    pub to: Option<FlexibleTimestamp>,
    #[serde(default)]
    pub from_ms: Option<i64>,
    #[serde(default)]
    pub to_ms: Option<i64>,
    #[serde(default, alias = "order")]
    pub order_type: FunnelOrderType,
    #[serde(default = "default_funnel_window", alias = "conversion_window_seconds")]
    pub window_seconds: u64,
    #[serde(default)]
    pub breakdown: Option<String>,
    #[serde(default)]
    pub breakdown_type: BreakdownType,
    #[serde(default)]
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub breakdown_limit: Option<usize>,
    #[serde(default)]
    pub aggregation_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

fn default_funnel_window() -> u64 {
    DEFAULT_FUNNEL_WINDOW_SECONDS
}

#[derive(Debug, Deserialize)]
pub struct RetentionPostRequest {
    #[serde(alias = "birth_event")]
    pub target_event: String,
    #[serde(default, alias = "return_event")]
    pub returning_event: Option<String>,
    #[serde(default)]
    pub range: Option<DateRange>,
    #[serde(default, alias = "date_from")]
    pub from: Option<FlexibleTimestamp>,
    #[serde(default, alias = "date_to")]
    pub to: Option<FlexibleTimestamp>,
    #[serde(default)]
    pub from_ms: Option<i64>,
    #[serde(default)]
    pub to_ms: Option<i64>,
    #[serde(default)]
    pub period: TimeInterval,
    #[serde(default = "default_periods_count", alias = "total_periods")]
    pub periods_count: usize,
    #[serde(default)]
    pub retention_type: RetentionType,
    #[serde(default)]
    pub window_type: RetentionWindowType,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

fn default_periods_count() -> usize {
    DEFAULT_RETENTION_PERIODS_COUNT
}

#[derive(Debug, Deserialize, Default)]
pub struct CohortFiltersCompat {
    #[serde(default)]
    pub logic: CohortLogic,
    #[serde(default)]
    pub properties: Vec<PropertyFilter>,
}

struct FlexiblePersonId(PersonId);

impl<'de> Deserialize<'de> for FlexiblePersonId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        struct PersonIdVisitor;

        impl serde::de::Visitor<'_> for PersonIdVisitor {
            type Value = FlexiblePersonId;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a person ID integer or decimal integer string")
            }

            fn visit_i64<E: serde::de::Error>(self, v: i64) -> Result<Self::Value, E> {
                Ok(FlexiblePersonId(v))
            }

            fn visit_u64<E: serde::de::Error>(self, v: u64) -> Result<Self::Value, E> {
                i64::try_from(v)
                    .map(FlexiblePersonId)
                    .map_err(|_| E::custom(format!("person_id {v} out of i64 range")))
            }

            fn visit_str<E: serde::de::Error>(self, v: &str) -> Result<Self::Value, E> {
                let trimmed = v.trim();
                if trimmed.is_empty() {
                    return Err(E::custom("person_id string must not be empty"));
                }
                trimmed.parse::<i64>().map(FlexiblePersonId).map_err(|_| {
                    E::custom(format!(
                        "expected integer or decimal integer string for person_id, got '{v}'"
                    ))
                })
            }
        }

        deserializer.deserialize_any(PersonIdVisitor)
    }
}

fn deserialize_flexible_person_ids<'de, D>(deserializer: D) -> Result<Vec<PersonId>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let items = Option::<Vec<FlexiblePersonId>>::deserialize(deserializer)?.unwrap_or_default();
    Ok(items.into_iter().map(|id| id.0).collect())
}

#[derive(Debug, Deserialize)]
pub struct CreateCohortRequest {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub is_static: bool,
    #[serde(default)]
    pub definition: Option<CohortDefinition>,
    #[serde(default)]
    pub filters: Option<CohortFiltersCompat>,
    #[serde(
        default,
        alias = "person_ids",
        deserialize_with = "deserialize_flexible_person_ids"
    )]
    pub static_person_ids: Vec<PersonId>,
}

#[derive(Debug, Serialize)]
pub struct CohortsListResponse {
    pub cohorts: Vec<CohortRecord>,
}

#[derive(Debug, Serialize)]
pub struct RecomputeCohortResponse {
    pub cohort_id: CohortId,
    pub member_count: u64,
}

/// `GET /api/admin/projects/{pid}/analytics/overview`
pub async fn overview(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<OverviewQueryParams>,
) -> Result<Json<OverviewResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        None,
        params.from.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.to.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.from_ms,
        params.to_ms,
        now,
    )?;

    let query = OverviewQuery {
        range,
        top_events_limit: params.top_events_limit,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_overview(pid, &query)
    })
    .await?;

    Ok(Json(resp))
}

/// `GET /api/admin/projects/{pid}/analytics/trends`
pub async fn trends_get(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<TrendsQueryParams>,
) -> Result<Json<TrendsResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        None,
        params.from.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.to.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.from_ms,
        params.to_ms,
        now,
    )?;

    let interval: TimeInterval = match params.interval.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_enum_param("interval", raw)?,
        _ => TimeInterval::Day,
    };
    let math: TrendsMath = match params.math.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_enum_param("math", raw)?,
        _ => TrendsMath::Total,
    };
    let breakdown_type: BreakdownType = match params.breakdown_type.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_enum_param("breakdown_type", raw)?,
        _ => BreakdownType::Event,
    };
    let mut filters: Vec<AnalyticsPropertyFilter> = match params.filters.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            if let Err(err) = validate_json_budget(raw.as_bytes()) {
                return Err(match err {
                    JsonBudgetError::TooComplex(reason) => ApiError::payload_too_large(reason),
                    JsonBudgetError::Malformed(msg) => {
                        ApiError::bad_request(format!("invalid 'filters' JSON query param: {msg}"))
                    }
                });
            }
            serde_json::from_str(raw).map_err(|e| {
                ApiError::bad_request(format!("invalid 'filters' JSON query param: {e}"))
            })?
        }
        _ => Vec::new(),
    };
    if let Some(cid) = params.cohort_id {
        filters.push(AnalyticsPropertyFilter {
            key: "id".to_owned(),
            value: Some(serde_json::Value::from(cid)),
            operator: PropertyOperator::Exact,
            scope: AnalyticsFilterScope::Cohort,
            negation: false,
            group_type_index: None,
        });
    }

    let query = TrendsQuery {
        event: params.event,
        range,
        interval,
        math,
        math_group_type_index: params.math_group_type_index,
        math_property: params.math_property,
        breakdown: params.breakdown,
        breakdown_type,
        breakdown_group_type_index: params.breakdown_group_type_index,
        breakdown_limit: params.breakdown_limit,
        filters,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_trends(pid, &query, now)
    })
    .await?;

    Ok(Json(resp))
}

/// `POST /api/admin/projects/{pid}/analytics/trends`
pub async fn trends_post(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<TrendsPostRequest>,
) -> Result<Json<TrendsResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        req.range,
        req.from.as_ref().map(FlexibleTimestamp::as_ref),
        req.to.as_ref().map(FlexibleTimestamp::as_ref),
        req.from_ms,
        req.to_ms,
        now,
    )?;

    let mut filters = req.filters;
    if let Some(cid) = req.cohort_id {
        filters.push(AnalyticsPropertyFilter {
            key: "id".to_owned(),
            value: Some(serde_json::Value::from(cid)),
            operator: PropertyOperator::Exact,
            scope: AnalyticsFilterScope::Cohort,
            negation: false,
            group_type_index: None,
        });
    }

    let query = TrendsQuery {
        event: req.event,
        range,
        interval: req.interval,
        math: req.math,
        math_group_type_index: req.math_group_type_index,
        math_property: req.math_property,
        breakdown: req.breakdown,
        breakdown_type: req.breakdown_type,
        breakdown_group_type_index: req.breakdown_group_type_index,
        breakdown_limit: req.breakdown_limit,
        filters,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_trends(pid, &query, now)
    })
    .await?;

    Ok(Json(resp))
}

/// `GET /api/admin/projects/{pid}/analytics/acquisition`
pub async fn acquisition(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<AcquisitionQueryParams>,
) -> Result<Json<AcquisitionResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        None,
        params.from.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.to.as_deref().map(FlexibleTimestamp::from_str_ref),
        params.from_ms,
        params.to_ms,
        now,
    )?;
    let dimension: AcquisitionDimension = match params.dimension.as_deref() {
        Some(raw) if !raw.trim().is_empty() => parse_enum_param("dimension", raw)?,
        _ => AcquisitionDimension::All,
    };

    let query = AcquisitionQuery {
        range,
        dimension,
        limit: params.limit,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_acquisition(pid, &query)
    })
    .await?;

    Ok(Json(resp))
}

/// `POST /api/admin/projects/{pid}/analytics/funnels` and alias `POST /api/admin/projects/{pid}/funnels`
pub async fn funnels(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<FunnelPostRequest>,
) -> Result<Json<FunnelResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        req.range,
        req.from.as_ref().map(FlexibleTimestamp::as_ref),
        req.to.as_ref().map(FlexibleTimestamp::as_ref),
        req.from_ms,
        req.to_ms,
        now,
    )?;

    if req.window_seconds == 0 {
        return Err(ApiError::bad_request("window_seconds must be > 0"));
    }

    let query = FunnelQuery {
        steps: req.steps,
        range,
        order_type: req.order_type,
        window_seconds: req.window_seconds,
        breakdown: req.breakdown,
        breakdown_type: req.breakdown_type,
        breakdown_group_type_index: req.breakdown_group_type_index,
        breakdown_limit: req.breakdown_limit,
        aggregation_group_type_index: req.aggregation_group_type_index,
        filters: req.filters,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_funnel(pid, &query, now)
    })
    .await?;

    Ok(Json(resp))
}

/// `POST /api/admin/projects/{pid}/analytics/retention` and alias `POST /api/admin/projects/{pid}/retention`
pub async fn retention(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<RetentionPostRequest>,
) -> Result<Json<RetentionResponse>, ApiError> {
    let now = Utc::now();
    let range = resolve_date_range(
        req.range,
        req.from.as_ref().map(FlexibleTimestamp::as_ref),
        req.to.as_ref().map(FlexibleTimestamp::as_ref),
        req.from_ms,
        req.to_ms,
        now,
    )?;

    let query = RetentionQuery {
        target_event: req.target_event,
        returning_event: req.returning_event,
        range,
        period: req.period,
        periods_count: req.periods_count,
        retention_type: req.retention_type,
        window_type: req.window_type,
        filters: req.filters,
    };

    let storage = state.storage.clone();
    let resp = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.query_retention(pid, &query, now)
    })
    .await?;

    Ok(Json(resp))
}

/// `GET /api/admin/projects/{pid}/cohorts`
pub async fn list_cohorts(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
) -> Result<Json<CohortsListResponse>, ApiError> {
    let storage = state.storage.clone();
    let cohorts = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_cohorts(pid)
    })
    .await?;
    Ok(Json(CohortsListResponse { cohorts }))
}

/// `POST /api/admin/projects/{pid}/cohorts`
pub async fn create_cohort(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiJson(req): ApiJson<CreateCohortRequest>,
) -> Result<(StatusCode, Json<CohortRecord>), ApiError> {
    let definition = match (req.definition, req.filters) {
        (Some(def), _) => def,
        (None, Some(filters)) => CohortDefinition {
            logic: filters.logic,
            rules: filters
                .properties
                .into_iter()
                .map(|filter| CohortRule::PersonProperty { filter })
                .collect(),
        },
        (None, None) => CohortDefinition::default(),
    };
    let input = CreateCohortInput {
        name: req.name,
        description: req.description,
        is_static: req.is_static,
        definition,
        static_person_ids: req.static_person_ids,
    };
    let storage = state.storage.clone();
    let now = Utc::now();
    let cohort = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.create_cohort(pid, &input, now)
    })
    .await?;
    Ok((StatusCode::CREATED, Json(cohort)))
}

/// `DELETE /api/admin/projects/{pid}/cohorts/{cid}`
pub async fn delete_cohort(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, cid)): Path<(ProjectId, CohortId)>,
) -> Result<Json<DeletedResponse>, ApiError> {
    let storage = state.storage.clone();
    let deleted = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.delete_cohort(pid, cid)
    })
    .await?;
    if !deleted {
        return Err(ApiError::not_found(format!("cohort {cid} not found")));
    }
    Ok(Json(DeletedResponse { deleted: true }))
}

/// `POST /api/admin/projects/{pid}/cohorts/{cid}/recompute`
pub async fn recompute_cohort(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, cid)): Path<(ProjectId, CohortId)>,
) -> Result<Json<RecomputeCohortResponse>, ApiError> {
    let storage = state.storage.clone();
    let now = Utc::now();
    let member_count = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.recompute_cohort(pid, cid, now)
    })
    .await?;
    Ok(Json(RecomputeCohortResponse {
        cohort_id: cid,
        member_count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_cohort_request_supports_filters_and_flexible_person_ids() {
        let dyn_req: CreateCohortRequest = serde_json::from_str(
            r#"{
                "name": "Pro Users",
                "is_static": false,
                "filters": { "properties": [{ "key": "plan", "operator": "exact", "value": "pro" }] }
            }"#,
        )
        .expect("dynamic filters compat");
        assert!(!dyn_req.is_static);
        let filters = dyn_req.filters.expect("filters parsed");
        assert_eq!(filters.logic, CohortLogic::And);
        assert_eq!(filters.properties.len(), 1);
        assert_eq!(filters.properties[0].key, "plan");

        let static_req: CreateCohortRequest = serde_json::from_str(
            r#"{
                "name": "VIP",
                "is_static": true,
                "person_ids": ["1", 2, " 3 "]
            }"#,
        )
        .expect("static flexible person_ids");
        assert!(static_req.is_static);
        assert_eq!(static_req.static_person_ids, vec![1, 2, 3]);

        assert!(serde_json::from_str::<CreateCohortRequest>(
            r#"{"name":"Bad","is_static":true,"person_ids":["not_a_num"]}"#,
        )
        .is_err());
    }

    #[test]
    fn analytics_request_aliases_deserialize_cleanly() {
        let funnel: FunnelPostRequest = serde_json::from_str(
            r#"{
                "steps": [{"event": "a"}, {"event": "b"}],
                "order": "unordered",
                "conversion_window_seconds": 3600,
                "date_from": "2026-12-01",
                "date_to": "2026-12-27"
            }"#,
        )
        .expect("funnel aliases");
        assert_eq!(funnel.order_type, FunnelOrderType::Unordered);
        assert_eq!(funnel.window_seconds, 3600);
        assert!(funnel.from.is_some());
        assert!(funnel.to.is_some());

        let ret: RetentionPostRequest = serde_json::from_str(
            r#"{
                "birth_event": "signup",
                "return_event": "open",
                "total_periods": 8,
                "date_from": "2026-12-01",
                "date_to": "2026-12-27"
            }"#,
        )
        .expect("retention aliases");
        assert_eq!(ret.target_event, "signup");
        assert_eq!(ret.returning_event.as_deref(), Some("open"));
        assert_eq!(ret.periods_count, 8);
        assert!(ret.from.is_some());
        assert!(ret.to.is_some());
    }
}
