//! Session Replay public binary ingest (`POST /api/v1/replay/ingest`) and admin list,
//! metadata, RFC 9110 Range-GET streaming proxy, and synced events timeline routes (`Feature #16`).

use crate::auth::{AdminAuth, PublicProjectAuth};
use crate::compression::{read_bounded_http_body_chunks, MAX_INGEST_WIRE_BYTES};
use crate::error::{run_storage, ApiError};
use crate::replay_pipeline::{
    ReplayIngestOutcome, ReplayPipeline, StagingPinGuard, RTRP_CONTENT_TYPE,
};
use crate::routes::{
    ensure_project_exists, parse_flexible_timestamp_ms, validate_timestamp_ms, ApiQuery,
};
use crate::state::AppState;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use bytes::Bytes;
use chrono::Utc;
use futures_util::StreamExt;
use ratata_core::rtrp::{CaptureMode, Platform};
use ratata_core::{Event, PersonId, ProjectId};
use ratata_s3::{DynBlobStore, STREAM_CHUNK_BYTES};
use ratata_storage::{
    CursorPage, ReplaySegmentRow, ReplaySessionMeta, ReplaySessionSummary, ReplaysListQuery,
    Storage,
};
use serde::{Deserialize, Serialize};
use std::io::{self, ErrorKind, SeekFrom};
use std::path::{Path as FsPath, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::mpsc;
use uuid::Uuid;

const DEFAULT_REPLAY_EVENTS_LIMIT: usize = 500;
const MAX_REPLAY_EVENTS_LIMIT: usize = 2_000;
const STREAM_CHANNEL_DEPTH: usize = 4;

fn validate_replay_ingest_content_type(headers: &HeaderMap) -> Result<(), ApiError> {
    let Some(val) = headers.get(header::CONTENT_TYPE) else {
        return Ok(());
    };
    let Ok(raw) = val.to_str() else {
        return Err(ApiError::unsupported_media_type(
            "invalid Content-Type header",
        ));
    };
    let essence = raw.split(';').next().unwrap_or("").trim();
    if essence.is_empty()
        || essence.eq_ignore_ascii_case(RTRP_CONTENT_TYPE)
        || essence.eq_ignore_ascii_case("application/octet-stream")
        || essence.eq_ignore_ascii_case("text/plain")
    {
        Ok(())
    } else {
        Err(ApiError::unsupported_media_type(format!(
            "unsupported Content-Type '{essence}' for replay ingest (expected application/vnd.ratata.rtrp+bin, application/octet-stream, or text/plain)"
        )))
    }
}

/// `POST /api/v1/replay/ingest` — public `rat_pk_*` binary RTRP v1 chunk ingest.
pub async fn ingest_replay(
    State(state): State<AppState>,
    auth: PublicProjectAuth,
    headers: HeaderMap,
    body: Body,
) -> Result<(StatusCode, Json<ReplayIngestOutcome>), ApiError> {
    validate_replay_ingest_content_type(&headers)?;

    let bounded = read_bounded_http_body_chunks(
        &headers,
        body,
        MAX_INGEST_WIRE_BYTES,
        &state.body_byte_budget,
        &state.large_body_semaphore,
    )
    .await?;

    let outcome = state
        .replay_pipeline
        .ingest_chunk_body(auth.project_id, bounded)
        .await?;

    Ok((StatusCode::ACCEPTED, Json(outcome)))
}

#[derive(Debug, Default, Deserialize)]
pub struct ListReplaysQueryParams {
    pub platform: Option<String>,
    pub capture_mode: Option<String>,
    pub person_id: Option<PersonId>,
    pub distinct_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub min_duration_ms: Option<i64>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

fn parse_platform_filter(raw: &str) -> Result<u8, ApiError> {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "android" | "1" => Ok(Platform::Android.to_u8()),
        "ios" | "2" => Ok(Platform::Ios.to_u8()),
        "web" | "3" => Ok(Platform::Web.to_u8()),
        "rn_android" | "4" => Ok(Platform::ReactNativeAndroid.to_u8()),
        "rn_ios" | "5" => Ok(Platform::ReactNativeIos.to_u8()),
        _ => Err(ApiError::bad_request(format!(
            "invalid platform filter '{raw}' (expected android, ios, web, rn_android, rn_ios, or 1..5)"
        ))),
    }
}

fn parse_capture_mode_filter(raw: &str) -> Result<u8, ApiError> {
    let norm = raw.trim().to_ascii_lowercase();
    match norm.as_str() {
        "mobile_wireframe" | "0" => Ok(CaptureMode::MobileWireframe.to_u8()),
        "mobile_wireframe_tiles" | "1" => Ok(CaptureMode::MobileWireframeTiles.to_u8()),
        "web_rrweb_ndjson" | "2" => Ok(CaptureMode::WebRrwebNdjson.to_u8()),
        _ => Err(ApiError::bad_request(format!(
            "invalid capture_mode filter '{raw}' (expected mobile_wireframe, mobile_wireframe_tiles, web_rrweb_ndjson, or 0..2)"
        ))),
    }
}

fn parse_uuid_param(name: &str, raw: &str) -> Result<Uuid, ApiError> {
    Uuid::parse_str(raw.trim())
        .map_err(|_| ApiError::bad_request(format!("invalid UUID for '{name}': '{raw}'")))
}

/// `GET /api/admin/projects/{pid}/replays` — cursor-paginated replay session list.
pub async fn list_replays(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path(pid): Path<ProjectId>,
    ApiQuery(params): ApiQuery<ListReplaysQueryParams>,
) -> Result<Json<CursorPage<ReplaySessionSummary>>, ApiError> {
    if params.limit == Some(0) {
        return Err(ApiError::bad_request("limit must be >= 1"));
    }
    if let Some(min_dur) = params.min_duration_ms {
        if min_dur < 0 {
            return Err(ApiError::bad_request("min_duration_ms must be >= 0"));
        }
    }

    let platform = match params.platform.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => Some(parse_platform_filter(raw)?),
        None => None,
    };
    let capture_mode = match params
        .capture_mode
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        Some(raw) => Some(parse_capture_mode_filter(raw)?),
        None => None,
    };

    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let from_ms = match params.from_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match params.from.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(s) => Some(parse_flexible_timestamp_ms(s, false, now)?),
            None => None,
        },
    };
    let to_ms = match params.to_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match params.to.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(s) => Some(parse_flexible_timestamp_ms(s, true, now)?),
            None => None,
        },
    };

    let distinct_id = params
        .distinct_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    let query = ReplaysListQuery {
        platform,
        capture_mode,
        person_id: params.person_id,
        distinct_id,
        from_ms,
        to_ms,
        min_duration_ms: params.min_duration_ms,
        limit: params.limit,
        cursor: params.cursor,
    };

    let storage = state.storage.clone();
    let page = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_replays(pid, &query, now_ms)
    })
    .await?;

    Ok(Json(page))
}

