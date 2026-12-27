//! `ratata-bench` CLI binary entrypoint (Benchmark 1 seeder + Benchmark 2 sustained burst
//! & 9-endpoint concurrent query harness + hard SLA gate evaluator).
//!
//! Hygiene & safety invariants:
//! - `#![forbid(unsafe_code)]`
//! - `#[global_allocator]` (`mimalloc::MiMalloc`) strictly in `main.rs` (NEVER in `lib.rs`)
//! - Manual `fn main() -> ExitCode` sets `SQLITE_TMPDIR` while strictly single-threaded before
//!   Tokio/SQLite initialize, and guarantees every RAII guard (`ChildGuard`, `TempDir`) drops
//!   cleanly on completion, error, or `SIGINT`/`SIGTERM` before returning the exit code.

#![forbid(unsafe_code)]

use anyhow::{bail, Context, Result};
use clap::{Args, Parser, Subcommand};
use ratata_benches::burst::{run_burst, BurstConfig};
use ratata_benches::report::{
    BenchScale, BenchmarkReport, SlaThresholds, DEFAULT_MAX_DISK_BYTES, DEFAULT_MAX_INGEST_P95_MS,
    DEFAULT_MAX_QUERY_P95_MS, DEFAULT_MAX_RSS_BYTES, DEFAULT_MIN_EPS, DEFAULT_TARGET_EPS,
};
use ratata_benches::seeder::{run_seed, SeedConfig};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tempfile::TempDir;
use tracing_subscriber::EnvFilter;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Debug, Parser)]
#[command(
    name = "ratata-bench",
    version,
    about = "Ratata 12M-event 90-day saturation seeder, sustained burst & concurrent 9-endpoint query benchmark harness"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Run Benchmark 1 (90-day saturation seed) followed by Benchmark 2 (sustained burst + 9-endpoint queries + RSS audit).
    All(AllArgs),
    /// Run Benchmark 1 only: seed SQLite (`core.db` + `events.db`) and verify disk footprint & counts.
    Seed(SeedArgs),
    /// Run Benchmark 2 only against an existing seeded `--data-dir` (spawning `ratata-server` or targeting `--server-url`).
    Burst(BurstArgs),
}

#[derive(Debug, Clone, Args)]
struct ScaleAndSeedOpts {
    /// Benchmark scale preset (`full` = 12M events / 500k persons / 5k groups; `quick` = 200k / 10k / 200).
    #[arg(long, value_enum, default_value_t = BenchScale::Full)]
    scale: BenchScale,

    /// Override total synthetic events seeded across 90 days.
    #[arg(long)]
    events: Option<u64>,

    /// Override total synthetic persons seeded.
    #[arg(long)]
    persons: Option<u64>,

    /// Override total synthetic B2B groups seeded.
    #[arg(long)]
    groups: Option<u64>,
}

#[derive(Debug, Clone, Args)]
struct BurstTimingOpts {
    /// Warmup duration in seconds before measured latency/throughput window starts.
    #[arg(long)]
    warmup_secs: Option<u64>,

    /// Measured sustained burst duration in seconds.
    #[arg(long)]
    duration_secs: Option<u64>,

    /// Target sustained ingest rate in events/second.
    #[arg(long, default_value_t = DEFAULT_TARGET_EPS)]
    target_eps: u64,

    /// Path to `ratata-server` binary (auto-detected if omitted).
    #[arg(long)]
    server_bin: Option<PathBuf>,

    /// Target an externally running server URL (e.g. Docker 256 MB container) instead of spawning a child process.
    #[arg(long)]
    server_url: Option<String>,

    /// Optional external server PID for `/proc/<pid>/status` + `sysinfo` RSS monitoring when `--server-url` is set.
    #[arg(long)]
    server_pid: Option<u32>,
}

