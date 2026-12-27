//! Session Replay NVMe staging, zip-bomb & privacy validation, O(1) RAM streaming `.rpack`
//! compaction, and expired-segment pruning pipeline (`Feature #16`).

use crate::compression::{BodyBytePermitGuard, BoundedBodyChunks};
use crate::config::ReplayPipelineConfig;
use crate::error::ApiError;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Utc};
use flate2::bufread::{DeflateDecoder, MultiGzDecoder};
use ratata_core::rpack::RpackWriter;
use ratata_core::rtrp::{
    decode_chunk_detailed, parse_header, validate_header_and_crc, CaptureMode, Compression,
    RtrpError, RtrpWireHeader, MAX_COMPRESSED_LEN, MAX_DECOMPRESS_INITIAL_CAP,
    MAX_UNCOMPRESSED_LEN, RTRP_CRC32_LEN, RTRP_HEADER_LEN_FIELD_SIZE, RTRP_PREFIX_LEN,
    ZSTD_DEFAULT_LEVEL, ZSTD_WINDOW_LOG_MAX,
};
use ratata_core::ProjectId;
use ratata_mcp::dir_size_bytes;
use ratata_s3::DynBlobStore;
use ratata_storage::{
    CompactedSegmentUpdate, ReplayPruneStats, StagedReplayChunkInput, StagedReplaySegmentRow,
    Storage,
};
use serde::de::{DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufWriter, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex as StdMutex};
use std::thread::JoinHandle;
use tokio::sync::{oneshot, Mutex, Notify, OwnedSemaphorePermit, Semaphore};
use ulid::Ulid;
use uuid::Uuid;

/// Maximum concurrent blocking RTRP chunk validations/writes (`2` fixed OS threads, `<= 4 MiB` peak).
pub const MAX_CONCURRENT_REPLAY_VALIDATIONS: usize = 2;

/// Default bounded deletion batch size for periodic expired replay pruning.
pub const DEFAULT_REPLAY_PRUNE_BATCH_SIZE: usize = 5_000;

/// MIME type for `.rpack` multi-session containers uploaded to S3/Tigris.
pub const RPACK_CONTENT_TYPE: &str = "application/vnd.ratata.rpack+bin";

/// MIME type for raw `RTRP` v1 binary replay streams.
pub const RTRP_CONTENT_TYPE: &str = "application/vnd.ratata.rtrp+bin";

const RPACK_WRITER_BUF_BYTES: usize = 64 * 1024;
const STREAM_READ_CHUNK_BYTES: usize = 8192;
const ZSTD_FRAME_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];

/// JSON response body returned by `POST /api/v1/replay/ingest` (`202 Accepted`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReplayIngestOutcome {
    pub session_id: String,
    pub window_id: String,
    pub chunk_seq: u32,
    pub deduplicated: bool,
}

/// Summary report returned by [`ReplayPipeline::flush_now`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct CompactionReport {
    pub packs_uploaded: usize,
    pub segments_compacted: usize,
    pub bytes_uploaded: u64,
    pub object_keys: Vec<String>,
}

// ============================================================================
// Dedicated Fixed-Thread Replay Worker Pool (Defeats Mimalloc Arena Bloat)
// ============================================================================

type ReplayTask = Box<dyn FnOnce(OwnedSemaphorePermit) + Send + 'static>;

struct ReplayJob {
    permit: OwnedSemaphorePermit,
    task: ReplayTask,
}

struct StartedReplayWorkers {
    tx: Option<Sender<ReplayJob>>,
    handles: Vec<JoinHandle<()>>,
}

impl Drop for StartedReplayWorkers {
    fn drop(&mut self) {
        self.tx.take();
        let current_id = std::thread::current().id();
        for handle in self.handles.drain(..) {
            if handle.thread().id() != current_id {
                let _ = handle.join();
            }
        }
    }
}

struct ReplayWorkPoolInner {
    max_concurrent: usize,
    semaphore: Arc<Semaphore>,
    shutting_down: AtomicBool,
    workers: StdMutex<Option<StartedReplayWorkers>>,
}

/// Dedicated fixed 2-thread OS worker pool (`ratata-replay-work-0..1`) executing replay chunk
/// validation, atomic NVMe staging writes, SQLite segment commits, and `.rpack` compaction on a
/// strictly bounded pair of permanent OS threads rather than Tokio's ephemeral `spawn_blocking`
/// pool — preventing per-thread mimalloc heap proliferation and abandoned page retention under
/// concurrent replay bursts.
#[derive(Clone)]
struct ReplayWorkPool {
    inner: Arc<ReplayWorkPoolInner>,
}

impl ReplayWorkPool {
    fn new(max_concurrent: usize) -> Self {
        let cap = max_concurrent.max(1);
        Self {
            inner: Arc::new(ReplayWorkPoolInner {
                max_concurrent: cap,
                semaphore: Arc::new(Semaphore::new(cap)),
                shutting_down: AtomicBool::new(false),
                workers: StdMutex::new(None),
            }),
        }
    }

    async fn execute<T, F>(&self, f: F) -> Result<T, ApiError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let permit = self
            .inner
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::service_unavailable("replay worker pool unavailable"))?;
        let tx = self.ensure_workers_started()?;
        let (reply_tx, reply_rx) = oneshot::channel::<T>();
        let task: ReplayTask = Box::new(move |permit| {
            let out = f();
            if reply_tx.is_closed() {
                // Caller already cancelled: drop result strictly BEFORE releasing concurrency slot.
                drop(out);
                drop(permit);
                return;
            }
            // Release semaphore permit strictly AFTER all job buffers dropped and BEFORE waking caller.
            drop(permit);
            let _ = reply_tx.send(out);
        });
        let send_res = tx.send(ReplayJob { permit, task });
        // Drop local Sender clone immediately before awaiting so shutdown disconnects cleanly!
        drop(tx);
        send_res.map_err(|_| ApiError::service_unavailable("replay worker pool closed"))?;
        reply_rx
            .await
            .map_err(|_| ApiError::internal("replay worker terminated unexpectedly"))
    }

    fn ensure_workers_started(&self) -> Result<Sender<ReplayJob>, ApiError> {
        let mut guard = self
            .inner
            .workers
            .lock()
            .map_err(|_| ApiError::internal("replay worker pool lock poisoned"))?;
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(ApiError::service_unavailable("replay worker pool closed"));
        }
        if let Some(ref started) = *guard {
            if let Some(ref tx) = started.tx {
                return Ok(tx.clone());
            }
        }
        let (tx, rx) = mpsc::channel::<ReplayJob>();
        let shared_rx: Arc<StdMutex<Receiver<ReplayJob>>> = Arc::new(StdMutex::new(rx));
        let mut handles = Vec::with_capacity(self.inner.max_concurrent);
        for idx in 0..self.inner.max_concurrent {
            let worker_rx = Arc::clone(&shared_rx);
            let handle = std::thread::Builder::new()
                .name(format!("ratata-replay-work-{idx}"))
                .spawn(move || replay_worker_loop(worker_rx))
                .map_err(|_| ApiError::internal("failed to spawn replay worker thread"))?;
            handles.push(handle);
        }
        let tx_clone = tx.clone();
        *guard = Some(StartedReplayWorkers {
            tx: Some(tx),
            handles,
        });
        Ok(tx_clone)
    }

    async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let started = {
            let mut guard = match self.inner.workers.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.take()
        };
        if let Some(started) = started {
            let _ = tokio::task::spawn_blocking(move || drop(started)).await;
        }
    }
}

fn replay_worker_loop(rx: Arc<StdMutex<Receiver<ReplayJob>>>) {
    loop {
        let job = {
            let Ok(guard) = rx.lock() else {
                break;
            };
            match guard.recv() {
                Ok(job) => job,
                Err(_) => break,
            }
        };
        let ReplayJob { permit, task } = job;
        if let Err(payload) =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || task(permit)))
        {
            let msg = payload
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                .unwrap_or("non-string panic payload");
            tracing::warn!(
                panic = msg,
                "replay worker job panicked; keeping worker thread alive"
            );
        }
    }
}

// ============================================================================
// Zero-DOM Streaming Web rrweb NDJSON Validation & Zero-DOM Zstd Transcoding
// ============================================================================

struct StreamingUtf8Validator {
    carry: [u8; 4],
    carry_len: usize,
    invalid: bool,
}

impl StreamingUtf8Validator {
    fn new() -> Self {
        Self {
            carry: [0u8; 4],
            carry_len: 0,
            invalid: false,
        }
    }

    fn feed(&mut self, mut bytes: &[u8]) {
        if self.invalid || bytes.is_empty() {
            return;
        }
        if self.carry_len > 0 {
            while !bytes.is_empty() && self.carry_len < 4 {
                self.carry[self.carry_len] = bytes[0];
                self.carry_len += 1;
                bytes = &bytes[1..];
                match std::str::from_utf8(&self.carry[..self.carry_len]) {
                    Ok(_) => {
                        self.carry_len = 0;
                        break;
                    }
                    Err(e) => {
                        if e.valid_up_to() > 0 {
                            let rem = self.carry_len - e.valid_up_to();
                            self.carry.copy_within(e.valid_up_to()..self.carry_len, 0);
                            self.carry_len = rem;
                            if e.error_len().is_some() {
                                self.invalid = true;
                                return;
                            }
                        } else if e.error_len().is_some() {
                            self.invalid = true;
                            return;
                        }
                    }
                }
            }
            if bytes.is_empty() {
                return;
            }
            if self.carry_len >= 4 {
                self.invalid = true;
                return;
            }
        }

        if let Err(e) = std::str::from_utf8(bytes) {
            if e.error_len().is_some() {
                self.invalid = true;
            } else {
                let tail = &bytes[e.valid_up_to()..];
                if tail.len() >= 4 {
                    self.invalid = true;
                } else {
                    self.carry[..tail.len()].copy_from_slice(tail);
                    self.carry_len = tail.len();
                }
            }
        }
    }

    fn is_invalid(&self) -> bool {
        self.invalid || self.carry_len > 0
    }
}

struct StreamValidationOutcome {
    total_bytes: usize,
    utf8_err: bool,
    ndjson_err: Option<RtrpError>,
}

struct StreamingNdjsonValidator {
    utf8: StreamingUtf8Validator,
    line_buf: Vec<u8>,
    max_cap: usize,
    saw_any_byte: bool,
    ndjson_err: Option<RtrpError>,
}