/// `GET /api/admin/projects/{pid}/replays/{session_id}/meta` — full session & segment manifest.
pub async fn get_replay_meta(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path((pid, session_id_raw)): Path<(ProjectId, String)>,
) -> Result<Json<ReplaySessionMeta>, ApiError> {
    let sid = parse_uuid_param("session_id", &session_id_raw)?;
    let sid_bytes = *sid.as_bytes();
    let now_ms = Utc::now().timestamp_millis();

    let storage = state.storage.clone();
    let meta = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.get_replay_meta(pid, sid_bytes, now_ms)
    })
    .await?;

    match meta {
        Some(m) => Ok(Json(m)),
        None => Err(ApiError::not_found(format!(
            "replay session '{sid}' not found"
        ))),
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ReplayEventsQueryParams {
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ReplayEventsResponse {
    pub session_id: String,
    pub events: Vec<Event>,
}

/// `GET /api/admin/projects/{pid}/replays/{session_id}/events` — chronological synced events timeline.
pub async fn list_replay_events(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path((pid, session_id_raw)): Path<(ProjectId, String)>,
    ApiQuery(params): ApiQuery<ReplayEventsQueryParams>,
) -> Result<Json<ReplayEventsResponse>, ApiError> {
    let sid = parse_uuid_param("session_id", &session_id_raw)?;
    if params.limit == Some(0) {
        return Err(ApiError::bad_request("limit must be >= 1"));
    }
    let limit = params
        .limit
        .unwrap_or(DEFAULT_REPLAY_EVENTS_LIMIT)
        .clamp(1, MAX_REPLAY_EVENTS_LIMIT);

    let sid_bytes = *sid.as_bytes();
    let now_ms = Utc::now().timestamp_millis();
    let storage = state.storage.clone();
    let events = run_storage(move || {
        ensure_project_exists(&storage, pid)?;
        storage.list_replay_events(pid, sid_bytes, limit, now_ms)
    })
    .await?;

    match events {
        Some(events) => Ok(Json(ReplayEventsResponse {
            session_id: sid.hyphenated().to_string(),
            events,
        })),
        None => Err(ApiError::not_found(format!(
            "replay session '{sid}' not found"
        ))),
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ReplayStreamQueryParams {
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ResolvedByteRange {
    Full {
        total_len: u64,
    },
    Partial {
        start: u64,
        end: u64,
        total_len: u64,
    },
}

impl ResolvedByteRange {
    fn bounds(self) -> (u64, u64, bool) {
        match self {
            Self::Full { total_len } => (0, total_len - 1, false),
            Self::Partial { start, end, .. } => (start, end, true),
        }
    }
}

/// Parses an optional RFC 9110 `Range` header against `total_len` (`total_len > 0`).
fn parse_http_range_header(
    headers: &HeaderMap,
    total_len: u64,
) -> Result<ResolvedByteRange, ApiError> {
    let range_headers: Vec<&HeaderValue> = headers.get_all(header::RANGE).iter().collect();
    if range_headers.is_empty() {
        return Ok(ResolvedByteRange::Full { total_len });
    }
    if range_headers.len() > 1 {
        return Err(ApiError::range_not_satisfiable(
            "multiple Range headers are not supported",
            total_len,
        ));
    }

    let raw = range_headers[0]
        .to_str()
        .map_err(|_| ApiError::range_not_satisfiable("invalid Range header encoding", total_len))?;
    let trimmed = raw.trim();
    let Some((unit, spec)) = trimmed.split_once('=') else {
        return Err(ApiError::range_not_satisfiable(
            "malformed Range header",
            total_len,
        ));
    };

    // Per RFC 9110 §14.2, unknown range units are ignored and the full 200 representation is returned.
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return Ok(ResolvedByteRange::Full { total_len });
    }

    let spec = spec.trim();
    if spec.is_empty() || spec.contains(',') {
        return Err(ApiError::range_not_satisfiable(
            "only a single satisfiable byte range is supported",
            total_len,
        ));
    }

    let Some((start_s, end_s)) = spec.split_once('-') else {
        return Err(ApiError::range_not_satisfiable(
            "malformed bytes Range specification",
            total_len,
        ));
    };
    if end_s.contains('-') {
        return Err(ApiError::range_not_satisfiable(
            "malformed bytes Range specification",
            total_len,
        ));
    }

    let start_s = start_s.trim();
    let end_s = end_s.trim();

    if start_s.is_empty() {
        // Suffix range: `bytes=-N`
        if end_s.is_empty() || !end_s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ApiError::range_not_satisfiable(
                "invalid suffix Range specification",
                total_len,
            ));
        }
        let suffix: u64 = end_s.parse().map_err(|_| {
            ApiError::range_not_satisfiable("suffix Range value overflow", total_len)
        })?;
        if suffix == 0 {
            return Err(ApiError::range_not_satisfiable(
                "suffix Range length must be > 0",
                total_len,
            ));
        }
        let start = total_len.saturating_sub(suffix);
        let end = total_len - 1;
        return Ok(ResolvedByteRange::Partial {
            start,
            end,
            total_len,
        });
    }

    if !start_s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::range_not_satisfiable(
            "invalid Range start offset",
            total_len,
        ));
    }
    let start: u64 = start_s
        .parse()
        .map_err(|_| ApiError::range_not_satisfiable("Range start offset overflow", total_len))?;
    if start >= total_len {
        return Err(ApiError::range_not_satisfiable(
            format!("Range start {start} is out of bounds for length {total_len}"),
            total_len,
        ));
    }

    if end_s.is_empty() {
        // Open-ended range: `bytes=start-`
        return Ok(ResolvedByteRange::Partial {
            start,
            end: total_len - 1,
            total_len,
        });
    }

    if !end_s.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::range_not_satisfiable(
            "invalid Range end offset",
            total_len,
        ));
    }
    let raw_end: u64 = end_s
        .parse()
        .map_err(|_| ApiError::range_not_satisfiable("Range end offset overflow", total_len))?;
    if start > raw_end {
        return Err(ApiError::range_not_satisfiable(
            format!("Range start {start} exceeds end {raw_end}"),
            total_len,
        ));
    }
    let end = raw_end.min(total_len - 1);
    Ok(ResolvedByteRange::Partial {
        start,
        end,
        total_len,
    })
}

