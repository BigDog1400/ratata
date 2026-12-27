//! Exact sorted-microsecond latency statistics, structured JSON & Markdown reporting,
//! and hard SLA pass/fail gate evaluation for `ratata-bench`.

use anyhow::{Context, Result};
use chrono::Utc;
use clap::ValueEnum;
use ratata_storage::DbFileSizes;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// Default maximum total SQLite disk footprint at 12M events (`< 3.0 GB` decimal).
pub const DEFAULT_MAX_DISK_BYTES: u64 = 3_000_000_000;
/// Default minimum sustained burst throughput (`>= 500.0 ev/s`).
pub const DEFAULT_MIN_EPS: f64 = 500.0;
/// Default target burst throughput (`1,000 ev/s`).
pub const DEFAULT_TARGET_EPS: u64 = 1_000;
/// Default maximum ingest HTTP P95 latency (`< 50.0 ms`).
pub const DEFAULT_MAX_INGEST_P95_MS: f64 = 50.0;
/// Default maximum dashboard query HTTP P95 latency (`< 300.0 ms`).
pub const DEFAULT_MAX_QUERY_P95_MS: f64 = 300.0;
/// Default maximum server peak RSS `VmHWM` (`< 150.0 MiB` = `157,286,400 B`).
pub const DEFAULT_MAX_RSS_BYTES: u64 = 150 * 1024 * 1024;
/// Expected number of production query endpoints exercised concurrently during burst.
pub const EXPECTED_QUERY_ENDPOINT_COUNT: usize = 9;

/// Preset benchmark scale (`full` = 12M 90-day saturation, `quick` = 200k CI sanity).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BenchScale {
    #[default]
    Full,
    Quick,
}

impl BenchScale {
    pub fn default_events(self) -> u64 {
        match self {
            Self::Full => 12_000_000,
            Self::Quick => 200_000,
        }
    }

    pub fn default_persons(self) -> u64 {
        match self {
            Self::Full => 500_000,
            Self::Quick => 10_000,
        }
    }

    pub fn default_groups(self) -> u64 {
        match self {
            Self::Full => 5_000,
            Self::Quick => 200,
        }
    }

    pub fn default_warmup_secs(self) -> u64 {
        match self {
            Self::Full => 3,
            Self::Quick => 2,
        }
    }

    pub fn default_duration_secs(self) -> u64 {
        match self {
            Self::Full => 30,
            Self::Quick => 10,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Quick => "quick",
        }
    }
}

/// Configurable hard SLA thresholds (defaulting to exact production Fly.io 256 MB budgets).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SlaThresholds {
    pub max_disk_bytes: u64,
    pub min_eps: f64,
    pub max_ingest_p95_ms: f64,
    pub max_query_p95_ms: f64,
    pub max_rss_bytes: u64,
}

impl SlaThresholds {
    /// Validates that all SLA thresholds are finite and within sensible bounds so non-finite
    /// floats (`NaN`, `inf`, `-inf`), negative `min_eps`, or zero byte/latency ceilings fail
    /// loudly before benchmark execution or JSON serialization.
    pub fn validate(&self) -> Result<()> {
        if self.max_disk_bytes == 0 {
            anyhow::bail!("--max-disk-bytes must be > 0 (got 0)");
        }
        if !self.min_eps.is_finite() || self.min_eps < 0.0 {
            anyhow::bail!(
                "--min-eps must be a finite non-negative number (got {})",
                self.min_eps
            );
        }
        if !self.max_ingest_p95_ms.is_finite() || self.max_ingest_p95_ms <= 0.0 {
            anyhow::bail!(
                "--max-ingest-p95-ms must be a finite positive number (got {})",
                self.max_ingest_p95_ms
            );
        }
        if !self.max_query_p95_ms.is_finite() || self.max_query_p95_ms <= 0.0 {
            anyhow::bail!(
                "--max-query-p95-ms must be a finite positive number (got {})",
                self.max_query_p95_ms
            );
        }
        if self.max_rss_bytes == 0 {
            anyhow::bail!("--max-rss-bytes must be > 0 (got 0)");
        }
        Ok(())
    }
}

impl Default for SlaThresholds {
    fn default() -> Self {
        Self {
            max_disk_bytes: DEFAULT_MAX_DISK_BYTES,
            min_eps: DEFAULT_MIN_EPS,
            max_ingest_p95_ms: DEFAULT_MAX_INGEST_P95_MS,
            max_query_p95_ms: DEFAULT_MAX_QUERY_P95_MS,
            max_rss_bytes: DEFAULT_MAX_RSS_BYTES,
        }
    }
}

/// Exact latency distribution computed from sorted microsecond samples (zero lossy binning).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct LatencySummary {
    pub count: u64,
    pub min_ms: f64,
    pub mean_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
}

impl LatencySummary {
    /// Computes exact min, mean, R-7 interpolated P50/P95/P99, and max in milliseconds from raw
    /// microsecond samples.
    pub fn from_micros(samples: &[u64]) -> Self {
        if samples.is_empty() {
            return Self::default();
        }
        let mut sorted = samples.to_vec();
        sorted.sort_unstable();
        Self::from_sorted_micros(&sorted)
    }

