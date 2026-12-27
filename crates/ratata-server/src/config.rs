//! Server configuration, reusable S3/Tigris CLI arguments, and runtime defaults for `ratata-server`.

use crate::ingest_writer::BatchWriterConfig;
use clap::Args;
use ratata_pgsync::PgClientConfig;
use ratata_s3::{DynBlobStore, FsBlobStore, S3BlobStore, S3Config};
use ratata_storage::StorageConfig;
use std::fmt;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Default HTTP bind address (`RATATA_BIND`).
pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0:8080";
/// Default persistent SQLite data directory (`RATATA_DATA_DIR`).
pub const DEFAULT_DATA_DIR: &str = "./data";
/// Default retention pruning interval (6 hours).
pub const DEFAULT_RETENTION_INTERVAL_SECS: u64 = 6 * 3600;
/// Default periodic external PostgreSQL warehouse sync interval (60 seconds).
pub const DEFAULT_PGSYNC_INTERVAL_SECS: u64 = 60;
/// Default max concurrent in-flight HTTP requests.
pub const DEFAULT_CONCURRENCY_LIMIT: usize = 128;
/// Default HTTP request timeout (60 seconds).
pub const DEFAULT_REQUEST_TIMEOUT_SECS: u64 = 60;
/// Default S3/Tigris region (`RATATA_S3_REGION` / `AWS_REGION`).
pub const DEFAULT_S3_REGION: &str = "auto";
/// Default Session Replay `.rpack` compactor flush interval (5 minutes).
pub const DEFAULT_REPLAY_FLUSH_INTERVAL_SECS: u64 = 300;
/// Default Session Replay `.rpack` compactor flush byte threshold (8 MiB).
pub const DEFAULT_REPLAY_FLUSH_BYTES: usize = 8 * 1024 * 1024;
/// Default Session Replay NVMe staging hard byte ceiling (64 MiB).
pub const DEFAULT_REPLAY_STAGING_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Default Session Replay Tigris Lifecycle & SQLite metadata TTL in days.
pub const DEFAULT_REPLAY_TTL_DAYS: u32 = 7;
/// Default Session Replay metadata/staging pruner interval (1 hour).
pub const DEFAULT_REPLAY_PRUNE_INTERVAL_SECS: u64 = 3_600;
/// Default scheduled online SQLite backup interval (24 hours; `0` disables).
pub const DEFAULT_BACKUP_INTERVAL_SECS: u64 = 86_400;
/// Default Fly.io region for monthly cost projection (`FLY_REGION`).
pub const DEFAULT_FLY_REGION: &str = "iad";
/// Default Fly.io persistent volume size in GB (`RATATA_VOLUME_SIZE_GB`).
pub const DEFAULT_VOLUME_SIZE_GB: u64 = 5;

/// Logging output format for `tracing_subscriber`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, clap::ValueEnum)]
pub enum LogFormat {
    #[default]
    Compact,
    Json,
}

/// Reusable S3/Tigris CLI arguments flattened into `serve`, `mcp-stdio`, `backup-now`, and `restore`.
///
/// Manual [`fmt::Debug`] redacts `s3_access_key` and `s3_secret_key` as `"[REDACTED]"`.
#[derive(Args, Clone, Default)]
pub struct S3Args {
    /// S3/Tigris endpoint URL (`RATATA_S3_ENDPOINT`, fallback `AWS_ENDPOINT_URL_S3`).
    /// When unset, falls back to local filesystem blob store under `<data_dir>/blob_store`.
    #[arg(long, env = "RATATA_S3_ENDPOINT")]
    pub s3_endpoint: Option<String>,

    /// S3/Tigris bucket name (`RATATA_S3_BUCKET`, fallback `BUCKET_NAME`).
    #[arg(long, env = "RATATA_S3_BUCKET")]
    pub s3_bucket: Option<String>,

