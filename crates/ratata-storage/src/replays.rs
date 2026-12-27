//! Synchronous Session Replay metadata, NVMe staging-to-`.rpack` compaction transitions,
//! session-to-event correlation across `$identify` merges, and TTL pruning (`core.db`).

use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::explorer::{hydrate_events, map_raw_event_row, CursorPage, RawEventRow};
use crate::pool::{collect_person_id_family, PersonMergeResolver, Storage};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Utc};
use ratata_core::rtrp::{CaptureMode, Platform};
use ratata_core::{Event, PersonId, ProjectId};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};
use uuid::Uuid;

/// Prefix stored in `replay_segments.object_key` while a chunk resides in local NVMe staging.
pub const STAGING_KEY_PREFIX: &str = "staging:";

/// Maximum allowed length for normalized `$session_id` values stored in `session_persons`.
pub const MAX_SESSION_ID_LEN: usize = 128;

const DEFAULT_REPLAYS_LIMIT: usize = 50;
const MAX_REPLAYS_LIMIT: usize = 500;
const DEFAULT_REPLAY_EVENTS_LIMIT: usize = 500;
const MAX_REPLAY_EVENTS_LIMIT: usize = 2_000;
const MILLIS_PER_DAY: i64 = 86_400_000;
const SESSION_PERSONS_RETENTION_DAYS: i64 = 90;
const FALLBACK_EVENTS_WINDOW_PAD_MS: i64 = 60_000;

/// Normalizes a `$session_id` string for consistent correlation across replay chunks and events.
///
/// Trims whitespace, rejects empty or `> 128`-byte strings, and canonicalizes valid UUID strings
/// (whether hyphenated, uppercase, or 32-hex) into lowercase hyphenated form.
pub fn normalize_session_id_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SESSION_ID_LEN {
        return None;
    }
    if let Ok(uuid) = Uuid::parse_str(trimmed) {
        Some(uuid.hyphenated().to_string())
    } else {
        Some(trimmed.to_owned())
    }
}

/// Input parameters for [`Storage::record_staged_replay_chunk`].
#[derive(Debug, Clone)]
pub struct StagedReplayChunkInput {
    pub project_id: ProjectId,
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub staging_rel_path: String,
    pub byte_len: u64,
    pub start_ts_ms: i64,
    pub end_ts_ms: i64,
    pub platform: u8,
    pub capture_mode: u8,
    pub viewport_w: u16,
    pub viewport_h: u16,
    pub has_full_snapshot: bool,
    pub now_ms: i64,
}

/// Outcome returned by [`Storage::record_staged_replay_chunk`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordReplayChunkOutcome {
    pub deduplicated: bool,
    pub object_key: String,
    pub expires_at_ms: i64,
}

/// Currently staged `replay_segments` row returned by [`Storage::list_staged_replay_segments`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedReplaySegmentRow {
    pub project_id: ProjectId,
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub object_key: String,
    pub staging_rel_path: String,
    pub byte_len: u64,
    pub start_ts_ms: i64,
    pub end_ts_ms: i64,
    pub capture_mode: u8,
    pub has_full_snapshot: bool,
    pub expires_at_ms: i64,
}

/// Per-segment update entry passed to [`Storage::commit_compacted_rpack_segments`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompactedSegmentUpdate {
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub byte_offset: u64,
    pub byte_len: u64,
}

/// Query filters for [`Storage::list_replays`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReplaysListQuery {
    pub platform: Option<u8>,
    pub capture_mode: Option<u8>,
    pub person_id: Option<PersonId>,
    pub distinct_id: Option<String>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub min_duration_ms: Option<i64>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

/// Summary record for a replay session returned by [`Storage::list_replays`] and embedded in
/// [`ReplaySessionMeta`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaySessionSummary {
    pub session_id: String,
    pub project_id: ProjectId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_id: Option<PersonId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distinct_id: Option<String>,
    pub platform: String,
    pub capture_mode: String,
    pub start_ts_ms: i64,
    pub end_ts_ms: i64,
    pub duration_ms: i64,
    pub chunk_count: i64,
    pub total_bytes: i64,
    pub viewport_w: u16,
    pub viewport_h: u16,
    pub has_full_snapshot: bool,
    pub expires_at_ms: i64,
}

/// Segment metadata entry returned by [`Storage::get_replay_meta`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaySegmentMeta {
    pub window_id: String,
    pub chunk_seq: u32,
    pub stream_offset: u64,
    pub byte_len: u64,
    pub start_ts_ms: i64,
    pub end_ts_ms: i64,
    pub capture_mode: String,
    pub has_full_snapshot: bool,
    pub storage: String,
    pub expires_at_ms: i64,
}

/// Full session metadata and ordered segment manifest returned by [`Storage::get_replay_meta`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplaySessionMeta {
    #[serde(flatten)]
    pub session: ReplaySessionSummary,
    pub stream_total_bytes: u64,
    pub windows: Vec<String>,
    pub segments: Vec<ReplaySegmentMeta>,
}

/// Raw `replay_segments` row returned by [`Storage::get_replay_segments`] and
/// [`Storage::get_replay_segment`] for Range-GET stream proxying.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplaySegmentRow {
    pub project_id: ProjectId,
    pub session_id: [u8; 16],
    pub window_id: [u8; 16],
    pub chunk_seq: u32,
    pub object_key: String,
    pub byte_offset: u64,
    pub byte_len: u64,
    pub start_ts_ms: i64,
    pub end_ts_ms: i64,
    pub capture_mode: u8,
    pub has_full_snapshot: bool,
    pub expires_at_ms: i64,
}

impl ReplaySegmentRow {
    /// Returns the relative staging path if this segment is still staged locally (`staging:...`).
    pub fn staging_rel_path(&self) -> Option<&str> {
        self.object_key.strip_prefix(STAGING_KEY_PREFIX)
    }
}

/// Statistics returned by [`Storage::prune_expired_replays`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplayPruneStats {
    pub segments_deleted: u64,
    pub sessions_deleted: u64,
    pub session_persons_deleted: u64,
    pub orphaned_staging_paths: Vec<String>,
}