    /// Computes exact statistics from an already-sorted slice of microsecond samples.
    pub fn from_sorted_micros(sorted: &[u64]) -> Self {
        let n = sorted.len();
        if n == 0 {
            return Self::default();
        }
        let sum: u128 = sorted.iter().map(|&v| u128::from(v)).sum();
        let mean_us = (sum as f64) / (n as f64);
        Self {
            count: n as u64,
            min_ms: (sorted[0] as f64) / 1_000.0,
            mean_ms: mean_us / 1_000.0,
            p50_ms: percentile_r7_u64(sorted, 0.50) / 1_000.0,
            p95_ms: percentile_r7_u64(sorted, 0.95) / 1_000.0,
            p99_ms: percentile_r7_u64(sorted, 0.99) / 1_000.0,
            max_ms: (sorted[n - 1] as f64) / 1_000.0,
        }
    }
}

/// Exact R-7 linear interpolation percentile over a non-empty sorted `u64` slice.
pub fn percentile_r7_u64(sorted: &[u64], p: f64) -> f64 {
    let n = sorted.len();
    if n == 0 {
        return 0.0;
    }
    if n == 1 {
        return sorted[0] as f64;
    }
    let pos = p.clamp(0.0, 1.0) * ((n - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sorted[lo] as f64
    } else {
        let v_lo = sorted[lo] as f64;
        let v_hi = sorted[hi] as f64;
        v_lo + (pos - lo as f64) * (v_hi - v_lo)
    }
}

/// Per-endpoint latency & error telemetry across the 9 concurrent dashboard/flag query endpoints.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EndpointLatencyReport {
    pub name: String,
    pub method: String,
    pub path: String,
    pub errors: u64,
    pub latency: LatencySummary,
}

/// Benchmark 1 (90-Day Saturation Seeder) verified metrics and disk footprint breakdown.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeedReport {
    pub target_events: u64,
    pub target_persons: u64,
    pub target_groups: u64,
    pub verified_events: u64,
    pub verified_event_dedup: u64,
    pub verified_persons: u64,
    pub verified_groups: u64,
    pub verified_events_index_count: u64,
    pub verified_daily_event_rollup_sum: u64,
    pub verified_daily_person_rollup_rows: u64,
    pub verified_daily_acquisition_rollup_rows: u64,
    pub db_sizes: DbFileSizes,
    pub fs_verified_total_bytes: u64,
    pub bytes_per_event_total: f64,
    pub bytes_per_event_events_db: f64,
    pub elapsed_secs: f64,
    pub seed_events_per_sec: f64,
}

/// Server process memory telemetry from kernel `/proc/<pid>/status` (`VmHWM`, `VmRSS`) + `sysinfo`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryReport {
    pub monitored: bool,
    pub pid: Option<u32>,
    pub samples: u64,
    pub peak_vm_hwm_bytes: Option<u64>,
    pub peak_vm_rss_bytes: Option<u64>,
    pub peak_sysinfo_rss_bytes: Option<u64>,
    pub final_vm_rss_bytes: Option<u64>,
    pub effective_peak_rss_bytes: Option<u64>,
}

/// Benchmark 2 (Sustained Burst + Concurrent 9-Endpoint Queries + Peak RSS) verified metrics.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BurstReport {
    pub target_eps: u64,
    pub warmup_secs: u64,
    pub measured_secs: f64,
    pub ingest_batches_sent_measured: u64,
    pub ingest_events_accepted_measured: u64,
    pub ingest_events_deduplicated_measured: u64,
    pub achieved_eps: f64,
    pub intentional_duplicates_sent_all: u64,
    pub dedup_mismatches_all: u64,
    pub dedup_accuracy_pct: f64,
    pub clock_skewed_events_sent_all: u64,
    pub encoding_identity_batches: u64,
    pub encoding_gzip_batches: u64,
    pub encoding_zstd_batches: u64,
    pub status_202: u64,
    pub status_429: u64,
    pub status_4xx_other: u64,
    pub status_5xx: u64,
    pub transport_errors: u64,
    pub ingest_latency: LatencySummary,
    pub query_aggregate_latency: LatencySummary,
    pub query_endpoints: Vec<EndpointLatencyReport>,
    pub query_total_requests_measured: u64,
    pub query_total_errors_all: u64,
    pub memory: MemoryReport,
    pub server_crashes: u64,
    pub server_exit_code: Option<i32>,
    pub server_clean_exit: bool,
    pub pre_burst_events: u64,
    pub total_unique_accepted_all_phases: u64,
    pub post_burst_db_verified: bool,
    pub post_burst_events: Option<u64>,
    pub post_burst_dedup: Option<u64>,
    pub db_events_exact_match: bool,
    pub db_dedup_exact_match: bool,
}

/// Single evaluated SLA pass/fail gate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlaGateEvaluation {
    pub name: String,
    pub threshold: String,
    pub actual: String,
    pub passed: bool,
    pub details: String,
}

/// Top-level serializable benchmark report written to JSON, Markdown, and stdout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BenchmarkReport {
    pub generated_at: String,
    pub mode: String,
    pub scale: BenchScale,
    pub thresholds: SlaThresholds,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<SeedReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub burst: Option<BurstReport>,
    pub gates: Vec<SlaGateEvaluation>,
    pub all_passed: bool,
}

