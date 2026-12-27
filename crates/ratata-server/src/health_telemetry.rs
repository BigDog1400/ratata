//! Live Server Health, Resource, Query Latency Ring & Projected Monthly Cost Telemetry
//! (`Feature #20`).
//!
//! Directly reuses `ratata_mcp::{ServerHealthSnapshot, McpHealthProvider, sample_process_memory,
//! dir_size_bytes, compute_projected_monthly_cost}` so `GET /api/admin/health` and the MCP
//! `get_server_health` tool expose 100% identical schemas and live metrics.

use crate::error::ApiError;
use crate::ingest_writer::BatchWriterHandle;
use crate::state::AppState;
use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use chrono::Utc;
use ratata_mcp::{
    compute_projected_monthly_cost, dir_size_bytes, sample_process_memory, DiskTelemetry,
    IngestTelemetry, McpHealthProvider, ObjectStorageTelemetry, QueryLatencySnapshot,
    ServerHealthSnapshot, QUERY_LATENCY_SLA_MS,
};
use ratata_s3::DynBlobStore;
use ratata_storage::{percentile_r7, Storage};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use sysinfo::System;

/// Fixed sample capacity of [`QueryLatencyRing`] (`1,024 × 8 B = 8 KiB` static heap footprint).
pub const QUERY_LATENCY_RING_CAP: usize = 1_024;

/// Dashboard query latency SLA in microseconds (`300 ms`).
const QUERY_LATENCY_SLA_US: u64 = 300_000;

struct RingInner {
    buf: Box<[u64; QUERY_LATENCY_RING_CAP]>,
    write_idx: usize,
    len: usize,
    total_queries: u64,
    over_sla_count: u64,
}

/// Zero-allocation bounded 1,024-sample query latency ring buffer computing exact R-7 percentiles.
#[derive(Clone)]
pub struct QueryLatencyRing {
    inner: Arc<Mutex<RingInner>>,
}

impl Default for QueryLatencyRing {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for QueryLatencyRing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let snap = self.snapshot();
        f.debug_struct("QueryLatencyRing")
            .field("sample_count", &snap.sample_count)
            .field("total_queries", &snap.total_queries)
            .field("p95_ms", &snap.p95_ms)
            .finish()
    }
}

impl QueryLatencyRing {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(RingInner {
                buf: Box::new([0u64; QUERY_LATENCY_RING_CAP]),
                write_idx: 0,
                len: 0,
                total_queries: 0,
                over_sla_count: 0,
            })),
        }
    }

    /// Records a single query execution duration in microseconds (O(1), zero heap allocations).
    pub fn record_us(&self, elapsed_us: u64) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        let idx = guard.write_idx;
        guard.buf[idx] = elapsed_us;
        guard.write_idx = (idx + 1) % QUERY_LATENCY_RING_CAP;
        if guard.len < QUERY_LATENCY_RING_CAP {
            guard.len += 1;
        }
        guard.total_queries = guard.total_queries.saturating_add(1);
        if elapsed_us > QUERY_LATENCY_SLA_US {
            guard.over_sla_count = guard.over_sla_count.saturating_add(1);
        }
    }

    /// Computes a consistent R-7 latency percentile snapshot (`p50`/`p95`/`p99`/`max`/`mean` in ms).
    pub fn snapshot(&self) -> QueryLatencySnapshot {
        let (mut samples_us, total_queries, over_sla_count) = {
            let Ok(guard) = self.inner.lock() else {
                return QueryLatencySnapshot::default();
            };
            let mut copy = Vec::with_capacity(guard.len);
            copy.extend_from_slice(&guard.buf[..guard.len]);
            (copy, guard.total_queries, guard.over_sla_count)
        };

        if samples_us.is_empty() {
            return QueryLatencySnapshot {
                sample_count: 0,
                total_queries,
                over_sla_count,
                sla_ms: QUERY_LATENCY_SLA_MS,
                p50_ms: 0.0,
                p95_ms: 0.0,
                p99_ms: 0.0,
                max_ms: 0.0,
                mean_ms: 0.0,
            };
        }

        samples_us.sort_unstable();
        let sum_us: u128 = samples_us.iter().map(|&v| u128::from(v)).sum();
        let mean_ms = round2((sum_us as f64 / samples_us.len() as f64) / 1000.0);
        let max_ms = round2((*samples_us.last().unwrap_or(&0) as f64) / 1000.0);

        let sorted_ms: Vec<f64> = samples_us.iter().map(|&u| (u as f64) / 1000.0).collect();
        let p50_ms = round2(percentile_r7(&sorted_ms, 0.50).unwrap_or(0.0));
        let p95_ms = round2(percentile_r7(&sorted_ms, 0.95).unwrap_or(0.0));
        let p99_ms = round2(percentile_r7(&sorted_ms, 0.99).unwrap_or(0.0));

        QueryLatencySnapshot {
            sample_count: samples_us.len(),
            total_queries,
            over_sla_count,
            sla_ms: QUERY_LATENCY_SLA_MS,
            p50_ms,
            p95_ms,
            p99_ms,
            max_ms,
            mean_ms,
        }
    }
}

