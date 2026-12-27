//! Synchronous SQLite backup metadata, online `VACUUM INTO`, `.rbin` v1 streaming binary
//! export/decode codec (`RBIN`..`NIBR`), UTC event-day discovery, and staged restore helpers.

use crate::codec::{register_udfs, MAX_PROPS_DECOMPRESSED_BYTES};
use crate::error::StorageError;
use crate::migrations::{migrate_core, migrate_events};
use crate::pool::Storage;
use chrono::{DateTime, Utc};
use crc32fast::Hasher as Crc32Hasher;
use ratata_core::{GroupId, PersonId, ProjectId};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// `.rbin` v1 header magic (`b"RBIN"`).
pub const RBIN_MAGIC: [u8; 4] = *b"RBIN";
/// `.rbin` v1 EOF trailer magic (`b"NIBR"`).
pub const RBIN_TAIL_MAGIC: [u8; 4] = *b"NIBR";
/// `.rbin` format version (`1`).
pub const RBIN_VERSION: u8 = 1;
/// `.rbin` record tag indicating an encoded event row.
pub const RBIN_TAG_EVENT_ROW: u8 = 0x01;
/// `.rbin` record tag indicating the EOF trailer.
pub const RBIN_TAG_EOF: u8 = 0xFF;
/// Maximum permitted `uuid` BLOB length in `.rbin` v1 (`64` bytes; normally `16`).
pub const RBIN_MAX_UUID_LEN: usize = 64;
/// Maximum permitted `props_zstd` BLOB length in `.rbin` v1 (`4 MiB`).
pub const RBIN_MAX_PROPS_LEN: usize = MAX_PROPS_DECOMPRESSED_BYTES;
/// Transaction batch size when importing `.rbin` rows into a staged `events.db`.
pub const RESTORE_IMPORT_BATCH_SIZE: usize = 10_000;

const MILLIS_PER_DAY: i64 = 86_400_000;
const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Backup artifact kind stored in `core.db.backups.backup_type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupType {
    Core,
    Events,
}

impl BackupType {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Core => "core",
            Self::Events => "events",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StorageError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "core" => Ok(Self::Core),
            "events" => Ok(Self::Events),
            other => Err(StorageError::InvalidInput(format!(
                "invalid backup_type '{other}' (expected 'core' or 'events')"
            ))),
        }
    }
}

/// Lifecycle state stored in `core.db.backups.status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupStatus {
    Running,
    Succeeded,
    Failed,
}

impl BackupStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, StorageError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "running" => Ok(Self::Running),
            "succeeded" => Ok(Self::Succeeded),
            "failed" => Ok(Self::Failed),
            other => Err(StorageError::InvalidInput(format!(
                "invalid backup status '{other}'"
            ))),
        }
    }
}

/// Row from `core.db.backups`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupRecord {
    pub id: i64,
    pub backup_type: BackupType,
    pub object_key: String,
    pub size_bytes: u64,
    pub status: BackupStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
}

/// Summary exposed by `GET /api/admin/health` and MCP `get_server_health`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackupHealthSummary {
    pub total_count: u64,
    pub succeeded_count: u64,
    pub failed_count: u64,
    pub total_succeeded_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_core_backup: Option<BackupRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_events_backup: Option<BackupRecord>,
}

/// Complete 13-column `events.db.events` row serialized inside `.rbin` v1 streams.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RbinEventRow {
    pub id: i64,
    pub project_id: ProjectId,
    pub uuid: Vec<u8>,
    pub event_name_id: i64,
    pub person_id: PersonId,
    pub ts_ms: i64,
    pub seq: i64,
    pub group_ids: [Option<GroupId>; 5],
    pub props_zstd: Vec<u8>,
}

/// Integrity summary returned upon finishing `.rbin` v1 encoding or decoding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RbinSummary {
    pub day_epoch: i64,
    pub row_count: u64,
    pub crc32: u32,
}

/// Summary returned by [`import_rbin_stream_into_events_db`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RbinRestoreStats {
    pub day_epoch: i64,
    pub rows_decoded: u64,
    pub rows_inserted: u64,
    pub rows_deduplicated: u64,
    pub crc32: u32,
}

/// Streaming `.rbin` v1 binary encoder (`RBIN` header -> `0x01` rows -> `0xFF` EOF + CRC-32 + `NIBR`).
pub struct RbinEncoder<W: Write> {
    writer: W,
    hasher: Crc32Hasher,
    day_epoch: i64,
    row_count: u64,
}

