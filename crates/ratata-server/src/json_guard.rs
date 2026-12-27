//! Zero-DOM-allocation, zero-heap-scratch byte-level RFC 8259 streaming JSON pre-scanner,
//! weighted Rust-DOM heap budget guard, and dedicated fixed-thread [`JsonWorkPool`].
//!
//! Defeats compressed "JSON-DOM amplification bombs" AND valid-limit `BTreeMap` heap-amplification
//! bombs (e.g., `723 B` gzip expanding to `31,900` nested `{"":...}` `BTreeMap` `LeafNode`s =
//! `~45 MiB`, or `4.1 KiB` gzip expanding to a `4 MiB` string that previously allocated `8 MiB`
//! `serde_json::IoRead::scratch` across Tokio's 32-thread blocking pool) by:
//! - Scanning [`BodyChunks`] slices directly in a single iterative (zero-recursion,
//!   `#![forbid(unsafe_code)]`) RFC 8259 byte-level pass with **zero heap scratch allocation**
//!   for ignored string values.
//! - Rejecting non-object roots on `/api/v1/*` on the VERY FIRST token (`[0,0,...]` aborts in O(1)).
//! - Enforcing hard structural AND weighted Rust-DOM heap caps:
//!   - `MAX_JSON_NODES = 65_536`, `MAX_JSON_DEPTH = 32`,
//!   - `MAX_ESTIMATED_JSON_HEAP_BYTES = 6 MiB` (`/capture`, `/batch`, `ApiJson`),
//!   - `MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES = 1 MiB` (`/flags/evaluate`),
//!     charging realistic `BTreeMap` `LeafNode` (`768 B`) vs flat typed struct (`256 B`) costs plus
//!     exact decoded string byte lengths.
//! - Running heavy JSON scans and typed deserialization (`len > 32 KiB || estimated_heap > 64 KiB`)
//!   on a dedicated fixed 2-thread OS pool ([`JsonWorkPool`], `ratata-json-0..1`), with multi-MB
//!   typed deserialization (`len > 256 KiB || estimated_heap > 512 KiB`) pinned to a single
//!   dedicated OS thread (`ratata-json-heavy`, `Semaphore(1)`) strictly separate from
//!   `DecompressPool` and Tokio's 32-thread `spawn_blocking` pool.

use crate::auth::{classify_key_prefix, finish_public_auth, KeyPrefixClass, PublicProjectAuth};
use crate::compression::{BodyChunks, BoundedBodyChunks, IngestBody};
use crate::error::ApiError;
use crate::state::AppState;
use bytes::Bytes;
use serde::de::DeserializeOwned;
use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

/// Hard cap on total JSON structural nodes (every JSON value AND every object key) per request.
/// Comfortably supports `4,096` compact events (~15 tokens each), `1,000` rich events (~60 tokens
/// each), or `4 MiB` string payloads while capping worst-case `serde_json` heap per accepted
/// request.
pub const MAX_JSON_NODES: usize = 65_536;

/// Hard cap on JSON container nesting depth (`{` / `[`), preventing deep recursion & allocator
/// amplification.
pub const MAX_JSON_DEPTH: usize = 32;

/// Hard cap on weighted estimated Rust-DOM heap (`6 MiB`) for `/api/v1/capture`, `/api/v1/batch`,
/// and `ApiJson` control-plane routes.
///
/// Comfortably admits `4,096` minimal/compact events, `1,000` rich 15-property events, and `4 MiB`
/// single-string payloads while immediately rejecting `BTreeMap` amplification bombs (`440×29` =
/// `~11 MiB`, `1,100×29` = `~28 MiB`) with `413 Payload Too Large` and zero `BTreeMap` allocations.
pub const MAX_ESTIMATED_JSON_HEAP_BYTES: usize = 6 * 1024 * 1024;

/// Tighter weighted estimated Rust-DOM heap cap (`1 MiB`) for `POST /api/v1/flags/evaluate`.
pub const MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES: usize = 1024 * 1024;

/// Maximum concurrent general heavy JSON scan/deserialization tasks (`2` fixed OS threads `ratata-json-0..1`).
pub const MAX_CONCURRENT_JSON_PARSES: usize = 2;

/// Raw byte threshold (`32 KiB`) above which JSON scan/deserialization offloads to [`JsonWorkPool`].
pub const HEAVY_JSON_PARSE_THRESHOLD: usize = 32 * 1024;

/// Estimated heap threshold (`64 KiB`) above which typed JSON deserialization offloads to
/// [`JsonWorkPool`] even when raw JSON bytes are `<= 32 KiB`.
pub const HEAVY_JSON_HEAP_THRESHOLD: usize = 64 * 1024;

/// Raw byte threshold (`256 KiB`) above which typed JSON deserialization pins to the dedicated
/// single-thread heavy lane (`ratata-json-heavy`, `Semaphore(1)`) so multi-MB `serde_json::IoRead`
/// scratch allocations reuse one thread's allocator arena instead of multiplying across threads.
pub const HEAVY_JSON_DESERIALIZE_RAW_THRESHOLD: usize = 256 * 1024;

/// Estimated heap threshold (`512 KiB`) above which typed JSON deserialization pins to the
/// dedicated single-thread heavy lane (`ratata-json-heavy`, `Semaphore(1)`).
pub const HEAVY_JSON_DESERIALIZE_HEAP_THRESHOLD: usize = 512 * 1024;

/// Baseline heap charge per opened container (`{` or `[`), bounding `65,536` empty containers.
const ESTIMATED_EMPTY_CONTAINER_BYTES: usize = 64;

/// First-entry heap charge for flat typed structs (root object at depth `1` and direct elements of
/// the top-level `"batch"` array — deserialized without allocating a `BTreeMap` `LeafNode`).
const ESTIMATED_TYPED_OBJECT_BYTES: usize = 256;

/// First-entry heap charge for all non-typed non-empty JSON objects (`properties`,
/// `person_properties`, `group_properties`, `$set`, `$set_once`, nested objects inside properties,
/// and nested objects in `ApiJson` at depth `>= 2` — each allocates a `BTreeMap` `LeafNode` ~640 B).
const ESTIMATED_NESTED_OBJECT_BYTES: usize = 768;

/// First-element heap charge for any non-empty JSON array (`Vec` backing allocation).
const ESTIMATED_NONEMPTY_ARRAY_BYTES: usize = 128;

/// Per-entry (object key+value pair) or per-element (array item) structural heap charge, in
/// addition to exact decoded UTF-8 string byte lengths.
const ESTIMATED_ENTRY_OR_ELEMENT_BYTES: usize = 48;

/// Maximum top-level `"api_key"` string length captured into a stack buffer during pre-scan.
/// Valid Ratata API keys are ~72 ASCII bytes; capping copy length avoids multi-MB heap copies.
const MAX_SCANNED_API_KEY_LEN: usize = 256;

/// Maximum top-level object key length captured on the stack for matching `"api_key"`, `"batch"`,
/// `"event"`, and `"distinct_id"`.
const MAX_SCANNED_TOP_KEY_LEN: usize = 64;

type JsonTask = Box<dyn FnOnce(OwnedSemaphorePermit) + Send + 'static>;

struct JsonJob {
    permit: OwnedSemaphorePermit,
    task: JsonTask,
}

struct StartedJsonWorkers {
    tx: Option<Sender<JsonJob>>,
    handles: Vec<JoinHandle<()>>,
}

impl Drop for StartedJsonWorkers {
    fn drop(&mut self) {
        self.tx.take();
        for handle in self.handles.drain(..) {
            let _ = handle.join();
        }
    }
}

struct StartedHeavyWorker {
    tx: Option<Sender<JsonJob>>,
    handle: Option<JoinHandle<()>>,
}

impl Drop for StartedHeavyWorker {
    fn drop(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

struct JsonWorkPoolInner {
    max_concurrent: usize,
    semaphore: Arc<Semaphore>,
    heavy_semaphore: Arc<Semaphore>,
    shutting_down: AtomicBool,
    workers: Mutex<Option<StartedJsonWorkers>>,
    heavy_worker: Mutex<Option<StartedHeavyWorker>>,
}

/// Dedicated fixed-thread OS worker pool (`ratata-json-0..1` + single heavy deserialization thread
/// `ratata-json-heavy`) for heavy JSON scans and typed deserialization, preventing Tokio's
/// 32-thread `spawn_blocking` pool and multi-thread `serde_json::IoRead` scratch allocations from
/// accumulating per-thread mimalloc large-segment caches.
///
/// Kept strictly separate from [`crate::compression::DecompressPool`] so the concurrency semaphore
/// DAG remains strictly acyclic (`decompress_pool -> flags_eval_heavy_semaphore -> json_work_pool`).
#[derive(Clone)]
pub struct JsonWorkPool {
    inner: Arc<JsonWorkPoolInner>,
}

impl fmt::Debug for JsonWorkPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("JsonWorkPool")
            .field("max_concurrent", &self.inner.max_concurrent)
            .field(
                "available_permits",
                &self.inner.semaphore.available_permits(),
            )
            .field(
                "heavy_available_permits",
                &self.inner.heavy_semaphore.available_permits(),
            )
            .finish()
    }
}

impl JsonWorkPool {
    /// Creates a bounded JSON worker pool with `max_concurrent` general permits plus a dedicated
    /// single-thread heavy deserialization lane (`Semaphore(1)`) with lazy worker threads.
    pub fn new(max_concurrent: usize) -> Self {
        let cap = max_concurrent.max(1);
        Self {
            inner: Arc::new(JsonWorkPoolInner {
                max_concurrent: cap,
                semaphore: Arc::new(Semaphore::new(cap)),
                heavy_semaphore: Arc::new(Semaphore::new(1)),
                shutting_down: AtomicBool::new(false),
                workers: Mutex::new(None),
                heavy_worker: Mutex::new(None),
            }),
        }
    }

    /// Returns the underlying general concurrency semaphore (`Semaphore(2)`).
    pub fn semaphore(&self) -> &Arc<Semaphore> {
        &self.inner.semaphore
    }

    /// Returns the dedicated single-thread heavy deserialization semaphore (`Semaphore(1)`).
    pub fn heavy_semaphore(&self) -> &Arc<Semaphore> {
        &self.inner.heavy_semaphore
    }