    /// S3/Tigris region (`RATATA_S3_REGION`, fallback `AWS_REGION`, default `"auto"`).
    #[arg(long, env = "RATATA_S3_REGION")]
    pub s3_region: Option<String>,

    /// S3/Tigris access key ID (`RATATA_S3_ACCESS_KEY`, fallback `AWS_ACCESS_KEY_ID`).
    #[arg(long, env = "RATATA_S3_ACCESS_KEY", hide_env_values = true)]
    pub s3_access_key: Option<String>,

    /// S3/Tigris secret access key (`RATATA_S3_SECRET_KEY`, fallback `AWS_SECRET_ACCESS_KEY`).
    #[arg(long, env = "RATATA_S3_SECRET_KEY", hide_env_values = true)]
    pub s3_secret_key: Option<String>,

    /// Force path-style addressing (`/{bucket}/{key}`); default `true` for Tigris/MinIO/local mocks.
    #[arg(
        long,
        env = "RATATA_S3_PATH_STYLE",
        default_value_t = true,
        action = clap::ArgAction::Set
    )]
    pub s3_path_style: bool,

    /// Explicit local filesystem directory when `RATATA_S3_ENDPOINT` is unset (`RATATA_S3_LOCAL_DIR`).
    #[arg(long, env = "RATATA_S3_LOCAL_DIR")]
    pub s3_local_dir: Option<PathBuf>,
}

impl fmt::Debug for S3Args {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Args")
            .field("s3_endpoint", &self.s3_endpoint)
            .field("s3_bucket", &self.s3_bucket)
            .field("s3_region", &self.s3_region)
            .field(
                "s3_access_key",
                &self.s3_access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "s3_secret_key",
                &self.s3_secret_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field("s3_path_style", &self.s3_path_style)
            .field("s3_local_dir", &self.s3_local_dir)
            .finish()
    }
}

/// Resolved S3 / Tigris or local filesystem blob-store configuration stored inside [`ServerConfig`].
///
/// Manual [`fmt::Debug`] redacts `access_key`, `secret_key`, and `session_token` as `"[REDACTED]"`.
#[derive(Clone)]
pub struct ServerS3Config {
    pub endpoint: Option<String>,
    pub bucket: Option<String>,
    pub region: String,
    pub access_key: Option<String>,
    pub secret_key: Option<String>,
    pub session_token: Option<String>,
    pub path_style: bool,
    pub local_dir: Option<PathBuf>,
}

impl Default for ServerS3Config {
    fn default() -> Self {
        Self {
            endpoint: None,
            bucket: None,
            region: DEFAULT_S3_REGION.to_owned(),
            access_key: None,
            secret_key: None,
            session_token: None,
            path_style: true,
            local_dir: None,
        }
    }
}

impl fmt::Debug for ServerS3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServerS3Config")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field(
                "access_key",
                &self.access_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "secret_key",
                &self.secret_key.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "session_token",
                &self.session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("path_style", &self.path_style)
            .field("local_dir", &self.local_dir)
            .finish()
    }
}

impl ServerS3Config {
    /// Resolves CLI arguments combined with standard AWS/Tigris fallback environment variables
    /// (`AWS_ENDPOINT_URL_S3`, `BUCKET_NAME`, `AWS_REGION`, `AWS_ACCESS_KEY_ID`,
    /// `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`).
    pub fn from_args(args: &S3Args) -> Self {
        let endpoint = non_empty_opt(args.s3_endpoint.as_deref())
            .or_else(|| env_non_empty("AWS_ENDPOINT_URL_S3"));
        let bucket =
            non_empty_opt(args.s3_bucket.as_deref()).or_else(|| env_non_empty("BUCKET_NAME"));
        let region = non_empty_opt(args.s3_region.as_deref())
            .or_else(|| env_non_empty("AWS_REGION"))
            .unwrap_or_else(|| DEFAULT_S3_REGION.to_owned());
        let access_key = non_empty_opt(args.s3_access_key.as_deref())
            .or_else(|| env_non_empty("AWS_ACCESS_KEY_ID"));
        let secret_key = non_empty_opt(args.s3_secret_key.as_deref())
            .or_else(|| env_non_empty("AWS_SECRET_ACCESS_KEY"));
        let session_token = env_non_empty("AWS_SESSION_TOKEN");

        Self {
            endpoint,
            bucket,
            region,
            access_key,
            secret_key,
            session_token,
            path_style: args.s3_path_style,
            local_dir: args.s3_local_dir.clone(),
        }
    }