impl<W: Write> RbinEncoder<W> {
    /// Writes the 16-byte `.rbin` v1 header and initializes incremental IEEE CRC-32 hashing.
    pub fn new(mut writer: W, day_epoch: i64) -> Result<Self, StorageError> {
        let mut header = [0u8; 16];
        header[0..4].copy_from_slice(&RBIN_MAGIC);
        header[4] = RBIN_VERSION;
        header[5] = 0; // flags
        header[6..8].copy_from_slice(&0u16.to_le_bytes()); // reserved
        header[8..16].copy_from_slice(&day_epoch.to_le_bytes());

        writer.write_all(&header)?;
        let mut hasher = Crc32Hasher::new();
        hasher.update(&header);

        Ok(Self {
            writer,
            hasher,
            day_epoch,
            row_count: 0,
        })
    }

    fn write_hashed(&mut self, bytes: &[u8]) -> Result<(), StorageError> {
        self.writer.write_all(bytes)?;
        self.hasher.update(bytes);
        Ok(())
    }

    /// Encodes a single 13-column [`RbinEventRow`] directly into the underlying stream.
    pub fn write_row(&mut self, row: &RbinEventRow) -> Result<(), StorageError> {
        if row.uuid.len() > RBIN_MAX_UUID_LEN {
            return Err(StorageError::Codec(format!(
                "rbin uuid length {} exceeds max {RBIN_MAX_UUID_LEN}",
                row.uuid.len()
            )));
        }
        if row.props_zstd.len() > RBIN_MAX_PROPS_LEN {
            return Err(StorageError::Codec(format!(
                "rbin props_zstd length {} exceeds max {RBIN_MAX_PROPS_LEN}",
                row.props_zstd.len()
            )));
        }

        let mut group_mask = 0u8;
        for (idx, gid) in row.group_ids.iter().enumerate() {
            if gid.is_some() {
                group_mask |= 1u8 << idx;
            }
        }

        let mut fixed_head = [0u8; 18];
        fixed_head[0] = RBIN_TAG_EVENT_ROW;
        fixed_head[1..9].copy_from_slice(&row.id.to_le_bytes());
        fixed_head[9..17].copy_from_slice(&row.project_id.to_le_bytes());
        fixed_head[17] = row.uuid.len() as u8;
        self.write_hashed(&fixed_head)?;
        self.write_hashed(&row.uuid)?;

        let mut mid = [0u8; 33];
        mid[0..8].copy_from_slice(&row.event_name_id.to_le_bytes());
        mid[8..16].copy_from_slice(&row.person_id.to_le_bytes());
        mid[16..24].copy_from_slice(&row.ts_ms.to_le_bytes());
        mid[24..32].copy_from_slice(&row.seq.to_le_bytes());
        mid[32] = group_mask;
        self.write_hashed(&mid)?;

        for gid in row.group_ids.into_iter().flatten() {
            self.write_hashed(&gid.to_le_bytes())?;
        }

        let props_len = row.props_zstd.len() as u32;
        self.write_hashed(&props_len.to_le_bytes())?;
        self.write_hashed(&row.props_zstd)?;

        self.row_count = self.row_count.saturating_add(1);
        Ok(())
    }

    /// Writes the 17-byte `0xFF` EOF trailer (`row_count`, IEEE `CRC-32`, `NIBR`), flushes, and
    /// returns the inner writer alongside [`RbinSummary`].
    pub fn finish(mut self) -> Result<(W, RbinSummary), StorageError> {
        let crc32 = self.hasher.finalize();
        let mut trailer = [0u8; 17];
        trailer[0] = RBIN_TAG_EOF;
        trailer[1..9].copy_from_slice(&self.row_count.to_le_bytes());
        trailer[9..13].copy_from_slice(&crc32.to_le_bytes());
        trailer[13..17].copy_from_slice(&RBIN_TAIL_MAGIC);

        self.writer.write_all(&trailer)?;
        self.writer.flush()?;

        Ok((
            self.writer,
            RbinSummary {
                day_epoch: self.day_epoch,
                row_count: self.row_count,
                crc32,
            },
        ))
    }
}

/// Streaming `.rbin` v1 binary decoder verifying magic, version, flags, `group_mask`, row count,
/// incremental IEEE CRC-32, tail magic `NIBR`, and zero trailing bytes.
pub struct RbinDecoder<R: Read> {
    reader: R,
    hasher: Crc32Hasher,
    day_epoch: i64,
    rows_seen: u64,
    finished: Option<RbinSummary>,
}

