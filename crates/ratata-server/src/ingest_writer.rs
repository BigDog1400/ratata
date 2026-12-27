//! Bounded asynchronous batch writer (`BatchWriterHandle`) with dual RAII semaphore admission
//! (`4,096` events / `8 MiB` bytes), adaptive group-commit coalescing on a dedicated OS thread,
//! atomic `IngestMetrics`, and clean drain-and-checkpoint shutdown.

use chrono::Utc;
use ratata_core::{IngestBatch, IngestResponse, ProjectId};
use ratata_storage::{Storage, StorageError};
use serde::Serialize;
use std::sync::atomic::{fence, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender, TryRecvError, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, OwnedSemaphorePermit, Semaphore};

/// Default hard event admission ceiling across all in-flight queued batches.
pub const DEFAULT_MAX_QUEUE_EVENTS: usize = 4_096;
/// Default hard byte admission ceiling (`8 MiB`) across all in-flight queued batches.
pub const DEFAULT_MAX_QUEUE_BYTES: usize = 8 * 1024 * 1024;
/// Default immediate group-commit flush threshold (events).
pub const DEFAULT_MAX_BATCH_EVENTS: usize = 1_000;
/// Immediate byte-based group-commit flush threshold (`1 MiB`) so multi-MB events flush
/// immediately without waiting for `coalesce_window` to accumulate multiple multi-MB payloads
/// into a single oversized SQLite transaction.
pub const FLUSH_BYTE_THRESHOLD: usize = 1024 * 1024;
/// Default micro-coalesce window when at least one HTTP caller is awaiting ack (`5 ms`).
pub const DEFAULT_COALESCE_WINDOW_MS: u64 = 5;
/// Default maximum flush interval ceiling for fire-and-forget async batches (`200 ms`).
pub const DEFAULT_MAX_FLUSH_INTERVAL_MS: u64 = 200;
/// Default bounded `sync_channel` capacity.
pub const DEFAULT_CHANNEL_CAPACITY: usize = 4_096;

/// Configuration for [`BatchWriterHandle`].
#[derive(Debug, Clone)]
pub struct BatchWriterConfig {
    pub max_queue_events: usize,
    pub max_queue_bytes: usize,
    pub max_batch_events: usize,
    pub coalesce_window: Duration,
    pub max_flush_interval: Duration,
    pub channel_capacity: usize,
}

impl Default for BatchWriterConfig {
    fn default() -> Self {
        Self {
            max_queue_events: DEFAULT_MAX_QUEUE_EVENTS,
            max_queue_bytes: DEFAULT_MAX_QUEUE_BYTES,
            max_batch_events: DEFAULT_MAX_BATCH_EVENTS,
            coalesce_window: Duration::from_millis(DEFAULT_COALESCE_WINDOW_MS),
            max_flush_interval: Duration::from_millis(DEFAULT_MAX_FLUSH_INTERVAL_MS),
            channel_capacity: DEFAULT_CHANNEL_CAPACITY,
        }
    }
}

/// Sliding window width (in seconds) for live event ingestion throughput tracking.
pub const INGEST_RATE_WINDOW_SECS: usize = 60;

#[derive(Debug)]
struct RateBucket {
    epoch_sec: AtomicU64,
    events: AtomicU64,
}

impl RateBucket {
    fn empty() -> Self {
        Self {
            epoch_sec: AtomicU64::new(u64::MAX),
            events: AtomicU64::new(0),
        }
    }
}

/// Zero-allocation 60-second sliding-window event rate tracker (~960 B static footprint).
///
/// Updated exclusively by the single dedicated `writer_thread_loop` OS thread using monotonic
/// elapsed seconds since server startup so wall-clock jumps never corrupt bucket indices.
#[derive(Debug)]
pub struct IngestRateTracker {
    started_at: Instant,
    buckets: [RateBucket; INGEST_RATE_WINDOW_SECS],
}

impl Default for IngestRateTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl IngestRateTracker {
    pub fn new() -> Self {
        Self {
            started_at: Instant::now(),
            buckets: std::array::from_fn(|_| RateBucket::empty()),
        }
    }

    /// Records `count` committed events (accepted + deduplicated) into the current 1-second bucket.
    pub fn record(&self, count: u64) {
        if count == 0 {
            return;
        }
        let sec = self.started_at.elapsed().as_secs();
        let idx = (sec as usize) % INGEST_RATE_WINDOW_SECS;
        let bucket = &self.buckets[idx];
        let prev_sec = bucket.epoch_sec.load(Ordering::Relaxed);
        if prev_sec == sec {
            bucket.events.fetch_add(count, Ordering::Relaxed);
        } else {
            // Mark sentinel -> Release fence -> overwrite count -> publish new second for
            // strict seqlock tear-freedom even on weakly-ordered CPUs (ARM64).
            bucket.epoch_sec.store(u64::MAX, Ordering::Release);
            fence(Ordering::Release);
            bucket.events.store(count, Ordering::Relaxed);
            bucket.epoch_sec.store(sec, Ordering::Release);
        }
    }

