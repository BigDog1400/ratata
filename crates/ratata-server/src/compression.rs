//! Zip-bomb-safe HTTP body ingestion, global in-flight body byte budgeting, & streaming
//! decompression (`IngestBody`).
//!
//! Enforces strict 256 MB RAM safety WITHOUT `tower_http::decompression::RequestDecompressionLayer`:
//! - Accepts `Content-Type: application/json`, `text/plain` (CORS-simple `sendBeacon`), or absent
//!   (`415` otherwise).
//! - Accepts `Content-Encoding: identity | gzip | zstd` (case-insensitive, trimmed; `415` otherwise).
//! - Caps raw wire bytes `<= 4 MiB` per ingest request (`256 KiB` on `/api/v1/flags/evaluate`,
//!   `413 Payload Too Large`), AND caps global in-flight HTTP wire body bytes across ALL concurrent
//!   connections at `MAX_INFLIGHT_BODY_BYTES` (`12 MiB`) via incremental `HttpBody::poll_frame`
//!   streaming (`429 Too Many Requests` + `Retry-After: 1` when saturated, releasing permits
//!   automatically via RAII on completion or socket abort).
//! - Decompresses `gzip` (`flate2::read::MultiGzDecoder`) and `zstd` (`zstd::stream::read::Decoder`
//!   with `window_log_max(22)`) on a bounded fixed-thread `DecompressPool` (`2` lazy-spawned OS
//!   threads `ratata-decompress-0..1`) using zero-copy chunk readers, `64 KiB` output slabs (avoiding
//!   huge-segment reallocations on zip bombs), an 8 KiB stack read buffer, and a 1-byte overflow
//!   sentinel probe (`413 Payload Too Large` on zip bombs, `400 Bad Request` on corrupt streams).
//! - Retains the `DecompressPool` permit on `IngestBody` for large (`> 64 KiB`) decompressed payloads
//!   until the handler finishes zero-DOM JSON scanning/parsing and drops `IngestBody`, hard-capping
//!   concurrent large decompressed payloads to `<= 2 × 4 MiB = 8 MiB`.

use crate::error::ApiError;
use crate::state::AppState;
use axum::body::HttpBody;
use axum::extract::{FromRequest, Request};
use axum::http::{header, HeaderMap};
use bytes::{Buf, Bytes};
use flate2::read::MultiGzDecoder;
use std::collections::VecDeque;
use std::error::Error as StdError;
use std::fmt;
use std::io::{Cursor, ErrorKind, Read};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

/// Hard wire-body limit for public ingestion & JSON control plane (`4 MiB`).
pub const MAX_INGEST_WIRE_BYTES: usize = 4 * 1024 * 1024;
/// Hard post-decompression byte cap (`4 MiB`) defeating compressed zip-bombs on `/capture` & `/batch`.
pub const MAX_INGEST_DECOMPRESSED_BYTES: usize = 4 * 1024 * 1024;
/// Hard wire & post-decompression byte cap (`256 KiB`) for `POST /api/v1/flags/evaluate`.
/// Single-actor flag evaluation contexts never need multi-MB payloads; `256 KiB` comfortably holds
/// thousands of person/group properties while keeping worst-case concurrent evaluation RAM tiny.
pub const MAX_FLAGS_EVALUATE_BODY_BYTES: usize = 256 * 1024;
/// Global cap on concurrent in-flight HTTP request body bytes across all routes (`12 MiB`).
/// Defeats `64×–128×` concurrent `3.99 MiB` wire floods (both `Content-Length` and chunked)
/// within the 256 MB Fly.io RAM budget.
pub const MAX_INFLIGHT_BODY_BYTES: usize = 12 * 1024 * 1024;
/// Wire-body threshold (`32 KiB`) above which a request acquires a bounded large-body reader slot
/// (`MAX_CONCURRENT_LARGE_BODIES = 3`) before streaming multi-MB bodies, capping 128× chunked
/// uncompressed sockets to `<= 4 MiB` before gating while never gating normal `< 32 KiB` SDK traffic.
pub const LARGE_BODY_WIRE_THRESHOLD: usize = 32 * 1024;
/// Max concurrent large (`> 32 KiB`) HTTP wire bodies buffered simultaneously (`3 × 4 MiB = 12 MiB`).
pub const MAX_CONCURRENT_LARGE_BODIES: usize = 3;
/// Hard cap on events per single HTTP ingest request (matches bounded batch writer queue cap).
pub const MAX_EVENTS_PER_REQUEST: usize = 4_096;
/// Max concurrent blocking gzip/zstd decompressions (`2` fixed worker threads).
pub const MAX_CONCURRENT_DECOMPRESSIONS: usize = 2;

const DECOMPRESS_INITIAL_CAP: usize = 64 * 1024;
const DECOMPRESS_SLAB_BYTES: usize = 64 * 1024;
const DECOMPRESS_CHUNK_BYTES: usize = 8 * 1024;
/// Caps Zstd sliding window allocation at `2^22 = 4 MiB` (defeating 2 GB window-memory bombs).
pub const ZSTD_WINDOW_LOG_MAX: u32 = 22;

/// RAII guard returning reserved HTTP body bytes (and any large-body reader slot) back to
/// `AppState` automatically on drop (including early `413`/`429` exits and TCP RST cancellations).
pub struct BodyBytePermitGuard {
    permit: Option<OwnedSemaphorePermit>,
    large_body_permit: Option<OwnedSemaphorePermit>,
    bytes: usize,
}

impl fmt::Debug for BodyBytePermitGuard {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BodyBytePermitGuard")
            .field("bytes", &self.bytes)
            .field("holding_large_body_slot", &self.large_body_permit.is_some())
            .finish()
    }
}

impl BodyBytePermitGuard {
    fn empty() -> Self {
        Self {
            permit: None,
            large_body_permit: None,
            bytes: 0,
        }
    }

    fn set_large_body_permit(&mut self, permit: OwnedSemaphorePermit) {
        self.large_body_permit = Some(permit);
    }

    fn has_large_body_permit(&self) -> bool {
        self.large_body_permit.is_some()
    }

    fn add(&mut self, next: OwnedSemaphorePermit, bytes: usize) {
        self.bytes = self.bytes.saturating_add(bytes);
        match self.permit.as_mut() {
            Some(existing) => existing.merge(next),
            None => self.permit = Some(next),
        }
    }

    /// Releases any excess reserved byte permits above `actual_bytes` (for example when a declared
    /// `Content-Length` exceeds the bytes actually received before EOF).
    fn shrink_to(&mut self, actual_bytes: usize) {
        if actual_bytes >= self.bytes {
            return;
        }
        let excess = self.bytes - actual_bytes;
        if actual_bytes == 0 {
            self.permit = None;
        } else if let Some(permit) = self.permit.as_mut() {
            if let Some(excess_permit) = permit.split(excess) {
                drop(excess_permit);
            }
        }
        self.bytes = actual_bytes;
    }

    /// Number of in-flight HTTP body bytes currently reserved by this guard.
    pub fn reserved_bytes(&self) -> usize {
        self.bytes
    }
}

