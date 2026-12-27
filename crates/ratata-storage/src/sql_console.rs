//! Datasette-hardened read-only SQL Console engine (`SqlConsolePool`).
//!
//! Defense-in-depth layers applied to every pooled SQL Console connection:
//! 1. Opened with `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` (OS/SQLite read-only mode).
//! 2. Configured via [`configure_readonly_attached_conn`] (`1 MiB` main + `1 MiB` `events_db` cache,
//!    `mmap_size = 0`, `temp_store = FILE`, `busy_timeout = 2_000 ms`, `SQLITE_INNOCUOUS` UDFs
//!    `ratata_json`/`ratata_uuid`, `TEMP VIEW events_v`, `PRAGMA query_only = 1`, and
//!    `PRAGMA trusted_schema = 0`).
//! 3. All 12 `SQLITE_LIMIT_*` resource caps applied (1 MiB string/blob, 64 KiB SQL, 128 cols,
//!    64 expr depth, 16 compound selects, 50k VDBE ops, 32 function args, 1 attached DB,
//!    512 LIKE pattern length, 256 bind variables, 0 worker threads, 16 CTEs).
//! 4. Permanent `progress_handler(1_000)` backed by a panic-safe RAII [`ProgressDeadline`]
//!    (`3_000 ms` hard timeout) + [`SqlQueryCancelToken`] wrapping `rusqlite::InterruptHandle`
//!    for immediate cancellation on client disconnect.
//! 5. Permanent fail-closed SQLite `authorizer` installed **LAST**, permitting strictly `Select`,
//!    `Recursive`, non-blocked `Read` (case-insensitively denying `api_keys`, `admin_users`,
//!    `admin_sessions`, `warehouse_sources`, `sqlite_*`, `pragma_*`, `*__staging`), and non-blocked
//!    `Function` calls; returning `Authorization::Deny` (never `Ignore`) for ALL other actions.
//!    Project-scoped execution additionally shadows every multi-tenant table with project-filtered
//!    `TEMP VIEW`s and restricts base-table reads strictly to trusted `TEMP VIEW` expansion plus
//!    the caller project's own `wh_*` warehouse tables.
//! 6. Single-statement preparation + `!stmt.readonly()` defense-in-depth + `fetchmany(limit + 1)`
//!    truncation (`default/max = 1_000`) + `8 MiB` response byte ceiling.

use crate::codec::register_udfs;
use crate::error::StorageError;
use crate::pool::configure_readonly_attached_conn;
use ratata_core::ProjectId;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::limits::Limit;
use rusqlite::types::{Value as SqliteValue, ValueRef};
use rusqlite::{Connection, ErrorCode, InterruptHandle, OpenFlags, ToSql};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map as JsonMap, Number as JsonNumber, Value as JsonValue};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};
use thiserror::Error;

/// Default number of dedicated read-only SQL Console connections (separate from `ReaderPool`).
pub const DEFAULT_SQL_CONSOLE_POOL_SIZE: usize = 2;
/// Per-connection `core.db` (`main`) page cache for SQL Console (1 MiB).
pub const DEFAULT_SQL_CONSOLE_MAIN_CACHE_KIB: i64 = 1024;
/// Per-connection `events.db` (`events_db`) page cache for SQL Console (1 MiB -> 2 MiB total).
pub const DEFAULT_SQL_CONSOLE_EVENTS_CACHE_KIB: i64 = 1024;
/// SQLite `busy_timeout` for SQL Console connections (2 seconds).
pub const DEFAULT_SQL_CONSOLE_BUSY_TIMEOUT_MS: u64 = 2_000;
/// Hard per-query execution timeout enforced by SQLite `progress_handler(1_000)` (3 seconds).
pub const DEFAULT_SQL_TIMEOUT_MS: u64 = 3_000;
/// Bounded checkout wait when all SQL Console connections are busy (5 seconds).
pub const DEFAULT_SQL_CHECKOUT_TIMEOUT_MS: u64 = 5_000;
/// Default and maximum row count returned by a single SQL Console query.
pub const DEFAULT_SQL_ROW_LIMIT: usize = 1_000;
/// Hard ceiling on rows returned by a single SQL Console query.
pub const MAX_SQL_ROW_LIMIT: usize = 1_000;
/// Maximum SQL text length in bytes (`SQLITE_LIMIT_SQL_LENGTH` = 64 KiB).
pub const MAX_SQL_LENGTH_BYTES: usize = 65_536;
/// Maximum bind parameter count (`SQLITE_LIMIT_VARIABLE_NUMBER` = 256).
pub const MAX_SQL_PARAMS: usize = 256;
/// Maximum cumulative serialized cell payload per query response (8 MiB RAM cap).
pub const MAX_SQL_RESULT_BYTES: usize = 8 * 1024 * 1024;
/// Approximate row count scan cap per table in `schema()` (`LIMIT 100001`).
pub const SCHEMA_ROW_COUNT_CAP: u64 = 100_000;
/// Per-table approximate count progress-handler timeout in `schema()` (200 ms).
pub const SCHEMA_COUNT_TIMEOUT_MS: u64 = 200;

/// Progress handler VDBE opcode interval (`set_progress_handler(1000, ...)`).
const PROGRESS_HANDLER_OPS: std::ffi::c_int = 1_000;

/// Dedicated error enum for SQL Console operations (kept separate from [`StorageError`] so existing
/// exhaustive `match` expressions on [`StorageError`] remain 100% backward-compatible).
#[derive(Debug, Error)]
pub enum SqlConsoleError {
    #[error("SQL operation forbidden: {0}")]
    Forbidden(String),

    #[error("SQL query timed out: {0}")]
    Timeout(String),

    #[error("invalid SQL query: {0}")]
    InvalidQuery(String),

    #[error("SQL console pool saturated: {0}")]
    PoolBusy(String),

    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
}

/// Bind parameters for a SQL Console query: either positional (`[1, "a"]`) or named (`{":pid": 1}`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SqlParams {
    Positional(Vec<JsonValue>),
    Named(JsonMap<String, JsonValue>),
}

impl Default for SqlParams {
    fn default() -> Self {
        Self::Positional(Vec::new())
    }
}

impl SqlParams {
    /// Returns the number of supplied parameters.
    pub fn len(&self) -> usize {
        match self {
            Self::Positional(v) => v.len(),
            Self::Named(m) => m.len(),
        }
    }

    /// Returns `true` if no parameters were supplied.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn deserialize_sql_params<'de, D>(deserializer: D) -> Result<SqlParams, D::Error>
where
    D: Deserializer<'de>,
{
    Ok(Option::<SqlParams>::deserialize(deserializer)?.unwrap_or_default())
}

/// Input payload for [`SqlConsolePool::execute_query`].
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SqlQueryRequest {
    pub sql: String,
    #[serde(default, deserialize_with = "deserialize_sql_params")]
    pub params: SqlParams,
    #[serde(default, alias = "max_rows")]
    pub limit: Option<usize>,
}

/// Output payload returned by [`SqlConsolePool::execute_query`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SqlQueryResponse {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<JsonValue>>,
    pub row_count: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

/// Column metadata returned by [`SqlConsolePool::schema`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlColumnSchema {
    pub name: String,
    pub column_type: String,
    pub not_null: bool,
    pub primary_key: bool,
}

/// Table or view metadata returned by [`SqlConsolePool::schema`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlTableSchema {
    pub name: String,
    pub schema: String,
    pub qualified_name: String,
    pub table_type: String,
    pub category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pg_schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pg_table: Option<String>,
    pub columns: Vec<SqlColumnSchema>,
    pub row_count_approx: Option<u64>,
    pub row_count_truncated: bool,
}

/// Bounded schema introspection response returned by [`SqlConsolePool::schema`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SqlSchemaResponse {
    pub project_id: ProjectId,
    pub tables: Vec<SqlTableSchema>,
}

static NEXT_CANCEL_ID: AtomicU64 = AtomicU64::new(1);

fn next_cancel_id() -> u64 {
    NEXT_CANCEL_ID.fetch_add(1, Ordering::Relaxed)
}

enum PoolSlot {
    /// Reusable pre-opened unscoped hardened SQL Console connection.
    Unscoped(SqlConsoleConn),
    /// Empty concurrency slot token (zero open SQLite connections / zero cached pages).
    Empty,
}

struct PoolNotify {
    conns: Mutex<Vec<PoolSlot>>,
    cvar: Condvar,
}

/// Thread-safe cancellation token allowing async HTTP/MCP callers to interrupt an in-flight
/// or queued SQLite query immediately via pool wakeup, `ProgressDeadline`, and
/// [`rusqlite::InterruptHandle::interrupt`] on client disconnect.
#[derive(Clone, Default)]
pub struct SqlQueryCancelToken {
    inner: Arc<CancelTokenInner>,
}

#[derive(Default)]
struct CancelTokenState {
    bound: Vec<(u64, Arc<InterruptHandle>, Arc<ProgressDeadline>)>,
    waiters: Vec<(u64, Arc<PoolNotify>)>,
}

#[derive(Default)]
struct CancelTokenInner {
    cancelled: AtomicBool,
    state: Mutex<CancelTokenState>,
}