/// Returns `true` iff an admin route path should be recorded into [`QueryLatencyRing`].
///
/// Explicitly EXCLUDES `/backups*`, `/warehouse/.../sync`, and `/health` so multi-second S3
/// backups, external PG syncs, and health polling never pollute the `< 300 ms` query latency SLA!
pub fn is_tracked_query_path(path: &str) -> bool {
    let trimmed = path.trim_end_matches('/');
    if trimmed.contains("/backups")
        || trimmed == "/health"
        || trimmed == "/api/admin/health"
        || trimmed.ends_with("/health")
        || (trimmed.contains("/warehouse/") && trimmed.ends_with("/sync"))
    {
        return false;
    }

    trimmed.contains("/analytics/")
        || trimmed.ends_with("/funnels")
        || trimmed.ends_with("/retention")
        || trimmed.ends_with("/events")
        || trimmed.contains("/persons")
        || trimmed.ends_with("/groups")
        || trimmed.ends_with("/results")
        || trimmed.contains("/sql/")
        || trimmed.contains("/replays")
}

/// Path-filtered Axum middleware mounted inside `admin_router` recording query latency in
/// microseconds into [`HealthTelemetry::query_latency`].
pub async fn record_admin_query_latency(
    State(state): State<AppState>,
    req: Request,
    next: Next,
) -> Response {
    let tracked = is_tracked_query_path(req.uri().path());
    if !tracked {
        return next.run(req).await;
    }
    let started = Instant::now();
    let resp = next.run(req).await;
    let elapsed_us = u64::try_from(started.elapsed().as_micros()).unwrap_or(u64::MAX);
    state.health.query_latency().record_us(elapsed_us);
    resp
}

/// Live server health, resource, latency, outbound HTTP egress, and cost telemetry collector.
#[derive(Clone)]
pub struct HealthTelemetry {
    started_at: Instant,
    region: String,
    volume_size_gb: u64,
    sys: Arc<Mutex<Option<System>>>,
    peak_rss_bytes: Arc<AtomicU64>,
    query_latency: QueryLatencyRing,
    http_egress_bytes: Arc<AtomicU64>,
}

impl std::fmt::Debug for HealthTelemetry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HealthTelemetry")
            .field("region", &self.region)
            .field("volume_size_gb", &self.volume_size_gb)
            .field("uptime_secs", &self.started_at.elapsed().as_secs())
            .field(
                "http_egress_bytes",
                &self.http_egress_bytes.load(Ordering::Relaxed),
            )
            .field("query_latency", &self.query_latency)
            .finish()
    }
}

