//! External PostgreSQL read-only client (`tokio-postgres` + `tokio-postgres-rustls` + `webpki-roots`).
//!
//! Enforces `BEGIN READ ONLY` + `SET LOCAL statement_timeout` + `SET LOCAL lock_timeout` +
//! explicit `ROLLBACK` on every transaction, cleanly cleans up background connection tasks on drop
//! or close, and sanitizes all PostgreSQL errors so passwords/DSNs can never leak.

use crate::crypto::{parse_dsn_internal, SanitizedPgMeta, SecretDsn};
use crate::error::PgSyncError;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tokio::task::JoinHandle;
use tokio_postgres::config::SslMode;
use tokio_postgres::types::ToSql;
use tokio_postgres::{Client, NoTls, Row, Transaction};
use tokio_postgres_rustls::MakeRustlsConnect;

/// Default TCP/TLS connection timeout (10 seconds).
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default PostgreSQL per-statement timeout inside read-only sync transactions (30 seconds).
pub const DEFAULT_STATEMENT_TIMEOUT: Duration = Duration::from_secs(30);
/// Default PostgreSQL lock acquisition timeout inside read-only sync transactions (5 seconds).
pub const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(5);

const MAX_TIMEOUT_MS: u64 = 86_400_000;

/// Timeout settings for external PostgreSQL read-only connections and transactions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PgClientConfig {
    pub connect_timeout: Duration,
    pub statement_timeout: Duration,
    pub lock_timeout: Duration,
}

impl Default for PgClientConfig {
    fn default() -> Self {
        Self {
            connect_timeout: DEFAULT_CONNECT_TIMEOUT,
            statement_timeout: DEFAULT_STATEMENT_TIMEOUT,
            lock_timeout: DEFAULT_LOCK_TIMEOUT,
        }
    }
}

impl PgClientConfig {
    /// Validates timeout bounds (rejecting zero/sub-ms durations and values > 24h).
    pub fn validate(&self) -> Result<(u64, u64), PgSyncError> {
        let conn_ms = u64::try_from(self.connect_timeout.as_millis())
            .map_err(|_| PgSyncError::InvalidConfig("connect_timeout overflow".to_owned()))?;
        if conn_ms == 0 || conn_ms > MAX_TIMEOUT_MS {
            return Err(PgSyncError::InvalidConfig(
                "connect_timeout must be between 1ms and 24h".to_owned(),
            ));
        }
        let stmt_ms = u64::try_from(self.statement_timeout.as_millis())
            .map_err(|_| PgSyncError::InvalidConfig("statement_timeout overflow".to_owned()))?;
        let lock_ms = u64::try_from(self.lock_timeout.as_millis())
            .map_err(|_| PgSyncError::InvalidConfig("lock_timeout overflow".to_owned()))?;
        if stmt_ms == 0 || stmt_ms > MAX_TIMEOUT_MS {
            return Err(PgSyncError::InvalidConfig(
                "statement_timeout must be between 1ms and 24h".to_owned(),
            ));
        }
        if lock_ms == 0 || lock_ms > MAX_TIMEOUT_MS {
            return Err(PgSyncError::InvalidConfig(
                "lock_timeout must be between 1ms and 24h".to_owned(),
            ));
        }
        Ok((stmt_ms, lock_ms))
    }
}

const FORBIDDEN_RO_TX_KEYWORDS: &[&str] = &["COMMIT", "ROLLBACK", "ABORT", "END", "PREPARE"];

