//! Background maintenance workers with clean `tokio::sync::watch` graceful shutdown:
//! 1. Periodic raw-event retention pruner (`Storage::prune_expired_events`, 10k-row chunks + expired sessions).
//! 2. Periodic external PostgreSQL due-source warehouse sync (`PgSyncCoordinator::sync_due_sources`).
//! 3. Session Replay `.rpack` compactor (woken by `replay_flush_interval` OR `>= replay_flush_bytes` `Notify`).
//! 4. Session Replay expired metadata & staging file pruner (`replay_prune_interval`, default 1h).
//! 5. Scheduled online SQLite-to-Tigris backup runner (`backup_interval`, default 24h; disabled if `None`).

use crate::backups::{BackupRunRequest, BackupScope};
use crate::replay_pipeline::DEFAULT_REPLAY_PRUNE_BATCH_SIZE;
use crate::state::AppState;
use chrono::Utc;
use std::time::Duration;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::MissedTickBehavior;

/// Default bounded deletion chunk size for periodic raw-event retention pruning.
pub const DEFAULT_RETENTION_PRUNE_BATCH_SIZE: usize = 10_000;

/// Handle owning background maintenance tasks with graceful shutdown coordination.
pub struct BackgroundTasks {
    shutdown_tx: watch::Sender<bool>,
    handles: Vec<JoinHandle<()>>,
}

impl BackgroundTasks {
    /// Spawns retention pruner, PG warehouse sync scheduler, replay `.rpack` compactor,
    /// replay pruner, and optional scheduled backup runner.
    pub fn spawn(state: AppState) -> Self {
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let mut handles = Vec::with_capacity(5);

        let retention_interval = state.config.retention_interval.max(Duration::from_secs(1));
        handles.push(spawn_retention_pruner(
            state.clone(),
            retention_interval,
            shutdown_rx.clone(),
        ));

        let pgsync_interval = state.config.pgsync_interval.max(Duration::from_secs(1));
        handles.push(spawn_pgsync_scheduler(
            state.clone(),
            pgsync_interval,
            shutdown_rx.clone(),
        ));

        let replay_flush_interval = state
            .config
            .replay
            .flush_interval
            .max(Duration::from_secs(1));
        handles.push(spawn_replay_compactor(
            state.clone(),
            replay_flush_interval,
            shutdown_rx.clone(),
        ));

        let replay_prune_interval = state
            .config
            .replay
            .prune_interval
            .max(Duration::from_secs(1));
        handles.push(spawn_replay_pruner(
            state.clone(),
            replay_prune_interval,
            shutdown_rx.clone(),
        ));

        if let Some(backup_interval) = state.config.backup_interval {
            if !backup_interval.is_zero() {
                handles.push(spawn_backup_scheduler(
                    state,
                    backup_interval.max(Duration::from_secs(1)),
                    shutdown_rx,
                ));
            }
        }

        Self {
            shutdown_tx,
            handles,
        }
    }

    /// Signals all background tasks to exit immediately (cancelling any in-flight scheduled sync
    /// wait) and awaits clean completion.
    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        let handles = std::mem::take(&mut self.handles);
        for handle in handles {
            let _ = handle.await;
        }
    }
}

impl Drop for BackgroundTasks {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
        for handle in self.handles.drain(..) {
            handle.abort();
        }
    }
}

/// Resolves immediately once shutdown is signaled (`true`) OR when the `shutdown_tx` sender is
/// dropped (eliminating any possibility of a busy-spin on `RecvError`).
async fn wait_for_shutdown(shutdown_rx: &mut watch::Receiver<bool>) {
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        if shutdown_rx.changed().await.is_err() {
            return;
        }
    }
}

fn spawn_retention_pruner(
    state: AppState,
    interval_duration: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_duration);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Consume immediate t=0 tick so startup stays instantaneous.
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                _ = ticker.tick() => {
                    let storage = state.storage.clone();
                    let now = Utc::now();
                    let prune_fut = tokio::task::spawn_blocking(move || {
                        storage.prune_expired_events(now, DEFAULT_RETENTION_PRUNE_BATCH_SIZE)
                    });
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => {
                            tracing::debug!("retention pruner interrupted by shutdown");
                            break;
                        }
                        res = prune_fut => {
                            match res {
                                Ok(Ok(stats)) => {
                                    if stats.events_deleted > 0 || stats.sessions_deleted > 0 {
                                        tracing::info!(
                                            events_deleted = stats.events_deleted,
                                            dedup_deleted = stats.dedup_deleted,
                                            sessions_deleted = stats.sessions_deleted,
                                            batches = stats.batches_executed,
                                            "background retention prune completed"
                                        );
                                    }
                                }
                                Ok(Err(err)) => {
                                    tracing::warn!(error = %err, "background retention prune failed");
                                }
                                Err(err) => {
                                    tracing::warn!(error = %err, "background retention prune task join failed");
                                }
                            }
                        }
                    }
                }
            }
        }
        tracing::debug!("background retention pruner stopped cleanly");
    })
}