    /// Returns `true` when an external S3/Tigris endpoint is configured.
    pub fn is_s3_configured(&self) -> bool {
        self.endpoint
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty())
    }

    /// Constructs the configured [`DynBlobStore`] (`S3BlobStore` when `endpoint` is set, otherwise
    /// `FsBlobStore` under `local_dir` or `{data_dir}/blob_store`) and returns `(store, is_s3)`.
    pub fn build_blob_store(&self, data_dir: &Path) -> anyhow::Result<(DynBlobStore, bool)> {
        if let Some(endpoint) = non_empty_opt(self.endpoint.as_deref()) {
            if !self.path_style {
                tracing::warn!(
                    endpoint = %endpoint,
                    "s3_path_style=false was requested, but Ratata enforces path-style S3 addressing (/<bucket>/<key>) for Tigris/MinIO compatibility"
                );
            }
            let bucket = non_empty_opt(self.bucket.as_deref()).ok_or_else(|| {
                anyhow::anyhow!(
                    "RATATA_S3_BUCKET (or BUCKET_NAME) must be set when RATATA_S3_ENDPOINT is configured"
                )
            })?;
            let region = non_empty_opt(Some(self.region.as_str()))
                .unwrap_or_else(|| DEFAULT_S3_REGION.to_owned());
            let access_key = self.access_key.clone().unwrap_or_default();
            let secret_key = self.secret_key.clone().unwrap_or_default();

            let mut s3_cfg = S3Config::new(endpoint, bucket, region, access_key, secret_key);
            if let Some(ref token) = self.session_token {
                s3_cfg = s3_cfg.with_session_token(token.clone());
            }
            let store = S3BlobStore::new(s3_cfg)
                .map_err(|e| anyhow::anyhow!("failed to initialize S3 blob store: {e}"))?;
            Ok((Arc::new(store), true))
        } else {
            let root_dir = self
                .local_dir
                .clone()
                .unwrap_or_else(|| data_dir.join("blob_store"));
            let bucket =
                non_empty_opt(self.bucket.as_deref()).unwrap_or_else(|| "local-fs".to_owned());
            let store = FsBlobStore::new(root_dir, bucket)
                .map_err(|e| anyhow::anyhow!("failed to initialize local FsBlobStore: {e}"))?;
            Ok((Arc::new(store), false))
        }
    }
}

/// Configuration for the Session Replay NVMe staging, `.rpack` compactor, and pruner pipeline.
#[derive(Debug, Clone)]
pub struct ReplayPipelineConfig {
    /// Background `.rpack` compaction timer interval (default 300s = 5 min).
    pub flush_interval: Duration,
    /// Staged bytes threshold that immediately wakes the `.rpack` compactor (default 8 MiB).
    pub flush_bytes: usize,
    /// Hard NVMe staging ceiling above which replay ingest returns `429 Retry-After: 5` (default 64 MiB).
    pub staging_max_bytes: usize,
    /// Replay retention TTL in days applied to S3 Lifecycle XML on startup (default 7 days).
    pub ttl_days: u32,
    /// Background expired replay metadata & staging pruner interval (default 3600s = 1h).
    pub prune_interval: Duration,
}