impl std::fmt::Debug for SqlQueryCancelToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqlQueryCancelToken")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl SqlQueryCancelToken {
    /// Creates a new uncancelled [`SqlQueryCancelToken`].
    pub fn new() -> Self {
        Self::default()
    }

    /// Marks the query cancelled, immediately wakes any thread queued in pool checkout,
    /// flags bound progress deadlines as cancelled, and invokes SQLite's `sqlite3_interrupt`.
    pub fn cancel(&self) {
        let waiters = match self.inner.state.lock() {
            Ok(guard) => {
                // Store `cancelled = true` while holding `state` so `checkout_with_cancel` cannot
                // observe cancellation and remove its waiter before `cancel()` snapshots `waiters`.
                self.inner.cancelled.store(true, Ordering::SeqCst);
                // Mark deadline cancelled + call sqlite3_interrupt while holding `state` so
                // `CancelBindGuard::drop` cannot return the connection to the pool concurrently.
                for (_, handle, deadline) in &guard.bound {
                    deadline.mark_cancelled();
                    handle.interrupt();
                }
                guard
                    .waiters
                    .iter()
                    .map(|(_, notify)| Arc::clone(notify))
                    .collect::<Vec<_>>()
            }
            Err(_) => {
                self.inner.cancelled.store(true, Ordering::SeqCst);
                Vec::new()
            }
        };
        // Synchronize with `checkout_with_cancel`'s lock-held `is_cancelled()` check strictly
        // AFTER releasing `state` (zero nested locks, zero lost wakeups).
        for notify in waiters {
            let _lock = notify.conns.lock();
            notify.cvar.notify_all();
        }
    }

    /// Returns `true` if [`Self::cancel`] has been invoked.
    pub fn is_cancelled(&self) -> bool {
        self.inner.cancelled.load(Ordering::SeqCst)
    }

    fn register_waiter(
        &self,
        notify: Arc<PoolNotify>,
    ) -> Result<CancelWaiterGuard<'_>, SqlConsoleError> {
        let waiter_id = next_cancel_id();
        {
            let mut guard = self.inner.state.lock().map_err(|_| {
                SqlConsoleError::Storage(StorageError::Internal(
                    "SQL cancel token mutex poisoned".to_owned(),
                ))
            })?;
            if self.inner.cancelled.load(Ordering::SeqCst) {
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            guard.waiters.push((waiter_id, notify));
        }
        Ok(CancelWaiterGuard {
            token: self,
            waiter_id,
        })
    }

    fn bind(
        &self,
        handle: Arc<InterruptHandle>,
        deadline: Arc<ProgressDeadline>,
    ) -> Result<CancelBindGuard<'_>, SqlConsoleError> {
        let bind_id = next_cancel_id();
        {
            let mut guard = self.inner.state.lock().map_err(|_| {
                SqlConsoleError::Storage(StorageError::Internal(
                    "SQL cancel token mutex poisoned".to_owned(),
                ))
            })?;
            if self.inner.cancelled.load(Ordering::SeqCst) {
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            guard.bound.push((bind_id, handle, deadline));
        }
        let bind_guard = CancelBindGuard {
            token: self,
            bind_id,
        };
        if self.inner.cancelled.load(Ordering::SeqCst) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }
        Ok(bind_guard)
    }
}

struct CancelWaiterGuard<'a> {
    token: &'a SqlQueryCancelToken,
    waiter_id: u64,
}

impl Drop for CancelWaiterGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.token.inner.state.lock() {
            guard.waiters.retain(|(id, _)| *id != self.waiter_id);
        }
    }
}

struct CancelBindGuard<'a> {
    token: &'a SqlQueryCancelToken,
    bind_id: u64,
}

impl Drop for CancelBindGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.token.inner.state.lock() {
            guard.bound.retain(|(id, _, _)| *id != self.bind_id);
        }
    }
}

/// Monotonic nanosecond clock anchored to a process-global `Instant` (never rolls backward).
fn monotonic_now_ns() -> u64 {
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    let epoch = EPOCH.get_or_init(Instant::now);
    // Offset by 1 so `0` is strictly reserved for "disarmed".
    u64::try_from(epoch.elapsed().as_nanos())
        .unwrap_or(u64::MAX - 1)
        .saturating_add(1)
}

struct ProgressDeadline {
    deadline_ns: AtomicU64,
    timed_out: AtomicBool,
    cancelled: AtomicBool,
}

impl ProgressDeadline {
    fn new() -> Self {
        Self {
            deadline_ns: AtomicU64::new(0),
            timed_out: AtomicBool::new(false),
            cancelled: AtomicBool::new(false),
        }
    }

    fn arm(&self, timeout: Duration) -> DeadlineArmGuard<'_> {
        let timeout_ns = u64::try_from(timeout.as_nanos()).unwrap_or(u64::MAX / 2);
        let deadline = monotonic_now_ns().saturating_add(timeout_ns.max(1));
        self.timed_out.store(false, Ordering::Release);
        self.cancelled.store(false, Ordering::Release);
        self.deadline_ns.store(deadline, Ordering::Release);
        DeadlineArmGuard { deadline: self }
    }

    fn mark_cancelled(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    fn check_interrupted(&self) -> bool {
        if self.cancelled.load(Ordering::Acquire) {
            return true;
        }
        let dl = self.deadline_ns.load(Ordering::Acquire);
        if dl == 0 {
            return false;
        }
        if monotonic_now_ns() >= dl {
            self.timed_out.store(true, Ordering::Release);
            return true;
        }
        false
    }

    fn was_timed_out(&self) -> bool {
        self.timed_out.load(Ordering::Acquire)
    }

    fn was_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

struct DeadlineArmGuard<'a> {
    deadline: &'a ProgressDeadline,
}

impl Drop for DeadlineArmGuard<'_> {
    fn drop(&mut self) {
        self.deadline.deadline_ns.store(0, Ordering::Release);
        self.deadline.cancelled.store(false, Ordering::Release);
    }
}

struct SqlConsoleConn {
    conn: Connection,
    deadline: Arc<ProgressDeadline>,
    authorizer_denied: Arc<AtomicBool>,
    interrupt_handle: Arc<InterruptHandle>,
}

/// Dedicated 2-connection Datasette-hardened read-only SQL Console pool.
pub struct SqlConsolePool {
    core_db_path: PathBuf,
    events_db_path: PathBuf,
    checkout_timeout: Duration,
    notify: Arc<PoolNotify>,
}

impl std::fmt::Debug for SqlConsolePool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SqlConsolePool")
            .field("core_db_path", &self.core_db_path)
            .field("events_db_path", &self.events_db_path)
            .field("checkout_timeout", &self.checkout_timeout)
            .finish()
    }
}

struct SqlConsoleGuard<'a> {
    pool: &'a SqlConsolePool,
    slot: Option<PoolSlot>,
}

impl SqlConsoleGuard<'_> {
    fn ensure_unscoped(&mut self) -> Result<&SqlConsoleConn, StorageError> {
        if matches!(self.slot, Some(PoolSlot::Empty) | None) {
            let conn =
                open_hardened_sql_console_conn(&self.pool.core_db_path, &self.pool.events_db_path)?;
            self.slot = Some(PoolSlot::Unscoped(conn));
        }
        match self.slot.as_ref() {
            Some(PoolSlot::Unscoped(entry)) => Ok(entry),
            _ => unreachable!("SQL console slot populated above"),
        }
    }

    /// Drops any pooled unscoped connection held in this slot BEFORE opening a fresh
    /// project-scoped connection so total concurrent SQL Console connections & page cache
    /// NEVER exceed `pool_size` (2 connections / 4 MiB max).
    fn clear_to_empty(&mut self) {
        self.slot = Some(PoolSlot::Empty);
    }
}

impl Drop for SqlConsoleGuard<'_> {
    fn drop(&mut self) {
        if let Some(slot) = self.slot.take() {
            if let PoolSlot::Unscoped(ref entry) = slot {
                // Ensure deadline & cancel flag are disarmed and connection rests strictly in autocommit.
                entry.deadline.deadline_ns.store(0, Ordering::Release);
                entry.deadline.cancelled.store(false, Ordering::Release);
                if !entry.conn.is_autocommit() {
                    let _ = entry.conn.execute_batch("ROLLBACK");
                }
            }
            if let Ok(mut guard) = self.pool.notify.conns.lock() {
                guard.push(slot);
                self.pool.notify.cvar.notify_one();
            }
        }
    }
}

impl SqlConsolePool {
    /// Opens a hardened read-only SQL Console connection pool against `core_db_path` and
    /// `events_db_path`.
    pub fn open(
        core_db_path: impl Into<PathBuf>,
        events_db_path: impl Into<PathBuf>,
        pool_size: usize,
    ) -> Result<Self, StorageError> {
        let core_db_path = core_db_path.into();
        let events_db_path = events_db_path.into();
        let count = pool_size.max(1);
        let mut conns = Vec::with_capacity(count);
        for _ in 0..count {
            conns.push(PoolSlot::Unscoped(open_hardened_sql_console_conn(
                &core_db_path,
                &events_db_path,
            )?));
        }
        Ok(Self {
            core_db_path,
            events_db_path,
            checkout_timeout: Duration::from_millis(DEFAULT_SQL_CHECKOUT_TIMEOUT_MS),
            notify: Arc::new(PoolNotify {
                conns: Mutex::new(conns),
                cvar: Condvar::new(),
            }),
        })
    }