impl HealthTelemetry {
    /// Initializes a live [`HealthTelemetry`] tracker using targeted single-PID `System::new()`
    /// (NEVER `System::new_all()`).
    pub fn new(region: String, volume_size_gb: u64) -> Self {
        Self {
            started_at: Instant::now(),
            region,
            volume_size_gb: volume_size_gb.max(1),
            sys: Arc::new(Mutex::new(System::new().ok())),
            peak_rss_bytes: Arc::new(AtomicU64::new(0)),
            query_latency: QueryLatencyRing::new(),
            http_egress_bytes: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn query_latency(&self) -> &QueryLatencyRing {
        &self.query_latency
    }

    pub fn http_egress_counter(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.http_egress_bytes)
    }

    pub fn add_http_egress_bytes(&self, bytes: u64) {
        if bytes > 0 {
            self.http_egress_bytes.fetch_add(bytes, Ordering::Relaxed);
        }
    }

    /// Collects a full live [`ServerHealthSnapshot`] running all filesystem/SQLite/procfs work
    /// strictly inside `tokio::task::spawn_blocking`.
    pub async fn collect_snapshot(
        &self,
        storage: Storage,
        blob_store: DynBlobStore,
        batch_writer: BatchWriterHandle,
    ) -> Result<ServerHealthSnapshot, ApiError> {
        let telemetry = self.clone();
        tokio::task::spawn_blocking(move || {
            telemetry.collect_snapshot_blocking(&storage, &blob_store, &batch_writer)
        })
        .await?
    }

    fn collect_snapshot_blocking(
        &self,
        storage: &Storage,
        blob_store: &DynBlobStore,
        batch_writer: &BatchWriterHandle,
    ) -> Result<ServerHealthSnapshot, ApiError> {
        let now = Utc::now();
        let uptime_secs = self.started_at.elapsed().as_secs();

        // 1. Live process RSS & kernel VmHWM (with targeted single-PID sysinfo fallback).
        let memory = sample_process_memory(&self.sys, &self.peak_rss_bytes);

        // 2. Live SQLite + WAL/SHM + replay staging + tmp disk footprint.
        let db_sizes = storage.db_file_sizes()?;
        let data_dir = storage.data_dir();
        let replay_staging_bytes = dir_size_bytes(&data_dir.join("replay_staging"));
        let tmp_bytes = dir_size_bytes(&data_dir.join("tmp"));
        let total_disk_bytes = db_sizes
            .total_bytes
            .saturating_add(replay_staging_bytes)
            .saturating_add(tmp_bytes);
        let budget_bytes = self.volume_size_gb.saturating_mul(1_000_000_000);
        let used_pct = round2(((total_disk_bytes as f64) / (budget_bytes.max(1) as f64)) * 100.0);

        let disk = DiskTelemetry {
            core_db_bytes: db_sizes.core_db_bytes,
            core_wal_bytes: db_sizes.core_wal_bytes,
            core_shm_bytes: db_sizes.core_shm_bytes,
            events_db_bytes: db_sizes.events_db_bytes,
            events_wal_bytes: db_sizes.events_wal_bytes,
            events_shm_bytes: db_sizes.events_shm_bytes,
            wal_bytes: db_sizes
                .core_wal_bytes
                .saturating_add(db_sizes.events_wal_bytes),
            sqlite_total_bytes: db_sizes.total_bytes,
            replay_staging_bytes,
            tmp_bytes,
            total_bytes: total_disk_bytes,
            budget_bytes,
            used_pct,
        };

        // 3. Live ingestion throughput & batch-writer queue telemetry.
        let m = batch_writer.metrics().snapshot();
        let (rate_10s, rate_1m) = batch_writer.metrics().rate_snapshot();
        let bw_cfg = batch_writer.config();
        let ingest = IngestTelemetry {
            events_per_sec: rate_10s,
            events_per_sec_10s: rate_10s,
            events_per_sec_1m: rate_1m,
            queue_depth: m.queue_depth_events as u64,
            queue_depth_events: m.queue_depth_events as u64,
            queue_depth_bytes: m.queue_depth_bytes as u64,
            max_queue_events: bw_cfg.max_queue_events as u64,
            max_queue_bytes: bw_cfg.max_queue_bytes as u64,
            total_accepted: m.total_accepted,
            total_deduplicated: m.total_deduplicated,
            total_rejected_backpressure: m.total_rejected_backpressure,
            total_flushes: m.total_flushes,
            total_errors: m.total_errors,
        };

        // 4. Query latency ring buffer snapshot.
        let query_latency = self.query_latency.snapshot();

        // 5. Object storage counters & estimated active storage footprint.
        let blob_metrics = blob_store.metrics();
        let estimated_storage_bytes =
            storage.estimate_object_storage_bytes(now.timestamp_millis())?;
        let bucket = {
            let b = blob_store.bucket_name().trim();
            if b.is_empty() {
                None
            } else {
                Some(b.to_owned())
            }
        };
        let object_storage = ObjectStorageTelemetry {
            backend: blob_store.backend_kind().as_str().to_owned(),
            bucket,
            put_count: blob_metrics.put_requests,
            list_count: blob_metrics.list_requests,
            get_count: blob_metrics.get_requests,
            head_count: blob_metrics.head_requests,
            delete_count: blob_metrics.delete_requests,
            multipart_requests: blob_metrics.multipart_requests,
            bytes_uploaded: blob_metrics.bytes_uploaded,
            bytes_downloaded: blob_metrics.bytes_downloaded,
            estimated_storage_bytes,
            storage_bytes: estimated_storage_bytes,
        };

        // 6. Backup health summary.
        let backups = storage.backup_health_summary()?;

        // 7. Projected 30-day Fly.io + Tigris monthly USD cost (Dec 2026 rates).
        let outbound_egress_bytes = self
            .http_egress_bytes
            .load(Ordering::Relaxed)
            .saturating_add(blob_metrics.bytes_uploaded);
        // `ratata-s3`'s `upload_part` increments BOTH `put_requests` and `multipart_requests`,
        // while `create_multipart_upload` / `complete_multipart_upload` increment only
        // `multipart_requests`. Taking `max(put_requests, multipart_requests)` avoids
        // double-counting every uploaded part while keeping multipart-only counts accurate.
        let class_a_ops = blob_metrics
            .put_requests
            .max(blob_metrics.multipart_requests)
            .saturating_add(blob_metrics.list_requests)
            .saturating_add(blob_metrics.lifecycle_requests);
        let class_b_ops = blob_metrics
            .get_requests
            .saturating_add(blob_metrics.head_requests);
        let cost = compute_projected_monthly_cost(
            &self.region,
            self.volume_size_gb,
            uptime_secs,
            outbound_egress_bytes,
            estimated_storage_bytes,
            class_a_ops,
            class_b_ops,
        );

        Ok(ServerHealthSnapshot {
            status: "ok".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            uptime_secs,
            timestamp: now,
            memory,
            disk,
            ingest,
            query_latency,
            object_storage,
            backups,
            cost,
        })
    }
}

/// Bridge exposing [`HealthTelemetry`] as a [`ratata_mcp::McpHealthProvider`] so MCP's
/// `get_server_health` tool and `GET /api/admin/health` share 100% identical live data.
#[derive(Clone)]
pub struct LiveMcpHealthProvider {
    storage: Storage,
    blob_store: DynBlobStore,
    batch_writer: BatchWriterHandle,
    health: HealthTelemetry,
}

impl LiveMcpHealthProvider {
    pub fn new(
        storage: Storage,
        blob_store: DynBlobStore,
        batch_writer: BatchWriterHandle,
        health: HealthTelemetry,
    ) -> Self {
        Self {
            storage,
            blob_store,
            batch_writer,
            health,
        }
    }
}

impl McpHealthProvider for LiveMcpHealthProvider {
    fn health_snapshot<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<serde_json::Value, String>> + Send + 'a>> {
        let storage = self.storage.clone();
        let blob_store = Arc::clone(&self.blob_store);
        let batch_writer = self.batch_writer.clone();
        let health = self.health.clone();
        Box::pin(async move {
            let snap = health
                .collect_snapshot(storage, blob_store, batch_writer)
                .await
                .map_err(|e| format!("failed to collect server health snapshot: {e:?}"))?;
            serde_json::to_value(snap)
                .map_err(|e| format!("failed to serialize server health snapshot: {e}"))
        })
    }
}