impl Default for ReplayPipelineConfig {
    fn default() -> Self {
        Self {
            flush_interval: Duration::from_secs(DEFAULT_REPLAY_FLUSH_INTERVAL_SECS),
            flush_bytes: DEFAULT_REPLAY_FLUSH_BYTES,
            staging_max_bytes: DEFAULT_REPLAY_STAGING_MAX_BYTES,
            ttl_days: DEFAULT_REPLAY_TTL_DAYS,
            prune_interval: Duration::from_secs(DEFAULT_REPLAY_PRUNE_INTERVAL_SECS),
        }
    }
}

/// Complete runtime configuration for [`crate::AppState`] and [`crate::serve`].
///
/// Manual `Debug` redacts `admin_password`, `encryption_key`, and S3 credentials so secrets are
/// never logged.
#[derive(Clone)]
pub struct ServerConfig {
    /// TCP socket bind address (`RATATA_BIND`, default `0.0.0.0:8080`).
    pub bind: SocketAddr,
    /// Persistent data directory holding `core.db`, `events.db`, `tmp/`, and `replay_staging/` (`RATATA_DATA_DIR`).
    pub data_dir: PathBuf,
    /// Optional initial admin email for zero-user startup bootstrap (`RATATA_ADMIN_EMAIL`).
    pub admin_email: Option<String>,
    /// Optional initial admin password for zero-user startup bootstrap (`RATATA_ADMIN_PASSWORD`).
    pub admin_password: Option<String>,
    /// Optional master encryption key / passphrase for warehouse DSNs & cookie HMAC (`RATATA_ENCRYPTION_KEY`).
    pub encryption_key: Option<String>,
    /// Force `; Secure` on `ratata_session` cookies even without `X-Forwarded-Proto: https` (`RATATA_COOKIE_SECURE`).
    pub cookie_secure: bool,
    /// Optional comma-separated allowed CORS origins for `/api/admin/*`, `/api/auth/*`, and `/mcp` (`RATATA_CORS_ORIGIN`).
    pub cors_origins: Vec<String>,
    /// Log format (`compact` or `json`).
    pub log_format: LogFormat,
    /// Bounded async batch writer parameters.
    pub batch_writer: BatchWriterConfig,
    /// External PostgreSQL client timeout settings.
    pub pg_client: PgClientConfig,
    /// Background retention pruner tick interval.
    pub retention_interval: Duration,
    /// Background PostgreSQL due-source sync interval.
    pub pgsync_interval: Duration,
    /// Global concurrent in-flight HTTP request limit.
    pub concurrency_limit: usize,
    /// Global HTTP request timeout.
    pub request_timeout: Duration,
    /// Enable background maintenance tasks when calling `serve` / `serve_on_listener`.
    pub enable_background_tasks: bool,
    /// S3/Tigris (or local filesystem fallback) object storage settings.
    pub s3: ServerS3Config,
    /// Session Replay staging, compaction, TTL, and pruning settings.
    pub replay: ReplayPipelineConfig,
    /// Scheduled online SQLite-to-Tigris backup interval (`None` disables automatic periodic backups).
    pub backup_interval: Option<Duration>,
    /// Fly.io deployment region used for monthly cost projection (`FLY_REGION`, default `"iad"`).
    pub fly_region: String,
    /// Fly.io persistent NVMe volume size in GB (`RATATA_VOLUME_SIZE_GB`, default `5`).
    pub volume_size_gb: u64,
}

impl fmt::Debug for ServerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServerConfig")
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
            .field("cors_origins", &self.cors_origins)
            .field("log_format", &self.log_format)
            .field("batch_writer", &self.batch_writer)
            .field("pg_client", &self.pg_client)
            .field("retention_interval", &self.retention_interval)
            .field("pgsync_interval", &self.pgsync_interval)
            .field("concurrency_limit", &self.concurrency_limit)
            .field("request_timeout", &self.request_timeout)
            .field("enable_background_tasks", &self.enable_background_tasks)
            .field("s3", &self.s3)
            .field("replay", &self.replay)
            .field("backup_interval", &self.backup_interval)
            .field("fly_region", &self.fly_region)
            .field("volume_size_gb", &self.volume_size_gb)
            .finish()
    }
}