    fn checkout_with_cancel(
        &self,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlConsoleGuard<'_>, SqlConsoleError> {
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }
        // Declare waiter guard BEFORE locking `notify.conns` so LIFO drop ALWAYS releases
        // `notify.conns` before `CancelWaiterGuard::drop` locks `token.inner.state`.
        let _waiter_guard = match cancel_token {
            Some(tok) => Some(tok.register_waiter(Arc::clone(&self.notify))?),
            None => None,
        };
        let mut guard = self.notify.conns.lock().map_err(|_| {
            SqlConsoleError::Storage(StorageError::Internal(
                "SQL console pool mutex poisoned".to_owned(),
            ))
        })?;
        let start = Instant::now();
        while guard.is_empty() {
            if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            let Some(remaining) = self.checkout_timeout.checked_sub(start.elapsed()) else {
                return Err(SqlConsoleError::PoolBusy(
                    "all SQL console connections are busy; please retry shortly".to_owned(),
                ));
            };
            let (new_guard, wait_res) =
                self.notify
                    .cvar
                    .wait_timeout(guard, remaining)
                    .map_err(|_| {
                        SqlConsoleError::Storage(StorageError::Internal(
                            "SQL console pool condvar poisoned".to_owned(),
                        ))
                    })?;
            guard = new_guard;
            if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
                if !guard.is_empty() {
                    self.notify.cvar.notify_one();
                }
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            if wait_res.timed_out() && guard.is_empty() {
                return Err(SqlConsoleError::PoolBusy(
                    "all SQL console connections are busy; please retry shortly".to_owned(),
                ));
            }
        }
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            if !guard.is_empty() {
                self.notify.cvar.notify_one();
            }
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }
        let slot = guard.pop().ok_or_else(|| {
            SqlConsoleError::Storage(StorageError::Internal(
                "SQL console pool empty after condvar wakeup".to_owned(),
            ))
        })?;
        Ok(SqlConsoleGuard {
            pool: self,
            slot: Some(slot),
        })
    }

    /// Executes a hardened read-only SQL query with the default `3_000 ms` timeout.
    pub fn execute_query(
        &self,
        request: &SqlQueryRequest,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.execute_query_with_timeout(
            request,
            Duration::from_millis(DEFAULT_SQL_TIMEOUT_MS),
            None,
        )
    }

    /// Executes a hardened read-only SQL query with the default `3_000 ms` timeout and optional
    /// [`SqlQueryCancelToken`] for async disconnect cancellation.
    pub fn execute_query_cancellable(
        &self,
        request: &SqlQueryRequest,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.execute_query_with_timeout(
            request,
            Duration::from_millis(DEFAULT_SQL_TIMEOUT_MS),
            cancel_token,
        )
    }

    /// Executes a hardened read-only SQL query with an explicit timeout and optional cancel token.
    pub fn execute_query_with_timeout(
        &self,
        request: &SqlQueryRequest,
        timeout: Duration,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        let (trimmed_sql, effective_limit) = validate_sql_query_request(request)?;
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }

        let started = Instant::now();
        let mut conn_guard = self.checkout_with_cancel(cancel_token)?;
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }
        let entry = conn_guard.ensure_unscoped()?;

        execute_on_console_conn(
            entry,
            trimmed_sql,
            &request.params,
            effective_limit,
            timeout,
            cancel_token,
            started,
        )
    }

    /// Executes a hardened, **strictly project-scoped** read-only SQL query (for project-bound
    /// `rat_mcp_*` keys) with the default `3_000 ms` timeout and optional cancel token.
    ///
    /// Acquires one of the pool's bounded concurrency slots, drops any cached unscoped connection
    /// in that slot before opening a fresh scoped connection (keeping total live SQL Console
    /// connections strictly `<= pool_size` / `<= 4 MiB` cache), shadows every multi-tenant table
    /// with project-filtered `TEMP VIEW`s, enforces `PRAGMA query_only = 1; PRAGMA trusted_schema = 0;`,
    /// and installs a fail-closed scoped authorizer permitting ONLY trusted `TEMP VIEW` reads,
    /// `project_id`'s own `wh_*` warehouse tables, and safe JSON TVFs (`json_each`, `json_tree`).
    pub fn execute_query_scoped_cancellable(
        &self,
        project_id: ProjectId,
        request: &SqlQueryRequest,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.execute_query_scoped_with_timeout(
            project_id,
            request,
            Duration::from_millis(DEFAULT_SQL_TIMEOUT_MS),
            cancel_token,
        )
    }

    /// Executes a hardened, strictly project-scoped read-only SQL query with an explicit timeout
    /// and optional cancel token.
    pub fn execute_query_scoped_with_timeout(
        &self,
        project_id: ProjectId,
        request: &SqlQueryRequest,
        timeout: Duration,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        let (trimmed_sql, effective_limit) = validate_sql_query_request(request)?;
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }

        let started = Instant::now();
        let mut slot_guard = self.checkout_with_cancel(cancel_token)?;
        // Drop any cached unscoped connection in this slot BEFORE opening the scoped connection
        // so total concurrent SQL Console connections NEVER exceed `pool_size`.
        slot_guard.clear_to_empty();
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }

        // Declared AFTER `slot_guard` so LIFO drop ALWAYS closes `scoped_conn` and frees its
        // SQLite page cache strictly BEFORE returning the slot and waking the next waiter!
        let scoped_conn = open_hardened_scoped_sql_console_conn(
            &self.core_db_path,
            &self.events_db_path,
            project_id,
        )?;
        if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
            return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
        }

        execute_on_console_conn(
            &scoped_conn,
            trimmed_sql,
            &request.params,
            effective_limit,
            timeout,
            cancel_token,
            started,
        )
    }

    /// Bounded schema introspection for `GET /api/admin/projects/{pid}/sql/schema` and unscoped
    /// MCP (`ApiKeyType::Admin` / `mcp-stdio`) `list_tables_and_schema`.
    ///
    /// Opens a short-lived internal read-only connection (0 idle RAM, `512 KiB` cache, `200 ms`
    /// per-table count timeout via RAII progress handler, `PRAGMA trusted_schema = 0`), strictly
    /// excluding secret tables, `sqlite_*`, `*__staging`, internal migration/bitmap tables, and
    /// other projects' `wh_*` tables.
    pub fn schema(&self, project_id: ProjectId) -> Result<SqlSchemaResponse, SqlConsoleError> {
        self.schema_impl(project_id, false)
    }

    /// Strictly project-scoped bounded schema introspection for project-bound `rat_mcp_*` keys.
    ///
    /// Guarantees 100% contract parity with [`Self::execute_query_scoped_cancellable`]:
    /// - Excludes global/unscoped tables (`backups`, `schema_migrations`, `daily_person_bitmaps*`)
    ///   and any non-scoped `main` tables/views outside `is_scoped_main_base_table` / owned `wh_*`.
    /// - Advertises unqualified `qualified_name`s (`"events"`, `"events_raw_v"`) matching the
    ///   exact scoped `TEMP VIEW` names accepted by scoped `run_readonly_sql`.
    /// - Filters `row_count_approx` strictly by `project_id` (`WHERE id = ?1 AND typeof(name) != ''`
    ///   for `projects`, `WHERE project_id = ?1` for all other multi-tenant tables/views, and
    ///   unfiltered only for owned `wh_*` tables) so zero cross-tenant counts ever leak.
    pub fn schema_scoped(
        &self,
        project_id: ProjectId,
    ) -> Result<SqlSchemaResponse, SqlConsoleError> {
        self.schema_impl(project_id, true)
    }

    fn schema_impl(
        &self,
        project_id: ProjectId,
        scoped: bool,
    ) -> Result<SqlSchemaResponse, SqlConsoleError> {
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let mut conn =
            Connection::open_with_flags(&self.core_db_path, flags).map_err(StorageError::from)?;
        configure_readonly_attached_conn(
            &conn,
            &self.events_db_path,
            512,
            512,
            DEFAULT_SQL_CONSOLE_BUSY_TIMEOUT_MS,
        )?;
        conn.execute_batch("PRAGMA trusted_schema = 0;")
            .map_err(StorageError::from)?;

        let deadline = Arc::new(ProgressDeadline::new());
        let dl_clone = Arc::clone(&deadline);
        conn.progress_handler(
            PROGRESS_HANDLER_OPS,
            Some(move || dl_clone.check_interrupted()),
        )
        .map_err(StorageError::from)?;

        // Load synced warehouse table ownership strictly for `project_id`.
        let mut project_wh_meta: HashMap<String, (String, String, String)> = HashMap::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT st.sqlite_table, src.name, st.pg_schema, st.pg_table
                     FROM warehouse_table_sync_state st
                     JOIN warehouse_sources src ON src.id = st.source_id
                     WHERE st.project_id = ?1",
                )
                .map_err(StorageError::from)?;
            let mut rows = stmt.query([project_id]).map_err(StorageError::from)?;
            while let Some(r) = rows.next().map_err(StorageError::from)? {
                let sqlite_table: String = r.get(0).map_err(StorageError::from)?;
                let source_name: String = r.get(1).map_err(StorageError::from)?;
                let pg_schema: String = r.get(2).map_err(StorageError::from)?;
                let pg_table: String = r.get(3).map_err(StorageError::from)?;
                let lower = sqlite_table.to_ascii_lowercase();
                if scoped
                    && (is_blocked_sql_table(&lower)
                        || is_scoped_global_blocked_table(&lower)
                        || is_scoped_temp_view(&lower))
                {
                    continue;
                }
                project_wh_meta.insert(lower, (source_name, pg_schema, pg_table));
            }
        }

        let mut tables: Vec<SqlTableSchema> = Vec::new();
        let project_id_filter = scoped.then_some(("project_id = ?1", project_id));

        // 1. Primary unified analytics view: `temp.events_v`
        if let Some(ev_view) = inspect_table_schema(
            &conn,
            &deadline,
            "temp",
            "temp",
            "events_v",
            "events_v",
            "view",
            "analytics",
            None,
            project_id_filter,
        )? {
            tables.push(ev_view);
        }

        // 2. `events_db` tables & views (`events`, `events_raw_v` only)
        for (tbl_name, tbl_type) in [("events", "table"), ("events_raw_v", "view")] {
            let exists: bool = conn
                .query_row(
                    "SELECT 1 FROM events_db.sqlite_master WHERE type = ?1 AND name = ?2",
                    [tbl_type, tbl_name],
                    |_| Ok(()),
                )
                .map(|_| true)
                .unwrap_or(false);
            if exists {
                let (reported_schema, qualified_name, reported_type) = if scoped {
                    ("temp", tbl_name.to_owned(), "view")
                } else {
                    ("events_db", format!("events_db.{tbl_name}"), tbl_type)
                };
                if let Some(schema_entry) = inspect_table_schema(
                    &conn,
                    &deadline,
                    "events_db",
                    reported_schema,
                    tbl_name,
                    &qualified_name,
                    reported_type,
                    "analytics",
                    None,
                    project_id_filter,
                )? {
                    tables.push(schema_entry);
                }
            }
        }

        // 3. `main` (`core.db`) analytics tables + project-scoped `wh_*` tables
        let main_objects: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare(
                    "SELECT name, type FROM main.sqlite_master
                     WHERE type IN ('table', 'view')
                     ORDER BY name ASC",
                )
                .map_err(StorageError::from)?;
            let mapped = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(StorageError::from)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(StorageError::from)?;
            mapped
        };

        for (name, table_type) in main_objects {
            let lower = name.to_ascii_lowercase();
            if is_blocked_sql_table(&lower) || is_hidden_schema_table(&lower) {
                continue;
            }
            if scoped && is_scoped_global_blocked_table(&lower) {
                continue;
            }
            if lower.starts_with("wh_") {
                let Some(wh_meta) = project_wh_meta.get(&lower).cloned() else {
                    // Strictly exclude warehouse tables belonging to other projects.
                    continue;
                };
                if let Some(entry) = inspect_table_schema(
                    &conn,
                    &deadline,
                    "main",
                    "main",
                    &name,
                    &name,
                    &table_type,
                    "warehouse",
                    Some(wh_meta),
                    None,
                )? {
                    tables.push(entry);
                }
            } else {
                if scoped && !is_scoped_main_base_table(&lower) {
                    // Strictly exclude arbitrary/non-scoped `main` tables & views that scoped
                    // `run_readonly_sql` rejects with `sql_forbidden`.
                    continue;
                }
                let count_filter = if scoped {
                    if lower == "projects" {
                        Some(("id = ?1 AND typeof(name) != ''", project_id))
                    } else {
                        Some(("project_id = ?1", project_id))
                    }
                } else {
                    None
                };
                let (reported_schema, reported_type) = if scoped {
                    ("temp", "view")
                } else {
                    ("main", table_type.as_str())
                };
                if let Some(entry) = inspect_table_schema(
                    &conn,
                    &deadline,
                    "main",
                    reported_schema,
                    &name,
                    &name,
                    reported_type,
                    "analytics",
                    None,
                    count_filter,
                )? {
                    tables.push(entry);
                }
            }
        }

        // Ensure progress handler is cleaned up before drop.
        let _ = conn.progress_handler::<fn() -> bool>(0, None);

        Ok(SqlSchemaResponse { project_id, tables })
    }
}

