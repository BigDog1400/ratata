//! Shared server health telemetry, Linux `/proc/self/status` + targeted `sysinfo` memory
//! sampling, Fly.io + Tigris monthly cost projection, and [`StandaloneHealthProvider`].
//!
//! All telemetry structs, pricing constants, and helpers in this module are directly reusable
//! by `ratata-server`'s `GET /api/admin/health` endpoint and its `McpHealthProvider` bridge.

use chrono::{DateTime, Utc};
use ratata_storage::{BackupHealthSummary, Storage};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

// ============================================================================
// Dec 2026 Fly.io + Tigris Pricing & Resource SLA Constants
// ============================================================================

/// Fly.io `shared-cpu-1x` (256 MB RAM) 30-day base cost in US regions (`iad`, `ewr`, etc.).
pub const FLY_MACHINE_USD_US_30D: f64 = 2.19;
/// Fly.io `shared-cpu-1x` (256 MB RAM) 30-day base cost in EU regions (`fra`, `ams`, etc.).
pub const FLY_MACHINE_USD_EU_30D: f64 = 2.53;
/// Fly.io persistent NVMe volume rate (`$0.15 / GB / month`; `5 GB = $0.75/mo`).
pub const FLY_VOLUME_USD_PER_GB: f64 = 0.15;
/// Fly.io NA/EU outbound bandwidth rate (`$0.02 / GB`).
pub const FLY_EGRESS_USD_PER_GB: f64 = 0.02;
/// Tigris object storage rate above free tier (`$0.02 / GB / month`).
pub const TIGRIS_STORAGE_USD_PER_GB: f64 = 0.02;
/// Tigris monthly free storage allowance (`5 GB`).
pub const TIGRIS_FREE_STORAGE_GB: f64 = 5.0;
/// Tigris Class A operations (PUT / LIST) rate above free tier (`$0.005 / 1,000 ops`).
pub const TIGRIS_CLASS_A_USD_PER_1K: f64 = 0.005;
/// Tigris monthly free Class A operations allowance (`10,000 / month`).
pub const TIGRIS_FREE_CLASS_A_PER_MO: f64 = 10_000.0;
/// Tigris Class B operations (GET / HEAD) rate above free tier (`$0.0005 / 1,000 ops`).
pub const TIGRIS_CLASS_B_USD_PER_1K: f64 = 0.0005;
/// Tigris monthly free Class B operations allowance (`100,000 / month`).
pub const TIGRIS_FREE_CLASS_B_PER_MO: f64 = 100_000.0;
/// Total monthly budget ceiling (`< $5.00 / month`).
pub const MONTHLY_BUDGET_USD: f64 = 5.00;
/// Minimum extrapolation window (`24h = 86,400 s`, capping daily-to-monthly multiplier at `30x`)
/// so a newly booted server handling a burst does not report false multi-hundred-dollar spikes.
pub const MIN_COST_EXTRAPOLATION_SECS: f64 = 86_400.0;
/// Standard 30-day billing month in seconds (`2,592,000 s`).
pub const MONTH_SECS: f64 = 30.0 * 86_400.0;
/// Operational RSS target under load (`150 MiB`).
pub const MEMORY_TARGET_BYTES: u64 = 150 * 1024 * 1024;
/// Container RAM ceiling (`256 MiB`).
pub const MEMORY_LIMIT_BYTES: u64 = 256 * 1024 * 1024;
/// Dashboard analytics query P95 SLA (`300 ms`).
pub const QUERY_LATENCY_SLA_MS: f64 = 300.0;

const DEFAULT_FLY_REGION: &str = "iad";
const DEFAULT_VOLUME_SIZE_GB: u64 = 5;
const MAX_DIR_WALK_DEPTH: usize = 16;
const MAX_DIR_WALK_ENTRIES: usize = 100_000;

// ============================================================================
// Health Provider Trait & Telemetry Data Structures
// ============================================================================

/// Async provider supplying the JSON health/resource/cost telemetry payload returned by the
/// MCP `get_server_health` tool.
pub trait McpHealthProvider: Send + Sync {
    fn health_snapshot<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<serde_json::Value, String>> + Send + 'a>>;
}