    /// Returns `(events_per_sec_10s, events_per_sec_1m)` over the active trailing windows.
    pub fn snapshot_rates(&self) -> (f64, f64) {
        let elapsed = self.started_at.elapsed();
        let now_sec = elapsed.as_secs();
        let elapsed_f = elapsed.as_secs_f64();
        let min_10s = now_sec.saturating_sub(9);
        let min_60s = now_sec.saturating_sub(59);

        let mut sum_10s: u64 = 0;
        let mut sum_60s: u64 = 0;

        for bucket in &self.buckets {
            for _ in 0..3 {
                let s1 = bucket.epoch_sec.load(Ordering::Acquire);
                if s1 == u64::MAX {
                    break;
                }
                let ev = bucket.events.load(Ordering::Relaxed);
                fence(Ordering::Acquire);
                let s2 = bucket.epoch_sec.load(Ordering::Acquire);
                if s1 == s2 {
                    if s1 >= min_60s && s1 <= now_sec {
                        sum_60s = sum_60s.saturating_add(ev);
                        if s1 >= min_10s {
                            sum_10s = sum_10s.saturating_add(ev);
                        }
                    }
                    break;
                }
            }
        }

        let rate_10s = (sum_10s as f64) / elapsed_f.clamp(1.0, 10.0);
        let rate_1m = (sum_60s as f64) / elapsed_f.clamp(1.0, 60.0);
        (
            (rate_10s * 100.0).round() / 100.0,
            (rate_1m * 100.0).round() / 100.0,
        )
    }
}

/// Atomic ingestion telemetry counters (exposed for `/api/admin/health` in M4 and diagnostics).
#[derive(Debug, Default)]
pub struct IngestMetrics {
    pub queue_depth_events: AtomicUsize,
    pub queue_depth_bytes: AtomicUsize,
    pub total_accepted: AtomicU64,
    pub total_deduplicated: AtomicU64,
    pub total_rejected_backpressure: AtomicU64,
    pub total_flushes: AtomicU64,
    pub total_errors: AtomicU64,
    rate_tracker: IngestRateTracker,
}

/// Point-in-time serializable snapshot of [`IngestMetrics`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct IngestMetricsSnapshot {
    pub queue_depth_events: usize,
    pub queue_depth_bytes: usize,
    pub total_accepted: u64,
    pub total_deduplicated: u64,
    pub total_rejected_backpressure: u64,
    pub total_flushes: u64,
    pub total_errors: u64,
}

impl IngestMetrics {
    pub fn snapshot(&self) -> IngestMetricsSnapshot {
        IngestMetricsSnapshot {
            queue_depth_events: self.queue_depth_events.load(Ordering::Relaxed),
            queue_depth_bytes: self.queue_depth_bytes.load(Ordering::Relaxed),
            total_accepted: self.total_accepted.load(Ordering::Relaxed),
            total_deduplicated: self.total_deduplicated.load(Ordering::Relaxed),
            total_rejected_backpressure: self.total_rejected_backpressure.load(Ordering::Relaxed),
            total_flushes: self.total_flushes.load(Ordering::Relaxed),
            total_errors: self.total_errors.load(Ordering::Relaxed),
        }
    }

    /// Records committed events into the 60-second sliding-window throughput tracker.
    pub fn record_committed_events(&self, count: u64) {
        self.rate_tracker.record(count);
    }

    /// Returns `(events_per_sec_10s, events_per_sec_1m)` computed over the live sliding window.
    pub fn rate_snapshot(&self) -> (f64, f64) {
        self.rate_tracker.snapshot_rates()
    }
}

/// Errors produced when enqueuing or committing a batch via [`BatchWriterHandle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IngestEnqueueError {
    PayloadTooLarge(String),
    Backpressure { retry_after_secs: u64 },
    ShuttingDown,
    InvalidInput(String),
    Storage(String),
}

#[derive(Debug, Clone)]
enum WriterCommitError {
    PayloadTooLarge(String),
    InvalidInput(String),
    Storage(String),
}

impl From<StorageError> for WriterCommitError {
    fn from(err: StorageError) -> Self {
        match err {
            StorageError::InvalidInput(msg) => Self::InvalidInput(msg),
            StorageError::Codec(msg) => {
                if msg.to_ascii_lowercase().contains("limit")
                    || msg.to_ascii_lowercase().contains("exceed")
                {
                    Self::PayloadTooLarge(msg)
                } else {
                    Self::InvalidInput(msg)
                }
            }
            other => Self::Storage(other.to_string()),
        }
    }
}

/// RAII guard guaranteeing queue depth counters and semaphore permits NEVER drift or leak.
struct QueueDepthGuard {
    metrics: Arc<IngestMetrics>,
    events: usize,
    bytes: usize,
    _event_permit: Option<OwnedSemaphorePermit>,
    _byte_permit: OwnedSemaphorePermit,
}

impl QueueDepthGuard {
    fn new(
        metrics: Arc<IngestMetrics>,
        events: usize,
        bytes: usize,
        event_permit: Option<OwnedSemaphorePermit>,
        byte_permit: OwnedSemaphorePermit,
    ) -> Self {
        metrics
            .queue_depth_events
            .fetch_add(events, Ordering::Relaxed);
        metrics
            .queue_depth_bytes
            .fetch_add(bytes, Ordering::Relaxed);
        Self {
            metrics,
            events,
            bytes,
            _event_permit: event_permit,
            _byte_permit: byte_permit,
        }
    }
}

impl Drop for QueueDepthGuard {
    fn drop(&mut self) {
        self.metrics
            .queue_depth_events
            .fetch_sub(self.events, Ordering::Relaxed);
        self.metrics
            .queue_depth_bytes
            .fetch_sub(self.bytes, Ordering::Relaxed);
    }
}