/// Chunked in-memory HTTP body buffer (each slab `<= 64 KiB` for decompressed payloads or HTTP
/// frames for raw wire payloads). Eliminates `4 MiB` contiguous huge-segment reallocations and
/// flattening copies across decompression, zero-DOM JSON scanning, and typed deserialization.
#[derive(Clone, Default)]
pub struct BodyChunks {
    chunks: Vec<Bytes>,
    total_len: usize,
}

impl fmt::Debug for BodyChunks {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BodyChunks")
            .field("chunk_count", &self.chunks.len())
            .field("total_len", &self.total_len)
            .finish()
    }
}

impl BodyChunks {
    /// Wraps a single contiguous [`Bytes`] buffer without copying.
    pub fn from_single(bytes: Bytes) -> Self {
        let total_len = bytes.len();
        let chunks = if bytes.is_empty() {
            Vec::new()
        } else {
            vec![bytes]
        };
        Self { chunks, total_len }
    }

    /// Wraps already-bounded chunks with precomputed total byte length.
    pub fn from_chunks(chunks: Vec<Bytes>, total_len: usize) -> Self {
        Self { chunks, total_len }
    }

    /// Total byte length across all chunks.
    pub fn len(&self) -> usize {
        self.total_len
    }

    /// Returns `true` when zero bytes are stored.
    pub fn is_empty(&self) -> bool {
        self.total_len == 0
    }

    /// Zero-copy slice fast path when the body consists of 0 or 1 chunks.
    pub fn as_single_slice(&self) -> Option<&[u8]> {
        match self.chunks.as_slice() {
            [] => Some(&[]),
            [only] => Some(only.as_ref()),
            _ => None,
        }
    }

    /// Returns the underlying chunk slices for zero-copy streaming scanners.
    pub fn as_slices(&self) -> &[Bytes] {
        &self.chunks
    }

    /// Streaming zero-copy [`Read`] cursor over all chunks.
    pub fn reader(&self) -> BodyChunksReader<'_> {
        BodyChunksReader {
            chunks: &self.chunks,
            chunk_idx: 0,
            offset: 0,
        }
    }

    /// Flattens into a single contiguous [`Bytes`] (zero-copy for 0 or 1 chunks).
    pub fn into_bytes(mut self) -> Bytes {
        if self.chunks.is_empty() {
            Bytes::new()
        } else if self.chunks.len() == 1 {
            self.chunks.pop().expect("single chunk")
        } else {
            let mut out = Vec::with_capacity(self.total_len);
            for chunk in self.chunks.drain(..) {
                out.extend_from_slice(&chunk);
            }
            Bytes::from(out)
        }
    }
}

/// Zero-copy [`Read`] cursor streaming across [`BodyChunks`].
pub struct BodyChunksReader<'a> {
    chunks: &'a [Bytes],
    chunk_idx: usize,
    offset: usize,
}

impl Read for BodyChunksReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.chunk_idx < self.chunks.len() {
            let chunk = &self.chunks[self.chunk_idx];
            if self.offset >= chunk.len() {
                self.chunk_idx += 1;
                self.offset = 0;
                continue;
            }
            let remaining = &chunk[self.offset..];
            let n = buf.len().min(remaining.len());
            buf[..n].copy_from_slice(&remaining[..n]);
            self.offset += n;
            if self.offset >= chunk.len() {
                self.chunk_idx += 1;
                self.offset = 0;
            }
            return Ok(n);
        }
        Ok(0)
    }
}

/// Flattened HTTP body paired with its RAII [`BodyBytePermitGuard`].
pub struct BoundedBody {
    pub bytes: Bytes,
    pub guard: BodyBytePermitGuard,
}

impl fmt::Debug for BoundedBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BoundedBody")
            .field("bytes_len", &self.bytes.len())
            .field("guard", &self.guard)
            .finish()
    }
}

/// Chunked HTTP body paired with its RAII [`BodyBytePermitGuard`] (avoids `4 MiB` flattening
/// copies across wire reading, decompression, and JSON parsing).
pub struct BoundedBodyChunks {
    pub chunks: VecDeque<Bytes>,
    pub total_len: usize,
    pub guard: BodyBytePermitGuard,
}

impl BoundedBodyChunks {
    /// Converts into zero-copy [`BodyChunks`] paired with its RAII [`BodyBytePermitGuard`].
    pub fn into_body_chunks(self) -> (BodyChunks, BodyBytePermitGuard) {
        let chunks: Vec<Bytes> = self.chunks.into_iter().collect();
        (BodyChunks::from_chunks(chunks, self.total_len), self.guard)
    }

    /// Flattens chunks into a single contiguous [`Bytes`] (zero-copy for 0 or 1 chunks).
    pub fn into_flat(self) -> BoundedBody {
        let (chunks, guard) = self.into_body_chunks();
        BoundedBody {
            bytes: chunks.into_bytes(),
            guard,
        }
    }
}

struct ChunksReader {
    chunks: VecDeque<Bytes>,
}

impl Read for ChunksReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while let Some(front) = self.chunks.front_mut() {
            if front.is_empty() {
                self.chunks.pop_front();
                continue;
            }
            let n = buf.len().min(front.len());
            buf[..n].copy_from_slice(&front[..n]);
            front.advance(n);
            if front.is_empty() {
                self.chunks.pop_front();
            }
            return Ok(n);
        }
        Ok(0)
    }
}

struct DecompressJob {
    permit: OwnedSemaphorePermit,
    encoding: IngestEncoding,
    wire_chunks: VecDeque<Bytes>,
    wire_len: usize,
    max_decompressed_bytes: usize,
    wire_guard: BodyBytePermitGuard,
    reply_tx: oneshot::Sender<Result<(BodyChunks, Option<OwnedSemaphorePermit>), ApiError>>,
}

struct StartedWorkers {
    tx: Option<Sender<DecompressJob>>,
    handles: Vec<JoinHandle<()>>,
}

impl Drop for StartedWorkers {
    fn drop(&mut self) {
        self.tx.take();
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
    }
}

struct DecompressPoolInner {
    max_concurrent: usize,
    semaphore: Arc<Semaphore>,
    shutting_down: AtomicBool,
    workers: Mutex<Option<StartedWorkers>>,
}

/// Bounded fixed-thread decompression pool preventing both Tokio blocking-thread proliferation
/// and per-thread allocator arena amplification under concurrent zip-bomb storms.
#[derive(Clone)]
pub struct DecompressPool {
    inner: Arc<DecompressPoolInner>,
}

impl fmt::Debug for DecompressPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecompressPool")
            .field("max_concurrent", &self.inner.max_concurrent)
            .field(
                "available_permits",
                &self.inner.semaphore.available_permits(),
            )
            .finish()
    }
}

impl DecompressPool {
    /// Creates a new bounded decompression pool with `max_concurrent` permits and lazy worker threads.
    pub fn new(max_concurrent: usize) -> Self {
        let cap = max_concurrent.max(1);
        Self {
            inner: Arc::new(DecompressPoolInner {
                max_concurrent: cap,
                semaphore: Arc::new(Semaphore::new(cap)),
                shutting_down: AtomicBool::new(false),
                workers: Mutex::new(None),
            }),
        }
    }