/// Process memory telemetry compared against the 150 MiB operational target and 256 MiB RAM limit.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MemoryTelemetry {
    pub rss_bytes: u64,
    pub peak_rss_bytes: u64,
    pub target_bytes: u64,
    pub limit_bytes: u64,
    pub rss_mb: f64,
    pub peak_rss_mb: f64,
    pub utilization_pct: f64,
    pub within_target: bool,
}

/// SQLite + WAL/SHM + staging + temp disk utilization compared against the Fly volume budget.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiskTelemetry {
    pub core_db_bytes: u64,
    pub core_wal_bytes: u64,
    pub core_shm_bytes: u64,
    pub events_db_bytes: u64,
    pub events_wal_bytes: u64,
    pub events_shm_bytes: u64,
    #[serde(default)]
    pub wal_bytes: u64,
    pub sqlite_total_bytes: u64,
    pub replay_staging_bytes: u64,
    pub tmp_bytes: u64,
    pub total_bytes: u64,
    pub budget_bytes: u64,
    pub used_pct: f64,
}

/// Event ingestion throughput and bounded batch-writer queue telemetry.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IngestTelemetry {
    pub events_per_sec: f64,
    pub events_per_sec_10s: f64,
    pub events_per_sec_1m: f64,
    #[serde(default)]
    pub queue_depth: u64,
    pub queue_depth_events: u64,
    pub queue_depth_bytes: u64,
    pub max_queue_events: u64,
    pub max_queue_bytes: u64,
    pub total_accepted: u64,
    pub total_deduplicated: u64,
    pub total_rejected_backpressure: u64,
    pub total_flushes: u64,
    pub total_errors: u64,
}

/// Bounded ring-buffer snapshot of analytics/dashboard query latencies against the 300 ms SLA.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct QueryLatencySnapshot {
    pub sample_count: usize,
    pub total_queries: u64,
    pub over_sla_count: u64,
    pub sla_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
    pub mean_ms: f64,
}

impl Default for QueryLatencySnapshot {
    fn default() -> Self {
        Self {
            sample_count: 0,
            total_queries: 0,
            over_sla_count: 0,
            sla_ms: QUERY_LATENCY_SLA_MS,
            p50_ms: 0.0,
            p95_ms: 0.0,
            p99_ms: 0.0,
            max_ms: 0.0,
            mean_ms: 0.0,
        }
    }
}

/// Object-storage (Tigris / S3 / local FS / standalone) operation counters and footprint estimate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObjectStorageTelemetry {
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bucket: Option<String>,
    pub put_count: u64,
    pub list_count: u64,
    pub get_count: u64,
    pub head_count: u64,
    pub delete_count: u64,
    pub multipart_requests: u64,
    pub bytes_uploaded: u64,
    pub bytes_downloaded: u64,
    pub estimated_storage_bytes: u64,
    #[serde(default)]
    pub storage_bytes: u64,
}

/// Projected 30-day Fly.io + Tigris monthly USD cost breakdown compared against the $5.00 budget.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CostProjection {
    pub region: String,
    pub budget_usd: f64,
    pub within_budget: bool,
    pub extrapolation_window_secs: u64,
    pub fly_machine_usd: f64,
    pub fly_volume_usd: f64,
    pub fly_egress_usd: f64,
    pub tigris_storage_usd: f64,
    pub tigris_class_a_usd: f64,
    pub tigris_class_b_usd: f64,
    pub projected_monthly_usd: f64,
}

/// Complete server health, resource, backup, and cost snapshot shared by `GET /api/admin/health`
/// and MCP `get_server_health`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ServerHealthSnapshot {
    pub status: String,
    pub version: String,
    pub uptime_secs: u64,
    pub timestamp: DateTime<Utc>,
    pub memory: MemoryTelemetry,
    pub disk: DiskTelemetry,
    pub ingest: IngestTelemetry,
    pub query_latency: QueryLatencySnapshot,
    pub object_storage: ObjectStorageTelemetry,
    pub backups: BackupHealthSummary,
    pub cost: CostProjection,
}

// ============================================================================
// Cost Formula (Dec 2026 Fly.io + Tigris Rates)
// ============================================================================

#[inline]
fn round4_finite(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        return 0.0;
    }
    let scaled = v * 10_000.0;
    if scaled.is_finite() {
        scaled.round() / 10_000.0
    } else {
        v.round()
    }
}

