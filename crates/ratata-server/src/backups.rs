//! Automated online SQLite-to-Tigris backups (`core.db` via `VACUUM INTO` -> standard Zstd,
//! `events.db` zero-extra-disk streaming `.rbin.zst` with adaptive single-PUT / S3 Multipart
//! Upload) and full disaster-recovery restore (`Feature #19`).

use crate::compression::ZSTD_WINDOW_LOG_MAX;
use crate::error::ApiError;
use bytes::Bytes;
use chrono::{NaiveDate, Utc};
use clap::ValueEnum;
use futures_util::StreamExt;
use ratata_s3::{BlobStoreError, ByteStream, CompletedPart, DynBlobStore};
use ratata_storage::{
    day_str_from_epoch, finalize_staged_restore_db, import_rbin_stream_into_events_db,
    open_staged_events_db_for_restore, reconcile_restored_backup_metadata, remove_sqlite_sidecars,
    verify_and_prepare_restored_core_db, BackupRecord, BackupStatus, BackupType, Storage,
    StorageConfig,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;
use tokio::sync::{mpsc, Mutex, OwnedMutexGuard};
use ulid::Ulid;

/// Adaptive single-PUT vs S3 Multipart Upload threshold (`8 MiB`, matching S3's `>= 5 MiB`
/// minimum non-final part size with comfortable margin).
pub const EVENTS_SINGLE_PUT_THRESHOLD: usize = 8 * 1024 * 1024;

/// Streaming buffer chunk size (`64 KiB`) used for Zstd compression, channel emission, and restore.
const STREAM_IO_BUF_BYTES: usize = 64 * 1024;

/// Bounded async channel depth (`8 × 64 KiB = 512 KiB` peak in-flight channel RAM).
const STREAM_CHANNEL_CAPACITY: usize = 8;

/// Standard Zstd compression level (`3`, RFC 8878 standard frame — NO custom dictionary).
const BACKUP_ZSTD_LEVEL: i32 = 3;

const MILLIS_PER_DAY: i64 = 86_400_000;
const ZSTD_CONTENT_TYPE: &str = "application/zstd";

/// Target scope for manual or scheduled backups (`all`, `core`, or `events`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupScope {
    #[default]
    All,
    Core,
    Events,
}

impl BackupScope {
    pub fn includes_core(self) -> bool {
        matches!(self, Self::All | Self::Core)
    }

    pub fn includes_events(self) -> bool {
        matches!(self, Self::All | Self::Events)
    }
}

/// Parameters for [`BackupService::run_backup`].
#[derive(Debug, Clone, Default)]
pub struct BackupRunRequest {
    pub scope: BackupScope,
    pub date: Option<NaiveDate>,
    pub force: bool,
}

/// Response returned by `POST /api/admin/backups/run` and CLI `ratata-server backup-now`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupRunResult {
    pub status: String,
    pub backups: Vec<BackupRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core: Option<BackupRecord>,
    pub events: Vec<BackupRecord>,
    pub events_exported: u64,
    pub elapsed_ms: u64,
}

/// Parameters for [`restore_from_backup`].
#[derive(Debug, Clone)]
pub struct RestoreParams {
    pub data_dir: PathBuf,
    pub from: String,
    pub date: Option<String>,
    pub force: bool,
    pub blob_store: DynBlobStore,
}

/// JSON summary printed by `ratata-server restore` on stdout upon verified completion.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreSummary {
    pub status: String,
    pub data_dir: String,
    pub core_source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cutoff_date: Option<String>,
    pub event_files_restored: usize,
    pub event_keys: Vec<String>,
    pub events_decoded: u64,
    pub events_inserted: u64,
    pub events_deduplicated: u64,
    pub elapsed_ms: u64,
}

fn unlink_temp_path(path: &Path, include_sqlite_sidecars: bool) {
    let _ = std::fs::remove_file(path);
    if include_sqlite_sidecars {
        let _ = remove_sqlite_sidecars(path);
    }
}

/// Synchronous RAII guard intended exclusively for use inside `spawn_blocking` closures.
struct SyncTempFileGuard {
    path: Option<PathBuf>,
    include_sqlite_sidecars: bool,
}

impl SyncTempFileGuard {
    fn new(path: PathBuf, include_sqlite_sidecars: bool) -> Self {
        Self {
            path: Some(path),
            include_sqlite_sidecars,
        }
    }

    fn cleanup_now(&mut self) {
        if let Some(path) = self.path.take() {
            unlink_temp_path(&path, self.include_sqlite_sidecars);
        }
    }

    fn into_async(mut self) -> AsyncTempFileGuard {
        AsyncTempFileGuard {
            path: self.path.take(),
            include_sqlite_sidecars: self.include_sqlite_sidecars,
        }
    }
}

impl Drop for SyncTempFileGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

/// Async-safe RAII temp-file guard: explicit `cleanup_async().await` awaits blocking unlink on
/// normal `Ok`/`Err` paths, while `Drop` offloads unlink onto `spawn_blocking` on cancellation so
/// async Tokio worker threads are never blocked and temp scratch files are never leaked.
struct AsyncTempFileGuard {
    path: Option<PathBuf>,
    include_sqlite_sidecars: bool,
}

impl AsyncTempFileGuard {
    fn new(path: PathBuf, include_sqlite_sidecars: bool) -> Self {
        Self {
            path: Some(path),
            include_sqlite_sidecars,
        }
    }

    fn disarm(&mut self) {
        self.path = None;
    }

    async fn cleanup_async(&mut self) {
        if let Some(path) = self.path.take() {
            let sidecars = self.include_sqlite_sidecars;
            let _ = tokio::task::spawn_blocking(move || {
                unlink_temp_path(&path, sidecars);
            })
            .await;
        }
    }
}

impl Drop for AsyncTempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let sidecars = self.include_sqlite_sidecars;
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    unlink_temp_path(&path, sidecars);
                });
            } else {
                unlink_temp_path(&path, sidecars);
            }
        }
    }
}

/// Cancellation-safe RAII guard for an active S3 multipart upload.
///
/// Disarmed ONLY after `complete_multipart_upload` succeeds (or after explicit `abort_now`
/// finishes). If dropped while still armed (client disconnect, HTTP timeout, or server shutdown),
/// spawns a detached Tokio task calling `abort_multipart_upload` so paid S3 parts are never leaked.
struct AbortMultipartGuard {
    blob_store: DynBlobStore,
    upload: Option<ratata_s3::MultipartUpload>,
}