/// Strips leading whitespace, `-- ...` line comments, and nested `/* ... */` block comments,
/// rejecting statements whose leading keyword could terminate or escape the active
/// `BEGIN READ ONLY` transaction (`COMMIT`, `ROLLBACK`, `ABORT`, `END`, `PREPARE`).
///
/// Intentionally allows `SET ...`, `INSERT ...`, `UPDATE ...`, `DELETE ...`, `CREATE ...`,
/// `DROP ...`, and `SELECT nextval(...)` to reach PostgreSQL so PostgreSQL itself enforces
/// read-only isolation with genuine `SQLSTATE 25001` / `25006`.
pub(crate) fn reject_tx_termination_sql(sql: &str) -> Result<(), PgSyncError> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    loop {
        // Skip PostgreSQL whitespace (` `, `\t`, `\n`, `\r`, `\x0B` vertical tab, `\x0C` form feed),
        // Unicode whitespace, and leading empty statement semicolons.
        while i < len {
            let ch = sql[i..].chars().next().unwrap_or('\0');
            if matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0B' | '\x0C' | ';') || ch.is_whitespace()
            {
                i += ch.len_utf8();
            } else {
                break;
            }
        }

        // Skip `-- ...` line comments (PostgreSQL `scan.l` terminates on either `\n` or `\r`).
        if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }

        // Skip nested `/* ... */` PostgreSQL block comments.
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth: usize = 1;
            while i < len && depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    let ch = sql[i..].chars().next().unwrap_or('\0');
                    i += ch.len_utf8();
                }
            }
            if depth > 0 {
                return Err(PgSyncError::InvalidConfig(
                    "unterminated SQL block comment in read-only transaction".to_owned(),
                ));
            }
            continue;
        }

        break;
    }

    let token_start = i;
    while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_' || bytes[i] == b'$') {
        i += 1;
    }
    let token = &sql[token_start..i];
    if FORBIDDEN_RO_TX_KEYWORDS
        .iter()
        .any(|kw| token.eq_ignore_ascii_case(kw))
    {
        return Err(PgSyncError::InvalidConfig(format!(
            "transaction-control statement '{}' is forbidden inside a read-only transaction",
            token.to_ascii_uppercase()
        )));
    }
    Ok(())
}

/// Read-only PostgreSQL transaction handle passed to [`PgReadOnlyClient::with_readonly_tx`].
///
/// Intentionally omits `commit()` and multi-statement `batch_execute()`, rejects leading
/// transaction-termination keywords (`COMMIT`, `ROLLBACK`, `ABORT`, `END`, `PREPARE`), and
/// executes strictly after a snapshot-locking query so callers can never switch the transaction
/// to read-write or commit mutations; the outer helper always terminates with `ROLLBACK`.
pub struct ReadOnlyTx<'a> {
    tx: Transaction<'a>,
    meta: &'a SanitizedPgMeta,
}

