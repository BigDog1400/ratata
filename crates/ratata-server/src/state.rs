//! Shared application state (`AppState`) for `ratata-server`.

use crate::auth::{bootstrap_initial_admin, CookieSigningKey, KeyCache, PasswordService};
use crate::backups::BackupService;
use crate::compression::{
    DecompressPool, MAX_CONCURRENT_DECOMPRESSIONS, MAX_CONCURRENT_LARGE_BODIES,
    MAX_INFLIGHT_BODY_BYTES,
};
use crate::config::ServerConfig;
use crate::health_telemetry::{HealthTelemetry, LiveMcpHealthProvider};
use crate::ingest_writer::{BatchWriterHandle, IngestMetrics};
use crate::json_guard::{JsonWorkPool, MAX_CONCURRENT_JSON_PARSES};
use crate::replay_pipeline::ReplayPipeline;
use crate::routes::flags_public::MAX_CONCURRENT_HEAVY_FLAG_EVALS;
use ratata_mcp::McpHealthProvider;
use ratata_pgsync::{EncryptionKey, PgSyncCoordinator};
use ratata_s3::DynBlobStore;
use ratata_storage::Storage;
use std::sync::{Arc, Once};
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

static RUSTLS_PROVIDER_INIT: Once = Once::new();

const LIFECYCLE_RETRY_ATTEMPTS: usize = 5;
const SHUTDOWN_REPLAY_FLUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Ensures the `rustls` `aws_lc_rs` default `CryptoProvider` is installed once per process.
pub fn install_rustls_crypto_provider() {
    RUSTLS_PROVIDER_INIT.call_once(|| {
        let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    });
}

/// Shared, cheaply `Clone`-able application state passed into all Axum routers and middleware.
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<ServerConfig>,
    pub storage: Storage,
    pub batch_writer: BatchWriterHandle,
    pub metrics: Arc<IngestMetrics>,
    pub key_cache: KeyCache,
    pub cookie_signer: Arc<CookieSigningKey>,
    pub passwords: PasswordService,
    pub pgsync: PgSyncCoordinator,
    pub blob_store: DynBlobStore,
    pub replay_pipeline: ReplayPipeline,
    pub backup_service: BackupService,
    pub health: HealthTelemetry,
    pub mcp_shutdown_ct: CancellationToken,
    pub decompress_pool: DecompressPool,
    pub decompress_semaphore: Arc<Semaphore>,
    pub body_byte_budget: Arc<Semaphore>,
    pub large_body_semaphore: Arc<Semaphore>,
    pub json_work_pool: JsonWorkPool,
    pub json_parse_semaphore: Arc<Semaphore>,
    pub flags_eval_heavy_semaphore: Arc<Semaphore>,
}

impl std::fmt::Debug for AppState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AppState")
            .field("config", &self.config)
            .field("storage", &self.storage)
            .field("batch_writer", &self.batch_writer)
            .field("key_cache", &self.key_cache)
            .field("pgsync", &self.pgsync)
            .field("blob_store", &self.blob_store)
            .field("replay_pipeline", &self.replay_pipeline)
            .field("backup_service", &self.backup_service)
            .field("health", &self.health)
            .field("decompress_pool", &self.decompress_pool)
            .field("json_work_pool", &self.json_work_pool)
            .field(
                "body_byte_budget_available",
                &self.body_byte_budget.available_permits(),
            )
            .field(
                "json_parse_available",
                &self.json_parse_semaphore.available_permits(),
            )
            .field(
                "flags_eval_heavy_available",
                &self.flags_eval_heavy_semaphore.available_permits(),
            )
            .finish()
    }
}