#[derive(Debug)]
struct StagedPlanItem {
    segment: ReplaySegmentRow,
    rel_path: String,
    slice_offset: u64,
    slice_len: u64,
    pin: Option<StagingPinGuard>,
}

#[derive(Debug)]
enum StreamPlanItem {
    /// Contiguous byte range inside a compacted `.rpack` object in `BlobStore`
    /// (adjacent segments sharing the same `object_key` are coalesced into ONE Range-GET!).
    Rpack {
        object_key: String,
        start: u64,
        end_incl: u64,
    },
    /// Slice inside a live NVMe staged `.rtrp` file, carrying full segment coordinates for
    /// race-free failover to `.rpack` plus a zero-idle-FD path-based [`StagingPinGuard`] that
    /// defers compaction/pruning `unlink()` until this segment finishes streaming (or cancels).
    Staged(Box<StagedPlanItem>),
}

fn build_stream_plan(
    segments: Vec<ReplaySegmentRow>,
    req_start: u64,
    req_end_incl: u64,
) -> Vec<StreamPlanItem> {
    let mut plan: Vec<StreamPlanItem> = Vec::new();
    let mut logical_pos: u64 = 0;

    for seg in segments {
        let seg_start = logical_pos;
        let seg_end_excl = logical_pos.saturating_add(seg.byte_len);
        logical_pos = seg_end_excl;

        if seg.byte_len == 0 || seg_end_excl <= req_start {
            continue;
        }
        if seg_start > req_end_incl {
            break;
        }

        let overlap_start = seg_start.max(req_start);
        let overlap_end_incl = (seg_end_excl - 1).min(req_end_incl);
        let slice_offset = overlap_start - seg_start;
        let slice_len = overlap_end_incl - overlap_start + 1;

        if let Some(rel) = seg.staging_rel_path().map(ToOwned::to_owned) {
            plan.push(StreamPlanItem::Staged(Box::new(StagedPlanItem {
                segment: seg,
                rel_path: rel,
                slice_offset,
                slice_len,
                pin: None,
            })));
        } else {
            let rpack_start = seg.byte_offset.saturating_add(slice_offset);
            let rpack_end_incl = rpack_start.saturating_add(slice_len - 1);

            // Coalesce adjacent `.rpack` slices sharing `object_key` & contiguous byte range into 1 GET!
            if let Some(StreamPlanItem::Rpack {
                object_key: prev_key,
                end_incl: prev_end,
                ..
            }) = plan.last_mut()
            {
                if *prev_key == seg.object_key && prev_end.saturating_add(1) == rpack_start {
                    *prev_end = rpack_end_incl;
                    continue;
                }
            }

            plan.push(StreamPlanItem::Rpack {
                object_key: seg.object_key,
                start: rpack_start,
                end_incl: rpack_end_incl,
            });
        }
    }

    plan
}