impl<'a> ReadOnlyTx<'a> {
    /// Executes a parameterized SQL query and returns all resulting rows.
    pub async fn query(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, PgSyncError> {
        reject_tx_termination_sql(sql)?;
        self.tx
            .query(sql, params)
            .await
            .map_err(|e| sanitize_pg_error(&e, self.meta))
    }

    /// Executes a parameterized SQL query expecting at most one row.
    pub async fn query_opt(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Option<Row>, PgSyncError> {
        reject_tx_termination_sql(sql)?;
        self.tx
            .query_opt(sql, params)
            .await
            .map_err(|e| sanitize_pg_error(&e, self.meta))
    }

    /// Executes a parameterized SQL query expecting exactly one row.
    pub async fn query_one(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Row, PgSyncError> {
        reject_tx_termination_sql(sql)?;
        self.tx
            .query_one(sql, params)
            .await
            .map_err(|e| sanitize_pg_error(&e, self.meta))
    }

    /// Executes a parameterized SQL statement (e.g., `DECLARE ... CURSOR`, `CLOSE ...`).
    pub async fn execute(
        &self,
        sql: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<u64, PgSyncError> {
        reject_tx_termination_sql(sql)?;
        self.tx
            .execute(sql, params)
            .await
            .map_err(|e| sanitize_pg_error(&e, self.meta))
    }
}

/// External PostgreSQL client restricted to explicit `BEGIN READ ONLY` transactions.
pub struct PgReadOnlyClient {
    client: Option<Client>,
    meta: SanitizedPgMeta,
    config: PgClientConfig,
    conn_task: Option<JoinHandle<()>>,
}

impl fmt::Debug for PgReadOnlyClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgReadOnlyClient")
            .field("meta", &self.meta)
            .field("config", &self.config)
            .finish()
    }
}

impl Drop for PgReadOnlyClient {
    fn drop(&mut self) {
        drop(self.client.take());
        if let Some(handle) = self.conn_task.take() {
            handle.abort();
        }
    }
}

impl PgReadOnlyClient {
    /// Connects to an external PostgreSQL server using a redacted [`SecretDsn`].
    ///
    /// Supports both `sslmode=disable` (`NoTls`, for local/Docker) and
    /// `sslmode=prefer | require | verify-ca | verify-full` (`tokio-postgres-rustls` with
    /// `aws_lc_rs` + `webpki-roots`). Immediately enforces session-level read-only mode and
    /// statement/lock timeouts on the new session.
    pub async fn connect(dsn: &SecretDsn, config: PgClientConfig) -> Result<Self, PgSyncError> {
        let (stmt_ms, lock_ms) = config.validate()?;
        let (meta, mut pg_cfg) = parse_dsn_internal(dsn)?;

        // Bound connect_timeout so a hostile DSN cannot specify an infinite connect wait.
        let effective_connect_timeout = match pg_cfg.get_connect_timeout() {
            Some(existing) if !existing.is_zero() => (*existing).min(config.connect_timeout),
            _ => config.connect_timeout,
        };
        pg_cfg.connect_timeout(effective_connect_timeout);

        if pg_cfg.get_application_name().is_none() {
            pg_cfg.application_name("ratata-pgsync");
        }

        let connect_deadline = effective_connect_timeout.saturating_add(Duration::from_millis(250));

        let (client, conn_task) = match pg_cfg.get_ssl_mode() {
            SslMode::Disable => {
                let (client, connection) =
                    tokio::time::timeout(connect_deadline, pg_cfg.connect(NoTls))
                        .await
                        .map_err(|_| PgSyncError::Timeout {
                            host: meta.host.clone(),
                            port: meta.port,
                            message: "connection timed out".to_owned(),
                        })?
                        .map_err(|e| sanitize_pg_error(&e, &meta))?;

                let log_host = meta.host.clone();
                let log_port = meta.port;
                let handle = tokio::spawn(async move {
                    if let Err(err) = connection.await {
                        let sqlstate = err.code().map(|c| c.code().to_owned());
                        tracing::debug!(
                            host = %log_host,
                            port = log_port,
                            sqlstate = ?sqlstate,
                            "external postgres connection terminated"
                        );
                    }
                });
                (client, handle)
            }
            _ => {
                let tls_cfg = shared_rustls_client_config()?;
                let tls = MakeRustlsConnect::new(tls_cfg);
                let (client, connection) =
                    tokio::time::timeout(connect_deadline, pg_cfg.connect(tls))
                        .await
                        .map_err(|_| PgSyncError::Timeout {
                            host: meta.host.clone(),
                            port: meta.port,
                            message: "TLS connection timed out".to_owned(),
                        })?
                        .map_err(|e| sanitize_pg_error(&e, &meta))?;

                let log_host = meta.host.clone();
                let log_port = meta.port;
                let handle = tokio::spawn(async move {
                    if let Err(err) = connection.await {
                        let sqlstate = err.code().map(|c| c.code().to_owned());
                        tracing::debug!(
                            host = %log_host,
                            port = log_port,
                            sqlstate = ?sqlstate,
                            "external postgres TLS connection terminated"
                        );
                    }
                });
                (client, handle)
            }
        };

        // Immediately enforce session-level read-only mode & timeouts so hostile DSN `options`
        // (e.g., `-c default_transaction_read_only=off -c statement_timeout=0`) are defeated at
        // the session level as well as inside every transaction.
        let session_init_sql = format!(
            "SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; \
             SET default_transaction_read_only = on; \
             SET statement_timeout = '{stmt_ms}'; \
             SET lock_timeout = '{lock_ms}';"
        );
        let init_res = tokio::time::timeout(
            effective_connect_timeout,
            client.batch_execute(&session_init_sql),
        )
        .await;

        match init_res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                drop(client);
                conn_task.abort();
                return Err(sanitize_pg_error(&err, &meta));
            }
            Err(_) => {
                drop(client);
                conn_task.abort();
                return Err(PgSyncError::Timeout {
                    host: meta.host,
                    port: meta.port,
                    message: "session initialization timed out".to_owned(),
                });
            }
        }

        Ok(Self {
            client: Some(client),
            meta,
            config,
            conn_task: Some(conn_task),
        })
    }