impl<R: Read> RbinDecoder<R> {
    /// Reads and validates the 16-byte `.rbin` v1 header.
    pub fn new(mut reader: R) -> Result<Self, StorageError> {
        let mut header = [0u8; 16];
        reader
            .read_exact(&mut header)
            .map_err(|e| StorageError::Codec(format!("truncated rbin header: {e}")))?;

        if header[0..4] != RBIN_MAGIC {
            return Err(StorageError::Codec("invalid rbin header magic".to_owned()));
        }
        if header[4] != RBIN_VERSION {
            return Err(StorageError::Codec(format!(
                "unsupported rbin version {}",
                header[4]
            )));
        }
        if header[5] != 0 || header[6..8] != [0, 0] {
            return Err(StorageError::Codec(
                "non-zero reserved flags/bytes in rbin header".to_owned(),
            ));
        }
        let day_epoch = i64::from_le_bytes(header[8..16].try_into().expect("8-byte day_epoch"));
        let mut hasher = Crc32Hasher::new();
        hasher.update(&header);

        Ok(Self {
            reader,
            hasher,
            day_epoch,
            rows_seen: 0,
            finished: None,
        })
    }

    /// Returns the UTC day epoch stored in the `.rbin` header.
    pub fn day_epoch(&self) -> i64 {
        self.day_epoch
    }

    /// Returns the verified [`RbinSummary`] once EOF (`Ok(None)`) has been reached.
    pub fn summary(&self) -> Option<RbinSummary> {
        self.finished
    }

    fn read_hashed_exact(&mut self, buf: &mut [u8]) -> Result<(), StorageError> {
        self.reader
            .read_exact(buf)
            .map_err(|e| StorageError::Codec(format!("truncated rbin record: {e}")))?;
        self.hasher.update(buf);
        Ok(())
    }

    /// Decodes the next [`RbinEventRow`], or verifies the EOF trailer and returns `Ok(None)`.
    pub fn next_row(&mut self) -> Result<Option<RbinEventRow>, StorageError> {
        if self.finished.is_some() {
            return Ok(None);
        }

        let mut tag = [0u8; 1];
        self.reader
            .read_exact(&mut tag)
            .map_err(|e| StorageError::Codec(format!("unexpected EOF before rbin trailer: {e}")))?;

        match tag[0] {
            RBIN_TAG_EVENT_ROW => {
                self.hasher.update(&tag);
                let mut fixed_head = [0u8; 17];
                self.read_hashed_exact(&mut fixed_head)?;
                let id = i64::from_le_bytes(fixed_head[0..8].try_into().expect("id"));
                let project_id =
                    i64::from_le_bytes(fixed_head[8..16].try_into().expect("project_id"));
                let uuid_len = usize::from(fixed_head[16]);
                if uuid_len > RBIN_MAX_UUID_LEN {
                    return Err(StorageError::Codec(format!(
                        "rbin uuid_len {uuid_len} exceeds max {RBIN_MAX_UUID_LEN}"
                    )));
                }
                let mut uuid = vec![0u8; uuid_len];
                self.read_hashed_exact(&mut uuid)?;

                let mut mid = [0u8; 33];
                self.read_hashed_exact(&mut mid)?;
                let event_name_id =
                    i64::from_le_bytes(mid[0..8].try_into().expect("event_name_id"));
                let person_id = i64::from_le_bytes(mid[8..16].try_into().expect("person_id"));
                let ts_ms = i64::from_le_bytes(mid[16..24].try_into().expect("ts_ms"));
                let seq = i64::from_le_bytes(mid[24..32].try_into().expect("seq"));
                let group_mask = mid[32];
                if (group_mask & 0b1110_0000) != 0 {
                    return Err(StorageError::Codec(format!(
                        "rbin reserved group_mask bits set: 0x{group_mask:02x}"
                    )));
                }

                let mut group_ids = [None; 5];
                for (idx, slot) in group_ids.iter_mut().enumerate() {
                    if (group_mask & (1u8 << idx)) != 0 {
                        let mut gbuf = [0u8; 8];
                        self.read_hashed_exact(&mut gbuf)?;
                        *slot = Some(i64::from_le_bytes(gbuf));
                    }
                }

                let mut plen_buf = [0u8; 4];
                self.read_hashed_exact(&mut plen_buf)?;
                let props_len = u32::from_le_bytes(plen_buf) as usize;
                if props_len > RBIN_MAX_PROPS_LEN {
                    return Err(StorageError::Codec(format!(
                        "rbin props_zstd_len {props_len} exceeds max {RBIN_MAX_PROPS_LEN}"
                    )));
                }
                let mut props_zstd = vec![0u8; props_len];
                self.read_hashed_exact(&mut props_zstd)?;

                self.rows_seen = self.rows_seen.saturating_add(1);
                Ok(Some(RbinEventRow {
                    id,
                    project_id,
                    uuid,
                    event_name_id,
                    person_id,
                    ts_ms,
                    seq,
                    group_ids,
                    props_zstd,
                }))
            }
            RBIN_TAG_EOF => {
                let mut tail = [0u8; 16];
                self.reader
                    .read_exact(&mut tail)
                    .map_err(|e| StorageError::Codec(format!("truncated rbin EOF trailer: {e}")))?;

                let expected_rows = u64::from_le_bytes(tail[0..8].try_into().expect("row_count"));
                let expected_crc = u32::from_le_bytes(tail[8..12].try_into().expect("crc32"));
                if tail[12..16] != RBIN_TAIL_MAGIC {
                    return Err(StorageError::Codec("invalid rbin tail magic".to_owned()));
                }
                if expected_rows != self.rows_seen {
                    return Err(StorageError::Codec(format!(
                        "rbin row_count mismatch: header/trailer={expected_rows}, decoded={}",
                        self.rows_seen
                    )));
                }
                let actual_crc = self.hasher.clone().finalize();
                if expected_crc != actual_crc {
                    return Err(StorageError::Codec(format!(
                        "rbin CRC-32 mismatch: expected 0x{expected_crc:08x}, actual 0x{actual_crc:08x}"
                    )));
                }

                // Strictly reject trailing bytes past the NIBR trailer.
                let mut extra = [0u8; 1];
                let n = self.reader.read(&mut extra)?;
                if n != 0 {
                    return Err(StorageError::Codec(
                        "unexpected trailing bytes after rbin EOF trailer".to_owned(),
                    ));
                }

                let summary = RbinSummary {
                    day_epoch: self.day_epoch,
                    row_count: self.rows_seen,
                    crc32: actual_crc,
                };
                self.finished = Some(summary);
                Ok(None)
            }
            other => Err(StorageError::Codec(format!(
                "unknown rbin record tag 0x{other:02x}"
            ))),
        }
    }
}

