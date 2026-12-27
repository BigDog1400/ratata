//! `ratata-server` binary entrypoint (`serve`, `mcp-stdio`, `backup-now`, `restore`).
//!
//! Startup hygiene invariants:
//! - Defines `#[global_allocator]` (`mimalloc::MiMalloc`) STRICTLY in `main.rs` (NEVER in `lib.rs`).
//! - Uses a manual `fn main()` (NOT `#[tokio::main]`) so `data_dir` & `data_dir/tmp` creation and
//!   `std::env::set_var("SQLITE_TMPDIR", ...)` run while single-threaded BEFORE constructing the
//!   Tokio runtime or opening SQLite.
//! - Installs the `rustls` `aws_lc_rs` `CryptoProvider` once before starting async services.
//! - `mcp-stdio` directs ALL logs strictly to `stderr` so `stdout` carries ONLY MCP JSON-RPC 2.0.

#![forbid(unsafe_code)]

use chrono::NaiveDate;
use clap::{Args, Parser, Subcommand};
use ratata_mcp::{RatataMcpServer, StandaloneHealthConfig, StandaloneHealthProvider};
use ratata_server::{
    install_rustls_crypto_provider, restore_from_backup, BackupRunRequest, BackupScope,
    BackupService, LogFormat, RestoreParams, S3Args, ServerConfig, ServerS3Config,
    DEFAULT_BACKUP_INTERVAL_SECS, DEFAULT_BIND_ADDR, DEFAULT_DATA_DIR, DEFAULT_FLY_REGION,
    DEFAULT_PGSYNC_INTERVAL_SECS, DEFAULT_REPLAY_FLUSH_BYTES, DEFAULT_REPLAY_FLUSH_INTERVAL_SECS,
    DEFAULT_REPLAY_PRUNE_INTERVAL_SECS, DEFAULT_REPLAY_STAGING_MAX_BYTES, DEFAULT_REPLAY_TTL_DAYS,
    DEFAULT_RETENTION_INTERVAL_SECS, DEFAULT_VOLUME_SIZE_GB,
};
use ratata_storage::{Storage, StorageConfig};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Debug, Parser)]
#[command(
    name = "ratata-server",
    version,
    about = "Ratata self-hosted product analytics, feature flags, A/B experiments, session replay, SQL console, MCP, and backups server"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Start the Ratata HTTP server (`Axum` + split SQLite WAL + Replay + SQL Console + MCP + Backups).
    Serve(ServeArgs),

    /// Run the read-only MCP server over stdio (`stdin`/`stdout` JSON-RPC 2.0; logs strictly to `stderr`).
    McpStdio(McpStdioArgs),

    /// Trigger an immediate online SQLite backup (`core.db` + `events.db`) to Tigris/S3 object storage.
    BackupNow(BackupNowArgs),

    /// Restore `core.db` and rebuild `events.db` from Tigris/S3 backups into `--data-dir`.
    Restore(RestoreArgs),
}

#[derive(Args)]
struct ServeArgs {
    /// TCP socket address to bind the HTTP server.
    #[arg(long, env = "RATATA_BIND", default_value = DEFAULT_BIND_ADDR)]
    bind: SocketAddr,

    /// Persistent directory for `core.db`, `events.db`, `tmp/`, and `replay_staging/`.
    #[arg(long, env = "RATATA_DATA_DIR", default_value = DEFAULT_DATA_DIR)]
    data_dir: PathBuf,

    /// Optional initial admin email for first-boot bootstrap (only when 0 admin users exist).
    #[arg(long, env = "RATATA_ADMIN_EMAIL")]
    admin_email: Option<String>,

    /// Optional initial admin password for first-boot bootstrap (never logged).
    #[arg(long, env = "RATATA_ADMIN_PASSWORD", hide_env_values = true)]
    admin_password: Option<String>,

    /// Optional 32-byte hex/base64 key or passphrase for warehouse DSN encryption & cookie HMAC.
    #[arg(long, env = "RATATA_ENCRYPTION_KEY", hide_env_values = true)]
    encryption_key: Option<String>,