    /// Returns the sanitized connection metadata (never includes password or DSN).
    pub fn meta(&self) -> &SanitizedPgMeta {
        &self.meta
    }

    /// Returns the configured timeouts.
    pub fn config(&self) -> PgClientConfig {
        self.config
    }

    /// Executes `f` strictly inside a PostgreSQL `BEGIN READ ONLY` transaction with validated
    /// `SET LOCAL statement_timeout` and `SET LOCAL lock_timeout`, a snapshot-locking `SELECT 1`
    /// barrier (preventing `SET LOCAL transaction_read_only = off` / `SET TRANSACTION READ WRITE`),
    /// and guaranteed termination via `ROLLBACK`.
    pub async fn with_readonly_tx<'a, F, T>(&'a mut self, f: F) -> Result<T, PgSyncError>
    where
        F: for<'tx> FnOnce(
            &'tx ReadOnlyTx<'a>,
        )
            -> Pin<Box<dyn Future<Output = Result<T, PgSyncError>> + Send + 'tx>>,
    {
        let (stmt_ms, lock_ms) = self.config.validate()?;
        let client = self
            .client
            .as_mut()
            .ok_or_else(|| PgSyncError::Internal("postgres client already closed".to_owned()))?;

        let tx = client
            .build_transaction()
            .read_only(true)
            .start()
            .await
            .map_err(|e| sanitize_pg_error(&e, &self.meta))?;

        let timeout_sql = format!(
            "SET LOCAL statement_timeout = '{stmt_ms}'; SET LOCAL lock_timeout = '{lock_ms}';"
        );
        if let Err(err) = tx.batch_execute(&timeout_sql).await {
            let sanitized = sanitize_pg_error(&err, &self.meta);
            let _ = tx.rollback().await;
            return Err(sanitized);
        }

        // Execute a real query before yielding `ReadOnlyTx` so PostgreSQL locks the transaction
        // snapshot (`FirstSnapshotSet = true`) and rejects `SET LOCAL transaction_read_only = off`
        // / `SET TRANSACTION READ WRITE` with `SQLSTATE 25001`.
        if let Err(err) = tx.query_one("SELECT 1", &[]).await {
            let sanitized = sanitize_pg_error(&err, &self.meta);
            let _ = tx.rollback().await;
            return Err(sanitized);
        }

        let ro_tx = ReadOnlyTx {
            tx,
            meta: &self.meta,
        };
        let outcome = f(&ro_tx).await;
        let rb_res = ro_tx.tx.rollback().await;

        match (outcome, rb_res) {
            (Ok(value), Ok(())) => Ok(value),
            (Ok(_), Err(rb_err)) => Err(sanitize_pg_error(&rb_err, &self.meta)),
            (Err(orig_err), Ok(())) => Err(orig_err),
            (Err(orig_err), Err(_)) => Err(orig_err),
        }
    }

    /// Runs a lightweight `SELECT 1` connectivity check inside a read-only transaction.
    pub async fn ping(&mut self) -> Result<(), PgSyncError> {
        self.with_readonly_tx(|tx| {
            Box::pin(async move {
                let row = tx.query_one("SELECT 1", &[]).await?;
                let val: i32 = row.try_get(0).map_err(|_| {
                    PgSyncError::Internal("unexpected ping response from postgres".to_owned())
                })?;
                if val != 1 {
                    return Err(PgSyncError::Internal(
                        "unexpected ping value from postgres".to_owned(),
                    ));
                }
                Ok(())
            })
        })
        .await
    }

    /// Gracefully closes the external PostgreSQL connection and joins/aborts the driver task.
    pub async fn close(mut self) {
        drop(self.client.take());
        if let Some(handle) = self.conn_task.take() {
            let abort_handle = handle.abort_handle();
            if tokio::time::timeout(Duration::from_secs(2), handle)
                .await
                .is_err()
            {
                abort_handle.abort();
            }
        }
    }
}

fn is_io_timeout_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(source) = cur {
        if let Some(io_err) = source.downcast_ref::<std::io::Error>() {
            if io_err.kind() == std::io::ErrorKind::TimedOut {
                return true;
            }
        }
        cur = source.source();
    }
    false
}