/// Convenience helper streaming all rows of an `.rbin` v1 stream through `on_row`, returning the
/// verified [`RbinSummary`].
pub fn decode_rbin_stream<R, F>(reader: R, mut on_row: F) -> Result<RbinSummary, StorageError>
where
    R: Read,
    F: FnMut(RbinEventRow) -> Result<(), StorageError>,
{
    let mut decoder = RbinDecoder::new(reader)?;
    while let Some(row) = decoder.next_row()? {
        on_row(row)?;
    }
    decoder
        .summary()
        .ok_or_else(|| StorageError::Codec("rbin stream ended without summary".to_owned()))
}

fn map_backup_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<BackupRecord> {
    let type_str: String = r.get(1)?;
    let status_str: String = r.get(4)?;
    let started_ms: i64 = r.get(6)?;
    let finished_ms: Option<i64> = r.get(7)?;
    let backup_type = BackupType::parse(&type_str).unwrap_or(BackupType::Core);
    let status = BackupStatus::parse(&status_str).unwrap_or(BackupStatus::Failed);
    Ok(BackupRecord {
        id: r.get(0)?,
        backup_type,
        object_key: r.get(2)?,
        size_bytes: r.get::<_, i64>(3)?.max(0) as u64,
        status,
        error_message: r.get(5)?,
        started_at: DateTime::from_timestamp_millis(started_ms).unwrap_or(DateTime::UNIX_EPOCH),
        finished_at: finished_ms
            .map(|ms| DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)),
    })
}

