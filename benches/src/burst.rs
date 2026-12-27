//! Benchmark 2: Real child-process `ratata-server` sustained burst (`>= 500–1,000 ev/s`)
//! with 10 concurrent ingest workers (`identity`/`gzip`/`zstd`, 10% exact duplicate retries,
//! 5% clock-skewed payloads), 2 concurrent dashboard/flag query workers cycling ALL 9
//! production endpoints against the seeded DB, 250 ms kernel `/proc/<pid>/status` (`VmHWM`,
//! `VmRSS`) + `sysinfo` monitoring, RAII safe `SIGTERM` child lifecycle, and post-burst
//! SQLite exact-count verification.

use crate::report::{
    BurstReport, EndpointLatencyReport, LatencySummary, MemoryReport, EXPECTED_QUERY_ENDPOINT_COUNT,
};
use crate::seeder::{BenchMetadata, BENCH_ADMIN_EMAIL, BENCH_ADMIN_PASSWORD};
use anyhow::{bail, Context, Result};
use chrono::{Duration as ChronoDuration, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use rand::RngExt;
use ratata_core::{FlagsEvaluateResponse, IngestBatch, IngestEvent, IngestResponse, PropertyMap};
use ratata_storage::{
    AcquisitionResponse, CursorPage, ExperimentResultsResponse, FunnelResponse, OverviewResponse,
    RetentionResponse, TrendsResponse,
};
use reqwest::header::{AUTHORIZATION, CONTENT_ENCODING, CONTENT_TYPE};
use reqwest::StatusCode;
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use uuid::Uuid;

const INGEST_WORKER_COUNT: usize = 10;
const INGEST_BATCH_SIZE: usize = 25;
const QUERY_WORKER_COUNT: usize = 2;
const MONITOR_TICK_MS: u64 = 250;
const HEALTHZ_TIMEOUT_SECS: u64 = 20;
const GRACEFUL_SHUTDOWN_TIMEOUT_SECS: u64 = 10;
const STDERR_RING_CAP_BYTES: usize = 16 * 1024;
const MILLIS_PER_DAY: i64 = 86_400_000;

const PHASE_WARMUP: u8 = 0;
const PHASE_MEASURED: u8 = 1;
const PHASE_STOP: u8 = 2;

/// Configuration for running Benchmark 2 (sustained burst + 9-endpoint queries + RSS audit).
#[derive(Debug, Clone)]
pub struct BurstConfig {
    pub data_dir: PathBuf,
    pub server_bin: Option<PathBuf>,
    pub server_url: Option<String>,
    pub server_pid: Option<u32>,
    pub warmup_secs: u64,
    pub duration_secs: u64,
    pub target_eps: u64,
}

/// Parsed Linux `/proc/<pid>/status` memory fields in exact bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ProcStatusMemory {
    pub vm_rss_bytes: Option<u64>,
    pub vm_hwm_bytes: Option<u64>,
}

/// Parses Linux `/proc/<pid>/status` text for `VmRSS:` and `VmHWM:` (converting kB -> bytes).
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

/// Reads `/proc/<pid>/status` on Linux and extracts `VmRSS` & kernel-exact peak `VmHWM`.
pub fn read_proc_status_memory(pid: u32) -> Option<ProcStatusMemory> {
    let contents = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let parsed = parse_proc_status_memory(&contents);
    if parsed.vm_rss_bytes.is_some() || parsed.vm_hwm_bytes.is_some() {
        Some(parsed)
    } else {
        None
    }
}

/// Targeted single-PID memory sampler combining Linux `/proc/<pid>/status` (`VmHWM`, `VmRSS`)
/// with `sysinfo` (`System::new()` + targeted `ProcessesToUpdate::Some` — NEVER `System::new_all()`).
pub struct MemorySampler {
    pid: u32,
    sys: Option<System>,
    samples: u64,
    peak_vm_hwm_bytes: Option<u64>,
    peak_vm_rss_bytes: Option<u64>,
    peak_sysinfo_rss_bytes: Option<u64>,
    final_vm_rss_bytes: Option<u64>,
}

impl MemorySampler {
    pub fn new(pid: u32) -> Self {
        Self {
            pid,
            sys: System::new().ok(),
            samples: 0,
            peak_vm_hwm_bytes: None,
            peak_vm_rss_bytes: None,
            peak_sysinfo_rss_bytes: None,
            final_vm_rss_bytes: None,
        }
    }

    /// Takes one point-in-time memory reading for `self.pid`.
    pub fn sample(&mut self) {
        let mut any = false;

        if let Some(proc_mem) = read_proc_status_memory(self.pid) {
            if let Some(hwm) = proc_mem.vm_hwm_bytes {
                self.peak_vm_hwm_bytes =
                    Some(self.peak_vm_hwm_bytes.map_or(hwm, |cur| cur.max(hwm)));
                any = true;
            }
            if let Some(rss) = proc_mem.vm_rss_bytes {
                self.peak_vm_rss_bytes =
                    Some(self.peak_vm_rss_bytes.map_or(rss, |cur| cur.max(rss)));
                self.final_vm_rss_bytes = Some(rss);
                any = true;
            }
        }

        if let Some(ref mut sys) = self.sys {
            let sys_pid = Pid::from_u32(self.pid);
            sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&[sys_pid]),
                true,
                ProcessRefreshKind::nothing().with_memory(),
            );
            if let Some(proc_info) = sys.process(sys_pid) {
                let mem = proc_info.memory();
                if mem > 0 {
                    self.peak_sysinfo_rss_bytes =
                        Some(self.peak_sysinfo_rss_bytes.map_or(mem, |cur| cur.max(mem)));
                    if self.final_vm_rss_bytes.is_none() {
                        self.final_vm_rss_bytes = Some(mem);
                    }
                    any = true;
                }
            }
        }

        if any {
            self.samples += 1;
        }
    }

    pub fn into_report(self) -> MemoryReport {
        let effective_peak = [
            self.peak_vm_hwm_bytes,
            self.peak_vm_rss_bytes,
            self.peak_sysinfo_rss_bytes,
        ]
        .into_iter()
        .flatten()
        .max();

        MemoryReport {
            monitored: true,
            pid: Some(self.pid),
            samples: self.samples,
            peak_vm_hwm_bytes: self.peak_vm_hwm_bytes,
            peak_vm_rss_bytes: self.peak_vm_rss_bytes,
            peak_sysinfo_rss_bytes: self.peak_sysinfo_rss_bytes,
            final_vm_rss_bytes: self.final_vm_rss_bytes,
            effective_peak_rss_bytes: effective_peak,
        }
    }
}