    /// Returns the underlying concurrency semaphore.
    pub fn semaphore(&self) -> &Arc<Semaphore> {
        &self.inner.semaphore
    }

    /// Gracefully closes the worker channel and joins any spawned decompression worker threads on
    /// Tokio's blocking pool (avoiding synchronous `JoinHandle::join` on async worker threads).
    pub async fn shutdown(&self) {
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

    /// Acquires an `OwnedSemaphorePermit` and executes bounded decompression up to
    /// `MAX_INGEST_DECOMPRESSED_BYTES` (`4 MiB`) on the fixed worker pool.
    pub async fn decompress_chunks(
        &self,
        encoding: IngestEncoding,
        wire: BoundedBodyChunks,
    ) -> Result<
        (
            BodyChunks,
            Option<BodyBytePermitGuard>,
            Option<OwnedSemaphorePermit>,
        ),
        ApiError,
    > {
        self.decompress_chunks_with_limit(encoding, wire, MAX_INGEST_DECOMPRESSED_BYTES)
            .await
    }

    /// Acquires an `OwnedSemaphorePermit` and executes bounded decompression up to
    /// `max_decompressed_bytes` on the fixed worker pool directly from chunked wire frames (zero
    /// flattening copy of compressed wire data).
    ///
    /// Moves BOTH the concurrency permit AND `wire_guard` into the worker job so cancelling or
    /// dropping the HTTP future NEVER releases the slot before decompression buffers are freed.
    /// For large (`> 64 KiB`) decompressed payloads, returns the concurrency permit alongside
    /// `BodyChunks` so the caller keeps it alive until JSON scanning/parsing drops [`IngestBody`].
    pub async fn decompress_chunks_with_limit(
        &self,
        encoding: IngestEncoding,
        wire: BoundedBodyChunks,
        max_decompressed_bytes: usize,
    ) -> Result<
        (
            BodyChunks,
            Option<BodyBytePermitGuard>,
            Option<OwnedSemaphorePermit>,
        ),
        ApiError,
    > {
        if encoding == IngestEncoding::Identity {
            let (chunks, guard) = wire.into_body_chunks();
            return Ok((chunks, Some(guard), None));
        }
        let permit = self
            .inner
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::service_unavailable("decompression service unavailable"))?;
        let tx = self.ensure_workers_started()?;
        let (reply_tx, reply_rx) = oneshot::channel();
        let job = DecompressJob {
            permit,
            encoding,
            wire_chunks: wire.chunks,
            wire_len: wire.total_len,
            max_decompressed_bytes,
            wire_guard: wire.guard,
            reply_tx,
        };
        let send_res = tx.send(job);
        // Drop local Sender clone immediately before awaiting so shutdown disconnects cleanly!
        drop(tx);
        send_res.map_err(|_| ApiError::service_unavailable("decompression worker pool closed"))?;
        let (chunks, retained_permit) = reply_rx
            .await
            .map_err(|_| ApiError::internal("decompression worker terminated unexpectedly"))??;
        Ok((chunks, None, retained_permit))
    }

    /// Convenience wrapper decompressing a contiguous [`Bytes`] payload on the fixed worker pool.
    pub async fn decompress(
        &self,
        encoding: IngestEncoding,
        wire: Bytes,
    ) -> Result<Bytes, ApiError> {
        let total_len = wire.len();
        let mut chunks = VecDeque::with_capacity(1);
        if !wire.is_empty() {
            chunks.push_back(wire);
        }
        let bounded = BoundedBodyChunks {
            chunks,
            total_len,
            guard: BodyBytePermitGuard::empty(),
        };
        let (chunks, _body_guard, _decompress_permit) =
            self.decompress_chunks(encoding, bounded).await?;
        Ok(chunks.into_bytes())
    }

    fn ensure_workers_started(&self) -> Result<Sender<DecompressJob>, ApiError> {
        let mut guard = self
            .inner
            .workers
            .lock()
            .map_err(|_| ApiError::internal("decompression pool lock poisoned"))?;
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(ApiError::service_unavailable(
                "decompression worker pool closed",
            ));
        }
        if let Some(ref started) = *guard {
            if let Some(ref tx) = started.tx {
                return Ok(tx.clone());
            }
        }
        let (tx, rx) = mpsc::channel::<DecompressJob>();
        let shared_rx: Arc<Mutex<Receiver<DecompressJob>>> = Arc::new(Mutex::new(rx));
        let mut handles = Vec::with_capacity(self.inner.max_concurrent);
        for idx in 0..self.inner.max_concurrent {
            let worker_rx = Arc::clone(&shared_rx);
            let handle = std::thread::Builder::new()
                .name(format!("ratata-decompress-{idx}"))
                .spawn(move || decompress_worker_loop(worker_rx))
                .map_err(|_| ApiError::internal("failed to spawn decompression worker thread"))?;
            handles.push(handle);
        }
        let tx_clone = tx.clone();
        *guard = Some(StartedWorkers {
            tx: Some(tx),
            handles,
        });
        Ok(tx_clone)
    }
}

fn decompress_worker_loop(rx: Arc<Mutex<Receiver<DecompressJob>>>) {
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
        let DecompressJob {
            permit,
            encoding,
            wire_chunks,
            wire_len,
            max_decompressed_bytes,
            wire_guard,
            reply_tx,
        } = job;
        let res = {
            let reader = ChunksReader {
                chunks: wire_chunks,
            };
            match encoding {
                IngestEncoding::Gzip => {
                    decompress_gzip_slabs(reader, wire_len, max_decompressed_bytes)
                }
                IngestEncoding::Zstd => {
                    decompress_zstd_slabs(reader, wire_len, max_decompressed_bytes)
                }
                IngestEncoding::Identity => {
                    Err(ApiError::internal("identity encoding sent to worker pool"))
                }
            }
        };
        // Release raw wire byte permits immediately after wire chunks are consumed & dropped.
        drop(wire_guard);

        match res {
            Ok(decompressed) => {
                if decompressed.len() > DECOMPRESS_SLAB_BYTES {
                    // Retain the concurrency permit on `IngestBody` until the caller finishes
                    // zero-DOM JSON scanning/parsing and drops `IngestBody`! If the caller already
                    // cancelled/dropped `reply_rx`, `send` returns `Err` and immediately drops BOTH
                    // `decompressed` and `permit` right here with zero leaks.
                    let _ = reply_tx.send(Ok((decompressed, Some(permit))));
                } else {
                    // Small payload (<= 64 KiB): release permit strictly BEFORE waking caller.
                    drop(permit);
                    let _ = reply_tx.send(Ok((decompressed, None)));
                }
            }
            Err(err) => {
                // Release semaphore permit strictly AFTER all decompression buffers & wire input
                // are freed, and BEFORE waking the awaiting caller.
                drop(permit);
                let _ = reply_tx.send(Err(err));
            }
        }
    }
}