impl Storage {
    /// Records the start (`status = 'running'`) of a backup job in `core.db.backups`.
    pub fn record_backup_started(
        &self,
        backup_type: BackupType,
        object_key: &str,
        now: DateTime<Utc>,
    ) -> Result<BackupRecord, StorageError> {
        if object_key.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "backup object_key must not be empty".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let id: i64 = conn.query_row(
                "INSERT INTO backups (backup_type, object_key, size_bytes, status, started_at_ms)
                 VALUES (?1, ?2, 0, 'running', ?3)
                 RETURNING id",
                params![backup_type.as_str(), object_key, now_ms],
                |r| r.get(0),
            )?;
            let rec = conn.query_row(
                "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                        started_at_ms, finished_at_ms
                 FROM backups WHERE id = ?1",
                [id],
                map_backup_row,
            )?;
            Ok(rec)
        })
    }

    /// Updates a `backups` row upon completion (`succeeded` or `failed`).
    pub fn record_backup_finished(
        &self,
        id: i64,
        status: BackupStatus,
        size_bytes: u64,
        error_message: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<BackupRecord, StorageError> {
        let now_ms = now.timestamp_millis();
        let size_i64 = i64::try_from(size_bytes).unwrap_or(i64::MAX);
        self.with_core_writer(|conn| {
            let changed = conn.execute(
                "UPDATE backups
                 SET status = ?2, size_bytes = ?3, error_message = ?4, finished_at_ms = ?5
                 WHERE id = ?1",
                params![id, status.as_str(), size_i64, error_message, now_ms],
            )?;
            if changed == 0 {
                return Err(StorageError::NotFound(format!("backup {id} not found")));
            }
            let rec = conn.query_row(
                "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                        started_at_ms, finished_at_ms
                 FROM backups WHERE id = ?1",
                [id],
                map_backup_row,
            )?;
            Ok(rec)
        })
    }

    /// Marks any leftover `status = 'running'` rows in `core.db.backups` (e.g., after a `SIGKILL`
    /// crash) as `status = 'failed'` on server startup.
    ///
    /// Returns the number of reconciled rows.
    pub fn reconcile_orphaned_running_backups(
        &self,
        now: DateTime<Utc>,
    ) -> Result<usize, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let changed = conn.execute(
                "UPDATE backups
                 SET status = 'failed',
                     error_message = 'interrupted by server restart',
                     finished_at_ms = ?1
                 WHERE status = 'running'",
                [now_ms],
            )?;
            Ok(changed)
        })
    }

    /// Lists recorded backup runs ordered newest-first (`started_at_ms DESC, id DESC`).
    pub fn list_backups(
        &self,
        backup_type: Option<BackupType>,
        limit: usize,
    ) -> Result<Vec<BackupRecord>, StorageError> {
        let effective_limit = limit.clamp(1, 500) as i64;
        self.with_reader_snapshot(|conn| match backup_type {
            Some(bt) => {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                            started_at_ms, finished_at_ms
                     FROM backups
                     WHERE backup_type = ?1
                     ORDER BY started_at_ms DESC, id DESC
                     LIMIT ?2",
                )?;
                let rows = stmt
                    .query_map(params![bt.as_str(), effective_limit], map_backup_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
            None => {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                            started_at_ms, finished_at_ms
                     FROM backups
                     ORDER BY started_at_ms DESC, id DESC
                     LIMIT ?1",
                )?;
                let rows = stmt
                    .query_map(params![effective_limit], map_backup_row)?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            }
        })
    }

    /// Computes aggregate backup health & latest `core`/`events` records in a single snapshot.
    pub fn backup_health_summary(&self) -> Result<BackupHealthSummary, StorageError> {
        self.with_reader_snapshot(|conn| {
            let (total_count, succeeded_count, failed_count): (i64, i64, i64) = conn.query_row(
                "SELECT
                     COUNT(*),
                     COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0),
                     COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0)
                 FROM backups",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;

            let total_succeeded_bytes: i64 = conn.query_row(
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

            let last_core_backup = conn
                .prepare_cached(
                    "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                            started_at_ms, finished_at_ms
                     FROM backups
                     WHERE backup_type = 'core'
                     ORDER BY started_at_ms DESC, id DESC
                     LIMIT 1",
                )?
                .query_row([], map_backup_row)
                .optional()?;

            let last_events_backup = conn
                .prepare_cached(
                    "SELECT id, backup_type, object_key, size_bytes, status, error_message,
                            started_at_ms, finished_at_ms
                     FROM backups
                     WHERE backup_type = 'events'
                     ORDER BY started_at_ms DESC, id DESC
                     LIMIT 1",
                )?
                .query_row([], map_backup_row)
                .optional()?;

            Ok(BackupHealthSummary {
                total_count: total_count.max(0) as u64,
                succeeded_count: succeeded_count.max(0) as u64,
                failed_count: failed_count.max(0) as u64,
                total_succeeded_bytes: total_succeeded_bytes.max(0) as u64,
                last_core_backup,
                last_events_backup,
            })
        })
    }

    /// Returns the set of `object_key`s for all `events` backups with `status = 'succeeded'`.
    pub fn list_succeeded_event_backup_keys(&self) -> Result<HashSet<String>, StorageError> {
        self.with_reader_snapshot(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT DISTINCT object_key
                 FROM backups
                 WHERE backup_type = 'events' AND status = 'succeeded'",
            )?;
            let keys = stmt
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<HashSet<_>, _>>()?;
            Ok(keys)
        })
    }

    /// Runs an online, defragmented `VACUUM INTO` snapshot of `core.db` using a dedicated
    /// short-lived connection so `core_writer` stays 100% unblocked for live ingestion and writes.
    pub fn vacuum_core_into(&self, dest_path: &Path) -> Result<(), StorageError> {
        if self.is_readonly() {
            return Err(StorageError::InvalidInput(
                "cannot run vacuum_core_into on a read-only storage handle".to_owned(),
            ));
        }
        let dest_str = dest_path.to_str().ok_or_else(|| {
            StorageError::InvalidInput("VACUUM INTO destination path is not valid UTF-8".to_owned())
        })?;
        if dest_path.exists() {
            std::fs::remove_file(dest_path)?;
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(self.core_db_path(), flags)?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA mmap_size = 0;
             PRAGMA temp_store = FILE;
             PRAGMA cache_size = -2048;",
        )?;
        conn.execute("VACUUM INTO ?1", [dest_str])?;
        Ok(())
    }

    /// Discovers all sorted UTC `day_epoch`s (`ts_ms.div_euclid(86_400_000)`) that contain at
    /// least one row in `events.db.events`, using O(log N) loose-index-scan jumps on
    /// `idx_events_proj_type_ts`.
    pub fn discover_event_day_epochs(&self) -> Result<Vec<i64>, StorageError> {
        self.with_cross_db_reader_snapshot(|conn| {
            let event_names: Vec<(ProjectId, i64)> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT project_id, id FROM event_names ORDER BY project_id ASC, id ASC",
                )?;
                let mapped = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                mapped
            };

            let mut next_ts_stmt = conn.prepare_cached(
                "SELECT ts_ms
                 FROM events_db.events INDEXED BY idx_events_proj_type_ts
                 WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms >= ?3
                 ORDER BY ts_ms ASC
                 LIMIT 1",
            )?;

            let mut days: BTreeSet<i64> = BTreeSet::new();
            for (project_id, event_name_id) in event_names {
                let mut cursor_ts = i64::MIN;
                while let Some(found_ts) = next_ts_stmt
                    .query_row(params![project_id, event_name_id, cursor_ts], |r| {
                        r.get::<_, i64>(0)
                    })
                    .optional()?
                {
                    let day_epoch = found_ts.div_euclid(MILLIS_PER_DAY);
                    days.insert(day_epoch);
                    let Some(next_day_start) = day_epoch
                        .checked_add(1)
                        .and_then(|d| d.checked_mul(MILLIS_PER_DAY))
                    else {
                        break;
                    };
                    cursor_ts = next_day_start;
                }
            }

            Ok(days.into_iter().collect())
        })
    }

    /// Streams every `events.db.events` row for UTC `day_epoch` directly into `writer` using the
    /// `.rbin` v1 binary format inside a lock-free pinned WAL snapshot (`with_cross_db_reader_snapshot`)
    /// and strictly via `INDEXED BY idx_events_proj_type_ts`.
    ///
    /// Returns the exact number of exported event rows.
    pub fn export_events_day_to_rbin<W: Write>(
        &self,
        day_epoch: i64,
        writer: &mut W,
    ) -> Result<u64, StorageError> {
        let day_start_ms = day_epoch.checked_mul(MILLIS_PER_DAY).ok_or_else(|| {
            StorageError::InvalidInput(format!("day_epoch {day_epoch} overflows i64"))
        })?;
        let day_end_ms = day_start_ms.saturating_add(MILLIS_PER_DAY - 1);

        self.with_cross_db_reader_snapshot(|conn| {
            let event_names: Vec<(ProjectId, i64)> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT project_id, id FROM event_names ORDER BY project_id ASC, id ASC",
                )?;
                let mapped = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                mapped
            };

            let mut encoder = RbinEncoder::new(writer, day_epoch)?;
            let mut ev_stmt = conn.prepare_cached(
                "SELECT id, project_id, uuid, event_name_id, person_id, ts_ms, seq,
                        group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 FROM events_db.events INDEXED BY idx_events_proj_type_ts
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4
                 ORDER BY ts_ms ASC",
            )?;

            for (project_id, event_name_id) in event_names {
                let mut rows =
                    ev_stmt.query(params![project_id, event_name_id, day_start_ms, day_end_ms])?;
                while let Some(r) = rows.next()? {
                    let row = RbinEventRow {
                        id: r.get(0)?,
                        project_id: r.get(1)?,
                        uuid: r.get(2)?,
                        event_name_id: r.get(3)?,
                        person_id: r.get(4)?,
                        ts_ms: r.get(5)?,
                        seq: r.get(6)?,
                        group_ids: [r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?, r.get(11)?],
                        props_zstd: r.get(12)?,
                    };
                    encoder.write_row(&row)?;
                }
            }

            let (_w, summary) = encoder.finish()?;
            Ok(summary.row_count)
        })
    }
}