    /// Always attach `; Secure` to `ratata_session` cookies (also enabled on `X-Forwarded-Proto: https`).
    #[arg(long, env = "RATATA_COOKIE_SECURE", default_value_t = false)]
    cookie_secure: bool,

    /// Comma-separated allowed CORS origins for `/api/admin/*`, `/api/auth/*`, and `/mcp`.
    #[arg(long, env = "RATATA_CORS_ORIGIN")]
    cors_origin: Option<String>,

    /// Structured log output format (`compact` or `json`).
    #[arg(long, env = "RATATA_LOG_FORMAT", value_enum, default_value_t = LogFormat::Compact)]
    log_format: LogFormat,

    /// Background raw-event retention pruning interval in seconds.
    #[arg(
        long,
        env = "RATATA_RETENTION_INTERVAL_SECS",
        default_value_t = DEFAULT_RETENTION_INTERVAL_SECS
    )]
    retention_interval_secs: u64,

    /// Background PostgreSQL warehouse due-source sync interval in seconds.
    #[arg(
        long,
        env = "RATATA_PGSYNC_INTERVAL_SECS",
        default_value_t = DEFAULT_PGSYNC_INTERVAL_SECS
    )]
    pgsync_interval_secs: u64,

    /// Session Replay `.rpack` compactor flush interval in seconds (default 300s = 5 min).
    #[arg(
        long,
        env = "RATATA_REPLAY_FLUSH_INTERVAL_SECS",
        default_value_t = DEFAULT_REPLAY_FLUSH_INTERVAL_SECS
    )]
    replay_flush_interval_secs: u64,

    /// Session Replay staged bytes threshold triggering immediate `.rpack` compaction
    /// (`RATATA_REPLAY_FLUSH_BYTES`, fallback `RATATA_REPLAY_FLUSH_MAX_BYTES`, default 8 MiB).
    #[arg(
        long,
        alias = "replay-flush-max-bytes",
        env = "RATATA_REPLAY_FLUSH_BYTES"
    )]
    replay_flush_bytes: Option<usize>,

    /// Hard Session Replay NVMe staging ceiling in bytes (default 64 MiB).
    #[arg(
        long,
        env = "RATATA_REPLAY_STAGING_MAX_BYTES",
        default_value_t = DEFAULT_REPLAY_STAGING_MAX_BYTES
    )]
    replay_staging_max_bytes: usize,

    /// Session Replay retention TTL in days applied to S3 bucket Lifecycle XML (default 7).
    #[arg(
        long,
        env = "RATATA_REPLAY_TTL_DAYS",
        default_value_t = DEFAULT_REPLAY_TTL_DAYS
    )]
    replay_ttl_days: u32,

    /// Background expired Session Replay metadata/staging pruner interval in seconds (default 3600s).
    #[arg(
        long,
        env = "RATATA_REPLAY_PRUNE_INTERVAL_SECS",
        default_value_t = DEFAULT_REPLAY_PRUNE_INTERVAL_SECS
    )]
    replay_prune_interval_secs: u64,

    /// Scheduled online SQLite-to-Tigris backup interval in seconds (`0` disables; default 86400s).
    #[arg(
        long,
        env = "RATATA_BACKUP_INTERVAL_SECS",
        default_value_t = DEFAULT_BACKUP_INTERVAL_SECS
    )]
    backup_interval_secs: u64,

    /// Fly.io region code used for projected monthly cost telemetry (`FLY_REGION`, default `"iad"`).
    #[arg(long, env = "FLY_REGION", default_value = DEFAULT_FLY_REGION)]
    fly_region: String,

    /// Fly.io persistent NVMe volume size in GB (`RATATA_VOLUME_SIZE_GB`, default `5`).
    #[arg(
        long,
        env = "RATATA_VOLUME_SIZE_GB",
        default_value_t = DEFAULT_VOLUME_SIZE_GB
    )]
    volume_size_gb: u64,

    #[command(flatten)]
    s3: S3Args,
}