impl AbortMultipartGuard {
    fn new(blob_store: DynBlobStore, upload: ratata_s3::MultipartUpload) -> Self {
        Self {
            blob_store,
            upload: Some(upload),
        }
    }

    fn upload(&self) -> Option<&ratata_s3::MultipartUpload> {
        self.upload.as_ref()
    }

    fn disarm(&mut self) {
        self.upload = None;
    }

    async fn abort_now(&mut self) {
        if let Some(ref upload) = self.upload {
            if let Err(err) = self.blob_store.abort_multipart_upload(upload).await {
                tracing::warn!(
                    object_key = %upload.key,
                    upload_id = %upload.upload_id,
                    error = %err,
                    "failed to abort multipart backup upload"
                );
            }
            self.upload = None;
        }
    }
}

impl Drop for AbortMultipartGuard {
    fn drop(&mut self) {
        if let Some(upload) = self.upload.take() {
            let blob_store = Arc::clone(&self.blob_store);
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    if let Err(err) = blob_store.abort_multipart_upload(&upload).await {
                        tracing::warn!(
                            object_key = %upload.key,
                            upload_id = %upload.upload_id,
                            error = %err,
                            "failed to abort cancelled multipart backup upload"
                        );
                    }
                });
            }
        }
    }
}

/// Cancellation-safe RAII guard ensuring a SQLite `backups` row inserted with `status = 'running'`
/// can never remain permanently stuck in `'running'` if the backup future is cancelled mid-flight.
struct BackupStatusGuard {
    storage: Storage,
    backup_id: Option<i64>,
}

impl BackupStatusGuard {
    fn new(storage: Storage, backup_id: i64) -> Self {
        Self {
            storage,
            backup_id: Some(backup_id),
        }
    }

    fn disarm(&mut self) {
        self.backup_id = None;
    }
}

impl Drop for BackupStatusGuard {
    fn drop(&mut self) {
        if let Some(id) = self.backup_id.take() {
            let storage = self.storage.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    if let Err(err) = storage.record_backup_finished(
                        id,
                        BackupStatus::Failed,
                        0,
                        Some("backup cancelled"),
                        Utc::now(),
                    ) {
                        tracing::warn!(
                            backup_id = id,
                            error = %err,
                            "failed to mark cancelled backup row as failed"
                        );
                    }
                });
            } else {
                let _ = storage.record_backup_finished(
                    id,
                    BackupStatus::Failed,
                    0,
                    Some("backup cancelled"),
                    Utc::now(),
                );
            }
        }
    }
}

/// Appends `data` into `buf` without ever growing `buf.capacity()` past `max_cap`, preventing
/// `Vec` doubling from transiently inflating the 8 MiB multipart staging buffer to 16+ MiB.
fn append_bounded(buf: &mut Vec<u8>, data: &[u8], max_cap: usize) {
    let needed = buf.len().saturating_add(data.len());
    if needed > buf.capacity() {
        let doubled = buf.capacity().max(STREAM_IO_BUF_BYTES).saturating_mul(2);
        let target_cap = doubled.min(max_cap).max(needed);
        buf.reserve_exact(target_cap.saturating_sub(buf.len()));
    }
    buf.extend_from_slice(data);
}

/// Serialized online SQLite backup coordinator backed by `VACUUM INTO` (`core.db`) and
/// zero-extra-disk streaming `.rbin.zst` export (`events.db`).
#[derive(Clone)]
pub struct BackupService {
    storage: Storage,
    blob_store: DynBlobStore,
    tmp_dir: PathBuf,
    run_lock: Arc<Mutex<()>>,
    single_put_threshold: usize,
}

impl std::fmt::Debug for BackupService {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BackupService")
            .field("tmp_dir", &self.tmp_dir)
            .field("single_put_threshold", &self.single_put_threshold)
            .finish()
    }
}

impl BackupService {
    /// Creates a new [`BackupService`] using `{data_dir}/tmp` for `core.db` scratch files and
    /// the standard `8 MiB` single-PUT / multipart promotion threshold for `events.db` streams.
    pub fn new(storage: Storage, blob_store: DynBlobStore, data_dir: &Path) -> Self {
        Self {
            storage,
            blob_store,
            tmp_dir: data_dir.join("tmp"),
            run_lock: Arc::new(Mutex::new(())),
            single_put_threshold: EVENTS_SINGLE_PUT_THRESHOLD,
        }
    }

    /// Overrides the single-PUT vs multipart threshold (useful for deterministic multipart tests).
    pub fn with_single_put_threshold(mut self, bytes: usize) -> Self {
        self.single_put_threshold = bytes.max(1024);
        self
    }

    /// Runs an online backup according to `req` and `is_scheduled`.
    ///
    /// Concurrency is guarded via `try_lock` (`409 Conflict` if a backup is already running).
    pub async fn run_backup(
        &self,
        req: BackupRunRequest,
        is_scheduled: bool,
    ) -> Result<BackupRunResult, ApiError> {
        let Ok(lock_guard) = self.run_lock.clone().try_lock_owned() else {
            return Err(ApiError::conflict("a backup run is already in progress"));
        };
        // Share the owned mutex guard via `Arc` so blocking `VACUUM INTO` / compression closures
        // keep `run_lock` pinned even if the calling HTTP future is cancelled mid-flight.
        let lock_guard = Arc::new(lock_guard);

        let started = Instant::now();
        let now = Utc::now();
        let today_utc = now.date_naive();

        let mut backups = Vec::new();
        let mut core_record = None;
        let mut event_records = Vec::new();
        let mut total_events_exported: u64 = 0;

        // 1. Core DB backup (`backups/core/YYYY-MM-DD.db.zst`).
        if req.scope.includes_core() {
            let target_date = req.date.unwrap_or(today_utc);
            let rec = self
                .backup_core_date(target_date, Arc::clone(&lock_guard))
                .await?;
            backups.push(rec.clone());
            core_record = Some(rec);
        }

        // 2. Events DB daily `.rbin.zst` streaming backup(s).
        if req.scope.includes_events() {
            let target_days = self
                .select_event_days(&req, today_utc, is_scheduled)
                .await?;
            for day_epoch in target_days {
                let (rec, rows_exported) = self
                    .backup_events_day(day_epoch, Arc::clone(&lock_guard))
                    .await?;
                total_events_exported = total_events_exported.saturating_add(rows_exported);
                backups.push(rec.clone());
                event_records.push(rec);
            }
        }

        Ok(BackupRunResult {
            status: "succeeded".to_owned(),
            backups,
            core: core_record,
            events: event_records,
            events_exported: total_events_exported,
            elapsed_ms: started.elapsed().as_millis() as u64,
        })
    }