/// Validated `Content-Encoding` for public ingestion endpoints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestEncoding {
    Identity,
    Gzip,
    Zstd,
}

/// Extracted, validated, zip-bomb-safe decompressed request body for `/api/v1/*`.
pub struct IngestBody {
    /// Decompressed JSON chunks (`<= 64 KiB` slabs, total `<= MAX_INGEST_DECOMPRESSED_BYTES`).
    pub payload: BodyChunks,
    /// Original raw wire size before decompression.
    pub wire_len: usize,
    /// Detected content encoding.
    pub encoding: IngestEncoding,
    /// RAII guard for global in-flight body bytes (kept alive for `Identity` bodies until dropped).
    _body_byte_guard: Option<BodyBytePermitGuard>,
    /// RAII concurrency permit retained for large (`> 64 KiB`) decompressed payloads until dropped.
    _decompress_permit: Option<OwnedSemaphorePermit>,
}

impl IngestBody {
    /// Total decompressed payload byte length.
    pub fn len(&self) -> usize {
        self.payload.len()
    }

    /// Returns `true` when the decompressed payload is empty.
    pub fn is_empty(&self) -> bool {
        self.payload.is_empty()
    }
}

impl fmt::Debug for IngestBody {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("IngestBody")
            .field("bytes_len", &self.payload.len())
            .field("wire_len", &self.wire_len)
            .field("encoding", &self.encoding)
            .field(
                "reserved_body_bytes",
                &self
                    ._body_byte_guard
                    .as_ref()
                    .map_or(0, BodyBytePermitGuard::reserved_bytes),
            )
            .field(
                "holding_decompress_permit",
                &self._decompress_permit.is_some(),
            )
            .finish()
    }
}

/// Validates `Content-Type` header for `/api/v1/*` JSON / `sendBeacon` requests.
pub fn validate_ingest_content_type(headers: &HeaderMap) -> Result<(), ApiError> {
    let mut values = headers.get_all(header::CONTENT_TYPE).iter();
    let Some(val) = values.next() else {
        return Ok(());
    };
    if values.next().is_some() {
        return Err(ApiError::unsupported_media_type(
            "multiple Content-Type headers are not supported",
        ));
    }
    let Ok(s) = val.to_str() else {
        return Err(ApiError::unsupported_media_type(
            "invalid Content-Type header",
        ));
    };
    let essence = s.split(';').next().unwrap_or("").trim();
    if essence.is_empty()
        || essence.eq_ignore_ascii_case("application/json")
        || essence.eq_ignore_ascii_case("text/plain")
    {
        Ok(())
    } else {
        Err(ApiError::unsupported_media_type(format!(
            "unsupported Content-Type '{essence}'; expected application/json or text/plain"
        )))
    }
}