#[derive(Debug, Clone, Args)]
struct ReportAndSlaOpts {
    /// Write structured JSON benchmark report to this file path.
    #[arg(long)]
    report_json: Option<PathBuf>,

    /// Write human-readable Markdown benchmark report to this file path.
    #[arg(long)]
    report_md: Option<PathBuf>,

    /// Hard SLA ceiling for total SQLite disk footprint in bytes (default `< 3,000,000,000` B = `< 3.0 GB`).
    #[arg(long, default_value_t = DEFAULT_MAX_DISK_BYTES)]
    max_disk_bytes: u64,

    /// Hard SLA floor for sustained burst throughput in events/sec (default `>= 500.0`).
    #[arg(long, default_value_t = DEFAULT_MIN_EPS)]
    min_eps: f64,

    /// Hard SLA ceiling for ingest HTTP P95 latency in milliseconds (default `< 50.0`).
    #[arg(long, default_value_t = DEFAULT_MAX_INGEST_P95_MS)]
    max_ingest_p95_ms: f64,

    /// Hard SLA ceiling for dashboard query HTTP P95 latency in milliseconds (default `< 300.0`).
    #[arg(long, default_value_t = DEFAULT_MAX_QUERY_P95_MS)]
    max_query_p95_ms: f64,

    /// Hard SLA ceiling for server peak RSS (`VmHWM`) in bytes (default `< 157,286,400` B = `< 150.0 MiB`).
    #[arg(long, default_value_t = DEFAULT_MAX_RSS_BYTES)]
    max_rss_bytes: u64,
}

impl ReportAndSlaOpts {
    fn thresholds(&self) -> Result<SlaThresholds> {
        let thresholds = SlaThresholds {
            max_disk_bytes: self.max_disk_bytes,
            min_eps: self.min_eps,
            max_ingest_p95_ms: self.max_ingest_p95_ms,
            max_query_p95_ms: self.max_query_p95_ms,
            max_rss_bytes: self.max_rss_bytes,
        };
        thresholds.validate()?;
        Ok(thresholds)
    }
}

#[derive(Debug, Args)]
struct AllArgs {
    #[command(flatten)]
    seed: ScaleAndSeedOpts,

    #[command(flatten)]
    burst: BurstTimingOpts,

    /// Keep seeded SQLite data directory at this path (otherwise uses RAII TempDir and auto-deletes).
    #[arg(long)]
    keep_data: Option<PathBuf>,

    /// Alias for `--keep-data <DIR>` when persisting seeded benchmark data.
    #[arg(long)]
    data_dir: Option<PathBuf>,

    #[command(flatten)]
    report: ReportAndSlaOpts,
}

#[derive(Debug, Args)]
struct SeedArgs {
    #[command(flatten)]
    seed: ScaleAndSeedOpts,

    /// Persist seeded SQLite data directory at this path (otherwise auto-cleaned TempDir).
    #[arg(long)]
    keep_data: Option<PathBuf>,

    /// Target directory to persist seeded SQLite databases (same as `--keep-data`).
    #[arg(long)]
    data_dir: Option<PathBuf>,

    #[command(flatten)]
    report: ReportAndSlaOpts,
}

#[derive(Debug, Args)]
struct BurstArgs {
    /// Scale preset used for default warmup/duration timing (`full` = 3s/30s, `quick` = 2s/10s).
    #[arg(long, value_enum, default_value_t = BenchScale::Full)]
    scale: BenchScale,

    /// Existing seeded data directory containing `core.db`, `events.db`, and `bench_meta.json`.
    #[arg(long)]
    data_dir: PathBuf,

    #[command(flatten)]
    burst: BurstTimingOpts,

    #[command(flatten)]
    report: ReportAndSlaOpts,
}

/// Manages either a user-persisted directory or an RAII auto-cleaned `TempDir`.
struct DataDirLease {
    path: PathBuf,
    _temp: Option<TempDir>,
}