enum StagedPrecheckOutcome {
    Ready(Vec<StreamPlanItem>),
    NeedsPlanRefresh,
}

fn push_coalesced_rpack(
    out: &mut Vec<StreamPlanItem>,
    object_key: String,
    start: u64,
    end_incl: u64,
) {
    if let Some(StreamPlanItem::Rpack {
        object_key: prev_key,
        end_incl: prev_end,
        ..
    }) = out.last_mut()
    {
        if *prev_key == object_key && prev_end.saturating_add(1) == start {
            *prev_end = end_incl;
            return;
        }
    }
    out.push(StreamPlanItem::Rpack {
        object_key,
        start,
        end_incl,
    });
}

/// Pre-checks every `staging:` segment overlapping the requested byte slice strictly BEFORE
/// committing HTTP `200`/`206` headers:
/// - Acquires a zero-idle-FD path-based [`StagingPinGuard`] via
///   [`ReplayPipeline::try_pin_staged_file`] and verifies via `tokio::fs::metadata` that
///   `meta.is_file() && meta.len() >= slice_offset + slice_len` BEFORE committing headers.
/// - Because pinning is pure in-memory refcounting (zero idle FDs!), sessions with arbitrarily
///   many staged chunks (`> 64`, `100+`) remain 100% protected across live Zstd-shrink compaction
///   while holding at most `1` open FD per active `/stream` request (eliminating `EMFILE` under
///   `ulimit -n 1024`).
/// - If already claimed for compaction/unlink (`try_pin_staged_file` returns `None`), missing on
///   disk (`NotFound`), or truncated below `slice_offset + slice_len`, performs ONE lookup via
///   `storage.get_replay_segment(...)`:
///   - If compacted to `.rpack` with matching `byte_len`, upgrades directly to `Rpack`.
///   - If compacted to `.rpack` with a Zstd-shrunk `byte_len`, signals `NeedsPlanRefresh` so
///     `stream_replay` refreshes `total_len` & `Content-Length` cleanly before sending headers.
///   - If still `staging:` or removed, returns clean HTTP `404 Not Found` (`replay_segment_unavailable`).
async fn precheck_staged_plan_items(
    plan: Vec<StreamPlanItem>,
    replay_pipeline: &ReplayPipeline,
    storage: &Storage,
    sid: Uuid,
    now_ms: i64,
) -> Result<StagedPrecheckOutcome, ApiError> {
    let staging_dir = replay_pipeline.staging_dir();
    let mut resolved = Vec::with_capacity(plan.len());

    for item in plan {
        match item {
            StreamPlanItem::Rpack {
                object_key,
                start,
                end_incl,
            } => push_coalesced_rpack(&mut resolved, object_key, start, end_incl),
            StreamPlanItem::Staged(mut staged) => {
                let full_path = staging_dir.join(&staged.rel_path);
                let required_end = staged
                    .slice_offset
                    .checked_add(staged.slice_len)
                    .ok_or_else(|| {
                        ApiError::internal("staged replay slice byte offset overflow")
                    })?;

                if let Some(pin) = replay_pipeline.try_pin_staged_file(&staged.rel_path) {
                    match tokio::fs::metadata(&full_path).await {
                        Ok(meta) if meta.is_file() && meta.len() >= required_end => {
                            staged.pin = Some(pin);
                            resolved.push(StreamPlanItem::Staged(staged));
                            continue;
                        }
                        Ok(_) => {
                            // File on disk is not a regular file or is shorter than required
                            // slice; drop pin and check if compacted to `.rpack` or return clean
                            // 404 before committing headers.
                            drop(pin);
                        }
                        Err(err) if err.kind() == ErrorKind::NotFound => {
                            drop(pin);
                        }
                        Err(err) => {
                            drop(pin);
                            return Err(ApiError::internal(format!(
                                "failed to inspect staged replay segment metadata: {err}"
                            )));
                        }
                    }
                }

                let StagedPlanItem {
                    segment,
                    slice_offset,
                    slice_len,
                    ..
                } = *staged;

                // Staged file missing or truncated on disk: attempt ONE lookup to see if it
                // compacted to `.rpack`.
                let st = storage.clone();
                let seg_pid = segment.project_id;
                let seg_sid = segment.session_id;
                let seg_wid = segment.window_id;
                let seg_seq = segment.chunk_seq;
                let refreshed = run_storage(move || {
                    st.get_replay_segment(seg_pid, seg_sid, seg_wid, seg_seq, now_ms)
                })
                .await?;

                let Some(refreshed) = refreshed else {
                    return Err(ApiError::NotFound {
                        message: format!("replay session '{sid}' segment is unavailable"),
                        code: "replay_segment_unavailable",
                    });
                };

                if refreshed.staging_rel_path().is_some() {
                    return Err(ApiError::NotFound {
                        message: format!(
                            "staged replay segment for session '{sid}' is unavailable on local disk"
                        ),
                        code: "replay_segment_unavailable",
                    });
                }

                if refreshed.byte_len != segment.byte_len {
                    return Ok(StagedPrecheckOutcome::NeedsPlanRefresh);
                }

                let rpack_start = refreshed.byte_offset.saturating_add(slice_offset);
                let rpack_end_incl = rpack_start.saturating_add(slice_len - 1);
                push_coalesced_rpack(
                    &mut resolved,
                    refreshed.object_key,
                    rpack_start,
                    rpack_end_incl,
                );
            }
        }
    }

    Ok(StagedPrecheckOutcome::Ready(resolved))
}