impl std::fmt::Debug for ServeArgs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServeArgs")
            .field("bind", &self.bind)
            .field("data_dir", &self.data_dir)
            .field("admin_email", &self.admin_email)
            .field(
                "admin_password",
                &self.admin_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "encryption_key",
                &self.encryption_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("cookie_secure", &self.cookie_secure)
            .field("cors_origin", &self.cors_origin)
            .field("log_format", &self.log_format)
            .field("retention_interval_secs", &self.retention_interval_secs)
            .field("pgsync_interval_secs", &self.pgsync_interval_secs)
            .field(
                "replay_flush_interval_secs",
                &self.replay_flush_interval_secs,
            )
            .field("replay_flush_bytes", &self.replay_flush_bytes)
            .field("replay_staging_max_bytes", &self.replay_staging_max_bytes)
            .field("replay_ttl_days", &self.replay_ttl_days)
            .field(
                "replay_prune_interval_secs",
                &self.replay_prune_interval_secs,
            )
            .field("backup_interval_secs", &self.backup_interval_secs)
            .field("fly_region", &self.fly_region)
            .field("volume_size_gb", &self.volume_size_gb)
            .field("s3", &self.s3)
            .finish()
    }
}

#[derive(Debug, Args)]
struct McpStdioArgs {
    /// Persistent data directory containing `core.db` and `events.db`.
    #[arg(long, env = "RATATA_DATA_DIR", default_value = DEFAULT_DATA_DIR)]
    data_dir: PathBuf,

    /// Default target project ID (optional alias `--project-id`; defaults to sole project if omitted).
    #[arg(long, alias = "project-id", env = "RATATA_MCP_PROJECT")]
    project: Option<i64>,

    /// Fly.io region code reported by `get_server_health`.
    #[arg(long, env = "FLY_REGION", default_value = DEFAULT_FLY_REGION)]
    fly_region: String,

    /// Fly.io persistent volume size in GB reported by `get_server_health`.
    #[arg(
        long,
        env = "RATATA_VOLUME_SIZE_GB",
        default_value_t = DEFAULT_VOLUME_SIZE_GB
    )]
    volume_size_gb: u64,

    #[command(flatten)]
    s3: S3Args,
}

#[derive(Debug, Args)]
struct BackupNowArgs {
    /// Persistent data directory containing `core.db` and `events.db`.
    #[arg(long, env = "RATATA_DATA_DIR", default_value = DEFAULT_DATA_DIR)]
    data_dir: PathBuf,

    /// Optional UTC date (`YYYY-MM-DD`). When omitted, backs up `core.db` for today UTC plus all
    /// populated/unbacked-up event days (including today UTC) for full disaster recovery.
    #[arg(long)]
    date: Option<String>,

    /// Backup scope (`all`, `core`, or `events`).
    #[arg(long, value_enum, default_value_t = BackupScope::All)]
    scope: BackupScope,

    /// Re-export already-succeeded past event days even if recorded in `backups`.
    #[arg(long, default_value_t = false)]
    force: bool,

    #[command(flatten)]
    s3: S3Args,
}

#[derive(Debug, Args)]
struct RestoreArgs {
    /// Target persistent data directory where `core.db` and `events.db` will be restored.
    #[arg(long, env = "RATATA_DATA_DIR", default_value = DEFAULT_DATA_DIR)]
    data_dir: PathBuf,

    /// Source specifier: `"latest"` (default), `"YYYY-MM-DD"`, S3 key, `"s3://<bucket>/<key>"`,
    /// or local `.db.zst` file path.
    #[arg(long, default_value = "latest")]
    from: String,

    /// Optional UTC date shorthand (`YYYY-MM-DD`); takes precedence over `--from` if provided.
    #[arg(long)]
    date: Option<String>,

    /// Permit overwriting existing `core.db` or `events.db` inside `--data-dir`.
    /// Empty existing directories succeed WITHOUT `--force`.
    #[arg(long, default_value_t = false)]
    force: bool,

