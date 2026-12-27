//! Ratata HTTP server (`Axum 0.8.9`), strict Public/Admin/MCP key separation, Argon2id session
//! auth, zip-bomb-safe ingestion decompression, bounded async SQLite coalescing batch writer,
//! product analytics, feature flags, A/B experiments, external PostgreSQL data warehouse sync,
//! Session Replay `.rpack` pipeline, Datasette-hardened SQL Console, Read-Only MCP server,
//! automated SQLite-to-Tigris backups/restore, and live resource/cost telemetry.

#![forbid(unsafe_code)]

pub mod auth;
pub mod background;
pub mod backups;
pub mod compression;
pub mod config;
pub mod error;
pub mod health_telemetry;
pub mod ingest_writer;
pub mod json_guard;
pub mod replay_pipeline;
pub mod routes;
pub mod state;

pub use auth::{
    authenticate_mcp, require_mcp_auth, AdminAuth, CookieSigningKey, KeyCache, PasswordService,
    PublicProjectAuth, KEY_CACHE_TTL, MAX_KEY_CACHE_ENTRIES, SESSION_COOKIE_NAME, X_RATATA_API_KEY,
};
pub use background::{BackgroundTasks, DEFAULT_RETENTION_PRUNE_BATCH_SIZE};
pub use backups::{
    restore_from_backup, BackupRunRequest, BackupRunResult, BackupScope, BackupService,
    RestoreParams, RestoreSummary, EVENTS_SINGLE_PUT_THRESHOLD,
};
pub use compression::{
    BodyBytePermitGuard, BodyChunks, BoundedBody, BoundedBodyChunks, DecompressPool, IngestBody,
    IngestEncoding, LARGE_BODY_WIRE_THRESHOLD, MAX_CONCURRENT_DECOMPRESSIONS,
    MAX_CONCURRENT_LARGE_BODIES, MAX_EVENTS_PER_REQUEST, MAX_FLAGS_EVALUATE_BODY_BYTES,
    MAX_INFLIGHT_BODY_BYTES, MAX_INGEST_DECOMPRESSED_BYTES, MAX_INGEST_WIRE_BYTES,
    ZSTD_WINDOW_LOG_MAX,
};
pub use config::{
    LogFormat, ReplayPipelineConfig, S3Args, ServerConfig, ServerS3Config,
    DEFAULT_BACKUP_INTERVAL_SECS, DEFAULT_BIND_ADDR, DEFAULT_CONCURRENCY_LIMIT, DEFAULT_DATA_DIR,
    DEFAULT_FLY_REGION, DEFAULT_PGSYNC_INTERVAL_SECS, DEFAULT_REPLAY_FLUSH_BYTES,
    DEFAULT_REPLAY_FLUSH_INTERVAL_SECS, DEFAULT_REPLAY_PRUNE_INTERVAL_SECS,
    DEFAULT_REPLAY_STAGING_MAX_BYTES, DEFAULT_REPLAY_TTL_DAYS, DEFAULT_REQUEST_TIMEOUT_SECS,
    DEFAULT_RETENTION_INTERVAL_SECS, DEFAULT_S3_REGION, DEFAULT_VOLUME_SIZE_GB,
};
pub use error::ApiError;
pub use health_telemetry::{
    is_tracked_query_path, record_admin_query_latency, HealthTelemetry, LiveMcpHealthProvider,
    QueryLatencyRing, QUERY_LATENCY_RING_CAP,
};
pub use ingest_writer::{
    BatchReservation, BatchWriterConfig, BatchWriterHandle, IngestEnqueueError, IngestMetrics,
    IngestMetricsSnapshot, IngestRateTracker, DEFAULT_CHANNEL_CAPACITY, DEFAULT_COALESCE_WINDOW_MS,
    DEFAULT_MAX_BATCH_EVENTS, DEFAULT_MAX_FLUSH_INTERVAL_MS, DEFAULT_MAX_QUEUE_BYTES,
    DEFAULT_MAX_QUEUE_EVENTS, FLUSH_BYTE_THRESHOLD, INGEST_RATE_WINDOW_SECS,
};
pub use json_guard::{
    JsonBudgetError, JsonBudgetSummary, JsonWorkPool, PublicJsonScan, PublicJsonScanError,
    HEAVY_JSON_DESERIALIZE_HEAP_THRESHOLD, HEAVY_JSON_DESERIALIZE_RAW_THRESHOLD,
    HEAVY_JSON_HEAP_THRESHOLD, HEAVY_JSON_PARSE_THRESHOLD, MAX_CONCURRENT_JSON_PARSES,
    MAX_ESTIMATED_JSON_HEAP_BYTES, MAX_FLAGS_ESTIMATED_JSON_HEAP_BYTES, MAX_JSON_DEPTH,
    MAX_JSON_NODES,
};
pub use ratata_mcp::{McpAuthContext, ServerHealthSnapshot};
pub use replay_pipeline::{
    CompactionReport, ReplayIngestOutcome, ReplayPipeline, DEFAULT_REPLAY_PRUNE_BATCH_SIZE,
    MAX_CONCURRENT_REPLAY_VALIDATIONS, RPACK_CONTENT_TYPE, RTRP_CONTENT_TYPE,
};
pub use routes::build_router;
pub use routes::flags_public::MAX_CONCURRENT_HEAVY_FLAG_EVALS;
pub use state::{install_rustls_crypto_provider, AppState};

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