#[allow(clippy::too_many_arguments)]
fn inspect_table_schema(
    conn: &Connection,
    deadline: &ProgressDeadline,
    source_schema: &str,
    reported_schema: &str,
    name: &str,
    qualified_name: &str,
    table_type: &str,
    category: &str,
    wh_meta: Option<(String, String, String)>,
    count_filter: Option<(&str, ProjectId)>,
) -> Result<Option<SqlTableSchema>, SqlConsoleError> {
    let quoted_name = name.replace('"', "\"\"");
    let pragma_sql = format!("PRAGMA {source_schema}.table_info(\"{quoted_name}\")");
    let columns: Vec<SqlColumnSchema> = {
        let mut stmt = conn.prepare(&pragma_sql).map_err(StorageError::from)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(SqlColumnSchema {
                    name: r.get(1)?,
                    column_type: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    not_null: r.get::<_, i64>(3)? != 0,
                    primary_key: r.get::<_, i64>(5)? != 0,
                })
            })
            .map_err(StorageError::from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StorageError::from)?;
        rows
    };

    if columns.is_empty() {
        return Ok(None);
    }

    let (row_count_approx, row_count_truncated) = {
        let _arm = deadline.arm(Duration::from_millis(SCHEMA_COUNT_TIMEOUT_MS));
        let query_res = match count_filter {
            Some((where_clause, pid)) => {
                let count_sql = format!(
                    "SELECT COUNT(*) FROM (SELECT 1 FROM {source_schema}.\"{quoted_name}\" WHERE {where_clause} LIMIT {})",
                    SCHEMA_ROW_COUNT_CAP + 1
                );
                conn.query_row(&count_sql, [pid], |r| r.get::<_, i64>(0))
            }
            None => {
                let count_sql = format!(
                    "SELECT COUNT(*) FROM (SELECT 1 FROM {source_schema}.\"{quoted_name}\" LIMIT {})",
                    SCHEMA_ROW_COUNT_CAP + 1
                );
                conn.query_row(&count_sql, [], |r| r.get::<_, i64>(0))
            }
        };
        match query_res {
            Ok(cnt) => {
                let cnt_u64 = cnt.max(0) as u64;
                if cnt_u64 > SCHEMA_ROW_COUNT_CAP {
                    (Some(SCHEMA_ROW_COUNT_CAP), true)
                } else {
                    (Some(cnt_u64), false)
                }
            }
            Err(err)
                if sqlite_error_code(&err) == Some(ErrorCode::OperationInterrupted)
                    || deadline.was_timed_out() =>
            {
                (None, true)
            }
            Err(_) => (None, true),
        }
    };

    let (source_name, pg_schema, pg_table) = match wh_meta {
        Some((s, sch, tbl)) => (Some(s), Some(sch), Some(tbl)),
        None => (None, None, None),
    };

    Ok(Some(SqlTableSchema {
        name: name.to_owned(),
        schema: reported_schema.to_owned(),
        qualified_name: qualified_name.to_owned(),
        table_type: table_type.to_owned(),
        category: category.to_owned(),
        source_name,
        pg_schema,
        pg_table,
        columns,
        row_count_approx,
        row_count_truncated,
    }))
}

#[allow(clippy::too_many_arguments)]
fn collect_bounded_rows(
    rows: &mut rusqlite::Rows<'_>,
    col_count: usize,
    effective_limit: usize,
    rows_out: &mut Vec<Vec<JsonValue>>,
    truncated: &mut bool,
    approx_bytes: &mut usize,
    deadline: &ProgressDeadline,
    authorizer_denied: &AtomicBool,
    cancel_token: Option<&SqlQueryCancelToken>,
) -> Result<(), SqlConsoleError> {
    while let Some(row) = rows
        .next()
        .map_err(|e| map_rusqlite_error(e, deadline, authorizer_denied, cancel_token))?
    {
        if rows_out.len() >= effective_limit {
            *truncated = true;
            break;
        }
        let mut cells = Vec::with_capacity(col_count);
        *approx_bytes = approx_bytes.saturating_add(4);
        for idx in 0..col_count {
            let val_ref = row
                .get_ref(idx)
                .map_err(|e| map_rusqlite_error(e, deadline, authorizer_denied, cancel_token))?;
            let (json_val, cell_bytes) = sqlite_value_ref_to_json(val_ref);
            *approx_bytes = approx_bytes.saturating_add(cell_bytes + 2);
            if *approx_bytes > MAX_SQL_RESULT_BYTES {
                return Err(SqlConsoleError::InvalidQuery(format!(
                    "SQL query result exceeded maximum response size of {MAX_SQL_RESULT_BYTES} bytes"
                )));
            }
            cells.push(json_val);
        }
        rows_out.push(cells);
    }
    Ok(())
}

fn validate_sql_query_request(request: &SqlQueryRequest) -> Result<(&str, usize), SqlConsoleError> {
    if request.sql.len() > MAX_SQL_LENGTH_BYTES {
        return Err(SqlConsoleError::InvalidQuery(format!(
            "SQL query exceeds maximum length of {MAX_SQL_LENGTH_BYTES} bytes"
        )));
    }
    if request.sql.as_bytes().contains(&0) {
        return Err(SqlConsoleError::InvalidQuery(
            "SQL query must not contain NUL bytes".to_owned(),
        ));
    }
    let trimmed_sql = request.sql.trim();
    if trimmed_sql.is_empty() {
        return Err(SqlConsoleError::InvalidQuery(
            "SQL query must not be empty".to_owned(),
        ));
    }
    if request.params.len() > MAX_SQL_PARAMS {
        return Err(SqlConsoleError::InvalidQuery(format!(
            "SQL query exceeds maximum of {MAX_SQL_PARAMS} bind parameters"
        )));
    }
    let effective_limit = match request.limit {
        Some(0) => {
            return Err(SqlConsoleError::InvalidQuery(
                "limit must be >= 1".to_owned(),
            ));
        }
        Some(n) => n.min(MAX_SQL_ROW_LIMIT),
        None => DEFAULT_SQL_ROW_LIMIT,
    };
    Ok((trimmed_sql, effective_limit))
}

#[allow(clippy::too_many_arguments)]
fn execute_on_console_conn(
    entry: &SqlConsoleConn,
    trimmed_sql: &str,
    params: &SqlParams,
    effective_limit: usize,
    timeout: Duration,
    cancel_token: Option<&SqlQueryCancelToken>,
    started: Instant,
) -> Result<SqlQueryResponse, SqlConsoleError> {
    // Arm deadline BEFORE binding cancel token so `arm()` cannot overwrite a concurrent
    // `deadline.mark_cancelled()`, and LIFO drop unbinds `_cancel_bind` strictly BEFORE
    // `_deadline_guard` and connection cleanup / pool return.
    let _deadline_guard = entry.deadline.arm(timeout);
    let _cancel_bind = match cancel_token {
        Some(t) => Some(t.bind(
            Arc::clone(&entry.interrupt_handle),
            Arc::clone(&entry.deadline),
        )?),
        None => None,
    };
    if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
        return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
    }
    entry.authorizer_denied.store(false, Ordering::Release);

    let stmt = entry.conn.prepare(trimmed_sql).map_err(|e| {
        map_rusqlite_error(e, &entry.deadline, &entry.authorizer_denied, cancel_token)
    })?;

    // Belt-and-suspenders post-prepare read-only check.
    if !stmt.readonly() {
        return Err(SqlConsoleError::Forbidden(
            "statement is not strictly read-only".to_owned(),
        ));
    }

    let columns: Vec<String> = stmt.column_names().map(ToOwned::to_owned).collect();
    let col_count = columns.len();
    let mut stmt = stmt;

    let mut rows_out: Vec<Vec<JsonValue>> = Vec::new();
    let mut truncated = false;
    // Account for base JSON response envelope + exact JSON-escaped column names.
    let mut approx_bytes: usize = 128usize.saturating_add(columns.iter().fold(0usize, |acc, c| {
        acc.saturating_add(json_escaped_str_len(c).saturating_add(1))
    }));
    if approx_bytes > MAX_SQL_RESULT_BYTES {
        return Err(SqlConsoleError::InvalidQuery(format!(
            "SQL query result exceeded maximum response size of {MAX_SQL_RESULT_BYTES} bytes"
        )));
    }

    match params {
        SqlParams::Positional(json_vals) => {
            let bound: Vec<SqliteValue> = json_vals
                .iter()
                .map(json_to_sqlite_value)
                .collect::<Result<Vec<_>, _>>()?;
            if bound.len() > stmt.parameter_count() {
                return Err(SqlConsoleError::InvalidQuery(format!(
                    "too many positional SQL parameters: provided {}, statement accepts {}",
                    bound.len(),
                    stmt.parameter_count()
                )));
            }
            if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            let mut rows = stmt
                .query(rusqlite::params_from_iter(bound.iter()))
                .map_err(|e| {
                    map_rusqlite_error(e, &entry.deadline, &entry.authorizer_denied, cancel_token)
                })?;
            collect_bounded_rows(
                &mut rows,
                col_count,
                effective_limit,
                &mut rows_out,
                &mut truncated,
                &mut approx_bytes,
                &entry.deadline,
                &entry.authorizer_denied,
                cancel_token,
            )?;
        }
        SqlParams::Named(json_map) => {
            // Collect exact parameter names declared in the prepared SQL statement.
            let mut declared_names: Vec<String> = Vec::new();
            let mut seen_declared: HashSet<String> = HashSet::new();
            for idx in 1..=stmt.parameter_count() {
                if let Some(name) = stmt.parameter_name(idx) {
                    if seen_declared.insert(name.to_owned()) {
                        declared_names.push(name.to_owned());
                    }
                }
            }

            let mut resolved_pairs: Vec<(String, SqliteValue)> = Vec::with_capacity(json_map.len());
            for (raw_key, raw_val) in json_map {
                let sqlite_val = json_to_sqlite_value(raw_val)?;
                let matched_name = if seen_declared.contains(raw_key) {
                    Some(raw_key.clone())
                } else {
                    let bare = raw_key
                        .strip_prefix(':')
                        .or_else(|| raw_key.strip_prefix('@'))
                        .or_else(|| raw_key.strip_prefix('$'))
                        .unwrap_or(raw_key);
                    declared_names
                        .iter()
                        .find(|cand| {
                            cand.strip_prefix(':')
                                .or_else(|| cand.strip_prefix('@'))
                                .or_else(|| cand.strip_prefix('$'))
                                == Some(bare)
                        })
                        .cloned()
                };
                let Some(target_name) = matched_name else {
                    return Err(SqlConsoleError::InvalidQuery(format!(
                        "unknown named SQL parameter '{raw_key}'"
                    )));
                };
                resolved_pairs.push((target_name, sqlite_val));
            }

            if cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled) {
                return Err(SqlConsoleError::Timeout("SQL query cancelled".to_owned()));
            }
            let param_refs: Vec<(&str, &dyn ToSql)> = resolved_pairs
                .iter()
                .map(|(k, v)| (k.as_str(), v as &dyn ToSql))
                .collect();
            let mut rows = stmt.query(param_refs.as_slice()).map_err(|e| {
                map_rusqlite_error(e, &entry.deadline, &entry.authorizer_denied, cancel_token)
            })?;
            collect_bounded_rows(
                &mut rows,
                col_count,
                effective_limit,
                &mut rows_out,
                &mut truncated,
                &mut approx_bytes,
                &entry.deadline,
                &entry.authorizer_denied,
                cancel_token,
            )?;
        }
    }

    let row_count = rows_out.len();
    let elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(SqlQueryResponse {
        columns,
        rows: rows_out,
        row_count,
        truncated,
        elapsed_ms,
    })
}