impl StreamingNdjsonValidator {
    fn new(max_cap: usize) -> Self {
        Self {
            utf8: StreamingUtf8Validator::new(),
            line_buf: Vec::new(),
            max_cap,
            saw_any_byte: false,
            ndjson_err: None,
        }
    }

    fn feed(&mut self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        self.saw_any_byte = true;
        self.utf8.feed(bytes);
        if self.utf8.invalid || self.ndjson_err.is_some() {
            if !self.line_buf.is_empty() {
                self.line_buf.clear();
                self.line_buf.shrink_to_fit();
            }
            return;
        }

        let mut slice = bytes;
        while let Some(nl_pos) = slice.iter().position(|&b| b == b'\n') {
            let seg = &slice[..nl_pos];
            let res = if self.line_buf.is_empty() {
                validate_ndjson_line_bytes(seg)
            } else {
                self.push_line_bytes(seg);
                let r = validate_ndjson_line_bytes(&self.line_buf);
                self.line_buf.clear();
                r
            };
            if let Err(err) = res {
                self.ndjson_err = Some(err);
                self.line_buf.clear();
                self.line_buf.shrink_to_fit();
                return;
            }
            slice = &slice[nl_pos + 1..];
        }

        if !slice.is_empty() {
            self.push_line_bytes(slice);
        }
    }

    fn push_line_bytes(&mut self, bytes: &[u8]) {
        let needed = self.line_buf.len().saturating_add(bytes.len());
        if self.line_buf.capacity() < needed {
            let doubled = self.line_buf.capacity().max(8192).saturating_mul(2);
            let target = doubled.min(self.max_cap).max(needed);
            self.line_buf.reserve_exact(target - self.line_buf.len());
        }
        self.line_buf.extend_from_slice(bytes);
    }

    fn finish(mut self, total_bytes: usize) -> StreamValidationOutcome {
        let utf8_err = self.utf8.is_invalid();
        if !utf8_err && self.ndjson_err.is_none() && self.saw_any_byte && !self.line_buf.is_empty()
        {
            if let Err(err) = validate_ndjson_line_bytes(&self.line_buf) {
                self.ndjson_err = Some(err);
            }
        }
        StreamValidationOutcome {
            total_bytes,
            utf8_err,
            ndjson_err: self.ndjson_err,
        }
    }
}

fn validate_ndjson_line_bytes(raw_line: &[u8]) -> Result<(), RtrpError> {
    let line_bytes = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
    let line = std::str::from_utf8(line_bytes).map_err(|_| RtrpError::InvalidUtf8)?;
    validate_ndjson_json_object_line(line)
}

struct ZeroDomJsonKey;

impl<'de> DeserializeSeed<'de> for ZeroDomJsonKey {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_str(self)
    }
}

impl<'de> Visitor<'de> for ZeroDomJsonKey {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON object key string")
    }

    fn visit_borrowed_str<E>(self, _v: &'de str) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_str<E>(self, _v: &str) -> Result<Self::Value, E> {
        Ok(())
    }
}

struct ZeroDomJsonValue;

impl<'de> DeserializeSeed<'de> for ZeroDomJsonValue {
    type Value = ();

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for ZeroDomJsonValue {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("any valid JSON value")
    }

    fn visit_bool<E>(self, _v: bool) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_i64<E>(self, _v: i64) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_u64<E>(self, _v: u64) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_f64<E>(self, _v: f64) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_unit<E>(self) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_borrowed_str<E>(self, _v: &'de str) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_str<E>(self, _v: &str) -> Result<Self::Value, E> {
        Ok(())
    }

    fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
    where
        A: SeqAccess<'de>,
    {
        while seq.next_element_seed(ZeroDomJsonValue)?.is_some() {}
        Ok(())
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        while map.next_key_seed(ZeroDomJsonKey)?.is_some() {
            map.next_value_seed(ZeroDomJsonValue)?;
        }
        Ok(())
    }
}

struct ZeroDomJsonObjectRoot;

impl<'de> Visitor<'de> for ZeroDomJsonObjectRoot {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON object")
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        while map.next_key_seed(ZeroDomJsonKey)?.is_some() {
            map.next_value_seed(ZeroDomJsonValue)?;
        }
        Ok(())
    }
}

/// Validates a single non-empty NDJSON line as a complete RFC 8259 JSON object using a
/// zero-DOM `serde::de::Visitor` + `DeserializeSeed` driven through `deserialize_any`
/// (exact 128 recursion-depth, `f64` overflow, and UTF-16 surrogate validation parity with
/// `ratata-core`'s `serde_json::Value` decode, with zero DOM heap allocation).
fn validate_ndjson_json_object_line(line: &str) -> Result<(), RtrpError> {
    if line.is_empty() {
        return Err(RtrpError::InvalidNdjson("empty NDJSON line".into()));
    }
    let mut de = serde_json::Deserializer::from_str(line);
    Deserializer::deserialize_any(&mut de, ZeroDomJsonObjectRoot)
        .map_err(|e| RtrpError::InvalidNdjson(e.to_string()))?;
    de.end()
        .map_err(|e| RtrpError::InvalidNdjson(e.to_string()))?;
    Ok(())
}

fn validate_web_ndjson_slice(raw: &[u8]) -> Result<(), RtrpError> {
    let text = std::str::from_utf8(raw).map_err(|_| RtrpError::InvalidUtf8)?;
    if text.is_empty() {
        return Ok(());
    }
    let stripped = text.strip_suffix('\n').unwrap_or(text);
    for raw_line in stripped.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        validate_ndjson_json_object_line(line)?;
    }
    Ok(())
}

fn stream_validate_ndjson<R: Read>(
    reader: &mut R,
    cap: usize,
    declared_uncompressed_len: u32,
) -> Result<StreamValidationOutcome, RtrpError> {
    let mut validator = StreamingNdjsonValidator::new(cap);
    let mut total_bytes: usize = 0;
    let mut chunk = [0u8; STREAM_READ_CHUNK_BYTES];

    loop {
        let remaining = cap - total_bytes;
        if remaining == 0 {
            let mut probe = [0u8; 1];
            loop {
                match reader.read(&mut probe) {
                    Ok(0) => return Ok(validator.finish(total_bytes)),
                    Ok(_) => {
                        return Err(RtrpError::DecompressedOverflow {
                            declared: declared_uncompressed_len,
                            max: MAX_UNCOMPRESSED_LEN,
                        });
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
                }
            }
        }

        let to_read = chunk.len().min(remaining);
        let n = match reader.read(&mut chunk[..to_read]) {
            Ok(0) => return Ok(validator.finish(total_bytes)),
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
        };

        if total_bytes + n > cap {
            return Err(RtrpError::DecompressedOverflow {
                declared: declared_uncompressed_len,
                max: MAX_UNCOMPRESSED_LEN,
            });
        }
        total_bytes += n;
        validator.feed(&chunk[..n]);
    }
}

fn finish_stream_validation(
    outcome: StreamValidationOutcome,
    declared: usize,
    declared_uncompressed_len: u32,
) -> Result<(), RtrpError> {
    if outcome.total_bytes > declared || outcome.total_bytes > MAX_UNCOMPRESSED_LEN as usize {
        return Err(RtrpError::DecompressedOverflow {
            declared: declared_uncompressed_len,
            max: MAX_UNCOMPRESSED_LEN,
        });
    }
    if outcome.total_bytes < declared {
        return Err(RtrpError::DecompressedLengthMismatch {
            declared: declared_uncompressed_len,
            actual: outcome.total_bytes,
        });
    }
    if outcome.utf8_err {
        return Err(RtrpError::InvalidUtf8);
    }
    if let Some(err) = outcome.ndjson_err {
        return Err(err);
    }
    Ok(())
}

fn validate_web_ndjson_compressed(
    compressed: &[u8],
    codec: Compression,
    declared_uncompressed_len: u32,
) -> Result<(), RtrpError> {
    let declared = declared_uncompressed_len as usize;
    let max_cap = MAX_UNCOMPRESSED_LEN as usize;
    let cap = declared.min(max_cap);

    match codec {
        Compression::None => {
            if compressed.len() != declared {
                return Err(RtrpError::LengthMismatch {
                    uncompressed: declared_uncompressed_len,
                    compressed: compressed.len() as u32,
                });
            }
            validate_web_ndjson_slice(compressed)
        }
        Compression::DeflateRaw => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "empty deflate stream".into(),
                ));
            }
            let mut dec = DeflateDecoder::new(compressed);
            let outcome = stream_validate_ndjson(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after deflate stream".into(),
                ));
            }
            finish_stream_validation(outcome, declared, declared_uncompressed_len)
        }
        Compression::Gzip => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed("empty gzip stream".into()));
            }
            let mut dec = MultiGzDecoder::new(compressed);
            let outcome = stream_validate_ndjson(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after gzip stream".into(),
                ));
            }
            finish_stream_validation(outcome, declared, declared_uncompressed_len)
        }
        Compression::Zstd => {
            if compressed.len() < 4 || compressed[..4] != ZSTD_FRAME_MAGIC {
                return Err(RtrpError::DecompressionFailed(
                    "invalid or non-standard zstd frame header".into(),
                ));
            }
            let mut inner = zstd::stream::read::Decoder::with_buffer(compressed)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            inner
                .window_log_max(ZSTD_WINDOW_LOG_MAX)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            let mut inner = inner.single_frame();
            let outcome = stream_validate_ndjson(&mut inner, cap, declared_uncompressed_len)?;
            if !inner.finish().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after zstd frame".into(),
                ));
            }
            finish_stream_validation(outcome, declared, declared_uncompressed_len)
        }
    }
}