/// 100% safe-Rust RAII guard for a spawned `ratata-server` child process.
///
/// Guarantees POSIX `SIGTERM` -> up to 10s clean drain wait -> `SIGKILL` fallback on explicit
/// shutdown OR automatic `Drop` (preventing orphaned servers on error, panic, or Ctrl-C/SIGTERM).
pub struct ChildGuard {
    child: Option<Child>,
    pid: u32,
    exit_status: Option<ExitStatus>,
    stderr_buf: Arc<Mutex<VecDeque<u8>>>,
    stderr_thread: Option<thread::JoinHandle<()>>,
}

impl ChildGuard {
    pub fn spawn(server_bin: &Path, data_dir: &Path, bind_addr: &str) -> Result<Self> {
        let mut key_bytes = [0u8; 32];
        rand::rng().fill(&mut key_bytes);
        let encryption_key_hex = hex::encode(key_bytes);

        let mut cmd = Command::new(server_bin);
        cmd.arg("serve")
            .env("MIMALLOC_PURGE_DELAY", "100")
            .env("RATATA_BIND", bind_addr)
            .env("RATATA_DATA_DIR", data_dir)
            .env("RATATA_ADMIN_EMAIL", BENCH_ADMIN_EMAIL)
            .env("RATATA_ADMIN_PASSWORD", BENCH_ADMIN_PASSWORD)
            .env("RATATA_ENCRYPTION_KEY", encryption_key_hex)
            .env("RUST_LOG", "warn")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().with_context(|| {
            format!(
                "failed to spawn ratata-server binary at {}",
                server_bin.display()
            )
        })?;
        let pid = child.id();

        let stderr_buf = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_CAP_BYTES)));
        let stderr_thread = child.stderr.take().map(|mut stderr| {
            let buf_ref = Arc::clone(&stderr_buf);
            thread::Builder::new()
                .name("ratata-bench-stderr".to_owned())
                .spawn(move || {
                    let mut tmp = [0u8; 2048];
                    loop {
                        match stderr.read(&mut tmp) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if let Ok(mut guard) = buf_ref.lock() {
                                    for &b in &tmp[..n] {
                                        if guard.len() >= STDERR_RING_CAP_BYTES {
                                            guard.pop_front();
                                        }
                                        guard.push_back(b);
                                    }
                                }
                            }
                        }
                    }
                })
                .ok()
        });

        Ok(Self {
            child: Some(child),
            pid,
            exit_status: None,
            stderr_buf,
            stderr_thread: stderr_thread.flatten(),
        })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn try_wait(&mut self) -> Result<Option<ExitStatus>> {
        if let Some(status) = self.exit_status {
            return Ok(Some(status));
        }
        if let Some(ref mut child) = self.child {
            if let Some(status) = child
                .try_wait()
                .context("failed to poll ratata-server status")?
            {
                self.exit_status = Some(status);
                self.child = None;
                return Ok(Some(status));
            }
        }
        Ok(None)
    }

    pub fn stderr_snippet(&self) -> String {
        self.stderr_buf
            .lock()
            .map(|g| {
                let bytes: Vec<u8> = g.iter().copied().collect();
                String::from_utf8_lossy(&bytes).into_owned()
            })
            .unwrap_or_default()
    }

    /// Sends POSIX `SIGTERM` via safe `kill -TERM <pid>`, waits up to `timeout` for graceful exit,
    /// and falls back to `child.kill()` + `child.wait()` if still alive.
    pub fn graceful_shutdown(&mut self, timeout: Duration) -> Result<Option<ExitStatus>> {
        if let Some(status) = self.exit_status {
            self.join_stderr();
            return Ok(Some(status));
        }

        if let Some(mut child) = self.child.take() {
            if let Ok(Some(status)) = child.try_wait() {
                self.exit_status = Some(status);
                self.join_stderr();
                return Ok(Some(status));
            }

            // Send POSIX SIGTERM using 100% safe std::process::Command (`#![forbid(unsafe_code)]`).
            let _ = Command::new("kill")
                .args(["-TERM", &self.pid.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();

            let deadline = Instant::now() + timeout;
            let mut final_status = None;
            while Instant::now() < deadline {
                if let Some(status) = child.try_wait()? {
                    final_status = Some(status);
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }

            if final_status.is_none() {
                tracing::warn!(
                    pid = self.pid,
                    "ratata-server did not exit within graceful timeout; forcing SIGKILL"
                );
                let _ = child.kill();
                final_status = Some(child.wait()?);
            }

            self.exit_status = final_status;
            self.join_stderr();
            return Ok(final_status);
        }

        self.join_stderr();
        Ok(self.exit_status)
    }

    fn join_stderr(&mut self) {
        if let Some(h) = self.stderr_thread.take() {
            let _ = h.join();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.graceful_shutdown(Duration::from_secs(GRACEFUL_SHUTDOWN_TIMEOUT_SECS));
    }
}

/// Resolves the `ratata-server` binary path (explicit flag -> sibling exe -> workspace target).
pub fn resolve_server_bin(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(p) = explicit {
        if p.is_file() {
            return Ok(p.to_path_buf());
        }
        bail!("specified --server-bin does not exist: {}", p.display());
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let sibling = dir.join("ratata-server");
            if dir.components().any(|c| c.as_os_str() == "release") {
                candidates.push(sibling);
            }
        }
    }
    candidates.push(PathBuf::from("target/release/ratata-server"));
    candidates.push(manifest_dir.join("../target/release/ratata-server"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("ratata-server"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("ratata-server"));
            }
        }
    }
    candidates.push(PathBuf::from("target/debug/ratata-server"));
    candidates.push(manifest_dir.join("../target/debug/ratata-server"));

    for c in &candidates {
        if c.is_file() {
            return Ok(c.clone());
        }
    }

    bail!(
        "could not locate ratata-server binary (tried: {}); build with `cargo build --release -p ratata-server` or pass `--server-bin <PATH>`",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );
}

#[derive(Default)]
struct IngestWorkerStats {
    batches_measured: u64,
    accepted_measured: u64,
    deduplicated_measured: u64,
    accepted_all_phases: u64,
    intentional_dups_all: u64,
    dedup_mismatches_all: u64,
    clock_skewed_all: u64,
    enc_identity: u64,
    enc_gzip: u64,
    enc_zstd: u64,
    status_202: u64,
    status_429: u64,
    status_4xx_other: u64,
    status_5xx: u64,
    transport_errors: u64,
    latencies_us_measured: Vec<u64>,
}

struct QueryWorkerStats {
    per_endpoint_us: [Vec<u64>; EXPECTED_QUERY_ENDPOINT_COUNT],
    per_endpoint_errors: [u64; EXPECTED_QUERY_ENDPOINT_COUNT],
}

impl Default for QueryWorkerStats {
    fn default() -> Self {
        Self {
            per_endpoint_us: std::array::from_fn(|_| Vec::new()),
            per_endpoint_errors: [0; EXPECTED_QUERY_ENDPOINT_COUNT],
        }
    }
}

struct EndpointMeta {
    name: &'static str,
    method: &'static str,
    path: &'static str,
}

const QUERY_ENDPOINTS: [EndpointMeta; EXPECTED_QUERY_ENDPOINT_COUNT] = [
    EndpointMeta {
        name: "overview",
        method: "GET",
        path: "/api/admin/projects/{pid}/analytics/overview",
    },
    EndpointMeta {
        name: "trends",
        method: "GET",
        path: "/api/admin/projects/{pid}/analytics/trends",
    },
    EndpointMeta {
        name: "acquisition",
        method: "GET",
        path: "/api/admin/projects/{pid}/analytics/acquisition",
    },
    EndpointMeta {
        name: "funnels",
        method: "POST",
        path: "/api/admin/projects/{pid}/analytics/funnels",
    },
    EndpointMeta {
        name: "retention",
        method: "POST",
        path: "/api/admin/projects/{pid}/analytics/retention",
    },
    EndpointMeta {
        name: "events",
        method: "GET",
        path: "/api/admin/projects/{pid}/events?limit=50",
    },
    EndpointMeta {
        name: "persons",
        method: "GET",
        path: "/api/admin/projects/{pid}/persons?limit=50",
    },
    EndpointMeta {
        name: "experiment_results",
        method: "GET",
        path: "/api/admin/projects/{pid}/experiments/{eid}/results",
    },
    EndpointMeta {
        name: "flags_evaluate",
        method: "POST",
        path: "/api/v1/flags/evaluate",
    },
];

/// Executes Benchmark 2 against a seeded `data_dir` (either spawning the real `ratata-server`
/// binary or targeting an external `--server-url`).
pub async fn run_burst(config: &BurstConfig, cancel: Arc<AtomicBool>) -> Result<BurstReport> {
    if config.duration_secs == 0 {
        bail!("duration_secs must be > 0");
    }
    if config.target_eps == 0 {
        bail!("target_eps must be > 0");
    }

    let meta = BenchMetadata::load_from_dir(&config.data_dir)?;
    let events_db_path = config.data_dir.join("events.db");
    let local_db_exists = events_db_path.is_file();

    // Read exact pre-burst DB counts BEFORE launching child server.
    let (pre_burst_events, pre_burst_dedup) = if local_db_exists && config.server_url.is_none() {
        read_events_db_counts(&events_db_path)?
    } else {
        (meta.target_events, meta.target_events)
    };

    // Spawn child `ratata-server` OR target external `--server-url`.
    let mut child_guard: Option<ChildGuard> = None;
    let base_url: String;
    let monitor_pid: Option<u32>;

    if let Some(ref ext_url) = config.server_url {
        base_url = ext_url.trim_end_matches('/').to_owned();
        monitor_pid = config.server_pid;
    } else {
        let bin = resolve_server_bin(config.server_bin.as_deref())?;
        let port = pick_ephemeral_port()?;
        let bind_addr = format!("127.0.0.1:{port}");
        base_url = format!("http://{bind_addr}");
        tracing::info!(
            server_bin = %bin.display(),
            bind = %bind_addr,
            data_dir = %config.data_dir.display(),
            "spawning real ratata-server child process"
        );
        let guard = ChildGuard::spawn(&bin, &config.data_dir, &bind_addr)?;
        monitor_pid = Some(guard.pid());
        child_guard = Some(guard);
    }

    // Shared HTTP/1.1 keep-alive clients (isolated pools for ingest vs dashboard queries).
    let ingest_client = reqwest::Client::builder()
        .http1_only()
        .tcp_nodelay(true)
        .pool_max_idle_per_host(INGEST_WORKER_COUNT + 4)
        .timeout(Duration::from_secs(15))
        .build()
        .context("failed to build ingest HTTP client")?;

    let query_client = reqwest::Client::builder()
        .http1_only()
        .tcp_nodelay(true)
        .pool_max_idle_per_host(QUERY_WORKER_COUNT + 4)
        .timeout(Duration::from_secs(30))
        .build()
        .context("failed to build query HTTP client")?;

    // Wait for `GET /healthz` -> 200 OK (failing fast with captured stderr if child exits early).
    wait_for_healthz(&query_client, &base_url, &mut child_guard, &cancel).await?;
    tracing::info!(base_url = %base_url, pid = ?monitor_pid, "ratata-server healthy; starting burst & concurrent query workload");

    let mut memory_sampler = monitor_pid.map(MemorySampler::new);
    if let Some(ref mut sampler) = memory_sampler {
        sampler.sample();
    }

    let phase = Arc::new(AtomicU8::new(PHASE_WARMUP));
    let meta_arc = Arc::new(meta);
    let base_url_arc = Arc::new(base_url);

    // Spawn 10 concurrent ingest burst workers.
    let mut ingest_handles = Vec::with_capacity(INGEST_WORKER_COUNT);
    for worker_id in 0..INGEST_WORKER_COUNT {
        let client = ingest_client.clone();
        let url = Arc::clone(&base_url_arc);
        let meta_c = Arc::clone(&meta_arc);
        let phase_c = Arc::clone(&phase);
        let cancel_c = Arc::clone(&cancel);
        let target_eps = config.target_eps;

        ingest_handles.push(tokio::spawn(async move {
            run_ingest_worker(
                worker_id, client, url, meta_c, phase_c, cancel_c, target_eps,
            )
            .await
        }));
    }

    // Spawn 2 concurrent dashboard & public flag query workers cycling all 9 endpoints.
    let mut query_handles = Vec::with_capacity(QUERY_WORKER_COUNT);
    for worker_id in 0..QUERY_WORKER_COUNT {
        let client = query_client.clone();
        let url = Arc::clone(&base_url_arc);
        let meta_c = Arc::clone(&meta_arc);
        let phase_c = Arc::clone(&phase);
        let cancel_c = Arc::clone(&cancel);
        query_handles.push(tokio::spawn(async move {
            run_query_worker(worker_id, client, url, meta_c, phase_c, cancel_c).await
        }));
    }

    let mut server_crashes = 0u64;
    let tick = Duration::from_millis(MONITOR_TICK_MS);

    // Warmup phase
    let warmup_end = Instant::now() + Duration::from_secs(config.warmup_secs);
    while Instant::now() < warmup_end && !cancel.load(Ordering::Relaxed) {
        tokio::time::sleep(tick.min(warmup_end.saturating_duration_since(Instant::now()))).await;
        if let Some(ref mut sampler) = memory_sampler {
            sampler.sample();
        }
        if let Some(ref mut guard) = child_guard {
            if let Some(status) = guard.try_wait()? {
                server_crashes += 1;
                tracing::error!(
                    status = ?status,
                    stderr = %guard.stderr_snippet(),
                    "ratata-server exited unexpectedly during warmup"
                );
                break;
            }
        }
    }

    // Measured phase
    let measured_start = Instant::now();
    if server_crashes == 0 && !cancel.load(Ordering::Relaxed) {
        phase.store(PHASE_MEASURED, Ordering::Release);
        let measured_end = measured_start + Duration::from_secs(config.duration_secs);
        while Instant::now() < measured_end && !cancel.load(Ordering::Relaxed) {
            tokio::time::sleep(tick.min(measured_end.saturating_duration_since(Instant::now())))
                .await;
            if let Some(ref mut sampler) = memory_sampler {
                sampler.sample();
            }
            if let Some(ref mut guard) = child_guard {
                if let Some(status) = guard.try_wait()? {
                    server_crashes += 1;
                    tracing::error!(
                        status = ?status,
                        stderr = %guard.stderr_snippet(),
                        "ratata-server exited unexpectedly during measured burst"
                    );
                    break;
                }
            }
        }
    }

    let measured_secs = measured_start.elapsed().as_secs_f64().max(1e-6);
    phase.store(PHASE_STOP, Ordering::Release);

    // Wait for all in-flight worker requests to finish cleanly BEFORE sampling final RSS & shutting down.
    let mut total_ingest = IngestWorkerStats::default();
    for handle in ingest_handles {
        let stats = handle.await.context("ingest worker task panicked")?;
        total_ingest.batches_measured += stats.batches_measured;
        total_ingest.accepted_measured += stats.accepted_measured;
        total_ingest.deduplicated_measured += stats.deduplicated_measured;
        total_ingest.accepted_all_phases += stats.accepted_all_phases;
        total_ingest.intentional_dups_all += stats.intentional_dups_all;
        total_ingest.dedup_mismatches_all += stats.dedup_mismatches_all;
        total_ingest.clock_skewed_all += stats.clock_skewed_all;
        total_ingest.enc_identity += stats.enc_identity;
        total_ingest.enc_gzip += stats.enc_gzip;
        total_ingest.enc_zstd += stats.enc_zstd;
        total_ingest.status_202 += stats.status_202;
        total_ingest.status_429 += stats.status_429;
        total_ingest.status_4xx_other += stats.status_4xx_other;
        total_ingest.status_5xx += stats.status_5xx;
        total_ingest.transport_errors += stats.transport_errors;
        total_ingest
            .latencies_us_measured
            .extend_from_slice(&stats.latencies_us_measured);
    }

    let mut total_query = QueryWorkerStats::default();
    for handle in query_handles {
        let stats = handle.await.context("query worker task panicked")?;
        for idx in 0..EXPECTED_QUERY_ENDPOINT_COUNT {
            total_query.per_endpoint_us[idx].extend_from_slice(&stats.per_endpoint_us[idx]);
            total_query.per_endpoint_errors[idx] += stats.per_endpoint_errors[idx];
        }
    }

    // CRITICAL: Capture final kernel `/proc/<pid>/status` (`VmHWM` + `VmRSS`) + `sysinfo`
    // IMMEDIATELY BEFORE sending SIGTERM!
    if let Some(ref mut sampler) = memory_sampler {
        sampler.sample();
    }
    let memory_report = match memory_sampler {
        Some(s) => s.into_report(),
        None => MemoryReport::default(),
    };

    // Graceful SIGTERM shutdown and exit-code check (managed child mode).
    let (server_exit_code, server_clean_exit) = if let Some(mut guard) = child_guard {
        let status =
            guard.graceful_shutdown(Duration::from_secs(GRACEFUL_SHUTDOWN_TIMEOUT_SECS))?;
        let code = status.and_then(|s| s.code());
        let clean = status.is_some_and(|s| s.success()) && server_crashes == 0;
        if !clean {
            tracing::error!(
                exit_code = ?code,
                stderr = %guard.stderr_snippet(),
                "ratata-server did not exit cleanly"
            );
        }
        (code, clean)
    } else {
        (Some(0), server_crashes == 0)
    };

    if cancel.load(Ordering::Relaxed) {
        bail!("benchmark burst cancelled by signal");
    }

    // Post-burst direct SQLite exact-count verification (after child exits cleanly).
    let (
        post_burst_db_verified,
        post_burst_events,
        post_burst_dedup,
        db_events_exact,
        db_dedup_exact,
    ) = if local_db_exists && config.server_url.is_none() {
        let (post_ev, post_dd) = read_events_db_counts(&events_db_path)?;
        let expected_ev = pre_burst_events + total_ingest.accepted_all_phases;
        let expected_dd = pre_burst_dedup + total_ingest.accepted_all_phases;
        (
            true,
            Some(post_ev),
            Some(post_dd),
            post_ev == expected_ev,
            post_dd == expected_dd,
        )
    } else {
        (false, None, None, true, true)
    };

    let ingest_latency = LatencySummary::from_micros(&total_ingest.latencies_us_measured);

    let mut all_query_us: Vec<u64> = Vec::new();
    let mut query_endpoints = Vec::with_capacity(EXPECTED_QUERY_ENDPOINT_COUNT);
    let mut query_total_errors_all = 0u64;
    for idx in 0..EXPECTED_QUERY_ENDPOINT_COUNT {
        let samples = &total_query.per_endpoint_us[idx];
        all_query_us.extend_from_slice(samples);
        let errs = total_query.per_endpoint_errors[idx];
        query_total_errors_all += errs;
        query_endpoints.push(EndpointLatencyReport {
            name: QUERY_ENDPOINTS[idx].name.to_owned(),
            method: QUERY_ENDPOINTS[idx].method.to_owned(),
            path: QUERY_ENDPOINTS[idx].path.to_owned(),
            errors: errs,
            latency: LatencySummary::from_micros(samples),
        });
    }
    let query_aggregate_latency = LatencySummary::from_micros(&all_query_us);
    let query_total_requests_measured = query_aggregate_latency.count;

    let measured_total_events = total_ingest.accepted_measured + total_ingest.deduplicated_measured;
    let achieved_eps = (measured_total_events as f64) / measured_secs;

    let dedup_accuracy_pct = if total_ingest.intentional_dups_all == 0 {
        0.0
    } else if total_ingest.dedup_mismatches_all == 0 && db_events_exact && db_dedup_exact {
        100.0
    } else {
        let total_batches = total_ingest.status_202.max(1);
        let ok_batches = total_batches.saturating_sub(total_ingest.dedup_mismatches_all);
        ((ok_batches as f64) / (total_batches as f64)) * 100.0
    };

    Ok(BurstReport {
        target_eps: config.target_eps,
        warmup_secs: config.warmup_secs,
        measured_secs,
        ingest_batches_sent_measured: total_ingest.batches_measured,
        ingest_events_accepted_measured: total_ingest.accepted_measured,
        ingest_events_deduplicated_measured: total_ingest.deduplicated_measured,
        achieved_eps,
        intentional_duplicates_sent_all: total_ingest.intentional_dups_all,
        dedup_mismatches_all: total_ingest.dedup_mismatches_all,
        dedup_accuracy_pct,
        clock_skewed_events_sent_all: total_ingest.clock_skewed_all,
        encoding_identity_batches: total_ingest.enc_identity,
        encoding_gzip_batches: total_ingest.enc_gzip,
        encoding_zstd_batches: total_ingest.enc_zstd,
        status_202: total_ingest.status_202,
        status_429: total_ingest.status_429,
        status_4xx_other: total_ingest.status_4xx_other,
        status_5xx: total_ingest.status_5xx,
        transport_errors: total_ingest.transport_errors,
        ingest_latency,
        query_aggregate_latency,
        query_endpoints,
        query_total_requests_measured,
        query_total_errors_all,
        memory: memory_report,
        server_crashes,
        server_exit_code,
        server_clean_exit,
        pre_burst_events,
        total_unique_accepted_all_phases: total_ingest.accepted_all_phases,
        post_burst_db_verified,
        post_burst_events,
        post_burst_dedup,
        db_events_exact_match: db_events_exact,
        db_dedup_exact_match: db_dedup_exact,
    })
}

async fn run_ingest_worker(
    worker_id: usize,
    client: reqwest::Client,
    base_url: Arc<String>,
    meta: Arc<BenchMetadata>,
    phase: Arc<AtomicU8>,
    cancel: Arc<AtomicBool>,
    target_eps: u64,
) -> IngestWorkerStats {
    const BURST_EVENTS: [&str; 4] = [
        "$pageview",
        "button_clicked",
        "feature_used",
        "signup_started",
    ];
    let mut stats = IngestWorkerStats::default();
    let mut ack_ring: VecDeque<Uuid> = VecDeque::with_capacity(128);
    let mut zstd_comp = zstd::bulk::Compressor::new(1).ok();

    let batches_per_sec = (target_eps as f64) / (INGEST_BATCH_SIZE as f64);
    let interval = Duration::from_secs_f64((INGEST_WORKER_COUNT as f64) / batches_per_sec.max(0.1));
    let stagger = Duration::from_secs_f64(
        interval.as_secs_f64() * (worker_id as f64) / (INGEST_WORKER_COUNT as f64),
    );
    let mut next_tick = Instant::now() + stagger;
    let url = format!("{base_url}/api/v1/batch");
    let mut batch_seq: u64 = 0;

    while phase.load(Ordering::Acquire) != PHASE_STOP && !cancel.load(Ordering::Relaxed) {
        let now_inst = Instant::now();
        if next_tick > now_inst {
            let mut remaining = next_tick - now_inst;
            while !remaining.is_zero() {
                if phase.load(Ordering::Acquire) == PHASE_STOP || cancel.load(Ordering::Relaxed) {
                    return stats;
                }
                let step = remaining.min(Duration::from_millis(50));
                tokio::time::sleep(step).await;
                remaining = remaining.saturating_sub(step);
            }
        }

        let req_phase = phase.load(Ordering::Acquire);
        if req_phase == PHASE_STOP || cancel.load(Ordering::Relaxed) {
            break;
        }

        let after_wait = Instant::now();
        next_tick += interval;
        if after_wait > next_tick + interval.saturating_mul(4) {
            next_tick = after_wait + interval;
        }

        // Exact 10.0% intentional duplicates (alternating 3 and 2 out of 25 events)
        // and exact 5.0% clock-skewed payloads (+1h fast clock + matching sent_at).
        let n_dups: usize = if (batch_seq & 1) == 0 { 3 } else { 2 };
        let n_fresh: usize = INGEST_BATCH_SIZE - n_dups;
        let n_skew: usize = if batch_seq.is_multiple_of(4) { 2 } else { 1 };

        let now_utc = Utc::now();
        let batch_sent_at = now_utc.to_rfc3339();
        let skewed_ts = (now_utc + ChronoDuration::hours(1)).to_rfc3339();
        let skewed_sent_at =
            (now_utc + ChronoDuration::hours(1) + ChronoDuration::seconds(2)).to_rfc3339();
        let retry_sent_at = (now_utc + ChronoDuration::seconds(15)).to_rfc3339();

        let mut events = Vec::with_capacity(INGEST_BATCH_SIZE);
        let mut fresh_uuids = Vec::with_capacity(n_fresh);

        for i in 0..n_fresh {
            let u = Uuid::now_v7();
            fresh_uuids.push(u);

            let did = if !meta.sample_distinct_ids.is_empty() && (i % 5) != 0 {
                let idx = ((batch_seq as usize) * 7 + worker_id * 13 + i)
                    % meta.sample_distinct_ids.len();
                meta.sample_distinct_ids[idx].clone()
            } else {
                format!(
                    "burst_u_{worker_id}_{}",
                    (batch_seq * 31 + i as u64) % 50_000
                )
            };

            let ev_name = BURST_EVENTS[((batch_seq as usize) + i) % BURST_EVENTS.len()].to_owned();
            let is_skewed = i < n_skew;
            let (ts_str, ev_sent_at) = if is_skewed {
                (skewed_ts.clone(), Some(skewed_sent_at.clone()))
            } else {
                (now_utc.to_rfc3339(), None)
            };

            let mut props = PropertyMap::new();
            props.insert("$lib".to_owned(), Value::String("ratata-web".to_owned()));
            props.insert("$browser".to_owned(), Value::String("Chrome".to_owned()));
            props.insert("$os".to_owned(), Value::String("macOS".to_owned()));
            props.insert(
                "$pathname".to_owned(),
                Value::String(
                    if (i & 1) == 0 {
                        "/dashboard"
                    } else {
                        "/pricing"
                    }
                    .to_owned(),
                ),
            );

            events.push(IngestEvent {
                uuid: Some(u),
                event: ev_name,
                distinct_id: did,
                timestamp: Some(ts_str),
                offset: None,
                sent_at: ev_sent_at,
                seq: Some(batch_seq * 100 + i as u64),
                properties: props,
                set: None,
                set_once: None,
            });
        }

        // Intentional duplicate UUID retries (10% of events, re-sent with shifted `sent_at`):
        // Uses ONLY previously acknowledged UUIDs from this worker's private ring (or intra-batch
        // fresh UUIDs on batch 0 before any acks exist) so expected (accepted, deduplicated) is
        // 100% deterministic with zero concurrent-batch race ambiguity!
        for d in 0..n_dups {
            let dup_uuid = if ack_ring.len() >= n_dups {
                let idx = ((batch_seq as usize) + d) % ack_ring.len();
                ack_ring[idx]
            } else {
                fresh_uuids[d]
            };
            let did = if !meta.sample_distinct_ids.is_empty() {
                meta.sample_distinct_ids[d % meta.sample_distinct_ids.len()].clone()
            } else {
                format!("burst_retry_{worker_id}_{d}")
            };
            let mut props = PropertyMap::new();
            props.insert("$lib".to_owned(), Value::String("ratata-web".to_owned()));
            props.insert("retry".to_owned(), Value::Bool(true));

            events.push(IngestEvent {
                uuid: Some(dup_uuid),
                event: "$pageview".to_owned(),
                distinct_id: did,
                timestamp: Some(now_utc.to_rfc3339()),
                offset: None,
                sent_at: Some(retry_sent_at.clone()),
                seq: Some(batch_seq * 100 + (n_fresh + d) as u64),
                properties: props,
                set: None,
                set_once: None,
            });
        }

        let payload = IngestBatch {
            api_key: None,
            sent_at: Some(batch_sent_at),
            batch: events,
        };
        let Ok(raw_json) = serde_json::to_vec(&payload) else {
            stats.transport_errors += 1;
            batch_seq += 1;
            continue;
        };

        // Content-Encoding mix: 50% identity, 25% gzip, 25% zstd
        let enc_slot = (batch_seq + worker_id as u64) % 4;
        let (body_bytes, encoding_hdr) = match enc_slot {
            0 | 1 => (raw_json, None),
            2 => {
                let mut enc =
                    GzEncoder::new(Vec::with_capacity(raw_json.len() / 2), Compression::fast());
                if enc.write_all(&raw_json).is_ok() {
                    if let Ok(gz) = enc.finish() {
                        (gz, Some("gzip"))
                    } else {
                        (raw_json, None)
                    }
                } else {
                    (raw_json, None)
                }
            }
            _ => {
                let compressed = zstd_comp
                    .as_mut()
                    .and_then(|c| c.compress(&raw_json).ok())
                    .or_else(|| zstd::bulk::compress(&raw_json, 1).ok());
                match compressed {
                    Some(zs) => (zs, Some("zstd")),
                    None => (raw_json, None),
                }
            }
        };

        let mut req_builder = client
            .post(&url)
            .header("X-Ratata-Api-Key", &meta.public_key)
            .header(CONTENT_TYPE, "application/json");
        if let Some(enc) = encoding_hdr {
            req_builder = req_builder.header(CONTENT_ENCODING, enc);
        }

        let t0 = Instant::now();
        let resp_res = req_builder.body(body_bytes).send().await;

        match resp_res {
            Ok(resp) => {
                let status = resp.status();
                if status == StatusCode::ACCEPTED {
                    stats.status_202 += 1;
                    match resp.json::<IngestResponse>().await {
                        Ok(parsed) => {
                            let elapsed_us = t0.elapsed().as_micros().min(u64::MAX as u128) as u64;
                            stats.accepted_all_phases += parsed.accepted as u64;
                            stats.intentional_dups_all += n_dups as u64;
                            stats.clock_skewed_all += n_skew as u64;
                            if parsed.accepted != n_fresh || parsed.deduplicated != n_dups {
                                stats.dedup_mismatches_all += 1;
                                tracing::error!(
                                    worker_id,
                                    batch_seq,
                                    expected_accepted = n_fresh,
                                    actual_accepted = parsed.accepted,
                                    expected_dedup = n_dups,
                                    actual_dedup = parsed.deduplicated,
                                    "deduplication count mismatch in 202 Accepted response"
                                );
                            }
                            for u in fresh_uuids {
                                if ack_ring.len() >= 128 {
                                    ack_ring.pop_front();
                                }
                                ack_ring.push_back(u);
                            }
                            if req_phase == PHASE_MEASURED {
                                stats.batches_measured += 1;
                                stats.accepted_measured += parsed.accepted as u64;
                                stats.deduplicated_measured += parsed.deduplicated as u64;
                                stats.latencies_us_measured.push(elapsed_us);
                                match encoding_hdr {
                                    None => stats.enc_identity += 1,
                                    Some("gzip") => stats.enc_gzip += 1,
                                    Some("zstd") => stats.enc_zstd += 1,
                                    _ => {}
                                }
                            }
                        }
                        Err(e) => {
                            stats.transport_errors += 1;
                            tracing::error!(error = %e, "failed to parse 202 IngestResponse JSON");
                        }
                    }
                } else if status == StatusCode::TOO_MANY_REQUESTS {
                    stats.status_429 += 1;
                } else if status.is_server_error() {
                    stats.status_5xx += 1;
                } else {
                    stats.status_4xx_other += 1;
                }
            }
            Err(e) => {
                if phase.load(Ordering::Acquire) != PHASE_STOP && !cancel.load(Ordering::Relaxed) {
                    stats.transport_errors += 1;
                    tracing::error!(worker_id, error = %e, "ingest HTTP request failed");
                }
            }
        }

        batch_seq += 1;
    }

    stats
}

async fn run_query_worker(
    worker_id: usize,
    client: reqwest::Client,
    base_url: Arc<String>,
    meta: Arc<BenchMetadata>,
    phase: Arc<AtomicU8>,
    cancel: Arc<AtomicBool>,
) -> QueryWorkerStats {
    let mut stats = QueryWorkerStats::default();
    let pid = meta.project_id;
    let eid = meta.experiment_id;
    let to_ms = meta.seed_now_ms;
    let from_30d = to_ms - 29 * MILLIS_PER_DAY;
    let from_14d = to_ms - 13 * MILLIS_PER_DAY;
    let admin_bearer = format!("Bearer {}", meta.secret_key);

    let url_overview = format!(
        "{base_url}/api/admin/projects/{pid}/analytics/overview?from_ms={from_30d}&to_ms={to_ms}"
    );
    let url_trends_pv = format!(
        "{base_url}/api/admin/projects/{pid}/analytics/trends?event=%24pageview&from_ms={from_30d}&to_ms={to_ms}&interval=day&math=total"
    );
    let url_trends_signup = format!(
        "{base_url}/api/admin/projects/{pid}/analytics/trends?event=signup_completed&from_ms={from_30d}&to_ms={to_ms}&interval=day&math=total"
    );
    let url_acquisition = format!(
        "{base_url}/api/admin/projects/{pid}/analytics/acquisition?from_ms={from_30d}&to_ms={to_ms}"
    );
    let url_funnels = format!("{base_url}/api/admin/projects/{pid}/analytics/funnels");
    let url_retention = format!("{base_url}/api/admin/projects/{pid}/analytics/retention");
    let url_events = format!("{base_url}/api/admin/projects/{pid}/events?limit=50");
    let url_persons = format!("{base_url}/api/admin/projects/{pid}/persons?limit=50");
    let url_exp_results = format!("{base_url}/api/admin/projects/{pid}/experiments/{eid}/results");
    let url_flags_eval = format!("{base_url}/api/v1/flags/evaluate");

    let funnel_body = json!({
        "steps": [
            { "event": "signup_started" },
            { "event": "signup_completed" },
            { "event": "onboarding_completed" },
            { "event": "purchase_completed" }
        ],
        "from_ms": from_14d,
        "to_ms": to_ms,
        "order_type": "ordered",
        "window_seconds": 604800
    });

    let retention_body = json!({
        "target_event": "$pageview",
        "from_ms": from_14d,
        "to_ms": to_ms,
        "period": "day",
        "periods_count": 8,
        "retention_type": "first_time",
        "window_type": "fixed"
    });

    // Offset Worker 1 across the 9 endpoints so both workers exercise all 9 continuously without lockstep.
    let mut step_counter: usize = if worker_id == 0 { 0 } else { 4 };
    let mut trends_toggle: usize = worker_id;

    while phase.load(Ordering::Acquire) != PHASE_STOP && !cancel.load(Ordering::Relaxed) {
        let req_phase = phase.load(Ordering::Acquire);
        if req_phase == PHASE_STOP || cancel.load(Ordering::Relaxed) {
            break;
        }
        let ep_idx = step_counter % EXPECTED_QUERY_ENDPOINT_COUNT;
        step_counter += 1;

        let t0 = Instant::now();
        let outcome: Result<()> = async {
            match ep_idx {
                0 => {
                    // 1. GET analytics/overview
                    let resp = client
                        .get(&url_overview)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("overview HTTP {}", resp.status()))
                    } else {
                        let body: OverviewResponse = resp.json().await?;
                        if body.total_events == 0
                            || body.total_persons == 0
                            || body.top_events.is_empty()
                        {
                            Err(anyhow::anyhow!("overview returned empty metrics"))
                        } else {
                            Ok(())
                        }
                    }
                }
                1 => {
                    // 2. GET analytics/trends (alternating `$pageview` and `signup_completed`)
                    let url = if (trends_toggle & 1) == 0 {
                        &url_trends_pv
                    } else {
                        &url_trends_signup
                    };
                    trends_toggle += 1;
                    let resp = client
                        .get(url)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("trends HTTP {}", resp.status()))
                    } else {
                        let body: TrendsResponse = resp.json().await?;
                        if body.series.is_empty() || body.series[0].total <= 0.0 {
                            Err(anyhow::anyhow!("trends returned empty/zero series"))
                        } else {
                            Ok(())
                        }
                    }
                }
                2 => {
                    // 3. GET analytics/acquisition
                    let resp = client
                        .get(&url_acquisition)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("acquisition HTTP {}", resp.status()))
                    } else {
                        let body: AcquisitionResponse = resp.json().await?;
                        if body.utm_sources.is_empty() || body.landing_pages.is_empty() {
                            Err(anyhow::anyhow!("acquisition returned empty breakdown"))
                        } else {
                            Ok(())
                        }
                    }
                }
                3 => {
                    // 4. POST analytics/funnels (4-step ordered, 14d range, 7d window)
                    let resp = client
                        .post(&url_funnels)
                        .header(AUTHORIZATION, &admin_bearer)
                        .json(&funnel_body)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("funnels HTTP {}", resp.status()))
                    } else {
                        let body: FunnelResponse = resp.json().await?;
                        if body.steps.len() != 4
                            || body.steps[0].count == 0
                            || body.steps[3].count == 0
                        {
                            Err(anyhow::anyhow!(
                                "funnels returned invalid/zero conversion counts"
                            ))
                        } else {
                            Ok(())
                        }
                    }
                }
                4 => {
                    // 5. POST analytics/retention (7-day cohort retention on `$pageview`, 14d range)
                    let resp = client
                        .post(&url_retention)
                        .header(AUTHORIZATION, &admin_bearer)
                        .json(&retention_body)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("retention HTTP {}", resp.status()))
                    } else {
                        let body: RetentionResponse = resp.json().await?;
                        if body.cohorts.is_empty() || !body.cohorts.iter().any(|c| c.size > 0) {
                            Err(anyhow::anyhow!("retention returned empty cohorts"))
                        } else {
                            Ok(())
                        }
                    }
                }
                5 => {
                    // 6. GET events?limit=50
                    let resp = client
                        .get(&url_events)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("events HTTP {}", resp.status()))
                    } else {
                        let body: CursorPage<Value> = resp.json().await?;
                        if body.items.is_empty() {
                            Err(anyhow::anyhow!("events explorer returned 0 items"))
                        } else {
                            Ok(())
                        }
                    }
                }
                6 => {
                    // 7. GET persons?limit=50
                    let resp = client
                        .get(&url_persons)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("persons HTTP {}", resp.status()))
                    } else {
                        let body: CursorPage<Value> = resp.json().await?;
                        if body.items.is_empty() {
                            Err(anyhow::anyhow!("persons explorer returned 0 items"))
                        } else {
                            Ok(())
                        }
                    }
                }
                7 => {
                    // 8. GET experiments/{eid}/results
                    let resp = client
                        .get(&url_exp_results)
                        .header(AUTHORIZATION, &admin_bearer)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("experiment_results HTTP {}", resp.status()))
                    } else {
                        let body: ExperimentResultsResponse = resp.json().await?;
                        if body.total_exposures == 0 {
                            Err(anyhow::anyhow!("experiment_results returned 0 exposures"))
                        } else {
                            Ok(())
                        }
                    }
                }
                _ => {
                    // 9. POST /api/v1/flags/evaluate (public `rat_pk_*` key)
                    let did = if !meta.sample_distinct_ids.is_empty() {
                        &meta.sample_distinct_ids[step_counter % meta.sample_distinct_ids.len()]
                    } else {
                        "anon_0000000"
                    };
                    let body_req = json!({
                        "distinct_id": did,
                        "person_properties": {
                            "plan": "pro",
                            "$browser": "Chrome",
                            "$os": "macOS"
                        }
                    });
                    let resp = client
                        .post(&url_flags_eval)
                        .header("X-Ratata-Api-Key", &meta.public_key)
                        .json(&body_req)
                        .send()
                        .await?;
                    if resp.status() != StatusCode::OK {
                        Err(anyhow::anyhow!("flags_evaluate HTTP {}", resp.status()))
                    } else {
                        let body: FlagsEvaluateResponse = resp.json().await?;
                        if body.errors_while_computing_flags
                            || !body.flags.contains_key("checkout-exp")
                            || !body.flags.contains_key("dark-mode")
                        {
                            Err(anyhow::anyhow!(
                                "flags_evaluate returned missing flags or compute error"
                            ))
                        } else {
                            Ok(())
                        }
                    }
                }
            }
        }
        .await;

        let elapsed_us = t0.elapsed().as_micros().min(u64::MAX as u128) as u64;
        match outcome {
            Ok(()) => {
                if req_phase == PHASE_MEASURED {
                    stats.per_endpoint_us[ep_idx].push(elapsed_us);
                }
            }
            Err(e) => {
                if phase.load(Ordering::Acquire) != PHASE_STOP && !cancel.load(Ordering::Relaxed) {
                    stats.per_endpoint_errors[ep_idx] += 1;
                    tracing::error!(
                        worker_id,
                        endpoint = QUERY_ENDPOINTS[ep_idx].name,
                        error = %e,
                        "dashboard/flag query failed"
                    );
                }
            }
        }
    }

    stats
}