/// Encodes a `(start_ts_ms, session_id)` keyset cursor for [`Storage::list_replays`].
pub fn encode_replay_cursor(start_ts_ms: i64, session_id: &[u8; 16]) -> String {
    URL_SAFE_NO_PAD.encode(format!("{start_ts_ms}:{}", hex::encode(session_id)))
}

/// Decodes a keyset cursor produced by [`encode_replay_cursor`].
pub fn decode_replay_cursor(cursor: &str) -> Result<(i64, [u8; 16]), StorageError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor.trim())
        .map_err(|_| StorageError::InvalidInput("invalid replay pagination cursor".to_owned()))?;
    let s = std::str::from_utf8(&bytes).map_err(|_| {
        StorageError::InvalidInput("invalid replay pagination cursor encoding".to_owned())
    })?;
    let (ts_s, sid_hex) = s
        .split_once(':')
        .ok_or_else(|| StorageError::InvalidInput("malformed replay cursor".to_owned()))?;
    let start_ts_ms = ts_s
        .parse::<i64>()
        .map_err(|_| StorageError::InvalidInput("invalid replay cursor timestamp".to_owned()))?;
    let sid_bytes = hex::decode(sid_hex)
        .map_err(|_| StorageError::InvalidInput("invalid replay cursor session_id".to_owned()))?;
    let session_id: [u8; 16] = sid_bytes.try_into().map_err(|_| {
        StorageError::InvalidInput("invalid replay cursor session_id length".to_owned())
    })?;
    Ok((start_ts_ms, session_id))
}

fn platform_u8_to_str(code: u8) -> &'static str {
    match Platform::from_u8(code) {
        Ok(Platform::Android) => "android",
        Ok(Platform::Ios) => "ios",
        Ok(Platform::Web) => "web",
        Ok(Platform::ReactNativeAndroid) => "rn_android",
        Ok(Platform::ReactNativeIos) => "rn_ios",
        Err(_) => "unknown",
    }
}

fn capture_mode_u8_to_str(code: u8) -> &'static str {
    match CaptureMode::from_u8(code) {
        Ok(CaptureMode::MobileWireframe) => "mobile_wireframe",
        Ok(CaptureMode::MobileWireframeTiles) => "mobile_wireframe_tiles",
        Ok(CaptureMode::WebRrwebNdjson) => "web_rrweb_ndjson",
        Err(_) => "unknown",
    }
}

fn blob_to_uuid16(blob: &[u8]) -> Result<[u8; 16], StorageError> {
    blob.try_into().map_err(|_| {
        StorageError::Internal(format!(
            "expected 16-byte UUID blob in replay metadata, got {} bytes",
            blob.len()
        ))
    })
}

fn uuid16_to_string(bytes: [u8; 16]) -> String {
    Uuid::from_bytes(bytes).hyphenated().to_string()
}

fn map_replay_session_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<ReplaySessionSummary> {
    let sid_blob: Vec<u8> = r.get(0)?;
    let sid_str = Uuid::from_slice(&sid_blob)
        .map(|u| u.hyphenated().to_string())
        .unwrap_or_else(|_| hex::encode(&sid_blob));
    let platform_code: u8 = r.get::<_, i64>(4)? as u8;
    let capture_mode_code: u8 = r.get::<_, i64>(5)? as u8;
    Ok(ReplaySessionSummary {
        session_id: sid_str,
        project_id: r.get(1)?,
        person_id: r.get(2)?,
        distinct_id: r.get(3)?,
        platform: platform_u8_to_str(platform_code).to_owned(),
        capture_mode: capture_mode_u8_to_str(capture_mode_code).to_owned(),
        start_ts_ms: r.get(6)?,
        end_ts_ms: r.get(7)?,
        duration_ms: r.get(8)?,
        chunk_count: r.get(9)?,
        total_bytes: r.get(10)?,
        viewport_w: r.get::<_, i64>(11)?.clamp(0, u16::MAX as i64) as u16,
        viewport_h: r.get::<_, i64>(12)?.clamp(0, u16::MAX as i64) as u16,
        has_full_snapshot: r.get::<_, i64>(13)? != 0,
        expires_at_ms: r.get(14)?,
    })
}

fn map_replay_segment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ReplaySegmentRow> {
    let sid_blob: Vec<u8> = r.get(1)?;
    let wid_blob: Vec<u8> = r.get(2)?;
    let session_id = Uuid::from_slice(&sid_blob)
        .map(|u| *u.as_bytes())
        .unwrap_or([0u8; 16]);
    let window_id = Uuid::from_slice(&wid_blob)
        .map(|u| *u.as_bytes())
        .unwrap_or([0u8; 16]);
    Ok(ReplaySegmentRow {
        project_id: r.get(0)?,
        session_id,
        window_id,
        chunk_seq: r.get::<_, i64>(3)?.max(0) as u32,
        object_key: r.get(4)?,
        byte_offset: r.get::<_, i64>(5)?.max(0) as u64,
        byte_len: r.get::<_, i64>(6)?.max(0) as u64,
        start_ts_ms: r.get(7)?,
        end_ts_ms: r.get(8)?,
        capture_mode: r.get::<_, i64>(9)?.clamp(0, u8::MAX as i64) as u8,
        has_full_snapshot: r.get::<_, i64>(10)? != 0,
        expires_at_ms: r.get(11)?,
    })
}