/// Validates a complete `RTRP` v1 wire frame for ingestion:
/// - For `CaptureMode::WebRrwebNdjson`, verifies header/CRC via `ratata_core::rtrp::validate_header_and_crc`
///   and performs zero-DOM streaming decompression + `Visitor`/`DeserializeSeed` NDJSON object validation
///   (exact parity with `ratata-core` while avoiding `serde_json::Value` DOM & `Vec<String>` bloat).
/// - For Mobile wireframe/tile modes, delegates to `ratata_core::rtrp::decode_chunk_detailed` so
///   every mobile privacy, masking, `WIN_FLAG_SECURE`, and structural check runs unmodified.
pub(crate) fn validate_rtrp_chunk_for_ingest(
    wire_bytes: &[u8],
) -> Result<RtrpWireHeader, RtrpError> {
    let preview = parse_header(wire_bytes)?;
    match preview.meta.capture_mode {
        CaptureMode::WebRrwebNdjson => {
            let wh = validate_header_and_crc(wire_bytes)?;
            let payload_end = wh.payload_offset + wh.compressed_len as usize;
            let compressed = &wire_bytes[wh.payload_offset..payload_end];
            validate_web_ndjson_compressed(compressed, wh.meta.compression, wh.uncompressed_len)?;
            Ok(wh)
        }
        CaptureMode::MobileWireframe | CaptureMode::MobileWireframeTiles => {
            let (wh, chunk, raw_payload) = decode_chunk_detailed(wire_bytes)?;
            drop(chunk);
            drop(raw_payload);
            Ok(wh)
        }
    }
}

fn read_bounded_bytes_strict<R: Read>(
    reader: &mut R,
    cap: usize,
    declared_uncompressed_len: u32,
) -> Result<Vec<u8>, RtrpError> {
    let initial_cap = cap.min(MAX_DECOMPRESS_INITIAL_CAP);
    let mut out = Vec::with_capacity(initial_cap);
    let mut chunk = [0u8; STREAM_READ_CHUNK_BYTES];

    loop {
        let remaining = cap - out.len();
        if remaining == 0 {
            let mut probe = [0u8; 1];
            loop {
                match reader.read(&mut probe) {
                    Ok(0) => return Ok(out),
                    Ok(_) => {
                        return Err(RtrpError::DecompressedOverflow {
                            declared: declared_uncompressed_len,
                            max: MAX_UNCOMPRESSED_LEN,
                        });
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
                }
            }
        }

        let to_read = chunk.len().min(remaining);
        let n = match reader.read(&mut chunk[..to_read]) {
            Ok(0) => return Ok(out),
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(RtrpError::DecompressionFailed(e.to_string())),
        };

        if out.len() + n > cap {
            return Err(RtrpError::DecompressedOverflow {
                declared: declared_uncompressed_len,
                max: MAX_UNCOMPRESSED_LEN,
            });
        }
        if out.capacity() < out.len() + n {
            let doubled = out
                .capacity()
                .max(MAX_DECOMPRESS_INITIAL_CAP)
                .saturating_mul(2);
            let target = doubled.min(cap).max(out.len() + n);
            out.reserve_exact(target - out.len());
        }
        out.extend_from_slice(&chunk[..n]);
    }
}

fn decompress_payload_for_transcode(
    compressed: &[u8],
    codec: Compression,
    declared_uncompressed_len: u32,
) -> Result<Vec<u8>, RtrpError> {
    let declared = declared_uncompressed_len as usize;
    let max_cap = MAX_UNCOMPRESSED_LEN as usize;
    let cap = declared.min(max_cap);

    let out = match codec {
        Compression::None => {
            if compressed.len() != declared {
                return Err(RtrpError::LengthMismatch {
                    uncompressed: declared_uncompressed_len,
                    compressed: compressed.len() as u32,
                });
            }
            compressed.to_vec()
        }
        Compression::DeflateRaw => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "empty deflate stream".into(),
                ));
            }
            let mut dec = DeflateDecoder::new(compressed);
            let buf = read_bounded_bytes_strict(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after deflate stream".into(),
                ));
            }
            buf
        }
        Compression::Gzip => {
            if compressed.is_empty() {
                return Err(RtrpError::DecompressionFailed("empty gzip stream".into()));
            }
            let mut dec = MultiGzDecoder::new(compressed);
            let buf = read_bounded_bytes_strict(&mut dec, cap, declared_uncompressed_len)?;
            if !dec.into_inner().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after gzip stream".into(),
                ));
            }
            buf
        }
        Compression::Zstd => {
            if compressed.len() < 4 || compressed[..4] != ZSTD_FRAME_MAGIC {
                return Err(RtrpError::DecompressionFailed(
                    "invalid or non-standard zstd frame header".into(),
                ));
            }
            let mut inner = zstd::stream::read::Decoder::with_buffer(compressed)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            inner
                .window_log_max(ZSTD_WINDOW_LOG_MAX)
                .map_err(|e| RtrpError::DecompressionFailed(e.to_string()))?;
            let mut inner = inner.single_frame();
            let buf = read_bounded_bytes_strict(&mut inner, cap, declared_uncompressed_len)?;
            if !inner.finish().is_empty() {
                return Err(RtrpError::DecompressionFailed(
                    "trailing bytes after zstd frame".into(),
                ));
            }
            buf
        }
    };

    if out.len() > declared || out.len() > max_cap {
        return Err(RtrpError::DecompressedOverflow {
            declared: declared_uncompressed_len,
            max: MAX_UNCOMPRESSED_LEN,
        });
    }
    if out.len() < declared {
        return Err(RtrpError::DecompressedLengthMismatch {
            declared: declared_uncompressed_len,
            actual: out.len(),
        });
    }
    Ok(out)
}

/// Zero-DOM Zstd transcoder for already-validated staged `.rtrp` chunks during `.rpack` compaction.
///
/// Returns `Ok(Some(zstd_wire_bytes))` ONLY when source compression != `Zstd` AND the transcoded
/// wire frame strictly shrinks (`< raw.len()`). Produces bit-for-bit identical output to
/// `ratata_core::rtrp::transcode_compression(raw, Compression::Zstd)` without building a
/// `serde_json::Value` DOM or mobile AST.
fn transcode_to_zstd_zero_dom(raw: &[u8]) -> Result<Option<Vec<u8>>, RtrpError> {
    let wh = validate_header_and_crc(raw)?;
    if wh.meta.compression == Compression::Zstd {
        return Ok(None);
    }

    let payload_end = wh.payload_offset + wh.compressed_len as usize;
    let compressed_in = &raw[wh.payload_offset..payload_end];
    let zstd_payload = if wh.meta.compression == Compression::None {
        // Zero-copy compression directly from uncompressed slice (no intermediate copy!).
        zstd::bulk::compress(compressed_in, ZSTD_DEFAULT_LEVEL)
            .map_err(|e| RtrpError::CompressionFailed(e.to_string()))?
    } else {
        let decompressed = decompress_payload_for_transcode(
            compressed_in,
            wh.meta.compression,
            wh.uncompressed_len,
        )?;
        let z = zstd::bulk::compress(&decompressed, ZSTD_DEFAULT_LEVEL)
            .map_err(|e| RtrpError::CompressionFailed(e.to_string()))?;
        drop(decompressed);
        z
    };

    if zstd_payload.len() > MAX_COMPRESSED_LEN as usize {
        return Err(RtrpError::CompressedTooLarge {
            actual: zstd_payload.len() as u32,
            max: MAX_COMPRESSED_LEN,
        });
    }

    let trailer_len = if wh.meta.has_crc32 { RTRP_CRC32_LEN } else { 0 };
    let new_total_len = wh
        .payload_offset
        .saturating_add(zstd_payload.len())
        .saturating_add(trailer_len);
    if new_total_len >= raw.len() {
        return Ok(None);
    }

    let header_body_start = RTRP_PREFIX_LEN + RTRP_HEADER_LEN_FIELD_SIZE;
    let sdk_ver_len = usize::from(raw[header_body_start + 60]);
    let comp_len_offset = header_body_start + 61 + sdk_ver_len + 4;
    if comp_len_offset + 4 > wh.payload_offset {
        return Err(RtrpError::IntegerOutOfRange);
    }

    let mut out = Vec::with_capacity(new_total_len);
    out.extend_from_slice(&raw[..wh.payload_offset]);
    out[5] = (out[5] & !0x03) | (Compression::Zstd.to_u8() & 0x03);
    out[comp_len_offset..comp_len_offset + 4]
        .copy_from_slice(&(zstd_payload.len() as u32).to_le_bytes());
    out.extend_from_slice(&zstd_payload);
    if wh.meta.has_crc32 {
        let crc = crc32fast::hash(&out);
        out.extend_from_slice(&crc.to_le_bytes());
    }
    Ok(Some(out))
}

// ============================================================================
// Staging Temp File & Quota Guards
// ============================================================================

struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }

    fn into_async(mut self) -> AsyncTempFileGuard {
        AsyncTempFileGuard {
            path: self.path.take(),
        }
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = std::fs::remove_file(&path);
        }
    }
}

/// Async-safe RAII temp-file guard mirroring `backups::AsyncTempFileGuard`:
/// - `cleanup_async().await` disarms and immediately spawns `tokio::task::spawn_blocking` BEFORE
///   awaiting so even if cancelled mid-await, the blocking unlink still runs to completion.
/// - `Drop` offloads unlink onto `spawn_blocking` when inside a Tokio runtime so async worker
///   threads are never blocked and temp `.rpack` files are never leaked.
struct AsyncTempFileGuard {
    path: Option<PathBuf>,
}

impl AsyncTempFileGuard {
    async fn cleanup_async(&mut self) {
        if let Some(path) = self.path.take() {
            let task = tokio::task::spawn_blocking(move || {
                let _ = std::fs::remove_file(&path);
            });
            let _ = task.await;
        }
    }
}

impl Drop for AsyncTempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    let _ = std::fs::remove_file(&path);
                });
            } else {
                let _ = std::fs::remove_file(&path);
            }
        }
    }
}

// ============================================================================
// Path-Based Staging Pin Registry (Zero-Idle-FD Compaction Unlink Deferral)
// ============================================================================

#[derive(Default)]
struct StagingPinState {
    pins: HashMap<String, usize>,
    deferred_unlinks: HashMap<String, (PathBuf, u64)>,
    unlinking: HashSet<String>,
}

struct StagingPinRegistryInner {
    state: StdMutex<StagingPinState>,
    staged_bytes: Arc<AtomicU64>,
}

/// Coordinates active `/stream` readers with `.rpack` compaction and expiration pruning using
/// nanosecond-locked in-memory path refcounts (**zero idle file descriptors**):
/// - Active readers pin each staged `rel_path` before committing HTTP `200`/`206` headers without
///   holding open FDs across segments.
/// - Compaction/pruning commits SQLite first, then calls [`Self::unlink_or_defer`]: unpinned files
///   unlink synchronously immediately; pinned files defer their physical `unlink()` and
///   `staged_bytes` release until the last [`StagingPinGuard`] drops.
/// - Once a file enters `deferred_unlinks` or `unlinking`, new [`Self::try_pin`] calls return
///   `None` so new readers refresh directly to the already-committed `.rpack` without ever starving
///   deferred cleanup.
#[derive(Clone)]
struct StagingPinRegistry {
    inner: Arc<StagingPinRegistryInner>,
}

