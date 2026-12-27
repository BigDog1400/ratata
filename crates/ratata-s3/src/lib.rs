//! Lightweight, `#![forbid(unsafe_code)]`, streaming S3/Tigris, local filesystem, and in-memory
//! object storage abstraction for Ratata Session Replays (`.rpack`) and SQLite backups.

#![forbid(unsafe_code)]

pub mod fs;
pub mod memory;
pub mod s3;
pub mod xml;

use bytes::Bytes;
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fmt;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use thiserror::Error;

pub use crate::fs::FsBlobStore;
pub use crate::memory::InMemoryBlobStore;
pub use crate::s3::{S3BlobStore, S3Config};

/// Maximum streaming chunk size emitted by [`BlobStore::get_object_stream`] and
/// [`BlobStore::get_range_stream`] (64 KiB, matching Ratata's 256 MB RAM budget).
pub const STREAM_CHUNK_BYTES: usize = 64 * 1024;

/// Maximum S3 object key length in bytes.
pub const MAX_OBJECT_KEY_BYTES: usize = 1024;

/// Maximum multipart part number permitted by S3 (`1..=10_000`).
pub const MAX_MULTIPART_PART_NUMBER: u32 = 10_000;

/// Reserved first-segment prefixes used by [`FsBlobStore`] internal metadata, rejected across
/// all backends by [`validate_object_key`] for full cross-backend parity.
pub(crate) const INTERNAL_MULTIPART_DIR: &str = ".ratata_multipart";
pub(crate) const INTERNAL_TMP_DIR: &str = ".ratata_tmp";
pub(crate) const INTERNAL_LIFECYCLE_FILE: &str = ".ratata_lifecycle.xml";

/// Boxed streaming body type yielding chunks of `<= STREAM_CHUNK_BYTES`.
pub type ByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, BlobStoreError>> + Send>>;

/// Boxed `Send` future used across the object-safe [`BlobStore`] trait.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Shared dynamic handle to any [`BlobStore`] backend (`S3BlobStore`, `FsBlobStore`, `InMemoryBlobStore`).
pub type DynBlobStore = Arc<dyn BlobStore>;

/// Concrete storage backend kind reported by [`BlobStore::backend_kind`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlobBackendKind {
    S3,
    Filesystem,
    InMemory,
}

impl BlobBackendKind {
    /// Returns the canonical snake_case identifier for telemetry and health snapshots.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::S3 => "s3",
            Self::Filesystem => "filesystem",
            Self::InMemory => "in_memory",
        }
    }
}

/// Output returned after storing an object via `put_object`, `put_file`, `put_stream`, or
/// `complete_multipart_upload`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PutObjectOutput {
    pub etag: Option<String>,
    pub content_length: u64,
}

/// Active multipart upload handle created by [`BlobStore::create_multipart_upload`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MultipartUpload {
    pub key: String,
    pub upload_id: String,
    pub content_type: String,
}

/// Metadata for a single uploaded multipart part returned by [`BlobStore::upload_part`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompletedPart {
    pub part_number: u32,
    pub etag: String,
    pub size_bytes: u64,
}

/// Metadata returned by [`BlobStore::head_object`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectMetadata {
    pub content_length: u64,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// Object listing entry returned by [`BlobStore::list_objects`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectInfo {
    pub key: String,
    pub size: u64,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

/// Streaming download response returned by [`BlobStore::get_object_stream`] and
/// [`BlobStore::get_range_stream`].
pub struct BlobStreamResponse {
    pub content_length: u64,
    pub total_size: Option<u64>,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub stream: ByteStream,
}

impl fmt::Debug for BlobStreamResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BlobStreamResponse")
            .field("content_length", &self.content_length)
            .field("total_size", &self.total_size)
            .field("content_type", &self.content_type)
            .field("etag", &self.etag)
            .field("stream", &"<ByteStream>")
            .finish()
    }
}

/// Atomic telemetry counters snapshot for Tigris/S3 cost & health monitoring.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlobStoreMetricsSnapshot {
    pub put_requests: u64,
    pub list_requests: u64,
    pub get_requests: u64,
    pub range_get_requests: u64,
    pub head_requests: u64,
    pub delete_requests: u64,
    pub lifecycle_requests: u64,
    pub multipart_requests: u64,
    pub bytes_uploaded: u64,
    pub bytes_downloaded: u64,
    pub errors: u64,
}