#[inline]
fn round2(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        return 0.0;
    }
    (v * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_latency_ring_computes_exact_r7_percentiles_and_wraps() {
        let ring = QueryLatencyRing::new();
        let empty = ring.snapshot();
        assert_eq!(empty.sample_count, 0);
        assert_eq!(empty.p50_ms, 0.0);
        assert_eq!(empty.p95_ms, 0.0);
        assert_eq!(empty.p99_ms, 0.0);

        for i in 1..=100u64 {
            ring.record_us(i * 1_000); // 1.0 ms .. 100.0 ms
        }
        let s = ring.snapshot();
        assert_eq!(s.sample_count, 100);
        assert_eq!(s.total_queries, 100);
        assert_eq!(s.over_sla_count, 0);
        assert_eq!(s.p50_ms, 50.5);
        assert_eq!(s.p95_ms, 95.05);
        assert_eq!(s.p99_ms, 99.01);
        assert_eq!(s.max_ms, 100.0);
        assert_eq!(s.mean_ms, 50.5);

        // Wrap past capacity (1,024) and verify SLA breach counting.
        for _ in 0..1_200 {
            ring.record_us(400_000); // 400 ms > 300 ms SLA
        }
        let wrapped = ring.snapshot();
        assert_eq!(wrapped.sample_count, QUERY_LATENCY_RING_CAP);
        assert_eq!(wrapped.total_queries, 1_300);
        assert_eq!(wrapped.over_sla_count, 1_200);
        assert_eq!(wrapped.p50_ms, 400.0);
    }

    #[test]
    fn tracked_query_path_filter_excludes_backups_sync_and_health() {
        assert!(is_tracked_query_path("/projects/1/analytics/overview"));
        assert!(is_tracked_query_path("/projects/1/analytics/trends"));
        assert!(is_tracked_query_path("/projects/1/funnels"));
        assert!(is_tracked_query_path("/projects/1/retention"));
        assert!(is_tracked_query_path("/projects/1/events"));
        assert!(is_tracked_query_path("/projects/1/persons"));
        assert!(is_tracked_query_path("/projects/1/persons/42"));
        assert!(is_tracked_query_path("/projects/1/groups"));
        assert!(is_tracked_query_path("/projects/1/experiments/5/results"));
        assert!(is_tracked_query_path("/projects/1/sql/query"));
        assert!(is_tracked_query_path("/projects/1/sql/schema"));
        assert!(is_tracked_query_path("/projects/1/replays"));
        assert!(is_tracked_query_path("/projects/1/replays/abc/meta"));

        // Strictly excluded!
        assert!(!is_tracked_query_path("/backups"));
        assert!(!is_tracked_query_path("/backups/run"));
        assert!(!is_tracked_query_path("/api/admin/backups/run"));
        assert!(!is_tracked_query_path(
            "/projects/1/warehouse/sources/3/sync"
        ));
        assert!(!is_tracked_query_path("/health"));
        assert!(!is_tracked_query_path("/api/admin/health"));
        assert!(!is_tracked_query_path("/projects"));
    }
}
