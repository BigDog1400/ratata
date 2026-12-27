//! Public event ingestion routes (`POST /api/v1/capture` and `POST /api/v1/batch`).
//!
//! Uses zip-bomb-safe [`crate::compression::IngestBody`], zero-DOM streaming JSON pre-scanning
//! (`MAX_JSON_NODES = 65_536`, `MAX_JSON_DEPTH = 32`), 4-transport `rat_pk_*` authentication
//! (explicitly rejecting `rat_sk_*` and `rat_mcp_*` with `403 Forbidden`), `MAX_EVENTS_PER_REQUEST`
//! enforcement (`413`), direct typed deserialization (zero intermediate `serde_json::Value` DOM),
//! and the bounded async [`crate::ingest_writer::BatchWriterHandle`] (`429 Too Many Requests` +
//! `Retry-After: 1` when saturated, `202 Accepted` with exact `{ accepted, deduplicated, warnings }`
//! after WAL commit).

use crate::auth::authenticate_public_pre_body;
use crate::compression::{extract_ingest_body, MAX_EVENTS_PER_REQUEST};
use crate::error::ApiError;
use crate::json_guard::{
    deserialize_ingest_body_bounded, finish_public_auth_from_scan, scan_public_body_bounded,
    MAX_ESTIMATED_JSON_HEAP_BYTES,
};
use crate::state::AppState;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::Json;
use ratata_core::{IngestBatch, IngestEvent, IngestResponse, PropertyMap};
use serde::Deserialize;
use std::fmt;
use uuid::Uuid;

const MAX_EVENT_NAME_CHARS: usize = 256;

/// Explicit single-event capture envelope matching [`IngestEvent`] + optional top-level `api_key`.
/// Avoids `#[serde(flatten)]` so Serde deserializes directly from chunked bytes without allocating
/// an intermediate `serde::__private::de::Content` DOM buffer, while preserving `$set`/`$set_once`
/// and preventing `api_key` from ever leaking into event `properties`.
#[derive(Deserialize)]
struct SingleCaptureEnvelope {
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    uuid: Option<Uuid>,
    event: String,
    distinct_id: String,
    #[serde(default)]
    timestamp: Option<String>,
    #[serde(default)]
    offset: Option<i64>,
    #[serde(default)]
    sent_at: Option<String>,
    #[serde(default)]
    seq: Option<u64>,
    #[serde(default)]
    properties: PropertyMap,
    #[serde(rename = "$set", default)]
    set: Option<PropertyMap>,
    #[serde(rename = "$set_once", default)]
    set_once: Option<PropertyMap>,
}

impl SingleCaptureEnvelope {
    fn into_batch(self) -> IngestBatch {
        let sent_at = self.sent_at.clone();
        IngestBatch {
            api_key: self.api_key,
            sent_at,
            batch: vec![IngestEvent {
                uuid: self.uuid,
                event: self.event,
                distinct_id: self.distinct_id,
                timestamp: self.timestamp,
                offset: self.offset,
                sent_at: self.sent_at,
                seq: self.seq,
                properties: self.properties,
                set: self.set,
                set_once: self.set_once,
            }],
        }
    }
}

impl fmt::Debug for SingleCaptureEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SingleCaptureEnvelope")
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("event", &self.event)
            .field("distinct_id", &self.distinct_id)
            .finish()
    }
}

fn validate_single_capture_envelope(ev: &SingleCaptureEnvelope) -> Result<(), ApiError> {
    if ev.event.trim().is_empty()
        || ev.event.contains('\0')
        || ev.event.chars().count() > MAX_EVENT_NAME_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid 'event' name: must be non-empty, contain no NUL bytes, and be <= 256 characters",
        ));
    }
    if ev.distinct_id.trim().is_empty()
        || ev.distinct_id.contains('\0')
        || ev.distinct_id.chars().count() > ratata_core::identity::MAX_DISTINCT_ID_CHARS
    {
        return Err(ApiError::bad_request(
            "invalid 'distinct_id': must be non-empty, contain no NUL bytes, and be <= 400 characters",
        ));
    }
    Ok(())
}