impl StagingPinRegistry {
    fn new(staged_bytes: Arc<AtomicU64>) -> Self {
        Self {
            inner: Arc::new(StagingPinRegistryInner {
                state: StdMutex::new(StagingPinState::default()),
                staged_bytes,
            }),
        }
    }

    fn try_pin(&self, rel_path: &str) -> Option<StagingPinGuard> {
        let mut state = match self.inner.state.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if state.unlinking.contains(rel_path) || state.deferred_unlinks.contains_key(rel_path) {
            return None;
        }
        *state.pins.entry(rel_path.to_owned()).or_insert(0) += 1;
        Some(StagingPinGuard {
            registry: self.clone(),
            rel_path: Some(rel_path.to_owned()),
        })
    }

    fn unlink_or_defer(&self, rel_path: &str, full_path: PathBuf, fallback_bytes: u64) {
        {
            let mut state = match self.inner.state.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            if state.unlinking.contains(rel_path) || state.deferred_unlinks.contains_key(rel_path) {
                return;
            }
            if state.pins.get(rel_path).copied().unwrap_or(0) > 0 {
                state
                    .deferred_unlinks
                    .insert(rel_path.to_owned(), (full_path, fallback_bytes));
                return;
            }
            state.unlinking.insert(rel_path.to_owned());
        }
        self.finish_unlink_now(rel_path, &full_path, fallback_bytes);
    }

    fn finish_unlink_now(&self, rel_path: &str, full_path: &Path, fallback_bytes: u64) {
        struct UnlinkingClearGuard<'a> {
            registry: &'a StagingPinRegistry,
            rel_path: &'a str,
        }
        impl Drop for UnlinkingClearGuard<'_> {
            fn drop(&mut self) {
                let mut state = match self.registry.inner.state.lock() {
                    Ok(g) => g,
                    Err(poisoned) => poisoned.into_inner(),
                };
                state.unlinking.remove(self.rel_path);
            }
        }
        let _clear_guard = UnlinkingClearGuard {
            registry: self,
            rel_path,
        };

        let disk_len = std::fs::metadata(full_path)
            .map(|m| m.len())
            .unwrap_or(fallback_bytes);
        match std::fs::remove_file(full_path) {
            Ok(()) => {
                saturating_sub_atomic(&self.inner.staged_bytes, disk_len);
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                // Already removed elsewhere; do NOT double-subtract from `staged_bytes`.
            }
            Err(err) => {
                tracing::warn!(
                    rel_path = %rel_path,
                    error = %err,
                    "failed to unlink staged replay file"
                );
            }
        }
    }

    async fn sweep_unpinned_deferred(&self) {
        let ready: Vec<(String, PathBuf, u64)> = {
            let mut state = match self.inner.state.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            let ready_keys: Vec<String> = state
                .deferred_unlinks
                .keys()
                .filter(|k| state.pins.get(*k).copied().unwrap_or(0) == 0)
                .cloned()
                .collect();
            let mut out = Vec::with_capacity(ready_keys.len());
            for key in ready_keys {
                if let Some((full_path, fallback_bytes)) = state.deferred_unlinks.remove(&key) {
                    state.unlinking.insert(key.clone());
                    out.push((key, full_path, fallback_bytes));
                }
            }
            out
        };
        if !ready.is_empty() {
            let registry = self.clone();
            let _ = tokio::task::spawn_blocking(move || {
                for (rel_path, full_path, fallback_bytes) in ready {
                    registry.finish_unlink_now(&rel_path, &full_path, fallback_bytes);
                }
            })
            .await;
        }
    }
}

/// RAII path-based pin keeping a staged `.rtrp` file intact on NVMe while an active `/stream`
/// reader serves it (using zero idle FDs). Dropping the last guard triggers deferred unlink and
/// exact `staged_bytes` release if compaction or pruning already committed SQLite removal.
pub struct StagingPinGuard {
    registry: StagingPinRegistry,
    rel_path: Option<String>,
}

impl std::fmt::Debug for StagingPinGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StagingPinGuard")
            .field("rel_path", &self.rel_path)
            .finish()
    }
}

impl Drop for StagingPinGuard {
    fn drop(&mut self) {
        let Some(rel_path) = self.rel_path.take() else {
            return;
        };
        let deferred = {
            let mut state = match self.registry.inner.state.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Some(count) = state.pins.get_mut(&rel_path) {
                *count = count.saturating_sub(1);
                if *count == 0 {
                    state.pins.remove(&rel_path);
                } else {
                    return;
                }
            } else {
                return;
            }
            if let Some((full_path, fallback_bytes)) = state.deferred_unlinks.remove(&rel_path) {
                state.unlinking.insert(rel_path.clone());
                Some((full_path, fallback_bytes))
            } else {
                None
            }
        };
        if let Some((full_path, fallback_bytes)) = deferred {
            let registry = self.registry.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn_blocking(move || {
                    registry.finish_unlink_now(&rel_path, &full_path, fallback_bytes);
                });
            } else {
                registry.finish_unlink_now(&rel_path, &full_path, fallback_bytes);
            }
        }
    }
}

struct StagingByteReservation {
    counter: Arc<AtomicU64>,
    bytes: u64,
    committed: bool,
}

impl StagingByteReservation {
    fn try_reserve(counter: &Arc<AtomicU64>, max_bytes: u64, needed: u64) -> Option<Self> {
        let mut cur = counter.load(Ordering::Acquire);
        loop {
            let next = cur.checked_add(needed)?;
            if next > max_bytes {
                return None;
            }
            match counter.compare_exchange_weak(cur, next, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => {
                    return Some(Self {
                        counter: Arc::clone(counter),
                        bytes: needed,
                        committed: false,
                    });
                }
                Err(actual) => cur = actual,
            }
        }
    }

    fn commit(&mut self) {
        self.committed = true;
    }
}

impl Drop for StagingByteReservation {
    fn drop(&mut self) {
        if !self.committed {
            saturating_sub_atomic(&self.counter, self.bytes);
        }
    }
}

fn saturating_sub_atomic(counter: &Arc<AtomicU64>, delta: u64) {
    if delta == 0 {
        return;
    }
    let mut cur = counter.load(Ordering::Acquire);
    while let Err(actual) = counter.compare_exchange_weak(
        cur,
        cur.saturating_sub(delta),
        Ordering::AcqRel,
        Ordering::Acquire,
    ) {
        cur = actual;
    }
}

/// Manages validated NVMe replay chunk staging, hard `64 MiB` disk ceiling, O(1) RAM streaming
/// `.rpack` compaction to S3/Tigris, and expired segment cleanup on a fixed 2-thread OS worker pool.
#[derive(Clone)]
pub struct ReplayPipeline {
    storage: Storage,
    blob_store: DynBlobStore,
    staging_dir: PathBuf,
    tmp_dir: PathBuf,
    config: ReplayPipelineConfig,
    work_pool: ReplayWorkPool,
    staged_bytes: Arc<AtomicU64>,
    staging_pins: StagingPinRegistry,
    compact_lock: Arc<Mutex<()>>,
    flush_notify: Arc<Notify>,
}

impl std::fmt::Debug for ReplayPipeline {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ReplayPipeline")
            .field("staging_dir", &self.staging_dir)
            .field("config", &self.config)
            .field("staged_bytes", &self.staged_bytes())
            .finish()
    }
}

impl ReplayPipeline {
    /// Async initializer offloading crash-recovery `.tmp` cleanup and initial disk scan onto
    /// `tokio::task::spawn_blocking` so startup never blocks Tokio worker threads.
    pub async fn init(
        storage: Storage,
        blob_store: DynBlobStore,
        data_dir: PathBuf,
        config: ReplayPipelineConfig,
    ) -> anyhow::Result<Self> {
        tokio::task::spawn_blocking(move || Self::new(storage, blob_store, &data_dir, config))
            .await
            .map_err(|e| anyhow::anyhow!("replay pipeline init task failed: {e}"))?
    }

    /// Initializes staging/tmp directories, cleans up orphaned `.tmp` staging files left from
    /// prior crashes, and computes initial staged bytes from disk.
    pub fn new(
        storage: Storage,
        blob_store: DynBlobStore,
        data_dir: &Path,
        config: ReplayPipelineConfig,
    ) -> anyhow::Result<Self> {
        let staging_dir = data_dir.join("replay_staging");
        let tmp_dir = data_dir.join("tmp");
        std::fs::create_dir_all(&staging_dir)?;
        std::fs::create_dir_all(&tmp_dir)?;

        cleanup_staging_tmp_files(&staging_dir);
        let initial_staged = dir_size_bytes(&staging_dir);

        let staged_bytes = Arc::new(AtomicU64::new(initial_staged));
        let staging_pins = StagingPinRegistry::new(Arc::clone(&staged_bytes));

        Ok(Self {
            storage,
            blob_store,
            staging_dir,
            tmp_dir,
            config,
            work_pool: ReplayWorkPool::new(MAX_CONCURRENT_REPLAY_VALIDATIONS),
            staged_bytes,
            staging_pins,
            compact_lock: Arc::new(Mutex::new(())),
            flush_notify: Arc::new(Notify::new()),
        })
    }

    /// Returns the root NVMe replay staging directory (`{data_dir}/replay_staging`).
    pub fn staging_dir(&self) -> &Path {
        &self.staging_dir
    }

    /// Attempts to pin a staged `.rtrp` relative path against concurrent compaction/pruning
    /// `unlink()` without holding any file descriptor. Returns `None` if compaction or pruning
    /// has already claimed the file for removal (caller should refresh from SQLite).
    pub fn try_pin_staged_file(&self, rel_path: &str) -> Option<StagingPinGuard> {
        self.staging_pins.try_pin(rel_path)
    }

    /// Returns current tracked staged bytes on NVMe.
    pub fn staged_bytes(&self) -> u64 {
        self.staged_bytes.load(Ordering::Acquire)
    }

    /// Returns the pipeline configuration.
    pub fn config(&self) -> &ReplayPipelineConfig {
        &self.config
    }

    /// Returns the compaction wake notifier shared with the background compactor loop.
    pub fn flush_notifier(&self) -> Arc<Notify> {
        Arc::clone(&self.flush_notify)
    }