/// Converts a `tokio_postgres::Error` into a strictly sanitized [`PgSyncError::Timeout`] or
/// [`PgSyncError::Postgres`].
///
/// Extracts ONLY timeout status (`io::ErrorKind::TimedOut`), `SQLSTATE`, PostgreSQL server error
/// message (when present), and sanitized `host:port`. Never embeds DSNs, passwords, or raw client
/// transport debug strings.
pub(crate) fn sanitize_pg_error(
    err: &tokio_postgres::Error,
    meta: &SanitizedPgMeta,
) -> PgSyncError {
    if is_io_timeout_error(err) {
        return PgSyncError::Timeout {
            host: meta.host.clone(),
            port: meta.port,
            message: "connection timed out".to_owned(),
        };
    }

    let sqlstate = err.code().map(|c| c.code().to_owned());
    let message = if let Some(db_err) = err.as_db_error() {
        db_err.message().to_owned()
    } else if err.is_closed() {
        "postgres connection closed unexpectedly".to_owned()
    } else {
        "postgres transport or TLS error".to_owned()
    };

    PgSyncError::Postgres {
        sqlstate,
        message,
        host: meta.host.clone(),
        port: meta.port,
    }
}

static RUSTLS_CONFIG: OnceLock<Result<rustls::ClientConfig, String>> = OnceLock::new();