fn apply_sql_console_limits(conn: &Connection) -> Result<(), StorageError> {
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, 1_048_576)?;
    conn.set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, MAX_SQL_LENGTH_BYTES as i32)?;
    conn.set_limit(Limit::SQLITE_LIMIT_COLUMN, 128)?;
    conn.set_limit(Limit::SQLITE_LIMIT_EXPR_DEPTH, 64)?;
    conn.set_limit(Limit::SQLITE_LIMIT_COMPOUND_SELECT, 16)?;
    conn.set_limit(Limit::SQLITE_LIMIT_VDBE_OP, 50_000)?;
    conn.set_limit(Limit::SQLITE_LIMIT_FUNCTION_ARG, 32)?;
    conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 1)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LIKE_PATTERN_LENGTH, 512)?;
    conn.set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, MAX_SQL_PARAMS as i32)?;
    conn.set_limit(Limit::SQLITE_LIMIT_WORKER_THREADS, 0)?;
    conn.set_limit(Limit::SQLITE_LIMIT_CTES, 16)?;
    Ok(())
}

fn open_hardened_sql_console_conn(
    core_db_path: &Path,
    events_db_path: &Path,
) -> Result<SqlConsoleConn, StorageError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(core_db_path, flags)?;

    // 1. Shared read-only attached setup (2 MiB cache, mmap_size=0, temp_store=FILE, events_v, query_only=1)
    //    plus `PRAGMA trusted_schema = 0` strictly BEFORE installing the authorizer!
    configure_readonly_attached_conn(
        &conn,
        events_db_path,
        DEFAULT_SQL_CONSOLE_MAIN_CACHE_KIB,
        DEFAULT_SQL_CONSOLE_EVENTS_CACHE_KIB,
        DEFAULT_SQL_CONSOLE_BUSY_TIMEOUT_MS,
    )?;
    conn.execute_batch("PRAGMA trusted_schema = 0;")?;

    // 2. Apply all 12 runtime SQLite resource caps.
    apply_sql_console_limits(&conn)?;

    // 3. Install permanent progress_handler(1_000) backed by atomic ProgressDeadline.
    let deadline = Arc::new(ProgressDeadline::new());
    let dl_clone = Arc::clone(&deadline);
    conn.progress_handler(
        PROGRESS_HANDLER_OPS,
        Some(move || dl_clone.check_interrupted()),
    )?;

    let interrupt_handle = Arc::new(conn.get_interrupt_handle());

    // 4. Install permanent fail-closed authorizer LAST (strictly after ATTACH, PRAGMA, TEMP VIEW).
    let authorizer_denied = Arc::new(AtomicBool::new(false));
    let denied_clone = Arc::clone(&authorizer_denied);
    conn.authorizer(Some(move |ctx: AuthContext<'_>| {
        let decision = authorize_readonly_sql(ctx);
        if decision != Authorization::Allow {
            denied_clone.store(true, Ordering::Release);
        }
        decision
    }))?;

    Ok(SqlConsoleConn {
        conn,
        deadline,
        authorizer_denied,
        interrupt_handle,
    })
}