    /// Signals the background `.rpack` compactor to flush staged chunks immediately.
    pub fn notify_flush(&self) {
        self.flush_notify.notify_one();
    }

    /// Gracefully stops the dedicated 2-thread replay worker pool and sweeps any unreferenced
    /// deferred staged-file unlinks.
    pub async fn shutdown(&self) {
        self.work_pool.shutdown().await;
        self.staging_pins.sweep_unpinned_deferred().await;
    }

    /// Validates and stages a contiguous `RTRP` v1 binary chunk on the fixed 2-thread
    /// [`ReplayWorkPool`].
    pub async fn ingest_chunk(
        &self,
        project_id: ProjectId,
        wire_bytes: Bytes,
        body_guard: BodyBytePermitGuard,
    ) -> Result<ReplayIngestOutcome, ApiError> {
        let total_len = wire_bytes.len();
        let mut chunks = VecDeque::with_capacity(1);
        if !wire_bytes.is_empty() {
            chunks.push_back(wire_bytes);
        }
        self.ingest_chunk_body(
            project_id,
            BoundedBodyChunks {
                chunks,
                total_len,
                guard: body_guard,
            },
        )
        .await
    }

    /// Validates an incoming chunked `RTRP` v1 binary body (catching deceptive zip-bombs,
    /// privacy violations, `WIN_FLAG_SECURE` leaks, invalid NDJSON, and CRC flips), enforces
    /// the hard NVMe staging ceiling (`429 Retry-After: 5`), writes atomically to a unique
    /// ULID-suffixed staging file (100% race-free under concurrent duplicate retries), drops
    /// `wire_bytes` and `body_guard` on the SAME fixed OS thread, records metadata in SQLite,
    /// and triggers compaction when staged bytes `>= flush_bytes`.
    pub async fn ingest_chunk_body(
        &self,
        project_id: ProjectId,
        body: BoundedBodyChunks,
    ) -> Result<ReplayIngestOutcome, ApiError> {
        if body.total_len == 0 {
            return Err(ApiError::bad_request_with_code(
                "empty replay chunk payload",
                "truncated",
            ));
        }

        let staging_dir = self.staging_dir.clone();
        let storage = self.storage.clone();
        let flush_notify = Arc::clone(&self.flush_notify);
        let staged_bytes_counter = Arc::clone(&self.staged_bytes);
        let max_staging = self.config.staging_max_bytes as u64;
        let flush_bytes = self.config.flush_bytes as u64;
        let now_ms = Utc::now().timestamp_millis();

        // Execute flattening, zero-DOM RTRP validation, staging quota reservation, atomic disk
        // write, wire buffer drop, rename, and SQLite commit inside ONE work item on ONE of our
        // 2 fixed `ratata-replay-work` OS threads — zero Tokio `spawn_blocking` hops and zero
        // cross-thread large-buffer transfers!
        self.work_pool
            .execute(move || {
                let BoundedBodyChunks {
                    chunks,
                    total_len,
                    guard: body_guard,
                } = body;

                // Flatten strictly inside the fixed worker thread so allocation & drop stay on
                // the exact same OS thread's mimalloc heap!
                let wire_bytes = flatten_body_chunks(chunks, total_len);
                let chunk_len_u64 = wire_bytes.len() as u64;

                // 1. Validate complete RTRP v1 frame (zero-DOM streaming for Web NDJSON, full
                //    privacy/masking/WIN_FLAG_SECURE decode for Mobile).
                let wire_header =
                    validate_rtrp_chunk_for_ingest(&wire_bytes).map_err(ApiError::from)?;

                let start_ts_ms = i64::try_from(wire_header.meta.base_ts_ms).map_err(|_| {
                    ApiError::bad_request("replay chunk base_ts_ms exceeds i64::MAX")
                })?;
                let end_ts_ms = i64::try_from(wire_header.meta.end_ts_ms).map_err(|_| {
                    ApiError::bad_request("replay chunk end_ts_ms exceeds i64::MAX")
                })?;

                // 2. Enforce hard NVMe staging ceiling BEFORE writing to disk.
                let Some(mut reservation) = StagingByteReservation::try_reserve(
                    &staged_bytes_counter,
                    max_staging,
                    chunk_len_u64,
                ) else {
                    drop(wire_bytes);
                    drop(body_guard);
                    flush_notify.notify_one();
                    return Err(ApiError::rate_limited_with_message(
                        "replay staging buffer saturated; compaction triggered",
                        5,
                    ));
                };

                // 3. Atomic write into unique ULID-suffixed path under `{staging_dir}/{project_id}/`
                //    followed by idempotent SQLite commit (zero overwrite/unlink races on retries!).
                let file_ulid = Ulid::generate();
                let session_hex = hex::encode(wire_header.meta.session_id);
                let window_hex = hex::encode(wire_header.meta.window_id);
                let chunk_seq = wire_header.meta.chunk_seq;
                let rel_dir = project_id.to_string();
                let rel_filename =
                    format!("{session_hex}_{window_hex}_{chunk_seq:010}_{file_ulid}.rtrp");
                let staging_rel_path = format!("{rel_dir}/{rel_filename}");

                let platform_u8 = wire_header.meta.platform.to_u8();
                let capture_mode_u8 = wire_header.meta.capture_mode.to_u8();
                let viewport_w = wire_header.meta.viewport_w;
                let viewport_h = wire_header.meta.viewport_h;
                let has_full_snapshot = wire_header.meta.has_full_snapshot;
                let session_id_bytes = wire_header.meta.session_id;
                let window_id_bytes = wire_header.meta.window_id;
                drop(wire_header);

                let project_dir = staging_dir.join(&rel_dir);
                std::fs::create_dir_all(&project_dir).map_err(|e| {
                    ApiError::internal(format!("failed to create replay staging dir: {e}"))
                })?;

                let tmp_path = project_dir.join(format!(".{file_ulid}.tmp"));
                let final_path = project_dir.join(&rel_filename);
                let mut tmp_guard = TempFileGuard::new(tmp_path.clone());

                {
                    let mut f = File::create(&tmp_path).map_err(|e| {
                        ApiError::internal(format!("failed to create staged replay temp file: {e}"))
                    })?;
                    f.write_all(&wire_bytes).map_err(|e| {
                        ApiError::internal(format!("failed to write staged replay chunk: {e}"))
                    })?;
                    f.flush().map_err(|e| {
                        ApiError::internal(format!("failed to flush staged replay chunk: {e}"))
                    })?;
                }

                // Release HTTP body wire buffer & global body-byte permit immediately on this same
                // fixed worker thread right after disk write!
                drop(wire_bytes);
                drop(body_guard);

                std::fs::rename(&tmp_path, &final_path).map_err(|e| {
                    ApiError::internal(format!("failed to publish staged replay chunk: {e}"))
                })?;
                tmp_guard.disarm();
                let mut final_guard = TempFileGuard::new(final_path);

                let input = StagedReplayChunkInput {
                    project_id,
                    session_id: session_id_bytes,
                    window_id: window_id_bytes,
                    chunk_seq,
                    staging_rel_path,
                    byte_len: chunk_len_u64,
                    start_ts_ms,
                    end_ts_ms,
                    platform: platform_u8,
                    capture_mode: capture_mode_u8,
                    viewport_w,
                    viewport_h,
                    has_full_snapshot,
                    now_ms,
                };

                match storage.record_staged_replay_chunk(&input) {
                    Ok(outcome) => {
                        if !outcome.deduplicated {
                            final_guard.disarm();
                            reservation.commit();
                            if staged_bytes_counter.load(Ordering::Acquire) >= flush_bytes {
                                flush_notify.notify_one();
                            }
                        } else {
                            // Duplicate retry: unlink ONLY our unique ULID file BEFORE releasing
                            // reserved quota bytes so disk usage never exceeds `staging_max_bytes`.
                            drop(final_guard);
                            drop(reservation);
                        }
                        Ok(ReplayIngestOutcome {
                            session_id: Uuid::from_bytes(session_id_bytes).hyphenated().to_string(),
                            window_id: Uuid::from_bytes(window_id_bytes).hyphenated().to_string(),
                            chunk_seq,
                            deduplicated: outcome.deduplicated,
                        })
                    }
                    Err(err) => {
                        drop(final_guard);
                        drop(reservation);
                        Err(ApiError::from(err))
                    }
                }
            })
            .await?
    }