    async fn select_event_days(
        &self,
        req: &BackupRunRequest,
        today_utc: NaiveDate,
        is_scheduled: bool,
    ) -> Result<Vec<i64>, ApiError> {
        if let Some(explicit_date) = req.date {
            return Ok(vec![naive_date_to_day_epoch(explicit_date)]);
        }

        let storage = self.storage.clone();
        let (populated_days, succeeded_keys) = tokio::task::spawn_blocking(move || {
            let days = storage.discover_event_day_epochs()?;
            let keys = storage.list_succeeded_event_backup_keys()?;
            Ok::<_, ratata_storage::StorageError>((days, keys))
        })
        .await??;

        let today_epoch = naive_date_to_day_epoch(today_utc);
        let yesterday_epoch = today_epoch - 1;

        let selected = populated_days
            .into_iter()
            .filter(|&day_epoch| {
                let key = events_object_key(day_epoch);
                let already_succeeded = succeeded_keys.contains(&key);
                if is_scheduled {
                    day_epoch == yesterday_epoch
                        || (day_epoch < yesterday_epoch && !already_succeeded)
                } else if req.force {
                    true
                } else {
                    // Manual trigger includes `yesterday` AND `today_utc` (disaster recovery!)
                    // plus any older populated days not yet recorded as succeeded.
                    day_epoch >= yesterday_epoch || !already_succeeded
                }
            })
            .collect();

        Ok(selected)
    }

    async fn backup_core_date(
        &self,
        target_date: NaiveDate,
        lock_guard: Arc<OwnedMutexGuard<()>>,
    ) -> Result<BackupRecord, ApiError> {
        let object_key = format!("backups/core/{}.db.zst", target_date.format("%Y-%m-%d"));
        let storage_start = self.storage.clone();
        let key_start = object_key.clone();
        // Construct `BackupStatusGuard` inside `spawn_blocking` so even cancellation while
        // `record_backup_started` is in flight marks the newly inserted row as failed!
        let (started_rec, mut status_guard) = tokio::task::spawn_blocking(move || {
            let rec =
                storage_start.record_backup_started(BackupType::Core, &key_start, Utc::now())?;
            let guard = BackupStatusGuard::new(storage_start, rec.id);
            Ok::<_, ratata_storage::StorageError>((rec, guard))
        })
        .await??;

        match self.backup_core_inner(&object_key, lock_guard).await {
            Ok(compressed_bytes) => {
                let storage_done = self.storage.clone();
                let id = started_rec.id;
                let rec = tokio::task::spawn_blocking(move || {
                    let res = storage_done.record_backup_finished(
                        id,
                        BackupStatus::Succeeded,
                        compressed_bytes,
                        None,
                        Utc::now(),
                    );
                    if res.is_ok() {
                        status_guard.disarm();
                    }
                    res
                })
                .await??;
                tracing::info!(
                    backup_id = rec.id,
                    object_key = %rec.object_key,
                    size_bytes = rec.size_bytes,
                    "core.db online backup succeeded"
                );
                Ok(rec)
            }
            Err(err) => {
                let sanitized = sanitize_backup_error(&err);
                let storage_fail = self.storage.clone();
                let id = started_rec.id;
                let _ = tokio::task::spawn_blocking(move || {
                    let res = storage_fail.record_backup_finished(
                        id,
                        BackupStatus::Failed,
                        0,
                        Some(&sanitized),
                        Utc::now(),
                    );
                    if res.is_ok() {
                        status_guard.disarm();
                    }
                })
                .await;
                Err(err)
            }
        }
    }

    async fn backup_core_inner(
        &self,
        object_key: &str,
        lock_guard: Arc<OwnedMutexGuard<()>>,
    ) -> Result<u64, ApiError> {
        let run_ulid = Ulid::generate();
        let core_raw = self.tmp_dir.join(format!("core-backup-{run_ulid}.db"));
        let core_zst = self.tmp_dir.join(format!("core-backup-{run_ulid}.db.zst"));

        let tmp_dir = self.tmp_dir.clone();
        let storage = self.storage.clone();
        let core_raw_work = core_raw;
        let core_zst_work = core_zst.clone();

        // Hold `lock_guard`, `raw_guard`, and `zst_guard` strictly INSIDE `spawn_blocking` so
        // cancelling the HTTP future mid-VACUUM or mid-compression never leaks temp files,
        // never unlinks on an async Tokio worker, and never releases `run_lock` early!
        let (compressed_len, mut zst_guard) = tokio::task::spawn_blocking(move || {
            let _lock = lock_guard;
            std::fs::create_dir_all(&tmp_dir)
                .map_err(|e| ApiError::internal(format!("failed to create backup tmp dir: {e}")))?;

            let mut raw_guard = SyncTempFileGuard::new(core_raw_work.clone(), true);
            let zst_guard = SyncTempFileGuard::new(core_zst_work.clone(), false);

            storage.vacuum_core_into(&core_raw_work)?;

            let raw_file = File::open(&core_raw_work).map_err(|e| {
                ApiError::internal(format!("failed to open VACUUM INTO snapshot: {e}"))
            })?;
            let mut reader = BufReader::with_capacity(STREAM_IO_BUF_BYTES, raw_file);

            let zst_file = File::create(&core_zst_work).map_err(|e| {
                ApiError::internal(format!("failed to create compressed backup file: {e}"))
            })?;
            let buf_writer = BufWriter::with_capacity(STREAM_IO_BUF_BYTES, zst_file);
            let mut encoder = zstd::stream::write::Encoder::new(buf_writer, BACKUP_ZSTD_LEVEL)
                .map_err(|e| ApiError::internal(format!("failed to init zstd encoder: {e}")))?;
            // Standard RFC 8878 32-bit xxHash64 content checksum (`Content_Checksum_flag = 1`)
            // so `zstd::stream::read::Decoder` rejects any single-bit corruption during restore.
            encoder.include_checksum(true).map_err(|e| {
                ApiError::internal(format!("failed to enable zstd content checksum: {e}"))
            })?;

            io::copy(&mut reader, &mut encoder).map_err(|e| {
                ApiError::internal(format!("failed to compress core.db backup: {e}"))
            })?;
            let mut bw = encoder.finish().map_err(|e| {
                ApiError::internal(format!("failed to finish zstd core.db frame: {e}"))
            })?;
            bw.flush().map_err(|e| {
                ApiError::internal(format!("failed to flush compressed core.db backup: {e}"))
            })?;
            drop(bw);
            drop(reader);

            // Immediately unlink uncompressed raw snapshot inside the blocking thread BEFORE upload!
            raw_guard.cleanup_now();

            let meta = std::fs::metadata(&core_zst_work).map_err(|e| {
                ApiError::internal(format!("failed to stat compressed core.db backup: {e}"))
            })?;
            Ok::<(u64, AsyncTempFileGuard), ApiError>((meta.len(), zst_guard.into_async()))
        })
        .await??;

        let put_res = self
            .blob_store
            .put_file(object_key, &core_zst, ZSTD_CONTENT_TYPE)
            .await
            .map_err(ApiError::from);

        // Clean up `core_zst` on a blocking thread on both Ok and Err; on cancellation during
        // `put_file`, `AsyncTempFileGuard::drop` schedules the blocking cleanup automatically.
        zst_guard.cleanup_async().await;

        let put_out = put_res?;
        Ok(put_out.content_length.max(compressed_len))
    }