impl AppState {
    /// Initializes SQLite storage (`core.db` + `events.db`), bounded batch writer thread,
    /// Argon2id password service, domain-separated cookie HMAC signer, `PgSyncCoordinator`,
    /// object storage (`S3BlobStore` or `FsBlobStore`), Session Replay pipeline, BackupService,
    /// HealthTelemetry, eager S3 7-day Lifecycle XML sync, bounded decompression/JSON worker pools,
    /// and idempotent startup admin bootstrap from `RATATA_ADMIN_EMAIL` + `RATATA_ADMIN_PASSWORD`.
    pub async fn init(config: ServerConfig) -> anyhow::Result<Self> {
        install_rustls_crypto_provider();

        // Ensure data_dir and data_dir/tmp exist before opening SQLite.
        std::fs::create_dir_all(&config.data_dir)?;
        std::fs::create_dir_all(config.data_dir.join("tmp"))?;

        let storage_cfg = config.storage_config();
        let storage = tokio::task::spawn_blocking(move || Storage::open(storage_cfg))
            .await
            .map_err(|e| anyhow::anyhow!("storage open task failed: {e}"))??;

        let storage_reconcile = storage.clone();
        let reconciled_backups = tokio::task::spawn_blocking(move || {
            storage_reconcile.reconcile_orphaned_running_backups(chrono::Utc::now())
        })
        .await
        .map_err(|e| anyhow::anyhow!("backup reconciliation task failed: {e}"))??;
        if reconciled_backups > 0 {
            tracing::warn!(
                reconciled_backups,
                "reconciled orphaned running backup rows to failed on server startup"
            );
        }

        let batch_writer =
            BatchWriterHandle::spawn(storage.clone(), config.batch_writer.clone())
                .map_err(|e| anyhow::anyhow!("failed to spawn sqlite batch writer thread: {e}"))?;
        let metrics = Arc::clone(batch_writer.metrics());

        let encryption_key = EncryptionKey::from_optional_str(config.encryption_key.as_deref());
        let cookie_signer = Arc::new(CookieSigningKey::from_optional_master(
            config.encryption_key.as_deref(),
        ));
        let pgsync = PgSyncCoordinator::with_client_config(
            storage.clone(),
            encryption_key,
            config.pg_client,
        );

        let (blob_store, is_s3) = config.s3.build_blob_store(&config.data_dir)?;
        let replay_pipeline = ReplayPipeline::init(
            storage.clone(),
            Arc::clone(&blob_store),
            config.data_dir.clone(),
            config.replay.clone(),
        )
        .await?;
        let backup_service =
            BackupService::new(storage.clone(), Arc::clone(&blob_store), &config.data_dir);
        let health = HealthTelemetry::new(config.fly_region.clone(), config.volume_size_gb);
        let mcp_shutdown_ct = CancellationToken::new();

        // When S3/Tigris is configured, eagerly apply the 7-day `replays/` Lifecycle XML
        // (Soft Delete OFF) before serving requests; on transient failure log warning and retry
        // in a bounded background task without ever aborting server startup.
        if is_s3 {
            let ttl_days = config.replay.ttl_days.max(1);
            match blob_store
                .put_bucket_lifecycle_replays("replays/", ttl_days)
                .await
            {
                Ok(()) => {
                    tracing::info!(
                        bucket = blob_store.bucket_name(),
                        ttl_days,
                        "applied S3 bucket lifecycle rule for replays/ (Soft Delete OFF)"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        bucket = blob_store.bucket_name(),
                        ttl_days,
                        error = %err,
                        "initial S3 lifecycle sync failed; spawning bounded background retry"
                    );
                    let retry_store = Arc::clone(&blob_store);
                    let cancel = mcp_shutdown_ct.clone();
                    tokio::spawn(async move {
                        let mut delay = Duration::from_secs(2);
                        for attempt in 1..=LIFECYCLE_RETRY_ATTEMPTS {
                            tokio::select! {
                                biased;
                                _ = cancel.cancelled() => return,
                                _ = tokio::time::sleep(delay) => {}
                            }
                            match retry_store
                                .put_bucket_lifecycle_replays("replays/", ttl_days)
                                .await
                            {
                                Ok(()) => {
                                    tracing::info!(
                                        attempt,
                                        ttl_days,
                                        "S3 bucket lifecycle sync succeeded on background retry"
                                    );
                                    return;
                                }
                                Err(retry_err) => {
                                    tracing::warn!(
                                        attempt,
                                        ttl_days,
                                        error = %retry_err,
                                        "S3 bucket lifecycle retry failed"
                                    );
                                    delay = (delay * 2).min(Duration::from_secs(32));
                                }
                            }
                        }
                    });
                }
            }
        }

        let passwords = tokio::task::spawn_blocking(PasswordService::new)
            .await
            .map_err(|e| anyhow::anyhow!("password service init task failed: {e}"))?
            .map_err(|e| anyhow::anyhow!("failed to initialize password service: {e:?}"))?;

        bootstrap_initial_admin(
            &storage,
            &passwords,
            config.admin_email.as_deref(),
            config.admin_password.as_deref(),
        )
        .await
        .map_err(|e| anyhow::anyhow!("failed to bootstrap initial admin user: {e:?}"))?;

        let decompress_pool = DecompressPool::new(MAX_CONCURRENT_DECOMPRESSIONS);
        let decompress_semaphore = Arc::clone(decompress_pool.semaphore());
        let body_byte_budget = Arc::new(Semaphore::new(MAX_INFLIGHT_BODY_BYTES));
        let large_body_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_LARGE_BODIES));
        let json_work_pool = JsonWorkPool::new(MAX_CONCURRENT_JSON_PARSES);
        let json_parse_semaphore = Arc::clone(json_work_pool.semaphore());
        let flags_eval_heavy_semaphore = Arc::new(Semaphore::new(MAX_CONCURRENT_HEAVY_FLAG_EVALS));

        Ok(Self {
            config: Arc::new(config),
            storage,
            batch_writer,
            metrics,
            key_cache: KeyCache::new(),
            cookie_signer,
            passwords,
            pgsync,
            blob_store,
            replay_pipeline,
            backup_service,
            health,
            mcp_shutdown_ct,
            decompress_pool,
            decompress_semaphore,
            body_byte_budget,
            large_body_semaphore,
            json_work_pool,
            json_parse_semaphore,
            flags_eval_heavy_semaphore,
        })
    }

    /// Returns a live [`McpHealthProvider`] backed by the exact same telemetry collector as
    /// `GET /api/admin/health`.
    pub fn mcp_health_provider(&self) -> Arc<dyn McpHealthProvider> {
        Arc::new(LiveMcpHealthProvider::new(
            self.storage.clone(),
            Arc::clone(&self.blob_store),
            self.batch_writer.clone(),
            self.health.clone(),
        ))
    }

    /// Gracefully cancels MCP tasks, flushes pending staged replay chunks, stops the dedicated
    /// replay worker pool, and drains and stops the bounded batch writer thread, decompression
    /// worker pool, and dedicated JSON worker pool.
    pub async fn shutdown(&self) {
        self.mcp_shutdown_ct.cancel();

        match tokio::time::timeout(
            SHUTDOWN_REPLAY_FLUSH_TIMEOUT,
            self.replay_pipeline.flush_now(),
        )
        .await
        {
            Ok(Ok(report)) => {
                if report.segments_compacted > 0 {
                    tracing::info!(
                        packs_uploaded = report.packs_uploaded,
                        segments_compacted = report.segments_compacted,
                        "flushed staged replay chunks during shutdown"
                    );
                }
            }
            Ok(Err(err)) => {
                tracing::warn!(error = ?err, "failed to flush staged replay chunks during shutdown");
            }
            Err(_) => {
                tracing::warn!("timed out flushing staged replay chunks during shutdown");
            }
        }

        self.replay_pipeline.shutdown().await;
        self.batch_writer.shutdown().await;
        self.decompress_pool.shutdown().await;
        self.json_work_pool.shutdown().await;
    }
}