    #[command(flatten)]
    s3: S3Args,
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();

    match cli.command {
        Command::Serve(args) => run_serve(args),
        Command::McpStdio(args) => run_mcp_stdio(args),
        Command::BackupNow(args) => run_backup_now(args),
        Command::Restore(args) => run_restore(args),
    }
}

/// Prepares `data_dir` & `data_dir/tmp`, sets `SQLITE_TMPDIR` strictly single-threaded BEFORE
/// Tokio runtime creation, and installs the `rustls` crypto provider.
fn pre_init_single_threaded(data_dir: &Path) -> anyhow::Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let tmp_dir = data_dir.join("tmp");
    std::fs::create_dir_all(&tmp_dir)?;
    std::env::set_var("SQLITE_TMPDIR", &tmp_dir);
    install_rustls_crypto_provider();
    Ok(())
}

fn run_serve(args: ServeArgs) -> anyhow::Result<()> {
    pre_init_single_threaded(&args.data_dir)?;
    init_tracing(args.log_format);

    let mut config = ServerConfig::new(args.data_dir);
    config.bind = args.bind;
    config.admin_email = args.admin_email;
    config.admin_password = args.admin_password;
    config.encryption_key = args.encryption_key;
    config.cookie_secure = args.cookie_secure;
    config.cors_origins = ServerConfig::parse_cors_origins(args.cors_origin.as_deref());
    config.log_format = args.log_format;
    config.retention_interval = Duration::from_secs(args.retention_interval_secs.max(1));
    config.pgsync_interval = Duration::from_secs(args.pgsync_interval_secs.max(1));
    config.s3 = ServerS3Config::from_args(&args.s3);

    let flush_bytes = args
        .replay_flush_bytes
        .or_else(|| {
            std::env::var("RATATA_REPLAY_FLUSH_MAX_BYTES")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
        })
        .unwrap_or(DEFAULT_REPLAY_FLUSH_BYTES)
        .max(1);
    config.replay.flush_interval = Duration::from_secs(args.replay_flush_interval_secs.max(1));
    config.replay.flush_bytes = flush_bytes;
    config.replay.staging_max_bytes = args.replay_staging_max_bytes.max(1);
    config.replay.ttl_days = args.replay_ttl_days.max(1);
    config.replay.prune_interval = Duration::from_secs(args.replay_prune_interval_secs.max(1));

    config.backup_interval = if args.backup_interval_secs == 0 {
        None
    } else {
        Some(Duration::from_secs(args.backup_interval_secs))
    };
    config.fly_region = args.fly_region;
    config.volume_size_gb = args.volume_size_gb.max(1);

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .max_blocking_threads(12)
        .enable_all()
        .build()?;
    runtime.block_on(ratata_server::serve(config))
}

fn run_mcp_stdio(args: McpStdioArgs) -> anyhow::Result<()> {
    // 1. Single-threaded SQLITE_TMPDIR + rustls init BEFORE spawning Tokio runtime.
    pre_init_single_threaded(&args.data_dir)?;

    // 2. STRICT stderr-only tracing — stdout is 100% reserved for MCP JSON-RPC 2.0 frames!
    init_stderr_tracing("ratata_server=warn,ratata_mcp=warn,ratata_storage=warn");

    let s3_cfg = ServerS3Config::from_args(&args.s3);
    let backend = if s3_cfg.is_s3_configured() {
        "s3".to_owned()
    } else {
        "filesystem".to_owned()
    };
    let health_cfg = StandaloneHealthConfig {
        region: args.fly_region,
        volume_size_gb: args.volume_size_gb.max(1),
        backend,
        bucket: s3_cfg.bucket.clone(),
    };

    // 3. Open existing databases strictly read-only (`Storage::open_readonly`) so `mcp-stdio`
    //    never contends with a concurrent live `ratata-server serve` writer!
    let mut storage_cfg = StorageConfig::new(&args.data_dir);
    storage_cfg.reader_pool_size = 2;
    let core_exists = args.data_dir.join("core.db").is_file();
    let events_exists = args.data_dir.join("events.db").is_file();
    let storage = if core_exists && events_exists {
        Storage::open_readonly(storage_cfg)?
    } else {
        Storage::open(storage_cfg)?
    };

    let health_provider = Arc::new(StandaloneHealthProvider::with_config(
        storage.clone(),
        health_cfg,
    ));
    let server = RatataMcpServer::new(storage, health_provider, args.project);

    // 4. Lightweight Tokio runtime for stdio JSON-RPC serving.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(8)
        .enable_all()
        .build()?;
    runtime.block_on(async move {
        ratata_mcp::run_stdio(server)
            .await
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        Ok(())
    })
}