    async fn backup_events_day(
        &self,
        day_epoch: i64,
        lock_guard: Arc<OwnedMutexGuard<()>>,
    ) -> Result<(BackupRecord, u64), ApiError> {
        let object_key = events_object_key(day_epoch);
        let storage_start = self.storage.clone();
        let key_start = object_key.clone();
        let (started_rec, mut status_guard) = tokio::task::spawn_blocking(move || {
            let rec =
                storage_start.record_backup_started(BackupType::Events, &key_start, Utc::now())?;
            let guard = BackupStatusGuard::new(storage_start, rec.id);
            Ok::<_, ratata_storage::StorageError>((rec, guard))
        })
        .await??;

        match self
            .stream_events_day_to_blob(day_epoch, &object_key, lock_guard)
            .await
        {
            Ok((compressed_bytes, rows_exported)) => {
                let storage_done = self.storage.clone();
                let id = started_rec.id;
                let rec = tokio::task::spawn_blocking(move || {
                    let res = storage_done.record_backup_finished(
                        id,
                        BackupStatus::Succeeded,
                        compressed_bytes,
                        None,
                        Utc::now(),
                    );
                    if res.is_ok() {
                        status_guard.disarm();
                    }
                    res
                })
                .await??;
                tracing::info!(
                    backup_id = rec.id,
                    object_key = %rec.object_key,
                    size_bytes = rec.size_bytes,
                    rows_exported,
                    "events.db streaming backup succeeded"
                );
                Ok((rec, rows_exported))
            }
            Err(err) => {
                let sanitized = sanitize_backup_error(&err);
                let storage_fail = self.storage.clone();
                let id = started_rec.id;
                let _ = tokio::task::spawn_blocking(move || {
                    let res = storage_fail.record_backup_finished(
                        id,
                        BackupStatus::Failed,
                        0,
                        Some(&sanitized),
                        Utc::now(),
                    );
                    if res.is_ok() {
                        status_guard.disarm();
                    }
                })
                .await;
                Err(err)
            }
        }
    }

    /// Zero-extra-disk streaming `events.db` export (`export_events_day_to_rbin` -> Zstd level 3
    /// with RFC 8878 content checksum -> bounded `mpsc::channel(8)` -> adaptive single `put_object`
    /// `<= threshold` OR cancellation-safe S3 Multipart Upload `> threshold` with strictly bounded
    /// `<= threshold` staging buffer capacity).
    async fn stream_events_day_to_blob(
        &self,
        day_epoch: i64,
        object_key: &str,
        lock_guard: Arc<OwnedMutexGuard<()>>,
    ) -> Result<(u64, u64), ApiError> {
        let (tx, mut rx) = mpsc::channel::<Bytes>(STREAM_CHANNEL_CAPACITY);
        let storage = self.storage.clone();

        let producer = tokio::task::spawn_blocking(move || {
            let _lock = lock_guard;
            let emitter = ChannelChunkWriter::new(tx, STREAM_IO_BUF_BYTES);
            let mut encoder = zstd::stream::write::Encoder::new(emitter, BACKUP_ZSTD_LEVEL)
                .map_err(|e| {
                    ratata_storage::StorageError::Internal(format!(
                        "failed to initialize zstd encoder: {e}"
                    ))
                })?;
            encoder.include_checksum(true).map_err(|e| {
                ratata_storage::StorageError::Internal(format!(
                    "failed to enable zstd content checksum: {e}"
                ))
            })?;
            let rows = storage.export_events_day_to_rbin(day_epoch, &mut encoder)?;
            let mut emitter = encoder.finish()?;
            emitter.flush()?;
            Ok::<u64, ratata_storage::StorageError>(rows)
        });

        let threshold = self.single_put_threshold;
        let mut stage_buf: Vec<u8> = Vec::with_capacity(threshold.min(256 * 1024));
        let mut total_bytes: u64 = 0;
        let mut multipart: Option<(AbortMultipartGuard, Vec<CompletedPart>, u32)> = None;
        let mut upload_err: Option<ApiError> = None;

        'recv_loop: while let Some(chunk) = rx.recv().await {
            total_bytes = total_bytes.saturating_add(chunk.len() as u64);
            let mut remaining = chunk.as_ref();

            while !remaining.is_empty() {
                let space = threshold.saturating_sub(stage_buf.len());
                if space == 0 {
                    // `stage_buf` is full at `threshold` and more bytes arrived -> total size
                    // strictly exceeds `threshold`; promote to S3 Multipart Upload without ever
                    // growing `stage_buf` past `threshold`!
                    if multipart.is_none() {
                        match self
                            .blob_store
                            .create_multipart_upload(object_key, ZSTD_CONTENT_TYPE)
                            .await
                        {
                            Ok(upload) => {
                                multipart = Some((
                                    AbortMultipartGuard::new(Arc::clone(&self.blob_store), upload),
                                    Vec::new(),
                                    1,
                                ));
                            }
                            Err(e) => {
                                upload_err = Some(ApiError::from(e));
                                break 'recv_loop;
                            }
                        }
                    }
                    let part_bytes = Bytes::from(std::mem::take(&mut stage_buf));
                    if let Some((ref guard, ref mut parts, ref mut part_num)) = multipart {
                        if let Some(upload) = guard.upload() {
                            match self
                                .blob_store
                                .upload_part(upload, *part_num, part_bytes)
                                .await
                            {
                                Ok(completed) => {
                                    parts.push(completed);
                                    *part_num += 1;
                                }
                                Err(e) => {
                                    upload_err = Some(ApiError::from(e));
                                    break 'recv_loop;
                                }
                            }
                        }
                    }
                    continue;
                }

                let take = space.min(remaining.len());
                append_bounded(&mut stage_buf, &remaining[..take], threshold);
                remaining = &remaining[take..];
            }
        }