/// Removes `-wal` and `-shm` sidecar files alongside `db_path` if present (ignoring `NotFound`).
pub fn remove_sqlite_sidecars(db_path: &Path) -> Result<(), StorageError> {
    for suffix in ["-wal", "-shm"] {
        let sidecar = append_suffix(db_path, suffix);
        match std::fs::remove_file(&sidecar) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(StorageError::Io(e)),
        }
    }
    Ok(())
}

/// Verifies a decompressed staged `core.db` file (`SQLite format 3\0` header + `PRAGMA quick_check`),
/// applies idempotent `migrate_core`, runs `ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);`, and cleans
/// up `-wal`/`-shm` sidecars prior to atomic rename.
pub fn verify_and_prepare_restored_core_db(staged_core_path: &Path) -> Result<(), StorageError> {
    // 1. Validate SQLite file header magic before letting SQLite open it.
    {
        let mut f = std::fs::File::open(staged_core_path)?;
        let mut magic = [0u8; 16];
        f.read_exact(&mut magic).map_err(|_| {
            StorageError::Codec("restored core.db is truncated or empty".to_owned())
        })?;
        if &magic != SQLITE_HEADER_MAGIC {
            return Err(StorageError::Codec(
                "restored core.db does not have valid SQLite header magic".to_owned(),
            ));
        }
    }

    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(staged_core_path, flags)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = -4096;
         PRAGMA foreign_keys = ON;",
    )?;

    // 2. Verify PRAGMA quick_check returns strictly "ok".
    let mut qc_stmt = conn.prepare("PRAGMA quick_check")?;
    let qc_rows: Vec<String> = qc_stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    if qc_rows.is_empty() || qc_rows.iter().any(|row| !row.eq_ignore_ascii_case("ok")) {
        return Err(StorageError::Codec(format!(
            "restored core.db failed PRAGMA quick_check: {}",
            qc_rows.join("; ")
        )));
    }
    drop(qc_stmt);

    // 3. Apply idempotent migrations and normalize WAL/stats cleanly.
    migrate_core(&mut conn)?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         ANALYZE;
         PRAGMA wal_checkpoint(TRUNCATE);",
    )?;
    drop(conn);
    remove_sqlite_sidecars(staged_core_path)?;
    Ok(())
}

