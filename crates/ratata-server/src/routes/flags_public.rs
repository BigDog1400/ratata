//! Public single-actor feature flag evaluation (`POST /api/v1/flags/evaluate`).

use crate::auth::authenticate_public_pre_body;
use crate::compression::{extract_ingest_body_with_limit, MAX_FLAGS_EVALUATE_BODY_BYTES};
use crate::error::{run_storage, ApiError};
use crate::json_guard::{
    deserialize_ingest_body_bounded, finish_public_auth_from_scan, scan_public_body_bounded,
    MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES,
};
use crate::state::AppState;
use axum::extract::{Request, State};
use axum::Json;
use chrono::Utc;
use ratata_core::{FlagsEvaluateRequest, FlagsEvaluateResponse};

/// Maximum concurrent heavy flag evaluation requests (`raw > 16 KiB` or `estimated_heap > 64 KiB`)
/// holding materialized `FlagsEvaluateRequest` structs across `deserialize` and `run_storage`.
pub const MAX_CONCURRENT_HEAVY_FLAG_EVALS: usize = 4;

const HEAVY_FLAGS_EVAL_RAW_THRESHOLD: usize = 16 * 1024;
const HEAVY_FLAGS_EVAL_HEAP_THRESHOLD: usize = 64 * 1024;

/// `POST /api/v1/flags/evaluate` — supports `application/json` & `text/plain`, `identity`/`gzip`/`zstd`,
/// hard `256 KiB` wire + decompressed cap, zero-DOM zero-scratch RFC 8259 streaming JSON pre-scan
/// (`MAX_JSON_NODES = 65_536`, `MAX_JSON_DEPTH = 32`, `MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES = 1 MiB`),
/// 4-transport `rat_pk_*` key extraction, bounded heavy-evaluation concurrency across `run_storage`,
/// and deterministic evaluation via `Storage::evaluate_flags_for_request`.
pub async fn evaluate_flags(
    State(state): State<AppState>,
    req: Request,
) -> Result<Json<FlagsEvaluateResponse>, ApiError> {
    let (parts, body) = req.into_parts();

    // Phase A: Validate any header/query API key BEFORE reading or decompressing the body!
    let pre_auth = authenticate_public_pre_body(&state, &parts.headers, parts.uri.query()).await?;

    let ingest_body = extract_ingest_body_with_limit(
        &parts.headers,
        body,
        MAX_FLAGS_EVALUATE_BODY_BYTES,
        &state.decompress_pool,
        &state.body_byte_budget,
        &state.large_body_semaphore,
    )
    .await?;

    // Phase A.5: Zero-DOM, zero-scratch RFC 8259 pre-scan enforcing root-object, structural caps,
    // and strict `1 MiB` weighted Rust-DOM heap budget!
    let (scan, ingest_body) = scan_public_body_bounded(
        ingest_body,
        pre_auth.is_some(),
        "/api/v1/flags/evaluate",
        MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES,
        &state.json_work_pool,
    )
    .await?;

    // Phase B: Authenticate body `"api_key"` BEFORE `FlagsEvaluateRequest` deserialization!
    let auth = finish_public_auth_from_scan(&state, pre_auth, &scan).await?;

    // Acquire bounded heavy-eval concurrency permit STRICTLY BEFORE materializing
    // `FlagsEvaluateRequest` and hold it until AFTER `run_storage` finishes and drops `payload`!
    // Semaphore DAG is strictly acyclic: `decompress_pool -> flags_eval_heavy_semaphore -> json_work_pool`.
    let eval_permit = if ingest_body.len() > HEAVY_FLAGS_EVAL_RAW_THRESHOLD
        || scan.estimated_heap_bytes > HEAVY_FLAGS_EVAL_HEAP_THRESHOLD
    {
        Some(
            state
                .flags_eval_heavy_semaphore
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| {
                    ApiError::service_unavailable("flag evaluation service unavailable")
                })?,
        )
    } else {
        None
    };

    // Phase C: Direct typed deserialization on fixed `JsonWorkPool` (zero intermediate `Value`
    // DOM!), dropping `ingest_body` (raw slabs + body/decompress permits) strictly before storage.
    let payload: FlagsEvaluateRequest = deserialize_ingest_body_bounded(
        ingest_body,
        scan.estimated_heap_bytes,
        &state.json_work_pool,
        "invalid flags evaluate request",
    )
    .await?;

    if payload.distinct_id.trim().is_empty() {
        return Err(ApiError::bad_request("distinct_id must not be empty"));
    }

    let storage = state.storage.clone();
    let project_id = auth.project_id;
    let now = Utc::now();
    let resp = run_storage(move || {
        // Declare `_permit` first and explicitly drop `payload` before `_permit` releases!
        let _permit = eval_permit;
        let payload = payload;
        let res = storage.evaluate_flags_for_request(project_id, &payload, now);
        drop(payload);
        res
    })
    .await?;

    Ok(Json(resp))
}