/// Lock-free atomic metrics container shared across all [`BlobStore`] backends.
#[derive(Debug, Default)]
pub struct BlobStoreMetrics {
    put_requests: AtomicU64,
    list_requests: AtomicU64,
    get_requests: AtomicU64,
    range_get_requests: AtomicU64,
    head_requests: AtomicU64,
    delete_requests: AtomicU64,
    lifecycle_requests: AtomicU64,
    multipart_requests: AtomicU64,
    bytes_uploaded: AtomicU64,
    bytes_downloaded: AtomicU64,
    errors: AtomicU64,
}

impl BlobStoreMetrics {
    /// Creates a zero-initialized [`BlobStoreMetrics`] instance.
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns a point-in-time snapshot of all atomic counters.
    pub fn snapshot(&self) -> BlobStoreMetricsSnapshot {
        BlobStoreMetricsSnapshot {
            put_requests: self.put_requests.load(Ordering::Relaxed),
            list_requests: self.list_requests.load(Ordering::Relaxed),
            get_requests: self.get_requests.load(Ordering::Relaxed),
            range_get_requests: self.range_get_requests.load(Ordering::Relaxed),
            head_requests: self.head_requests.load(Ordering::Relaxed),
            delete_requests: self.delete_requests.load(Ordering::Relaxed),
            lifecycle_requests: self.lifecycle_requests.load(Ordering::Relaxed),
            multipart_requests: self.multipart_requests.load(Ordering::Relaxed),
            bytes_uploaded: self.bytes_uploaded.load(Ordering::Relaxed),
            bytes_downloaded: self.bytes_downloaded.load(Ordering::Relaxed),
            errors: self.errors.load(Ordering::Relaxed),
        }
    }