/// `GET /api/admin/projects/{pid}/replays/{session_id}/stream` — authenticated 64 KiB
/// Range-GET streaming proxy coalescing adjacent S3 `.rpack` segments and seamlessly merging
/// live NVMe staged segments (with race-free compaction failover).
pub async fn stream_replay(
    State(state): State<AppState>,
    _auth: AdminAuth,
    Path((pid, session_id_raw)): Path<(ProjectId, String)>,
    ApiQuery(params): ApiQuery<ReplayStreamQueryParams>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let sid = parse_uuid_param("session_id", &session_id_raw)?;
    let wid = match params.window_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(raw) => Some(parse_uuid_param("window_id", raw)?),
        None => None,
    };

    let sid_bytes = *sid.as_bytes();
    let wid_bytes = wid.map(|u| *u.as_bytes());
    let now_ms = Utc::now().timestamp_millis();
    let staging_dir = state.replay_pipeline.staging_dir().to_path_buf();

    let (plan, total_len, req_start, req_end_incl, is_partial) = {
        let mut attempt = 0u8;
        loop {
            let storage = state.storage.clone();
            let segments = run_storage(move || {
                ensure_project_exists(&storage, pid)?;
                storage.get_replay_segments(pid, sid_bytes, wid_bytes, now_ms)
            })
            .await?;

            let Some(segments) = segments else {
                return Err(ApiError::not_found(format!(
                    "replay session '{sid}' not found"
                )));
            };
            if segments.is_empty() {
                return Err(ApiError::not_found(format!(
                    "replay session '{sid}' has no segments"
                )));
            }

            let total_len = segments.iter().try_fold(0u64, |acc, s| {
                acc.checked_add(s.byte_len)
                    .ok_or_else(|| ApiError::internal("replay session byte length overflow"))
            })?;
            if total_len == 0 {
                return Err(ApiError::not_found(format!(
                    "replay session '{sid}' has zero bytes"
                )));
            }

            let resolved_range = parse_http_range_header(&headers, total_len)?;
            let (req_start, req_end_incl, is_partial) = resolved_range.bounds();
            let raw_plan = build_stream_plan(segments, req_start, req_end_incl);

            match precheck_staged_plan_items(
                raw_plan,
                &state.replay_pipeline,
                &state.storage,
                sid,
                now_ms,
            )
            .await?
            {
                StagedPrecheckOutcome::Ready(ready_plan) => {
                    break (ready_plan, total_len, req_start, req_end_incl, is_partial);
                }
                StagedPrecheckOutcome::NeedsPlanRefresh if attempt < 2 => {
                    attempt += 1;
                    continue;
                }
                StagedPrecheckOutcome::NeedsPlanRefresh => {
                    return Err(ApiError::service_unavailable(
                        "replay segments compacted concurrently; please retry stream request",
                    ));
                }
            }
        }
    };

    let content_len = req_end_incl - req_start + 1;

    let (tx, rx) = mpsc::channel::<Result<Bytes, io::Error>>(STREAM_CHANNEL_DEPTH);
    let blob_store = Arc::clone(&state.blob_store);
    let storage_for_failover = state.storage.clone();

    tokio::spawn(async move {
        execute_stream_plan(
            plan,
            blob_store,
            staging_dir,
            storage_for_failover,
            now_ms,
            tx,
        )
        .await;
    });

    let body_stream = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let body = Body::from_stream(body_stream);

    let status = if is_partial {
        StatusCode::PARTIAL_CONTENT
    } else {
        StatusCode::OK
    };

    let mut resp = (status, body).into_response();
    let hdrs = resp.headers_mut();
    hdrs.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(RTRP_CONTENT_TYPE),
    );
    hdrs.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    hdrs.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    if let Ok(cl) = HeaderValue::from_str(&content_len.to_string()) {
        hdrs.insert(header::CONTENT_LENGTH, cl);
    }
    if is_partial {
        if let Ok(cr) =
            HeaderValue::from_str(&format!("bytes {req_start}-{req_end_incl}/{total_len}"))
        {
            hdrs.insert(header::CONTENT_RANGE, cr);
        }
    }

    Ok(resp)
}