/// RAII pre-deserialization admission reservation for [`BatchWriterHandle`].
///
/// Acquired via [`BatchWriterHandle::try_reserve`] strictly BEFORE Phase C typed deserialization
/// (`IngestBatch` / `SingleCaptureEnvelope`) so saturated queues immediately return `429` without
/// materializing multi-MB event payloads. Dropping a reservation before enqueue (e.g. on a `400`
/// schema error or cancelled HTTP task) automatically releases 100% of reserved event & byte
/// permits and decrements queue-depth metrics.
pub struct BatchReservation {
    guard: Option<QueueDepthGuard>,
}

impl std::fmt::Debug for BatchReservation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BatchReservation")
            .field("events", &self.guard.as_ref().map_or(0, |g| g.events))
            .field("bytes", &self.guard.as_ref().map_or(0, |g| g.bytes))
            .finish()
    }
}

struct QueuedBatch {
    project_id: ProjectId,
    batch: IngestBatch,
    ack_tx: Option<oneshot::Sender<Result<IngestResponse, WriterCommitError>>>,
    _guard: QueueDepthGuard,
}

struct BatchWriterInner {
    config: BatchWriterConfig,
    tx: Mutex<Option<SyncSender<QueuedBatch>>>,
    join_handle: Mutex<Option<JoinHandle<()>>>,
    event_permits: Arc<Semaphore>,
    byte_permits: Arc<Semaphore>,
    metrics: Arc<IngestMetrics>,
}

impl BatchWriterInner {
    fn close_channel(&self) {
        if let Ok(mut guard) = self.tx.lock() {
            guard.take();
        }
    }

    fn take_join_handle(&self) -> Option<JoinHandle<()>> {
        self.join_handle.lock().ok().and_then(|mut g| g.take())
    }
}

impl Drop for BatchWriterInner {
    fn drop(&mut self) {
        self.close_channel();
        if let Some(handle) = self.take_join_handle() {
            let _ = handle.join();
        }
    }
}

/// Cloneable, thread-safe handle to the bounded asynchronous SQLite coalescing batch writer.
#[derive(Clone)]
pub struct BatchWriterHandle {
    inner: Arc<BatchWriterInner>,
}

impl std::fmt::Debug for BatchWriterHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BatchWriterHandle")
            .field("config", &self.inner.config)
            .field("metrics", &self.inner.metrics.snapshot())
            .finish()
    }
}

impl BatchWriterHandle {
    /// Spawns the dedicated `ratata-sqlite-writer` OS thread and returns a bounded handle.
    pub fn spawn(storage: Storage, config: BatchWriterConfig) -> Result<Self, std::io::Error> {
        let max_queue_events = config.max_queue_events.max(1);
        let max_queue_bytes = config.max_queue_bytes.max(1);
        let max_batch_events = config.max_batch_events.max(1);
        let channel_capacity = config.channel_capacity.max(1);
        let effective_config = BatchWriterConfig {
            max_queue_events,
            max_queue_bytes,
            max_batch_events,
            channel_capacity,
            ..config
        };

        let (tx, rx) = mpsc::sync_channel::<QueuedBatch>(effective_config.channel_capacity);
        let metrics = Arc::new(IngestMetrics::default());
        let thread_metrics = Arc::clone(&metrics);
        let thread_config = effective_config.clone();

        let join_handle = std::thread::Builder::new()
            .name("ratata-sqlite-writer".to_owned())
            .spawn(move || {
                writer_thread_loop(storage, rx, thread_config, thread_metrics);
            })?;

        Ok(Self {
            inner: Arc::new(BatchWriterInner {
                config: effective_config,
                tx: Mutex::new(Some(tx)),
                join_handle: Mutex::new(Some(join_handle)),
                event_permits: Arc::new(Semaphore::new(max_queue_events)),
                byte_permits: Arc::new(Semaphore::new(max_queue_bytes)),
                metrics,
            }),
        })
    }

    /// Returns a reference to the shared atomic [`IngestMetrics`].
    pub fn metrics(&self) -> &Arc<IngestMetrics> {
        &self.inner.metrics
    }

    /// Returns the active [`BatchWriterConfig`].
    pub fn config(&self) -> &BatchWriterConfig {
        &self.inner.config
    }

    /// Returns the configured hard byte admission ceiling (`max_queue_bytes`).
    pub fn max_queue_bytes(&self) -> usize {
        self.inner.config.max_queue_bytes
    }