impl BenchmarkReport {
    /// Builds a complete [`BenchmarkReport`] and evaluates all applicable hard SLA gates.
    pub fn build(
        mode: impl Into<String>,
        scale: BenchScale,
        thresholds: SlaThresholds,
        seed: Option<SeedReport>,
        burst: Option<BurstReport>,
    ) -> Self {
        let gates = evaluate_sla_gates(seed.as_ref(), burst.as_ref(), &thresholds);
        let all_passed = !gates.is_empty() && gates.iter().all(|g| g.passed);
        Self {
            generated_at: Utc::now().to_rfc3339(),
            mode: mode.into(),
            scale,
            thresholds,
            seed,
            burst,
            gates,
            all_passed,
        }
    }

    /// Writes pretty JSON report to `path`, creating parent directories if needed.
    pub fn write_json(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("failed to create report directory {}", parent.display())
                })?;
            }
        }
        let json = serde_json::to_string_pretty(self)
            .context("failed to serialize benchmark report to JSON")?;
        std::fs::write(path, json)
            .with_context(|| format!("failed to write JSON report to {}", path.display()))
    }

    /// Writes human-readable Markdown report to `path`, creating parent directories if needed.
    pub fn write_markdown(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).with_context(|| {
                    format!("failed to create report directory {}", parent.display())
                })?;
            }
        }
        let md = self.render_markdown();
        std::fs::write(path, md)
            .with_context(|| format!("failed to write Markdown report to {}", path.display()))
    }

    /// Renders a comprehensive Markdown report suitable for documentation & handoffs.
    pub fn render_markdown(&self) -> String {
        let mut out = String::with_capacity(4096);
        let overall = if self.all_passed { "PASS" } else { "FAIL" };
        out.push_str("# Ratata Scale & Burst Benchmark Report\n\n");
        out.push_str(&format!("- **Overall Verdict**: **{overall}**\n"));
        out.push_str(&format!("- **Mode**: `{}`\n", self.mode));
        out.push_str(&format!("- **Scale**: `{}`\n", self.scale.as_str()));
        out.push_str(&format!(
            "- **Generated At (UTC)**: `{}`\n\n",
            self.generated_at
        ));

        out.push_str("## SLA Pass Gates\n\n");
        out.push_str("| Gate | Threshold | Actual | Verdict | Details |\n");
        out.push_str("|---|---|---|---|---|\n");
        for g in &self.gates {
            let badge = if g.passed { "PASS" } else { "FAIL" };
            out.push_str(&format!(
                "| {} | {} | {} | **{}** | {} |\n",
                g.name, g.threshold, g.actual, badge, g.details
            ));
        }
        out.push('\n');

        if let Some(ref s) = self.seed {
            out.push_str("## Benchmark 1: 90-Day Saturation Disk Footprint\n\n");
            out.push_str("| Metric | Value |\n");
            out.push_str("|---|---|\n");
            out.push_str(&format!(
                "| Events Seeded / Verified | {} / {} (`event_dedup`: {}) |\n",
                s.target_events, s.verified_events, s.verified_event_dedup
            ));
            out.push_str(&format!(
                "| Persons Seeded / Verified | {} / {} |\n",
                s.target_persons, s.verified_persons
            ));
            out.push_str(&format!(
                "| Groups Seeded / Verified | {} / {} |\n",
                s.target_groups, s.verified_groups
            ));
            out.push_str(&format!(
                "| `events` Table Index Count | {} (expected 2) |\n",
                s.verified_events_index_count
            ));
            out.push_str(&format!(
                "| Rollups Verified | `daily_event_rollups` sum={}, `daily_person_rollups`={}, `daily_acquisition_rollups`={} |\n",
                s.verified_daily_event_rollup_sum,
                s.verified_daily_person_rollup_rows,
                s.verified_daily_acquisition_rollup_rows
            ));
            out.push_str(&format!(
                "| `core.db` Size | {} ({:.2} MiB, WAL={} B, SHM={} B) |\n",
                s.db_sizes.core_db_bytes,
                bytes_to_mib(s.db_sizes.core_db_bytes),
                s.db_sizes.core_wal_bytes,
                s.db_sizes.core_shm_bytes
            ));
            out.push_str(&format!(
                "| `events.db` Size | {} ({:.2} GB / {:.2} GiB, WAL={} B, SHM={} B) |\n",
                s.db_sizes.events_db_bytes,
                bytes_to_gb(s.db_sizes.events_db_bytes),
                bytes_to_gib(s.db_sizes.events_db_bytes),
                s.db_sizes.events_wal_bytes,
                s.db_sizes.events_shm_bytes
            ));
            out.push_str(&format!(
                "| Total Disk Footprint | **{} B** (**{:.3} GB** / {:.3} GiB; FS check={} B) |\n",
                s.db_sizes.total_bytes,
                bytes_to_gb(s.db_sizes.total_bytes),
                bytes_to_gib(s.db_sizes.total_bytes),
                s.fs_verified_total_bytes
            ));
            out.push_str(&format!(
                "| Average Bytes / Event | {:.2} B/ev total ({:.2} B/ev in `events.db`) |\n",
                s.bytes_per_event_total, s.bytes_per_event_events_db
            ));
            out.push_str(&format!(
                "| Seed Duration / Throughput | {:.2} s ({:.0} ev/s) |\n\n",
                s.elapsed_secs, s.seed_events_per_sec
            ));
        }

        if let Some(ref b) = self.burst {
            out.push_str(
                "## Benchmark 2: Sustained Burst, Concurrent 9-Endpoint Queries & Peak RSS\n\n",
            );
            out.push_str("### Ingestion & Resilience Summary\n\n");
            out.push_str("| Metric | Value |\n");
            out.push_str("|---|---|\n");
            out.push_str(&format!(
                "| Sustained Burst Throughput | **{:.1} ev/s** (target {} ev/s, measured {:.2} s + {} s warmup) |\n",
                b.achieved_eps, b.target_eps, b.measured_secs, b.warmup_secs
            ));
            out.push_str(&format!(
                "| Measured Batches / Events | {} batches ({} accepted + {} deduplicated) |\n",
                b.ingest_batches_sent_measured,
                b.ingest_events_accepted_measured,
                b.ingest_events_deduplicated_measured
            ));
            out.push_str(&format!(
                "| Content-Encoding Mix | identity={}, gzip={}, zstd={} batches |\n",
                b.encoding_identity_batches, b.encoding_gzip_batches, b.encoding_zstd_batches
            ));
            out.push_str(&format!(
                "| Deduplication Accuracy | **{:.3}%** ({} intentional retries, {} mismatches, DB events exact={}, DB dedup exact={}) |\n",
                b.dedup_accuracy_pct,
                b.intentional_duplicates_sent_all,
                b.dedup_mismatches_all,
                b.db_events_exact_match,
                b.db_dedup_exact_match
            ));
            out.push_str(&format!(
                "| Clock-Skewed Events (+1h) | {} |\n",
                b.clock_skewed_events_sent_all
            ));
            out.push_str(&format!(
                "| HTTP Status Accounting | 202={}, 429={}, 4xx_other={}, 5xx={}, transport_err={} |\n",
                b.status_202, b.status_429, b.status_4xx_other, b.status_5xx, b.transport_errors
            ));
            out.push_str(&format!(
                "| Ingest Latency (ms) | n={}, P50={:.2}, P95=**{:.2}**, P99={:.2}, max={:.2} |\n",
                b.ingest_latency.count,
                b.ingest_latency.p50_ms,
                b.ingest_latency.p95_ms,
                b.ingest_latency.p99_ms,
                b.ingest_latency.max_ms
            ));
            if b.memory.monitored {
                out.push_str(&format!(
                    "| Server Peak RSS (`VmHWM`) | **{}** (`VmHWM`={}, `VmRSS` peak={}, `sysinfo` peak={}, final `VmRSS`={}, samples={}) |\n",
                    fmt_opt_mib(b.memory.effective_peak_rss_bytes),
                    fmt_opt_mib(b.memory.peak_vm_hwm_bytes),
                    fmt_opt_mib(b.memory.peak_vm_rss_bytes),
                    fmt_opt_mib(b.memory.peak_sysinfo_rss_bytes),
                    fmt_opt_mib(b.memory.final_vm_rss_bytes),
                    b.memory.samples
                ));
            } else {
                out.push_str("| Server Peak RSS (`VmHWM`) | External server (unmonitored locally; check cgroup `memory.peak`) |\n");
            }
            out.push_str(&format!(
                "| Process Stability | crashes={}, exit_code={:?}, clean_exit={} |\n",
                b.server_crashes, b.server_exit_code, b.server_clean_exit
            ));
            if b.post_burst_db_verified {
                out.push_str(&format!(
                    "| Post-Burst SQLite Verification | pre={}, accepted_all={}, post_events={:?}, post_dedup={:?} |\n\n",
                    b.pre_burst_events,
                    b.total_unique_accepted_all_phases,
                    b.post_burst_events,
                    b.post_burst_dedup
                ));
            } else {
                out.push_str(
                    "| Post-Burst SQLite Verification | skipped (external server mode) |\n\n",
                );
            }

            out.push_str("### Concurrent 9-Endpoint Query Latency Breakdown\n\n");
            out.push_str("| Endpoint | Method | Count | Errors | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) |\n");
            out.push_str("|---|---|---:|---:|---:|---:|---:|---:|\n");
            for ep in &b.query_endpoints {
                out.push_str(&format!(
                    "| `{}` (`{}`) | `{}` | {} | {} | {:.2} | {:.2} | {:.2} | {:.2} |\n",
                    ep.name,
                    ep.path,
                    ep.method,
                    ep.latency.count,
                    ep.errors,
                    ep.latency.p50_ms,
                    ep.latency.p95_ms,
                    ep.latency.p99_ms,
                    ep.latency.max_ms
                ));
            }
            out.push_str(&format!(
                "| **Aggregate (All 9 Endpoints)** | — | **{}** | **{}** | **{:.2}** | **{:.2}** | **{:.2}** | **{:.2}** |\n\n",
                b.query_aggregate_latency.count,
                b.query_total_errors_all,
                b.query_aggregate_latency.p50_ms,
                b.query_aggregate_latency.p95_ms,
                b.query_aggregate_latency.p99_ms,
                b.query_aggregate_latency.max_ms
            ));
        }

        out
    }

    /// Renders a concise terminal summary table to print to stdout.
    pub fn render_stdout_summary(&self) -> String {
        let mut out = String::new();
        out.push_str(
            "\n================================================================================\n",
        );
        out.push_str(&format!(
            " RATATA BENCHMARK SUMMARY (mode={}, scale={}, verdict={})\n",
            self.mode,
            self.scale.as_str(),
            if self.all_passed { "PASS" } else { "FAIL" }
        ));
        out.push_str(
            "================================================================================\n",
        );
        for g in &self.gates {
            let status = if g.passed { "PASS" } else { "FAIL" };
            out.push_str(&format!(
                " [{status}] {:<32} | {:<18} | {} ({})\n",
                g.name, g.threshold, g.actual, g.details
            ));
        }
        if let Some(ref b) = self.burst {
            out.push_str("--------------------------------------------------------------------------------\n");
            out.push_str(" Per-Endpoint Query Latencies (measured window):\n");
            for ep in &b.query_endpoints {
                out.push_str(&format!(
                    "   {:<20} n={:<5} err={:<3} P50={:>7.2}ms  P95={:>7.2}ms  P99={:>7.2}ms  max={:>7.2}ms\n",
                    ep.name,
                    ep.latency.count,
                    ep.errors,
                    ep.latency.p50_ms,
                    ep.latency.p95_ms,
                    ep.latency.p99_ms,
                    ep.latency.max_ms
                ));
            }
        }
        out.push_str(
            "================================================================================\n",
        );
        out
    }
}

