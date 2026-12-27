//! Admin Cursor-Paginated Explorer routes:
//! - `GET /api/admin/projects/{pid}/events`
//! - `GET /api/admin/projects/{pid}/persons`
//! - `GET /api/admin/projects/{pid}/persons/{person_id}`
//! - `GET /api/admin/projects/{pid}/groups`

use crate::auth::AdminAuth;
use crate::error::{run_storage, ApiError};
use crate::routes::{
    ensure_project_exists, parse_flexible_timestamp_ms, validate_timestamp_ms, ApiQuery,
};
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::Json;
use chrono::Utc;
use ratata_core::{CohortId, Event, Group, GroupTypeIndex, Person, PersonId, ProjectId};
use ratata_storage::{
    CursorPage, EventsExplorerQuery, GroupsExplorerQuery, PersonDetail, PersonsExplorerQuery,
};
use serde::Deserialize;

#[derive(Debug, Deserialize, Default)]
pub struct EventsQueryParams {
    pub event: Option<String>,
    pub person_id: Option<PersonId>,
    pub distinct_id: Option<String>,
    pub cohort_id: Option<CohortId>,
    #[serde(alias = "date_from")]
    pub from: Option<String>,
    #[serde(alias = "date_to")]
    pub to: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PersonsQueryParams {
    pub search: Option<String>,
    pub is_identified: Option<bool>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct PersonDetailQueryParams {
    pub recent_events_limit: Option<usize>,
}

#[derive(Debug, Deserialize, Default)]
pub struct GroupsQueryParams {
    pub group_type: Option<String>,
    pub group_type_index: Option<GroupTypeIndex>,
    pub search: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

/// `GET /api/admin/projects/{pid}/events`
pub async fn list_events(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<EventsQueryParams>,
) -> Result<Json<CursorPage<Event>>, ApiError> {
    let now = Utc::now();
    let from_ms = match (params.from_ms, params.from.as_deref()) {
        (Some(ms), _) => Some(validate_timestamp_ms(ms)?),
        (None, Some(raw)) if !raw.trim().is_empty() => {
            Some(parse_flexible_timestamp_ms(raw, false, now)?)
        }
        _ => None,
    };
    let to_ms = match (params.to_ms, params.to.as_deref()) {
        (Some(ms), _) => Some(validate_timestamp_ms(ms)?),
        (None, Some(raw)) if !raw.trim().is_empty() => {
            Some(parse_flexible_timestamp_ms(raw, true, now)?)
        }
        _ => None,
    };
    if let (Some(f), Some(t)) = (from_ms, to_ms) {
        if f > t {
            return Err(ApiError::bad_request(format!(
                "invalid date range: from_ms ({f}) > to_ms ({t})"
            )));
        }
    }

    let query = EventsExplorerQuery {
        event: params.event.filter(|s| !s.trim().is_empty()),
        person_id: params.person_id,
        distinct_id: params.distinct_id.filter(|s| !s.trim().is_empty()),
        cohort_id: params.cohort_id,
        from_ms,
        to_ms,
        limit: params.limit,
        cursor: params.cursor,
    };

    let storage = state.storage.clone();
    let page = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_events(pid, &query)
    })
    .await?;

    Ok(Json(page))
}

/// `GET /api/admin/projects/{pid}/persons`
pub async fn list_persons(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<PersonsQueryParams>,
) -> Result<Json<CursorPage<Person>>, ApiError> {
    let query = PersonsExplorerQuery {
        search: params.search,
        is_identified: params.is_identified,
        limit: params.limit,
        cursor: params.cursor,
    };

    let storage = state.storage.clone();
    let page = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_persons(pid, &query)
    })
    .await?;

    Ok(Json(page))
}

/// `GET /api/admin/projects/{pid}/persons/{person_id}`
pub async fn get_person(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path((pid, person_id)): Path<(ProjectId, PersonId)>,
    ApiQuery(params): ApiQuery<PersonDetailQueryParams>,
) -> Result<Json<PersonDetail>, ApiError> {
    let recent_events_limit = params.recent_events_limit.unwrap_or(50);
    let storage = state.storage.clone();
    let detail = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.get_person(pid, person_id, recent_events_limit)
    })
    .await?;

    match detail {
        Some(d) => Ok(Json(d)),
        None => Err(ApiError::not_found(format!("person {person_id} not found"))),
    }
}

/// `GET /api/admin/projects/{pid}/groups`
pub async fn list_groups(
    _auth: AdminAuth,
    State(state): State<AppState>,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<GroupsQueryParams>,
) -> Result<Json<CursorPage<Group>>, ApiError> {
    if let Some(gti) = params.group_type_index {
        if gti >= 5 {
            return Err(ApiError::bad_request("group_type_index must be in 0..=4"));
        }
    }
    let query = GroupsExplorerQuery {
        group_type: params.group_type.filter(|s| !s.trim().is_empty()),
        group_type_index: params.group_type_index,
        search: params.search,
        limit: params.limit,
        cursor: params.cursor,
    };

    let storage = state.storage.clone();
    let page = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_groups(pid, &query)
    })
    .await?;

    Ok(Json(page))
}