    /// Non-blockingly reserves dual event+byte RAII semaphore permits BEFORE Phase C typed
    /// deserialization (`IngestBatch` / `SingleCaptureEnvelope`).
    ///
    /// Even when `event_count == 0`, any non-zero `estimated_bytes` still reserves `byte_permits`
    /// so empty-batch multi-MB junk payloads cannot bypass backpressure!
    ///
    /// Returns `IngestEnqueueError::Backpressure` (`429 Retry-After: 1`) immediately when either
    /// queue ceiling is saturated, or `IngestEnqueueError::PayloadTooLarge` (`413`) if a single
    /// request exceeds configured queue limits.
    pub fn try_reserve(
        &self,
        event_count: usize,
        estimated_bytes: usize,
    ) -> Result<BatchReservation, IngestEnqueueError> {
        if event_count == 0 && estimated_bytes == 0 {
            let tx_guard = self
                .inner
                .tx
                .lock()
                .map_err(|_| IngestEnqueueError::ShuttingDown)?;
            if tx_guard.is_none() {
                return Err(IngestEnqueueError::ShuttingDown);
            }
            return Ok(BatchReservation { guard: None });
        }

        let byte_len = estimated_bytes.max(1);

        if event_count > self.inner.config.max_queue_events {
            return Err(IngestEnqueueError::PayloadTooLarge(format!(
                "batch contains {event_count} events, exceeding limit of {}",
                self.inner.config.max_queue_events
            )));
        }
        if byte_len > self.inner.config.max_queue_bytes {
            return Err(IngestEnqueueError::PayloadTooLarge(format!(
                "batch size {byte_len} bytes exceeds queue limit of {}",
                self.inner.config.max_queue_bytes
            )));
        }

        let event_permit = if event_count > 0 {
            let ev_permits_u32 = u32::try_from(event_count).map_err(|_| {
                IngestEnqueueError::PayloadTooLarge("batch event count overflow".to_owned())
            })?;
            Some(
                self.inner
                    .event_permits
                    .clone()
                    .try_acquire_many_owned(ev_permits_u32)
                    .map_err(|_| {
                        self.inner
                            .metrics
                            .total_rejected_backpressure
                            .fetch_add(1, Ordering::Relaxed);
                        IngestEnqueueError::Backpressure {
                            retry_after_secs: 1,
                        }
                    })?,
            )
        } else {
            None
        };

        let byte_permits_u32 = u32::try_from(byte_len).map_err(|_| {
            IngestEnqueueError::PayloadTooLarge("batch byte size overflow".to_owned())
        })?;

        let byte_permit = self
            .inner
            .byte_permits
            .clone()
            .try_acquire_many_owned(byte_permits_u32)
            .map_err(|_| {
                self.inner
                    .metrics
                    .total_rejected_backpressure
                    .fetch_add(1, Ordering::Relaxed);
                IngestEnqueueError::Backpressure {
                    retry_after_secs: 1,
                }
            })?;

        {
            let tx_guard = self
                .inner
                .tx
                .lock()
                .map_err(|_| IngestEnqueueError::ShuttingDown)?;
            if tx_guard.is_none() {
                return Err(IngestEnqueueError::ShuttingDown);
            }
        }

        let guard = QueueDepthGuard::new(
            Arc::clone(&self.inner.metrics),
            event_count,
            byte_len,
            event_permit,
            byte_permit,
        );
        Ok(BatchReservation { guard: Some(guard) })
    }

    /// Enqueues a deserialized `batch` using a pre-acquired [`BatchReservation`] and awaits the
    /// exact per-request [`IngestResponse`] after the coalesced WAL commit succeeds.
    pub async fn enqueue_reserved_and_wait(
        &self,
        project_id: ProjectId,
        batch: IngestBatch,
        reservation: BatchReservation,
    ) -> Result<IngestResponse, IngestEnqueueError> {
        if batch.batch.is_empty() {
            drop(reservation);
            return Ok(IngestResponse {
                accepted: 0,
                deduplicated: 0,
                warnings: Vec::new(),
            });
        }

        let guard = match reservation.guard {
            Some(g) if g.events == batch.batch.len() => g,
            other => {
                let fallback_bytes = other.as_ref().map_or(1, |g| g.bytes);
                drop(other);
                let replacement = self.try_reserve(batch.batch.len(), fallback_bytes)?;
                let Some(g) = replacement.guard else {
                    return Ok(IngestResponse {
                        accepted: 0,
                        deduplicated: 0,
                        warnings: Vec::new(),
                    });
                };
                g
            }
        };

        let (ack_tx, ack_rx) = oneshot::channel();
        self.enqueue_with_guard(project_id, batch, guard, Some(ack_tx))?;
        Self::await_ack(ack_rx).await
    }

    /// Admits `batch` under dual event+byte RAII semaphores, enqueues it non-blockingly onto the
    /// dedicated writer thread, and awaits the exact per-request [`IngestResponse`] after the
    /// coalesced WAL commit succeeds.
    pub async fn enqueue_and_wait(
        &self,
        project_id: ProjectId,
        batch: IngestBatch,
        estimated_bytes: usize,
    ) -> Result<IngestResponse, IngestEnqueueError> {
        if batch.batch.is_empty() {
            return Ok(IngestResponse {
                accepted: 0,
                deduplicated: 0,
                warnings: Vec::new(),
            });
        }

        let reservation = self.try_reserve(batch.batch.len(), estimated_bytes)?;
        self.enqueue_reserved_and_wait(project_id, batch, reservation)
            .await
    }

    /// Non-blocking fire-and-forget enqueue (uses `max_flush_interval` ceiling on the writer thread).
    ///
    /// Returns immediately once admitted into the bounded queue; returns `Backpressure` (`429`)
    /// when event/byte permits or channel capacity are saturated.
    pub fn enqueue_async(
        &self,
        project_id: ProjectId,
        batch: IngestBatch,
        estimated_bytes: usize,
    ) -> Result<(), IngestEnqueueError> {
        if batch.batch.is_empty() {
            return Ok(());
        }
        let reservation = self.try_reserve(batch.batch.len(), estimated_bytes)?;
        let Some(guard) = reservation.guard else {
            return Ok(());
        };
        self.enqueue_with_guard(project_id, batch, guard, None)
    }