#[inline]
fn round2_finite(v: f64) -> f64 {
    if !v.is_finite() || v <= 0.0 {
        return 0.0;
    }
    let scaled = v * 100.0;
    if scaled.is_finite() {
        scaled.round() / 100.0
    } else {
        v.round()
    }
}

/// Computes projected 30-day monthly Fly.io + Tigris USD cost using verified Dec 2026 rates.
///
/// Guarantees strictly finite, non-NaN, non-negative values even for extreme inputs (`0`, `u64::MAX`).
pub fn compute_projected_monthly_cost(
    region: &str,
    volume_size_gb: u64,
    uptime_secs: u64,
    outbound_egress_bytes: u64,
    estimated_storage_bytes: u64,
    class_a_ops: u64,
    class_b_ops: u64,
) -> CostProjection {
    let trimmed_region = region.trim();
    let effective_region = if trimmed_region.is_empty() {
        DEFAULT_FLY_REGION
    } else {
        trimmed_region
    };

    let min_window_u64 = MIN_COST_EXTRAPOLATION_SECS as u64;
    let extrapolation_window_secs = uptime_secs.max(min_window_u64);
    let effective_window_secs = extrapolation_window_secs as f64;
    let month_scale = MONTH_SECS / effective_window_secs;

    let is_eu = matches!(
        effective_region.to_ascii_lowercase().as_str(),
        "fra" | "ams" | "cdg" | "lhr" | "mad" | "arn" | "otp" | "waw"
    );
    let fly_machine_usd = if is_eu {
        FLY_MACHINE_USD_EU_30D
    } else {
        FLY_MACHINE_USD_US_30D
    };
    let fly_volume_usd = round4_finite((volume_size_gb as f64) * FLY_VOLUME_USD_PER_GB);

    let projected_egress_gb = ((outbound_egress_bytes as f64) / 1_000_000_000.0) * month_scale;
    let fly_egress_usd = round4_finite(projected_egress_gb * FLY_EGRESS_USD_PER_GB);

    let storage_gb = (estimated_storage_bytes as f64) / 1_000_000_000.0;
    let tigris_storage_usd =
        round4_finite((storage_gb - TIGRIS_FREE_STORAGE_GB).max(0.0) * TIGRIS_STORAGE_USD_PER_GB);

    let projected_class_a = (class_a_ops as f64) * month_scale;
    let tigris_class_a_usd = round4_finite(
        ((projected_class_a - TIGRIS_FREE_CLASS_A_PER_MO).max(0.0) / 1_000.0)
            * TIGRIS_CLASS_A_USD_PER_1K,
    );

    let projected_class_b = (class_b_ops as f64) * month_scale;
    let tigris_class_b_usd = round4_finite(
        ((projected_class_b - TIGRIS_FREE_CLASS_B_PER_MO).max(0.0) / 1_000.0)
            * TIGRIS_CLASS_B_USD_PER_1K,
    );

    let projected_monthly_usd = round4_finite(
        fly_machine_usd
            + fly_volume_usd
            + fly_egress_usd
            + tigris_storage_usd
            + tigris_class_a_usd
            + tigris_class_b_usd,
    );

    CostProjection {
        region: effective_region.to_owned(),
        budget_usd: MONTHLY_BUDGET_USD,
        within_budget: projected_monthly_usd.is_finite()
            && projected_monthly_usd < MONTHLY_BUDGET_USD,
        extrapolation_window_secs,
        fly_machine_usd,
        fly_volume_usd,
        fly_egress_usd,
        tigris_storage_usd,
        tigris_class_a_usd,
        tigris_class_b_usd,
        projected_monthly_usd,
    }
}

// ============================================================================
// Memory & Directory Size Sampling Helpers
// ============================================================================

/// Parsed Linux `/proc/self/status` memory readings in exact bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcStatusMemory {
    pub vm_rss_bytes: Option<u64>,
    pub vm_hwm_bytes: Option<u64>,
}

/// Parses Linux `/proc/self/status` text for `VmRSS:` and `VmHWM:` fields into exact bytes.
pub fn parse_proc_status_memory(contents: &str) -> ProcStatusMemory {
    let mut out = ProcStatusMemory::default();
    for line in contents.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            out.vm_rss_bytes = parse_proc_mem_value_bytes(rest);
        } else if let Some(rest) = line.strip_prefix("VmHWM:") {
            out.vm_hwm_bytes = parse_proc_mem_value_bytes(rest);
        }
    }
    out
}