/// Accounts for `serde_json::IoRead` `2×` scratch + SQLite serialization overhead on multi-MB
/// payloads (`> 512 KiB`) without ever blocking a single valid `<= 4 MiB` request under default
/// `8 MiB` `max_queue_bytes`, while preserving `413` when `base_bytes > max_queue_bytes`.
fn compute_ingest_reserve_bytes(
    estimated_heap_bytes: usize,
    body_len: usize,
    max_queue_bytes: usize,
) -> usize {
    let base_bytes = estimated_heap_bytes.max(body_len);
    if body_len > 512 * 1024 {
        base_bytes.max(body_len.saturating_mul(2).min(max_queue_bytes))
    } else {
        base_bytes
    }
}

/// `POST /api/v1/capture` — accepts EITHER a single event JSON object OR `{ "batch": [...] }`.
pub async fn capture(
    State(state): State<AppState>,
    req: Request,
) -> Result<(StatusCode, Json<IngestResponse>), ApiError> {
    let (parts, body) = req.into_parts();

    // Phase A: Validate any header/query API key BEFORE reading or decompressing the body!
    // Invalid/revoked header/query keys fail immediately with 401/403 and ZERO body I/O.
    let pre_auth = authenticate_public_pre_body(&state, &parts.headers, parts.uri.query()).await?;

    let ingest_body = extract_ingest_body(
        &parts.headers,
        body,
        &state.decompress_pool,
        &state.body_byte_budget,
        &state.large_body_semaphore,
    )
    .await?;

    // Phase A.5: Zero-DOM, zero-scratch RFC 8259 streaming pre-scan enforcing root-object,
    // MAX_JSON_NODES (65,536), MAX_JSON_DEPTH (32), weighted heap cap (6 MiB), top-level
    // `"api_key"` extraction, and `"batch"` array counting.
    let (scan, ingest_body) = scan_public_body_bounded(
        ingest_body,
        pre_auth.is_some(),
        "/api/v1/capture",
        MAX_ESTIMATED_JSON_HEAP_BYTES,
        &state.json_work_pool,
    )
    .await?;

    // Phase B: Authenticate body `"api_key"` (and fail-closed on wrong-scope body keys!)
    // STRICTLY BEFORE schema validation or typed `IngestBatch` / `IngestEvent` deserialization.
    let auth = finish_public_auth_from_scan(&state, pre_auth, &scan).await?;

    if let Some(batch_len) = scan.batch_len {
        if batch_len > MAX_EVENTS_PER_REQUEST {
            return Err(ApiError::payload_too_large(format!(
                "batch contains {batch_len} events, exceeding maximum of {MAX_EVENTS_PER_REQUEST} events per request"
            )));
        }
    }
    if scan.saw_duplicate_batch_key {
        return Err(ApiError::bad_request("duplicate field `batch`"));
    }

    let event_count = if scan.has_batch_key {
        let Some(batch_len) = scan.batch_len else {
            return Err(ApiError::bad_request("'batch' field must be a JSON array"));
        };
        batch_len
    } else if !scan.has_event_key && !scan.has_distinct_id_key {
        return Err(ApiError::bad_request(
            "payload must contain either 'batch' array or single event ('event' and 'distinct_id')",
        ));
    } else {
        1
    };

    // Reserve dual event+byte queue permits STRICTLY BEFORE Phase C typed deserialization!
    // When saturated, `try_reserve` fails immediately with `429 Retry-After: 1` without
    // materializing multi-MB `IngestBatch` / `PropertyMap` structs; if Phase C fails with `400`,
    // `reservation` drops via RAII releasing 100% of permits.
    let reserve_bytes = compute_ingest_reserve_bytes(
        scan.estimated_heap_bytes,
        ingest_body.len(),
        state.batch_writer.max_queue_bytes(),
    );
    let reservation = state.batch_writer.try_reserve(event_count, reserve_bytes)?;

    // Phase C: Direct typed deserialization on fixed `JsonWorkPool` (zero intermediate `Value`
    // DOM!), dropping `ingest_body` (raw slabs + body/decompress permits) strictly before queuing.
    let batch = if scan.has_batch_key {
        deserialize_ingest_body_bounded::<IngestBatch>(
            ingest_body,
            scan.estimated_heap_bytes,
            &state.json_work_pool,
            "invalid ingest batch payload",
        )
        .await?
    } else {
        let single = deserialize_ingest_body_bounded::<SingleCaptureEnvelope>(
            ingest_body,
            scan.estimated_heap_bytes,
            &state.json_work_pool,
            "invalid single event payload",
        )
        .await?;
        validate_single_capture_envelope(&single)?;
        single.into_batch()
    };

    let resp = state
        .batch_writer
        .enqueue_reserved_and_wait(auth.project_id, batch, reservation)
        .await?;

    Ok((StatusCode::ACCEPTED, Json(resp)))
}