fn open_hardened_scoped_sql_console_conn(
    core_db_path: &Path,
    events_db_path: &Path,
    project_id: ProjectId,
) -> Result<SqlConsoleConn, StorageError> {
    let events_path_str = events_db_path.to_str().ok_or_else(|| {
        StorageError::InvalidInput("events.db path is not valid UTF-8".to_owned())
    })?;

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(core_db_path, flags)?;

    // 1. Configure busy_timeout, ATTACH events_db, register SQLITE_INNOCUOUS UDFs, and bound RAM
    //    strictly BEFORE creating project-filtered TEMP VIEWs (changing temp_store resets TEMP).
    conn.execute_batch(&format!(
        "PRAGMA busy_timeout = {DEFAULT_SQL_CONSOLE_BUSY_TIMEOUT_MS};"
    ))?;
    conn.execute("ATTACH DATABASE ?1 AS events_db", [events_path_str])?;
    register_udfs(&conn)?;
    let main_cache = -DEFAULT_SQL_CONSOLE_MAIN_CACHE_KIB.abs();
    let events_cache = -DEFAULT_SQL_CONSOLE_EVENTS_CACHE_KIB.abs();
    conn.execute_batch(&format!(
        "PRAGMA temp_store = FILE;
         PRAGMA main.mmap_size = 0;
         PRAGMA events_db.mmap_size = 0;
         PRAGMA main.cache_size = {main_cache};
         PRAGMA events_db.cache_size = {events_cache};"
    ))?;

    // 2. Load the strict allowlist of synced `wh_*` warehouse tables owned by `project_id`,
    //    plus all real table/view names in `main` and `events_db` so SQLite's `colUsed == 0`
    //    (`COUNT(*)` / `INTEGER PRIMARY KEY`-only) authorization check can permit arbitrary user
    //    CTEs while strictly rejecting every unauthorized real table/view!
    let mut allowed_wh_tables: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT sqlite_table FROM main.warehouse_table_sync_state WHERE project_id = ?1",
        )?;
        let mut rows = stmt.query([project_id])?;
        while let Some(r) = rows.next()? {
            let sqlite_table: String = r.get(0)?;
            let lower = sqlite_table.to_ascii_lowercase();
            if lower.starts_with("wh_")
                && !is_blocked_sql_table(&lower)
                && !is_scoped_global_blocked_table(&lower)
                && !is_scoped_temp_view(&lower)
            {
                allowed_wh_tables.insert(lower);
            }
        }
    }

    let mut all_real_objects: HashSet<String> = HashSet::new();
    {
        let mut stmt = conn.prepare(
            "SELECT name FROM main.sqlite_master WHERE type IN ('table', 'view')
             UNION
             SELECT name FROM events_db.sqlite_master WHERE type IN ('table', 'view')",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let name: String = r.get(0)?;
            all_real_objects.insert(name.to_ascii_lowercase());
        }
    }

    // 3. Create two-level project-filtered TEMP VIEWs strictly BEFORE `PRAGMA query_only = 1;
    //    PRAGMA trusted_schema = 0;` and BEFORE installing the authorizer:
    //    - Inner views are named `__rs_<128-bit-CSPRNG-nonce>_<view>` (generated fresh per query
    //      AFTER user SQL is received) so malicious CTEs like
    //      `WITH events_v AS (SELECT * FROM events_db.events) SELECT * FROM events_v`
    //      can NEVER forge SQLite's `zAuthContext` (`ctx.accessor`)!
    //    - Outer views shadow every multi-tenant table name transparently (`SELECT * FROM temp.__rs_<nonce>_<view>`).
    //    `project_id` is a validated Rust `i64` (zero SQL injection possible).
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let scoped_prefix = format!("__rs_{nonce}_");
    let p = &scoped_prefix;
    let pid = project_id;
    conn.execute_batch(&format!(
        "CREATE TEMP VIEW {p}projects AS SELECT * FROM main.projects WHERE id = {pid} AND typeof(name) != '';
         CREATE TEMP VIEW projects AS SELECT * FROM temp.{p}projects;
         CREATE TEMP VIEW {p}event_names AS SELECT * FROM main.event_names WHERE project_id = {pid};
         CREATE TEMP VIEW event_names AS SELECT * FROM temp.{p}event_names;
         CREATE TEMP VIEW {p}persons AS SELECT * FROM main.persons WHERE project_id = {pid};
         CREATE TEMP VIEW persons AS SELECT * FROM temp.{p}persons;
         CREATE TEMP VIEW {p}person_distinct_ids AS SELECT * FROM main.person_distinct_ids WHERE project_id = {pid};
         CREATE TEMP VIEW person_distinct_ids AS SELECT * FROM temp.{p}person_distinct_ids;
         CREATE TEMP VIEW {p}person_merges AS SELECT * FROM main.person_merges WHERE project_id = {pid};
         CREATE TEMP VIEW person_merges AS SELECT * FROM temp.{p}person_merges;
         CREATE TEMP VIEW {p}group_type_mappings AS SELECT * FROM main.group_type_mappings WHERE project_id = {pid};
         CREATE TEMP VIEW group_type_mappings AS SELECT * FROM temp.{p}group_type_mappings;
         CREATE TEMP VIEW {p}groups AS SELECT * FROM main.groups WHERE project_id = {pid};
         CREATE TEMP VIEW groups AS SELECT * FROM temp.{p}groups;
         CREATE TEMP VIEW {p}hash_key_overrides AS SELECT * FROM main.hash_key_overrides WHERE project_id = {pid};
         CREATE TEMP VIEW hash_key_overrides AS SELECT * FROM temp.{p}hash_key_overrides;
         CREATE TEMP VIEW {p}feature_flags AS SELECT * FROM main.feature_flags WHERE project_id = {pid};
         CREATE TEMP VIEW feature_flags AS SELECT * FROM temp.{p}feature_flags;
         CREATE TEMP VIEW {p}experiments AS SELECT * FROM main.experiments WHERE project_id = {pid};
         CREATE TEMP VIEW experiments AS SELECT * FROM temp.{p}experiments;
         CREATE TEMP VIEW {p}cohorts AS SELECT * FROM main.cohorts WHERE project_id = {pid};
         CREATE TEMP VIEW cohorts AS SELECT * FROM temp.{p}cohorts;
         CREATE TEMP VIEW {p}cohort_memberships AS SELECT * FROM main.cohort_memberships WHERE project_id = {pid};
         CREATE TEMP VIEW cohort_memberships AS SELECT * FROM temp.{p}cohort_memberships;
         CREATE TEMP VIEW {p}daily_event_rollups AS SELECT * FROM main.daily_event_rollups WHERE project_id = {pid};
         CREATE TEMP VIEW daily_event_rollups AS SELECT * FROM temp.{p}daily_event_rollups;
         CREATE TEMP VIEW {p}daily_person_rollups AS SELECT * FROM main.daily_person_rollups WHERE project_id = {pid};
         CREATE TEMP VIEW daily_person_rollups AS SELECT * FROM temp.{p}daily_person_rollups;
         CREATE TEMP VIEW {p}daily_acquisition_rollups AS SELECT * FROM main.daily_acquisition_rollups WHERE project_id = {pid};
         CREATE TEMP VIEW daily_acquisition_rollups AS SELECT * FROM temp.{p}daily_acquisition_rollups;
         CREATE TEMP VIEW {p}daily_session_rollups AS SELECT * FROM main.daily_session_rollups WHERE project_id = {pid};
         CREATE TEMP VIEW daily_session_rollups AS SELECT * FROM temp.{p}daily_session_rollups;
         CREATE TEMP VIEW {p}person_event_first_seen AS SELECT * FROM main.person_event_first_seen WHERE project_id = {pid};
         CREATE TEMP VIEW person_event_first_seen AS SELECT * FROM temp.{p}person_event_first_seen;
         CREATE TEMP VIEW {p}flag_exposure_events AS SELECT * FROM main.flag_exposure_events WHERE project_id = {pid};
         CREATE TEMP VIEW flag_exposure_events AS SELECT * FROM temp.{p}flag_exposure_events;
         CREATE TEMP VIEW {p}replay_sessions AS SELECT * FROM main.replay_sessions WHERE project_id = {pid};
         CREATE TEMP VIEW replay_sessions AS SELECT * FROM temp.{p}replay_sessions;
         CREATE TEMP VIEW {p}replay_segments AS SELECT * FROM main.replay_segments WHERE project_id = {pid};
         CREATE TEMP VIEW replay_segments AS SELECT * FROM temp.{p}replay_segments;
         CREATE TEMP VIEW {p}session_persons AS SELECT * FROM main.session_persons WHERE project_id = {pid};
         CREATE TEMP VIEW session_persons AS SELECT * FROM temp.{p}session_persons;
         CREATE TEMP VIEW {p}warehouse_table_sync_state AS SELECT * FROM main.warehouse_table_sync_state WHERE project_id = {pid};
         CREATE TEMP VIEW warehouse_table_sync_state AS SELECT * FROM temp.{p}warehouse_table_sync_state;
         CREATE TEMP VIEW {p}warehouse_sync_runs AS SELECT * FROM main.warehouse_sync_runs WHERE project_id = {pid};
         CREATE TEMP VIEW warehouse_sync_runs AS SELECT * FROM temp.{p}warehouse_sync_runs;
         CREATE TEMP VIEW {p}events AS SELECT * FROM events_db.events WHERE project_id = {pid};
         CREATE TEMP VIEW events AS SELECT * FROM temp.{p}events;
         CREATE TEMP VIEW {p}event_dedup AS SELECT * FROM events_db.event_dedup WHERE project_id = {pid};
         CREATE TEMP VIEW event_dedup AS SELECT * FROM temp.{p}event_dedup;
         CREATE TEMP VIEW {p}events_raw_v AS
         SELECT
             id,
             project_id,
             ratata_uuid(uuid) AS uuid,
             event_name_id,
             person_id,
             ts_ms,
             seq,
             group_id_0,
             group_id_1,
             group_id_2,
             group_id_3,
             group_id_4,
             ratata_json(props_zstd) AS properties
         FROM events_db.events
         WHERE project_id = {pid};
         CREATE TEMP VIEW events_raw_v AS SELECT * FROM temp.{p}events_raw_v;
         CREATE TEMP VIEW {p}events_v AS
         SELECT
             e.id,
             e.project_id,
             ratata_uuid(e.uuid) AS uuid,
             en.name             AS event,
             e.event_name_id,
             e.person_id,
             e.ts_ms,
             e.seq,
             e.group_id_0,
             e.group_id_1,
             e.group_id_2,
             e.group_id_3,
             e.group_id_4,
             ratata_json(e.props_zstd) AS properties,
             en.name             AS event_name,
             (SELECT pdi.distinct_id
              FROM main.person_distinct_ids pdi
              WHERE pdi.project_id = e.project_id AND pdi.person_id = e.person_id
              ORDER BY pdi.created_at_ms ASC, pdi.distinct_id ASC
              LIMIT 1)           AS distinct_id,
             ratata_json(e.props_zstd) AS props_json
         FROM events_db.events e
         JOIN main.event_names en ON en.id = e.event_name_id AND en.project_id = e.project_id
         WHERE e.project_id = {pid};
         CREATE TEMP VIEW events_v AS SELECT * FROM temp.{p}events_v;"
    ))?;

    // 4. Lock connection strictly read-only + disable trusted_schema BEFORE limits & authorizer.
    conn.execute_batch("PRAGMA query_only = 1; PRAGMA trusted_schema = 0;")?;

    // 5. Apply all 12 runtime SQLite resource caps.
    apply_sql_console_limits(&conn)?;

    // 6. Install permanent progress_handler(1_000) + InterruptHandle.
    let deadline = Arc::new(ProgressDeadline::new());
    let dl_clone = Arc::clone(&deadline);
    conn.progress_handler(
        PROGRESS_HANDLER_OPS,
        Some(move || dl_clone.check_interrupted()),
    )?;

    let interrupt_handle = Arc::new(conn.get_interrupt_handle());

    // 7. Install permanent fail-closed project-scoped authorizer LAST.
    let authorizer_denied = Arc::new(AtomicBool::new(false));
    let denied_clone = Arc::clone(&authorizer_denied);
    conn.authorizer(Some(move |ctx: AuthContext<'_>| {
        let decision = authorize_scoped_readonly_sql(
            ctx,
            &scoped_prefix,
            &allowed_wh_tables,
            &all_real_objects,
        );
        if decision != Authorization::Allow {
            denied_clone.store(true, Ordering::Release);
        }
        decision
    }))?;

    Ok(SqlConsoleConn {
        conn,
        deadline,
        authorizer_denied,
        interrupt_handle,
    })
}