/// Maximum concurrent connections performing RFC 9112 §9.6 lingering close drains.
/// Worst-case stack buffer memory across all active linger tasks is `16 * 4 KiB = 64 KiB`.
const MAX_LINGERING_CLOSES: usize = 16;
/// Upper bound on unread request body bytes drained per lingering connection (`8 MiB`).
const MAX_LINGER_DRAIN_BYTES: usize = 8 * 1024 * 1024;
/// Per-read idle timeout during lingering close drain.
const LINGER_IDLE_TIMEOUT: Duration = Duration::from_millis(200);
/// Hard wall-clock deadline for a single lingering close drain.
const LINGER_MAX_DURATION: Duration = Duration::from_millis(1_000);

/// `axum::serve::Listener` wrapper yielding [`LingerTcpStream`] sockets that perform a bounded
/// RFC 9112 §9.6 lingering half-close (`SHUT_WR` + bounded unread-body drain) whenever Hyper drops
/// a connection before reading peer EOF (e.g. fast-rejecting an oversized `> 4 MiB` `POST` with
/// `413 Payload Too Large` before consuming the body, which otherwise triggers a kernel TCP `RST`).
struct LingerTcpListener {
    inner: TcpListener,
    linger_permits: Arc<Semaphore>,
    shutdown_ct: CancellationToken,
}

impl LingerTcpListener {
    fn new(inner: TcpListener, shutdown_ct: CancellationToken) -> Self {
        Self {
            inner,
            linger_permits: Arc::new(Semaphore::new(MAX_LINGERING_CLOSES)),
            shutdown_ct,
        }
    }
}

impl axum::serve::Listener for LingerTcpListener {
    type Io = LingerTcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        let (stream, addr) = <TcpListener as axum::serve::Listener>::accept(&mut self.inner).await;
        (
            LingerTcpStream {
                inner: Some(stream),
                saw_eof: false,
                write_shutdown: false,
                linger_permits: Arc::clone(&self.linger_permits),
                shutdown_ct: self.shutdown_ct.clone(),
            },
            addr,
        )
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        self.inner.local_addr()
    }
}

struct LingerTcpStream {
    inner: Option<TcpStream>,
    saw_eof: bool,
    write_shutdown: bool,
    linger_permits: Arc<Semaphore>,
    shutdown_ct: CancellationToken,
}

impl AsyncRead for LingerTcpStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let Some(stream) = self.inner.as_mut() else {
            self.saw_eof = true;
            return Poll::Ready(Ok(()));
        };
        let remaining = buf.remaining();
        let before = buf.filled().len();
        let poll = Pin::new(stream).poll_read(cx, buf);
        match &poll {
            Poll::Ready(Ok(())) if remaining > 0 && buf.filled().len() == before => {
                self.saw_eof = true;
            }
            Poll::Ready(Err(_)) => {
                self.saw_eof = true;
            }
            _ => {}
        }
        poll
    }
}