    pub(crate) fn inc_put(&self) {
        self.put_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_list(&self) {
        self.list_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_get(&self) {
        self.get_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_range_get(&self) {
        self.range_get_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_head(&self) {
        self.head_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_delete(&self) {
        self.delete_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_lifecycle(&self) {
        self.lifecycle_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn inc_multipart(&self) {
        self.multipart_requests.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn add_uploaded(&self, bytes: u64) {
        self.bytes_uploaded.fetch_add(bytes, Ordering::Relaxed);
    }

    pub(crate) fn add_downloaded(&self, bytes: u64) {
        self.bytes_downloaded.fetch_add(bytes, Ordering::Relaxed);
    }

    pub(crate) fn inc_error(&self) {
        self.errors.fetch_add(1, Ordering::Relaxed);
    }
}

/// Errors returned by [`BlobStore`] implementations.
///
/// Secret credentials, signing keys, and `Authorization` headers are NEVER included in any error.
#[derive(Debug, Error)]
pub enum BlobStoreError {
    #[error("invalid object key: {0}")]
    InvalidKey(String),

    #[error("invalid blob store configuration: {0}")]
    InvalidConfig(String),

    #[error("range not satisfiable: {message}")]
    RangeNotSatisfiable {
        total_size: Option<u64>,
        message: String,
    },

    #[error("object not found: {0}")]
    NotFound(String),

    #[error("upstream object store error (HTTP {status}{}): {message}", code.as_deref().map(|c| format!(" {c}")).unwrap_or_default())]
    Upstream {
        status: u16,
        code: Option<String>,
        message: String,
    },

    #[error("object store request timed out: {0}")]
    Timeout(String),

    #[error("request signing failed: {0}")]
    Signing(String),

    #[error("XML parse/encode error: {0}")]
    Xml(String),

    #[error("object store I/O error: {0}")]
    Io(String),

    #[error("invalid multipart upload operation: {0}")]
    InvalidMultipart(String),
}

/// Unified asynchronous object storage trait implemented by [`S3BlobStore`], [`FsBlobStore`], and
/// [`InMemoryBlobStore`].
pub trait BlobStore: Send + Sync + fmt::Debug {
    fn backend_kind(&self) -> BlobBackendKind;
    fn bucket_name(&self) -> &str;
    fn metrics(&self) -> BlobStoreMetricsSnapshot;

    fn put_object<'a>(
        &'a self,
        key: &'a str,
        body: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>>;

    fn put_file<'a>(
        &'a self,
        key: &'a str,
        path: &'a Path,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>>;

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        stream: ByteStream,
        content_length: Option<u64>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>>;

    fn create_multipart_upload<'a>(
        &'a self,
        key: &'a str,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<MultipartUpload, BlobStoreError>>;

    fn upload_part<'a>(
        &'a self,
        upload: &'a MultipartUpload,
        part_number: u32,
        body: Bytes,
    ) -> BoxFuture<'a, Result<CompletedPart, BlobStoreError>>;

    fn complete_multipart_upload<'a>(
        &'a self,
        upload: &'a MultipartUpload,
        parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>>;

    fn abort_multipart_upload<'a>(
        &'a self,
        upload: &'a MultipartUpload,
    ) -> BoxFuture<'a, Result<(), BlobStoreError>>;

    fn get_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Bytes, BlobStoreError>>;

    fn get_object_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<BlobStreamResponse, BlobStoreError>>;

    fn get_range<'a>(
        &'a self,
        key: &'a str,
        start: u64,
        end_inclusive: u64,
    ) -> BoxFuture<'a, Result<Bytes, BlobStoreError>>;

    fn get_range_stream<'a>(
        &'a self,
        key: &'a str,
        start: u64,
        end_inclusive: u64,
    ) -> BoxFuture<'a, Result<BlobStreamResponse, BlobStoreError>>;

    fn head_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectMetadata>, BlobStoreError>>;

    fn delete_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BlobStoreError>>;

    fn list_objects<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<ObjectInfo>, BlobStoreError>>;

    fn put_bucket_lifecycle_replays<'a>(
        &'a self,
        prefix: &'a str,
        expiration_days: u32,
    ) -> BoxFuture<'a, Result<(), BlobStoreError>>;

    fn get_bucket_lifecycle<'a>(&'a self) -> BoxFuture<'a, Result<Option<String>, BlobStoreError>>;
}

/// Validates an object key against traversal, control characters, empty segments, and bounds.
pub fn validate_object_key(key: &str) -> Result<(), BlobStoreError> {
    if key.is_empty() {
        return Err(BlobStoreError::InvalidKey(
            "object key must not be empty".to_owned(),
        ));
    }
    if key.len() > MAX_OBJECT_KEY_BYTES {
        return Err(BlobStoreError::InvalidKey(format!(
            "object key exceeds maximum length of {MAX_OBJECT_KEY_BYTES} bytes"
        )));
    }
    if key.starts_with('/') || key.ends_with('/') {
        return Err(BlobStoreError::InvalidKey(
            "object key must not start or end with '/'".to_owned(),
        ));
    }
    if key
        .bytes()
        .any(|b| b == 0 || b == b'\\' || b < 0x20 || b == 0x7f)
    {
        return Err(BlobStoreError::InvalidKey(
            "object key contains disallowed backslash or control characters".to_owned(),
        ));
    }
    for segment in key.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(BlobStoreError::InvalidKey(
                "object key contains empty or relative path segment ('.', '..')".to_owned(),
            ));
        }
    }
    let first_segment = key.split('/').next().unwrap_or("");
    if first_segment == INTERNAL_MULTIPART_DIR
        || first_segment == INTERNAL_TMP_DIR
        || first_segment == INTERNAL_LIFECYCLE_FILE
    {
        return Err(BlobStoreError::InvalidKey(format!(
            "object key '{key}' uses a reserved internal prefix"
        )));
    }
    Ok(())
}

/// Validates a listing or lifecycle prefix (empty string and trailing `/` are allowed).
pub fn validate_prefix(prefix: &str) -> Result<(), BlobStoreError> {
    if prefix.is_empty() {
        return Ok(());
    }
    if prefix.len() > MAX_OBJECT_KEY_BYTES {
        return Err(BlobStoreError::InvalidKey(format!(
            "prefix exceeds maximum length of {MAX_OBJECT_KEY_BYTES} bytes"
        )));
    }
    if prefix.starts_with('/') {
        return Err(BlobStoreError::InvalidKey(
            "prefix must not start with '/'".to_owned(),
        ));
    }
    if prefix
        .bytes()
        .any(|b| b == 0 || b == b'\\' || b < 0x20 || b == 0x7f)
    {
        return Err(BlobStoreError::InvalidKey(
            "prefix contains disallowed backslash or control characters".to_owned(),
        ));
    }
    let trimmed = prefix.strip_suffix('/').unwrap_or(prefix);
    if !trimmed.is_empty() {
        for segment in trimmed.split('/') {
            if segment.is_empty() || segment == "." || segment == ".." {
                return Err(BlobStoreError::InvalidKey(
                    "prefix contains empty or relative path segment ('.', '..')".to_owned(),
                ));
            }
        }
    }
    Ok(())
}