    /// Gracefully closes both worker channels and joins any spawned `ratata-json-*` and
    /// `ratata-json-heavy` threads on Tokio's blocking pool (avoiding synchronous
    /// `JoinHandle::join` on async worker threads).
    pub async fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::Release);
        let started = {
            let mut guard = match self.inner.workers.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.take()
        };
        let heavy = {
            let mut guard = match self.inner.heavy_worker.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard.take()
        };
        if started.is_some() || heavy.is_some() {
            let _ = tokio::task::spawn_blocking(move || {
                drop(started);
                drop(heavy);
            })
            .await;
        }
    }

    /// Acquires an `OwnedSemaphorePermit` and executes `f` on one of the fixed `ratata-json-*`
    /// worker threads. Moves the permit into the worker job so caller cancellation NEVER releases
    /// the slot before `f` and its owned buffers drop.
    pub async fn execute<T, F>(&self, f: F) -> Result<T, ApiError>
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
            .map_err(|_| ApiError::service_unavailable("json parser pool unavailable"))?;
        let tx = self.ensure_workers_started()?;
        let (reply_tx, reply_rx) = oneshot::channel::<T>();
        let task: JsonTask = Box::new(move |permit| {
            let out = f();
            if reply_tx.is_closed() {
                drop(out);
                drop(permit);
            } else {
                drop(permit);
                let _ = reply_tx.send(out);
            }
        });
        let job = JsonJob { permit, task };
        let send_res = tx.send(job);
        // Drop local Sender clone immediately before awaiting so shutdown disconnects cleanly.
        drop(tx);
        send_res.map_err(|_| ApiError::service_unavailable("json parser pool closed"))?;
        reply_rx
            .await
            .map_err(|_| ApiError::internal("json worker task terminated unexpectedly"))
    }

    /// Acquires the dedicated heavy-lane `OwnedSemaphorePermit` (`Semaphore(1)`) and executes `f`
    /// on the single lazy OS thread (`ratata-json-heavy`). Ensures multi-MB `serde_json::IoRead`
    /// scratch allocations reuse one thread's allocator segment across the process lifetime.
    pub async fn execute_heavy<T, F>(&self, f: F) -> Result<T, ApiError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let permit = self
            .inner
            .heavy_semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::service_unavailable("json parser pool unavailable"))?;
        let tx = self.ensure_heavy_worker_started()?;
        let (reply_tx, reply_rx) = oneshot::channel::<T>();
        let task: JsonTask = Box::new(move |permit| {
            let out = f();
            if reply_tx.is_closed() {
                drop(out);
                drop(permit);
            } else {
                drop(permit);
                let _ = reply_tx.send(out);
            }
        });
        let job = JsonJob { permit, task };
        let send_res = tx.send(job);
        // Drop local Sender clone immediately before awaiting so shutdown disconnects cleanly.
        drop(tx);
        send_res.map_err(|_| ApiError::service_unavailable("json parser pool closed"))?;
        reply_rx
            .await
            .map_err(|_| ApiError::internal("json worker task terminated unexpectedly"))
    }

    fn ensure_workers_started(&self) -> Result<Sender<JsonJob>, ApiError> {
        let mut guard = self
            .inner
            .workers
            .lock()
            .map_err(|_| ApiError::internal("json pool lock poisoned"))?;
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(ApiError::service_unavailable("json parser pool closed"));
        }
        if let Some(ref started) = *guard {
            if let Some(ref tx) = started.tx {
                return Ok(tx.clone());
            }
        }
        let (tx, rx) = mpsc::channel::<JsonJob>();
        let shared_rx: Arc<Mutex<Receiver<JsonJob>>> = Arc::new(Mutex::new(rx));
        let mut handles = Vec::with_capacity(self.inner.max_concurrent);
        for idx in 0..self.inner.max_concurrent {
            let worker_rx = Arc::clone(&shared_rx);
            let handle = std::thread::Builder::new()
                .name(format!("ratata-json-{idx}"))
                .spawn(move || json_worker_loop(worker_rx))
                .map_err(|_| ApiError::internal("failed to spawn json worker thread"))?;
            handles.push(handle);
        }
        let tx_clone = tx.clone();
        *guard = Some(StartedJsonWorkers {
            tx: Some(tx),
            handles,
        });
        Ok(tx_clone)
    }

    fn ensure_heavy_worker_started(&self) -> Result<Sender<JsonJob>, ApiError> {
        let mut guard = self
            .inner
            .heavy_worker
            .lock()
            .map_err(|_| ApiError::internal("json pool lock poisoned"))?;
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(ApiError::service_unavailable("json parser pool closed"));
        }
        if let Some(ref started) = *guard {
            if let Some(ref tx) = started.tx {
                return Ok(tx.clone());
            }
        }
        let (tx, rx) = mpsc::channel::<JsonJob>();
        let handle = std::thread::Builder::new()
            .name("ratata-json-heavy".to_owned())
            .spawn(move || json_single_worker_loop(rx))
            .map_err(|_| ApiError::internal("failed to spawn heavy json worker thread"))?;
        let tx_clone = tx.clone();
        *guard = Some(StartedHeavyWorker {
            tx: Some(tx),
            handle: Some(handle),
        });
        Ok(tx_clone)
    }
}

fn json_worker_loop(rx: Arc<Mutex<Receiver<JsonJob>>>) {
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
        let JsonJob { permit, task } = job;
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || task(permit)));
    }
}

fn json_single_worker_loop(rx: Receiver<JsonJob>) {
    while let Ok(job) = rx.recv() {
        let JsonJob { permit, task } = job;
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || task(permit)));
    }
}

/// Result of a zero-DOM, zero-scratch single-pass streaming scan of a public `/api/v1/*` JSON body.
#[derive(Clone, PartialEq, Eq)]
pub struct PublicJsonScan {
    /// Last non-empty top-level `"api_key"` string value (bounded length), if any.
    pub api_key: Option<String>,
    /// True if ANY top-level `"api_key"` string had `rat_sk_*` or `rat_mcp_*` prefix.
    /// Sticky fail-closed flag defeating duplicate `"api_key"` smuggling inside one JSON object.
    pub saw_wrong_scope_api_key: bool,
    /// True if a top-level `"batch"` key appeared.
    pub has_batch_key: bool,
    /// True if a top-level `"batch"` key appeared more than once (fail-closed duplicate-field guard).
    pub saw_duplicate_batch_key: bool,
    /// Monotonic maximum element count across all top-level `"batch"` JSON arrays; `None` if absent
    /// or only non-array values appeared. Never overwritten downward by subsequent `"batch"` fields.
    pub batch_len: Option<usize>,
    /// True if a top-level `"event"` key appeared.
    pub has_event_key: bool,
    /// True if a top-level `"distinct_id"` key appeared.
    pub has_distinct_id_key: bool,
    /// Total JSON structural nodes (values + object keys) visited across the document.
    pub node_count: usize,
    /// Weighted Rust-DOM estimated heap footprint in bytes across containers, entries, & strings.
    pub estimated_heap_bytes: usize,
}

impl fmt::Debug for PublicJsonScan {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PublicJsonScan")
            .field("api_key", &self.api_key.as_ref().map(|_| "[REDACTED]"))
            .field("saw_wrong_scope_api_key", &self.saw_wrong_scope_api_key)
            .field("has_batch_key", &self.has_batch_key)
            .field("saw_duplicate_batch_key", &self.saw_duplicate_batch_key)
            .field("batch_len", &self.batch_len)
            .field("has_event_key", &self.has_event_key)
            .field("has_distinct_id_key", &self.has_distinct_id_key)
            .field("node_count", &self.node_count)
            .field("estimated_heap_bytes", &self.estimated_heap_bytes)
            .finish()
    }
}

/// Summary returned by [`validate_json_budget_chunks_detailed`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct JsonBudgetSummary {
    pub node_count: usize,
    pub estimated_heap_bytes: usize,
}

/// Failure modes of [`inspect_public_json`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PublicJsonScanError {
    /// Root JSON token was not an object (aborted immediately on `[` or after scalar token).
    NotObject,
    /// Document exceeded [`MAX_JSON_NODES`], [`MAX_JSON_DEPTH`], or weighted heap budget.
    TooComplex {
        reason: &'static str,
        saw_wrong_scope_api_key: bool,
    },
    /// Invalid RFC 8259 JSON syntax, invalid UTF-8 / surrogates, or trailing non-whitespace bytes.
    Malformed {
        message: String,
        saw_wrong_scope_api_key: bool,
    },
}