async fn execute_stream_plan(
    plan: Vec<StreamPlanItem>,
    blob_store: DynBlobStore,
    staging_dir: PathBuf,
    storage: Storage,
    now_ms: i64,
    tx: mpsc::Sender<Result<Bytes, io::Error>>,
) {
    for item in plan {
        let res = match item {
            StreamPlanItem::Rpack {
                object_key,
                start,
                end_incl,
            } => stream_blob_range(&blob_store, &object_key, start, end_incl, &tx).await,
            StreamPlanItem::Staged(staged) => {
                let StagedPlanItem {
                    segment,
                    rel_path,
                    slice_offset,
                    slice_len,
                    pin,
                } = *staged;
                let out = stream_staged_with_failover(
                    &blob_store,
                    &staging_dir,
                    &storage,
                    &segment,
                    &rel_path,
                    slice_offset,
                    slice_len,
                    now_ms,
                    &tx,
                )
                .await;
                drop(pin);
                out
            }
        };

        if let Err(err) = res {
            let _ = tx.send(Err(err)).await;
            return;
        }
        if tx.is_closed() {
            return;
        }
    }
}

async fn stream_blob_range(
    blob_store: &DynBlobStore,
    object_key: &str,
    start: u64,
    end_incl: u64,
    tx: &mpsc::Sender<Result<Bytes, io::Error>>,
) -> Result<(), io::Error> {
    let expected = end_incl.saturating_sub(start).saturating_add(1);
    let mut resp = tokio::select! {
        biased;
        _ = tx.closed() => return Ok(()),
        res = blob_store.get_range_stream(object_key, start, end_incl) => {
            res.map_err(|e| io::Error::other(format!("object storage range stream failed: {e}")))?
        }
    };

    let mut sent: u64 = 0;
    loop {
        let next_item = tokio::select! {
            biased;
            _ = tx.closed() => return Ok(()),
            item = resp.stream.next() => item,
        };
        let Some(item) = next_item else {
            break;
        };
        let mut chunk =
            item.map_err(|e| io::Error::other(format!("object storage chunk read failed: {e}")))?;
        if chunk.is_empty() {
            continue;
        }
        // Guarantee strictly <= 64 KiB chunks emitted to HTTP client.
        while chunk.len() > STREAM_CHUNK_BYTES {
            let piece = chunk.split_to(STREAM_CHUNK_BYTES);
            sent = sent.saturating_add(piece.len() as u64);
            if tx.send(Ok(piece)).await.is_err() {
                return Ok(());
            }
        }
        if !chunk.is_empty() {
            sent = sent.saturating_add(chunk.len() as u64);
            if tx.send(Ok(chunk)).await.is_err() {
                return Ok(());
            }
        }
    }

    if sent != expected {
        return Err(io::Error::new(
            ErrorKind::UnexpectedEof,
            format!("object storage range truncated: expected {expected} bytes, got {sent}"),
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn stream_staged_with_failover(
    blob_store: &DynBlobStore,
    staging_dir: &FsPath,
    storage: &Storage,
    segment: &ReplaySegmentRow,
    rel_path: &str,
    slice_offset: u64,
    slice_len: u64,
    now_ms: i64,
    tx: &mpsc::Sender<Result<Bytes, io::Error>>,
) -> Result<(), io::Error> {
    let full_path = staging_dir.join(rel_path);
    let open_res = tokio::select! {
        biased;
        _ = tx.closed() => return Ok(()),
        res = tokio::fs::File::open(&full_path) => res,
    };
    match open_res {
        Ok(mut file) => {
            if slice_offset > 0 {
                tokio::select! {
                    biased;
                    _ = tx.closed() => return Ok(()),
                    res = file.seek(SeekFrom::Start(slice_offset)) => {
                        res?;
                    }
                }
            }
            let mut remaining = slice_len;
            while remaining > 0 {
                let to_read = (remaining as usize).min(STREAM_CHUNK_BYTES);
                let mut buf = vec![0u8; to_read];
                let n = tokio::select! {
                    biased;
                    _ = tx.closed() => return Ok(()),
                    res = file.read(&mut buf) => res?,
                };
                if n == 0 {
                    return Err(io::Error::new(
                        ErrorKind::UnexpectedEof,
                        "staged replay segment truncated before expected byte length",
                    ));
                }
                buf.truncate(n);
                remaining = remaining.saturating_sub(n as u64);
                if tx.send(Ok(Bytes::from(buf))).await.is_err() {
                    return Ok(());
                }
            }
            Ok(())
        }
        Err(open_err) if open_err.kind() == ErrorKind::NotFound => {
            // Race-free compaction failover: re-query segment ONCE to see if compactor moved it to `.rpack`.
            let st = storage.clone();
            let pid = segment.project_id;
            let sid = segment.session_id;
            let wid = segment.window_id;
            let seq = segment.chunk_seq;
            let refreshed = tokio::select! {
                biased;
                _ = tx.closed() => return Ok(()),
                res = tokio::task::spawn_blocking(move || {
                    st.get_replay_segment(pid, sid, wid, seq, now_ms)
                }) => {
                    res
                        .map_err(|e| io::Error::other(format!("segment failover task failed: {e}")))?
                        .map_err(|e| io::Error::other(format!("segment failover query failed: {e}")))?
                }
            };

            let Some(refreshed) = refreshed else {
                return Err(io::Error::new(
                    ErrorKind::NotFound,
                    "replay segment expired or removed during streaming",
                ));
            };
            if refreshed.staging_rel_path().is_some() {
                return Err(io::Error::new(
                    ErrorKind::NotFound,
                    "staged replay segment file missing on disk",
                ));
            }
            // Enforce strict byte_len parity so previously sent HTTP Content-Length / Content-Range
            // headers can never disagree with emitted RTRP frame bytes!
            if refreshed.byte_len != segment.byte_len {
                return Err(io::Error::other(
                    "replay segment length changed during compaction transcode; retry stream request",
                ));
            }
            let rpack_start = refreshed.byte_offset.saturating_add(slice_offset);
            let rpack_end_incl = rpack_start.saturating_add(slice_len - 1);
            stream_blob_range(
                blob_store,
                &refreshed.object_key,
                rpack_start,
                rpack_end_incl,
                tx,
            )
            .await
        }
        Err(other) => Err(other),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rfc9110_byte_ranges_and_rejects_unsatisfiable() {
        let mut h = HeaderMap::new();
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Full { total_len: 100 }
        );

        h.insert(header::RANGE, HeaderValue::from_static("bytes=0-9"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Partial {
                start: 0,
                end: 9,
                total_len: 100
            }
        );

        // Clamp end past total_len - 1
        h.insert(header::RANGE, HeaderValue::from_static("bytes=90-500"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Partial {
                start: 90,
                end: 99,
                total_len: 100
            }
        );

        // Open-ended range
        h.insert(header::RANGE, HeaderValue::from_static("bytes=50-"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Partial {
                start: 50,
                end: 99,
                total_len: 100
            }
        );

        // Suffix range
        h.insert(header::RANGE, HeaderValue::from_static("bytes=-25"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Partial {
                start: 75,
                end: 99,
                total_len: 100
            }
        );

        // Suffix larger than total_len -> full byte span as 206
        h.insert(header::RANGE, HeaderValue::from_static("bytes=-500"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Partial {
                start: 0,
                end: 99,
                total_len: 100
            }
        );

        // Unknown unit -> 200 full representation
        h.insert(header::RANGE, HeaderValue::from_static("items=0-5"));
        assert_eq!(
            parse_http_range_header(&h, 100).unwrap(),
            ResolvedByteRange::Full { total_len: 100 }
        );

        // Unsatisfiable / malformed ranges -> 416
        for bad in [
            "bytes=100-120",
            "bytes=100-",
            "bytes=50-40",
            "bytes=-0",
            "bytes=",
            "bytes=abc-def",
            "bytes=0-10, 20-30",
        ] {
            h.insert(header::RANGE, HeaderValue::from_str(bad).unwrap());
            let err = parse_http_range_header(&h, 100).unwrap_err();
            assert_eq!(
                err.status_code(),
                StatusCode::RANGE_NOT_SATISFIABLE,
                "Range '{bad}' should yield 416"
            );
        }
    }

    #[test]
    fn coalesces_adjacent_rpack_segments_while_preserving_staging_boundaries() {
        let mk = |seq: u32, key: &str, offset: u64, len: u64| ReplaySegmentRow {
            project_id: 1,
            session_id: [1u8; 16],
            window_id: [2u8; 16],
            chunk_seq: seq,
            object_key: key.to_owned(),
            byte_offset: offset,
            byte_len: len,
            start_ts_ms: 1000,
            end_ts_ms: 2000,
            capture_mode: 2,
            has_full_snapshot: seq == 0,
            expires_at_ms: 9999999,
        };

        let segs = vec![
            mk(0, "replays/1/2026/01/01/a.rpack", 16, 100),
            mk(1, "replays/1/2026/01/01/a.rpack", 116, 200),
            mk(2, "staging:1/live.rtrp", 0, 50),
        ];
        let plan = build_stream_plan(segs, 50, 329);
        assert_eq!(plan.len(), 2);
        match &plan[0] {
            StreamPlanItem::Rpack {
                object_key,
                start,
                end_incl,
            } => {
                assert_eq!(object_key, "replays/1/2026/01/01/a.rpack");
                assert_eq!(*start, 66); // 16 + 50
                assert_eq!(*end_incl, 315); // 116 + 200 - 1
            }
            _ => panic!("expected coalesced Rpack item"),
        }
        match &plan[1] {
            StreamPlanItem::Staged(staged) => {
                assert_eq!(staged.rel_path, "1/live.rtrp");
                assert_eq!(staged.slice_offset, 0);
                assert_eq!(staged.slice_len, 30); // logical 300..=329
            }
            _ => panic!("expected Staged item"),
        }
    }
}