fn parse_proc_mem_value_bytes(raw: &str) -> Option<u64> {
    let mut parts = raw.split_whitespace();
    let num: u64 = parts.next()?.parse().ok()?;
    let unit = parts.next().unwrap_or("kB");
    let mult: u64 = match unit {
        "B" | "b" => 1,
        "kB" | "KB" | "KiB" => 1024,
        "mB" | "MB" | "MiB" => 1024 * 1024,
        "gB" | "GB" | "GiB" => 1024 * 1024 * 1024,
        _ => 1024,
    };
    num.checked_mul(mult)
}

/// Reads `/proc/self/status` on Linux and extracts `VmRSS` and kernel-exact `VmHWM`.
pub fn read_proc_self_status_memory() -> Option<ProcStatusMemory> {
    let contents = std::fs::read_to_string("/proc/self/status").ok()?;
    let parsed = parse_proc_status_memory(&contents);
    if parsed.vm_rss_bytes.is_some() || parsed.vm_hwm_bytes.is_some() {
        Some(parsed)
    } else {
        None
    }
}

/// Samples current process RSS and peak RSS using Linux `/proc/self/status` (`VmRSS`/`VmHWM`)
/// with targeted single-PID `sysinfo` fallback (`ProcessesToUpdate::Some(&[my_pid])`,
/// `ProcessRefreshKind::nothing().with_memory()` — NEVER `System::new_all()`).
pub fn sample_process_memory(
    sys: &Mutex<Option<System>>,
    tracked_peak_rss: &AtomicU64,
) -> MemoryTelemetry {
    let proc_mem = read_proc_self_status_memory();

    let sysinfo_rss_bytes = if proc_mem.and_then(|m| m.vm_rss_bytes).is_some() {
        None
    } else {
        let my_pid = Pid::from_u32(std::process::id());
        if let Ok(mut guard) = sys.lock() {
            if let Some(ref mut s) = *guard {
                s.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&[my_pid]),
                    true,
                    ProcessRefreshKind::nothing().with_memory(),
                );
                s.process(my_pid).map(|p| p.memory())
            } else {
                None
            }
        } else {
            None
        }
    };

    let rss_bytes = proc_mem
        .and_then(|m| m.vm_rss_bytes)
        .or(sysinfo_rss_bytes)
        .unwrap_or(0);
    let prev_peak = tracked_peak_rss.fetch_max(rss_bytes, Ordering::Relaxed);
    let tracked_peak = prev_peak.max(rss_bytes);
    let peak_rss_bytes = proc_mem
        .and_then(|m| m.vm_hwm_bytes)
        .map(|hwm| hwm.max(tracked_peak))
        .unwrap_or(tracked_peak);

    let rss_mb = round2_finite((rss_bytes as f64) / (1024.0 * 1024.0));
    let peak_rss_mb = round2_finite((peak_rss_bytes as f64) / (1024.0 * 1024.0));
    let utilization_pct = round2_finite(((rss_bytes as f64) / (MEMORY_LIMIT_BYTES as f64)) * 100.0);

    MemoryTelemetry {
        rss_bytes,
        peak_rss_bytes,
        target_bytes: MEMORY_TARGET_BYTES,
        limit_bytes: MEMORY_LIMIT_BYTES,
        rss_mb,
        peak_rss_mb,
        utilization_pct,
        within_target: rss_bytes <= MEMORY_TARGET_BYTES,
    }
}