fn spawn_pgsync_scheduler(
    state: AppState,
    interval_duration: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_duration);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Consume immediate t=0 tick so startup does not block on external network I/O.
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                _ = ticker.tick() => {
                    let now = Utc::now();
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => {
                            tracing::info!("cancelling in-flight scheduled warehouse sync for shutdown");
                            break;
                        }
                        sync_res = state.pgsync.sync_due_sources(now) => {
                            match sync_res {
                                Ok(outcomes) => {
                                    for outcome in outcomes {
                                        match outcome {
                                            Ok(report) => {
                                                tracing::info!(
                                                    source_id = report.source_id,
                                                    source_name = %report.source_name,
                                                    status = %report.status,
                                                    elapsed_ms = report.elapsed_ms,
                                                    tables = report.tables.len(),
                                                    "scheduled warehouse source sync finished"
                                                );
                                            }
                                            Err((source_id, err)) => {
                                                tracing::warn!(
                                                    source_id,
                                                    error = %err.sanitized_message(),
                                                    "scheduled warehouse source sync failed"
                                                );
                                            }
                                        }
                                    }
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        error = %err.sanitized_message(),
                                        "scheduled warehouse due-source sweep failed"
                                    );
                                }
                            }
                        }
                    }
                }
            }
        }
        tracing::debug!("background warehouse sync scheduler stopped cleanly");
    })
}

fn spawn_replay_compactor(
    state: AppState,
    interval_duration: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let notifier = state.replay_pipeline.flush_notifier();
        let mut ticker = tokio::time::interval(interval_duration);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        // Consume immediate t=0 tick so startup stays instantaneous.
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                _ = notifier.notified() => {
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        res = state.replay_pipeline.flush_now() => {
                            if let Err(err) = res {
                                tracing::warn!(error = ?err, "threshold-triggered replay compaction failed");
                            }
                        }
                    }
                }
                _ = ticker.tick() => {
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        res = state.replay_pipeline.flush_now() => {
                            if let Err(err) = res {
                                tracing::warn!(error = ?err, "periodic replay compaction failed");
                            }
                        }
                    }
                }
            }
        }
        tracing::debug!("background replay compactor stopped cleanly");
    })
}

fn spawn_replay_pruner(
    state: AppState,
    interval_duration: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_duration);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                _ = ticker.tick() => {
                    let now = Utc::now();
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => break,
                        res = state.replay_pipeline.prune_expired(now, DEFAULT_REPLAY_PRUNE_BATCH_SIZE) => {
                            match res {
                                Ok(stats) => {
                                    if stats.segments_deleted > 0 || stats.sessions_deleted > 0 {
                                        tracing::info!(
                                            segments_deleted = stats.segments_deleted,
                                            sessions_deleted = stats.sessions_deleted,
                                            session_persons_deleted = stats.session_persons_deleted,
                                            "background replay prune completed"
                                        );
                                    }
                                }
                                Err(err) => {
                                    tracing::warn!(error = ?err, "background replay prune failed");
                                }
                            }
                        }
                    }
                }
            }
        }
        tracing::debug!("background replay pruner stopped cleanly");
    })
}