/// Evaluates all applicable hard SLA pass/fail gates.
pub fn evaluate_sla_gates(
    seed: Option<&SeedReport>,
    burst: Option<&BurstReport>,
    thresholds: &SlaThresholds,
) -> Vec<SlaGateEvaluation> {
    let mut gates = Vec::new();

    if let Some(s) = seed {
        let total_bytes = s.db_sizes.total_bytes.max(s.fs_verified_total_bytes);
        let size_ok = thresholds.max_disk_bytes > 0 && total_bytes < thresholds.max_disk_bytes;
        let counts_ok = s.verified_events == s.target_events
            && s.verified_event_dedup == s.target_events
            && s.verified_persons == s.target_persons
            && s.verified_groups == s.target_groups
            && s.verified_events_index_count == 2
            && s.verified_daily_event_rollup_sum == s.target_events
            && s.verified_daily_person_rollup_rows > 0
            && s.verified_daily_acquisition_rollup_rows > 0
            && s.db_sizes.core_wal_bytes == 0
            && s.db_sizes.events_wal_bytes == 0
            && s.db_sizes.total_bytes == s.fs_verified_total_bytes;

        gates.push(SlaGateEvaluation {
            name: "Disk Footprint".to_owned(),
            threshold: format!("< {:.2} GB", bytes_to_gb(thresholds.max_disk_bytes)),
            actual: format!("{:.3} GB ({} B)", bytes_to_gb(total_bytes), total_bytes),
            passed: size_ok && counts_ok,
            details: format!(
                "events={}/{}, dedup={}, idx={}, WAL=({}B,{}B), {:.1} B/ev",
                s.verified_events,
                s.target_events,
                s.verified_event_dedup,
                s.verified_events_index_count,
                s.db_sizes.core_wal_bytes,
                s.db_sizes.events_wal_bytes,
                s.bytes_per_event_total
            ),
        });
    }

    if let Some(b) = burst {
        // Gate 2: Sustained Burst Throughput
        gates.push(SlaGateEvaluation {
            name: "Sustained Burst Throughput".to_owned(),
            threshold: format!(">= {:.0} ev/s", thresholds.min_eps),
            actual: format!("{:.1} ev/s", b.achieved_eps),
            passed: thresholds.min_eps.is_finite()
                && thresholds.min_eps >= 0.0
                && b.achieved_eps >= thresholds.min_eps
                && b.ingest_batches_sent_measured > 0,
            details: format!(
                "target={} ev/s, measured_secs={:.2}, accepted={}, dedup={}",
                b.target_eps,
                b.measured_secs,
                b.ingest_events_accepted_measured,
                b.ingest_events_deduplicated_measured
            ),
        });

        // Gate 3: Deduplication Accuracy (100.0%)
        let db_ok = if b.post_burst_db_verified {
            b.db_events_exact_match && b.db_dedup_exact_match
        } else {
            true
        };
        let dedup_passed =
            b.intentional_duplicates_sent_all > 0 && b.dedup_mismatches_all == 0 && db_ok;
        gates.push(SlaGateEvaluation {
            name: "Deduplication Accuracy".to_owned(),
            threshold: "100.0% (0 mismatches)".to_owned(),
            actual: format!("{:.3}%", b.dedup_accuracy_pct),
            passed: dedup_passed,
            details: format!(
                "retries={}, mismatches={}, db_verified={}, db_events_exact={}, db_dedup_exact={}",
                b.intentional_duplicates_sent_all,
                b.dedup_mismatches_all,
                b.post_burst_db_verified,
                b.db_events_exact_match,
                b.db_dedup_exact_match
            ),
        });

        // Gate 4: Ingest HTTP Latency P95
        let ingest_passed = thresholds.max_ingest_p95_ms.is_finite()
            && thresholds.max_ingest_p95_ms > 0.0
            && b.ingest_latency.count > 0
            && b.ingest_latency.p95_ms < thresholds.max_ingest_p95_ms;
        gates.push(SlaGateEvaluation {
            name: "Ingest HTTP Latency P95".to_owned(),
            threshold: format!("< {:.1} ms", thresholds.max_ingest_p95_ms),
            actual: format!("{:.2} ms", b.ingest_latency.p95_ms),
            passed: ingest_passed,
            details: format!(
                "n={}, P50={:.2}ms, P99={:.2}ms, max={:.2}ms",
                b.ingest_latency.count,
                b.ingest_latency.p50_ms,
                b.ingest_latency.p99_ms,
                b.ingest_latency.max_ms
            ),
        });

        // Gate 5: Dashboard Query HTTP Latency P95 (all 9 endpoints active, 0 errors)
        let all_nine_covered = b.query_endpoints.len() == EXPECTED_QUERY_ENDPOINT_COUNT
            && b.query_endpoints
                .iter()
                .all(|ep| ep.latency.count > 0 && ep.errors == 0);
        let query_passed = thresholds.max_query_p95_ms.is_finite()
            && thresholds.max_query_p95_ms > 0.0
            && b.query_aggregate_latency.count > 0
            && b.query_total_errors_all == 0
            && all_nine_covered
            && b.query_aggregate_latency.p95_ms < thresholds.max_query_p95_ms;
        gates.push(SlaGateEvaluation {
            name: "Dashboard Query Latency P95".to_owned(),
            threshold: format!("< {:.1} ms", thresholds.max_query_p95_ms),
            actual: format!("{:.2} ms", b.query_aggregate_latency.p95_ms),
            passed: query_passed,
            details: format!(
                "n={}, endpoints={}/{}, errs={}, P50={:.2}ms, P99={:.2}ms, max={:.2}ms",
                b.query_aggregate_latency.count,
                b.query_endpoints
                    .iter()
                    .filter(|e| e.latency.count > 0)
                    .count(),
                EXPECTED_QUERY_ENDPOINT_COUNT,
                b.query_total_errors_all,
                b.query_aggregate_latency.p50_ms,
                b.query_aggregate_latency.p99_ms,
                b.query_aggregate_latency.max_ms
            ),
        });

        // Gate 6: Server Peak RSS (`VmHWM`)
        let (rss_actual, rss_passed, rss_details) = if b.memory.monitored {
            match b.memory.effective_peak_rss_bytes {
                Some(peak) if peak > 0 => (
                    format!("{:.2} MiB ({peak} B)", bytes_to_mib(peak)),
                    thresholds.max_rss_bytes > 0 && peak < thresholds.max_rss_bytes,
                    format!(
                        "VmHWM={}, VmRSS_peak={}, sysinfo_peak={}, samples={}",
                        fmt_opt_mib(b.memory.peak_vm_hwm_bytes),
                        fmt_opt_mib(b.memory.peak_vm_rss_bytes),
                        fmt_opt_mib(b.memory.peak_sysinfo_rss_bytes),
                        b.memory.samples
                    ),
                ),
                _ => (
                    "missing".to_owned(),
                    false,
                    "RSS monitoring enabled but zero valid /proc or sysinfo samples collected"
                        .to_owned(),
                ),
            }
        } else {
            (
                "external (cgroup)".to_owned(),
                true,
                "external --server-url without --server-pid; verify Docker cgroup memory.peak"
                    .to_owned(),
            )
        };
        gates.push(SlaGateEvaluation {
            name: "Server Peak RSS (VmHWM)".to_owned(),
            threshold: format!("< {:.1} MiB", bytes_to_mib(thresholds.max_rss_bytes)),
            actual: rss_actual,
            passed: rss_passed,
            details: rss_details,
        });

        // Gate 7: Process Stability
        let stability_passed = b.server_crashes == 0
            && b.status_5xx == 0
            && b.transport_errors == 0
            && b.status_4xx_other == 0
            && b.query_total_errors_all == 0
            && b.server_clean_exit;
        gates.push(SlaGateEvaluation {
            name: "Process Stability".to_owned(),
            threshold: "0 crashes / 0 5xx / clean exit 0".to_owned(),
            actual: format!(
                "crashes={}, 5xx={}, exit={:?}",
                b.server_crashes, b.status_5xx, b.server_exit_code
            ),
            passed: stability_passed,
            details: format!(
                "429={}, 4xx_other={}, transport_err={}, query_err={}, clean_exit={}",
                b.status_429,
                b.status_4xx_other,
                b.transport_errors,
                b.query_total_errors_all,
                b.server_clean_exit
            ),
        });
    }

    gates
}