fn run_backup_now(args: BackupNowArgs) -> anyhow::Result<()> {
    pre_init_single_threaded(&args.data_dir)?;
    init_stderr_tracing("ratata_server=info,ratata_storage=warn,ratata_s3=warn");

    let date = match args
        .date
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            NaiveDate::parse_from_str(raw, "%Y-%m-%d")
                .map_err(|_| anyhow::anyhow!("invalid --date '{raw}' (expected YYYY-MM-DD)"))?,
        ),
        None => None,
    };

    let s3_cfg = ServerS3Config::from_args(&args.s3);
    let (blob_store, _is_s3) = s3_cfg.build_blob_store(&args.data_dir)?;

    let mut storage_cfg = StorageConfig::new(&args.data_dir);
    storage_cfg.reader_pool_size = 2;
    let storage = Storage::open(storage_cfg)?;
    let service = BackupService::new(storage, blob_store, &args.data_dir);

    let req = BackupRunRequest {
        scope: args.scope,
        date,
        force: args.force,
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(8)
        .enable_all()
        .build()?;
    let result = runtime.block_on(async move {
        service
            .run_backup(req, false)
            .await
            .map_err(|e| anyhow::anyhow!("backup failed: {e:?}"))
    })?;

    println!("{}", serde_json::to_string_pretty(&result)?);
    Ok(())
}

fn run_restore(args: RestoreArgs) -> anyhow::Result<()> {
    // Fail loudly BEFORE creating tmp/ if target data_dir already holds core.db or events.db
    // and `--force` was not passed. Empty existing directories succeed cleanly without `--force`.
    let core_dest = args.data_dir.join("core.db");
    let events_dest = args.data_dir.join("events.db");
    if (core_dest.exists() || events_dest.exists()) && !args.force {
        anyhow::bail!(
            "target data_dir '{}' already contains core.db or events.db; pass --force to overwrite",
            args.data_dir.display()
        );
    }

    pre_init_single_threaded(&args.data_dir)?;
    init_stderr_tracing("ratata_server=info,ratata_storage=warn,ratata_s3=warn");

    let s3_cfg = ServerS3Config::from_args(&args.s3);
    let (blob_store, _is_s3) = s3_cfg.build_blob_store(&args.data_dir)?;

    let params = RestoreParams {
        data_dir: args.data_dir,
        from: args.from,
        date: args.date,
        force: args.force,
        blob_store,
    };

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(8)
        .enable_all()
        .build()?;
    let summary = runtime.block_on(restore_from_backup(params))?;

    println!("{}", serde_json::to_string_pretty(&summary)?);
    Ok(())
}

fn init_tracing(format: LogFormat) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        EnvFilter::new(
            "ratata_server=info,ratata_storage=info,ratata_pgsync=info,ratata_s3=info,ratata_mcp=info,tower_http=info",
        )
    });

    match format {
        LogFormat::Json => {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .json()
                .try_init();
        }
        LogFormat::Compact => {
            let _ = tracing_subscriber::fmt()
                .with_env_filter(filter)
                .compact()
                .try_init();
        }
    }
}

fn init_stderr_tracing(default_directives: &str) {
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default_directives));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .compact()
        .try_init();
}