    /// Compacts all currently staged NVMe `.rtrp` segments into per-project `.rpack` containers
    /// using O(1) RAM streaming (`RpackWriter` -> 64 KiB `BufWriter` -> 1 `BlobStore::put_file`),
    /// commits updated `(object_key, byte_offset, byte_len)` atomically in SQLite ONLY AFTER
    /// upload succeeds, then unlinks compacted staged files and removes temp `.rpack`.
    pub async fn flush_now(&self) -> Result<CompactionReport, ApiError> {
        let _compact_guard = self.compact_lock.lock().await;

        let storage = self.storage.clone();
        let staged_rows = self
            .work_pool
            .execute(move || storage.list_staged_replay_segments(None))
            .await??;

        if staged_rows.is_empty() {
            return Ok(CompactionReport::default());
        }

        // Group staged segments by project_id; each Vec preserves `(session_id, window_id, chunk_seq)` order.
        let mut by_project: BTreeMap<ProjectId, Vec<StagedReplaySegmentRow>> = BTreeMap::new();
        for row in staged_rows {
            by_project.entry(row.project_id).or_default().push(row);
        }

        let mut report = CompactionReport::default();

        for (project_id, segments) in by_project {
            let now = Utc::now();
            let now_ms = now.timestamp_millis().max(0) as u64;
            let pack_ulid = Ulid::generate();
            let object_key = format!(
                "replays/{project_id}/{:04}/{:02}/{:02}/{pack_ulid}.rpack",
                now.year(),
                now.month(),
                now.day()
            );
            let tmp_path = self.tmp_dir.join(format!("rpack_{pack_ulid}.tmp"));
            let staging_dir = self.staging_dir.clone();
            let tmp_path_build = tmp_path.clone();

            // 1. Stream staged `.rtrp` files one-by-one into `RpackWriter` on disk (O(1) RAM!)
            //    strictly on our fixed `ReplayWorkPool` (zero Tokio blocking-thread proliferation,
            //    and never moving a `ReplayWorkPool` handle into its own worker closure!).
            let build_res = self
                .work_pool
                .execute(move || {
                    let tmp_guard = TempFileGuard::new(tmp_path_build.clone());
                    match build_rpack_file(&staging_dir, &tmp_path_build, &segments, now_ms)? {
                        Some(built) => Ok::<_, ApiError>(Some((built, tmp_guard))),
                        None => Ok(None),
                    }
                })
                .await??;

            let Some((built, tmp_guard)) = build_res else {
                continue;
            };
            let mut tmp_guard = tmp_guard.into_async();

            // 2. Upload `.rpack` via 1 streaming `BlobStore::put_file` (O(1) RAM, real SHA-256),
            //    always removing the temp `.rpack` afterwards (or on cancel drop).
            let put_res = self
                .blob_store
                .put_file(&object_key, &tmp_path, RPACK_CONTENT_TYPE)
                .await
                .map_err(ApiError::from);
            tmp_guard.cleanup_async().await;
            let put_out = put_res?;

            // 3 & 4. Commit SQLite segment pointers, unlink (or defer while pinned by active
            //        `/stream` readers) compacted staged `.rtrp` files, AND release `staged_bytes`
            //        in ONE SINGLE cancellation-safe `ReplayWorkPool` closure so cancelling
            //        `flush_now()` can never leave orphaned `.rtrp` files or leak `staged_bytes`!
            let storage = self.storage.clone();
            let staging_dir = self.staging_dir.clone();
            let staging_pins = self.staging_pins.clone();
            let object_key_commit = object_key.clone();
            let updates = built.updates;
            let unlinked_files = built.staged_files;
            let committed = self
                .work_pool
                .execute(move || {
                    let committed = storage.commit_compacted_rpack_segments(
                        project_id,
                        &object_key_commit,
                        &updates,
                    )?;
                    for (rel_path, recorded_len) in unlinked_files {
                        let full = staging_dir.join(&rel_path);
                        staging_pins.unlink_or_defer(&rel_path, full, recorded_len);
                    }
                    Ok::<usize, ratata_storage::StorageError>(committed)
                })
                .await??;

            tracing::info!(
                project_id,
                object_key = %object_key,
                segments = committed,
                bytes_uploaded = put_out.content_length,
                "compacted staged replay chunks into .rpack"
            );

            report.packs_uploaded += 1;
            report.segments_compacted += committed;
            report.bytes_uploaded = report.bytes_uploaded.saturating_add(put_out.content_length);
            report.object_keys.push(object_key);
        }

        Ok(report)
    }

    /// Prunes expired replay metadata in SQLite and deletes (or defers while pinned by active
    /// `/stream` readers) any orphaned staged `.rtrp` files, serialized with [`Self::flush_now`]
    /// via `compact_lock` and adjusting `staged_bytes` atomically inside [`ReplayWorkPool`].
    pub async fn prune_expired(
        &self,
        now: DateTime<Utc>,
        batch_size: usize,
    ) -> Result<ReplayPruneStats, ApiError> {
        let _compact_guard = self.compact_lock.lock().await;
        let storage = self.storage.clone();
        let staging_dir = self.staging_dir.clone();
        let staging_pins = self.staging_pins.clone();
        let stats = self
            .work_pool
            .execute(move || {
                let stats = storage.prune_expired_replays(now, batch_size)?;
                for rel_path in &stats.orphaned_staging_paths {
                    let full = staging_dir.join(rel_path);
                    staging_pins.unlink_or_defer(rel_path, full, 0);
                }
                Ok::<_, ratata_storage::StorageError>(stats)
            })
            .await??;

        Ok(stats)
    }
}

fn flatten_body_chunks(mut chunks: VecDeque<Bytes>, total_len: usize) -> Bytes {
    if chunks.is_empty() {
        Bytes::new()
    } else if chunks.len() == 1 {
        chunks.pop_front().unwrap_or_default()
    } else {
        let mut out = Vec::with_capacity(total_len);
        while let Some(chunk) = chunks.pop_front() {
            out.extend_from_slice(&chunk);
        }
        Bytes::from(out)
    }
}

struct BuiltRpack {
    updates: Vec<CompactedSegmentUpdate>,
    staged_files: Vec<(String, u64)>,
}

fn build_rpack_file(
    staging_dir: &Path,
    tmp_path: &Path,
    segments: &[StagedReplaySegmentRow],
    now_ms: u64,
) -> Result<Option<BuiltRpack>, ApiError> {
    let file = File::create(tmp_path)
        .map_err(|e| ApiError::internal(format!("failed to create temp .rpack file: {e}")))?;
    let buf_writer = BufWriter::with_capacity(RPACK_WRITER_BUF_BYTES, file);
    let mut writer = RpackWriter::new(buf_writer, now_ms)
        .map_err(|e| ApiError::internal(format!("failed to initialize .rpack writer: {e}")))?;

    let mut updates = Vec::with_capacity(segments.len());
    let mut staged_files = Vec::with_capacity(segments.len());

    for seg in segments {
        let full_path = staging_dir.join(&seg.staging_rel_path);
        let raw = match std::fs::read(&full_path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                // Concurrently pruned or already removed; skip cleanly.
                continue;
            }
            Err(e) => {
                return Err(ApiError::internal(format!(
                    "failed to read staged replay segment: {e}"
                )));
            }
        };

        // Attempt zero-DOM Zstd transcode ONLY when source compression != Zstd AND transcoded
        // size strictly shrinks (`< raw.len()`). Never mutate wire bytes for 0 bytes saved.
        let transcoded = transcode_to_zstd_zero_dom(&raw).unwrap_or_default();
        let chunk_bytes: &[u8] = transcoded.as_deref().unwrap_or(&raw);

        let entry = writer.append_raw_rtrp_chunk(chunk_bytes).map_err(|e| {
            ApiError::internal(format!("failed to append RTRP chunk to .rpack: {e}"))
        })?;

        updates.push(CompactedSegmentUpdate {
            session_id: seg.session_id,
            window_id: seg.window_id,
            chunk_seq: seg.chunk_seq,
            byte_offset: entry.byte_offset,
            byte_len: u64::from(entry.byte_len),
        });
        staged_files.push((seg.staging_rel_path.clone(), seg.byte_len));
    }

    if updates.is_empty() {
        return Ok(None);
    }

    let (mut bw, _manifest) = writer
        .finish()
        .map_err(|e| ApiError::internal(format!("failed to finalize .rpack container: {e}")))?;
    bw.flush()
        .map_err(|e| ApiError::internal(format!("failed to flush .rpack container: {e}")))?;

    Ok(Some(BuiltRpack {
        updates,
        staged_files,
    }))
}