fn shared_rustls_client_config() -> Result<rustls::ClientConfig, PgSyncError> {
    let res = RUSTLS_CONFIG.get_or_init(|| {
        let mut root_store = rustls::RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|_| "failed to configure rustls TLS protocol versions".to_owned())
            .map(|builder| {
                builder
                    .with_root_certificates(root_store)
                    .with_no_client_auth()
            })
    });

    match res {
        Ok(cfg) => Ok(cfg.clone()),
        Err(msg) => Err(PgSyncError::Internal(msg.clone())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::io;
    use std::task::{Context, Poll};
    use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

    struct FailIoStream {
        kind: io::ErrorKind,
    }

    impl AsyncRead for FailIoStream {
        fn poll_read(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &mut ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::new(self.kind, "simulated io error")))
        }
    }

    impl AsyncWrite for FailIoStream {
        fn poll_write(
            self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            _buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            Poll::Ready(Err(io::Error::new(self.kind, "simulated io error")))
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Err(io::Error::new(self.kind, "simulated io error")))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[test]
    fn client_config_rejects_zero_subms_and_excessive_timeouts() {
        assert!(PgClientConfig::default().validate().is_ok());

        for bad in [
            PgClientConfig {
                statement_timeout: Duration::ZERO,
                ..PgClientConfig::default()
            },
            PgClientConfig {
                statement_timeout: Duration::from_micros(999),
                ..PgClientConfig::default()
            },
            PgClientConfig {
                lock_timeout: Duration::ZERO,
                ..PgClientConfig::default()
            },
            PgClientConfig {
                lock_timeout: Duration::from_micros(500),
                ..PgClientConfig::default()
            },
            PgClientConfig {
                connect_timeout: Duration::ZERO,
                ..PgClientConfig::default()
            },
            PgClientConfig {
                connect_timeout: Duration::from_micros(999),
                ..PgClientConfig::default()
            },
            PgClientConfig {
                connect_timeout: Duration::MAX,
                ..PgClientConfig::default()
            },
            PgClientConfig {
                connect_timeout: Duration::from_secs(86_401),
                ..PgClientConfig::default()
            },
        ] {
            assert!(
                bad.validate().is_err(),
                "expected config to be rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn reject_tx_termination_sql_blocks_escapes_and_allows_normal_and_pg_enforced_sql() {
        let blocked = [
            "ROLLBACK",
            "rollback;",
            "  \t\n  COMMIT WORK",
            "/* outer /* nested */ */ ROLLBACK AND CHAIN",
            "-- line comment\nABORT",
            "--\rROLLBACK",
            "-- comment\rCOMMIT",
            "-- comment\r\nABORT",
            "-- /*\rABORT",
            "--\rEND WORK",
            "--\rPREPARE TRANSACTION 'x'",
            "\x0BROLLBACK",
            "\x0CROLLBACK",
            "\x0B\x0C-- cr\rCOMMIT",
            "/* c1 */ -- c2\nEND TRANSACTION",
            "PREPARE TRANSACTION 'x'",
            "prepare stmt as select 1",
            ";; rollback",
            "COMMIT/*inline*/",
            "/* unterminated block comment",
        ];
        for sql in blocked {
            assert!(
                reject_tx_termination_sql(sql).is_err(),
                "expected forbidden SQL to be rejected: {sql:?}"
            );
        }

        let allowed = [
            "SELECT 1",
            "/* comment */ SELECT rollback_id, end_time, commit_hash FROM audits",
            "--\rSELECT 1",
            "\x0BSELECT 1",
            "DECLARE ratata_cur NO SCROLL CURSOR FOR SELECT 1",
            "FETCH 1000 FROM ratata_cur",
            "CLOSE ratata_cur",
            "SET LOCAL transaction_read_only = off",
            "SET TRANSACTION READ WRITE",
            "INSERT INTO t VALUES (1)",
            "UPDATE t SET x = 1",
            "DELETE FROM t",
            "CREATE TABLE t (id INT)",
            "DROP TABLE t",
            "SELECT nextval('public.test_seq')",
        ];
        for sql in allowed {
            assert!(
                reject_tx_termination_sql(sql).is_ok(),
                "expected SQL to pass client pre-check: {sql:?}"
            );
        }
    }

    #[tokio::test]
    async fn sanitize_pg_error_classifies_io_timed_out_as_structured_timeout() {
        let meta = SanitizedPgMeta {
            host: "db.internal.example".to_owned(),
            port: 5432,
            database_name: "appdb".to_owned(),
            username: "ro".to_owned(),
            ssl_mode: "disable".to_owned(),
        };

        let mut pg_cfg = tokio_postgres::Config::new();
        pg_cfg.user("ro").dbname("appdb");

        // Real tokio_postgres::Error wrapping io::ErrorKind::TimedOut -> PgSyncError::Timeout (HTTP 504).
        let timed_out_pg_err = pg_cfg
            .connect_raw(
                FailIoStream {
                    kind: io::ErrorKind::TimedOut,
                },
                NoTls,
            )
            .await
            .err()
            .expect("mock TimedOut stream must fail connect_raw");
        assert!(is_io_timeout_error(&timed_out_pg_err));
        let sanitized_timeout = sanitize_pg_error(&timed_out_pg_err, &meta);
        assert!(
            matches!(
                sanitized_timeout,
                PgSyncError::Timeout {
                    ref host,
                    port: 5432,
                    ..
                } if host == "db.internal.example"
            ),
            "expected PgSyncError::Timeout, got: {sanitized_timeout:?}"
        );
        assert!(sanitized_timeout.is_timeout());
        assert!(sanitized_timeout.is_upstream_error());

        // Non-timeout transport error (ConnectionRefused) stays PgSyncError::Postgres (HTTP 502).
        let refused_pg_err = pg_cfg
            .connect_raw(
                FailIoStream {
                    kind: io::ErrorKind::ConnectionRefused,
                },
                NoTls,
            )
            .await
            .err()
            .expect("mock ConnectionRefused stream must fail connect_raw");
        assert!(!is_io_timeout_error(&refused_pg_err));
        let sanitized_refused = sanitize_pg_error(&refused_pg_err, &meta);
        assert!(
            matches!(sanitized_refused, PgSyncError::Postgres { .. }),
            "expected PgSyncError::Postgres, got: {sanitized_refused:?}"
        );
        assert!(!sanitized_refused.is_timeout());
        assert!(sanitized_refused.is_upstream_error());
    }

    #[test]
    fn rustls_client_config_initializes_with_aws_lc_rs_and_webpki_roots() {
        let cfg = shared_rustls_client_config().unwrap();
        // Repeated calls reuse the initialized config cleanly.
        let _cfg2 = shared_rustls_client_config().unwrap();
        let _tls = MakeRustlsConnect::new(cfg);
    }

    proptest! {
        #[test]
        fn prop_reject_tx_termination_sql_never_panics_on_arbitrary_utf8(sql in "\\PC{0,128}") {
            let _ = reject_tx_termination_sql(&sql);
        }
    }
}