/// Failure modes of [`validate_json_budget`] (used by `ApiJson` and `trends_get ?filters=`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsonBudgetError {
    /// Document exceeded [`MAX_JSON_NODES`], [`MAX_JSON_DEPTH`], or weighted heap budget.
    TooComplex(&'static str),
    /// Invalid RFC 8259 JSON syntax, invalid UTF-8 / surrogates, or trailing non-whitespace bytes.
    Malformed(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AbortReason {
    NotObject,
    TooManyNodes,
    TooDeep,
    HeapBudgetExceeded,
}

#[derive(Debug)]
enum ScanErr {
    Abort(AbortReason),
    Malformed(&'static str),
}

struct ScanState {
    nodes: usize,
    estimated_heap_bytes: usize,
    max_heap_bytes: usize,
    api_key: Option<String>,
    saw_wrong_scope_api_key: bool,
    has_batch_key: bool,
    saw_duplicate_batch_key: bool,
    batch_len: Option<usize>,
    has_event_key: bool,
    has_distinct_id_key: bool,
}

impl ScanState {
    fn new(max_heap_bytes: usize) -> Self {
        Self {
            nodes: 0,
            estimated_heap_bytes: 0,
            max_heap_bytes,
            api_key: None,
            saw_wrong_scope_api_key: false,
            has_batch_key: false,
            saw_duplicate_batch_key: false,
            batch_len: None,
            has_event_key: false,
            has_distinct_id_key: false,
        }
    }

    #[inline]
    fn record_batch_len(&mut self, len: usize) {
        self.batch_len = Some(self.batch_len.map_or(len, |prev| prev.max(len)));
    }

    #[inline]
    fn bump_node(&mut self) -> Result<(), ScanErr> {
        self.nodes = self.nodes.saturating_add(1);
        if self.nodes > MAX_JSON_NODES {
            return Err(ScanErr::Abort(AbortReason::TooManyNodes));
        }
        Ok(())
    }

    #[inline]
    fn check_depth(&self, next_depth: usize) -> Result<(), ScanErr> {
        if next_depth > MAX_JSON_DEPTH {
            return Err(ScanErr::Abort(AbortReason::TooDeep));
        }
        Ok(())
    }

    #[inline]
    fn charge_heap(&mut self, bytes: usize) -> Result<(), ScanErr> {
        self.estimated_heap_bytes = self.estimated_heap_bytes.saturating_add(bytes);
        if self.estimated_heap_bytes > self.max_heap_bytes {
            return Err(ScanErr::Abort(AbortReason::HeapBudgetExceeded));
        }
        Ok(())
    }

    fn record_non_string_api_key(&mut self) {
        // Match last-wins semantics for non-string `"api_key"` while keeping
        // `saw_wrong_scope_api_key` sticky fail-closed.
        self.api_key = None;
    }
}

/// Zero-copy streaming byte cursor over either a single `&[u8]` slice or `&[Bytes]` chunks.
enum ChunkSource<'a> {
    Single(&'a [u8]),
    Chunks(&'a [Bytes]),
}

struct ByteCursor<'a> {
    source: ChunkSource<'a>,
    chunk_idx: usize,
    offset: usize,
}

impl<'a> ByteCursor<'a> {
    #[inline]
    fn from_slice(bytes: &'a [u8]) -> Self {
        Self {
            source: ChunkSource::Single(bytes),
            chunk_idx: 0,
            offset: 0,
        }
    }

    #[inline]
    fn from_chunks(chunks: &'a BodyChunks) -> Self {
        if let Some(slice) = chunks.as_single_slice() {
            Self::from_slice(slice)
        } else {
            Self {
                source: ChunkSource::Chunks(chunks.as_slices()),
                chunk_idx: 0,
                offset: 0,
            }
        }
    }

    #[inline]
    fn current_slice(&mut self) -> &'a [u8] {
        match self.source {
            ChunkSource::Single(s) => {
                if self.offset < s.len() {
                    &s[self.offset..]
                } else {
                    &[]
                }
            }
            ChunkSource::Chunks(chunks) => {
                while self.chunk_idx < chunks.len() {
                    let c = chunks[self.chunk_idx].as_ref();
                    if self.offset < c.len() {
                        return &c[self.offset..];
                    }
                    self.chunk_idx += 1;
                    self.offset = 0;
                }
                &[]
            }
        }
    }

    #[inline]
    fn advance(&mut self, n: usize) {
        self.offset += n;
        if let ChunkSource::Chunks(chunks) = self.source {
            if self.chunk_idx < chunks.len() && self.offset >= chunks[self.chunk_idx].len() {
                self.chunk_idx += 1;
                self.offset = 0;
            }
        }
    }

    #[inline]
    fn peek(&mut self) -> Option<u8> {
        self.current_slice().first().copied()
    }

    #[inline]
    fn next_byte(&mut self) -> Option<u8> {
        let b = *self.current_slice().first()?;
        self.advance(1);
        Some(b)
    }

    #[inline]
    fn skip_ws(&mut self) {
        loop {
            let slice = self.current_slice();
            if slice.is_empty() {
                return;
            }
            let mut n = 0usize;
            while n < slice.len() && matches!(slice[n], b' ' | b'\t' | b'\r' | b'\n') {
                n += 1;
            }
            if n > 0 {
                self.advance(n);
            }
            if n < slice.len() {
                return;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TopLevelKey {
    ApiKey,
    Batch,
    Event,
    DistinctId,
    Other,
}

#[derive(Clone, Copy)]
enum ContainerKind {
    Object {
        has_entries: bool,
        is_typed_object: bool,
        is_public_root: bool,
    },
    Array {
        is_top_level_batch: bool,
        element_count: usize,
    },
}

/// Stack-allocated container stack bounded strictly to [`MAX_JSON_DEPTH`] (`32`) frames.
struct ContainerStack {
    frames: [ContainerKind; MAX_JSON_DEPTH],
    len: usize,
}

impl ContainerStack {
    fn new() -> Self {
        Self {
            frames: [ContainerKind::Array {
                is_top_level_batch: false,
                element_count: 0,
            }; MAX_JSON_DEPTH],
            len: 0,
        }
    }

    #[inline]
    fn len(&self) -> usize {
        self.len
    }

    #[inline]
    fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline]
    fn push(&mut self, frame: ContainerKind) {
        debug_assert!(self.len < MAX_JSON_DEPTH);
        self.frames[self.len] = frame;
        self.len += 1;
    }

    #[inline]
    fn pop(&mut self) {
        debug_assert!(self.len > 0);
        self.len -= 1;
    }

    #[inline]
    fn top(&self) -> Option<&ContainerKind> {
        if self.len == 0 {
            None
        } else {
            Some(&self.frames[self.len - 1])
        }
    }

    #[inline]
    fn top_mut(&mut self) -> Option<&mut ContainerKind> {
        if self.len == 0 {
            None
        } else {
            Some(&mut self.frames[self.len - 1])
        }
    }
}

/// Fixed stack buffer for top-level JSON object keys (`<= 64 B`) with full `\uXXXX` unescaping.
struct TopKeyCapture {
    buf: [u8; MAX_SCANNED_TOP_KEY_LEN],
    len: usize,
    overflowed: bool,
}

impl TopKeyCapture {
    fn new() -> Self {
        Self {
            buf: [0u8; MAX_SCANNED_TOP_KEY_LEN],
            len: 0,
            overflowed: false,
        }
    }

    #[inline]
    fn push_bytes(&mut self, bytes: &[u8]) {
        if self.overflowed {
            return;
        }
        if self.len + bytes.len() <= self.buf.len() {
            self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
            self.len += bytes.len();
        } else {
            self.overflowed = true;
        }
    }

    fn classify(&self) -> TopLevelKey {
        if self.overflowed {
            return TopLevelKey::Other;
        }
        match &self.buf[..self.len] {
            b"api_key" => TopLevelKey::ApiKey,
            b"batch" => TopLevelKey::Batch,
            b"event" => TopLevelKey::Event,
            b"distinct_id" => TopLevelKey::DistinctId,
            _ => TopLevelKey::Other,
        }
    }
}

/// Fixed stack buffer for top-level `"api_key"` string values (`<= 256 B`), trimming leading and
/// trailing Unicode whitespace identically to `str::trim()` while preserving wrong-scope prefix
/// detection (`rat_sk_*` / `rat_mcp_*`) even for multi-MB oversized key strings.
struct ApiKeyCapture {
    buf: [u8; MAX_SCANNED_API_KEY_LEN],
    len: usize,
    started: bool,
    trailing_ws_past_cap: bool,
    overflowed: bool,
}

impl ApiKeyCapture {
    fn new() -> Self {
        Self {
            buf: [0u8; MAX_SCANNED_API_KEY_LEN],
            len: 0,
            started: false,
            trailing_ws_past_cap: false,
            overflowed: false,
        }
    }

    fn push_str(&mut self, s: &str) {
        if self.overflowed {
            return;
        }
        for ch in s.chars() {
            if !self.started {
                if ch.is_whitespace() {
                    continue;
                }
                self.started = true;
            }
            if ch.is_whitespace() {
                let mut enc = [0u8; 4];
                let enc_bytes = ch.encode_utf8(&mut enc).as_bytes();
                if self.len + enc_bytes.len() <= self.buf.len() {
                    self.buf[self.len..self.len + enc_bytes.len()].copy_from_slice(enc_bytes);
                    self.len += enc_bytes.len();
                } else {
                    self.trailing_ws_past_cap = true;
                }
            } else {
                if self.trailing_ws_past_cap {
                    self.overflowed = true;
                    return;
                }
                let mut enc = [0u8; 4];
                let enc_bytes = ch.encode_utf8(&mut enc).as_bytes();
                if self.len + enc_bytes.len() <= self.buf.len() {
                    self.buf[self.len..self.len + enc_bytes.len()].copy_from_slice(enc_bytes);
                    self.len += enc_bytes.len();
                } else {
                    self.overflowed = true;
                    return;
                }
            }
        }
    }

    #[inline]
    fn has_wrong_scope_prefix(&self) -> bool {
        if self.len == 0 {
            return false;
        }
        let Ok(s) = std::str::from_utf8(&self.buf[..self.len]) else {
            return false;
        };
        matches!(
            classify_key_prefix(s.trim()),
            KeyPrefixClass::Admin | KeyPrefixClass::Mcp
        )
    }

    fn apply_to_state(&self, state: &mut ScanState) {
        if self.len == 0 {
            state.api_key = None;
            return;
        }
        let trimmed = std::str::from_utf8(&self.buf[..self.len])
            .unwrap_or("")
            .trim();
        if trimmed.is_empty() {
            state.api_key = None;
            return;
        }
        match classify_key_prefix(trimmed) {
            KeyPrefixClass::Admin | KeyPrefixClass::Mcp => {
                state.saw_wrong_scope_api_key = true;
            }
            KeyPrefixClass::Public | KeyPrefixClass::Unknown => {
                if !self.overflowed {
                    state.api_key = Some(trimmed.to_owned());
                } else {
                    // Valid keys are ~72 ASCII bytes; avoid copying multi-MB invalid strings.
                    state.api_key = Some("invalid_oversized_key".to_owned());
                }
            }
        }
    }
}

enum StringSink<'a> {
    Ignore,
    TopKey(&'a mut TopKeyCapture),
    ApiKey(&'a mut ApiKeyCapture),
}

impl StringSink<'_> {
    #[inline]
    fn push_valid_utf8(&mut self, bytes: &[u8]) {
        match self {
            Self::Ignore => {}
            Self::TopKey(cap) => cap.push_bytes(bytes),
            Self::ApiKey(cap) => {
                if let Ok(s) = std::str::from_utf8(bytes) {
                    cap.push_str(s);
                }
            }
        }
    }
}

#[inline]
fn decode_hex_nibble(b: u8) -> Option<u16> {
    match b {
        b'0'..=b'9' => Some((b - b'0') as u16),
        b'a'..=b'f' => Some((b - b'a' + 10) as u16),
        b'A'..=b'F' => Some((b - b'A' + 10) as u16),
        _ => None,
    }
}

fn parse_hex4(cursor: &mut ByteCursor<'_>) -> Result<u16, ScanErr> {
    let mut val = 0u16;
    for _ in 0..4 {
        let b = cursor
            .next_byte()
            .ok_or(ScanErr::Malformed("EOF while parsing hex escape"))?;
        let digit = decode_hex_nibble(b).ok_or(ScanErr::Malformed("invalid unicode hex escape"))?;
        val = (val << 4) | digit;
    }
    Ok(val)
}

/// Scans a strict RFC 8259 JSON string directly after the opening `"` with ZERO heap allocation.
fn scan_string(
    cursor: &mut ByteCursor<'_>,
    state: &mut ScanState,
    sink: &mut StringSink<'_>,
) -> Result<(), ScanErr> {
    loop {
        // Fast path: scan contiguous safe ASCII bytes (`0x20..=0x7F` excluding `"` and `\`).
        let slice = cursor.current_slice();
        if !slice.is_empty() {
            let mut run = 0usize;
            while run < slice.len() {
                let b = slice[run];
                if b < 0x20 || b == b'"' || b == b'\\' || b >= 0x80 {
                    break;
                }
                run += 1;
            }
            if run > 0 {
                sink.push_valid_utf8(&slice[..run]);
                cursor.advance(run);
                if let Err(err) = state.charge_heap(run) {
                    if let StringSink::ApiKey(cap) = sink {
                        if cap.has_wrong_scope_prefix() {
                            state.saw_wrong_scope_api_key = true;
                        }
                    }
                    return Err(err);
                }
                if run == slice.len() {
                    continue;
                }
            }
        }

        match cursor.next_byte() {
            None => return Err(ScanErr::Malformed("EOF while parsing a string")),
            Some(b'"') => return Ok(()),
            Some(b'\\') => {
                let esc = cursor
                    .next_byte()
                    .ok_or(ScanErr::Malformed("EOF while parsing a string"))?;
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {
                        let out: &[u8] = match esc {
                            b'"' => b"\"",
                            b'\\' => b"\\",
                            b'/' => b"/",
                            b'b' => b"\x08",
                            b'f' => b"\x0C",
                            b'n' => b"\n",
                            b'r' => b"\r",
                            b't' => b"\t",
                            _ => unreachable!(),
                        };
                        sink.push_valid_utf8(out);
                        if let Err(err) = state.charge_heap(1) {
                            if let StringSink::ApiKey(cap) = sink {
                                if cap.has_wrong_scope_prefix() {
                                    state.saw_wrong_scope_api_key = true;
                                }
                            }
                            return Err(err);
                        }
                    }
                    b'u' => {
                        let u1 = parse_hex4(cursor)?;
                        let ch = if (0xD800..=0xDBFF).contains(&u1) {
                            // High surrogate MUST be immediately followed by `\u` + low surrogate.
                            if cursor.next_byte() != Some(b'\\') || cursor.next_byte() != Some(b'u')
                            {
                                return Err(ScanErr::Malformed(
                                    "lone leading surrogate in hex escape",
                                ));
                            }
                            let u2 = parse_hex4(cursor)?;
                            if !(0xDC00..=0xDFFF).contains(&u2) {
                                return Err(ScanErr::Malformed(
                                    "invalid trailing surrogate in hex escape",
                                ));
                            }
                            let cp =
                                0x10000 + (((u1 as u32 - 0xD800) << 10) | (u2 as u32 - 0xDC00));
                            char::from_u32(cp)
                                .ok_or(ScanErr::Malformed("invalid unicode surrogate pair"))?
                        } else if (0xDC00..=0xDFFF).contains(&u1) {
                            return Err(ScanErr::Malformed(
                                "lone trailing surrogate in hex escape",
                            ));
                        } else {
                            char::from_u32(u1 as u32)
                                .ok_or(ScanErr::Malformed("invalid unicode code point"))?
                        };
                        let mut enc = [0u8; 4];
                        let enc_bytes = ch.encode_utf8(&mut enc).as_bytes();
                        sink.push_valid_utf8(enc_bytes);
                        if let Err(err) = state.charge_heap(enc_bytes.len()) {
                            if let StringSink::ApiKey(cap) = sink {
                                if cap.has_wrong_scope_prefix() {
                                    state.saw_wrong_scope_api_key = true;
                                }
                            }
                            return Err(err);
                        }
                    }
                    _ => return Err(ScanErr::Malformed("invalid escape")),
                }
            }
            Some(b) if b < 0x20 => {
                return Err(ScanErr::Malformed(
                    "control character found while parsing a string",
                ));
            }
            Some(b0) => {
                // Strict RFC 3629 multi-byte UTF-8 validation (works seamlessly across chunk boundaries).
                let (utf8_buf, len) = match b0 {
                    0xC2..=0xDF => {
                        let b1 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        if !(0x80..=0xBF).contains(&b1) {
                            return Err(ScanErr::Malformed("invalid UTF-8 continuation byte"));
                        }
                        ([b0, b1, 0, 0], 2usize)
                    }
                    0xE0..=0xEF => {
                        let b1 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        let b2 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        let b1_ok = match b0 {
                            0xE0 => (0xA0..=0xBF).contains(&b1), // rejects overlong < U+0800
                            0xED => (0x80..=0x9F).contains(&b1), // rejects UTF-8 surrogates U+D800..U+DFFF
                            _ => (0x80..=0xBF).contains(&b1),
                        };
                        if !b1_ok || !(0x80..=0xBF).contains(&b2) {
                            return Err(ScanErr::Malformed("invalid 3-byte UTF-8 sequence"));
                        }
                        ([b0, b1, b2, 0], 3usize)
                    }
                    0xF0..=0xF4 => {
                        let b1 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        let b2 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        let b3 = cursor
                            .next_byte()
                            .ok_or(ScanErr::Malformed("EOF in multi-byte UTF-8 sequence"))?;
                        let b1_ok = match b0 {
                            0xF0 => (0x90..=0xBF).contains(&b1), // rejects overlong < U+10000
                            0xF4 => (0x80..=0x8F).contains(&b1), // rejects > U+10FFFF
                            _ => (0x80..=0xBF).contains(&b1),
                        };
                        if !b1_ok || !(0x80..=0xBF).contains(&b2) || !(0x80..=0xBF).contains(&b3) {
                            return Err(ScanErr::Malformed("invalid 4-byte UTF-8 sequence"));
                        }
                        ([b0, b1, b2, b3], 4usize)
                    }
                    _ => return Err(ScanErr::Malformed("invalid UTF-8 lead byte in string")),
                };
                sink.push_valid_utf8(&utf8_buf[..len]);
                if let Err(err) = state.charge_heap(len) {
                    if let StringSink::ApiKey(cap) = sink {
                        if cap.has_wrong_scope_prefix() {
                            state.saw_wrong_scope_api_key = true;
                        }
                    }
                    return Err(err);
                }
            }
        }
    }
}

fn expect_literal(cursor: &mut ByteCursor<'_>, expected: &[u8]) -> Result<(), ScanErr> {
    for &b in expected {
        if cursor.next_byte() != Some(b) {
            return Err(ScanErr::Malformed("expected ident"));
        }
    }
    Ok(())
}

/// Scans a strict RFC 8259 JSON number (`-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`).
fn scan_number(cursor: &mut ByteCursor<'_>) -> Result<(), ScanErr> {
    if cursor.peek() == Some(b'-') {
        cursor.next_byte();
    }
    match cursor.next_byte() {
        Some(b'0') => {
            if cursor.peek().is_some_and(|b| b.is_ascii_digit()) {
                return Err(ScanErr::Malformed("leading zero in number"));
            }
        }
        Some(b'1'..=b'9') => {
            while cursor.peek().is_some_and(|b| b.is_ascii_digit()) {
                cursor.next_byte();
            }
        }
        _ => return Err(ScanErr::Malformed("invalid number")),
    }
    if cursor.peek() == Some(b'.') {
        cursor.next_byte();
        if !cursor.next_byte().is_some_and(|b| b.is_ascii_digit()) {
            return Err(ScanErr::Malformed("invalid number fraction"));
        }
        while cursor.peek().is_some_and(|b| b.is_ascii_digit()) {
            cursor.next_byte();
        }
    }
    if cursor.peek().is_some_and(|b| b == b'e' || b == b'E') {
        cursor.next_byte();
        if cursor.peek().is_some_and(|b| b == b'+' || b == b'-') {
            cursor.next_byte();
        }
        if !cursor.next_byte().is_some_and(|b| b.is_ascii_digit()) {
            return Err(ScanErr::Malformed("invalid number exponent"));
        }
        while cursor.peek().is_some_and(|b| b.is_ascii_digit()) {
            cursor.next_byte();
        }
    }
    Ok(())
}

fn parse_object_key_and_colon(
    cursor: &mut ByteCursor<'_>,
    stack: &mut ContainerStack,
    state: &mut ScanState,
) -> Result<Option<TopLevelKey>, ScanErr> {
    if cursor.next_byte() != Some(b'"') {
        return Err(ScanErr::Malformed("key must be a string"));
    }

    let (is_public_root, first_entry_cost) = match stack.top_mut() {
        Some(ContainerKind::Object {
            has_entries,
            is_typed_object,
            is_public_root,
        }) => {
            let first_cost = if !*has_entries {
                *has_entries = true;
                Some(if *is_typed_object {
                    ESTIMATED_TYPED_OBJECT_BYTES
                } else {
                    ESTIMATED_NESTED_OBJECT_BYTES
                })
            } else {
                None
            };
            (*is_public_root, first_cost)
        }
        _ => unreachable!("parse_object_key_and_colon called without Object frame"),
    };

    if let Some(cost) = first_entry_cost {
        state.charge_heap(cost)?;
    }
    state.charge_heap(ESTIMATED_ENTRY_OR_ELEMENT_BYTES)?;
    state.bump_node()?;

    let pending_key = if is_public_root {
        let mut cap = TopKeyCapture::new();
        scan_string(cursor, state, &mut StringSink::TopKey(&mut cap))?;
        match cap.classify() {
            TopLevelKey::ApiKey => Some(TopLevelKey::ApiKey),
            TopLevelKey::Batch => {
                if state.has_batch_key {
                    state.saw_duplicate_batch_key = true;
                }
                state.has_batch_key = true;
                Some(TopLevelKey::Batch)
            }
            TopLevelKey::Event => {
                state.has_event_key = true;
                None
            }
            TopLevelKey::DistinctId => {
                state.has_distinct_id_key = true;
                None
            }
            TopLevelKey::Other => None,
        }
    } else {
        scan_string(cursor, state, &mut StringSink::Ignore)?;
        None
    };

    cursor.skip_ws();
    if cursor.next_byte() != Some(b':') {
        return Err(ScanErr::Malformed("expected ':'"));
    }
    Ok(pending_key)
}

#[inline]
fn handle_non_string_or_non_array_top_key(pending: Option<TopLevelKey>, state: &mut ScanState) {
    // Non-array `"batch"` values MUST NOT clear a prior monotonic `Some(max_len)`!
    if let Some(TopLevelKey::ApiKey) = pending {
        state.record_non_string_api_key();
    }
}

/// Core iterative zero-recursion RFC 8259 streaming scanner.
fn scan_document(
    cursor: &mut ByteCursor<'_>,
    is_public: bool,
    state: &mut ScanState,
) -> Result<(), ScanErr> {
    cursor.skip_ws();
    if is_public {
        match cursor.peek() {
            None => return Err(ScanErr::Malformed("EOF while parsing a value")),
            Some(b'{') => {}
            Some(b'[') => {
                // Abort immediately on `[` without touching array elements!
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(b'"') => {
                cursor.next_byte();
                scan_string(cursor, state, &mut StringSink::Ignore)?;
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(b't') => {
                expect_literal(cursor, b"true")?;
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(b'f') => {
                expect_literal(cursor, b"false")?;
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(b'n') => {
                expect_literal(cursor, b"null")?;
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(b'-' | b'0'..=b'9') => {
                scan_number(cursor)?;
                return Err(ScanErr::Abort(AbortReason::NotObject));
            }
            Some(_) => return Err(ScanErr::Malformed("expected value")),
        }
    }

    let mut stack = ContainerStack::new();
    let mut pending_top_key: Option<TopLevelKey> = None;

    'expect_value: loop {
        cursor.skip_ws();
        let byte = cursor
            .peek()
            .ok_or(ScanErr::Malformed("EOF while parsing a value"))?;

        match byte {
            b'{' => {
                cursor.next_byte();
                handle_non_string_or_non_array_top_key(pending_top_key.take(), state);

                let next_depth = stack.len() + 1;
                state.check_depth(next_depth)?;
                state.bump_node()?;
                state.charge_heap(ESTIMATED_EMPTY_CONTAINER_BYTES)?;

                let is_public_root = is_public && stack.is_empty();
                let is_typed_object = stack.is_empty()
                    || matches!(
                        stack.top(),
                        Some(ContainerKind::Array {
                            is_top_level_batch: true,
                            ..
                        })
                    );

                cursor.skip_ws();
                if cursor.peek() == Some(b'}') {
                    cursor.next_byte();
                } else {
                    stack.push(ContainerKind::Object {
                        has_entries: false,
                        is_typed_object,
                        is_public_root,
                    });
                    pending_top_key = parse_object_key_and_colon(cursor, &mut stack, state)?;
                    continue 'expect_value;
                }
            }
            b'[' => {
                cursor.next_byte();
                let is_top_level_batch = match pending_top_key.take() {
                    Some(TopLevelKey::Batch) => true,
                    Some(TopLevelKey::ApiKey) => {
                        state.record_non_string_api_key();
                        false
                    }
                    _ => false,
                };

                let next_depth = stack.len() + 1;
                state.check_depth(next_depth)?;
                state.bump_node()?;
                state.charge_heap(ESTIMATED_EMPTY_CONTAINER_BYTES)?;

                cursor.skip_ws();
                if cursor.peek() == Some(b']') {
                    cursor.next_byte();
                    if is_top_level_batch {
                        state.record_batch_len(0);
                    }
                } else {
                    state.charge_heap(ESTIMATED_NONEMPTY_ARRAY_BYTES)?;
                    state.charge_heap(ESTIMATED_ENTRY_OR_ELEMENT_BYTES)?;
                    stack.push(ContainerKind::Array {
                        is_top_level_batch,
                        element_count: 1,
                    });
                    continue 'expect_value;
                }
            }
            b'"' => {
                cursor.next_byte();
                state.bump_node()?;
                match pending_top_key.take() {
                    Some(TopLevelKey::ApiKey) => {
                        let mut cap = ApiKeyCapture::new();
                        scan_string(cursor, state, &mut StringSink::ApiKey(&mut cap))?;
                        cap.apply_to_state(state);
                    }
                    _ => {
                        scan_string(cursor, state, &mut StringSink::Ignore)?;
                    }
                }
            }
            b't' => {
                handle_non_string_or_non_array_top_key(pending_top_key.take(), state);
                expect_literal(cursor, b"true")?;
                state.bump_node()?;
            }
            b'f' => {
                handle_non_string_or_non_array_top_key(pending_top_key.take(), state);
                expect_literal(cursor, b"false")?;
                state.bump_node()?;
            }
            b'n' => {
                handle_non_string_or_non_array_top_key(pending_top_key.take(), state);
                expect_literal(cursor, b"null")?;
                state.bump_node()?;
            }
            b'-' | b'0'..=b'9' => {
                handle_non_string_or_non_array_top_key(pending_top_key.take(), state);
                scan_number(cursor)?;
                state.bump_node()?;
            }
            _ => return Err(ScanErr::Malformed("expected value")),
        }

        // Value completed: advance enclosing container(s).
        'after_value: loop {
            match stack.top_mut() {
                None => break 'expect_value,
                Some(ContainerKind::Object { .. }) => {
                    cursor.skip_ws();
                    match cursor.next_byte() {
                        Some(b',') => {
                            cursor.skip_ws();
                            pending_top_key =
                                parse_object_key_and_colon(cursor, &mut stack, state)?;
                            continue 'expect_value;
                        }
                        Some(b'}') => {
                            stack.pop();
                            continue 'after_value;
                        }
                        None => return Err(ScanErr::Malformed("EOF while parsing an object")),
                        Some(_) => return Err(ScanErr::Malformed("expected ',' or '}'")),
                    }
                }
                Some(ContainerKind::Array {
                    is_top_level_batch,
                    element_count,
                }) => {
                    cursor.skip_ws();
                    match cursor.next_byte() {
                        Some(b',') => {
                            *element_count = element_count.saturating_add(1);
                            state.charge_heap(ESTIMATED_ENTRY_OR_ELEMENT_BYTES)?;
                            continue 'expect_value;
                        }
                        Some(b']') => {
                            let is_batch = *is_top_level_batch;
                            let count = *element_count;
                            stack.pop();
                            if is_batch {
                                state.record_batch_len(count);
                            }
                            continue 'after_value;
                        }
                        None => return Err(ScanErr::Malformed("EOF while parsing a list")),
                        Some(_) => return Err(ScanErr::Malformed("expected ',' or ']'")),
                    }
                }
            }
        }
    }

    // Reject trailing non-whitespace bytes after root JSON value (`de.end()` equivalence).
    cursor.skip_ws();
    if cursor.peek().is_some() {
        return Err(ScanErr::Malformed("trailing characters"));
    }
    Ok(())
}

/// Performs a single-pass zero-DOM, zero-scratch RFC 8259 streaming scan of a public `/api/v1/*`
/// JSON payload under [`MAX_ESTIMATED_JSON_HEAP_BYTES`] (`6 MiB`).
pub fn inspect_public_json(bytes: &[u8]) -> Result<PublicJsonScan, PublicJsonScanError> {
    inspect_public_json_with_budget(bytes, MAX_ESTIMATED_JSON_HEAP_BYTES)
}

/// Variant of [`inspect_public_json`] with an explicit weighted Rust-DOM heap budget.
pub fn inspect_public_json_with_budget(
    bytes: &[u8],
    max_heap_bytes: usize,
) -> Result<PublicJsonScan, PublicJsonScanError> {
    let mut cursor = ByteCursor::from_slice(bytes);
    inspect_public_json_cursor(&mut cursor, max_heap_bytes)
}

/// Zero-copy chunked variant of [`inspect_public_json`], scanning directly across [`BodyChunks`]
/// slices with zero heap scratch allocation under [`MAX_ESTIMATED_JSON_HEAP_BYTES`] (`6 MiB`).
pub fn inspect_public_json_chunks(
    chunks: &BodyChunks,
) -> Result<PublicJsonScan, PublicJsonScanError> {
    inspect_public_json_chunks_with_budget(chunks, MAX_ESTIMATED_JSON_HEAP_BYTES)
}

/// Zero-copy chunked variant of [`inspect_public_json_with_budget`].
pub fn inspect_public_json_chunks_with_budget(
    chunks: &BodyChunks,
    max_heap_bytes: usize,
) -> Result<PublicJsonScan, PublicJsonScanError> {
    let mut cursor = ByteCursor::from_chunks(chunks);
    inspect_public_json_cursor(&mut cursor, max_heap_bytes)
}

fn inspect_public_json_cursor(
    cursor: &mut ByteCursor<'_>,
    max_heap_bytes: usize,
) -> Result<PublicJsonScan, PublicJsonScanError> {
    let mut state = ScanState::new(max_heap_bytes);
    match scan_document(cursor, true, &mut state) {
        Ok(()) => Ok(PublicJsonScan {
            api_key: state.api_key,
            saw_wrong_scope_api_key: state.saw_wrong_scope_api_key,
            has_batch_key: state.has_batch_key,
            saw_duplicate_batch_key: state.saw_duplicate_batch_key,
            batch_len: state.batch_len,
            has_event_key: state.has_event_key,
            has_distinct_id_key: state.has_distinct_id_key,
            node_count: state.nodes,
            estimated_heap_bytes: state.estimated_heap_bytes,
        }),
        Err(ScanErr::Abort(AbortReason::NotObject)) => Err(PublicJsonScanError::NotObject),
        Err(ScanErr::Abort(AbortReason::TooManyNodes)) => Err(PublicJsonScanError::TooComplex {
            reason: "json payload exceeds maximum structural node limit (65536)",
            saw_wrong_scope_api_key: state.saw_wrong_scope_api_key,
        }),
        Err(ScanErr::Abort(AbortReason::TooDeep)) => Err(PublicJsonScanError::TooComplex {
            reason: "json payload exceeds maximum nesting depth limit (32)",
            saw_wrong_scope_api_key: state.saw_wrong_scope_api_key,
        }),
        Err(ScanErr::Abort(AbortReason::HeapBudgetExceeded)) => {
            Err(PublicJsonScanError::TooComplex {
                reason: "json payload exceeds maximum estimated memory budget",
                saw_wrong_scope_api_key: state.saw_wrong_scope_api_key,
            })
        }
        Err(ScanErr::Malformed(msg)) => Err(PublicJsonScanError::Malformed {
            message: msg.to_owned(),
            saw_wrong_scope_api_key: state.saw_wrong_scope_api_key,
        }),
    }
}

/// Validates any JSON document (object, array, or primitive) against [`MAX_JSON_NODES`],
/// [`MAX_JSON_DEPTH`], and [`MAX_ESTIMATED_JSON_HEAP_BYTES`] (`6 MiB`) in a single zero-DOM,
/// zero-scratch pass, returning total node count on success.
pub fn validate_json_budget(bytes: &[u8]) -> Result<usize, JsonBudgetError> {
    let mut cursor = ByteCursor::from_slice(bytes);
    validate_json_budget_cursor(&mut cursor, MAX_ESTIMATED_JSON_HEAP_BYTES).map(|s| s.node_count)
}

/// Zero-copy chunked variant of [`validate_json_budget`].
pub fn validate_json_budget_chunks(chunks: &BodyChunks) -> Result<usize, JsonBudgetError> {
    validate_json_budget_chunks_detailed(chunks, MAX_ESTIMATED_JSON_HEAP_BYTES)
        .map(|s| s.node_count)
}

/// Zero-copy chunked variant returning both `node_count` and `estimated_heap_bytes`.
pub fn validate_json_budget_chunks_detailed(
    chunks: &BodyChunks,
    max_heap_bytes: usize,
) -> Result<JsonBudgetSummary, JsonBudgetError> {
    let mut cursor = ByteCursor::from_chunks(chunks);
    validate_json_budget_cursor(&mut cursor, max_heap_bytes)
}

fn validate_json_budget_cursor(
    cursor: &mut ByteCursor<'_>,
    max_heap_bytes: usize,
) -> Result<JsonBudgetSummary, JsonBudgetError> {
    let mut state = ScanState::new(max_heap_bytes);
    match scan_document(cursor, false, &mut state) {
        Ok(()) => Ok(JsonBudgetSummary {
            node_count: state.nodes,
            estimated_heap_bytes: state.estimated_heap_bytes,
        }),
        Err(ScanErr::Abort(AbortReason::TooManyNodes)) => Err(JsonBudgetError::TooComplex(
            "json payload exceeds maximum structural node limit (65536)",
        )),
        Err(ScanErr::Abort(AbortReason::TooDeep)) => Err(JsonBudgetError::TooComplex(
            "json payload exceeds maximum nesting depth limit (32)",
        )),
        Err(ScanErr::Abort(AbortReason::HeapBudgetExceeded)) => Err(JsonBudgetError::TooComplex(
            "json payload exceeds maximum estimated memory budget",
        )),
        Err(ScanErr::Abort(AbortReason::NotObject)) => {
            Err(JsonBudgetError::Malformed("unexpected root token".into()))
        }
        Err(ScanErr::Malformed(msg)) => Err(JsonBudgetError::Malformed(msg.to_owned())),
    }
}

fn deserialize_body_chunks<T: DeserializeOwned>(
    chunks: &BodyChunks,
) -> Result<T, serde_json::Error> {
    if let Some(slice) = chunks.as_single_slice() {
        serde_json::from_slice(slice)
    } else {
        serde_json::from_reader(chunks.reader())
    }
}

/// Maps a [`PublicJsonScanError`] into the exact HTTP [`ApiError`] preserving auth precedence:
/// - Wrong-scope `rat_sk_*` / `rat_mcp_*` seen before abort -> **`403 Forbidden`**
/// - Non-object root (`[0,0,...]`) -> **`401 Unauthorized`** (unauth) or **`400 Bad Request`** (auth)
/// - Complexity / heap budget exceeded -> **`413 Payload Too Large`**
/// - Malformed JSON -> **`401 Unauthorized`** (unauth) or **`400 Bad Request`** (auth)
pub fn map_public_scan_error(
    err: PublicJsonScanError,
    pre_auth_present: bool,
    endpoint: &str,
) -> ApiError {
    match err {
        PublicJsonScanError::NotObject => {
            if pre_auth_present {
                ApiError::bad_request(format!("expected a JSON object for {endpoint}"))
            } else {
                ApiError::unauthorized("missing public API key")
            }
        }
        PublicJsonScanError::TooComplex {
            reason,
            saw_wrong_scope_api_key,
        } => {
            if saw_wrong_scope_api_key {
                ApiError::forbidden_with_code(
                    "admin and mcp keys are forbidden on public ingestion endpoints",
                    "forbidden_key_scope",
                )
            } else {
                ApiError::payload_too_large(reason)
            }
        }
        PublicJsonScanError::Malformed {
            message,
            saw_wrong_scope_api_key,
        } => {
            if saw_wrong_scope_api_key {
                ApiError::forbidden_with_code(
                    "admin and mcp keys are forbidden on public ingestion endpoints",
                    "forbidden_key_scope",
                )
            } else if pre_auth_present {
                ApiError::bad_request(format!("malformed json payload: {message}"))
            } else {
                ApiError::unauthorized("missing public API key")
            }
        }
    }
}

/// Scans an [`IngestBody`] with zero DOM allocation and zero heap scratch, offloading bodies
/// `> 32 KiB` onto the dedicated fixed 2-thread [`JsonWorkPool`].
pub async fn scan_public_body_bounded(
    ingest_body: IngestBody,
    pre_auth_present: bool,
    endpoint: &'static str,
    max_heap_bytes: usize,
    json_pool: &JsonWorkPool,
) -> Result<(PublicJsonScan, IngestBody), ApiError> {
    if ingest_body.len() <= HEAVY_JSON_PARSE_THRESHOLD {
        let scan = inspect_public_json_chunks_with_budget(&ingest_body.payload, max_heap_bytes)
            .map_err(|err| map_public_scan_error(err, pre_auth_present, endpoint))?;
        return Ok((scan, ingest_body));
    }

    json_pool
        .execute(move || {
            match inspect_public_json_chunks_with_budget(&ingest_body.payload, max_heap_bytes) {
                Ok(scan) => Ok((scan, ingest_body)),
                Err(err) => {
                    drop(ingest_body);
                    Err(map_public_scan_error(err, pre_auth_present, endpoint))
                }
            }
        })
        .await?
}

/// Completes Phase B public `/api/v1/*` authentication from a [`PublicJsonScan`], failing closed
/// with `403 Forbidden` if ANY top-level `"api_key"` carried `rat_sk_*` or `rat_mcp_*`.
pub async fn finish_public_auth_from_scan(
    state: &AppState,
    pre_auth: Option<PublicProjectAuth>,
    scan: &PublicJsonScan,
) -> Result<PublicProjectAuth, ApiError> {
    if scan.saw_wrong_scope_api_key {
        return Err(ApiError::forbidden_with_code(
            "admin and mcp keys are forbidden on public ingestion endpoints",
            "forbidden_key_scope",
        ));
    }
    finish_public_auth(state, pre_auth, scan.api_key.as_deref()).await
}

/// Deserializes a pre-scanned [`IngestBody`] directly from its chunked buffer into `T` (zero
/// intermediate `serde_json::Value` DOM, zero `4 MiB` flattening copy!) and drops `ingest_body`
/// (raw slabs + body/decompress permits) strictly before returning.
///
/// Offloads bodies with `len > 32 KiB || estimated_heap_bytes > 64 KiB` onto [`JsonWorkPool`],
/// pinning multi-MB / heavy bodies (`len > 256 KiB || estimated_heap_bytes > 512 KiB`) to the
/// single dedicated OS thread (`ratata-json-heavy`, `Semaphore(1)`).
pub async fn deserialize_ingest_body_bounded<T>(
    ingest_body: IngestBody,
    estimated_heap_bytes: usize,
    json_pool: &JsonWorkPool,
    err_prefix: &'static str,
) -> Result<T, ApiError>
where
    T: DeserializeOwned + Send + 'static,
{
    if ingest_body.len() <= HEAVY_JSON_PARSE_THRESHOLD
        && estimated_heap_bytes <= HEAVY_JSON_HEAP_THRESHOLD
    {
        let res = deserialize_body_chunks::<T>(&ingest_body.payload);
        drop(ingest_body);
        return res.map_err(|e| ApiError::bad_request(format!("{err_prefix}: {e}")));
    }

    let use_heavy_lane = ingest_body.len() > HEAVY_JSON_DESERIALIZE_RAW_THRESHOLD
        || estimated_heap_bytes > HEAVY_JSON_DESERIALIZE_HEAP_THRESHOLD;
    let task = move || {
        let res = deserialize_body_chunks::<T>(&ingest_body.payload);
        drop(ingest_body);
        res.map_err(|e| ApiError::bad_request(format!("{err_prefix}: {e}")))
    };

    if use_heavy_lane {
        json_pool.execute_heavy(task).await?
    } else {
        json_pool.execute(task).await?
    }
}

/// Validates node/depth/weighted-heap complexity and deserializes an `ApiJson<T>`
/// [`BoundedBodyChunks`] directly into `T` without flattening into a `4 MiB` contiguous buffer,
/// dropping `bounded` (chunks + `body_byte_budget` permits) strictly before returning.
///
/// Offloads bodies with `len > 32 KiB || estimated_heap_bytes > 64 KiB` onto [`JsonWorkPool`],
/// pinning heavy multi-MB bodies (`len > 256 KiB || estimated_heap_bytes > 512 KiB`) to the
/// dedicated single-thread heavy lane (`ratata-json-heavy`, `Semaphore(1)`).
pub async fn parse_api_json_bounded<T>(
    bounded: BoundedBodyChunks,
    json_pool: &JsonWorkPool,
) -> Result<T, ApiError>
where
    T: DeserializeOwned + Send + 'static,
{
    enum MediumScanOutcome<T> {
        Done(Result<T, ApiError>),
        NeedsHeavy(BodyChunks, crate::compression::BodyBytePermitGuard),
    }

    let total_len = bounded.total_len;

    if total_len > HEAVY_JSON_DESERIALIZE_RAW_THRESHOLD {
        return json_pool
            .execute_heavy(move || {
                let (chunks, guard) = bounded.into_body_chunks();
                let res = match validate_json_budget_chunks_detailed(
                    &chunks,
                    MAX_ESTIMATED_JSON_HEAP_BYTES,
                ) {
                    Ok(_) => deserialize_body_chunks::<T>(&chunks).map_err(|e| {
                        ApiError::bad_request(format!("invalid json request body: {e}"))
                    }),
                    Err(JsonBudgetError::TooComplex(reason)) => {
                        Err(ApiError::payload_too_large(reason))
                    }
                    Err(JsonBudgetError::Malformed(msg)) => Err(ApiError::bad_request(format!(
                        "invalid json request body: {msg}"
                    ))),
                };
                drop(chunks);
                drop(guard);
                res
            })
            .await?;
    }

    if total_len > HEAVY_JSON_PARSE_THRESHOLD {
        let outcome = json_pool
            .execute(move || {
                let (chunks, guard) = bounded.into_body_chunks();
                match validate_json_budget_chunks_detailed(&chunks, MAX_ESTIMATED_JSON_HEAP_BYTES) {
                    Ok(summary)
                        if summary.estimated_heap_bytes > HEAVY_JSON_DESERIALIZE_HEAP_THRESHOLD =>
                    {
                        MediumScanOutcome::NeedsHeavy(chunks, guard)
                    }
                    Ok(_) => {
                        let res = deserialize_body_chunks::<T>(&chunks).map_err(|e| {
                            ApiError::bad_request(format!("invalid json request body: {e}"))
                        });
                        drop(chunks);
                        drop(guard);
                        MediumScanOutcome::Done(res)
                    }
                    Err(JsonBudgetError::TooComplex(reason)) => {
                        drop(chunks);
                        drop(guard);
                        MediumScanOutcome::Done(Err(ApiError::payload_too_large(reason)))
                    }
                    Err(JsonBudgetError::Malformed(msg)) => {
                        drop(chunks);
                        drop(guard);
                        MediumScanOutcome::Done(Err(ApiError::bad_request(format!(
                            "invalid json request body: {msg}"
                        ))))
                    }
                }
            })
            .await?;
        return match outcome {
            MediumScanOutcome::Done(res) => res,
            MediumScanOutcome::NeedsHeavy(chunks, guard) => {
                json_pool
                    .execute_heavy(move || {
                        let res = deserialize_body_chunks::<T>(&chunks).map_err(|e| {
                            ApiError::bad_request(format!("invalid json request body: {e}"))
                        });
                        drop(chunks);
                        drop(guard);
                        res
                    })
                    .await?
            }
        };
    }

    let (chunks, guard) = bounded.into_body_chunks();
    let summary = match validate_json_budget_chunks_detailed(&chunks, MAX_ESTIMATED_JSON_HEAP_BYTES)
    {
        Ok(summary) => summary,
        Err(JsonBudgetError::TooComplex(reason)) => {
            drop(chunks);
            drop(guard);
            return Err(ApiError::payload_too_large(reason));
        }
        Err(JsonBudgetError::Malformed(msg)) => {
            drop(chunks);
            drop(guard);
            return Err(ApiError::bad_request(format!(
                "invalid json request body: {msg}"
            )));
        }
    };

    if summary.estimated_heap_bytes <= HEAVY_JSON_HEAP_THRESHOLD {
        let res = deserialize_body_chunks::<T>(&chunks)
            .map_err(|e| ApiError::bad_request(format!("invalid json request body: {e}")));
        drop(chunks);
        drop(guard);
        return res;
    }

    let task = move || {
        let res = deserialize_body_chunks::<T>(&chunks)
            .map_err(|e| ApiError::bad_request(format!("invalid json request body: {e}")));
        drop(chunks);
        drop(guard);
        res
    };

    if summary.estimated_heap_bytes > HEAVY_JSON_DESERIALIZE_HEAP_THRESHOLD {
        json_pool.execute_heavy(task).await?
    } else {
        json_pool.execute(task).await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_object_root_array_bomb_aborts_immediately() {
        // Exact 4 MiB `[0,0,0,...]` array bomb aborts on token `[` with NotObject.
        let mut raw = Vec::with_capacity(4 * 1024 * 1024);
        raw.push(b'[');
        for i in 0..2_097_147 {
            if i > 0 {
                raw.push(b',');
            }
            raw.push(b'0');
        }
        raw.push(b']');
        assert!(raw.len() <= 4 * 1024 * 1024);

        let err = inspect_public_json(&raw).unwrap_err();
        assert_eq!(err, PublicJsonScanError::NotObject);
        assert_eq!(
            map_public_scan_error(err.clone(), false, "/api/v1/capture").status_code(),
            axum::http::StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            map_public_scan_error(err, true, "/api/v1/capture").status_code(),
            axum::http::StatusCode::BAD_REQUEST
        );
    }

    #[test]
    fn nested_array_dom_bomb_rejected_with_too_complex() {
        // `{"a":[[0],[0],...]}` exceeding MAX_JSON_NODES aborts quickly with TooComplex -> 413.
        let mut raw = String::from(r#"{"a":["#);
        for i in 0..40_000 {
            if i > 0 {
                raw.push(',');
            }
            raw.push_str("[0]");
        }
        raw.push_str("]}");

        let err = inspect_public_json(raw.as_bytes()).unwrap_err();
        assert!(matches!(
            err,
            PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            }
        ));
        assert_eq!(
            map_public_scan_error(err, false, "/api/v1/capture").status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );

        let api_err = validate_json_budget(raw.as_bytes()).unwrap_err();
        assert!(matches!(api_err, JsonBudgetError::TooComplex(_)));
    }

    #[test]
    fn flat_object_key_bomb_rejected_with_too_complex() {
        // `{"0":0,"1":0,...}` with 40_000 entries = 80_001 nodes > MAX_JSON_NODES.
        let mut raw = String::from("{");
        for i in 0..40_000 {
            if i > 0 {
                raw.push(',');
            }
            raw.push_str(&format!("\"{i}\":0"));
        }
        raw.push('}');

        let err = inspect_public_json(raw.as_bytes()).unwrap_err();
        assert!(matches!(
            err,
            PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            }
        ));
        assert!(matches!(
            validate_json_budget(raw.as_bytes()),
            Err(JsonBudgetError::TooComplex(_))
        ));
    }

    #[test]
    fn btreemap_heap_amplification_bombs_rejected_with_413_and_403_precedence() {
        let chain29 = format!("{}0{}", r#"{"":"#.repeat(29), "}".repeat(29));

        // 1. 1,100×29 chains = 31,900 nested BTreeMaps (~28 MiB estimated heap) -> 413 on BOTH 6 MiB and 1 MiB budgets!
        let mut bomb_1100 = String::from(r#"{"distinct_id":"u","person_properties":{"a":["#);
        for i in 0..1_100 {
            if i > 0 {
                bomb_1100.push(',');
            }
            bomb_1100.push_str(&chain29);
        }
        bomb_1100.push_str("]}}");

        let err_6m = inspect_public_json(bomb_1100.as_bytes()).unwrap_err();
        assert!(matches!(
            err_6m,
            PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            }
        ));
        assert_eq!(
            map_public_scan_error(err_6m, true, "/api/v1/capture").status_code(),
            axum::http::StatusCode::PAYLOAD_TOO_LARGE
        );
        assert!(matches!(
            inspect_public_json_with_budget(
                bomb_1100.as_bytes(),
                MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES
            ),
            Err(PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            })
        ));
        assert!(matches!(
            validate_json_budget(bomb_1100.as_bytes()),
            Err(JsonBudgetError::TooComplex(_))
        ));

        // 2. 440×29 chains (<= 64 KiB raw JSON, 12,760 nested BTreeMaps = ~11.2 MiB) -> 413 on BOTH budgets!
        let mut bomb_440 = String::from(r#"{"distinct_id":"u","person_properties":{"a":["#);
        for i in 0..440 {
            if i > 0 {
                bomb_440.push(',');
            }
            bomb_440.push_str(&chain29);
        }
        bomb_440.push_str("]}}");
        assert!(bomb_440.len() <= 65_536);

        assert!(matches!(
            inspect_public_json(bomb_440.as_bytes()),
            Err(PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            })
        ));
        assert!(matches!(
            inspect_public_json_with_budget(
                bomb_440.as_bytes(),
                MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES
            ),
            Err(PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            })
        ));

        // 3. Sticky `rat_sk_*` before BTreeMap bomb still preserves 403 Forbidden precedence!
        let mut sk_bomb =
            String::from(r#"{"api_key":"rat_sk_secret","distinct_id":"u","properties":{"a":["#);
        for i in 0..440 {
            if i > 0 {
                sk_bomb.push(',');
            }
            sk_bomb.push_str(&chain29);
        }
        sk_bomb.push_str("]}}");
        let sk_err = inspect_public_json(sk_bomb.as_bytes()).unwrap_err();
        assert!(matches!(
            sk_err,
            PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: true,
                ..
            }
        ));
        assert_eq!(
            map_public_scan_error(sk_err, false, "/api/v1/capture").status_code(),
            axum::http::StatusCode::FORBIDDEN
        );
    }

    #[test]
    fn nesting_depth_boundary_32_allowed_33_and_100k_rejected_without_stack_overflow() {
        let build_nested = |levels: usize| {
            let mut s = String::new();
            for _ in 0..levels {
                s.push_str(r#"{"a":"#);
            }
            s.push('1');
            for _ in 0..levels {
                s.push('}');
            }
            s
        };

        // Depth 32 passes cleanly.
        let ok32 = build_nested(MAX_JSON_DEPTH);
        assert!(inspect_public_json(ok32.as_bytes()).is_ok());
        assert!(validate_json_budget(ok32.as_bytes()).is_ok());

        // Depth 33 rejected cleanly.
        let bad33 = build_nested(MAX_JSON_DEPTH + 1);
        assert!(matches!(
            inspect_public_json(bad33.as_bytes()),
            Err(PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: false,
                ..
            })
        ));
        assert!(matches!(
            validate_json_budget(bad33.as_bytes()),
            Err(JsonBudgetError::TooComplex(_))
        ));

        // 100,000 nested objects rejected cleanly in O(1) without stack overflow (zero recursion!).
        let bad100k = build_nested(100_000);
        assert!(matches!(
            inspect_public_json(bad100k.as_bytes()),
            Err(PublicJsonScanError::TooComplex { .. })
        ));
        assert!(matches!(
            validate_json_budget(bad100k.as_bytes()),
            Err(JsonBudgetError::TooComplex(_))
        ));

        // 100,000 nested arrays rejected as NotObject on public endpoints and TooComplex on ApiJson.
        let arr100k = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        assert_eq!(
            inspect_public_json(arr100k.as_bytes()),
            Err(PublicJsonScanError::NotObject)
        );
        assert!(matches!(
            validate_json_budget(arr100k.as_bytes()),
            Err(JsonBudgetError::TooComplex(_))
        ));
    }

    #[test]
    fn legitimate_4096_events_1000_rich_events_and_4mib_string_succeed() {
        // 1. 4,096 minimal events (~1.9 MiB << 6 MiB) and 4,097/5,000 minimal events pass scan!
        let mut minimal_5000 = String::from(r#"{"api_key":"rat_pk_test123","batch":["#);
        for i in 0..5_000 {
            if i > 0 {
                minimal_5000.push(',');
            }
            minimal_5000.push_str(&format!(r#"{{"event":"e","distinct_id":"u{i}"}}"#));
        }
        minimal_5000.push_str("]}");
        let min_scan = inspect_public_json(minimal_5000.as_bytes())
            .expect("5000 minimal events must pass heap scan so batch_len check handles 401/413");
        assert_eq!(min_scan.batch_len, Some(5_000));
        assert!(min_scan.estimated_heap_bytes < 3 * 1024 * 1024);

        // 2. 4,096 compact events WITH a `properties` object (~5.6 MiB <= 6 MiB).
        let mut batch_json = String::from(r#"{"api_key":"rat_pk_test123","batch":["#);
        for i in 0..4_096 {
            if i > 0 {
                batch_json.push(',');
            }
            batch_json.push_str(&format!(
                r#"{{"event":"e","distinct_id":"u{i}","properties":{{"k":{i}}}}}"#
            ));
        }
        batch_json.push_str("]}");

        let scan = inspect_public_json(batch_json.as_bytes()).expect("4096-event batch allowed");
        assert_eq!(scan.api_key.as_deref(), Some("rat_pk_test123"));
        assert!(!scan.saw_wrong_scope_api_key);
        assert!(scan.has_batch_key);
        assert_eq!(scan.batch_len, Some(4_096));
        assert!(scan.node_count <= MAX_JSON_NODES);
        assert!(scan.estimated_heap_bytes <= MAX_ESTIMATED_JSON_HEAP_BYTES);

        // 3. 1,000 rich events with 15 properties + nested `meta` object (~3.3 MiB << 6 MiB).
        let mut rich_json = String::from(r#"{"batch":["#);
        for i in 0..1_000 {
            if i > 0 {
                rich_json.push(',');
            }
            rich_json.push_str(&format!(
                r#"{{"event":"purchase","distinct_id":"user_{i}","properties":{{"p1":"v1","p2":"v2","p3":3,"p4":true,"p5":null,"p6":"https://app.example/checkout","p7":"USD","p8":99.95,"p9":"web","p10":"chrome","p11":"US","p12":"en","p13":"pro","p14":"campaign","meta":{{"v":1,"src":"sdk"}}}}}}"#
            ));
        }
        rich_json.push_str("]}");
        let rich_scan =
            inspect_public_json(rich_json.as_bytes()).expect("1000 rich events must succeed");
        assert_eq!(rich_scan.batch_len, Some(1_000));
        assert!(
            rich_scan.estimated_heap_bytes < 4 * 1024 * 1024,
            "rich 1000-event batch estimated {} bytes",
            rich_scan.estimated_heap_bytes
        );

        // 4. Single 4 MiB string property across chunked 64 KiB slabs passes cleanly (9 nodes, ~4 MiB).
        let big_str = "a".repeat(4 * 1024 * 1024 - 128);
        let big_payload = format!(
            r#"{{"event":"big_str","distinct_id":"u1","properties":{{"blob":"{big_str}"}}}}"#
        );
        let slabs: Vec<Bytes> = big_payload
            .as_bytes()
            .chunks(64 * 1024)
            .map(Bytes::copy_from_slice)
            .collect();
        let body_chunks = BodyChunks::from_chunks(slabs, big_payload.len());
        let big_scan =
            inspect_public_json_chunks(&body_chunks).expect("4 MiB chunked string allowed");
        assert!(big_scan.has_event_key);
        assert!(big_scan.has_distinct_id_key);
        assert_eq!(big_scan.node_count, 9);
        assert!(big_scan.estimated_heap_bytes <= MAX_ESTIMATED_JSON_HEAP_BYTES);
    }

    #[test]
    fn wrong_scope_api_key_before_bomb_and_duplicate_key_smuggling_flagged() {
        // Wrong-scope `rat_sk_*` appearing before a node bomb still flags 403 Forbidden!
        let mut raw = String::from(r#"{"api_key":"rat_sk_secret123","a":["#);
        for i in 0..40_000 {
            if i > 0 {
                raw.push(',');
            }
            raw.push_str("[0]");
        }
        raw.push_str("]}");

        let err = inspect_public_json(raw.as_bytes()).unwrap_err();
        assert!(matches!(
            err,
            PublicJsonScanError::TooComplex {
                saw_wrong_scope_api_key: true,
                ..
            }
        ));
        assert_eq!(
            map_public_scan_error(err, false, "/api/v1/capture").status_code(),
            axum::http::StatusCode::FORBIDDEN
        );

        // Duplicate `"api_key"` smuggling (`rat_mcp_*` then `rat_pk_*`, and `rat_sk_*` then `null`) stays fail-closed!
        let dup =
            br#"{"api_key":"rat_mcp_evil","api_key":"rat_pk_good","event":"e","distinct_id":"u"}"#;
        let scan = inspect_public_json(dup).unwrap();
        assert!(scan.saw_wrong_scope_api_key);

        let sk_then_null = br#"{"api_key":"rat_sk_evil","api_key":null}"#;
        let scan_null = inspect_public_json(sk_then_null).unwrap();
        assert!(scan_null.saw_wrong_scope_api_key);
        assert_eq!(scan_null.api_key, None);

        // Unicode-escaped top-level keys (`\u0061pi_key`, `api\u005fkey`, `ba\u0074ch`) decoded accurately!
        let esc_sk = br#"{"\u0061pi_key":"  rat_sk_escaped  ","api_key":"rat_pk_good"}"#;
        let esc_scan = inspect_public_json(esc_sk).unwrap();
        assert!(esc_scan.saw_wrong_scope_api_key);

        let esc_batch =
            br#"{"api\u005fkey":"rat_pk_ok","ba\u0074ch":[{"event":"e","distinct_id":"u"}]}"#;
        let esc_b_scan = inspect_public_json(esc_batch).unwrap();
        assert_eq!(esc_b_scan.api_key.as_deref(), Some("rat_pk_ok"));
        assert!(esc_b_scan.has_batch_key);
        assert_eq!(esc_b_scan.batch_len, Some(1));

        // Redacted Debug never prints raw key value!
        let dbg = format!("{scan:?}");
        assert!(!dbg.contains("rat_pk_good"));
        assert!(dbg.contains("[REDACTED]"));
    }

    #[test]
    fn trailing_garbage_and_oversized_api_key_handled_cleanly() {
        let trailing = br#"{"event":"e","distinct_id":"u"} garbage"#;
        assert!(matches!(
            inspect_public_json(trailing),
            Err(PublicJsonScanError::Malformed {
                saw_wrong_scope_api_key: false,
                ..
            })
        ));
        assert!(matches!(
            validate_json_budget(trailing),
            Err(JsonBudgetError::Malformed(_))
        ));

        // 1 MiB invalid api_key string is NOT copied into heap `PublicJsonScan.api_key`.
        let huge_key = format!(r#"{{"api_key":"rat_pk_{}"}}"#, "x".repeat(1024 * 1024));
        let scan = inspect_public_json(huge_key.as_bytes()).unwrap();
        assert_eq!(scan.api_key.as_deref(), Some("invalid_oversized_key"));
        assert!(!scan.saw_wrong_scope_api_key);

        // 1 MiB wrong-scope api_key string (even whitespace-padded) is still flagged as wrong-scope!
        let huge_sk = format!(r#"{{"api_key":"   rat_sk_{}"}}"#, "x".repeat(1024 * 1024));
        let sk_scan = inspect_public_json(huge_sk.as_bytes()).unwrap();
        assert!(sk_scan.saw_wrong_scope_api_key);
    }

    #[test]
    fn rfc8259_strict_strings_utf8_surrogates_numbers_and_syntax() {
        // Valid UTF-8 multi-byte (2, 3, 4-byte) + valid UTF-16 surrogate pair (`\uD83D\uDE00` = 😀)
        // split across awkward 1-byte chunk boundaries!
        let valid = r#"{"emoji":"😀","pair":"\uD83D\uDE00","utf8":"café 日本語 🚀","esc":"\"\\\/\b\f\n\r\t","nums":[-0,0,123,-45.67,1e10,1E-5,0.0e+0],"lits":[true,false,null]}"#;
        let single_byte_chunks: Vec<Bytes> = valid
            .as_bytes()
            .iter()
            .map(|&b| Bytes::copy_from_slice(&[b]))
            .collect();
        let chunked = BodyChunks::from_chunks(single_byte_chunks, valid.len());
        assert!(inspect_public_json_chunks(&chunked).is_ok());
        assert!(validate_json_budget_chunks(&chunked).is_ok());

        // Lone high surrogate, lone low surrogate, high surrogate followed by non-low surrogate -> rejected!
        for bad_surrogate in [
            br#"{"s":"\uD83D"}"#.as_slice(),
            br#"{"s":"\uD83Dabc"}"#.as_slice(),
            br#"{"s":"\uD83D\u0041"}"#.as_slice(),
            br#"{"s":"\uDE00"}"#.as_slice(),
            br#"{"s":"\uD83D\n"}"#.as_slice(),
        ] {
            assert!(
                matches!(
                    validate_json_budget(bad_surrogate),
                    Err(JsonBudgetError::Malformed(_))
                ),
                "surrogate payload must fail: {:?}",
                String::from_utf8_lossy(bad_surrogate)
            );
        }

        // Unescaped control chars `0x00..=0x1F` -> rejected!
        for ctrl in 0x00u8..=0x1F {
            let raw = vec![b'{', b'"', b'a', b'"', b':', b'"', ctrl, b'"', b'}'];
            assert!(
                matches!(
                    validate_json_budget(&raw),
                    Err(JsonBudgetError::Malformed(_))
                ),
                "unescaped control byte 0x{ctrl:02x} must fail"
            );
        }

        // Invalid UTF-8 sequences (lone continuation, overlong 2/3/4-byte, UTF-8 surrogate U+D800, > U+10FFFF) -> rejected!
        for bad_utf8 in [
            &b"{\"s\":\"\x80\"}"[..],
            &b"{\"s\":\"\xC0\xAF\"}"[..],
            &b"{\"s\":\"\xE0\x80\xAF\"}"[..],
            &b"{\"s\":\"\xED\xA0\x80\"}"[..], // UTF-8 encoded U+D800
            &b"{\"s\":\"\xF0\x80\x80\xAF\"}"[..],
            &b"{\"s\":\"\xF4\x90\x80\x80\"}"[..], // U+110000
            &b"{\"s\":\"\xF5\x80\x80\x80\"}"[..],
            &b"{\"s\":\"\xC2\"}"[..], // truncated
        ] {
            assert!(
                matches!(
                    validate_json_budget(bad_utf8),
                    Err(JsonBudgetError::Malformed(_))
                ),
                "invalid UTF-8 must fail: {bad_utf8:?}"
            );
        }

        // Invalid numbers, trailing commas, invalid escapes, missing colons, empty input -> rejected!
        for bad_syntax in [
            b"".as_slice(),
            b"   ",
            b"{",
            b"}",
            b"{\"a\":1,}",
            b"[1,2,]",
            b"{\"a\":01}",
            b"{\"a\":-01}",
            b"{\"a\":+1}",
            b"{\"a\":.5}",
            b"{\"a\":1.}",
            b"{\"a\":1e}",
            b"{\"a\":1e+}",
            b"{\"a\":-}",
            b"{\"a\":\"\\x20\"}",
            b"{\"a\":\"\\u123\"}",
            b"{\"a\":\"\\u123G\"}",
            b"{\"a\" 1}",
            b"{1:2}",
            b"tru",
            b"fals",
            b"nul",
            b"[truefalse]",
            b"{\"a\":1}{\"b\":2}",
        ] {
            assert!(
                matches!(
                    validate_json_budget(bad_syntax),
                    Err(JsonBudgetError::Malformed(_))
                ),
                "malformed syntax must fail: {:?}",
                String::from_utf8_lossy(bad_syntax)
            );
        }
    }

    #[test]
    fn duplicate_batch_key_detected_with_monotonic_max_len_and_403_precedence() {
        // 1. `{"batch":[13,000 min],"batch":[]}` -> monotonic max 13,000 + duplicate latched!
        let ev = r#"{"event":"e","distinct_id":"u"}"#;
        let mut dup_13k = String::from(r#"{"batch":["#);
        for i in 0..13_000 {
            if i > 0 {
                dup_13k.push(',');
            }
            dup_13k.push_str(ev);
        }
        dup_13k.push_str(r#"],"batch":[]}"#);
        let scan_13k = inspect_public_json(dup_13k.as_bytes()).unwrap();
        assert!(scan_13k.has_batch_key);
        assert!(scan_13k.saw_duplicate_batch_key);
        assert_eq!(scan_13k.batch_len, Some(13_000));

        // 2. `{"batch":[1],"batch":[5,000]}` and `{"batch":[5,000],"batch":[1]}` -> monotonic max 5,000!
        let make_n = |n: usize| {
            let mut s = String::new();
            for i in 0..n {
                if i > 0 {
                    s.push(',');
                }
                s.push_str(ev);
            }
            s
        };
        let arr_5k = make_n(5_000);
        let small_then_big = format!(r#"{{"batch":[{ev}],"batch":[{arr_5k}]}}"#);
        let s1 = inspect_public_json(small_then_big.as_bytes()).unwrap();
        assert!(s1.has_batch_key);
        assert!(s1.saw_duplicate_batch_key);
        assert_eq!(s1.batch_len, Some(5_000));

        let big_then_small = format!(r#"{{"batch":[{arr_5k}],"batch":[{ev}]}}"#);
        let s2 = inspect_public_json(big_then_small.as_bytes()).unwrap();
        assert!(s2.has_batch_key);
        assert!(s2.saw_duplicate_batch_key);
        assert_eq!(s2.batch_len, Some(5_000));

        // 3. Array + non-array combinations NEVER overwrite `Some(max_len)` downward to `None`!
        let arr_then_null = format!(r#"{{"batch":[{ev}],"batch":null}}"#);
        let s3 = inspect_public_json(arr_then_null.as_bytes()).unwrap();
        assert!(s3.has_batch_key);
        assert!(s3.saw_duplicate_batch_key);
        assert_eq!(s3.batch_len, Some(1));

        let null_then_arr = format!(r#"{{"batch":null,"batch":[{ev}]}}"#);
        let s4 = inspect_public_json(null_then_arr.as_bytes()).unwrap();
        assert!(s4.has_batch_key);
        assert!(s4.saw_duplicate_batch_key);
        assert_eq!(s4.batch_len, Some(1));

        let arr_then_str = format!(r#"{{"batch":[{arr_5k}],"batch":"nope"}}"#);
        let s5 = inspect_public_json(arr_then_str.as_bytes()).unwrap();
        assert!(s5.has_batch_key);
        assert!(s5.saw_duplicate_batch_key);
        assert_eq!(s5.batch_len, Some(5_000));

        // Single non-array `"batch"` has `has_batch_key = true`, `saw_duplicate_batch_key = false`, `batch_len = None`.
        let single_null = br#"{"batch":null}"#;
        let s6 = inspect_public_json(single_null).unwrap();
        assert!(s6.has_batch_key);
        assert!(!s6.saw_duplicate_batch_key);
        assert_eq!(s6.batch_len, None);

        // 4. Unicode-escaped duplicate `"ba\u0074ch"` + sticky `rat_sk_*` wrong-scope 403 precedence!
        let sk_dup = format!(r#"{{"api_key":"rat_sk_evil","ba\u0074ch":[{arr_5k}],"batch":[]}}"#);
        let s7 = inspect_public_json(sk_dup.as_bytes()).unwrap();
        assert!(s7.saw_wrong_scope_api_key);
        assert!(s7.saw_duplicate_batch_key);
        assert_eq!(s7.batch_len, Some(5_000));
    }

    #[tokio::test]
    async fn json_work_pool_executes_concurrently_and_shuts_down_cleanly() {
        let pool = JsonWorkPool::new(MAX_CONCURRENT_JSON_PARSES);
        let mut handles = Vec::new();
        for i in 0..16usize {
            let p = pool.clone();
            handles.push(tokio::spawn(async move {
                p.execute(move || i * 2).await.unwrap()
            }));
        }
        let mut results = Vec::new();
        for h in handles {
            results.push(h.await.unwrap());
        }
        assert_eq!(results, (0..16).map(|i| i * 2).collect::<Vec<_>>());
        assert_eq!(
            pool.semaphore().available_permits(),
            MAX_CONCURRENT_JSON_PARSES
        );

        // Verify dedicated single-thread heavy lane executes cleanly and releases its 1 permit.
        let mut heavy_handles = Vec::new();
        for i in 0..4usize {
            let p = pool.clone();
            heavy_handles.push(tokio::spawn(async move {
                p.execute_heavy(move || {
                    let name = std::thread::current().name().unwrap_or("").to_owned();
                    (i + 1, name)
                })
                .await
                .unwrap()
            }));
        }
        for (idx, h) in heavy_handles.into_iter().enumerate() {
            let (val, name) = h.await.unwrap();
            assert_eq!(val, idx + 1);
            assert_eq!(name, "ratata-json-heavy");
        }
        assert_eq!(pool.heavy_semaphore().available_permits(), 1);

        pool.shutdown().await;
        // Post-shutdown submissions on BOTH general and heavy lanes fail cleanly with 503.
        let err = pool.execute(|| 1).await.unwrap_err();
        assert_eq!(
            err.status_code(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
        let heavy_err = pool.execute_heavy(|| 1).await.unwrap_err();
        assert_eq!(
            heavy_err.status_code(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
    }
}