impl AsyncWrite for LingerTcpStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.inner.as_mut() {
            Some(stream) => Pin::new(stream).poll_write(cx, buf),
            None => Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "stream already closed",
            ))),
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.inner.as_mut() {
            Some(stream) => Pin::new(stream).poll_flush(cx),
            None => Poll::Ready(Ok(())),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let Some(stream) = self.inner.as_mut() else {
            self.write_shutdown = true;
            return Poll::Ready(Ok(()));
        };
        let poll = Pin::new(stream).poll_shutdown(cx);
        if matches!(poll, Poll::Ready(Ok(()))) {
            self.write_shutdown = true;
        }
        poll
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        match self.inner.as_mut() {
            Some(stream) => Pin::new(stream).poll_write_vectored(cx, bufs),
            None => Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "stream already closed",
            ))),
        }
    }

    fn is_write_vectored(&self) -> bool {
        self.inner
            .as_ref()
            .is_some_and(AsyncWrite::is_write_vectored)
    }
}

impl Drop for LingerTcpStream {
    fn drop(&mut self) {
        if self.saw_eof || self.shutdown_ct.is_cancelled() {
            return;
        }
        let Some(mut stream) = self.inner.take() else {
            return;
        };
        let Ok(permit) = self.linger_permits.clone().try_acquire_owned() else {
            return;
        };
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let write_shutdown = self.write_shutdown;
        let shutdown_ct = self.shutdown_ct.clone();

        handle.spawn(async move {
            let _permit = permit;
            if !write_shutdown {
                let _ = tokio::select! {
                    biased;
                    _ = shutdown_ct.cancelled() => return,
                    res = tokio::time::timeout(LINGER_IDLE_TIMEOUT, stream.shutdown()) => res,
                };
            }
            let deadline = tokio::time::Instant::now() + LINGER_MAX_DURATION;
            let mut buf = [0u8; 4096];
            let mut drained: usize = 0;
            while drained < MAX_LINGER_DRAIN_BYTES {
                let now = tokio::time::Instant::now();
                if now >= deadline {
                    break;
                }
                let wait = LINGER_IDLE_TIMEOUT.min(deadline.saturating_duration_since(now));
                let read_res = tokio::select! {
                    biased;
                    _ = shutdown_ct.cancelled() => break,
                    res = tokio::time::timeout(wait, stream.read(&mut buf)) => res,
                };
                match read_res {
                    Ok(Ok(0)) | Ok(Err(_)) | Err(_) => break,
                    Ok(Ok(n)) => {
                        drained = drained.saturating_add(n);
                    }
                }
            }
        });
    }
}

/// Convenience helper initializing [`AppState`] from [`ServerConfig`].
pub async fn init_app_state(config: ServerConfig) -> anyhow::Result<AppState> {
    AppState::init(config).await
}

/// Binds `config.bind`, initializes [`AppState`], runs background tasks, and serves HTTP until
/// `SIGINT` or `SIGTERM` triggers graceful shutdown (draining & checkpointing the batch writer).
pub async fn serve(config: ServerConfig) -> anyhow::Result<()> {
    let bind_addr = config.bind;
    let state = AppState::init(config).await?;
    let listener = TcpListener::bind(bind_addr).await?;
    tracing::info!(addr = %listener.local_addr()?, "ratata-server listening");
    serve_on_listener(listener, state, shutdown_signal()).await
}

/// Serves an already-initialized [`AppState`] on an explicit [`TcpListener`] (ideal for ephemeral
/// `127.0.0.1:0` integration tests and custom process supervision) with clean graceful shutdown.
pub async fn serve_on_listener<F>(
    listener: TcpListener,
    state: AppState,
    shutdown: F,
) -> anyhow::Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    let bg = if state.config.enable_background_tasks {
        Some(BackgroundTasks::spawn(state.clone()))
    } else {
        None
    };

    let router = build_router(state.clone());
    let linger_cancel = CancellationToken::new();
    let shutdown_cancel = linger_cancel.clone();
    let shutdown_with_linger = async move {
        shutdown.await;
        shutdown_cancel.cancel();
    };
    let linger_listener = LingerTcpListener::new(listener, linger_cancel.clone());
    let serve_result = axum::serve(linger_listener, router)
        .with_graceful_shutdown(shutdown_with_linger)
        .await;
    linger_cancel.cancel();

    if let Some(tasks) = bg {
        tasks.shutdown().await;
    }
    state.shutdown().await;

    serve_result.map_err(Into::into)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                let _ = sig.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {
            tracing::info!("received SIGINT; initiating graceful shutdown");
        }
        _ = terminate => {
            tracing::info!("received SIGTERM; initiating graceful shutdown");
        }
    }
}