        // Drop rx before awaiting producer so any blocked `blocking_send` exits cleanly on error.
        drop(rx);

        if let Some(err) = upload_err {
            if let Some((ref mut guard, _, _)) = multipart {
                guard.abort_now().await;
            }
            let _ = producer.await;
            return Err(err);
        }

        // Always verify producer completed cleanly BEFORE finalizing any upload!
        let rows_exported = match producer.await {
            Ok(Ok(rows)) => rows,
            Ok(Err(storage_err)) => {
                if let Some((ref mut guard, _, _)) = multipart {
                    guard.abort_now().await;
                }
                return Err(ApiError::from(storage_err));
            }
            Err(join_err) => {
                if let Some((ref mut guard, _, _)) = multipart {
                    guard.abort_now().await;
                }
                return Err(ApiError::from(join_err));
            }
        };

        if let Some((mut guard, mut parts, part_num)) = multipart {
            if !stage_buf.is_empty() {
                if let Some(upload) = guard.upload().cloned() {
                    match self
                        .blob_store
                        .upload_part(&upload, part_num, Bytes::from(stage_buf))
                        .await
                    {
                        Ok(completed) => parts.push(completed),
                        Err(e) => {
                            guard.abort_now().await;
                            return Err(ApiError::from(e));
                        }
                    }
                }
            }
            let upload = guard.upload().cloned().ok_or_else(|| {
                ApiError::internal("multipart upload handle unexpectedly missing")
            })?;
            match self
                .blob_store
                .complete_multipart_upload(&upload, &parts)
                .await
            {
                Ok(out) => {
                    guard.disarm();
                    Ok((out.content_length.max(total_bytes), rows_exported))
                }
                Err(e) => {
                    guard.abort_now().await;
                    Err(ApiError::from(e))
                }
            }
        } else {
            let out = self
                .blob_store
                .put_object(object_key, Bytes::from(stage_buf), ZSTD_CONTENT_TYPE)
                .await
                .map_err(ApiError::from)?;
            Ok((out.content_length.max(total_bytes), rows_exported))
        }
    }
}

/// Synchronous `std::io::Write` adapter buffering up to `chunk_cap` bytes and emitting `Bytes`
/// chunks into a bounded `tokio::sync::mpsc::Sender` (zero temp disk!).
struct ChannelChunkWriter {
    tx: mpsc::Sender<Bytes>,
    buf: Vec<u8>,
    chunk_cap: usize,
}

impl ChannelChunkWriter {
    fn new(tx: mpsc::Sender<Bytes>, chunk_cap: usize) -> Self {
        Self {
            tx,
            buf: Vec::with_capacity(chunk_cap),
            chunk_cap: chunk_cap.max(4096),
        }
    }

    fn flush_buffer(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let chunk = Bytes::from(std::mem::replace(
            &mut self.buf,
            Vec::with_capacity(self.chunk_cap),
        ));
        self.tx
            .blocking_send(chunk)
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "backup upload consumer closed"))
    }
}

impl Write for ChannelChunkWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        let mut remaining = data;
        while !remaining.is_empty() {
            let avail = self.chunk_cap.saturating_sub(self.buf.len());
            if avail == 0 {
                self.flush_buffer()?;
                continue;
            }
            let take = avail.min(remaining.len());
            self.buf.extend_from_slice(&remaining[..take]);
            remaining = &remaining[take..];
            if self.buf.len() >= self.chunk_cap {
                self.flush_buffer()?;
            }
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flush_buffer()
    }
}

/// Synchronous `std::io::Read` adapter receiving streamed `Bytes` chunks from an async
/// [`ByteStream`] pump over a bounded `mpsc` channel (O(1) RAM during streaming restore).
struct ChannelChunkReader {
    rx: mpsc::Receiver<Result<Bytes, BlobStoreError>>,
    current: Bytes,
    offset: usize,
}

impl ChannelChunkReader {
    fn new(rx: mpsc::Receiver<Result<Bytes, BlobStoreError>>) -> Self {
        Self {
            rx,
            current: Bytes::new(),
            offset: 0,
        }
    }
}

impl Read for ChannelChunkReader {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        if dst.is_empty() {
            return Ok(0);
        }
        loop {
            if self.offset < self.current.len() {
                let avail = &self.current[self.offset..];
                let n = dst.len().min(avail.len());
                dst[..n].copy_from_slice(&avail[..n]);
                self.offset += n;
                return Ok(n);
            }
            match self.rx.blocking_recv() {
                Some(Ok(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    self.current = chunk;
                    self.offset = 0;
                }
                Some(Err(err)) => {
                    return Err(io::Error::other(format!(
                        "object storage stream failed during restore: {err}"
                    )));
                }
                None => return Ok(0),
            }
        }
    }
}