/// Reconciles `core.db.backups` metadata inside a staged restored `core.db` snapshot prior to
/// atomic swap so restored databases NEVER retain phantom `status = 'running'` rows captured
/// during online `VACUUM INTO` and accurately reflect both the restored core backup and all
/// restored event `.rbin.zst` backups.
pub fn reconcile_restored_backup_metadata(
    core_db_path: &Path,
    restored_core_key: &str,
    core_compressed_bytes: u64,
    restored_event_backups: &[(String, u64)],
    now: DateTime<Utc>,
) -> Result<(), StorageError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(core_db_path, flags)?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = -2048;
         PRAGMA foreign_keys = ON;",
    )?;

    let now_ms = now.timestamp_millis();
    let core_size_i64 = i64::try_from(core_compressed_bytes).unwrap_or(i64::MAX);

    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;

    // 1. Transition any captured `'running'` row for `restored_core_key` to `'succeeded'` with
    //    its exact compressed byte size. If none existed (e.g., externally generated snapshot),
    //    ensure a `'succeeded'` record exists for `restored_core_key`.
    let updated_core = tx.execute(
        "UPDATE backups
         SET status = 'succeeded',
             size_bytes = ?2,
             error_message = NULL,
             finished_at_ms = ?3
         WHERE backup_type = 'core'
           AND object_key = ?1
           AND status = 'running'",
        params![restored_core_key, core_size_i64, now_ms],
    )?;

    if updated_core == 0 {
        let already_succeeded = tx
            .query_row(
                "SELECT 1 FROM backups
                 WHERE backup_type = 'core'
                   AND object_key = ?1
                   AND status = 'succeeded'
                 LIMIT 1",
                [restored_core_key],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .is_some();
        if !already_succeeded {
            tx.execute(
                "INSERT INTO backups (
                     backup_type, object_key, size_bytes, status, error_message,
                     started_at_ms, finished_at_ms
                 ) VALUES ('core', ?1, ?2, 'succeeded', NULL, ?3, ?3)",
                params![restored_core_key, core_size_i64, now_ms],
            )?;
        }
    }

    // 2. Mark any OTHER remaining `'running'` rows (from interrupted prior runs) as `'failed'`.
    tx.execute(
        "UPDATE backups
         SET status = 'failed',
             error_message = 'interrupted prior to backup snapshot',
             finished_at_ms = ?1
         WHERE status = 'running'",
        [now_ms],
    )?;

    // 3. Ensure every restored event backup has a `'succeeded'` record in `backups` (since
    //    `backup_core_date` snapshots `core.db` before `backup_events_day` uploads today's `.rbin.zst`).
    {
        let mut exists_stmt = tx.prepare(
            "SELECT 1 FROM backups
             WHERE backup_type = 'events'
               AND object_key = ?1
               AND status = 'succeeded'
             LIMIT 1",
        )?;
        let mut insert_stmt = tx.prepare(
            "INSERT INTO backups (
                 backup_type, object_key, size_bytes, status, error_message,
                 started_at_ms, finished_at_ms
             ) VALUES ('events', ?1, ?2, 'succeeded', NULL, ?3, ?3)",
        )?;
        for (event_key, event_compressed_bytes) in restored_event_backups {
            let exists = exists_stmt
                .query_row([event_key.as_str()], |r| r.get::<_, i64>(0))
                .optional()?
                .is_some();
            if !exists {
                let ev_size_i64 = i64::try_from(*event_compressed_bytes).unwrap_or(i64::MAX);
                insert_stmt.execute(params![event_key.as_str(), ev_size_i64, now_ms])?;
            }
        }
    }

    tx.commit()?;
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
    drop(conn);
    remove_sqlite_sidecars(core_db_path)?;
    Ok(())
}