impl Storage {
    /// Atomically records a staged replay chunk in `core.db` (`replay_segments` + `replay_sessions`),
    /// deduplicating idempotently on `(project_id, session_id, window_id, chunk_seq)`.
    pub fn record_staged_replay_chunk(
        &self,
        input: &StagedReplayChunkInput,
    ) -> Result<RecordReplayChunkOutcome, StorageError> {
        if input.staging_rel_path.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "staging_rel_path must not be empty".to_owned(),
            ));
        }
        if input.end_ts_ms < input.start_ts_ms {
            return Err(StorageError::InvalidInput(
                "replay chunk end_ts_ms must be >= start_ts_ms".to_owned(),
            ));
        }

        let object_key = format!("{STAGING_KEY_PREFIX}{}", input.staging_rel_path);
        let session_id_str = uuid16_to_string(input.session_id);
        let byte_len_i64 = i64::try_from(input.byte_len).map_err(|_| {
            StorageError::InvalidInput("replay chunk byte_len exceeds i64::MAX".to_owned())
        })?;

        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

            let ttl_days: Option<i64> = tx
                .prepare_cached("SELECT replay_ttl_days FROM projects WHERE id = ?1")?
                .query_row([input.project_id], |r| r.get(0))
                .optional()?;
            let Some(ttl_days) = ttl_days else {
                return Err(StorageError::NotFound(format!(
                    "project {} not found",
                    input.project_id
                )));
            };
            let expires_at_ms = input
                .now_ms
                .saturating_add(ttl_days.max(1).saturating_mul(MILLIS_PER_DAY));

            let inserted = tx
                .prepare_cached(
                    "INSERT OR IGNORE INTO replay_segments (
                         project_id, session_id, window_id, chunk_seq, object_key,
                         byte_offset, byte_len, start_ts_ms, end_ts_ms,
                         capture_mode, has_full_snapshot, expires_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?7, ?8, ?9, ?10, ?11)",
                )?
                .execute(params![
                    input.project_id,
                    input.session_id.as_slice(),
                    input.window_id.as_slice(),
                    i64::from(input.chunk_seq),
                    object_key.as_str(),
                    byte_len_i64,
                    input.start_ts_ms,
                    input.end_ts_ms,
                    i64::from(input.capture_mode),
                    i64::from(input.has_full_snapshot),
                    expires_at_ms,
                ])?;

            if inserted == 0 {
                // Already recorded (either still staged or already compacted); do NOT mutate aggregates!
                let existing: (String, i64) = tx
                    .prepare_cached(
                        "SELECT object_key, expires_at_ms
                         FROM replay_segments
                         WHERE project_id = ?1 AND session_id = ?2
                           AND window_id = ?3 AND chunk_seq = ?4",
                    )?
                    .query_row(
                        params![
                            input.project_id,
                            input.session_id.as_slice(),
                            input.window_id.as_slice(),
                            i64::from(input.chunk_seq),
                        ],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )?;
                tx.commit()?;
                return Ok(RecordReplayChunkOutcome {
                    deduplicated: true,
                    object_key: existing.0,
                    expires_at_ms: existing.1,
                });
            }

            let linked_person: Option<(PersonId, String)> = tx
                .prepare_cached(
                    "SELECT person_id, distinct_id
                     FROM session_persons
                     WHERE project_id = ?1 AND session_id = ?2
                     ORDER BY updated_at_ms DESC
                     LIMIT 1",
                )?
                .query_row(params![input.project_id, session_id_str.as_str()], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?;

            let (person_id, distinct_id) = match linked_person {
                Some((pid, did)) => (Some(pid), Some(did)),
                None => (None, None),
            };
            let initial_duration = (input.end_ts_ms - input.start_ts_ms).max(0);

            tx.prepare_cached(
                "INSERT INTO replay_sessions (
                     project_id, session_id, person_id, distinct_id,
                     platform, capture_mode, start_ts_ms, end_ts_ms, duration_ms,
                     chunk_count, total_bytes, viewport_w, viewport_h,
                     has_full_snapshot, expires_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(project_id, session_id) DO UPDATE SET
                     person_id         = COALESCE(replay_sessions.person_id, excluded.person_id),
                     distinct_id       = COALESCE(replay_sessions.distinct_id, excluded.distinct_id),
                     start_ts_ms       = MIN(replay_sessions.start_ts_ms, excluded.start_ts_ms),
                     end_ts_ms         = MAX(replay_sessions.end_ts_ms, excluded.end_ts_ms),
                     duration_ms       = MAX(replay_sessions.end_ts_ms, excluded.end_ts_ms)
                                         - MIN(replay_sessions.start_ts_ms, excluded.start_ts_ms),
                     chunk_count       = replay_sessions.chunk_count + 1,
                     total_bytes       = replay_sessions.total_bytes + excluded.total_bytes,
                     viewport_w        = CASE WHEN replay_sessions.viewport_w = 0 THEN excluded.viewport_w ELSE replay_sessions.viewport_w END,
                     viewport_h        = CASE WHEN replay_sessions.viewport_h = 0 THEN excluded.viewport_h ELSE replay_sessions.viewport_h END,
                     has_full_snapshot = MAX(replay_sessions.has_full_snapshot, excluded.has_full_snapshot),
                     expires_at_ms     = MAX(replay_sessions.expires_at_ms, excluded.expires_at_ms)",
            )?
            .execute(params![
                input.project_id,
                input.session_id.as_slice(),
                person_id,
                distinct_id.as_deref(),
                i64::from(input.platform),
                i64::from(input.capture_mode),
                input.start_ts_ms,
                input.end_ts_ms,
                initial_duration,
                byte_len_i64,
                i64::from(input.viewport_w),
                i64::from(input.viewport_h),
                i64::from(input.has_full_snapshot),
                expires_at_ms,
            ])?;

            tx.commit()?;
            Ok(RecordReplayChunkOutcome {
                deduplicated: false,
                object_key,
                expires_at_ms,
            })
        })
    }

    /// Lists all currently staged (`object_key LIKE 'staging:%'`) replay segments using the
    /// partial index `idx_replay_segments_staging`, sorted strictly by
    /// `(project_id ASC, session_id ASC, window_id ASC, chunk_seq ASC)`.
    pub fn list_staged_replay_segments(
        &self,
        max_projects: Option<usize>,
    ) -> Result<Vec<StagedReplaySegmentRow>, StorageError> {
        self.with_reader_snapshot(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT project_id, session_id, window_id, chunk_seq, object_key,
                        byte_len, start_ts_ms, end_ts_ms, capture_mode,
                        has_full_snapshot, expires_at_ms
                 FROM replay_segments INDEXED BY idx_replay_segments_staging
                 WHERE object_key LIKE 'staging:%'",
            )?;
            let mut rows: Vec<StagedReplaySegmentRow> = stmt
                .query_map([], |r| {
                    let object_key: String = r.get(4)?;
                    let staging_rel_path = object_key
                        .strip_prefix(STAGING_KEY_PREFIX)
                        .unwrap_or(&object_key)
                        .to_owned();
                    let sid_blob: Vec<u8> = r.get(1)?;
                    let wid_blob: Vec<u8> = r.get(2)?;
                    Ok(StagedReplaySegmentRow {
                        project_id: r.get(0)?,
                        session_id: Uuid::from_slice(&sid_blob)
                            .map(|u| *u.as_bytes())
                            .unwrap_or([0u8; 16]),
                        window_id: Uuid::from_slice(&wid_blob)
                            .map(|u| *u.as_bytes())
                            .unwrap_or([0u8; 16]),
                        chunk_seq: r.get::<_, i64>(3)?.max(0) as u32,
                        object_key,
                        staging_rel_path,
                        byte_len: r.get::<_, i64>(5)?.max(0) as u64,
                        start_ts_ms: r.get(6)?,
                        end_ts_ms: r.get(7)?,
                        capture_mode: r.get::<_, i64>(8)?.clamp(0, u8::MAX as i64) as u8,
                        has_full_snapshot: r.get::<_, i64>(9)? != 0,
                        expires_at_ms: r.get(10)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;

            rows.sort_by(|a, b| {
                a.project_id
                    .cmp(&b.project_id)
                    .then_with(|| a.session_id.cmp(&b.session_id))
                    .then_with(|| a.window_id.cmp(&b.window_id))
                    .then_with(|| a.chunk_seq.cmp(&b.chunk_seq))
            });

            if let Some(cap) = max_projects {
                let mut kept_projects: HashSet<ProjectId> = HashSet::new();
                rows.retain(|row| {
                    if kept_projects.contains(&row.project_id) {
                        true
                    } else if kept_projects.len() < cap {
                        kept_projects.insert(row.project_id);
                        true
                    } else {
                        false
                    }
                });
            }

            Ok(rows)
        })
    }

    /// Atomically transitions staged segments in `project_id` to their compacted `.rpack`
    /// `object_key`, `byte_offset`, and `byte_len` inside ONE `BEGIN IMMEDIATE` transaction,
    /// adjusting `replay_sessions.total_bytes` by any exact transcode byte delta.
    pub fn commit_compacted_rpack_segments(
        &self,
        project_id: ProjectId,
        object_key: &str,
        updates: &[CompactedSegmentUpdate],
    ) -> Result<usize, StorageError> {
        if object_key.trim().is_empty() || object_key.starts_with(STAGING_KEY_PREFIX) {
            return Err(StorageError::InvalidInput(
                "compacted rpack object_key must be non-empty and not start with 'staging:'"
                    .to_owned(),
            ));
        }
        if updates.is_empty() {
            return Ok(0);
        }

        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut old_len_stmt = tx.prepare_cached(
                "SELECT byte_len
                 FROM replay_segments
                 WHERE project_id = ?1 AND session_id = ?2
                   AND window_id = ?3 AND chunk_seq = ?4
                   AND object_key LIKE 'staging:%'",
            )?;
            let mut upd_seg_stmt = tx.prepare_cached(
                "UPDATE replay_segments
                 SET object_key = ?5, byte_offset = ?6, byte_len = ?7
                 WHERE project_id = ?1 AND session_id = ?2
                   AND window_id = ?3 AND chunk_seq = ?4
                   AND object_key LIKE 'staging:%'",
            )?;
            let mut upd_sess_bytes_stmt = tx.prepare_cached(
                "UPDATE replay_sessions
                 SET total_bytes = MAX(0, total_bytes + ?3)
                 WHERE project_id = ?1 AND session_id = ?2",
            )?;

            let mut session_deltas: std::collections::HashMap<[u8; 16], i64> =
                std::collections::HashMap::new();
            let mut updated_count = 0usize;

            for upd in updates {
                let old_len: Option<i64> = old_len_stmt
                    .query_row(
                        params![
                            project_id,
                            upd.session_id.as_slice(),
                            upd.window_id.as_slice(),
                            i64::from(upd.chunk_seq),
                        ],
                        |r| r.get(0),
                    )
                    .optional()?;
                let Some(old_len) = old_len else {
                    continue;
                };
                let new_offset = i64::try_from(upd.byte_offset).map_err(|_| {
                    StorageError::InvalidInput("compacted byte_offset exceeds i64::MAX".to_owned())
                })?;
                let new_len = i64::try_from(upd.byte_len).map_err(|_| {
                    StorageError::InvalidInput("compacted byte_len exceeds i64::MAX".to_owned())
                })?;

                let changed = upd_seg_stmt.execute(params![
                    project_id,
                    upd.session_id.as_slice(),
                    upd.window_id.as_slice(),
                    i64::from(upd.chunk_seq),
                    object_key,
                    new_offset,
                    new_len,
                ])?;
                if changed > 0 {
                    updated_count += changed;
                    let delta = new_len - old_len;
                    if delta != 0 {
                        *session_deltas.entry(upd.session_id).or_insert(0) += delta;
                    }
                }
            }

            for (sid, delta) in session_deltas {
                if delta != 0 {
                    upd_sess_bytes_stmt.execute(params![project_id, sid.as_slice(), delta])?;
                }
            }

            drop(old_len_stmt);
            drop(upd_seg_stmt);
            drop(upd_sess_bytes_stmt);
            tx.commit()?;
            Ok(updated_count)
        })
    }

    /// Keyset-paginated listing of non-expired replay sessions ordered strictly by
    /// `(start_ts_ms DESC, session_id DESC)`.
    pub fn list_replays(
        &self,
        project_id: ProjectId,
        query: &ReplaysListQuery,
        now_ms: i64,
    ) -> Result<CursorPage<ReplaySessionSummary>, StorageError> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_REPLAYS_LIMIT)
            .clamp(1, MAX_REPLAYS_LIMIT);
        let need = limit + 1;
        let cursor = match query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(c) => Some(decode_replay_cursor(c)?),
            None => None,
        };

        self.with_reader_snapshot(|conn| {
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            // Compute independent merge families for optional `person_id` and `distinct_id`
            // filters so combining both enforces conjunctive `AND` semantics while still
            // matching replays recorded under pre-`$identify` anonymous person IDs.
            let pid_family: Option<HashSet<PersonId>> = if let Some(pid) = query.person_id {
                let canonical = merge_resolver.resolve(conn, pid)?;
                let fam = collect_person_id_family(
                    conn,
                    project_id,
                    canonical,
                    (pid != canonical).then_some(pid),
                    merge_resolver.has_merges(),
                )?;
                Some(fam.into_iter().collect())
            } else {
                None
            };

            let did_family: Option<HashSet<PersonId>> = if let Some(ref did) = query.distinct_id {
                let found_pid: Option<PersonId> = conn
                    .prepare_cached(
                        "SELECT person_id FROM person_distinct_ids
                         WHERE project_id = ?1 AND distinct_id = ?2",
                    )?
                    .query_row(params![project_id, did.as_str()], |r| r.get(0))
                    .optional()?;
                if let Some(pid) = found_pid {
                    let canonical = merge_resolver.resolve(conn, pid)?;
                    let fam = collect_person_id_family(
                        conn,
                        project_id,
                        canonical,
                        (pid != canonical).then_some(pid),
                        merge_resolver.has_merges(),
                    )?;
                    Some(fam.into_iter().collect())
                } else {
                    None
                }
            } else {
                None
            };

            let from_ms = query.from_ms.unwrap_or(i64::MIN);
            let to_ms = query.to_ms.unwrap_or(i64::MAX);
            if from_ms > to_ms {
                return Ok(CursorPage {
                    items: Vec::new(),
                    next_cursor: None,
                    has_more: false,
                });
            }

            let effective_to_ms = match cursor {
                Some((c_ts, _)) => to_ms.min(c_ts),
                None => to_ms,
            };
            if from_ms > effective_to_ms {
                return Ok(CursorPage {
                    items: Vec::new(),
                    next_cursor: None,
                    has_more: false,
                });
            }

            let mut stmt = conn.prepare_cached(
                "SELECT session_id, project_id, person_id, distinct_id,
                        platform, capture_mode, start_ts_ms, end_ts_ms, duration_ms,
                        chunk_count, total_bytes, viewport_w, viewport_h,
                        has_full_snapshot, expires_at_ms
                 FROM replay_sessions INDEXED BY idx_replay_sessions_proj_start
                 WHERE project_id = ?1
                   AND start_ts_ms >= ?2
                   AND start_ts_ms <= ?3
                   AND expires_at_ms > ?4
                 ORDER BY start_ts_ms DESC, session_id DESC",
            )?;

            let mut rows = stmt.query(params![project_id, from_ms, effective_to_ms, now_ms])?;
            let mut items: Vec<(ReplaySessionSummary, [u8; 16])> = Vec::with_capacity(need);

            while let Some(r) = rows.next()? {
                let sid_blob: Vec<u8> = r.get(0)?;
                let sid_bytes = blob_to_uuid16(&sid_blob)?;
                let start_ts_ms: i64 = r.get(6)?;

                if let Some((c_ts, c_sid)) = cursor {
                    if start_ts_ms > c_ts || (start_ts_ms == c_ts && sid_bytes >= c_sid) {
                        continue;
                    }
                }
                if let Some(p) = query.platform {
                    if r.get::<_, i64>(4)? != i64::from(p) {
                        continue;
                    }
                }
                if let Some(cm) = query.capture_mode {
                    if r.get::<_, i64>(5)? != i64::from(cm) {
                        continue;
                    }
                }
                if let Some(min_dur) = query.min_duration_ms {
                    if r.get::<_, i64>(8)? < min_dur {
                        continue;
                    }
                }
                let row_person_id: Option<PersonId> = r.get(2)?;
                let row_distinct_id: Option<String> = r.get(3)?;
                if let Some(ref fam) = pid_family {
                    let pid_match = row_person_id.is_some_and(|rpid| fam.contains(&rpid));
                    if !pid_match {
                        continue;
                    }
                }
                if let Some(ref want_did) = query.distinct_id {
                    let did_direct = row_distinct_id.as_deref() == Some(want_did.as_str());
                    let did_via_family = did_family
                        .as_ref()
                        .is_some_and(|fam| row_person_id.is_some_and(|rpid| fam.contains(&rpid)));
                    if !did_direct && !did_via_family {
                        continue;
                    }
                }

                let mut summary = map_replay_session_summary(r)?;
                if let Some(raw_pid) = summary.person_id {
                    summary.person_id = Some(merge_resolver.resolve(conn, raw_pid)?);
                }
                items.push((summary, sid_bytes));
                if items.len() >= need {
                    break;
                }
            }

            let has_more = items.len() > limit;
            if has_more {
                items.truncate(limit);
            }
            let next_cursor = if has_more {
                items
                    .last()
                    .map(|(s, sid_bytes)| encode_replay_cursor(s.start_ts_ms, sid_bytes))
            } else {
                None
            };

            Ok(CursorPage {
                items: items.into_iter().map(|(s, _)| s).collect(),
                next_cursor,
                has_more,
            })
        })
    }

    /// Returns full replay session metadata and ordered segment manifest, or `None` if the session
    /// does not exist or has expired (`expires_at_ms <= now_ms`).
    pub fn get_replay_meta(
        &self,
        project_id: ProjectId,
        session_id: [u8; 16],
        now_ms: i64,
    ) -> Result<Option<ReplaySessionMeta>, StorageError> {
        self.with_reader_snapshot(|conn| {
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;
            let session_opt: Option<ReplaySessionSummary> = conn
                .prepare_cached(
                    "SELECT session_id, project_id, person_id, distinct_id,
                            platform, capture_mode, start_ts_ms, end_ts_ms, duration_ms,
                            chunk_count, total_bytes, viewport_w, viewport_h,
                            has_full_snapshot, expires_at_ms
                     FROM replay_sessions
                     WHERE project_id = ?1 AND session_id = ?2 AND expires_at_ms > ?3",
                )?
                .query_row(
                    params![project_id, session_id.as_slice(), now_ms],
                    map_replay_session_summary,
                )
                .optional()?;

            let Some(mut session) = session_opt else {
                return Ok(None);
            };
            if let Some(raw_pid) = session.person_id {
                session.person_id = Some(merge_resolver.resolve(conn, raw_pid)?);
            }

            let mut seg_stmt = conn.prepare_cached(
                "SELECT project_id, session_id, window_id, chunk_seq, object_key,
                        byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode,
                        has_full_snapshot, expires_at_ms
                 FROM replay_segments
                 WHERE project_id = ?1 AND session_id = ?2 AND expires_at_ms > ?3
                 ORDER BY window_id ASC, chunk_seq ASC",
            )?;
            let seg_rows: Vec<ReplaySegmentRow> = seg_stmt
                .query_map(
                    params![project_id, session_id.as_slice(), now_ms],
                    map_replay_segment_row,
                )?
                .collect::<Result<Vec<_>, _>>()?;

            let mut stream_offset = 0u64;
            let mut window_set: BTreeSet<String> = BTreeSet::new();
            let mut segments = Vec::with_capacity(seg_rows.len());
            for row in seg_rows {
                let win_str = uuid16_to_string(row.window_id);
                window_set.insert(win_str.clone());
                let storage = if row.object_key.starts_with(STAGING_KEY_PREFIX) {
                    "staging"
                } else {
                    "rpack"
                };
                segments.push(ReplaySegmentMeta {
                    window_id: win_str,
                    chunk_seq: row.chunk_seq,
                    stream_offset,
                    byte_len: row.byte_len,
                    start_ts_ms: row.start_ts_ms,
                    end_ts_ms: row.end_ts_ms,
                    capture_mode: capture_mode_u8_to_str(row.capture_mode).to_owned(),
                    has_full_snapshot: row.has_full_snapshot,
                    storage: storage.to_owned(),
                    expires_at_ms: row.expires_at_ms,
                });
                stream_offset = stream_offset.saturating_add(row.byte_len);
            }

            Ok(Some(ReplaySessionMeta {
                session,
                stream_total_bytes: stream_offset,
                windows: window_set.into_iter().collect(),
                segments,
            }))
        })
    }

    /// Returns ordered non-expired `replay_segments` rows for streaming a session (optionally
    /// restricted to a single `window_id`), or `None` if the session is absent/expired.
    pub fn get_replay_segments(
        &self,
        project_id: ProjectId,
        session_id: [u8; 16],
        window_id: Option<[u8; 16]>,
        now_ms: i64,
    ) -> Result<Option<Vec<ReplaySegmentRow>>, StorageError> {
        self.with_reader_snapshot(|conn| {
            let exists: bool = conn
                .prepare_cached(
                    "SELECT 1 FROM replay_sessions
                     WHERE project_id = ?1 AND session_id = ?2 AND expires_at_ms > ?3",
                )?
                .query_row(params![project_id, session_id.as_slice(), now_ms], |_| {
                    Ok(())
                })
                .optional()?
                .is_some();
            if !exists {
                return Ok(None);
            }

            let rows = match window_id {
                Some(wid) => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT project_id, session_id, window_id, chunk_seq, object_key,
                                byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode,
                                has_full_snapshot, expires_at_ms
                         FROM replay_segments
                         WHERE project_id = ?1 AND session_id = ?2 AND window_id = ?3
                           AND expires_at_ms > ?4
                         ORDER BY window_id ASC, chunk_seq ASC",
                    )?;
                    let mapped = stmt
                        .query_map(
                            params![project_id, session_id.as_slice(), wid.as_slice(), now_ms],
                            map_replay_segment_row,
                        )?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                }
                None => {
                    let mut stmt = conn.prepare_cached(
                        "SELECT project_id, session_id, window_id, chunk_seq, object_key,
                                byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode,
                                has_full_snapshot, expires_at_ms
                         FROM replay_segments
                         WHERE project_id = ?1 AND session_id = ?2 AND expires_at_ms > ?3
                         ORDER BY window_id ASC, chunk_seq ASC",
                    )?;
                    let mapped = stmt
                        .query_map(
                            params![project_id, session_id.as_slice(), now_ms],
                            map_replay_segment_row,
                        )?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                }
            };

            Ok(Some(rows))
        })
    }

    /// Single-segment O(1) PK lookup used by the Range-GET proxy when a staged file is compacted
    /// mid-stream (`staging:` -> `.rpack` race-free failover).
    pub fn get_replay_segment(
        &self,
        project_id: ProjectId,
        session_id: [u8; 16],
        window_id: [u8; 16],
        chunk_seq: u32,
        now_ms: i64,
    ) -> Result<Option<ReplaySegmentRow>, StorageError> {
        self.with_reader_snapshot(|conn| {
            let row = conn
                .prepare_cached(
                    "SELECT project_id, session_id, window_id, chunk_seq, object_key,
                            byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode,
                            has_full_snapshot, expires_at_ms
                     FROM replay_segments
                     WHERE project_id = ?1 AND session_id = ?2
                       AND window_id = ?3 AND chunk_seq = ?4
                       AND expires_at_ms > ?5",
                )?
                .query_row(
                    params![
                        project_id,
                        session_id.as_slice(),
                        window_id.as_slice(),
                        i64::from(chunk_seq),
                        now_ms,
                    ],
                    map_replay_segment_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Lists analytics events synced with a replay session in strict chronological order
    /// `(ts_ms ASC, seq ASC, uuid ASC)` across `$identify` person merges.
    ///
    /// Returns `Ok(None)` if the session does not exist or has expired (`expires_at_ms <= now_ms`).
    pub fn list_replay_events(
        &self,
        project_id: ProjectId,
        session_id: [u8; 16],
        limit: usize,
        now_ms: i64,
    ) -> Result<Option<Vec<Event>>, StorageError> {
        let effective_limit = if limit == 0 {
            DEFAULT_REPLAY_EVENTS_LIMIT
        } else {
            limit.clamp(1, MAX_REPLAY_EVENTS_LIMIT)
        };
        let target_sid = uuid16_to_string(session_id);

        self.with_cross_db_reader_snapshot(|conn| {
            let session_info: Option<(Option<PersonId>, i64, i64)> = conn
                .prepare_cached(
                    "SELECT person_id, start_ts_ms, end_ts_ms
                     FROM replay_sessions
                     WHERE project_id = ?1 AND session_id = ?2 AND expires_at_ms > ?3",
                )?
                .query_row(params![project_id, session_id.as_slice(), now_ms], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .optional()?;
            let Some((sess_person_id, start_ts_ms, end_ts_ms)) = session_info else {
                return Ok(None);
            };

            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            // Collect candidate person_ids from replay_sessions.person_id + session_persons.
            let mut seed_pids: Vec<PersonId> = Vec::new();
            if let Some(pid) = sess_person_id {
                seed_pids.push(pid);
            }
            {
                let mut sp_stmt = conn.prepare_cached(
                    "SELECT person_id FROM session_persons
                     WHERE project_id = ?1 AND session_id = ?2",
                )?;
                let mut rows = sp_stmt.query(params![project_id, target_sid.as_str()])?;
                while let Some(r) = rows.next()? {
                    seed_pids.push(r.get(0)?);
                }
            }

            // Expand all seed person_ids through transitive merge families.
            let mut family_set: BTreeSet<PersonId> = BTreeSet::new();
            for pid in seed_pids {
                let canonical = merge_resolver.resolve(conn, pid)?;
                for member in collect_person_id_family(
                    conn,
                    project_id,
                    canonical,
                    (pid != canonical).then_some(pid),
                    merge_resolver.has_merges(),
                )? {
                    family_set.insert(member);
                }
            }

            let mut codec = PropsCodec::new()?;
            let mut matched_rows: Vec<RawEventRow> = Vec::new();
            let mut seen_ids: HashSet<i64> = HashSet::new();

            if !family_set.is_empty() {
                let mut ev_stmt = conn.prepare_cached(
                    "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                            group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                     FROM events_db.events INDEXED BY idx_events_proj_person_ts
                     WHERE project_id = ?1 AND person_id = ?2
                     ORDER BY ts_ms ASC",
                )?;
                for pid in family_set {
                    let mut rows = ev_stmt.query(params![project_id, pid])?;
                    while let Some(r) = rows.next()? {
                        let raw = map_raw_event_row(r)?;
                        if !seen_ids.contains(&raw.id)
                            && props_matches_session_id(&mut codec, &raw.props_blob, &target_sid)
                        {
                            seen_ids.insert(raw.id);
                            matched_rows.push(raw);
                        }
                    }
                }
            } else {
                // Bounded fallback when zero person_ids were linked (e.g. externally seeded DB):
                // seek via covering `idx_events_proj_type_ts` strictly within [start-60s, end+60s].
                let win_from = start_ts_ms.saturating_sub(FALLBACK_EVENTS_WINDOW_PAD_MS);
                let win_to = end_ts_ms.saturating_add(FALLBACK_EVENTS_WINDOW_PAD_MS);
                let event_name_ids: Vec<i64> = {
                    let mut en_stmt =
                        conn.prepare_cached("SELECT id FROM event_names WHERE project_id = ?1")?;
                    let mapped = en_stmt
                        .query_map([project_id], |r| r.get(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                };
                let mut ev_stmt = conn.prepare_cached(
                    "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                            group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                     FROM events_db.events INDEXED BY idx_events_proj_type_ts
                     WHERE project_id = ?1 AND event_name_id = ?2
                       AND ts_ms >= ?3 AND ts_ms <= ?4
                     ORDER BY ts_ms ASC",
                )?;
                for eid in event_name_ids {
                    let mut rows = ev_stmt.query(params![project_id, eid, win_from, win_to])?;
                    while let Some(r) = rows.next()? {
                        let raw = map_raw_event_row(r)?;
                        if !seen_ids.contains(&raw.id)
                            && props_matches_session_id(&mut codec, &raw.props_blob, &target_sid)
                        {
                            seen_ids.insert(raw.id);
                            matched_rows.push(raw);
                        }
                    }
                }
            }

            // Sort strictly chronologically by (ts_ms ASC, seq ASC, uuid ASC) before truncating.
            matched_rows.sort_by(|a, b| {
                a.ts_ms
                    .cmp(&b.ts_ms)
                    .then_with(|| a.seq.cmp(&b.seq))
                    .then_with(|| a.uuid_blob.cmp(&b.uuid_blob))
            });
            matched_rows.truncate(effective_limit);

            let events = hydrate_events(conn, project_id, &matched_rows, &mut merge_resolver)?;
            Ok(Some(events))
        })
    }

    /// Prunes expired `replay_segments` (returning orphaned local `staging:` relative paths),
    /// expired `replay_sessions`, and stale `session_persons` rows (`> 90 days` old) in bounded
    /// batches.
    pub fn prune_expired_replays(
        &self,
        now: DateTime<Utc>,
        batch_size: usize,
    ) -> Result<ReplayPruneStats, StorageError> {
        let effective_batch = batch_size.clamp(1, 50_000) as i64;
        let now_ms = now.timestamp_millis();
        let sp_cutoff_ms = now_ms.saturating_sub(SESSION_PERSONS_RETENTION_DAYS * MILLIS_PER_DAY);
        let mut stats = ReplayPruneStats::default();

        struct ExpiredSegmentVictim {
            project_id: ProjectId,
            session_id: Vec<u8>,
            window_id: Vec<u8>,
            chunk_seq: i64,
            object_key: String,
        }

        // 1. Delete expired replay_segments in bounded chunks (capturing orphaned staging paths).
        loop {
            let chunk_deleted = self.with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let victims: Vec<ExpiredSegmentVictim> = {
                    let mut sel = tx.prepare_cached(
                        "SELECT project_id, session_id, window_id, chunk_seq, object_key
                         FROM replay_segments INDEXED BY idx_replay_segments_expires
                         WHERE expires_at_ms <= ?1
                         LIMIT ?2",
                    )?;
                    let mapped = sel
                        .query_map(params![now_ms, effective_batch], |r| {
                            Ok(ExpiredSegmentVictim {
                                project_id: r.get(0)?,
                                session_id: r.get(1)?,
                                window_id: r.get(2)?,
                                chunk_seq: r.get(3)?,
                                object_key: r.get(4)?,
                            })
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                };
                if victims.is_empty() {
                    tx.commit()?;
                    return Ok((0usize, Vec::new()));
                }
                let mut del = tx.prepare_cached(
                    "DELETE FROM replay_segments
                     WHERE project_id = ?1 AND session_id = ?2
                       AND window_id = ?3 AND chunk_seq = ?4",
                )?;
                let mut staging_paths = Vec::new();
                let mut count = 0usize;
                for v in victims {
                    count += del.execute(params![
                        v.project_id,
                        v.session_id.as_slice(),
                        v.window_id.as_slice(),
                        v.chunk_seq,
                    ])?;
                    if let Some(rel) = v.object_key.strip_prefix(STAGING_KEY_PREFIX) {
                        staging_paths.push(rel.to_owned());
                    }
                }
                drop(del);
                tx.commit()?;
                Ok((count, staging_paths))
            })?;

            stats.segments_deleted += chunk_deleted.0 as u64;
            stats.orphaned_staging_paths.extend(chunk_deleted.1);
            if (chunk_deleted.0 as i64) < effective_batch {
                break;
            }
        }

        // 2. Delete expired replay_sessions in bounded chunks.
        loop {
            let deleted = self.with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let victims: Vec<(ProjectId, Vec<u8>)> = {
                    let mut sel = tx.prepare_cached(
                        "SELECT project_id, session_id
                         FROM replay_sessions INDEXED BY idx_replay_sessions_expires
                         WHERE expires_at_ms <= ?1
                         LIMIT ?2",
                    )?;
                    let mapped = sel
                        .query_map(params![now_ms, effective_batch], |r| {
                            Ok((r.get(0)?, r.get(1)?))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                };
                if victims.is_empty() {
                    tx.commit()?;
                    return Ok(0usize);
                }
                let mut del = tx.prepare_cached(
                    "DELETE FROM replay_sessions WHERE project_id = ?1 AND session_id = ?2",
                )?;
                let mut count = 0usize;
                for (pid, sid) in victims {
                    count += del.execute(params![pid, sid.as_slice()])?;
                }
                drop(del);
                tx.commit()?;
                Ok(count)
            })?;
            stats.sessions_deleted += deleted as u64;
            if (deleted as i64) < effective_batch {
                break;
            }
        }

        // 3. Delete stale session_persons rows older than 90 days in bounded chunks.
        loop {
            let deleted = self.with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let victims: Vec<(ProjectId, String, PersonId)> = {
                    let mut sel = tx.prepare_cached(
                        "SELECT project_id, session_id, person_id
                         FROM session_persons INDEXED BY idx_session_persons_updated
                         WHERE updated_at_ms <= ?1
                         LIMIT ?2",
                    )?;
                    let mapped = sel
                        .query_map(params![sp_cutoff_ms, effective_batch], |r| {
                            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    mapped
                };
                if victims.is_empty() {
                    tx.commit()?;
                    return Ok(0usize);
                }
                let mut del = tx.prepare_cached(
                    "DELETE FROM session_persons
                     WHERE project_id = ?1 AND session_id = ?2 AND person_id = ?3",
                )?;
                let mut count = 0usize;
                for (pid, sid, person_id) in victims {
                    count += del.execute(params![pid, sid.as_str(), person_id])?;
                }
                drop(del);
                tx.commit()?;
                Ok(count)
            })?;
            stats.session_persons_deleted += deleted as u64;
            if (deleted as i64) < effective_batch {
                break;
            }
        }

        Ok(stats)
    }

    /// Estimates active remote object-storage footprint in bytes from SQLite metadata:
    /// active non-expired compacted `replay_segments` bytes plus latest succeeded `backups` sizes
    /// (latest succeeded `core` backup + distinct succeeded `events` day backups).
    pub fn estimate_object_storage_bytes(&self, now_ms: i64) -> Result<u64, StorageError> {
        self.with_reader_snapshot(|conn| {
            let active_replays: i64 = conn.query_row(
                "SELECT COALESCE(SUM(byte_len), 0)
                 FROM replay_segments
                 WHERE expires_at_ms > ?1
                   AND object_key NOT LIKE 'staging:%'",
                [now_ms],
                |r| r.get(0),
            )?;

            // Sum the latest succeeded size per distinct `object_key` across backups (core + events).
            let backup_bytes: i64 = conn.query_row(
                "SELECT COALESCE(SUM(b.size_bytes), 0)
                 FROM backups b
                 WHERE b.status = 'succeeded'
                   AND b.id = (
                       SELECT MAX(b2.id)
                       FROM backups b2
                       WHERE b2.status = 'succeeded'
                         AND b2.object_key = b.object_key
                   )",
                [],
                |r| r.get(0),
            )?;

            Ok((active_replays.max(0) as u64).saturating_add(backup_bytes.max(0) as u64))
        })
    }
}

fn props_matches_session_id(codec: &mut PropsCodec, props_blob: &[u8], target_sid: &str) -> bool {
    let Ok(props) = codec.decompress_to_map(props_blob) else {
        return false;
    };
    let Some(raw) = props.get("$session_id").and_then(Value::as_str) else {
        return false;
    };
    normalize_session_id_str(raw).as_deref() == Some(target_sid)
}