/// Fail-closed SQLite authorizer callback for the Datasette-hardened SQL Console.
fn authorize_readonly_sql(ctx: AuthContext<'_>) -> Authorization {
    match ctx.action {
        AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
        AuthAction::Read { table_name, .. } => {
            if is_blocked_sql_table(table_name) {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }
        AuthAction::Function { function_name } => {
            if is_blocked_sql_function(function_name) {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }
        // Fail closed on ALL 29 write/DDL/PRAGMA/ATTACH/DETACH/transaction/vtab/unknown actions!
        _ => Authorization::Deny,
    }
}

/// Strict fail-closed SQLite authorizer callback for project-scoped (`rat_mcp_*`) SQL queries.
fn authorize_scoped_readonly_sql(
    ctx: AuthContext<'_>,
    scoped_prefix: &str,
    allowed_wh_tables: &HashSet<String>,
    all_real_objects: &HashSet<String>,
) -> Authorization {
    match ctx.action {
        AuthAction::Select | AuthAction::Recursive => Authorization::Allow,
        AuthAction::Function { function_name } => {
            if is_blocked_sql_function(function_name) {
                Authorization::Deny
            } else {
                Authorization::Allow
            }
        }
        AuthAction::Read {
            table_name,
            column_name,
        } => {
            let lower = table_name.to_ascii_lowercase();
            if is_blocked_sql_table(&lower) || is_scoped_global_blocked_table(&lower) {
                return Authorization::Deny;
            }

            let db_is_temp = ctx
                .database_name
                .is_some_and(|d| d.eq_ignore_ascii_case("temp"));
            let db_is_main = ctx
                .database_name
                .is_some_and(|d| d.eq_ignore_ascii_case("main"));
            let db_is_events = ctx
                .database_name
                .is_some_and(|d| d.eq_ignore_ascii_case("events_db"));

            // 1. Reads of our trusted pre-created project-filtered TEMP VIEWs (outer public
            //    view OR inner per-query CSPRNG-nonce view).
            let is_inner_scoped_view = lower
                .strip_prefix(scoped_prefix)
                .is_some_and(is_scoped_temp_view);
            if db_is_temp && (is_scoped_temp_view(&lower) || is_inner_scoped_view) {
                return Authorization::Allow;
            }

            // 2. SQLite expanding ONLY our inner per-query CSPRNG-nonce TEMP VIEWs into their
            //    exact underlying `main.*` / `events_db.*` base table(s). User queries cannot
            //    `CREATE TEMP VIEW` and cannot guess the per-query CSPRNG nonce via a CTE name!
            if let Some(accessor) = ctx.accessor {
                let acc_lower = accessor.to_ascii_lowercase();
                if let Some(view_kind) = acc_lower.strip_prefix(scoped_prefix) {
                    let allowed_expansion = match view_kind {
                        "events_v" => {
                            (db_is_events && lower == "events")
                                || (db_is_main
                                    && matches!(
                                        lower.as_str(),
                                        "event_names" | "person_distinct_ids"
                                    ))
                        }
                        "events_raw_v" => db_is_events && lower == "events",
                        v if is_scoped_main_base_table(v) => db_is_main && lower == v,
                        v if is_scoped_events_base_table(v) => db_is_events && lower == v,
                        _ => false,
                    };
                    if allowed_expansion {
                        return Authorization::Allow;
                    }
                }
            }

            // 3. Project-owned synced `wh_*` warehouse tables in `main` ONLY (including SQLite's
            //    unqualified `colUsed == 0` check where `column_name == ""` and `database_name == None`
            //    for `SELECT COUNT(*) FROM wh_*` or `INTEGER PRIMARY KEY`-only queries).
            if (db_is_main || (ctx.database_name.is_none() && column_name.is_empty()))
                && allowed_wh_tables.contains(&lower)
            {
                return Authorization::Allow;
            }

            // 4. Safe in-memory SQLite JSON table-valued functions (`json_each` / `json_tree`).
            if (ctx.database_name.is_none() || db_is_main)
                && matches!(lower.as_str(), "json_each" | "json_tree")
            {
                return Authorization::Allow;
            }

            // 5. SQLite's `colUsed == 0` (`column_name == ""` + `database_name == None`) check
            //    for unqualified `TEMP VIEW`s (`SELECT COUNT(*) FROM persons`) AND arbitrary
            //    user-defined CTE names (`WITH c AS (SELECT * FROM events_v) SELECT COUNT(*) FROM c`).
            //    Strictly rejects every real disk table/view and every non-owned `wh_*` table!
            if ctx.database_name.is_none() && column_name.is_empty() {
                if is_scoped_temp_view(&lower) || is_inner_scoped_view {
                    return Authorization::Allow;
                }
                if !lower.starts_with("wh_") && !all_real_objects.contains(&lower) {
                    return Authorization::Allow;
                }
            }

            // Fail closed on every other table, schema, or virtual table!
            Authorization::Deny
        }
        // Fail closed on ALL write/DDL/PRAGMA/ATTACH/DETACH/transaction/vtab/unknown actions!
        _ => Authorization::Deny,
    }
}

fn is_scoped_global_blocked_table(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "backups" | "schema_migrations" | "daily_person_bitmaps" | "daily_person_bitmap_dirty"
    )
}

fn is_scoped_main_base_table(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "projects"
            | "event_names"
            | "persons"
            | "person_distinct_ids"
            | "person_merges"
            | "group_type_mappings"
            | "groups"
            | "hash_key_overrides"
            | "feature_flags"
            | "experiments"
            | "cohorts"
            | "cohort_memberships"
            | "daily_event_rollups"
            | "daily_person_rollups"
            | "daily_acquisition_rollups"
            | "daily_session_rollups"
            | "person_event_first_seen"
            | "flag_exposure_events"
            | "replay_sessions"
            | "replay_segments"
            | "session_persons"
            | "warehouse_table_sync_state"
            | "warehouse_sync_runs"
    )
}

fn is_scoped_events_base_table(lower_name: &str) -> bool {
    matches!(lower_name, "events" | "event_dedup")
}

fn is_scoped_temp_view(lower_name: &str) -> bool {
    is_scoped_main_base_table(lower_name)
        || is_scoped_events_base_table(lower_name)
        || matches!(lower_name, "events_raw_v" | "events_v")
}

/// Returns `true` iff `table_name` is a secret, system catalog, PRAGMA TVF, internal virtual
/// table, or transient staging table strictly blocked from user SQL Console queries.
pub fn is_blocked_sql_table(table_name: &str) -> bool {
    let lower = table_name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "api_keys"
            | "admin_users"
            | "admin_sessions"
            | "warehouse_sources"
            | "dbstat"
            | "dbpage"
            | "bytecode"
            | "tables_used"
            | "fts3tokenize"
            | "fts5vocab"
            | "fts4aux"
    ) || lower.starts_with("sqlite_")
        || lower.starts_with("pragma_")
        || lower.ends_with("__staging")
}

fn is_hidden_schema_table(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "schema_migrations" | "daily_person_bitmaps" | "daily_person_bitmap_dirty"
    )
}

fn is_blocked_sql_function(function_name: &str) -> bool {
    let lower = function_name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "load_extension"
            | "fts3_tokenizer"
            | "fts5_source_id"
            | "icu_load_collation"
            | "sqlite_compileoption_get"
            | "sqlite_compileoption_used"
            | "sqlite_log"
            | "sqlite_source_id"
            | "sqlite_offset"
    )
}

/// Extracts `rusqlite::ErrorCode` from BOTH `Error::SqliteFailure` AND `Error::SqlInputError`
/// (critical in `rusqlite 0.44.0`, where prepare-time `SQLITE_AUTH` produces `SqlInputError`!).
pub(crate) fn sqlite_error_code(err: &rusqlite::Error) -> Option<ErrorCode> {
    match err {
        rusqlite::Error::SqliteFailure(e, _) | rusqlite::Error::SqlInputError { error: e, .. } => {
            Some(e.code)
        }
        _ => None,
    }
}

/// Extracts strictly SQLite's own diagnostic message field (never the raw user SQL text
/// embedded by `rusqlite::Error::SqlInputError`'s `Display` implementation).
fn sqlite_error_msg(err: &rusqlite::Error) -> Option<&str> {
    match err {
        rusqlite::Error::SqlInputError { msg, .. } => Some(msg.as_str()),
        rusqlite::Error::SqliteFailure(_, Some(msg)) => Some(msg.as_str()),
        _ => None,
    }
}

fn map_rusqlite_error(
    err: rusqlite::Error,
    deadline: &ProgressDeadline,
    authorizer_denied: &AtomicBool,
    cancel_token: Option<&SqlQueryCancelToken>,
) -> SqlConsoleError {
    if authorizer_denied.load(Ordering::Acquire) {
        return SqlConsoleError::Forbidden(
            "SQL statement, table, or function access is forbidden by read-only policy".to_owned(),
        );
    }
    if let Some(code) = sqlite_error_code(&err) {
        match code {
            ErrorCode::AuthorizationForStatementDenied | ErrorCode::ReadOnly => {
                return SqlConsoleError::Forbidden(
                    "SQL statement or table access is forbidden by read-only policy".to_owned(),
                );
            }
            ErrorCode::OperationInterrupted => {
                if deadline.was_cancelled()
                    || cancel_token.is_some_and(SqlQueryCancelToken::is_cancelled)
                {
                    return SqlConsoleError::Timeout("SQL query cancelled".to_owned());
                }
                if deadline.was_timed_out() {
                    return SqlConsoleError::Timeout(
                        "SQL query exceeded maximum execution time".to_owned(),
                    );
                }
                return SqlConsoleError::Timeout("SQL query interrupted".to_owned());
            }
            ErrorCode::TooBig => {
                return SqlConsoleError::InvalidQuery(format!(
                    "SQLite resource limit exceeded: {err}"
                ));
            }
            ErrorCode::Unknown => {
                if sqlite_error_msg(&err).is_some_and(is_sqlite_view_mutation_error) {
                    return SqlConsoleError::Forbidden(
                        "SQL statement or table modification is forbidden by read-only policy"
                            .to_owned(),
                    );
                }
                return SqlConsoleError::InvalidQuery(err.to_string());
            }
            _ => {}
        }
    }

    match err {
        rusqlite::Error::Empty => {
            SqlConsoleError::InvalidQuery("SQL query must contain a SELECT statement".to_owned())
        }
        rusqlite::Error::MultipleStatement => SqlConsoleError::InvalidQuery(
            "multiple SQL statements in a single request are not permitted".to_owned(),
        ),
        rusqlite::Error::InvalidParameterCount(_, _)
        | rusqlite::Error::InvalidParameterName(_)
        | rusqlite::Error::ToSqlConversionFailure(_)
        | rusqlite::Error::SqlInputError { .. } => {
            if sqlite_error_msg(&err).is_some_and(is_sqlite_view_mutation_error) {
                SqlConsoleError::Forbidden(
                    "SQL statement or table modification is forbidden by read-only policy"
                        .to_owned(),
                )
            } else {
                SqlConsoleError::InvalidQuery(err.to_string())
            }
        }
        other => {
            if let rusqlite::Error::SqliteFailure(ref f, _) = other {
                if f.extended_code.get() == rusqlite::ffi::SQLITE_ERROR {
                    if sqlite_error_msg(&other).is_some_and(is_sqlite_view_mutation_error) {
                        return SqlConsoleError::Forbidden(
                            "SQL statement or table modification is forbidden by read-only policy"
                                .to_owned(),
                        );
                    }
                    return SqlConsoleError::InvalidQuery(other.to_string());
                }
            }
            SqlConsoleError::Storage(StorageError::Sqlite(other))
        }
    }
}

/// Detects SQLite prepare-time errors emitted strictly when DML/DDL (`INSERT`, `UPDATE`, `DELETE`,
/// `DROP TABLE`, `ALTER TABLE`, `CREATE INDEX`) targets a shadowed `TEMP VIEW` before the
/// authorizer callback fires, ensuring consistent `Forbidden` (`403`/`sql_forbidden`) parity.
///
/// Anchored strictly to SQLite's own message formats (extracted via [`sqlite_error_msg`], never
/// `err.to_string()`), so user string literals, SQL comments, or missing identifier names
/// containing similar words never produce false-positive `Forbidden` errors.
fn is_sqlite_view_mutation_error(msg: &str) -> bool {
    let lower = msg.trim().to_ascii_lowercase();
    (lower.starts_with("cannot modify ") && lower.ends_with(" because it is a view"))
        || lower.starts_with("use drop view to delete view ")
        || lower.starts_with("cannot add a column to a view")
        || lower.starts_with("cannot rename columns of view ")
        || lower.starts_with("cannot drop column from view ")
        || lower.starts_with("cannot edit constraints of view ")
        || lower == "views may not be indexed"
        || (lower.starts_with("view ") && lower.ends_with(" may not be altered"))
        || (lower.starts_with("table ") && lower.ends_with(" may not be altered"))
        || lower == "virtual tables may not be altered"
}