pub fn bytes_to_mib(bytes: u64) -> f64 {
    (bytes as f64) / (1024.0 * 1024.0)
}

pub fn bytes_to_gib(bytes: u64) -> f64 {
    (bytes as f64) / (1024.0 * 1024.0 * 1024.0)
}

pub fn bytes_to_gb(bytes: u64) -> f64 {
    (bytes as f64) / 1_000_000_000.0
}

fn fmt_opt_mib(bytes: Option<u64>) -> String {
    match bytes {
        Some(b) => format!("{:.2} MiB", bytes_to_mib(b)),
        None => "n/a".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_seed_report(total_bytes: u64) -> SeedReport {
        SeedReport {
            target_events: 12_000_000,
            target_persons: 500_000,
            target_groups: 5_000,
            verified_events: 12_000_000,
            verified_event_dedup: 12_000_000,
            verified_persons: 500_000,
            verified_groups: 5_000,
            verified_events_index_count: 2,
            verified_daily_event_rollup_sum: 12_000_000,
            verified_daily_person_rollup_rows: 2_500_000,
            verified_daily_acquisition_rollup_rows: 4_500,
            db_sizes: DbFileSizes {
                core_db_bytes: 200_000_000,
                core_wal_bytes: 0,
                core_shm_bytes: 32_768,
                events_db_bytes: total_bytes.saturating_sub(200_065_536),
                events_wal_bytes: 0,
                events_shm_bytes: 32_768,
                total_bytes,
            },
            fs_verified_total_bytes: total_bytes,
            bytes_per_event_total: total_bytes as f64 / 12_000_000.0,
            bytes_per_event_events_db: (total_bytes.saturating_sub(200_065_536)) as f64
                / 12_000_000.0,
            elapsed_secs: 95.0,
            seed_events_per_sec: 126_315.8,
        }
    }

    fn sample_burst_report() -> BurstReport {
        let endpoints: Vec<EndpointLatencyReport> = (0..EXPECTED_QUERY_ENDPOINT_COUNT)
            .map(|i| EndpointLatencyReport {
                name: format!("ep_{i}"),
                method: "GET".to_owned(),
                path: format!("/ep/{i}"),
                errors: 0,
                latency: LatencySummary::from_micros(&[1_000, 2_000, 5_000, 10_000]),
            })
            .collect();

        BurstReport {
            target_eps: 1_000,
            warmup_secs: 3,
            measured_secs: 30.0,
            ingest_batches_sent_measured: 1_200,
            ingest_events_accepted_measured: 27_000,
            ingest_events_deduplicated_measured: 3_000,
            achieved_eps: 1_000.0,
            intentional_duplicates_sent_all: 3_300,
            dedup_mismatches_all: 0,
            dedup_accuracy_pct: 100.0,
            clock_skewed_events_sent_all: 1_650,
            encoding_identity_batches: 600,
            encoding_gzip_batches: 300,
            encoding_zstd_batches: 300,
            status_202: 1_320,
            status_429: 0,
            status_4xx_other: 0,
            status_5xx: 0,
            transport_errors: 0,
            ingest_latency: LatencySummary::from_micros(&[5_000, 10_000, 18_000, 24_000]),
            query_aggregate_latency: LatencySummary::from_micros(&[2_000, 15_000, 90_000, 140_000]),
            query_endpoints: endpoints,
            query_total_requests_measured: 360,
            query_total_errors_all: 0,
            memory: MemoryReport {
                monitored: true,
                pid: Some(4242),
                samples: 132,
                peak_vm_hwm_bytes: Some(110 * 1024 * 1024),
                peak_vm_rss_bytes: Some(98 * 1024 * 1024),
                peak_sysinfo_rss_bytes: Some(98 * 1024 * 1024),
                final_vm_rss_bytes: Some(92 * 1024 * 1024),
                effective_peak_rss_bytes: Some(110 * 1024 * 1024),
            },
            server_crashes: 0,
            server_exit_code: Some(0),
            server_clean_exit: true,
            pre_burst_events: 12_000_000,
            total_unique_accepted_all_phases: 29_700,
            post_burst_db_verified: true,
            post_burst_events: Some(12_029_700),
            post_burst_dedup: Some(12_029_700),
            db_events_exact_match: true,
            db_dedup_exact_match: true,
        }
    }

    #[test]
    fn exact_percentile_r7_math() {
        let empty = LatencySummary::from_micros(&[]);
        assert_eq!(empty.count, 0);
        assert_eq!(empty.p95_ms, 0.0);

        let single = LatencySummary::from_micros(&[12_500]);
        assert_eq!(single.count, 1);
        assert!((single.min_ms - 12.5).abs() < 1e-9);
        assert!((single.p50_ms - 12.5).abs() < 1e-9);
        assert!((single.p95_ms - 12.5).abs() < 1e-9);
        assert!((single.p99_ms - 12.5).abs() < 1e-9);
        assert!((single.max_ms - 12.5).abs() < 1e-9);

        // Unsorted 1..=101 ms in microseconds -> R-7 P50=51.0, P95=96.0, P99=100.0
        let mut samples: Vec<u64> = (1..=101).map(|ms| ms * 1_000).collect();
        samples.reverse();
        let summary = LatencySummary::from_micros(&samples);
        assert_eq!(summary.count, 101);
        assert!((summary.min_ms - 1.0).abs() < 1e-9);
        assert!((summary.mean_ms - 51.0).abs() < 1e-9);
        assert!((summary.p50_ms - 51.0).abs() < 1e-9);
        assert!((summary.p95_ms - 96.0).abs() < 1e-9);
        assert!((summary.p99_ms - 100.0).abs() < 1e-9);
        assert!((summary.max_ms - 101.0).abs() < 1e-9);
    }

    #[test]
    fn sla_gates_pass_when_all_within_budget() {
        let report = BenchmarkReport::build(
            "all",
            BenchScale::Full,
            SlaThresholds::default(),
            Some(sample_seed_report(2_650_000_000)),
            Some(sample_burst_report()),
        );
        assert!(report.all_passed, "expected all 7 SLA gates to pass");
        assert_eq!(report.gates.len(), 7);
        assert!(report.gates.iter().all(|g| g.passed));
        let md = report.render_markdown();
        assert!(md.contains("Overall Verdict**: **PASS**"));
        assert!(md.contains("Benchmark 1: 90-Day Saturation Disk Footprint"));
        assert!(md.contains("Aggregate (All 9 Endpoints)"));
    }

    #[test]
    fn sla_gates_fail_strictly_on_each_violation() {
        let thresholds = SlaThresholds::default();

        // 1. Disk >= 3.0 GB fails
        let r_disk = BenchmarkReport::build(
            "seed",
            BenchScale::Full,
            thresholds,
            Some(sample_seed_report(3_000_000_000)),
            None,
        );
        assert!(!r_disk.all_passed);
        assert!(!r_disk.gates[0].passed);

        // 2. Throughput < 500 ev/s fails
        let mut b = sample_burst_report();
        b.achieved_eps = 499.9;
        let r_eps = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_eps.all_passed);
        assert!(!r_eps.gates[0].passed);

        // 3. Single dedup mismatch fails
        let mut b = sample_burst_report();
        b.dedup_mismatches_all = 1;
        let r_dedup = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_dedup.all_passed);
        assert!(!r_dedup.gates[1].passed);

        // 4. Ingest P95 >= 50ms fails
        let mut b = sample_burst_report();
        b.ingest_latency = LatencySummary::from_micros(&[50_000]);
        let r_ing = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_ing.all_passed);
        assert!(!r_ing.gates[2].passed);

        // 5. Query P95 >= 300ms fails
        let mut b = sample_burst_report();
        b.query_aggregate_latency = LatencySummary::from_micros(&[300_000]);
        let r_qry = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_qry.all_passed);
        assert!(!r_qry.gates[3].passed);

        // 6. Peak RSS >= 150 MiB fails
        let mut b = sample_burst_report();
        b.memory.effective_peak_rss_bytes = Some(150 * 1024 * 1024);
        let r_rss = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_rss.all_passed);
        assert!(!r_rss.gates[4].passed);

        // 7. 5xx error or non-zero exit fails stability
        let mut b = sample_burst_report();
        b.status_5xx = 1;
        let r_5xx = BenchmarkReport::build("burst", BenchScale::Full, thresholds, None, Some(b));
        assert!(!r_5xx.all_passed);
        assert!(!r_5xx.gates[5].passed);
    }

    #[test]
    fn sla_thresholds_validate_rejects_non_finite_negative_and_zero_ceilings() {
        assert!(SlaThresholds::default().validate().is_ok());
        assert!(SlaThresholds {
            min_eps: 0.0,
            ..SlaThresholds::default()
        }
        .validate()
        .is_ok());

        for bad in [
            SlaThresholds {
                max_disk_bytes: 0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_rss_bytes: 0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                min_eps: -100.0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                min_eps: f64::NAN,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                min_eps: f64::INFINITY,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                min_eps: f64::NEG_INFINITY,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_ingest_p95_ms: 0.0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_ingest_p95_ms: -5.0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_ingest_p95_ms: f64::NAN,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_ingest_p95_ms: f64::INFINITY,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_query_p95_ms: 0.0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_query_p95_ms: -1.0,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_query_p95_ms: f64::NAN,
                ..SlaThresholds::default()
            },
            SlaThresholds {
                max_query_p95_ms: f64::INFINITY,
                ..SlaThresholds::default()
            },
        ] {
            assert!(
                bad.validate().is_err(),
                "expected SlaThresholds::validate to reject {bad:?}"
            );
        }

        // Defense-in-depth: direct library evaluation also refuses infinite/negative bypasses.
        let r_inf = BenchmarkReport::build(
            "burst",
            BenchScale::Full,
            SlaThresholds {
                max_query_p95_ms: f64::INFINITY,
                ..SlaThresholds::default()
            },
            None,
            Some(sample_burst_report()),
        );
        assert!(!r_inf.all_passed);
        assert!(!r_inf.gates[3].passed);

        let r_neg = BenchmarkReport::build(
            "burst",
            BenchScale::Full,
            SlaThresholds {
                min_eps: -100.0,
                ..SlaThresholds::default()
            },
            None,
            Some(sample_burst_report()),
        );
        assert!(!r_neg.all_passed);
        assert!(!r_neg.gates[0].passed);
    }
}