    async fn await_ack(
        ack_rx: oneshot::Receiver<Result<IngestResponse, WriterCommitError>>,
    ) -> Result<IngestResponse, IngestEnqueueError> {
        match ack_rx.await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(WriterCommitError::PayloadTooLarge(msg))) => {
                Err(IngestEnqueueError::PayloadTooLarge(msg))
            }
            Ok(Err(WriterCommitError::InvalidInput(msg))) => {
                Err(IngestEnqueueError::InvalidInput(msg))
            }
            Ok(Err(WriterCommitError::Storage(msg))) => Err(IngestEnqueueError::Storage(msg)),
            Err(_) => Err(IngestEnqueueError::ShuttingDown),
        }
    }

    fn enqueue_with_guard(
        &self,
        project_id: ProjectId,
        batch: IngestBatch,
        guard: QueueDepthGuard,
        ack_tx: Option<oneshot::Sender<Result<IngestResponse, WriterCommitError>>>,
    ) -> Result<(), IngestEnqueueError> {
        let queued = QueuedBatch {
            project_id,
            batch,
            ack_tx,
            _guard: guard,
        };

        let tx_guard = self
            .inner
            .tx
            .lock()
            .map_err(|_| IngestEnqueueError::ShuttingDown)?;
        let Some(ref tx) = *tx_guard else {
            return Err(IngestEnqueueError::ShuttingDown);
        };

        match tx.try_send(queued) {
            Ok(()) => Ok(()),
            Err(TrySendError::Full(dropped)) => {
                drop(dropped);
                self.inner
                    .metrics
                    .total_rejected_backpressure
                    .fetch_add(1, Ordering::Relaxed);
                Err(IngestEnqueueError::Backpressure {
                    retry_after_secs: 1,
                })
            }
            Err(TrySendError::Disconnected(dropped)) => {
                drop(dropped);
                Err(IngestEnqueueError::ShuttingDown)
            }
        }
    }

    /// Gracefully closes the ingest channel, drains & commits ALL remaining queued batches,
    /// delivers all pending `oneshot` acks, runs `Storage::checkpoint_passive()`, and joins
    /// the dedicated writer OS thread cleanly.
    pub async fn shutdown(&self) {
        self.inner.close_channel();
        if let Some(handle) = self.inner.take_join_handle() {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = handle.join();
            })
            .await;
        }
    }
}