/// Validates `Content-Encoding` header (`identity`, `gzip`, `zstd`, or absent).
pub fn parse_ingest_encoding(headers: &HeaderMap) -> Result<IngestEncoding, ApiError> {
    let mut values = headers.get_all(header::CONTENT_ENCODING).iter();
    let Some(first) = values.next() else {
        return Ok(IngestEncoding::Identity);
    };
    if values.next().is_some() {
        return Err(ApiError::unsupported_media_type(
            "multiple Content-Encoding headers are not supported",
        ));
    }
    let Ok(raw) = first.to_str() else {
        return Err(ApiError::unsupported_media_type(
            "invalid Content-Encoding header",
        ));
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("identity") {
        Ok(IngestEncoding::Identity)
    } else if trimmed.eq_ignore_ascii_case("gzip") {
        Ok(IngestEncoding::Gzip)
    } else if trimmed.eq_ignore_ascii_case("zstd") {
        Ok(IngestEncoding::Zstd)
    } else {
        Err(ApiError::unsupported_media_type(format!(
            "unsupported Content-Encoding '{trimmed}'; expected identity, gzip, or zstd"
        )))
    }
}

/// Fast-checks declared `Content-Length` against `max_bytes`, returning `413 Payload Too Large`
/// with zero allocation when exceeded, or the parsed declared byte length if present.
pub fn check_content_length_limit(
    headers: &HeaderMap,
    max_bytes: usize,
) -> Result<Option<u64>, ApiError> {
    if let Some(cl) = headers.get(header::CONTENT_LENGTH) {
        if let Ok(s) = cl.to_str() {
            if let Ok(len) = s.trim().parse::<u64>() {
                if len > max_bytes as u64 {
                    return Err(ApiError::payload_too_large(format!(
                        "request body exceeds {max_bytes} byte limit"
                    )));
                }
                return Ok(Some(len));
            }
        }
    }
    Ok(None)
}

/// Streams an HTTP request body frame-by-frame into chunked `Bytes`, strictly enforcing:
/// 1. Per-request byte limit `max_bytes` -> **`413 Payload Too Large`** JSON,
/// 2. Bounded large-body (`> 32 KiB`) reader concurrency `large_body_semaphore` (`3` slots) BEFORE
///    reading multi-MB wire bodies (preventing 128× Hyper read-buffer amplification!), AND
/// 3. Global in-flight body byte semaphore `byte_budget` (`12 MiB`) via non-blocking
///    `try_acquire_many_owned` -> **`429 Too Many Requests` + `Retry-After: 1`** JSON!
///
/// Guarantees that at every instant `sum(in-flight wire bytes across all requests) <= byte_budget`,
/// and drops chunks + permits automatically on error or client TCP RST cancellation.
pub async fn read_bounded_http_body_chunks(
    headers: &HeaderMap,
    mut body: axum::body::Body,
    max_bytes: usize,
    byte_budget: &Arc<Semaphore>,
    large_body_semaphore: &Arc<Semaphore>,
) -> Result<BoundedBodyChunks, ApiError> {
    let declared_len = check_content_length_limit(headers, max_bytes)?;

    let mut chunks: VecDeque<Bytes> = VecDeque::new();
    let mut total_len: usize = 0;
    let mut guard = BodyBytePermitGuard::empty();

    // When `Content-Length` is declared (already verified `<= max_bytes`), reserve the exact
    // declared bytes upfront from `byte_budget` (`12 MiB`) BEFORE reading a single frame:
    // - `128× 3.99 MiB` floods still admit at most 3 requests (`3 × 3.99 = 11.97 MiB`) and
    //   fast-reject the rest with `429 Retry-After: 1` without growing Hyper read buffers.
    // - Legitimate medium concurrent bursts (e.g. `4× 440 KiB = 1.76 MiB << 12 MiB` replay
    //   uploads) succeed cleanly without colliding on the 3-slot undeclared/chunked gate.
    if let Some(len) = declared_len {
        let len_usize = usize::try_from(len).map_err(|_| {
            ApiError::payload_too_large(format!("request body exceeds {max_bytes} byte limit"))
        })?;
        if len_usize > 0 {
            let permits_needed = u32::try_from(len_usize).map_err(|_| {
                ApiError::payload_too_large(format!("request body exceeds {max_bytes} byte limit"))
            })?;
            let Ok(permit) = byte_budget.clone().try_acquire_many_owned(permits_needed) else {
                return Err(ApiError::rate_limited_with_message(
                    "in-flight request body memory budget saturated",
                    1,
                ));
            };
            guard.add(permit, len_usize);
        }
    }

    loop {
        let next = std::future::poll_fn(|cx| Pin::new(&mut body).poll_frame(cx)).await;
        match next {
            None => break,
            Some(Ok(frame)) => {
                let Ok(chunk) = frame.into_data() else {
                    // Ignore trailing header frames cleanly.
                    continue;
                };
                if chunk.is_empty() {
                    continue;
                }
                let new_total = total_len.checked_add(chunk.len()).ok_or_else(|| {
                    ApiError::payload_too_large(format!(
                        "request body exceeds {max_bytes} byte limit"
                    ))
                })?;
                if new_total > max_bytes {
                    drop(chunks);
                    drop(guard);
                    return Err(ApiError::payload_too_large(format!(
                        "request body exceeds {max_bytes} byte limit"
                    )));
                }
                // Enforce the 3-slot large-body gate ONLY for undeclared / chunked bodies crossing 32 KiB.
                if declared_len.is_none()
                    && !guard.has_large_body_permit()
                    && new_total > LARGE_BODY_WIRE_THRESHOLD
                {
                    let Ok(slot) = large_body_semaphore.clone().try_acquire_owned() else {
                        drop(chunks);
                        drop(guard);
                        return Err(ApiError::rate_limited_with_message(
                            "in-flight request body memory budget saturated",
                            1,
                        ));
                    };
                    guard.set_large_body_permit(slot);
                }
                if new_total > guard.reserved_bytes() {
                    let delta = new_total - guard.reserved_bytes();
                    let permits_needed = u32::try_from(delta).map_err(|_| {
                        ApiError::payload_too_large(format!(
                            "request body exceeds {max_bytes} byte limit"
                        ))
                    })?;
                    let Ok(permit) = byte_budget.clone().try_acquire_many_owned(permits_needed)
                    else {
                        drop(chunks);
                        drop(guard);
                        return Err(ApiError::rate_limited_with_message(
                            "in-flight request body memory budget saturated",
                            1,
                        ));
                    };
                    guard.add(permit, delta);
                }
                total_len = new_total;
                chunks.push_back(chunk);
            }
            Some(Err(err)) => {
                drop(chunks);
                drop(guard);
                if is_length_limit_error(&err) {
                    return Err(ApiError::payload_too_large(format!(
                        "request body exceeds {max_bytes} byte limit"
                    )));
                }
                return Err(ApiError::bad_request("failed to read request body"));
            }
        }
    }

    if guard.reserved_bytes() > total_len {
        guard.shrink_to(total_len);
    }

    Ok(BoundedBodyChunks {
        chunks,
        total_len,
        guard,
    })
}

/// Streams and flattens a bounded HTTP request body under per-request `max_bytes` (`413`),
/// large-body concurrency (`429 Retry-After: 1`), and global in-flight `byte_budget` (`429`).
pub async fn read_bounded_http_body(
    headers: &HeaderMap,
    body: axum::body::Body,
    max_bytes: usize,
    byte_budget: &Arc<Semaphore>,
    large_body_semaphore: &Arc<Semaphore>,
) -> Result<BoundedBody, ApiError> {
    let chunked =
        read_bounded_http_body_chunks(headers, body, max_bytes, byte_budget, large_body_semaphore)
            .await?;
    Ok(chunked.into_flat())
}

/// Reads and validates a raw wire body with hard `MAX_INGEST_WIRE_BYTES` (`4 MiB`) cap, large-body
/// slot bound, and global `body_byte_budget` (`12 MiB`), then decompresses bounded to
/// `MAX_INGEST_DECOMPRESSED_BYTES` (`4 MiB`) via `decompress_pool`.
pub async fn extract_ingest_body(
    headers: &HeaderMap,
    body: axum::body::Body,
    decompress_pool: &DecompressPool,
    body_byte_budget: &Arc<Semaphore>,
    large_body_semaphore: &Arc<Semaphore>,
) -> Result<IngestBody, ApiError> {
    extract_ingest_body_with_limit(
        headers,
        body,
        MAX_INGEST_DECOMPRESSED_BYTES,
        decompress_pool,
        body_byte_budget,
        large_body_semaphore,
    )
    .await
}

/// Reads and validates a raw wire body enforcing `max_bytes` on BOTH raw wire size AND
/// post-decompression output, under `large_body_semaphore` (`3` slots) and global
/// `body_byte_budget` (`12 MiB`), decompressing via `decompress_pool`.
pub async fn extract_ingest_body_with_limit(
    headers: &HeaderMap,
    body: axum::body::Body,
    max_bytes: usize,
    decompress_pool: &DecompressPool,
    body_byte_budget: &Arc<Semaphore>,
    large_body_semaphore: &Arc<Semaphore>,
) -> Result<IngestBody, ApiError> {
    validate_ingest_content_type(headers)?;
    let encoding = parse_ingest_encoding(headers)?;

    let wire = read_bounded_http_body_chunks(
        headers,
        body,
        max_bytes,
        body_byte_budget,
        large_body_semaphore,
    )
    .await?;
    let wire_len = wire.total_len;

    let (payload, body_byte_guard, decompress_permit) = decompress_pool
        .decompress_chunks_with_limit(encoding, wire, max_bytes)
        .await?;

    Ok(IngestBody {
        payload,
        wire_len,
        encoding,
        _body_byte_guard: body_byte_guard,
        _decompress_permit: decompress_permit,
    })
}

impl FromRequest<AppState> for IngestBody {
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &AppState) -> Result<Self, Self::Rejection> {
        let (parts, body) = req.into_parts();
        extract_ingest_body(
            &parts.headers,
            body,
            &state.decompress_pool,
            &state.body_byte_budget,
            &state.large_body_semaphore,
        )
        .await
    }
}