fn spawn_backup_scheduler(
    state: AppState,
    interval_duration: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_duration);
        ticker.set_missed_tick_behavior(MissedTickBehavior::Skip);
        ticker.tick().await;

        loop {
            tokio::select! {
                biased;
                _ = wait_for_shutdown(&mut shutdown_rx) => break,
                _ = ticker.tick() => {
                    let req = BackupRunRequest {
                        scope: BackupScope::All,
                        date: None,
                        force: false,
                    };
                    tokio::select! {
                        biased;
                        _ = wait_for_shutdown(&mut shutdown_rx) => {
                            tracing::info!("cancelling scheduled backup run for shutdown");
                            break;
                        }
                        res = state.backup_service.run_backup(req, true) => {
                            match res {
                                Ok(report) => {
                                    tracing::info!(
                                        backups = report.backups.len(),
                                        events_exported = report.events_exported,
                                        elapsed_ms = report.elapsed_ms,
                                        "scheduled online SQLite backup completed"
                                    );
                                }
                                Err(err) => {
                                    tracing::warn!(error = ?err, "scheduled online SQLite backup failed");
                                }
                            }
                        }
                    }
                }
            }
        }
        tracing::debug!("background backup scheduler stopped cleanly");
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::ServerConfig;
    use ratata_pgsync::{CreateSourceRequest, PgClientConfig, SecretDsn};
    use ratata_storage::CreateProjectInput;
    use std::time::Instant;
    use tempfile::TempDir;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn shutdown_interrupts_stalled_pgsync_promptly_and_drop_cleans_up() {
        // TCP tarpit that accepts connections and never sends PG handshake bytes.
        let tarpit = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let tarpit_port = tarpit.local_addr().unwrap().port();
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();
        let tarpit_task = tokio::spawn(async move {
            let mut held_sockets = Vec::new();
            let mut tx = Some(accepted_tx);
            while let Ok((sock, _)) = tarpit.accept().await {
                if let Some(notify) = tx.take() {
                    let _ = notify.send(());
                }
                held_sockets.push(sock);
            }
        });

        let tmp = TempDir::new().unwrap();
        let mut cfg = ServerConfig::new(tmp.path());
        cfg.encryption_key =
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned());
        cfg.retention_interval = Duration::from_secs(3600);
        cfg.pgsync_interval = Duration::from_secs(1);
        cfg.pg_client = PgClientConfig {
            // Long timeout (20s) proves shutdown cancels the in-flight sync rather than waiting!
            connect_timeout: Duration::from_secs(20),
            statement_timeout: Duration::from_secs(20),
            lock_timeout: Duration::from_secs(20),
        };
        let state = AppState::init(cfg).await.unwrap();

        let proj = state
            .storage
            .create_project(
                &CreateProjectInput {
                    name: "BG Test".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                Utc::now(),
            )
            .unwrap();

        state
            .pgsync
            .create_source(
                proj.id,
                CreateSourceRequest {
                    name: "stalled_pg".to_owned(),
                    dsn: SecretDsn::new(format!(
                        "postgres://u:pw@127.0.0.1:{tarpit_port}/db?sslmode=disable"
                    )),
                    schema_name: "public".to_owned(),
                    tables: Vec::new(),
                    sync_interval_secs: 60,
                    enabled: true,
                },
            )
            .await
            .unwrap();

        let bg = BackgroundTasks::spawn(state.clone());

        // Wait until the scheduler actually opens a TCP connection to the stalled tarpit.
        tokio::time::timeout(Duration::from_secs(5), accepted_rx)
            .await
            .expect("scheduled pgsync should connect to tarpit within 5s")
            .expect("tarpit notified");

        // Shutdown MUST complete promptly (< 1s) despite 20s connect_timeout!
        let started = Instant::now();
        bg.shutdown().await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "BackgroundTasks::shutdown hung for {:?}",
            started.elapsed()
        );

        // Also verify dropping BackgroundTasks without calling .shutdown() aborts cleanly
        // (no busy-spin loop).
        let bg2 = BackgroundTasks::spawn(state.clone());
        let handles_check: Vec<_> = bg2.handles.iter().map(|h| h.abort_handle()).collect();
        drop(bg2);
        tokio::task::yield_now().await;
        tokio::time::sleep(Duration::from_millis(20)).await;
        for h in handles_check {
            assert!(
                h.is_finished(),
                "dropped BackgroundTasks handle must finish"
            );
        }

        tarpit_task.abort();
        state.shutdown().await;
    }

    #[tokio::test]
    async fn wait_for_shutdown_exits_on_sender_drop_without_spinning() {
        let (tx, mut rx) = watch::channel(false);
        drop(tx);
        tokio::time::timeout(Duration::from_millis(200), wait_for_shutdown(&mut rx))
            .await
            .expect("wait_for_shutdown must exit immediately when sender drops");
    }

    #[tokio::test]
    async fn shutdown_interrupts_stalled_threshold_replay_compaction_promptly() {
        use ratata_core::rtrp::{
            encode_chunk, CaptureMode, Compression, Orientation, Platform, RtrpChunk,
            RtrpChunkHeader, RtrpPayload,
        };
        use ratata_storage::StagedReplayChunkInput;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        // Connection 1 responds 200 OK to startup `PUT ?lifecycle`; Connection 2 tarpits the
        // threshold-triggered `.rpack` PUT so we can prove `BackgroundTasks::shutdown` cancels it.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tarpit_tx, tarpit_rx) = tokio::sync::oneshot::channel::<()>();
        let mock_task = tokio::spawn(async move {
            // 1. Accept lifecycle PUT and return 200 OK.
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                let _ = sock.shutdown().await;
            }
            // 2. Accept `.rpack` PUT and hold the socket open indefinitely.
            let mut held = Vec::new();
            let mut tx = Some(tarpit_tx);
            while let Ok((sock, _)) = listener.accept().await {
                if let Some(notify) = tx.take() {
                    let _ = notify.send(());
                }
                held.push(sock);
            }
        });

        let tmp = TempDir::new().unwrap();
        let mut cfg = ServerConfig::new(tmp.path());
        cfg.retention_interval = Duration::from_secs(3600);
        cfg.pgsync_interval = Duration::from_secs(3600);
        cfg.replay.flush_interval = Duration::from_secs(3600);
        cfg.backup_interval = None;
        cfg.s3.endpoint = Some(format!("http://127.0.0.1:{port}"));
        cfg.s3.bucket = Some("tarpit-bkt".to_owned());
        cfg.s3.region = "auto".to_owned();
        cfg.s3.access_key = Some("AKIA_TEST".to_owned());
        cfg.s3.secret_key = Some("SECRET_TEST".to_owned());

        let state = AppState::init(cfg).await.unwrap();
        let proj = state
            .storage
            .create_project(
                &CreateProjectInput {
                    name: "Replay Shutdown Test".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                Utc::now(),
            )
            .unwrap();

        // Write 1 valid staged `.rtrp` chunk + SQLite metadata so `flush_now()` enters `put_file`.
        let now_ms = Utc::now().timestamp_millis();
        let chunk = encode_chunk(&RtrpChunk {
            header: RtrpChunkHeader {
                compression: Compression::Zstd,
                capture_mode: CaptureMode::WebRrwebNdjson,
                has_crc32: true,
                is_final: false,
                has_full_snapshot: true,
                session_id: [0x11; 16],
                window_id: [0x22; 16],
                chunk_seq: 0,
                base_ts_ms: now_ms as u64,
                end_ts_ms: (now_ms + 500) as u64,
                platform: Platform::Web,
                viewport_w: 1280,
                viewport_h: 720,
                density_x100: 100,
                orientation: Orientation::LandscapeLeft,
                sdk_ver: "web-0.1.0".to_owned(),
                extensions: Vec::new(),
            },
            payload: RtrpPayload::WebRrwebNdjson(vec![r#"{"type":2}"#.to_owned()]),
        })
        .unwrap();
        let rel_path = format!("{}/staged_cancel.rtrp", proj.id);
        let full_path = state.replay_pipeline.staging_dir().join(&rel_path);
        std::fs::create_dir_all(full_path.parent().unwrap()).unwrap();
        std::fs::write(&full_path, &chunk).unwrap();
        state
            .storage
            .record_staged_replay_chunk(&StagedReplayChunkInput {
                project_id: proj.id,
                session_id: [0x11; 16],
                window_id: [0x22; 16],
                chunk_seq: 0,
                staging_rel_path: rel_path,
                byte_len: chunk.len() as u64,
                start_ts_ms: now_ms,
                end_ts_ms: now_ms + 500,
                platform: Platform::Web.to_u8(),
                capture_mode: CaptureMode::WebRrwebNdjson.to_u8(),
                viewport_w: 1280,
                viewport_h: 720,
                has_full_snapshot: true,
                now_ms,
            })
            .unwrap();

        let bg = BackgroundTasks::spawn(state.clone());
        state.replay_pipeline.notify_flush();

        tokio::time::timeout(Duration::from_secs(5), tarpit_rx)
            .await
            .expect("threshold-triggered replay compaction should connect to S3 within 5s")
            .expect("tarpit notified");

        let started = Instant::now();
        bg.shutdown().await;
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "BackgroundTasks::shutdown hung on threshold compaction for {:?}",
            started.elapsed()
        );

        // Wait briefly for detached AsyncTempFileGuard::drop to remove `rpack_*.tmp`.
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let tmp_left: Vec<_> = std::fs::read_dir(tmp.path().join("tmp"))
                .unwrap()
                .flatten()
                .collect();
            if tmp_left.is_empty() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "cancelled flush_now leaked temp rpack files: {tmp_left:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // Stop tarpit before `state.shutdown()` so final flush fails fast on connection refused.
        mock_task.abort();
        let _ = mock_task.await;
        state.shutdown().await;
    }
}