/// Creates and initializes a staged `events.db` for backup restoration, strictly applying
/// `PRAGMA page_size = 4096; PRAGMA auto_vacuum = INCREMENTAL;` BEFORE `migrate_events`.
pub fn open_staged_events_db_for_restore(
    staged_events_path: &Path,
) -> Result<Connection, StorageError> {
    if staged_events_path.exists() {
        std::fs::remove_file(staged_events_path)?;
    }
    remove_sqlite_sidecars(staged_events_path)?;

    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(staged_events_path, flags)?;

    // CRITICAL: page_size and auto_vacuum = INCREMENTAL MUST run strictly BEFORE migrate_events!
    conn.execute_batch(
        "PRAGMA page_size = 4096;
         PRAGMA auto_vacuum = INCREMENTAL;",
    )?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = -16384;
         PRAGMA busy_timeout = 5000;",
    )?;
    register_udfs(&conn)?;
    migrate_events(&mut conn)?;

    let auto_vac: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
    if auto_vac != 2 {
        return Err(StorageError::Internal(format!(
            "staged events.db expected PRAGMA auto_vacuum == 2 (INCREMENTAL), got {auto_vac}"
        )));
    }

    Ok(conn)
}

/// Streams a verified `.rbin` v1 stream into a staged `events.db` connection in `10,000`-row
/// `BEGIN IMMEDIATE` transactions with exact `event_dedup` parity.
pub fn import_rbin_stream_into_events_db<R: Read>(
    events_conn: &mut Connection,
    reader: R,
) -> Result<RbinRestoreStats, StorageError> {
    let mut decoder = RbinDecoder::new(reader)?;
    let mut batch: Vec<RbinEventRow> = Vec::with_capacity(RESTORE_IMPORT_BATCH_SIZE.min(1024));
    let mut rows_inserted = 0u64;
    let mut rows_deduplicated = 0u64;

    while let Some(row) = decoder.next_row()? {
        batch.push(row);
        if batch.len() >= RESTORE_IMPORT_BATCH_SIZE {
            let (ins, dedup) = flush_restore_events_batch(events_conn, &batch)?;
            rows_inserted += ins;
            rows_deduplicated += dedup;
            batch.clear();
        }
    }
    if !batch.is_empty() {
        let (ins, dedup) = flush_restore_events_batch(events_conn, &batch)?;
        rows_inserted += ins;
        rows_deduplicated += dedup;
        batch.clear();
    }

    let summary = decoder
        .summary()
        .ok_or_else(|| StorageError::Codec("rbin stream ended without EOF trailer".to_owned()))?;
    Ok(RbinRestoreStats {
        day_epoch: summary.day_epoch,
        rows_decoded: summary.row_count,
        rows_inserted,
        rows_deduplicated,
        crc32: summary.crc32,
    })
}

fn flush_restore_events_batch(
    conn: &mut Connection,
    batch: &[RbinEventRow],
) -> Result<(u64, u64), StorageError> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut dedup_stmt =
        tx.prepare_cached("INSERT OR IGNORE INTO event_dedup (project_id, uuid) VALUES (?1, ?2)")?;
    let mut ev_stmt = tx.prepare_cached(
        "INSERT OR IGNORE INTO events (
             id, project_id, uuid, event_name_id, person_id, ts_ms, seq,
             group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
    )?;

    let mut inserted = 0u64;
    let mut deduplicated = 0u64;
    for row in batch {
        let changed = dedup_stmt.execute(params![row.project_id, row.uuid.as_slice()])?;
        if changed == 0 {
            deduplicated += 1;
            continue;
        }
        ev_stmt.execute(params![
            row.id,
            row.project_id,
            row.uuid.as_slice(),
            row.event_name_id,
            row.person_id,
            row.ts_ms,
            row.seq,
            row.group_ids[0],
            row.group_ids[1],
            row.group_ids[2],
            row.group_ids[3],
            row.group_ids[4],
            row.props_zstd.as_slice(),
        ])?;
        inserted += 1;
    }

    drop(dedup_stmt);
    drop(ev_stmt);
    tx.commit()?;
    Ok((inserted, deduplicated))
}

/// Runs `ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);`, closes `conn`, and removes `-wal`/`-shm`
/// sidecars so the staged DB file can be atomically renamed into place.
pub fn finalize_staged_restore_db(conn: Connection, db_path: &Path) -> Result<(), StorageError> {
    conn.execute_batch("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);")?;
    drop(conn);
    remove_sqlite_sidecars(db_path)?;
    Ok(())
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}