/// RFC 3986 single-encoding for S3 path segments: preserves `/`, percent-encodes all non-unreserved
/// bytes in uppercase hex (`%XX`).
pub fn encode_key_path(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for (idx, segment) in key.split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        encode_rfc3986_into(segment, &mut out);
    }
    out
}

/// RFC 3986 percent-encoding for S3 query parameter keys and values.
pub fn encode_query_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    encode_rfc3986_into(value, &mut out);
    out
}

fn encode_rfc3986_into(input: &str, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
}

/// Computes a deterministic quoted ETag from SHA-256 bytes (used by local/in-memory backends).
pub(crate) fn quoted_sha256_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

/// Validates multipart part numbers (`1..=10_000`), non-empty ETags, and strictly ascending
/// `part_number` order (matching AWS S3 `InvalidPartOrder`), rejecting empty, duplicate, or
/// unsorted part lists.
pub(crate) fn validate_ordered_parts(parts: &[CompletedPart]) -> Result<(), BlobStoreError> {
    if parts.is_empty() {
        return Err(BlobStoreError::InvalidMultipart(
            "cannot complete multipart upload with zero parts".to_owned(),
        ));
    }
    for p in parts {
        if p.part_number == 0 || p.part_number > MAX_MULTIPART_PART_NUMBER {
            return Err(BlobStoreError::InvalidMultipart(format!(
                "invalid multipart part_number {} (expected 1..={MAX_MULTIPART_PART_NUMBER})",
                p.part_number
            )));
        }
        if p.etag.trim().is_empty() {
            return Err(BlobStoreError::InvalidMultipart(format!(
                "missing ETag for multipart part {}",
                p.part_number
            )));
        }
    }
    for pair in parts.windows(2) {
        if pair[0].part_number == pair[1].part_number {
            return Err(BlobStoreError::InvalidMultipart(format!(
                "duplicate multipart part_number {}",
                pair[0].part_number
            )));
        }
        if pair[0].part_number > pair[1].part_number {
            return Err(BlobStoreError::InvalidMultipart(format!(
                "multipart parts must be in strictly ascending order (InvalidPartOrder: {} followed by {})",
                pair[0].part_number, pair[1].part_number
            )));
        }
    }
    Ok(())
}

/// Validates an inclusive byte range `[start, end_inclusive]` against an object of length `total`.
/// Returns `(start, clamped_end_inclusive)`.
pub(crate) fn resolve_inclusive_range(
    start: u64,
    end_inclusive: u64,
    total: u64,
) -> Result<(u64, u64), BlobStoreError> {
    if start > end_inclusive {
        return Err(BlobStoreError::RangeNotSatisfiable {
            total_size: Some(total),
            message: format!("range start {start} exceeds end {end_inclusive}"),
        });
    }
    if total == 0 || start >= total {
        return Err(BlobStoreError::RangeNotSatisfiable {
            total_size: Some(total),
            message: format!("range start {start} out of bounds for object size {total}"),
        });
    }
    let clamped_end = end_inclusive.min(total - 1);
    Ok((start, clamped_end))
}

/// Parses the total object size from an HTTP `Content-Range` header such as
/// `bytes 0-99/1000` or `bytes */1000`.
pub(crate) fn parse_content_range_total(header_value: &str) -> Option<u64> {
    let (_, total_str) = header_value.rsplit_once('/')?;
    let trimmed = total_str.trim();
    if trimmed == "*" {
        return None;
    }
    trimmed.parse::<u64>().ok()
}