async fn wait_for_healthz(
    client: &reqwest::Client,
    base_url: &str,
    child_guard: &mut Option<ChildGuard>,
    cancel: &Arc<AtomicBool>,
) -> Result<()> {
    let url = format!("{base_url}/healthz");
    let deadline = Instant::now() + Duration::from_secs(HEALTHZ_TIMEOUT_SECS);
    while Instant::now() < deadline {
        if cancel.load(Ordering::Relaxed) {
            bail!("cancelled while waiting for server /healthz");
        }
        if let Some(ref mut guard) = child_guard {
            if let Some(status) = guard.try_wait()? {
                bail!(
                    "ratata-server exited early with {status} before /healthz became ready. stderr:\n{}",
                    guard.stderr_snippet()
                );
            }
        }
        if let Ok(resp) = client.get(&url).send().await {
            if resp.status() == StatusCode::OK {
                if let Ok(val) = resp.json::<Value>().await {
                    if val.get("status").and_then(Value::as_str) == Some("ok") {
                        return Ok(());
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let stderr_info = child_guard
        .as_ref()
        .map(|g| format!("\nstderr:\n{}", g.stderr_snippet()))
        .unwrap_or_default();
    bail!("timed out after {HEALTHZ_TIMEOUT_SECS}s waiting for GET {url}{stderr_info}");
}

fn pick_ephemeral_port() -> Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .context("failed to bind ephemeral loopback port for ratata-server")?;
    let port = listener
        .local_addr()
        .context("failed to inspect ephemeral port")?
        .port();
    drop(listener);
    Ok(port)
}

fn read_events_db_counts(events_db_path: &Path) -> Result<(u64, u64)> {
    let ro = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(events_db_path, ro).with_context(|| {
        format!(
            "failed to open {} read-only for event count verification",
            events_db_path.display()
        )
    })?;
    let events: i64 = conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?;
    let dedup: i64 = conn.query_row("SELECT COUNT(*) FROM event_dedup", [], |r| r.get(0))?;
    Ok((events.max(0) as u64, dedup.max(0) as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proc_status_parser_extracts_exact_vmhwm_and_vmrss() {
        let sample = "\
Name:\tratata-server
State:\tS (sleeping)
Pid:\t12345
VmPeak:\t  412340 kB
VmSize:\t  390120 kB
VmHWM:\t  124560 kB
VmRSS:\t   98304 kB
RssAnon:\t   72000 kB
Threads:\t12
";
        let parsed = parse_proc_status_memory(sample);
        assert_eq!(parsed.vm_hwm_bytes, Some(124_560 * 1024));
        assert_eq!(parsed.vm_rss_bytes, Some(98_304 * 1024));
    }

    #[test]
    fn memory_sampler_reads_live_self_process_rss_and_hwm() {
        let my_pid = std::process::id();
        let mut sampler = MemorySampler::new(my_pid);
        sampler.sample();
        let rep = sampler.into_report();
        assert!(rep.monitored);
        assert_eq!(rep.pid, Some(my_pid));
        assert_eq!(rep.samples, 1);
        assert!(rep.peak_vm_hwm_bytes.unwrap_or(0) > 0);
        assert!(rep.peak_vm_rss_bytes.unwrap_or(0) > 0);
        assert!(rep.peak_sysinfo_rss_bytes.unwrap_or(0) > 0);
        assert!(rep.effective_peak_rss_bytes.unwrap_or(0) >= rep.peak_vm_rss_bytes.unwrap_or(0));
    }
}