fn spawn_stream_pump(
    mut stream: ByteStream,
) -> (
    mpsc::Receiver<Result<Bytes, BlobStoreError>>,
    tokio::task::JoinHandle<u64>,
) {
    let (tx, rx) = mpsc::channel::<Result<Bytes, BlobStoreError>>(STREAM_CHANNEL_CAPACITY);
    let handle = tokio::spawn(async move {
        let mut total_bytes: u64 = 0;
        while let Some(item) = stream.next().await {
            if let Ok(ref chunk) = item {
                total_bytes = total_bytes.saturating_add(chunk.len() as u64);
            }
            if tx.send(item).await.is_err() {
                break;
            }
        }
        total_bytes
    });
    (rx, handle)
}

enum ResolvedCoreSource {
    RemoteKey(String),
    LocalFile(PathBuf),
}

/// Restores `core.db` and rebuilds `events.db` from Tigris/S3 (or local `FsBlobStore`) into
/// `params.data_dir`, verifying SQLite integrity, `auto_vacuum == INCREMENTAL`, and exact `.rbin`
/// CRC-32 checksums before atomically swapping databases into place.
pub async fn restore_from_backup(params: RestoreParams) -> anyhow::Result<RestoreSummary> {
    let started = Instant::now();
    let core_dest = params.data_dir.join("core.db");
    let events_dest = params.data_dir.join("events.db");

    // Existing-DB safety guard: empty existing directory succeeds WITHOUT `--force`,
    // whereas existing `core.db` or `events.db` fails loudly without `--force`.
    if (core_dest.exists() || events_dest.exists()) && !params.force {
        anyhow::bail!(
            "target data_dir '{}' already contains core.db or events.db; pass --force to overwrite",
            params.data_dir.display()
        );
    }

    std::fs::create_dir_all(&params.data_dir)?;
    let tmp_dir = params.data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir)?;

    let (core_source, cutoff_date, core_label) =
        resolve_core_source(&params.blob_store, &params.from, params.date.as_deref()).await?;

    let restore_ulid = Ulid::generate();
    let staged_core = tmp_dir.join(format!("restore-core-{restore_ulid}.db"));
    let staged_events = tmp_dir.join(format!("restore-events-{restore_ulid}.db"));
    let mut core_guard = AsyncTempFileGuard::new(staged_core.clone(), true);
    let mut events_guard = AsyncTempFileGuard::new(staged_events.clone(), true);

    let res = restore_from_backup_staged(
        &params,
        core_source,
        cutoff_date,
        core_label,
        &staged_core,
        &staged_events,
        &mut core_guard,
        &mut events_guard,
        started,
    )
    .await;

    if res.is_err() {
        core_guard.cleanup_async().await;
        events_guard.cleanup_async().await;
    }

    res
}