impl ServerConfig {
    /// Creates a [`ServerConfig`] with zero-config, production-tuned 256 MB RAM defaults for
    /// `data_dir` (falling back cleanly to local `FsBlobStore` under `{data_dir}/blob_store`).
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            bind: DEFAULT_BIND_ADDR
                .parse()
                .expect("DEFAULT_BIND_ADDR is a valid SocketAddr"),
            data_dir: data_dir.into(),
            admin_email: None,
            admin_password: None,
            encryption_key: None,
            cookie_secure: false,
            cors_origins: Vec::new(),
            log_format: LogFormat::Compact,
            batch_writer: BatchWriterConfig::default(),
            pg_client: PgClientConfig::default(),
            retention_interval: Duration::from_secs(DEFAULT_RETENTION_INTERVAL_SECS),
            pgsync_interval: Duration::from_secs(DEFAULT_PGSYNC_INTERVAL_SECS),
            concurrency_limit: DEFAULT_CONCURRENCY_LIMIT,
            request_timeout: Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS),
            enable_background_tasks: true,
            s3: ServerS3Config::default(),
            replay: ReplayPipelineConfig::default(),
            backup_interval: Some(Duration::from_secs(DEFAULT_BACKUP_INTERVAL_SECS)),
            fly_region: DEFAULT_FLY_REGION.to_owned(),
            volume_size_gb: DEFAULT_VOLUME_SIZE_GB,
        }
    }

    /// Builds the matching [`StorageConfig`] for `self.data_dir`.
    pub fn storage_config(&self) -> StorageConfig {
        StorageConfig::new(&self.data_dir)
    }

    /// Parses a comma-separated `RATATA_CORS_ORIGIN` string into trimmed non-empty origin strings.
    pub fn parse_cors_origins(raw: Option<&str>) -> Vec<String> {
        raw.unwrap_or("")
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    }
}

fn non_empty_opt(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn env_non_empty(var: &str) -> Option<String> {
    std::env::var(var)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_impls_redact_all_s3_and_server_secrets() {
        let s3_args = S3Args {
            s3_endpoint: Some("https://fly.storage.tigris.dev".to_owned()),
            s3_bucket: Some("ratata-bucket".to_owned()),
            s3_region: Some("auto".to_owned()),
            s3_access_key: Some("AKIA_SUPER_SECRET_ACCESS".to_owned()),
            s3_secret_key: Some("SUPER_SECRET_KEY_VALUE_12345".to_owned()),
            s3_path_style: true,
            s3_local_dir: None,
        };
        let args_dbg = format!("{s3_args:?}");
        assert!(!args_dbg.contains("AKIA_SUPER_SECRET_ACCESS"));
        assert!(!args_dbg.contains("SUPER_SECRET_KEY_VALUE_12345"));
        assert!(args_dbg.contains("[REDACTED]"));

        let mut cfg = ServerConfig::new("/tmp/ratata-test");
        cfg.admin_password = Some("ADMIN_PW_SECRET".to_owned());
        cfg.encryption_key = Some("ENC_KEY_SECRET".to_owned());
        cfg.s3.access_key = Some("AKIA_SUPER_SECRET_ACCESS".to_owned());
        cfg.s3.secret_key = Some("SUPER_SECRET_KEY_VALUE_12345".to_owned());
        cfg.s3.session_token = Some("SESSION_TOKEN_SECRET".to_owned());
        let cfg_dbg = format!("{cfg:?}");
        for secret in [
            "ADMIN_PW_SECRET",
            "ENC_KEY_SECRET",
            "AKIA_SUPER_SECRET_ACCESS",
            "SUPER_SECRET_KEY_VALUE_12345",
            "SESSION_TOKEN_SECRET",
        ] {
            assert!(
                !cfg_dbg.contains(secret),
                "ServerConfig Debug leaked secret '{secret}'"
            );
        }
    }
}