/// Computes total regular-file bytes inside `path` using an iterative, symlink-safe,
/// depth-bounded walk (`0` if `path` does not exist or is unreadable).
pub fn dir_size_bytes(path: &Path) -> u64 {
    let Ok(root_meta) = std::fs::symlink_metadata(path) else {
        return 0;
    };
    if root_meta.file_type().is_symlink() {
        return 0;
    }
    if root_meta.is_file() {
        return root_meta.len();
    }
    if !root_meta.is_dir() {
        return 0;
    }

    let mut total: u64 = 0;
    let mut visited: usize = 0;
    let mut stack: Vec<(PathBuf, usize)> = vec![(path.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if depth >= MAX_DIR_WALK_DEPTH || visited >= MAX_DIR_WALK_ENTRIES {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > MAX_DIR_WALK_ENTRIES {
                break;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            } else if ft.is_dir() && depth + 1 < MAX_DIR_WALK_DEPTH {
                stack.push((entry.path(), depth + 1));
            }
        }
    }

    total
}

// ============================================================================
// StandaloneHealthProvider (Used by `mcp-stdio` & Standalone Tests)
// ============================================================================

/// Configuration for [`StandaloneHealthProvider`].
#[derive(Debug, Clone)]
pub struct StandaloneHealthConfig {
    pub region: String,
    pub volume_size_gb: u64,
    pub backend: String,
    pub bucket: Option<String>,
}

impl Default for StandaloneHealthConfig {
    fn default() -> Self {
        let region = std::env::var("FLY_REGION")
            .ok()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_FLY_REGION.to_owned());
        let volume_size_gb = std::env::var("RATATA_VOLUME_SIZE_GB")
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .filter(|&gb| gb > 0)
            .unwrap_or(DEFAULT_VOLUME_SIZE_GB);
        Self {
            region,
            volume_size_gb,
            backend: "standalone".to_owned(),
            bucket: None,
        }
    }
}

/// Self-contained [`McpHealthProvider`] used in `ratata-server mcp-stdio` and standalone MCP mode.
///
/// Samples live process memory, SQLite + staging + temp disk usage, backup summary, estimated
/// remote object storage footprint, and Fly.io + Tigris monthly cost projection inside
/// `tokio::task::spawn_blocking`.
#[derive(Clone)]
pub struct StandaloneHealthProvider {
    storage: Storage,
    started_at: Instant,
    config: StandaloneHealthConfig,
    sys: Arc<Mutex<Option<System>>>,
    peak_rss_bytes: Arc<AtomicU64>,
}

impl StandaloneHealthProvider {
    pub fn new(storage: Storage) -> Self {
        Self::with_config(storage, StandaloneHealthConfig::default())
    }

    pub fn with_config(storage: Storage, config: StandaloneHealthConfig) -> Self {
        Self {
            storage,
            started_at: Instant::now(),
            config,
            sys: Arc::new(Mutex::new(System::new().ok())),
            peak_rss_bytes: Arc::new(AtomicU64::new(0)),
        }
    }

    /// Collects a synchronous [`ServerHealthSnapshot`]. Call inside `spawn_blocking`.
    pub fn collect_snapshot_blocking(&self) -> Result<ServerHealthSnapshot, String> {
        let now = Utc::now();
        let uptime_secs = self.started_at.elapsed().as_secs();
        let memory = sample_process_memory(&self.sys, &self.peak_rss_bytes);

        let db_sizes = self
            .storage
            .db_file_sizes()
            .map_err(|e| format!("failed to inspect database file sizes: {e}"))?;
        let data_dir = self.storage.data_dir();
        let replay_staging_bytes = dir_size_bytes(&data_dir.join("replay_staging"));
        let tmp_bytes = dir_size_bytes(&data_dir.join("tmp"));
        let total_disk_bytes = db_sizes
            .total_bytes
            .saturating_add(replay_staging_bytes)
            .saturating_add(tmp_bytes);
        let budget_bytes = self.config.volume_size_gb.saturating_mul(1_000_000_000);
        let used_pct =
            round2_finite(((total_disk_bytes as f64) / (budget_bytes.max(1) as f64)) * 100.0);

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

        let backups = self
            .storage
            .backup_health_summary()
            .map_err(|e| format!("failed to query backup summary: {e}"))?;
        let estimated_storage_bytes = self
            .storage
            .estimate_object_storage_bytes(now.timestamp_millis())
            .map_err(|e| format!("failed to estimate object storage footprint: {e}"))?;

        let object_storage = ObjectStorageTelemetry {
            backend: self.config.backend.clone(),
            bucket: self.config.bucket.clone(),
            put_count: 0,
            list_count: 0,
            get_count: 0,
            head_count: 0,
            delete_count: 0,
            multipart_requests: 0,
            bytes_uploaded: 0,
            bytes_downloaded: 0,
            estimated_storage_bytes,
            storage_bytes: estimated_storage_bytes,
        };

        let cost = compute_projected_monthly_cost(
            &self.config.region,
            self.config.volume_size_gb,
            uptime_secs,
            0,
            estimated_storage_bytes,
            0,
            0,
        );

        Ok(ServerHealthSnapshot {
            status: "ok".to_owned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            uptime_secs,
            timestamp: now,
            memory,
            disk,
            ingest: IngestTelemetry::default(),
            query_latency: QueryLatencySnapshot::default(),
            object_storage,
            backups,
            cost,
        })
    }
}