fn cleanup_staging_tmp_files(staging_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(staging_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Ok(sub_entries) = std::fs::read_dir(&path) {
                for sub in sub_entries.flatten() {
                    let sp = sub.path();
                    if sp.extension().and_then(|e| e.to_str()) == Some("tmp") {
                        let _ = std::fs::remove_file(&sp);
                    }
                }
            }
        } else if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            let _ = std::fs::remove_file(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::{DeflateEncoder, GzEncoder};
    use flate2::Compression as FlateCompression;
    use ratata_core::rtrp::{
        encode_chunk, transcode_compression, Orientation, Platform, RtrpChunk, RtrpChunkHeader,
        RtrpPayload, RTRP_MAGIC, RTRP_VERSION,
    };

    fn build_raw_web_frame(
        codec: Compression,
        declared_uncompressed_len: u32,
        compressed: &[u8],
        has_crc32: bool,
        extensions: Vec<u8>,
    ) -> Vec<u8> {
        let sdk_ver = b"web-0.1.0";
        let header_len = (69 + sdk_ver.len() + extensions.len()) as u16;
        let mut flags: u8 =
            (codec.to_u8() & 0x03) | ((CaptureMode::WebRrwebNdjson.to_u8() & 0x03) << 2);
        if has_crc32 {
            flags |= 0x10;
        }
        flags |= 0x40; // has_full_snapshot
        let mut out = Vec::new();
        out.extend_from_slice(&RTRP_MAGIC);
        out.push(RTRP_VERSION);
        out.push(flags);
        out.extend_from_slice(&header_len.to_le_bytes());
        out.extend_from_slice(&[0x11; 16]); // session_id
        out.extend_from_slice(&[0x22; 16]); // window_id
        out.extend_from_slice(&0u32.to_le_bytes()); // chunk_seq
        out.extend_from_slice(&1_766_289_600_000u64.to_le_bytes()); // base_ts_ms
        out.extend_from_slice(&1_766_289_605_000u64.to_le_bytes()); // end_ts_ms
        out.push(Platform::Web.to_u8());
        out.extend_from_slice(&1440u16.to_le_bytes());
        out.extend_from_slice(&900u16.to_le_bytes());
        out.extend_from_slice(&200u16.to_le_bytes());
        out.push(Orientation::LandscapeLeft.to_u8());
        out.push(sdk_ver.len() as u8);
        out.extend_from_slice(sdk_ver);
        out.extend_from_slice(&declared_uncompressed_len.to_le_bytes());
        out.extend_from_slice(&(compressed.len() as u32).to_le_bytes());
        out.extend_from_slice(&extensions);
        out.extend_from_slice(compressed);
        if has_crc32 {
            let crc = crc32fast::hash(&out);
            out.extend_from_slice(&crc.to_le_bytes());
        }
        out
    }

    fn compress_for_test(raw: &[u8], codec: Compression) -> Vec<u8> {
        match codec {
            Compression::None => raw.to_vec(),
            Compression::Zstd => zstd::bulk::compress(raw, ZSTD_DEFAULT_LEVEL).unwrap(),
            Compression::DeflateRaw => {
                let mut enc = DeflateEncoder::new(Vec::new(), FlateCompression::default());
                enc.write_all(raw).unwrap();
                enc.finish().unwrap()
            }
            Compression::Gzip => {
                let mut enc = GzEncoder::new(Vec::new(), FlateCompression::default());
                enc.write_all(raw).unwrap();
                enc.finish().unwrap()
            }
        }
    }

    #[test]
    fn zero_dom_web_ndjson_validator_matches_ratata_core_on_all_edge_cases() {
        let valid_cases: Vec<Vec<u8>> = vec![
            b"".to_vec(),
            b"{\"type\":2,\"ts\":1}\n".to_vec(),
            b"{\"type\":2,\"ts\":1}".to_vec(),
            b"{\"type\":2,\"ts\":1}\r\n{\"type\":3,\"ts\":2}\r\n".to_vec(),
            b"  \t{\"nested\":{\"arr\":[1,true,null,\"escaped\\\"quote\\\\\"]}}  \n".to_vec(),
            // Multi-byte UTF-8 (`€`, `😀`) spanning past the 8 KiB streaming chunk boundary!
            {
                let mut v = b"{\"pad\":\"".to_vec();
                v.extend(std::iter::repeat_n(b'a', 8184));
                v.extend_from_slice("€😀".as_bytes());
                v.extend_from_slice(b"\"}\n{\"ok\":true}\n");
                v
            },
        ];

        for raw in &valid_cases {
            for codec in [
                Compression::None,
                Compression::Zstd,
                Compression::DeflateRaw,
                Compression::Gzip,
            ] {
                let comp = compress_for_test(raw, codec);
                let frame = build_raw_web_frame(codec, raw.len() as u32, &comp, true, Vec::new());
                let core_res = decode_chunk_detailed(&frame).map(|(wh, _, _)| wh);
                let fast_res = validate_rtrp_chunk_for_ingest(&frame);
                assert_eq!(
                    fast_res, core_res,
                    "valid case mismatch for codec {codec:?}"
                );
                assert!(fast_res.is_ok());
            }
        }

        let invalid_cases: Vec<(&str, Vec<u8>)> = vec![
            ("non_object_array", b"[1,2,3]\n".to_vec()),
            ("non_object_number", b"123\n".to_vec()),
            ("non_object_string", b"\"hello\"\n".to_vec()),
            ("non_object_bool", b"true\n".to_vec()),
            ("non_object_null", b"null\n".to_vec()),
            ("invalid_json", b"{bad json}\n".to_vec()),
            ("trailing_tokens", b"{\"a\":1} {\"b\":2}\n".to_vec()),
            ("single_lf", b"\n".to_vec()),
            ("single_crlf", b"\r\n".to_vec()),
            ("single_cr", b"\r".to_vec()),
            ("double_trailing_lf", b"{\"a\":1}\n\n".to_vec()),
            ("leading_empty_line", b"\n{\"a\":1}\n".to_vec()),
            ("blank_middle_line", b"{\"a\":1}\n\r\n{\"b\":2}\n".to_vec()),
            ("whitespace_only", b"   \t  ".to_vec()),
            ("invalid_utf8_only", b"{\"a\":\"\xFF\"}\n".to_vec()),
            (
                "invalid_utf8_takes_precedence_over_ndjson",
                b"not_json\n\xFF\n".to_vec(),
            ),
            ("truncated_utf8_across_8k_boundary", {
                let mut v = b"{\"pad\":\"".to_vec();
                v.extend(std::iter::repeat_n(b'x', 8190));
                v.extend_from_slice(&[0xE2, 0x82]); // incomplete 3-byte UTF-8
                v
            }),
        ];

        for (label, raw) in &invalid_cases {
            for codec in [
                Compression::None,
                Compression::Zstd,
                Compression::DeflateRaw,
                Compression::Gzip,
            ] {
                let comp = compress_for_test(raw, codec);
                let frame = build_raw_web_frame(codec, raw.len() as u32, &comp, true, Vec::new());
                let core_err = decode_chunk_detailed(&frame).expect_err(label);
                let fast_err = validate_rtrp_chunk_for_ingest(&frame).expect_err(label);
                assert_eq!(
                    fast_err.code(),
                    core_err.code(),
                    "error code mismatch on '{label}' ({codec:?}): fast={fast_err:?} vs core={core_err:?}"
                );
            }
        }
    }

    #[test]
    fn zero_dom_web_validator_rejects_zip_bombs_window_bombs_skippable_and_trailing_bytes() {
        // 1. Deceptive DeflateRaw, Zstd, and multi-member Gzip 3 MiB zip-bombs -> 413 decompressed_overflow
        let big = vec![b' '; 3 * 1024 * 1024];
        for codec in [Compression::DeflateRaw, Compression::Zstd] {
            let comp = compress_for_test(&big, codec);
            assert!(comp.len() < MAX_COMPRESSED_LEN as usize);
            let frame = build_raw_web_frame(codec, 1024, &comp, true, Vec::new());
            let err = validate_rtrp_chunk_for_ingest(&frame).unwrap_err();
            assert_eq!(err.code(), "decompressed_overflow");
            assert_eq!(
                ApiError::from(err).status_code(),
                axum::http::StatusCode::PAYLOAD_TOO_LARGE
            );
        }

        // Multi-member Gzip: benign member #1 (12 B) + 3 MiB bomb member #2
        let mut multi_gz = compress_for_test(b"{\"a\":1}\n", Compression::Gzip);
        multi_gz.extend_from_slice(&compress_for_test(&big, Compression::Gzip));
        let frame_mgz = build_raw_web_frame(Compression::Gzip, 8, &multi_gz, true, Vec::new());
        let err_mgz = validate_rtrp_chunk_for_ingest(&frame_mgz).unwrap_err();
        assert_eq!(err_mgz.code(), "decompressed_overflow");

        // Deceptive zip-bomb starting with invalid JSON STILL returns 413 decompressed_overflow!
        let mut bad_prefix_bomb = b"not_json\n".to_vec();
        bad_prefix_bomb.extend(std::iter::repeat_n(b'z', 3 * 1024 * 1024));
        let comp_bpb = compress_for_test(&bad_prefix_bomb, Compression::Zstd);
        let frame_bpb = build_raw_web_frame(Compression::Zstd, 64, &comp_bpb, true, Vec::new());
        assert_eq!(
            validate_rtrp_chunk_for_ingest(&frame_bpb)
                .unwrap_err()
                .code(),
            "decompressed_overflow"
        );

        // 2. Zstd windowLog=27 (> 22) -> 400 decompression_failed
        let payload = b"{\"type\":2,\"ts\":1}\n";
        let mut zenc = zstd::stream::write::Encoder::new(Vec::new(), 1).unwrap();
        zenc.window_log(27).unwrap();
        zenc.write_all(payload).unwrap();
        let w27 = zenc.finish().unwrap();
        let frame_w27 = build_raw_web_frame(
            Compression::Zstd,
            payload.len() as u32,
            &w27,
            true,
            Vec::new(),
        );
        let err_w27 = validate_rtrp_chunk_for_ingest(&frame_w27).unwrap_err();
        assert_eq!(err_w27.code(), "decompression_failed");
        assert_eq!(
            ApiError::from(err_w27).status_code(),
            axum::http::StatusCode::BAD_REQUEST
        );

        // 3. Zstd skippable frame prefix -> 400 decompression_failed
        let mut skippable = vec![0x50, 0x2A, 0x4D, 0x18, 0x00, 0x00, 0x00, 0x00];
        skippable.extend_from_slice(&compress_for_test(payload, Compression::Zstd));
        let frame_skip = build_raw_web_frame(
            Compression::Zstd,
            payload.len() as u32,
            &skippable,
            true,
            Vec::new(),
        );
        assert_eq!(
            validate_rtrp_chunk_for_ingest(&frame_skip)
                .unwrap_err()
                .code(),
            "decompression_failed"
        );

        // 4. Trailing bytes after DeflateRaw / Gzip / Zstd streams -> 400 decompression_failed
        for codec in [
            Compression::DeflateRaw,
            Compression::Gzip,
            Compression::Zstd,
        ] {
            let mut comp = compress_for_test(payload, codec);
            comp.extend_from_slice(b"EXTRA");
            let frame = build_raw_web_frame(codec, payload.len() as u32, &comp, true, Vec::new());
            assert_eq!(
                validate_rtrp_chunk_for_ingest(&frame).unwrap_err().code(),
                "decompression_failed",
                "trailing bytes must be rejected for {codec:?}"
            );
        }
    }

    #[test]
    fn zero_dom_validator_matches_all_spec_rtrp_vectors_valid_and_invalid() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../spec/rtrp-vectors");
        let invalid_dir = root.join("invalid");

        let mut valid_count = 0usize;
        for entry in std::fs::read_dir(&root).expect("read spec/rtrp-vectors") {
            let path = entry.unwrap().path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("rtrp") {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            let core_wh = decode_chunk_detailed(&bytes).expect("valid vector").0;
            let fast_wh = validate_rtrp_chunk_for_ingest(&bytes).expect("fast valid vector");
            assert_eq!(fast_wh, core_wh, "header mismatch on {}", path.display());
            valid_count += 1;
        }
        assert_eq!(
            valid_count, 6,
            "expected all 6 valid spec/rtrp-vectors/*.rtrp vectors"
        );

        let mut invalid_count = 0usize;
        for entry in std::fs::read_dir(&invalid_dir).expect("read spec/rtrp-vectors/invalid") {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("rtrp") {
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            let core_err = decode_chunk_detailed(&bytes).expect_err("invalid vector");
            let fast_err = validate_rtrp_chunk_for_ingest(&bytes).expect_err("fast invalid vector");
            assert_eq!(
                fast_err.code(),
                core_err.code(),
                "invalid vector error code mismatch on {}",
                path.display()
            );
            invalid_count += 1;
        }
        assert_eq!(
            invalid_count, 14,
            "expected all 14 spec/rtrp-vectors/invalid/*.rtrp vectors"
        );
    }

    #[test]
    fn transcode_to_zstd_zero_dom_matches_ratata_core_bit_for_bit() {
        let compressible_lines: Vec<String> = (0..64)
            .map(|i| {
                format!(
                    "{{\"type\":3,\"timestamp\":{i},\"data\":\"{}\"}}",
                    "x".repeat(256)
                )
            })
            .collect();

        for codec in [
            Compression::None,
            Compression::DeflateRaw,
            Compression::Gzip,
        ] {
            for has_crc32 in [true, false] {
                for extensions in [Vec::new(), vec![0xDE, 0xAD, 0xBE, 0xEF]] {
                    let chunk = RtrpChunk {
                        header: RtrpChunkHeader {
                            compression: codec,
                            capture_mode: CaptureMode::WebRrwebNdjson,
                            has_crc32,
                            is_final: false,
                            has_full_snapshot: true,
                            session_id: [0x33; 16],
                            window_id: [0x44; 16],
                            chunk_seq: 7,
                            base_ts_ms: 1_766_289_600_000,
                            end_ts_ms: 1_766_289_605_000,
                            platform: Platform::Web,
                            viewport_w: 1440,
                            viewport_h: 900,
                            density_x100: 200,
                            orientation: Orientation::LandscapeLeft,
                            sdk_ver: "web-0.2.0".to_owned(),
                            extensions,
                        },
                        payload: RtrpPayload::WebRrwebNdjson(compressible_lines.clone()),
                    };
                    let wire = encode_chunk(&chunk).unwrap();
                    let core_transcoded = transcode_compression(&wire, Compression::Zstd).unwrap();
                    let fast_transcoded = transcode_to_zstd_zero_dom(&wire)
                        .unwrap()
                        .expect("compressible chunk must strictly shrink under Zstd");
                    assert_eq!(
                        fast_transcoded, core_transcoded,
                        "bit-for-bit mismatch for codec={codec:?} crc={has_crc32}"
                    );
                }
            }
        }

        // Already-Zstd chunk returns Ok(None) (zero work).
        let already_zstd = encode_chunk(&RtrpChunk {
            header: RtrpChunkHeader {
                compression: Compression::Zstd,
                capture_mode: CaptureMode::WebRrwebNdjson,
                has_crc32: true,
                is_final: false,
                has_full_snapshot: true,
                session_id: [0x55; 16],
                window_id: [0x66; 16],
                chunk_seq: 0,
                base_ts_ms: 1_766_289_600_000,
                end_ts_ms: 1_766_289_601_000,
                platform: Platform::Web,
                viewport_w: 1280,
                viewport_h: 720,
                density_x100: 100,
                orientation: Orientation::LandscapeLeft,
                sdk_ver: "web-0.1.0".to_owned(),
                extensions: Vec::new(),
            },
            payload: RtrpPayload::WebRrwebNdjson(compressible_lines),
        })
        .unwrap();
        assert_eq!(transcode_to_zstd_zero_dom(&already_zstd).unwrap(), None);
    }

    #[test]
    fn zero_dom_visitor_matches_ratata_core_on_depth_overflow_and_surrogates() {
        let make_nested_obj = |depth: usize| -> Vec<u8> {
            let mut s = String::with_capacity(depth * 6 + 2);
            for _ in 0..depth {
                s.push_str("{\"a\":");
            }
            s.push('1');
            for _ in 0..depth {
                s.push('}');
            }
            s.push('\n');
            s.into_bytes()
        };
        let make_nested_arr_in_obj = |arr_depth: usize| -> Vec<u8> {
            let mut s = String::with_capacity(arr_depth * 2 + 10);
            s.push_str("{\"a\":");
            for _ in 0..arr_depth {
                s.push('[');
            }
            s.push('1');
            for _ in 0..arr_depth {
                s.push(']');
            }
            s.push_str("}\n");
            s.into_bytes()
        };

        // 1. Exact recursion-depth boundary (`126` & `127` accepted; `128`, `129`, `200`, `2000` rejected)
        //    plus nested array boundary (`125`/`126` inside root obj accepted; `127`/`1000` rejected).
        let valid_parity_cases: Vec<(&str, Vec<u8>)> = vec![
            ("obj_depth_126", make_nested_obj(126)),
            ("obj_depth_127_exact_max", make_nested_obj(127)),
            ("arr_depth_125_total_126", make_nested_arr_in_obj(125)),
            ("arr_depth_126_total_127", make_nested_arr_in_obj(126)),
            (
                "valid_surrogate_pair_value",
                b"{\"a\":\"\\uD83D\\uDE00\"}\n".to_vec(),
            ),
            (
                "valid_surrogate_pair_key",
                b"{\"\\uD83D\\uDE00\":1}\n".to_vec(),
            ),
        ];

        for (label, raw) in &valid_parity_cases {
            for codec in [Compression::None, Compression::Zstd] {
                let comp = compress_for_test(raw, codec);
                let frame = build_raw_web_frame(codec, raw.len() as u32, &comp, true, Vec::new());
                let core_res = decode_chunk_detailed(&frame).map(|(wh, _, _)| wh);
                let fast_res = validate_rtrp_chunk_for_ingest(&frame);
                assert_eq!(
                    fast_res, core_res,
                    "valid parity mismatch on '{label}' ({codec:?})"
                );
                assert!(fast_res.is_ok(), "expected Ok on '{label}' ({codec:?})");
            }
        }

        let invalid_parity_cases: Vec<(&str, Vec<u8>)> = vec![
            ("obj_depth_128_exact_overflow", make_nested_obj(128)),
            ("obj_depth_129", make_nested_obj(129)),
            ("obj_depth_200", make_nested_obj(200)),
            ("obj_depth_2000", make_nested_obj(2000)),
            ("arr_depth_127_total_128", make_nested_arr_in_obj(127)),
            ("arr_depth_1000", make_nested_arr_in_obj(1000)),
            ("float_overflow_1e309", b"{\"a\":1e309}\n".to_vec()),
            ("float_overflow_neg_1e309", b"{\"a\":-1e309}\n".to_vec()),
            ("float_overflow_1e99999", b"{\"a\":1e99999}\n".to_vec()),
            (
                "huge_400_digit_int",
                format!("{{\"a\":{}}}\n", "9".repeat(400)).into_bytes(),
            ),
            (
                "lone_high_surrogate_d800",
                b"{\"a\":\"\\uD800\"}\n".to_vec(),
            ),
            ("lone_low_surrogate_dc00", b"{\"a\":\"\\uDC00\"}\n".to_vec()),
            ("lone_low_surrogate_dfff", b"{\"a\":\"\\uDFFF\"}\n".to_vec()),
            (
                "broken_surrogate_pair_ascii",
                b"{\"a\":\"\\uD800\\u0041\"}\n".to_vec(),
            ),
            (
                "double_high_surrogate",
                b"{\"a\":\"\\uD800\\uD800\"}\n".to_vec(),
            ),
            ("lone_surrogate_in_key", b"{\"\\uD800\":1}\n".to_vec()),
        ];

        for (label, raw) in &invalid_parity_cases {
            for codec in [Compression::None, Compression::Zstd] {
                let comp = compress_for_test(raw, codec);
                let frame = build_raw_web_frame(codec, raw.len() as u32, &comp, true, Vec::new());
                let core_err = decode_chunk_detailed(&frame).expect_err(label);
                let fast_err = validate_rtrp_chunk_for_ingest(&frame).expect_err(label);
                assert_eq!(
                    fast_err.code(),
                    "invalid_ndjson",
                    "expected invalid_ndjson on '{label}' ({codec:?}), got {fast_err:?}"
                );
                assert_eq!(
                    fast_err.code(),
                    core_err.code(),
                    "error code mismatch on '{label}' ({codec:?}): fast={fast_err:?} vs core={core_err:?}"
                );
            }
        }
    }

    #[tokio::test]
    async fn replay_work_pool_catches_panics_and_shuts_down_cleanly() {
        let pool = ReplayWorkPool::new(2);

        // Trigger panics on BOTH worker slots to verify catch_unwind keeps every thread alive.
        for i in 0..4usize {
            let err = pool
                .execute(move || -> usize {
                    panic!("simulated replay worker panic #{i}");
                })
                .await
                .unwrap_err();
            assert_eq!(
                err.status_code(),
                axum::http::StatusCode::INTERNAL_SERVER_ERROR
            );
        }

        // Subsequent jobs MUST execute cleanly with full concurrency intact.
        for i in 0..8usize {
            let v = pool.execute(move || i * 3 + 1).await.unwrap();
            assert_eq!(v, i * 3 + 1);
        }

        // Shutdown joins worker threads cleanly off the Tokio async worker and closes the pool.
        pool.shutdown().await;
        let closed = pool.execute(|| 42usize).await.unwrap_err();
        assert_eq!(
            closed.status_code(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn async_temp_file_guard_drop_and_cleanup_leave_zero_leaked_tmp_files() {
        let dir = tempfile::tempdir().expect("tempdir");

        // 1. Explicit `cleanup_async().await` removes temp file cleanly.
        let p1 = dir.path().join("rpack_explicit.tmp");
        std::fs::write(&p1, b"rpack-bytes-1").unwrap();
        let mut g1 = TempFileGuard::new(p1.clone()).into_async();
        assert!(p1.exists());
        g1.cleanup_async().await;
        assert!(!p1.exists(), "cleanup_async must remove rpack temp file");

        // 2. Dropping armed `AsyncTempFileGuard` (simulating cancellation mid-upload) removes
        //    temp file off-thread without leaking.
        let p2 = dir.path().join("rpack_cancelled.tmp");
        std::fs::write(&p2, b"rpack-bytes-2").unwrap();
        {
            let _g2 = TempFileGuard::new(p2.clone()).into_async();
            assert!(p2.exists());
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while p2.exists() && std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            !p2.exists(),
            "dropping armed AsyncTempFileGuard must unlink rpack temp file"
        );
    }

    #[tokio::test]
    async fn staging_pin_registry_defers_unlink_until_last_guard_drops() {
        let dir = tempfile::tempdir().expect("tempdir");
        let rel = "1/test_seg.rtrp";
        let full = dir.path().join("test_seg.rtrp");
        std::fs::write(&full, vec![0xABu8; 4096]).unwrap();

        let staged_bytes = Arc::new(AtomicU64::new(4096));
        let registry = StagingPinRegistry::new(Arc::clone(&staged_bytes));

        let pin1 = registry.try_pin(rel).expect("first pin");
        let pin2 = registry.try_pin(rel).expect("second pin");

        // Compaction commits and requests unlink while pinned -> deferred!
        registry.unlink_or_defer(rel, full.clone(), 4096);
        assert!(full.exists(), "pinned staged file must NOT be unlinked yet");
        assert_eq!(
            staged_bytes.load(Ordering::Acquire),
            4096,
            "staged_bytes must remain accurate while file stays on disk"
        );
        assert!(
            registry.try_pin(rel).is_none(),
            "new readers must see None once file is queued for deferred unlink"
        );

        // Dropping first of two pins must still keep file alive.
        drop(pin1);
        assert!(full.exists());
        assert_eq!(staged_bytes.load(Ordering::Acquire), 4096);

        // Dropping final pin triggers deferred physical unlink & staged_bytes release!
        drop(pin2);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while (full.exists() || staged_bytes.load(Ordering::Acquire) != 0)
            && std::time::Instant::now() < deadline
        {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            !full.exists(),
            "deferred unlink must remove file after last pin drops"
        );
        assert_eq!(staged_bytes.load(Ordering::Acquire), 0);
    }
}