impl DataDirLease {
    fn acquire(keep_data: Option<PathBuf>, data_dir: Option<PathBuf>) -> Result<Self> {
        let persistent = keep_data.or(data_dir);
        match persistent {
            Some(dir) => {
                std::fs::create_dir_all(&dir).with_context(|| {
                    format!("failed to create data directory {}", dir.display())
                })?;
                Ok(Self {
                    path: dir,
                    _temp: None,
                })
            }
            None => {
                let tmp = tempfile::Builder::new()
                    .prefix("ratata-bench-")
                    .tempdir()
                    .context("failed to create temporary benchmark directory")?;
                let path = tmp.path().to_path_buf();
                Ok(Self {
                    path,
                    _temp: Some(tmp),
                })
            }
        }
    }
}

fn main() -> ExitCode {
    init_tracing();
    let cli = Cli::parse();

    match run_cli(cli) {
        Ok(passed) => {
            if passed {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(err) => {
            eprintln!("ERROR: {err:#}");
            ExitCode::FAILURE
        }
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("ratata_benches=info,ratata_bench=info,warn"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .compact()
        .try_init();
}

fn prepare_sqlite_tmpdir_single_threaded(data_dir: &std::path::Path) -> Result<()> {
    let tmp = data_dir.join("tmp");
    std::fs::create_dir_all(&tmp)
        .with_context(|| format!("failed to create SQLITE_TMPDIR at {}", tmp.display()))?;
    std::env::set_var("SQLITE_TMPDIR", &tmp);
    Ok(())
}

fn run_cli(cli: Cli) -> Result<bool> {
    match cli.command {
        Command::All(args) => {
            let thresholds = args.report.thresholds()?;
            let lease = DataDirLease::acquire(args.keep_data, args.data_dir)?;
            prepare_sqlite_tmpdir_single_threaded(&lease.path)?;

            let rt = build_tokio_runtime()?;
            let result = rt.block_on(async {
                let cancel = install_signal_cancel_flag();
                let seed_cfg = SeedConfig::new(
                    &lease.path,
                    args.seed
                        .events
                        .unwrap_or_else(|| args.seed.scale.default_events()),
                    args.seed
                        .persons
                        .unwrap_or_else(|| args.seed.scale.default_persons()),
                    args.seed
                        .groups
                        .unwrap_or_else(|| args.seed.scale.default_groups()),
                );

                let seed_cancel = Arc::clone(&cancel);
                let seed_outcome =
                    tokio::task::spawn_blocking(move || run_seed(&seed_cfg, &seed_cancel))
                        .await
                        .context("seed blocking task panicked")??;

                let burst_cfg = BurstConfig {
                    data_dir: lease.path.clone(),
                    server_bin: args.burst.server_bin,
                    server_url: args.burst.server_url,
                    server_pid: args.burst.server_pid,
                    warmup_secs: args
                        .burst
                        .warmup_secs
                        .unwrap_or_else(|| args.seed.scale.default_warmup_secs()),
                    duration_secs: args
                        .burst
                        .duration_secs
                        .unwrap_or_else(|| args.seed.scale.default_duration_secs()),
                    target_eps: args.burst.target_eps,
                };
                let burst_report = run_burst(&burst_cfg, Arc::clone(&cancel)).await?;

                let report = BenchmarkReport::build(
                    "all",
                    args.seed.scale,
                    thresholds,
                    Some(seed_outcome.report),
                    Some(burst_report),
                );
                emit_report(&report, &args.report)?;
                Ok::<bool, anyhow::Error>(report.all_passed)
            });

            // Explicit drop order: runtime finishes, then DataDirLease drops & cleans TempDir!
            drop(rt);
            drop(lease);
            result
        }
        Command::Seed(args) => {
            let thresholds = args.report.thresholds()?;
            let lease = DataDirLease::acquire(args.keep_data, args.data_dir)?;
            prepare_sqlite_tmpdir_single_threaded(&lease.path)?;

            let rt = build_tokio_runtime()?;
            let result = rt.block_on(async {
                let cancel = install_signal_cancel_flag();
                let seed_cfg = SeedConfig::new(
                    &lease.path,
                    args.seed
                        .events
                        .unwrap_or_else(|| args.seed.scale.default_events()),
                    args.seed
                        .persons
                        .unwrap_or_else(|| args.seed.scale.default_persons()),
                    args.seed
                        .groups
                        .unwrap_or_else(|| args.seed.scale.default_groups()),
                );

                let seed_cancel = Arc::clone(&cancel);
                let seed_outcome =
                    tokio::task::spawn_blocking(move || run_seed(&seed_cfg, &seed_cancel))
                        .await
                        .context("seed blocking task panicked")??;

                let report = BenchmarkReport::build(
                    "seed",
                    args.seed.scale,
                    thresholds,
                    Some(seed_outcome.report),
                    None,
                );
                emit_report(&report, &args.report)?;
                Ok::<bool, anyhow::Error>(report.all_passed)
            });

            drop(rt);
            drop(lease);
            result
        }
        Command::Burst(args) => {
            let thresholds = args.report.thresholds()?;
            if !args.data_dir.is_dir() {
                bail!(
                    "--data-dir does not exist or is not a directory: {}",
                    args.data_dir.display()
                );
            }
            prepare_sqlite_tmpdir_single_threaded(&args.data_dir)?;

            let rt = build_tokio_runtime()?;
            let result = rt.block_on(async {
                let cancel = install_signal_cancel_flag();
                let burst_cfg = BurstConfig {
                    data_dir: args.data_dir,
                    server_bin: args.burst.server_bin,
                    server_url: args.burst.server_url,
                    server_pid: args.burst.server_pid,
                    warmup_secs: args
                        .burst
                        .warmup_secs
                        .unwrap_or_else(|| args.scale.default_warmup_secs()),
                    duration_secs: args
                        .burst
                        .duration_secs
                        .unwrap_or_else(|| args.scale.default_duration_secs()),
                    target_eps: args.burst.target_eps,
                };
                let burst_report = run_burst(&burst_cfg, Arc::clone(&cancel)).await?;

                let report = BenchmarkReport::build(
                    "burst",
                    args.scale,
                    thresholds,
                    None,
                    Some(burst_report),
                );
                emit_report(&report, &args.report)?;
                Ok::<bool, anyhow::Error>(report.all_passed)
            });

            drop(rt);
            result
        }
    }
}

fn build_tokio_runtime() -> Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("failed to build Tokio runtime")
}

fn install_signal_cancel_flag() -> Arc<AtomicBool> {
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&cancel);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{signal, SignalKind};
            let mut sigterm = signal(SignalKind::terminate()).ok();
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {
                    tracing::warn!("received SIGINT; initiating clean benchmark shutdown and cleanup");
                }
                _ = async {
                    if let Some(ref mut s) = sigterm {
                        s.recv().await;
                    } else {
                        std::future::pending::<()>().await;
                    }
                } => {
                    tracing::warn!("received SIGTERM; initiating clean benchmark shutdown and cleanup");
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            tracing::warn!("received Ctrl-C; initiating clean benchmark shutdown and cleanup");
        }
        flag.store(true, Ordering::Relaxed);
    });
    cancel
}

fn emit_report(report: &BenchmarkReport, opts: &ReportAndSlaOpts) -> Result<()> {
    if let Some(ref json_path) = opts.report_json {
        report.write_json(json_path)?;
        tracing::info!(path = %json_path.display(), "wrote JSON benchmark report");
    }
    if let Some(ref md_path) = opts.report_md {
        report.write_markdown(md_path)?;
        tracing::info!(path = %md_path.display(), "wrote Markdown benchmark report");
    }
    print!("{}", report.render_stdout_summary());
    Ok(())
}