fn json_to_sqlite_value(val: &JsonValue) -> Result<SqliteValue, SqlConsoleError> {
    match val {
        JsonValue::Null => Ok(SqliteValue::Null),
        JsonValue::Bool(b) => Ok(SqliteValue::Integer(if *b { 1 } else { 0 })),
        JsonValue::Number(n) => {
            if let Some(i) = n.as_i64() {
                Ok(SqliteValue::Integer(i))
            } else if let Some(u) = n.as_u64() {
                if let Ok(i) = i64::try_from(u) {
                    Ok(SqliteValue::Integer(i))
                } else if let Some(f) = n.as_f64().filter(|f| f.is_finite()) {
                    Ok(SqliteValue::Real(f))
                } else {
                    Err(SqlConsoleError::InvalidQuery(
                        "numeric SQL parameter out of SQLite range".to_owned(),
                    ))
                }
            } else if let Some(f) = n.as_f64().filter(|f| f.is_finite()) {
                Ok(SqliteValue::Real(f))
            } else {
                Err(SqlConsoleError::InvalidQuery(
                    "numeric SQL parameter out of SQLite range".to_owned(),
                ))
            }
        }
        JsonValue::String(s) => Ok(SqliteValue::Text(s.clone())),
        JsonValue::Array(_) | JsonValue::Object(_) => Ok(SqliteValue::Text(val.to_string())),
    }
}

/// Computes the exact serialized UTF-8 byte length of a JSON string (including quotes and
/// RFC 8259 / `serde_json` escape expansion for `"`, `\`, `\b`, `\f`, `\n`, `\r`, `\t`, and
/// `\u00XX` for all other ASCII control characters `0x00..=0x1f`).
fn json_escaped_str_len(s: &str) -> usize {
    let extra: usize = s
        .bytes()
        .map(|b| match b {
            b'"' | b'\\' | b'\x08' | b'\x0c' | b'\n' | b'\r' | b'\t' => 1,
            0x00..=0x1f => 5,
            _ => 0,
        })
        .sum();
    s.len().saturating_add(extra).saturating_add(2)
}

fn sqlite_value_ref_to_json(val: ValueRef<'_>) -> (JsonValue, usize) {
    match val {
        ValueRef::Null => (JsonValue::Null, 4),
        ValueRef::Integer(i) => (JsonValue::Number(i.into()), 20),
        ValueRef::Real(f) => match JsonNumber::from_f64(f) {
            Some(n) => (JsonValue::Number(n), 24),
            None => (JsonValue::Null, 4),
        },
        ValueRef::Text(bytes) => {
            let s = String::from_utf8_lossy(bytes).into_owned();
            let len = json_escaped_str_len(&s);
            (JsonValue::String(s), len)
        }
        ValueRef::Blob(bytes) => {
            let encoded = format!("0x{}", hex::encode(bytes));
            let len = encoded.len().saturating_add(2);
            (JsonValue::String(encoded), len)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::{Storage, StorageConfig};
    use rusqlite::config::DbConfig;
    use tempfile::TempDir;

    #[test]
    fn sql_console_unscoped_and_scoped_connections_enforce_trusted_schema_zero_and_view_parity() {
        let dir = TempDir::new().expect("create temp dir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");

        // 1. Live pooled unscoped connections MUST have SQLITE_DBCONFIG_TRUSTED_SCHEMA == false!
        {
            let pool = storage.sql_console();
            let mut g1 = pool.checkout_with_cancel(None).expect("checkout slot 1");
            let mut g2 = pool.checkout_with_cancel(None).expect("checkout slot 2");
            let c1 = g1.ensure_unscoped().expect("unscoped conn 1");
            let c2 = g2.ensure_unscoped().expect("unscoped conn 2");
            assert!(
                !c1.conn
                    .db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA)
                    .expect("query db_config slot 1"),
                "SqlConsolePool slot 1 MUST enforce trusted_schema = 0"
            );
            assert!(
                !c2.conn
                    .db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA)
                    .expect("query db_config slot 2"),
                "SqlConsolePool slot 2 MUST enforce trusted_schema = 0"
            );
        }

        // 2. Project-scoped connections MUST also enforce SQLITE_DBCONFIG_TRUSTED_SCHEMA == false!
        let scoped = open_hardened_scoped_sql_console_conn(
            &storage.core_db_path(),
            &storage.events_db_path(),
            1,
        )
        .expect("open scoped console conn");
        assert!(
            !scoped
                .conn
                .db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA)
                .expect("query db_config scoped"),
            "project-scoped SQL Console conn MUST enforce trusted_schema = 0"
        );
        drop(scoped);

        // 3. Column names & order on `events_v` and `events_raw_v` MUST match 100% identically
        //    between unscoped and project-scoped queries!
        let req_v = SqlQueryRequest {
            sql: "SELECT * FROM events_v LIMIT 0".to_owned(),
            params: SqlParams::default(),
            limit: None,
        };
        let unscoped_v = storage.query_sql(&req_v).expect("unscoped events_v");
        let scoped_v = storage
            .query_sql_scoped(1, &req_v)
            .expect("scoped events_v");
        assert_eq!(scoped_v.columns, unscoped_v.columns);

        let unscoped_raw = storage
            .query_sql(&SqlQueryRequest {
                sql: "SELECT * FROM events_db.events_raw_v LIMIT 0".to_owned(),
                params: SqlParams::default(),
                limit: None,
            })
            .expect("unscoped events_raw_v");
        let scoped_raw = storage
            .query_sql_scoped(
                1,
                &SqlQueryRequest {
                    sql: "SELECT * FROM events_raw_v LIMIT 0".to_owned(),
                    params: SqlParams::default(),
                    limit: None,
                },
            )
            .expect("scoped events_raw_v");
        assert_eq!(scoped_raw.columns, unscoped_raw.columns);
    }

    #[test]
    fn events_v_exposes_additive_columns_with_scoped_isolation_and_daily_session_rollups() {
        use chrono::Utc;
        use ratata_core::{IngestBatch, IngestEvent, PropertyMap};
        use serde_json::json;

        let dir = TempDir::new().expect("create temp dir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
        let now = Utc::now();

        let p1 = storage
            .create_project(
                &crate::CreateProjectInput {
                    name: "SQL Console P1".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p1");
        let p2 = storage
            .create_project(
                &crate::CreateProjectInput {
                    name: "SQL Console P2".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p2");

        let mut props1 = PropertyMap::new();
        props1.insert("plan".to_owned(), json!("pro"));
        props1.insert("$session_id".to_owned(), json!("sess-p1-alpha"));
        let mut props2 = PropertyMap::new();
        props2.insert("plan".to_owned(), json!("enterprise"));
        props2.insert("$session_id".to_owned(), json!("sess-p2-secret"));

        storage
            .ingest_batch(
                p1.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(uuid::Uuid::now_v7()),
                        event: "plan_upgraded".to_owned(),
                        distinct_id: "user_p1".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: props1,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .expect("ingest p1");
        storage
            .ingest_batch(
                p2.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(uuid::Uuid::now_v7()),
                        event: "plan_upgraded".to_owned(),
                        distinct_id: "user_p2".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: props2,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .expect("ingest p2");

        let query = SqlQueryRequest {
            sql: "SELECT event, event_name, distinct_id, json_extract(properties, '$.plan') AS p_a, json_extract(props_json, '$.plan') AS p_b FROM events_v WHERE event_name = 'plan_upgraded' ORDER BY distinct_id ASC".to_owned(),
            params: SqlParams::default(),
            limit: None,
        };

        let unscoped = storage.query_sql(&query).expect("unscoped query");
        assert_eq!(unscoped.rows.len(), 2);
        assert_eq!(
            unscoped.rows[0],
            vec![
                json!("plan_upgraded"),
                json!("plan_upgraded"),
                json!("user_p1"),
                json!("pro"),
                json!("pro")
            ]
        );

        let scoped_p1 = storage
            .query_sql_scoped(p1.id, &query)
            .expect("scoped p1 query");
        assert_eq!(scoped_p1.rows.len(), 1);
        assert_eq!(scoped_p1.rows[0][1], json!("plan_upgraded"));
        assert_eq!(scoped_p1.rows[0][2], json!("user_p1"));
        assert_eq!(scoped_p1.rows[0][4], json!("pro"));

        // Direct read of main.person_distinct_ids MUST remain Forbidden in scoped mode!
        let direct_pdi = storage.query_sql_scoped(
            p1.id,
            &SqlQueryRequest {
                sql: "SELECT * FROM main.person_distinct_ids".to_owned(),
                params: SqlParams::default(),
                limit: None,
            },
        );
        assert!(
            matches!(direct_pdi, Err(SqlConsoleError::Forbidden(_))),
            "direct main.person_distinct_ids must remain Forbidden, got {direct_pdi:?}"
        );

        // Scoped daily_session_rollups must isolate p1 from p2
        let sess_p1 = storage
            .query_sql_scoped(
                p1.id,
                &SqlQueryRequest {
                    sql: "SELECT session_id FROM daily_session_rollups".to_owned(),
                    params: SqlParams::default(),
                    limit: None,
                },
            )
            .expect("scoped daily_session_rollups");
        assert_eq!(sess_p1.rows, vec![vec![json!("sess-p1-alpha")]]);

        // Schema introspection exposes event_name, distinct_id, props_json on events_v
        let schema = storage.sql_schema(p1.id).expect("sql schema");
        let ev_v = schema
            .tables
            .iter()
            .find(|t| t.name == "events_v")
            .expect("events_v in schema");
        let col_names: Vec<&str> = ev_v.columns.iter().map(|c| c.name.as_str()).collect();
        assert!(col_names.contains(&"event"));
        assert!(col_names.contains(&"properties"));
        assert!(col_names.contains(&"event_name"));
        assert!(col_names.contains(&"distinct_id"));
        assert!(col_names.contains(&"props_json"));
    }
}