/// Parses an HTTP `Content-Range` header of the form `bytes <start>-<end>/<total|*>`
/// into `(start, end_inclusive, total_size)`.
pub(crate) fn parse_content_range_spec(header_value: &str) -> Option<(u64, u64, Option<u64>)> {
    let trimmed = header_value.trim();
    let (unit, rest) = trimmed.split_once(char::is_whitespace)?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (range_part, total_part) = rest.trim_start().split_once('/')?;
    let (start_str, end_str) = range_part.trim().split_once('-')?;
    let start = start_str.trim().parse::<u64>().ok()?;
    let end = end_str.trim().parse::<u64>().ok()?;
    let total_trimmed = total_part.trim();
    let total = if total_trimmed == "*" {
        None
    } else {
        Some(total_trimmed.parse::<u64>().ok()?)
    };
    Some((start, end, total))
}

/// Stream adapter that enforces `<= STREAM_CHUNK_BYTES` chunks, optionally slices a sub-range
/// `[skip_bytes .. skip_bytes + take_bytes]`, validates range satisfaction on EOF, and updates
/// `metrics.bytes_downloaded`.
pub(crate) struct BoundedChunkStream<S> {
    inner: S,
    pending: VecDeque<Bytes>,
    skip_remaining: u64,
    take_remaining: Option<u64>,
    require_range_satisfied: bool,
    yielded_any: bool,
    metrics: Arc<BlobStoreMetrics>,
    done: bool,
}

impl<S> BoundedChunkStream<S> {
    pub(crate) fn new(
        inner: S,
        skip_remaining: u64,
        take_remaining: Option<u64>,
        metrics: Arc<BlobStoreMetrics>,
    ) -> Self {
        Self::new_with_range_check(inner, skip_remaining, take_remaining, false, metrics)
    }

    pub(crate) fn new_range(
        inner: S,
        skip_remaining: u64,
        take_remaining: Option<u64>,
        metrics: Arc<BlobStoreMetrics>,
    ) -> Self {
        Self::new_with_range_check(inner, skip_remaining, take_remaining, true, metrics)
    }

    fn new_with_range_check(
        inner: S,
        skip_remaining: u64,
        take_remaining: Option<u64>,
        require_range_satisfied: bool,
        metrics: Arc<BlobStoreMetrics>,
    ) -> Self {
        Self {
            inner,
            pending: VecDeque::new(),
            skip_remaining,
            take_remaining,
            require_range_satisfied,
            yielded_any: false,
            metrics,
            done: take_remaining == Some(0) && !require_range_satisfied,
        }
    }
}

impl<S> Stream for BoundedChunkStream<S>
where
    S: Stream<Item = Result<Bytes, BlobStoreError>> + Unpin,
{
    type Item = Result<Bytes, BlobStoreError>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        loop {
            if let Some(chunk) = this.pending.pop_front() {
                this.yielded_any = true;
                this.metrics.add_downloaded(chunk.len() as u64);
                return Poll::Ready(Some(Ok(chunk)));
            }
            if this.done {
                return Poll::Ready(None);
            }
            match Pin::new(&mut this.inner).poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(None) => {
                    this.done = true;
                    if this.skip_remaining > 0
                        || (this.require_range_satisfied && !this.yielded_any)
                    {
                        this.metrics.inc_error();
                        return Poll::Ready(Some(Err(BlobStoreError::RangeNotSatisfiable {
                            total_size: None,
                            message:
                                "range start out of bounds: upstream stream ended before satisfying requested range"
                                    .to_owned(),
                        })));
                    }
                    return Poll::Ready(None);
                }
                Poll::Ready(Some(Err(err))) => {
                    this.done = true;
                    this.metrics.inc_error();
                    return Poll::Ready(Some(Err(err)));
                }
                Poll::Ready(Some(Ok(mut chunk))) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    // Apply optional leading skip (used when upstream returns 200 instead of 206).
                    if this.skip_remaining > 0 {
                        let len = chunk.len() as u64;
                        if len <= this.skip_remaining {
                            this.skip_remaining -= len;
                            continue;
                        }
                        let skip_usize = this.skip_remaining as usize;
                        this.skip_remaining = 0;
                        chunk = chunk.slice(skip_usize..);
                    }
                    // Apply optional remaining byte cap.
                    if let Some(ref mut rem) = this.take_remaining {
                        if *rem == 0 {
                            this.done = true;
                            if this.require_range_satisfied && !this.yielded_any {
                                this.metrics.inc_error();
                                return Poll::Ready(Some(Err(
                                    BlobStoreError::RangeNotSatisfiable {
                                        total_size: None,
                                        message: "empty range response".to_owned(),
                                    },
                                )));
                            }
                            return Poll::Ready(None);
                        }
                        if (chunk.len() as u64) > *rem {
                            let take_usize = *rem as usize;
                            chunk = chunk.slice(..take_usize);
                        }
                        *rem -= chunk.len() as u64;
                        if *rem == 0 {
                            this.done = true;
                        }
                    }
                    // Slice into <= STREAM_CHUNK_BYTES pieces (zero-copy via Bytes::split_to).
                    while chunk.len() > STREAM_CHUNK_BYTES {
                        let piece = chunk.split_to(STREAM_CHUNK_BYTES);
                        this.pending.push_back(piece);
                    }
                    if !chunk.is_empty() {
                        this.pending.push_back(chunk);
                    }
                }
            }
        }
    }
}