fn is_length_limit_error(err: &(dyn StdError + 'static)) -> bool {
    let mut current: Option<&(dyn StdError + 'static)> = Some(err);
    while let Some(e) = current {
        if e.to_string()
            .to_ascii_lowercase()
            .contains("length limit exceeded")
        {
            return true;
        }
        current = e.source();
    }
    false
}

/// Bounded streaming gzip decompression using [`MultiGzDecoder`] (guards multi-member gzip bombs).
pub fn decompress_gzip_bounded(wire: &[u8]) -> Result<Bytes, ApiError> {
    Ok(
        decompress_gzip_slabs(Cursor::new(wire), wire.len(), MAX_INGEST_DECOMPRESSED_BYTES)?
            .into_bytes(),
    )
}

fn decompress_gzip_slabs<R: Read>(
    reader: R,
    wire_len: usize,
    max_bytes: usize,
) -> Result<BodyChunks, ApiError> {
    if wire_len == 0 {
        return Err(ApiError::bad_request("empty gzip payload"));
    }
    let decoder = MultiGzDecoder::new(reader);
    read_bounded_stream_slabs(decoder, wire_len, max_bytes, "corrupt gzip payload", false)
}

/// Bounded streaming zstd decompression enforcing `window_log_max(22)` (4 MiB sliding window cap).
pub fn decompress_zstd_bounded(wire: &[u8]) -> Result<Bytes, ApiError> {
    Ok(
        decompress_zstd_slabs(Cursor::new(wire), wire.len(), MAX_INGEST_DECOMPRESSED_BYTES)?
            .into_bytes(),
    )
}

fn decompress_zstd_slabs<R: Read>(
    reader: R,
    wire_len: usize,
    max_bytes: usize,
) -> Result<BodyChunks, ApiError> {
    if wire_len == 0 {
        return Err(ApiError::bad_request("empty zstd payload"));
    }
    let mut decoder = zstd::stream::read::Decoder::new(reader)
        .map_err(|_| ApiError::bad_request("corrupt zstd payload"))?;
    decoder
        .window_log_max(ZSTD_WINDOW_LOG_MAX)
        .map_err(|_| ApiError::bad_request("failed to configure zstd decoder limits"))?;

    read_bounded_stream_slabs(decoder, wire_len, max_bytes, "corrupt zstd payload", true)
}

fn read_bounded_stream_slabs<R: Read>(
    mut reader: R,
    wire_len: usize,
    max_bytes: usize,
    corrupt_msg: &str,
    detect_zstd_window_limit: bool,
) -> Result<BodyChunks, ApiError> {
    // Accumulate strictly into bounded 64 KiB slabs WITHOUT ever flattening into a 4 MiB huge
    // segment, keeping worst-case mimalloc footprint minimal across concurrent requests!
    let initial_cap = wire_len
        .saturating_mul(4)
        .min(DECOMPRESS_INITIAL_CAP)
        .min(max_bytes);
    let mut slabs: Vec<Bytes> = Vec::new();
    let mut current = Vec::with_capacity(initial_cap);
    let mut total_len: usize = 0;
    let mut buf = [0u8; DECOMPRESS_CHUNK_BYTES];

    loop {
        let remaining = max_bytes - total_len;
        if remaining == 0 {
            // 1-byte overflow sentinel probe: distinguish exact 4 MiB payload from zip-bomb overflow!
            let mut probe = [0u8; 1];
            loop {
                match reader.read(&mut probe) {
                    Ok(0) => {
                        if !current.is_empty() {
                            slabs.push(Bytes::from(current));
                        }
                        return Ok(BodyChunks::from_chunks(slabs, total_len));
                    }
                    Ok(_) => {
                        return Err(ApiError::payload_too_large(format!(
                            "decompressed payload exceeds {max_bytes} byte limit"
                        )));
                    }
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Err(e) => {
                        return Err(classify_decompress_io_error(
                            &e,
                            corrupt_msg,
                            detect_zstd_window_limit,
                        ))
                    }
                }
            }
        }

        let to_read = buf.len().min(remaining);
        match reader.read(&mut buf[..to_read]) {
            Ok(0) => {
                if !current.is_empty() {
                    slabs.push(Bytes::from(current));
                }
                return Ok(BodyChunks::from_chunks(slabs, total_len));
            }
            Ok(n) => {
                let mut slice = &buf[..n];
                while !slice.is_empty() {
                    let slab_space = DECOMPRESS_SLAB_BYTES.saturating_sub(current.len());
                    if slab_space == 0 {
                        slabs.push(Bytes::from(current));
                        let next_slab_cap = DECOMPRESS_SLAB_BYTES.min(max_bytes - total_len);
                        current = Vec::with_capacity(next_slab_cap);
                        continue;
                    }
                    let take = slice.len().min(slab_space);
                    let needed = current.len() + take;
                    if needed > current.capacity() {
                        let next_cap = current
                            .capacity()
                            .max(4096)
                            .saturating_mul(2)
                            .min(DECOMPRESS_SLAB_BYTES)
                            .max(needed);
                        current.reserve_exact(next_cap - current.len());
                    }
                    current.extend_from_slice(&slice[..take]);
                    total_len += take;
                    slice = &slice[take..];
                }
            }
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => {
                return Err(classify_decompress_io_error(
                    &e,
                    corrupt_msg,
                    detect_zstd_window_limit,
                ))
            }
        }
    }
}

fn classify_decompress_io_error(
    err: &std::io::Error,
    corrupt_msg: &str,
    detect_zstd_window_limit: bool,
) -> ApiError {
    if detect_zstd_window_limit {
        let lower = err.to_string().to_ascii_lowercase();
        if lower.contains("too much memory") || lower.contains("window") {
            return ApiError::payload_too_large(
                "zstd frame exceeds maximum decompression window memory limit",
            );
        }
    }
    ApiError::bad_request(corrupt_msg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::Write;

    #[test]
    fn gzip_zip_bomb_rejected_with_413() {
        let mut enc = GzEncoder::new(Vec::new(), Compression::best());
        let zeros = vec![b'A'; 6 * 1024 * 1024]; // 6 MiB decompressed, ~6 KiB compressed
        enc.write_all(&zeros).unwrap();
        let compressed = enc.finish().unwrap();
        assert!(compressed.len() < 64 * 1024);

        let err = decompress_gzip_bounded(&compressed).unwrap_err();
        assert_eq!(err.status_code(), axum::http::StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn zstd_zip_bomb_rejected_with_413() {
        let zeros = vec![b'B'; 6 * 1024 * 1024];
        let compressed = zstd::bulk::compress(&zeros, 3).unwrap();
        assert!(compressed.len() < 64 * 1024);

        let err = decompress_zstd_bounded(&compressed).unwrap_err();
        assert_eq!(err.status_code(), axum::http::StatusCode::PAYLOAD_TOO_LARGE);
    }

    fn build_zstd_rle_frame(window_log: u32, rle_blocks: usize, block_len: u32) -> Vec<u8> {
        assert!((10..=30).contains(&window_log));
        assert!(rle_blocks >= 1 && block_len <= 131_072);
        let mut frame = Vec::with_capacity(6 + rle_blocks * 4);
        frame.extend_from_slice(&[0x28, 0xb5, 0x2f, 0xfd]); // RFC 8878 Zstd magic
        frame.push(0x00); // FHD: Window_Descriptor present, no FCS
        frame.push(((window_log - 10) << 3) as u8);
        for i in 0..rle_blocks {
            let last = u32::from(i + 1 == rle_blocks);
            let hdr = (block_len << 3) | (1 << 1) | last;
            frame.extend_from_slice(&hdr.to_le_bytes()[..3]);
            frame.push(b' ');
        }
        frame
    }

    #[test]
    fn corrupt_streams_rejected_with_400() {
        let err_gz = decompress_gzip_bounded(b"not a gzip stream").unwrap_err();
        assert_eq!(err_gz.status_code(), axum::http::StatusCode::BAD_REQUEST);

        let err_zs = decompress_zstd_bounded(b"not a zstd stream").unwrap_err();
        assert_eq!(err_zs.status_code(), axum::http::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn exact_4mib_boundary_for_gzip_and_zstd() {
        let exact = vec![b'X'; MAX_INGEST_DECOMPRESSED_BYTES];
        let over = vec![b'X'; MAX_INGEST_DECOMPRESSED_BYTES + 1];

        let mut gz_exact_enc = GzEncoder::new(Vec::new(), Compression::fast());
        gz_exact_enc.write_all(&exact).unwrap();
        let gz_exact = gz_exact_enc.finish().unwrap();
        let gz_ok = decompress_gzip_bounded(&gz_exact).expect("exact 4 MiB gzip must succeed");
        assert_eq!(gz_ok.len(), MAX_INGEST_DECOMPRESSED_BYTES);

        let mut gz_over_enc = GzEncoder::new(Vec::new(), Compression::fast());
        gz_over_enc.write_all(&over).unwrap();
        let gz_over = gz_over_enc.finish().unwrap();
        let gz_err = decompress_gzip_bounded(&gz_over).unwrap_err();
        assert_eq!(
            gz_err.status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );

        let zs_exact = zstd::bulk::compress(&exact, 1).unwrap();
        let zs_ok = decompress_zstd_bounded(&zs_exact).expect("exact 4 MiB zstd must succeed");
        assert_eq!(zs_ok.len(), MAX_INGEST_DECOMPRESSED_BYTES);

        let zs_over = zstd::bulk::compress(&over, 1).unwrap();
        let zs_err = decompress_zstd_bounded(&zs_over).unwrap_err();
        assert_eq!(
            zs_err.status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[test]
    fn zstd_window_log_above_22_rejected_with_413() {
        // window_log = 27 requests a 128 MiB window, exceeding ZSTD_WINDOW_LOG_MAX (22 = 4 MiB).
        let huge_window = build_zstd_rle_frame(27, 1, 64);
        let err = decompress_zstd_bounded(&huge_window).unwrap_err();
        assert_eq!(err.status_code(), axum::http::StatusCode::PAYLOAD_TOO_LARGE);

        // window_log = 22 with small payload is permitted.
        let ok_window = build_zstd_rle_frame(ZSTD_WINDOW_LOG_MAX, 1, 64);
        let out = decompress_zstd_bounded(&ok_window).expect("window_log=22 small frame ok");
        assert_eq!(out.len(), 64);

        // window_log = 22 RLE bomb (400 * 128 KiB = 50 MiB from 1,606 B wire) -> 413.
        let wlog22_bomb = build_zstd_rle_frame(ZSTD_WINDOW_LOG_MAX, 400, 131_072);
        assert_eq!(wlog22_bomb.len(), 1_606);
        let bomb_err = decompress_zstd_bounded(&wlog22_bomb).unwrap_err();
        assert_eq!(
            bomb_err.status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[tokio::test]
    async fn extract_ingest_body_respects_decompress_semaphore_and_body_budget() {
        let pool = DecompressPool::new(MAX_CONCURRENT_DECOMPRESSIONS);
        let budget = Arc::new(Semaphore::new(MAX_INFLIGHT_BODY_BYTES));
        let large_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LARGE_BODIES));
        let bomb = Bytes::from(build_zstd_rle_frame(ZSTD_WINDOW_LOG_MAX, 400, 131_072));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
        headers.insert(
            header::CONTENT_ENCODING,
            header::HeaderValue::from_static("zstd"),
        );

        let mut handles = Vec::new();
        for _ in 0..24 {
            let h = headers.clone();
            let b = bomb.clone();
            let p = pool.clone();
            let bg = Arc::clone(&budget);
            let ls = Arc::clone(&large_sem);
            handles.push(tokio::spawn(async move {
                let err = extract_ingest_body(&h, axum::body::Body::from(b), &p, &bg, &ls)
                    .await
                    .unwrap_err();
                err.status_code()
            }));
        }
        for h in handles {
            assert_eq!(h.await.unwrap(), axum::http::StatusCode::PAYLOAD_TOO_LARGE);
        }
        assert_eq!(
            pool.semaphore().available_permits(),
            MAX_CONCURRENT_DECOMPRESSIONS
        );
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);
        assert_eq!(large_sem.available_permits(), MAX_CONCURRENT_LARGE_BODIES);
        pool.shutdown().await;
    }

    #[tokio::test]
    async fn read_bounded_http_body_enforces_budget_429_and_raii_release() {
        let budget = Arc::new(Semaphore::new(1_024));
        let large_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LARGE_BODIES));
        let headers = HeaderMap::new();

        // First 700-byte body acquires 700 permits cleanly.
        let first = read_bounded_http_body(
            &headers,
            axum::body::Body::from(vec![b'a'; 700]),
            4_096,
            &budget,
            &large_sem,
        )
        .await
        .expect("first body fits in budget");
        assert_eq!(first.bytes.len(), 700);
        assert_eq!(first.guard.reserved_bytes(), 700);
        assert_eq!(budget.available_permits(), 324);

        // Second 700-byte body exceeds remaining 324 permits -> 429 Too Many Requests!
        let err = read_bounded_http_body(
            &headers,
            axum::body::Body::from(vec![b'b'; 700]),
            4_096,
            &budget,
            &large_sem,
        )
        .await
        .unwrap_err();
        assert_eq!(err.status_code(), axum::http::StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(budget.available_permits(), 324);

        // Dropping `first` releases all 700 permits immediately!
        drop(first);
        assert_eq!(budget.available_permits(), 1_024);

        // Now second body succeeds cleanly and drops permits upon exit.
        let second = read_bounded_http_body(
            &headers,
            axum::body::Body::from(vec![b'b'; 700]),
            4_096,
            &budget,
            &large_sem,
        )
        .await
        .expect("second body succeeds after permit release");
        drop(second);
        assert_eq!(budget.available_permits(), 1_024);
        assert_eq!(large_sem.available_permits(), MAX_CONCURRENT_LARGE_BODIES);
    }

    #[tokio::test]
    async fn extract_ingest_body_with_limit_enforces_256kib_wire_and_decompressed() {
        let pool = DecompressPool::new(MAX_CONCURRENT_DECOMPRESSIONS);
        let budget = Arc::new(Semaphore::new(MAX_INFLIGHT_BODY_BYTES));
        let large_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LARGE_BODIES));

        // 1. Exact 256 KiB identity accepted; 256 KiB + 1 rejected with 413.
        let mut h_id = HeaderMap::new();
        h_id.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/json"),
        );
        let ok_id = extract_ingest_body_with_limit(
            &h_id,
            axum::body::Body::from(vec![b'a'; MAX_FLAGS_EVALUATE_BODY_BYTES]),
            MAX_FLAGS_EVALUATE_BODY_BYTES,
            &pool,
            &budget,
            &large_sem,
        )
        .await
        .expect("exact 256 KiB identity must succeed");
        assert_eq!(ok_id.len(), MAX_FLAGS_EVALUATE_BODY_BYTES);
        drop(ok_id);

        let err_id = extract_ingest_body_with_limit(
            &h_id,
            axum::body::Body::from(vec![b'a'; MAX_FLAGS_EVALUATE_BODY_BYTES + 1]),
            MAX_FLAGS_EVALUATE_BODY_BYTES,
            &pool,
            &budget,
            &large_sem,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err_id.status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );

        // 2. Exact 256 KiB gzip accepted; 256 KiB + 1 gzip rejected with 413.
        let mut h_gz = h_id.clone();
        h_gz.insert(
            header::CONTENT_ENCODING,
            header::HeaderValue::from_static("gzip"),
        );
        let mut enc_ok = GzEncoder::new(Vec::new(), Compression::fast());
        enc_ok
            .write_all(&vec![b'b'; MAX_FLAGS_EVALUATE_BODY_BYTES])
            .unwrap();
        let gz_ok = enc_ok.finish().unwrap();
        let out_gz = extract_ingest_body_with_limit(
            &h_gz,
            axum::body::Body::from(gz_ok),
            MAX_FLAGS_EVALUATE_BODY_BYTES,
            &pool,
            &budget,
            &large_sem,
        )
        .await
        .expect("exact 256 KiB gzip must succeed");
        assert_eq!(out_gz.len(), MAX_FLAGS_EVALUATE_BODY_BYTES);
        drop(out_gz);

        let mut enc_over = GzEncoder::new(Vec::new(), Compression::fast());
        enc_over
            .write_all(&vec![b'b'; MAX_FLAGS_EVALUATE_BODY_BYTES + 1])
            .unwrap();
        let gz_over = enc_over.finish().unwrap();
        let err_gz = extract_ingest_body_with_limit(
            &h_gz,
            axum::body::Body::from(gz_over),
            MAX_FLAGS_EVALUATE_BODY_BYTES,
            &pool,
            &budget,
            &large_sem,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err_gz.status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );

        assert_eq!(
            pool.semaphore().available_permits(),
            MAX_CONCURRENT_DECOMPRESSIONS
        );
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);
        assert_eq!(large_sem.available_permits(), MAX_CONCURRENT_LARGE_BODIES);
        pool.shutdown().await;
    }

    #[tokio::test]
    async fn declared_content_length_allows_concurrent_440kib_and_fast_rejects_4x_3_99mib_flood() {
        let budget = Arc::new(Semaphore::new(MAX_INFLIGHT_BODY_BYTES));
        let large_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_LARGE_BODIES));

        // 1. 4 concurrent declared 440 KiB bodies (~1.76 MiB << 12 MiB) all succeed cleanly
        //    without consuming the 3-slot undeclared/chunked large-body semaphore.
        let medium_size = 440 * 1024;
        let mut h_med = HeaderMap::new();
        h_med.insert(
            header::CONTENT_LENGTH,
            header::HeaderValue::from_str(&medium_size.to_string()).unwrap(),
        );
        let mut held_med = Vec::new();
        for _ in 0..4 {
            let b = read_bounded_http_body_chunks(
                &h_med,
                axum::body::Body::from(vec![b'r'; medium_size]),
                MAX_INGEST_WIRE_BYTES,
                &budget,
                &large_sem,
            )
            .await
            .expect("4x 440 KiB declared bodies must fit in 12 MiB budget");
            assert_eq!(b.total_len, medium_size);
            assert_eq!(b.guard.reserved_bytes(), medium_size);
            held_med.push(b);
        }
        assert_eq!(
            budget.available_permits(),
            MAX_INFLIGHT_BODY_BYTES - 4 * medium_size
        );
        assert_eq!(large_sem.available_permits(), MAX_CONCURRENT_LARGE_BODIES);
        drop(held_med);
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);

        // 2. 4 concurrent declared 3.99 MiB bodies admit 3 (11.97 MiB <= 12 MiB) and fast-reject
        //    the 4th with 429 BEFORE reading a single frame!
        let flood_size = (399 * 1024 * 1024) / 100; // ~3.99 MiB
        let mut h_flood = HeaderMap::new();
        h_flood.insert(
            header::CONTENT_LENGTH,
            header::HeaderValue::from_str(&flood_size.to_string()).unwrap(),
        );
        let mut held_flood = Vec::new();
        for _ in 0..3 {
            let b = read_bounded_http_body_chunks(
                &h_flood,
                axum::body::Body::from(vec![b'f'; flood_size]),
                MAX_INGEST_WIRE_BYTES,
                &budget,
                &large_sem,
            )
            .await
            .expect("first 3x 3.99 MiB bodies fit in 12 MiB budget");
            held_flood.push(b);
        }
        let err = read_bounded_http_body_chunks(
            &h_flood,
            axum::body::Body::from(vec![b'f'; flood_size]),
            MAX_INGEST_WIRE_BYTES,
            &budget,
            &large_sem,
        )
        .await
        .err()
        .expect("4th 3.99 MiB body must be fast-rejected with 429");
        assert_eq!(err.status_code(), axum::http::StatusCode::TOO_MANY_REQUESTS);
        drop(held_flood);
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);

        // 3. Over-declared Content-Length shrinks excess reserved permits immediately on EOF.
        let mut h_over = HeaderMap::new();
        h_over.insert(
            header::CONTENT_LENGTH,
            header::HeaderValue::from_static("100000"),
        );
        let short = read_bounded_http_body_chunks(
            &h_over,
            axum::body::Body::from(vec![b's'; 1_234]),
            MAX_INGEST_WIRE_BYTES,
            &budget,
            &large_sem,
        )
        .await
        .expect("short body with larger Content-Length succeeds and shrinks");
        assert_eq!(short.total_len, 1_234);
        assert_eq!(short.guard.reserved_bytes(), 1_234);
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES - 1_234);
        drop(short);
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);

        // 4. Undeclared / chunked bodies (> 32 KiB) still strictly enforce 3-slot large_body_semaphore.
        let undeclared_headers = HeaderMap::new();
        let chunked_size = LARGE_BODY_WIRE_THRESHOLD + 1_024;
        let mut held_chunked = Vec::new();
        for _ in 0..MAX_CONCURRENT_LARGE_BODIES {
            let b = read_bounded_http_body_chunks(
                &undeclared_headers,
                axum::body::Body::from(vec![b'c'; chunked_size]),
                MAX_INGEST_WIRE_BYTES,
                &budget,
                &large_sem,
            )
            .await
            .expect("first 3 undeclared >32KiB bodies acquire large_body_semaphore");
            held_chunked.push(b);
        }
        assert_eq!(large_sem.available_permits(), 0);
        let chunked_err = read_bounded_http_body_chunks(
            &undeclared_headers,
            axum::body::Body::from(vec![b'c'; chunked_size]),
            MAX_INGEST_WIRE_BYTES,
            &budget,
            &large_sem,
        )
        .await
        .err()
        .expect("4th undeclared >32KiB body must be rejected by large_body_semaphore");
        assert_eq!(
            chunked_err.status_code(),
            axum::http::StatusCode::TOO_MANY_REQUESTS
        );
        drop(held_chunked);
        assert_eq!(budget.available_permits(), MAX_INFLIGHT_BODY_BYTES);
        assert_eq!(large_sem.available_permits(), MAX_CONCURRENT_LARGE_BODIES);
    }
}