#[allow(clippy::too_many_arguments)]
async fn restore_from_backup_staged(
    params: &RestoreParams,
    core_source: ResolvedCoreSource,
    cutoff_date: Option<NaiveDate>,
    core_label: String,
    staged_core: &Path,
    staged_events: &Path,
    core_guard: &mut AsyncTempFileGuard,
    events_guard: &mut AsyncTempFileGuard,
    started: Instant,
) -> anyhow::Result<RestoreSummary> {
    // 1. Download, decompress (window_log_max(22)), and verify `core.db` (both quick_check +
    //    migrations via `ratata-storage` AND full secondary-index `PRAGMA integrity_check`).
    let (reconcile_core_key, core_compressed_bytes) = match core_source {
        ResolvedCoreSource::RemoteKey(ref key) => {
            let resp = params
                .blob_store
                .get_object_stream(key)
                .await
                .map_err(|e| anyhow::anyhow!("failed to download core backup '{key}': {e}"))?;
            let declared_len = resp.content_length;
            let (rx, pump) = spawn_stream_pump(resp.stream);
            let staged_core_write = staged_core.to_path_buf();
            let decomp_res = tokio::task::spawn_blocking(move || {
                let reader = ChannelChunkReader::new(rx);
                decompress_zstd_to_file(reader, &staged_core_write)
            })
            .await?;
            let pumped_len = pump.await.unwrap_or(0);
            decomp_res?;
            (key.clone(), declared_len.max(pumped_len))
        }
        ResolvedCoreSource::LocalFile(ref path) => {
            let src = path.clone();
            let staged_core_write = staged_core.to_path_buf();
            let file_len = tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
                let len = std::fs::metadata(&src)?.len();
                let f = BufReader::with_capacity(STREAM_IO_BUF_BYTES, File::open(&src)?);
                decompress_zstd_to_file(f, &staged_core_write)?;
                Ok(len)
            })
            .await??;
            let canonical_key = cutoff_date
                .map(|d| format!("backups/core/{}.db.zst", d.format("%Y-%m-%d")))
                .unwrap_or_else(|| core_label.clone());
            (canonical_key, file_len)
        }
    };

    let staged_core_verify = staged_core.to_path_buf();
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        verify_and_prepare_restored_core_db(&staged_core_verify)?;
        verify_core_db_full_integrity(&staged_core_verify)?;
        Ok(())
    })
    .await??;

    // 2. Discover & filter `backups/events/YYYY-MM-DD.rbin.zst` files `<= cutoff_date`, ascending.
    let event_objects = params
        .blob_store
        .list_objects("backups/events/")
        .await
        .map_err(|e| anyhow::anyhow!("failed to list event backups: {e}"))?;

    let mut event_days: Vec<(NaiveDate, String)> = event_objects
        .into_iter()
        .filter_map(|obj| parse_events_backup_date(&obj.key).map(|d| (d, obj.key)))
        .filter(|(d, _)| cutoff_date.is_none_or(|cutoff| *d <= cutoff))
        .collect();
    event_days.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    event_days.dedup_by(|a, b| a.1 == b.1);

    // 3. Rebuild staged `events.db` (pre-DDL `auto_vacuum = INCREMENTAL`) streaming each `.rbin.zst`.
    let staged_events_open = staged_events.to_path_buf();
    let mut events_conn =
        tokio::task::spawn_blocking(move || open_staged_events_db_for_restore(&staged_events_open))
            .await??;

    let mut event_keys = Vec::with_capacity(event_days.len());
    let mut restored_event_backups: Vec<(String, u64)> = Vec::with_capacity(event_days.len());
    let mut total_decoded: u64 = 0;
    let mut total_inserted: u64 = 0;
    let mut total_deduplicated: u64 = 0;

    for (_day, key) in event_days {
        let resp = params
            .blob_store
            .get_object_stream(&key)
            .await
            .map_err(|e| anyhow::anyhow!("failed to download event backup '{key}': {e}"))?;
        let declared_len = resp.content_length;
        let (rx, pump) = spawn_stream_pump(resp.stream);
        let key_for_err = key.clone();
        let (conn_back, import_res) = tokio::task::spawn_blocking(move || {
            let reader = ChannelChunkReader::new(rx);
            let res = (|| -> anyhow::Result<_> {
                let mut decoder = zstd::stream::read::Decoder::new(reader).map_err(|e| {
                    anyhow::anyhow!("failed to init zstd decoder for '{key_for_err}': {e}")
                })?;
                decoder.window_log_max(ZSTD_WINDOW_LOG_MAX).map_err(|e| {
                    anyhow::anyhow!("failed to set zstd window limit for '{key_for_err}': {e}")
                })?;
                let stats = import_rbin_stream_into_events_db(&mut events_conn, decoder)
                    .map_err(|e| anyhow::anyhow!("failed to import '{key_for_err}': {e}"))?;
                Ok(stats)
            })();
            (events_conn, res)
        })
        .await?;
        let pumped_len = pump.await.unwrap_or(0);
        events_conn = conn_back;

        let stats = import_res?;
        total_decoded = total_decoded.saturating_add(stats.rows_decoded);
        total_inserted = total_inserted.saturating_add(stats.rows_inserted);
        total_deduplicated = total_deduplicated.saturating_add(stats.rows_deduplicated);
        restored_event_backups.push((key.clone(), declared_len.max(pumped_len)));
        event_keys.push(key);
    }

    // 3b. Reconcile captured `'running'` core backup metadata & restored event backup rows
    //     inside `staged_core` BEFORE finalizing & atomically swapping into `data_dir`.
    let staged_core_reconcile = staged_core.to_path_buf();
    let staged_events_fin = staged_events.to_path_buf();
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        reconcile_restored_backup_metadata(
            &staged_core_reconcile,
            &reconcile_core_key,
            core_compressed_bytes,
            &restored_event_backups,
            Utc::now(),
        )?;
        finalize_staged_restore_db(events_conn, &staged_events_fin)?;
        Ok(())
    })
    .await??;

    // 4. Atomic POSIX swap: clear stale WAL/SHM sidecars first, then atomically rename staged DBs
    //    directly over target paths (no delete-before-rename crash window), verify via full
    //    `Storage::open` + `checkpoint_truncate_and_analyze`, and remove fresh `-wal`/`-shm`
    //    sidecars left behind when `Storage` drops its reader pools after writers.
    let data_dir_swap = params.data_dir.clone();
    let staged_core_swap = staged_core.to_path_buf();
    let staged_events_swap = staged_events.to_path_buf();
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let core_target = data_dir_swap.join("core.db");
        let events_target = data_dir_swap.join("events.db");

        remove_sqlite_sidecars(&core_target)?;
        remove_sqlite_sidecars(&events_target)?;

        std::fs::rename(&staged_core_swap, &core_target)?;
        std::fs::rename(&staged_events_swap, &events_target)?;

        // Final verification via full Storage::open + checkpoint_truncate_and_analyze!
        let storage = Storage::open(StorageConfig::new(&data_dir_swap))?;
        storage.checkpoint_truncate_and_analyze()?;
        drop(storage);

        // Leave restored data_dir completely clean (only `core.db` and `events.db`, zero sidecars).
        remove_sqlite_sidecars(&core_target)?;
        remove_sqlite_sidecars(&events_target)?;
        Ok(())
    })
    .await??;

    core_guard.disarm();
    events_guard.disarm();

    Ok(RestoreSummary {
        status: "restored".to_owned(),
        data_dir: params.data_dir.display().to_string(),
        core_source: core_label,
        cutoff_date: cutoff_date.map(|d| d.format("%Y-%m-%d").to_string()),
        event_files_restored: event_keys.len(),
        event_keys,
        events_decoded: total_decoded,
        events_inserted: total_inserted,
        events_deduplicated: total_deduplicated,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Defense-in-depth full `PRAGMA integrity_check` over the staged restored `core.db` (strictly
/// read-only with `mmap_size = 0; temp_store = FILE;`), rejecting any secondary/unique index
/// corruption even on externally produced `.db.zst` archives lacking an RFC 8878 Zstd checksum.
fn verify_core_db_full_integrity(staged_core_path: &Path) -> anyhow::Result<()> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(staged_core_path, flags)
        .map_err(|e| anyhow::anyhow!("failed to open restored core.db for integrity_check: {e}"))?;
    conn.execute_batch(
        "PRAGMA busy_timeout = 5000;
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;",
    )
    .map_err(|e| anyhow::anyhow!("failed to configure integrity_check pragmas: {e}"))?;

    let rows: Vec<String> = {
        let mut stmt = conn
            .prepare("PRAGMA integrity_check;")
            .map_err(|e| anyhow::anyhow!("failed to prepare PRAGMA integrity_check: {e}"))?;
        let collected = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| anyhow::anyhow!("failed to execute PRAGMA integrity_check: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| anyhow::anyhow!("failed to read PRAGMA integrity_check row: {e}"))?;
        collected
    };
    drop(conn);
    remove_sqlite_sidecars(staged_core_path)?;

    if rows.len() != 1 || !rows[0].eq_ignore_ascii_case("ok") {
        anyhow::bail!(
            "restored core.db failed PRAGMA integrity_check: {}",
            rows.join("; ")
        );
    }
    Ok(())
}

async fn resolve_core_source(
    blob_store: &DynBlobStore,
    from: &str,
    date_override: Option<&str>,
) -> anyhow::Result<(ResolvedCoreSource, Option<NaiveDate>, String)> {
    if let Some(raw_date) = date_override.map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = NaiveDate::parse_from_str(raw_date, "%Y-%m-%d")
            .map_err(|_| anyhow::anyhow!("invalid --date '{raw_date}' (expected YYYY-MM-DD)"))?;
        let key = format!("backups/core/{}.db.zst", parsed.format("%Y-%m-%d"));
        return Ok((
            ResolvedCoreSource::RemoteKey(key.clone()),
            Some(parsed),
            key,
        ));
    }

    let trimmed = from.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("latest") {
        let objects = blob_store
            .list_objects("backups/core/")
            .await
            .map_err(|e| anyhow::anyhow!("failed to list core backups: {e}"))?;
        let mut dated: Vec<(NaiveDate, String)> = objects
            .into_iter()
            .filter_map(|o| parse_core_backup_date(&o.key).map(|d| (d, o.key)))
            .collect();
        dated.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        let Some((latest_date, latest_key)) = dated.pop() else {
            anyhow::bail!("no core.db backups found under backups/core/");
        };
        return Ok((
            ResolvedCoreSource::RemoteKey(latest_key.clone()),
            Some(latest_date),
            latest_key,
        ));
    }

    if let Ok(parsed) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let key = format!("backups/core/{}.db.zst", parsed.format("%Y-%m-%d"));
        return Ok((
            ResolvedCoreSource::RemoteKey(key.clone()),
            Some(parsed),
            key,
        ));
    }

    if let Some(rest) = trimmed.strip_prefix("s3://") {
        let (_bucket, key) = rest.split_once('/').ok_or_else(|| {
            anyhow::anyhow!("invalid s3:// URI '{trimmed}' (expected s3://<bucket>/<key>)")
        })?;
        let key = key.trim_start_matches('/').to_owned();
        if key.is_empty() {
            anyhow::bail!("s3:// URI '{trimmed}' is missing an object key");
        }
        let cutoff = parse_core_backup_date(&key);
        return Ok((ResolvedCoreSource::RemoteKey(key.clone()), cutoff, key));
    }

    let local_path = PathBuf::from(trimmed);
    if local_path.is_file() {
        let cutoff = local_path
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(parse_date_from_db_zst_filename);
        let label = local_path.display().to_string();
        return Ok((ResolvedCoreSource::LocalFile(local_path), cutoff, label));
    }

    let cutoff = parse_core_backup_date(trimmed);
    Ok((
        ResolvedCoreSource::RemoteKey(trimmed.to_owned()),
        cutoff,
        trimmed.to_owned(),
    ))
}

fn decompress_zstd_to_file<R: Read>(reader: R, dest_path: &Path) -> anyhow::Result<()> {
    let mut decoder = zstd::stream::read::Decoder::new(reader)
        .map_err(|e| anyhow::anyhow!("failed to initialize zstd decoder: {e}"))?;
    decoder
        .window_log_max(ZSTD_WINDOW_LOG_MAX)
        .map_err(|e| anyhow::anyhow!("failed to configure zstd window_log_max: {e}"))?;
    let out_file = File::create(dest_path)?;
    let mut writer = BufWriter::with_capacity(STREAM_IO_BUF_BYTES, out_file);
    io::copy(&mut decoder, &mut writer)?;
    writer.flush()?;
    Ok(())
}

fn naive_date_to_day_epoch(date: NaiveDate) -> i64 {
    date.and_hms_opt(0, 0, 0)
        .expect("midnight is valid")
        .and_utc()
        .timestamp_millis()
        .div_euclid(MILLIS_PER_DAY)
}

fn events_object_key(day_epoch: i64) -> String {
    format!("backups/events/{}.rbin.zst", day_str_from_epoch(day_epoch))
}

fn parse_core_backup_date(key: &str) -> Option<NaiveDate> {
    let filename = key.rsplit('/').next()?;
    parse_date_from_db_zst_filename(filename)
}

fn parse_date_from_db_zst_filename(filename: &str) -> Option<NaiveDate> {
    let date_part = filename.strip_suffix(".db.zst")?;
    if date_part.len() != 10 {
        return None;
    }
    NaiveDate::parse_from_str(date_part, "%Y-%m-%d").ok()
}

fn parse_events_backup_date(key: &str) -> Option<NaiveDate> {
    let filename = key.strip_prefix("backups/events/")?;
    if filename.contains('/') {
        return None;
    }
    let date_part = filename.strip_suffix(".rbin.zst")?;
    if date_part.len() != 10 {
        return None;
    }
    NaiveDate::parse_from_str(date_part, "%Y-%m-%d").ok()
}

fn sanitize_backup_error(err: &ApiError) -> String {
    match err {
        ApiError::BadGateway { message, .. }
        | ApiError::GatewayTimeout { message, .. }
        | ApiError::BadRequest { message, .. }
        | ApiError::NotFound { message, .. }
        | ApiError::Conflict { message, .. }
        | ApiError::Internal { message, .. }
        | ApiError::ServiceUnavailable { message, .. } => {
            // Limit length and strip any control characters.
            let cleaned: String = message
                .chars()
                .filter(|c| !c.is_control())
                .take(240)
                .collect();
            if cleaned.is_empty() {
                "backup operation failed".to_owned()
            } else {
                cleaned
            }
        }
        _ => "backup operation failed".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_core_and_events_backup_dates_strictly() {
        assert_eq!(
            parse_core_backup_date("backups/core/2026-12-25.db.zst"),
            NaiveDate::from_ymd_opt(2026, 12, 25)
        );
        assert_eq!(
            parse_core_backup_date("backups/core/not-a-date.db.zst"),
            None
        );
        assert_eq!(
            parse_events_backup_date("backups/events/2026-12-24.rbin.zst"),
            NaiveDate::from_ymd_opt(2026, 12, 24)
        );
        assert_eq!(
            parse_events_backup_date("backups/events/nested/2026-12-24.rbin.zst"),
            None
        );
        assert_eq!(
            parse_events_backup_date("backups/events/bad.rbin.zst"),
            None
        );
    }

    #[test]
    fn append_bounded_never_exceeds_threshold_capacity() {
        let threshold = EVENTS_SINGLE_PUT_THRESHOLD;
        let mut buf = Vec::with_capacity(256 * 1024);
        let chunk = vec![0xABu8; STREAM_IO_BUF_BYTES];

        while buf.len() < threshold {
            let take = (threshold - buf.len()).min(chunk.len());
            append_bounded(&mut buf, &chunk[..take], threshold);
            assert!(
                buf.capacity() <= threshold,
                "stage_buf capacity {} exceeded threshold {}",
                buf.capacity(),
                threshold
            );
        }
        assert_eq!(buf.len(), threshold);
        assert_eq!(buf.capacity(), threshold);
    }
}