/// Converts an in-memory [`Bytes`] buffer into a 64 KiB-chunked [`ByteStream`] with metrics tracking.
pub(crate) fn bytes_to_chunked_stream(data: Bytes, metrics: Arc<BlobStoreMetrics>) -> ByteStream {
    let raw = futures_util::stream::once(async move { Ok::<Bytes, BlobStoreError>(data) });
    Box::pin(BoundedChunkStream::new(Box::pin(raw), 0, None, metrics))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_validation_rejects_traversal_and_control_chars() {
        assert!(validate_object_key("replays/1/2026/01/02/test.rpack").is_ok());
        assert!(validate_object_key("").is_err());
        assert!(validate_object_key("/leading/slash").is_err());
        assert!(validate_object_key("trailing/slash/").is_err());
        assert!(validate_object_key("a//b").is_err());
        assert!(validate_object_key("a/../b").is_err());
        assert!(validate_object_key("..").is_err());
        assert!(validate_object_key("a/./b").is_err());
        assert!(validate_object_key("a\\b").is_err());
        assert!(validate_object_key("a\0b").is_err());
        assert!(validate_object_key("a\nb").is_err());
        assert!(validate_object_key(".ratata_multipart/x").is_err());
        assert!(validate_object_key(".ratata_tmp/x").is_err());
        assert!(validate_object_key(".ratata_lifecycle.xml").is_err());
    }

    #[test]
    fn prefix_validation_allows_empty_and_trailing_slash() {
        assert!(validate_prefix("").is_ok());
        assert!(validate_prefix("replays/").is_ok());
        assert!(validate_prefix("backups/core/2026-").is_ok());
        assert!(validate_prefix("/bad").is_err());
        assert!(validate_prefix("../bad").is_err());
        assert!(validate_prefix("a/../b").is_err());
    }

    #[test]
    fn rfc3986_encoding_preserves_slashes() {
        assert_eq!(
            encode_key_path("replays/1/hello world+foo/file_1.rpack"),
            "replays/1/hello%20world%2Bfoo/file_1.rpack"
        );
        assert_eq!(
            encode_query_component("replays/1/a+b c"),
            "replays%2F1%2Fa%2Bb%20c"
        );
    }

    #[test]
    fn parses_content_range_headers() {
        assert_eq!(parse_content_range_total("bytes 0-9/12345"), Some(12345));
        assert_eq!(parse_content_range_total("bytes */987"), Some(987));
        assert_eq!(parse_content_range_total("bytes 0-9/*"), None);
        assert_eq!(
            parse_content_range_spec("bytes 10-19/12345"),
            Some((10, 19, Some(12345)))
        );
        assert_eq!(parse_content_range_spec("bytes 0-9/*"), Some((0, 9, None)));
        assert_eq!(parse_content_range_spec("bytes */100"), None);
    }

    #[test]
    fn validates_strict_ascending_multipart_parts() {
        let p1 = CompletedPart {
            part_number: 1,
            etag: "\"e1\"".to_owned(),
            size_bytes: 5,
        };
        let p2 = CompletedPart {
            part_number: 2,
            etag: "\"e2\"".to_owned(),
            size_bytes: 5,
        };
        assert!(validate_ordered_parts(&[p1.clone(), p2.clone()]).is_ok());
        assert!(matches!(
            validate_ordered_parts(&[p2, p1.clone()]),
            Err(BlobStoreError::InvalidMultipart(_))
        ));
        assert!(matches!(
            validate_ordered_parts(&[p1.clone(), p1]),
            Err(BlobStoreError::InvalidMultipart(_))
        ));
    }
}