/// `POST /api/v1/batch` — accepts `{ "api_key"?, "sent_at"?, "batch": [...] }`.
pub async fn batch(
    State(state): State<AppState>,
    req: Request,
) -> Result<(StatusCode, Json<IngestResponse>), ApiError> {
    let (parts, body) = req.into_parts();

    // Phase A: Validate any header/query API key BEFORE reading or decompressing the body!
    let pre_auth = authenticate_public_pre_body(&state, &parts.headers, parts.uri.query()).await?;

    let ingest_body = extract_ingest_body(
        &parts.headers,
        body,
        &state.decompress_pool,
        &state.body_byte_budget,
        &state.large_body_semaphore,
    )
    .await?;

    // Phase A.5: Zero-DOM, zero-scratch RFC 8259 streaming pre-scan enforcing structural & heap caps.
    let (scan, ingest_body) = scan_public_body_bounded(
        ingest_body,
        pre_auth.is_some(),
        "/api/v1/batch",
        MAX_ESTIMATED_JSON_HEAP_BYTES,
        &state.json_work_pool,
    )
    .await?;

    // Phase B: Authenticate body `"api_key"` BEFORE schema validation or event deserialization.
    let auth = finish_public_auth_from_scan(&state, pre_auth, &scan).await?;

    if let Some(batch_len) = scan.batch_len {
        if batch_len > MAX_EVENTS_PER_REQUEST {
            return Err(ApiError::payload_too_large(format!(
                "batch contains {batch_len} events, exceeding maximum of {MAX_EVENTS_PER_REQUEST} events per request"
            )));
        }
    }
    if scan.saw_duplicate_batch_key {
        return Err(ApiError::bad_request("duplicate field `batch`"));
    }

    let Some(batch_len) = scan.batch_len else {
        return Err(ApiError::bad_request(
            "'batch' field is required and must be a JSON array",
        ));
    };

    // Reserve dual event+byte queue permits STRICTLY BEFORE Phase C typed deserialization!
    let reserve_bytes = compute_ingest_reserve_bytes(
        scan.estimated_heap_bytes,
        ingest_body.len(),
        state.batch_writer.max_queue_bytes(),
    );
    let reservation = state.batch_writer.try_reserve(batch_len, reserve_bytes)?;

    // Phase C: Direct typed deserialization on fixed `JsonWorkPool` (zero intermediate `Value` DOM!).
    let batch = deserialize_ingest_body_bounded::<IngestBatch>(
        ingest_body,
        scan.estimated_heap_bytes,
        &state.json_work_pool,
        "invalid ingest batch payload",
    )
    .await?;

    let resp = state
        .batch_writer
        .enqueue_reserved_and_wait(auth.project_id, batch, reservation)
        .await?;

    Ok((StatusCode::ACCEPTED, Json(resp)))
}