impl McpHealthProvider for StandaloneHealthProvider {
    fn health_snapshot<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<serde_json::Value, String>> + Send + 'a>> {
        let provider = self.clone();
        Box::pin(async move {
            let snapshot =
                tokio::task::spawn_blocking(move || provider.collect_snapshot_blocking())
                    .await
                    .map_err(|e| format!("health snapshot task failed: {e}"))??;
            serde_json::to_value(snapshot)
                .map_err(|e| format!("failed to serialize health snapshot: {e}"))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratata_storage::StorageConfig;
    use tempfile::TempDir;

    #[test]
    fn cost_formula_idle_iad_5gb() {
        let c = compute_projected_monthly_cost("iad", 5, 0, 0, 0, 0, 0);
        assert_eq!(c.region, "iad");
        assert_eq!(c.extrapolation_window_secs, 86_400);
        assert_eq!(c.fly_machine_usd, 2.19);
        assert_eq!(c.fly_volume_usd, 0.75);
        assert_eq!(c.fly_egress_usd, 0.0);
        assert_eq!(c.tigris_storage_usd, 0.0);
        assert_eq!(c.tigris_class_a_usd, 0.0);
        assert_eq!(c.tigris_class_b_usd, 0.0);
        assert_eq!(c.projected_monthly_usd, 2.94);
        assert!(c.within_budget);
    }

    #[test]
    fn cost_formula_steady_state_iad_17gb() {
        let c = compute_projected_monthly_cost(
            "iad",
            5,
            30 * 86_400,
            17_000_000_000,
            3_070_000_000,
            8_700,
            15_000,
        );
        assert_eq!(c.fly_machine_usd, 2.19);
        assert_eq!(c.fly_volume_usd, 0.75);
        assert_eq!(c.fly_egress_usd, 0.34);
        assert_eq!(c.tigris_storage_usd, 0.0);
        assert_eq!(c.tigris_class_a_usd, 0.0);
        assert_eq!(c.tigris_class_b_usd, 0.0);
        assert_eq!(c.projected_monthly_usd, 3.28);
        assert!(c.within_budget);
    }

    #[test]
    fn cost_formula_eu_regions_use_eu_base() {
        for region in [
            "fra", "FRA", " ams ", "cdg", "lhr", "mad", "arn", "otp", "waw",
        ] {
            let c = compute_projected_monthly_cost(region, 5, 86_400, 0, 0, 0, 0);
            assert_eq!(c.fly_machine_usd, FLY_MACHINE_USD_EU_30D, "region={region}");
            assert_eq!(c.projected_monthly_usd, 3.28, "region={region}");
            assert!(c.within_budget);
        }
    }

    #[test]
    fn cost_formula_24h_extrapolation_floor_prevents_boot_burst_spike() {
        let c = compute_projected_monthly_cost("iad", 5, 60, 10_000_000, 0, 10, 50);
        assert_eq!(c.extrapolation_window_secs, 86_400);
        assert_eq!(c.fly_egress_usd, 0.006);
        assert_eq!(c.projected_monthly_usd, 2.946);
        assert!(c.within_budget);
    }

    #[test]
    fn cost_formula_overrun_exceeds_budget() {
        let c = compute_projected_monthly_cost(
            "iad",
            5,
            30 * 86_400,
            200_000_000_000,
            50_000_000_000,
            500_000,
            2_000_000,
        );
        assert_eq!(c.fly_egress_usd, 4.0);
        assert_eq!(c.tigris_storage_usd, 0.9);
        assert_eq!(c.tigris_class_a_usd, 2.45);
        assert_eq!(c.tigris_class_b_usd, 0.95);
        assert_eq!(c.projected_monthly_usd, 11.24);
        assert!(!c.within_budget);
    }

    #[test]
    fn cost_formula_extreme_inputs_are_finite_and_non_negative() {
        let max_c = compute_projected_monthly_cost(
            "",
            u64::MAX,
            u64::MAX,
            u64::MAX,
            u64::MAX,
            u64::MAX,
            u64::MAX,
        );
        assert_eq!(max_c.region, "iad");
        assert_eq!(max_c.extrapolation_window_secs, u64::MAX);
        for v in [
            max_c.fly_machine_usd,
            max_c.fly_volume_usd,
            max_c.fly_egress_usd,
            max_c.tigris_storage_usd,
            max_c.tigris_class_a_usd,
            max_c.tigris_class_b_usd,
            max_c.projected_monthly_usd,
        ] {
            assert!(v.is_finite() && !v.is_nan() && v >= 0.0);
        }
        assert!(!max_c.within_budget);

        let zero_uptime_max_ops =
            compute_projected_monthly_cost("fra", 0, 0, u64::MAX, u64::MAX, u64::MAX, u64::MAX);
        assert!(zero_uptime_max_ops.projected_monthly_usd.is_finite());
        assert!(!zero_uptime_max_ops.within_budget);
    }

    #[test]
    fn proc_status_parser_and_live_memory_sampler() {
        let parsed =
            parse_proc_status_memory("Name:\tratata\nVmHWM:\t  42000 kB\nVmRSS:\t  31000 kB\n");
        assert_eq!(parsed.vm_hwm_bytes, Some(42_000 * 1024));
        assert_eq!(parsed.vm_rss_bytes, Some(31_000 * 1024));

        let sys = Mutex::new(System::new().ok());
        let peak = AtomicU64::new(0);
        let mem = sample_process_memory(&sys, &peak);
        assert!(mem.rss_bytes > 0);
        assert!(mem.peak_rss_bytes >= mem.rss_bytes);
        assert_eq!(mem.target_bytes, MEMORY_TARGET_BYTES);
        assert_eq!(mem.limit_bytes, MEMORY_LIMIT_BYTES);

        // Verify targeted single-PID sysinfo refresh works cleanly on its own.
        let mut s = System::new().expect("System::new");
        let pid = Pid::from_u32(std::process::id());
        s.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_memory(),
        );
        let sys_rss = s.process(pid).map(|p| p.memory()).unwrap_or(0);
        assert!(sys_rss > 0);
    }

    #[test]
    fn dir_size_bytes_ignores_symlinks_and_sums_nested_files() {
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir_all(dir.path().join("a/b")).unwrap();
        std::fs::write(dir.path().join("a/one.bin"), [1u8; 100]).unwrap();
        std::fs::write(dir.path().join("a/b/two.bin"), [2u8; 250]).unwrap();
        #[cfg(unix)]
        {
            let _ = std::os::unix::fs::symlink(dir.path(), dir.path().join("a/loop_link"));
        }
        assert_eq!(dir_size_bytes(dir.path()), 350);
        assert_eq!(dir_size_bytes(&dir.path().join("does-not-exist")), 0);
    }

    #[tokio::test]
    async fn standalone_health_provider_collects_live_snapshot() {
        let dir = TempDir::new().expect("tempdir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
        let provider = StandaloneHealthProvider::with_config(
            storage,
            StandaloneHealthConfig {
                region: "iad".to_owned(),
                volume_size_gb: 5,
                backend: "standalone".to_owned(),
                bucket: None,
            },
        );
        let val = provider.health_snapshot().await.expect("health snapshot");
        let snap: ServerHealthSnapshot = serde_json::from_value(val).expect("deserialize snapshot");
        assert_eq!(snap.status, "ok");
        assert!(snap.memory.rss_bytes > 0);
        assert!(snap.disk.core_db_bytes > 0);
        assert!(snap.disk.events_db_bytes > 0);
        assert_eq!(
            snap.disk.wal_bytes,
            snap.disk
                .core_wal_bytes
                .saturating_add(snap.disk.events_wal_bytes)
        );
        assert_eq!(snap.ingest.queue_depth, snap.ingest.queue_depth_events);
        assert_eq!(
            snap.object_storage.storage_bytes,
            snap.object_storage.estimated_storage_bytes
        );
        assert!(snap.cost.within_budget);
        assert!(snap.cost.projected_monthly_usd < MONTHLY_BUDGET_USD);
    }
}