fn writer_thread_loop(
    storage: Storage,
    rx: mpsc::Receiver<QueuedBatch>,
    config: BatchWriterConfig,
    metrics: Arc<IngestMetrics>,
) {
    loop {
        let first = match rx.recv() {
            Ok(item) => item,
            Err(_) => break,
        };

        let mut pending = Vec::with_capacity(16);
        let mut total_events = first.batch.batch.len();
        let mut total_bytes = first._guard.bytes;
        let mut has_awaiter = first.ack_tx.is_some();
        pending.push(first);
        let start = Instant::now();

        while total_events < config.max_batch_events && total_bytes < FLUSH_BYTE_THRESHOLD {
            let mut disconnected = false;
            while total_events < config.max_batch_events && total_bytes < FLUSH_BYTE_THRESHOLD {
                match rx.try_recv() {
                    Ok(item) => {
                        total_events += item.batch.batch.len();
                        total_bytes = total_bytes.saturating_add(item._guard.bytes);
                        has_awaiter |= item.ack_tx.is_some();
                        pending.push(item);
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }

            if disconnected
                || total_events >= config.max_batch_events
                || total_bytes >= FLUSH_BYTE_THRESHOLD
            {
                break;
            }

            let window = if has_awaiter {
                config.coalesce_window
            } else {
                config.max_flush_interval
            };
            let remaining = (start + window).saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }

            match rx.recv_timeout(remaining) {
                Ok(item) => {
                    total_events += item.batch.batch.len();
                    total_bytes = total_bytes.saturating_add(item._guard.bytes);
                    has_awaiter |= item.ack_tx.is_some();
                    pending.push(item);
                }
                Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => break,
            }
        }

        let now = Utc::now();
        let commit_res = {
            let refs: Vec<(ProjectId, &IngestBatch)> =
                pending.iter().map(|q| (q.project_id, &q.batch)).collect();
            storage.ingest_batches_coalesced(&refs, now)
        };
        metrics.total_flushes.fetch_add(1, Ordering::Relaxed);

        match commit_res {
            Ok(responses) => {
                if responses.len() != pending.len() {
                    let expected = pending.len();
                    let actual = responses.len();
                    metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                    tracing::error!(
                        expected,
                        actual,
                        "coalesced ingestion response count mismatch"
                    );
                    let matched = expected.min(actual);
                    let total_acc: u64 =
                        responses[..matched].iter().map(|r| r.accepted as u64).sum();
                    let total_dedup: u64 = responses[..matched]
                        .iter()
                        .map(|r| r.deduplicated as u64)
                        .sum();
                    metrics
                        .total_accepted
                        .fetch_add(total_acc, Ordering::Relaxed);
                    metrics
                        .total_deduplicated
                        .fetch_add(total_dedup, Ordering::Relaxed);
                    metrics.record_committed_events(total_acc.saturating_add(total_dedup));
                    let mut resp_iter = responses.into_iter();
                    for queued in pending {
                        let QueuedBatch {
                            batch,
                            ack_tx,
                            _guard,
                            ..
                        } = queued;
                        drop(batch);
                        drop(_guard);
                        if let Some(resp) = resp_iter.next() {
                            if let Some(ack_tx) = ack_tx {
                                let _ = ack_tx.send(Ok(resp));
                            }
                        } else if let Some(ack_tx) = ack_tx {
                            let _ = ack_tx.send(Err(WriterCommitError::Storage(format!(
                                "coalesced ingestion response count mismatch: expected {expected}, got {actual}"
                            ))));
                        }
                    }
                } else {
                    let total_acc: u64 = responses.iter().map(|r| r.accepted as u64).sum();
                    let total_dedup: u64 = responses.iter().map(|r| r.deduplicated as u64).sum();
                    metrics
                        .total_accepted
                        .fetch_add(total_acc, Ordering::Relaxed);
                    metrics
                        .total_deduplicated
                        .fetch_add(total_dedup, Ordering::Relaxed);
                    metrics.record_committed_events(total_acc.saturating_add(total_dedup));
                    for (queued, resp) in pending.into_iter().zip(responses) {
                        let QueuedBatch {
                            batch,
                            ack_tx,
                            _guard,
                            ..
                        } = queued;
                        // Drop `batch` strictly BEFORE `_guard` so multi-MB heap is freed before
                        // releasing semaphore permits and waking callers!
                        drop(batch);
                        drop(_guard);
                        if let Some(ack_tx) = ack_tx {
                            let _ = ack_tx.send(Ok(resp));
                        }
                    }
                }
            }
            Err(err) if pending.len() > 1 && is_safe_to_isolate_after_coalesced_error(&err) => {
                // Zero cross-batch / cross-tenant blast radius strictly for pre-`core_tx.commit()`
                // errors (`InvalidInput`, `Codec`, `NotFound`, `Conflict`, `Json`), where
                // `Storage::ingest_batches_coalesced` guarantees ZERO committed writes to either
                // `core.db` or `events.db`. Engine-level errors (`Sqlite`, `Io`, `Internal`) fall
                // through to the fail-fast branch below so we NEVER replay after `core_tx.commit()`
                // and double-count `daily_event_rollups` / `daily_acquisition_rollups`.
                tracing::warn!(
                    error = %err,
                    batch_count = pending.len(),
                    "coalesced ingestion pre-commit validation failed; isolating batches individually"
                );
                for queued in pending {
                    let QueuedBatch {
                        project_id,
                        batch,
                        ack_tx,
                        _guard,
                    } = queued;
                    let single_res = storage.ingest_batch(project_id, &batch, now);
                    drop(batch);
                    drop(_guard);
                    match single_res {
                        Ok(resp) => {
                            metrics
                                .total_accepted
                                .fetch_add(resp.accepted as u64, Ordering::Relaxed);
                            metrics
                                .total_deduplicated
                                .fetch_add(resp.deduplicated as u64, Ordering::Relaxed);
                            metrics.record_committed_events(
                                (resp.accepted as u64).saturating_add(resp.deduplicated as u64),
                            );
                            if let Some(ack_tx) = ack_tx {
                                let _ = ack_tx.send(Ok(resp));
                            }
                        }
                        Err(batch_err) => {
                            metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                            tracing::error!(
                                project_id,
                                error = %batch_err,
                                "isolated ingestion batch commit failed"
                            );
                            let commit_err = WriterCommitError::from(batch_err);
                            if let Some(ack_tx) = ack_tx {
                                let _ = ack_tx.send(Err(commit_err));
                            }
                        }
                    }
                }
            }
            Err(err) => {
                metrics.total_errors.fetch_add(1, Ordering::Relaxed);
                tracing::error!(
                    error = %err,
                    batch_count = pending.len(),
                    "coalesced ingestion commit failed (failing fast without split-DB replay)"
                );
                let commit_err = WriterCommitError::from(err);
                for queued in pending {
                    let QueuedBatch {
                        batch,
                        ack_tx,
                        _guard,
                        ..
                    } = queued;
                    drop(batch);
                    drop(_guard);
                    if let Some(ack_tx) = ack_tx {
                        let _ = ack_tx.send(Err(commit_err.clone()));
                    }
                }
            }
        }
    }

    if let Err(err) = storage.checkpoint_passive() {
        tracing::warn!(
            error = %err,
            "failed to run passive WAL checkpoint during writer thread shutdown"
        );
    }
}

/// Returns `true` strictly for pre-`core_tx.commit()` per-batch errors where
/// `Storage::ingest_batches_coalesced` guarantees zero committed mutations in either `core.db`
/// or `events.db`.
///
/// Split-DB atomicity boundary (`crates/ratata-storage/src/ingest.rs:438`): `core_tx.commit()`
/// commits daily rollup increments, persons, and groups BEFORE `events_tx` writes `event_dedup`
/// and `events`. Engine-level `StorageError::Sqlite`, `Io`, and `Internal` failures may occur
/// after `core_tx.commit()` and MUST NOT be replayed individually (replaying would re-execute
/// `core_tx` and permanently double-count daily rollups while amplifying load on a failing DB).
pub(crate) fn is_safe_to_isolate_after_coalesced_error(err: &StorageError) -> bool {
    match err {
        StorageError::InvalidInput(_)
        | StorageError::Codec(_)
        | StorageError::NotFound(_)
        | StorageError::Conflict(_)
        | StorageError::Json(_) => true,
        StorageError::Sqlite(_)
        | StorageError::Io(_)
        | StorageError::Internal(_)
        | StorageError::Stats(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratata_core::IngestEvent;
    use ratata_storage::{CreateProjectInput, EventsExplorerQuery, StorageConfig};
    use tempfile::TempDir;

    #[tokio::test]
    async fn coalesced_batch_error_isolates_innocent_concurrent_batches() {
        let tmp = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(tmp.path())).unwrap();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Coalesce Isolation".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                Utc::now(),
            )
            .unwrap();

        let writer = BatchWriterHandle::spawn(
            storage.clone(),
            BatchWriterConfig {
                max_queue_events: 100,
                max_queue_bytes: 1024 * 1024,
                max_batch_events: 100,
                // Long enough coalesce window so all 3 batches reliably group together in one flush.
                coalesce_window: Duration::from_millis(80),
                max_flush_interval: Duration::from_millis(200),
                channel_capacity: 64,
            },
        )
        .unwrap();

        let make_single = |ev_name: &str, did: &str| IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![IngestEvent {
                uuid: None,
                event: ev_name.to_owned(),
                distinct_id: did.to_owned(),
                timestamp: None,
                offset: None,
                sent_at: None,
                seq: None,
                properties: Default::default(),
                set: None,
                set_once: None,
            }],
        };

        let w1 = writer.clone();
        let w2 = writer.clone();
        let w3 = writer.clone();
        let pid = proj.id;

        let (r_good_1, r_bad, r_good_2) = tokio::join!(
            w1.enqueue_and_wait(pid, make_single("good_ev_1", "u1"), 64),
            // Non-existent project causes StorageError::NotFound during coalesced commit!
            w2.enqueue_and_wait(999_999, make_single("bad_ev", "u_bad"), 64),
            w3.enqueue_and_wait(pid, make_single("good_ev_2", "u2"), 64),
        );

        assert_eq!(r_good_1.expect("first good batch must succeed").accepted, 1);
        assert!(
            matches!(r_bad, Err(IngestEnqueueError::Storage(_))),
            "bad batch must fail cleanly, got {r_bad:?}"
        );
        assert_eq!(
            r_good_2.expect("second good batch must succeed").accepted,
            1
        );

        let snap = writer.metrics().snapshot();
        assert_eq!(snap.queue_depth_events, 0);
        assert_eq!(snap.queue_depth_bytes, 0);
        assert_eq!(snap.total_accepted, 2);
        assert_eq!(snap.total_errors, 1);
        assert_eq!(
            snap.total_flushes, 1,
            "all 3 batches should have coalesced into 1 flush and isolated cleanly"
        );

        let stored = storage
            .list_events(pid, &EventsExplorerQuery::default())
            .unwrap();
        assert_eq!(stored.items.len(), 2);

        writer.shutdown().await;
    }

    #[test]
    fn coalesced_isolation_predicate_never_replays_sqlite_or_engine_errors() {
        // Pre-`core_tx.commit()` per-batch validation errors ARE safe to isolate individually.
        assert!(is_safe_to_isolate_after_coalesced_error(
            &StorageError::InvalidInput("bad field".into())
        ));
        assert!(is_safe_to_isolate_after_coalesced_error(
            &StorageError::Codec("property payload exceeds limit".into())
        ));
        assert!(is_safe_to_isolate_after_coalesced_error(
            &StorageError::NotFound("project 999 not found".into())
        ));
        assert!(is_safe_to_isolate_after_coalesced_error(
            &StorageError::Conflict("duplicate".into())
        ));
        let json_err = serde_json::from_str::<serde_json::Value>("{").unwrap_err();
        assert!(is_safe_to_isolate_after_coalesced_error(
            &StorageError::Json(json_err)
        ));

        // Engine-level / potentially post-`core_tx.commit()` errors MUST NOT replay!
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join("core.db"), b"corrupt-not-sqlite-header").unwrap();
        let sqlite_err = Storage::open(StorageConfig::new(tmp.path())).unwrap_err();
        assert!(
            matches!(sqlite_err, StorageError::Sqlite(_)),
            "expected StorageError::Sqlite, got {sqlite_err:?}"
        );
        assert!(
            !is_safe_to_isolate_after_coalesced_error(&sqlite_err),
            "StorageError::Sqlite MUST NOT trigger coalesced batch replay (split-DB double-counting hazard)"
        );

        assert!(!is_safe_to_isolate_after_coalesced_error(
            &StorageError::Io(std::io::Error::other("disk full"))
        ));
        assert!(!is_safe_to_isolate_after_coalesced_error(
            &StorageError::Internal("internal invariant failure".into())
        ));
        assert!(!is_safe_to_isolate_after_coalesced_error(
            &StorageError::Stats(ratata_core::StatsError::EmptyVariants)
        ));
    }

    #[tokio::test]
    async fn try_reserve_bounds_concurrency_and_releases_permits_on_drop() {
        let tmp = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(tmp.path())).unwrap();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Reserve Test".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                Utc::now(),
            )
            .unwrap();

        let writer = BatchWriterHandle::spawn(
            storage.clone(),
            BatchWriterConfig {
                max_queue_events: 10,
                max_queue_bytes: 8 * 1024 * 1024,
                max_batch_events: 10,
                coalesce_window: Duration::from_millis(5),
                max_flush_interval: Duration::from_millis(50),
                channel_capacity: 16,
            },
        )
        .unwrap();

        // Reserve two 4 MiB slots -> 8 MiB total; third 4 MiB request immediately fails with 429 Backpressure!
        let r1 = writer.try_reserve(1, 4 * 1024 * 1024).unwrap();
        let r2 = writer.try_reserve(1, 4 * 1024 * 1024).unwrap();
        assert_eq!(
            writer.try_reserve(1, 4 * 1024 * 1024).unwrap_err(),
            IngestEnqueueError::Backpressure {
                retry_after_secs: 1
            }
        );
        let snap_full = writer.metrics().snapshot();
        assert_eq!(snap_full.queue_depth_events, 2);
        assert_eq!(snap_full.queue_depth_bytes, 8 * 1024 * 1024);

        // Dropping `r1` (simulating a Phase C 400 parse failure!) releases its 4 MiB + 1 event immediately.
        drop(r1);
        let snap_half = writer.metrics().snapshot();
        assert_eq!(snap_half.queue_depth_events, 1);
        assert_eq!(snap_half.queue_depth_bytes, 4 * 1024 * 1024);

        // `r2` commits cleanly via `enqueue_reserved_and_wait`, returning queue depth to 0!
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![IngestEvent {
                uuid: None,
                event: "reserved_ev".to_owned(),
                distinct_id: "u_res".to_owned(),
                timestamp: None,
                offset: None,
                sent_at: None,
                seq: None,
                properties: Default::default(),
                set: None,
                set_once: None,
            }],
        };
        let resp = writer
            .enqueue_reserved_and_wait(proj.id, batch, r2)
            .await
            .unwrap();
        assert_eq!(resp.accepted, 1);
        let snap_end = writer.metrics().snapshot();
        assert_eq!(snap_end.queue_depth_events, 0);
        assert_eq!(snap_end.queue_depth_bytes, 0);

        writer.shutdown().await;
    }

    #[tokio::test]
    async fn try_reserve_zero_events_enforces_byte_budget_and_byte_threshold_flushes_immediately() {
        let tmp = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(tmp.path())).unwrap();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Zero Event Byte Budget & Flush Threshold".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                Utc::now(),
            )
            .unwrap();

        let writer = BatchWriterHandle::spawn(
            storage.clone(),
            BatchWriterConfig {
                max_queue_events: 10,
                max_queue_bytes: 2 * 1024 * 1024,
                max_batch_events: 100,
                // Long coalesce window proves FLUSH_BYTE_THRESHOLD triggers immediate flush!
                coalesce_window: Duration::from_millis(500),
                max_flush_interval: Duration::from_millis(1000),
                channel_capacity: 16,
            },
        )
        .unwrap();

        assert_eq!(writer.max_queue_bytes(), 2 * 1024 * 1024);

        // 1. `try_reserve(0, 0)` succeeds without consuming permits.
        let r_zero = writer.try_reserve(0, 0).unwrap();
        assert_eq!(writer.metrics().snapshot().queue_depth_bytes, 0);
        drop(r_zero);

        // 2. `try_reserve(0, 1_500_000)` acquires byte permits (`0` event permits) and saturates
        //    with `429 Backpressure` when another 1_000_000 bytes are requested!
        let r_empty_big = writer.try_reserve(0, 1_500_000).unwrap();
        let snap = writer.metrics().snapshot();
        assert_eq!(snap.queue_depth_events, 0);
        assert_eq!(snap.queue_depth_bytes, 1_500_000);
        assert_eq!(
            writer.try_reserve(0, 1_000_000).unwrap_err(),
            IngestEnqueueError::Backpressure {
                retry_after_secs: 1
            }
        );

        // Passing the reservation to `enqueue_reserved_and_wait` with an empty batch drops it cleanly!
        let empty_batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: Vec::new(),
        };
        let resp = writer
            .enqueue_reserved_and_wait(proj.id, empty_batch, r_empty_big)
            .await
            .unwrap();
        assert_eq!(resp.accepted, 0);
        assert_eq!(writer.metrics().snapshot().queue_depth_bytes, 0);
        assert_eq!(writer.metrics().snapshot().queue_depth_events, 0);

        // Dropping `try_reserve(0, 1024)` directly also releases 100% of byte permits!
        let r_drop = writer.try_reserve(0, 1024).unwrap();
        assert_eq!(writer.metrics().snapshot().queue_depth_bytes, 1024);
        drop(r_drop);
        assert_eq!(writer.metrics().snapshot().queue_depth_bytes, 0);

        // 3. Single batch >= `FLUSH_BYTE_THRESHOLD` (1 MiB) flushes immediately without waiting 500ms!
        let large_batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![IngestEvent {
                uuid: None,
                event: "big_ev".to_owned(),
                distinct_id: "u_big".to_owned(),
                timestamp: None,
                offset: None,
                sent_at: None,
                seq: None,
                properties: Default::default(),
                set: None,
                set_once: None,
            }],
        };
        let started = Instant::now();
        let large_resp = writer
            .enqueue_and_wait(proj.id, large_batch, FLUSH_BYTE_THRESHOLD)
            .await
            .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(large_resp.accepted, 1);
        assert!(
            elapsed < Duration::from_millis(250),
            "expected immediate flush at FLUSH_BYTE_THRESHOLD, waited {elapsed:?}"
        );
        assert_eq!(writer.metrics().snapshot().queue_depth_bytes, 0);
        assert_eq!(writer.metrics().snapshot().total_flushes, 1);

        writer.shutdown().await;
    }
}
