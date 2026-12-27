//! Split SQLite WAL connection pools (`core.db` + `events.db`) and strict memory/PRAGMA controls.

use crate::codec::{register_udfs, PropsCodec};
use crate::error::StorageError;
use crate::migrations::{
    backfill_perf_tables_if_needed, migrate_core, migrate_events, CREATE_TEMP_EVENTS_V_SQL,
};
use crate::sql_console::{
    SqlConsoleError, SqlConsolePool, SqlQueryCancelToken, SqlQueryRequest, SqlQueryResponse,
    SqlSchemaResponse, DEFAULT_SQL_CONSOLE_POOL_SIZE,
};
use ratata_core::{GroupId, GroupTypeIndex, PersonId, ProjectId};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};

/// Default number of read-only attached analytics connections in [`Storage`].
pub const DEFAULT_READER_POOL_SIZE: usize = 4;
/// Default `core.db` writer SQLite page cache (8 MiB).
pub const DEFAULT_CORE_WRITER_CACHE_KIB: i64 = 8192;
/// Default `events.db` writer SQLite page cache (16 MiB).
pub const DEFAULT_EVENTS_WRITER_CACHE_KIB: i64 = 16384;
/// Default per-reader `core.db` (`main`) page cache (1 MiB).
pub const DEFAULT_READER_CORE_CACHE_KIB: i64 = 1024;
/// Default per-reader `events.db` (`events_db`) page cache (3 MiB -> 4 MiB total per reader).
pub const DEFAULT_READER_EVENTS_CACHE_KIB: i64 = 3072;
/// Default WAL journal size ceiling (64 MiB).
pub const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES: i64 = 67_108_864;
/// Default SQLite busy timeout (5 seconds).
pub const DEFAULT_BUSY_TIMEOUT_MS: u64 = 5_000;
/// Bounded LRU/map cap for in-memory `(project_id, event_name) -> event_name_id` cache.
pub(crate) const MAX_EVENT_NAME_CACHE_ENTRIES: usize = 16_384;
/// Bounded LRU/map cap for in-memory `(project_id, group_type_index, group_key) -> GroupId` cache.
pub(crate) const MAX_GROUP_ID_CACHE_ENTRIES: usize = 16_384;
/// Bounded per-query memoization cap for on-demand `person_merges` resolution.
pub(crate) const MAX_MERGE_RESOLVE_CACHE_ENTRIES: usize = 65_536;

/// Configuration for opening a [`Storage`] instance.
#[derive(Debug, Clone)]
pub struct StorageConfig {
    pub data_dir: PathBuf,
    pub reader_pool_size: usize,
    pub core_writer_cache_kib: i64,
    pub events_writer_cache_kib: i64,
    pub reader_core_cache_kib: i64,
    pub reader_events_cache_kib: i64,
    pub journal_size_limit_bytes: i64,
    pub busy_timeout_ms: u64,
}

impl StorageConfig {
    /// Creates a [`StorageConfig`] with production-tuned 256 MB RAM defaults for `data_dir`.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            reader_pool_size: DEFAULT_READER_POOL_SIZE,
            core_writer_cache_kib: DEFAULT_CORE_WRITER_CACHE_KIB,
            events_writer_cache_kib: DEFAULT_EVENTS_WRITER_CACHE_KIB,
            reader_core_cache_kib: DEFAULT_READER_CORE_CACHE_KIB,
            reader_events_cache_kib: DEFAULT_READER_EVENTS_CACHE_KIB,
            journal_size_limit_bytes: DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
            busy_timeout_ms: DEFAULT_BUSY_TIMEOUT_MS,
        }
    }
}

/// Exact on-disk sizes of `core.db`, `events.db`, and their WAL/SHM sidecar files.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbFileSizes {
    pub core_db_bytes: u64,
    pub core_wal_bytes: u64,
    pub core_shm_bytes: u64,
    pub events_db_bytes: u64,
    pub events_wal_bytes: u64,
    pub events_shm_bytes: u64,
    pub total_bytes: u64,
}

/// Configures a read-only `core.db` connection with `events.db` attached, `SQLITE_INNOCUOUS`
/// scalar UDFs (`ratata_json`, `ratata_uuid`), `TEMP VIEW events_v`, bounded per-schema
/// page caches, `mmap_size = 0`, `temp_store = FILE`, and `PRAGMA query_only = 1`.
///
/// Exported for M4's Datasette SQL Console and MCP read-only pools to share identical semantics.
pub fn configure_readonly_attached_conn(
    conn: &Connection,
    events_db_path: &Path,
    main_cache_kib: i64,
    events_cache_kib: i64,
    busy_timeout_ms: u64,
) -> Result<(), StorageError> {
    let events_path_str = events_db_path.to_str().ok_or_else(|| {
        StorageError::InvalidInput("events.db path is not valid UTF-8".to_owned())
    })?;

    // 1. Set busy_timeout BEFORE ATTACH so transient writer checkpoints do not cause SQLITE_BUSY.
    conn.execute_batch(&format!("PRAGMA busy_timeout = {busy_timeout_ms};"))?;

    // 2. ATTACH events.db AS events_db
    conn.execute("ATTACH DATABASE ?1 AS events_db", [events_path_str])?;

    // 3. Register SQLITE_INNOCUOUS UDFs BEFORE creating TEMP VIEW events_v
    register_udfs(conn)?;

    // 4. Configure temp_store=FILE, mmap_size=0, and bounded per-schema caches BEFORE
    //    creating TEMP VIEW (changing temp_store resets SQLite's temp database!).
    let main_cache = -main_cache_kib.abs();
    let events_cache = -events_cache_kib.abs();
    conn.execute_batch(&format!(
        "PRAGMA temp_store = FILE;
         PRAGMA main.mmap_size = 0;
         PRAGMA events_db.mmap_size = 0;
         PRAGMA main.cache_size = {main_cache};
         PRAGMA events_db.cache_size = {events_cache};"
    ))?;

    // 5. Create TEMP VIEW events_v BEFORE PRAGMA query_only = 1
    conn.execute_batch(CREATE_TEMP_EVENTS_V_SQL)?;

    // 6. Lock connection strictly read-only AFTER temp view creation
    conn.execute_batch("PRAGMA query_only = 1;")?;

    Ok(())
}

pub(crate) struct EventsWriterState {
    pub(crate) conn: Connection,
    pub(crate) codec: PropsCodec,
}

/// Active Phase 1 pruning fence protecting post-fence expired `flag_exposure_events` rows
/// committed concurrently during `prune_expired_events` Phase 1.
///
/// Stored directly inside [`CoreWriterState`] under the existing `core_writer` mutex so it adds
/// **zero** new locks to the acyclic Lock DAG and incurs zero runtime overhead when `None`.
pub(crate) type ProtectedExposurePk = (i64, i64, [u8; 16]);

pub(crate) struct Phase1ExposureProtection {
    pub(crate) cutoffs: HashMap<ProjectId, i64>,
    pub(crate) protected: HashMap<(String, ProjectId), HashSet<ProtectedExposurePk>>,
}

pub(crate) struct CoreWriterState {
    pub(crate) conn: Connection,
    pub(crate) phase1_protection: Option<Phase1ExposureProtection>,
}

impl CoreWriterState {
    /// Records newly-committed expired `flag_exposure_events` PKs strictly AFTER both `core_tx`
    /// and `events_tx` commit (while `core_writer` is still held).
    ///
    /// - Zero overhead when `phase1_protection` is `None`.
    /// - Zero overhead for active (non-expired) exposures (`ts_ms >= project_cutoff`).
    /// - Zero pollution on transaction rollback.
    pub(crate) fn record_post_fence_exposures<'a>(
        &mut self,
        exposures: impl IntoIterator<Item = (&'a str, ProjectId, i64, i64, [u8; 16])>,
    ) {
        let Some(ref mut protection) = self.phase1_protection else {
            return;
        };
        for (flag_key, project_id, ts_ms, seq, uuid) in exposures {
            if let Some(&cutoff_ms) = protection.cutoffs.get(&project_id) {
                if ts_ms < cutoff_ms {
                    protection
                        .protected
                        .entry((flag_key.to_owned(), project_id))
                        .or_default()
                        .insert((ts_ms, seq, uuid));
                }
            }
        }
    }
}

pub(crate) struct ReaderPool {
    conns: Mutex<Vec<Connection>>,
    cvar: Condvar,
}

impl ReaderPool {
    fn new(conns: Vec<Connection>) -> Self {
        Self {
            conns: Mutex::new(conns),
            cvar: Condvar::new(),
        }
    }

    pub(crate) fn checkout(&self) -> Result<ReaderGuard<'_>, StorageError> {
        let mut guard = self
            .conns
            .lock()
            .map_err(|_| StorageError::Internal("reader pool mutex poisoned".to_owned()))?;
        while guard.is_empty() {
            guard = self
                .cvar
                .wait(guard)
                .map_err(|_| StorageError::Internal("reader pool condvar poisoned".to_owned()))?;
        }
        let conn = guard.pop().ok_or_else(|| {
            StorageError::Internal("reader pool empty after condvar wakeup".to_owned())
        })?;
        Ok(ReaderGuard {
            pool: self,
            conn: Some(conn),
        })
    }
}

pub(crate) struct ReaderGuard<'a> {
    pool: &'a ReaderPool,
    conn: Option<Connection>,
}

impl std::ops::Deref for ReaderGuard<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.conn
            .as_ref()
            .expect("reader connection always present while guard is alive")
    }
}

impl Drop for ReaderGuard<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            // Belt-and-suspenders guard: guarantee no pooled reader ever rests outside autocommit
            // holding a stale WAL read mark (even if an external `with_reader` caller leaked a tx).
            if !conn.is_autocommit() {
                let _ = conn.execute_batch("ROLLBACK");
            }
            if let Ok(mut guard) = self.pool.conns.lock() {
                guard.push(conn);
                self.pool.cvar.notify_one();
            }
        }
    }
}

pub(crate) struct StorageCaches {
    pub(crate) event_names: RwLock<HashMap<(ProjectId, String), i64>>,
    pub(crate) group_types: RwLock<HashMap<(ProjectId, String), GroupTypeIndex>>,
    pub(crate) group_ids: RwLock<HashMap<(ProjectId, GroupTypeIndex, String), GroupId>>,
}

impl StorageCaches {
    fn new() -> Self {
        Self {
            event_names: RwLock::new(HashMap::new()),
            group_types: RwLock::new(HashMap::new()),
            group_ids: RwLock::new(HashMap::new()),
        }
    }

    pub(crate) fn insert_event_name(
        &self,
        project_id: ProjectId,
        name: String,
        event_name_id: i64,
    ) {
        if let Ok(mut map) = self.event_names.write() {
            if map.len() >= MAX_EVENT_NAME_CACHE_ENTRIES {
                // Bounded eviction keeps RAM strictly bounded under dynamic event-name cardinality.
                map.clear();
            }
            map.insert((project_id, name), event_name_id);
        }
    }

    pub(crate) fn insert_event_names(&self, entries: Vec<(ProjectId, String, i64)>) {
        if entries.is_empty() {
            return;
        }
        if let Ok(mut map) = self.event_names.write() {
            for (project_id, name, event_name_id) in entries {
                if map.len() >= MAX_EVENT_NAME_CACHE_ENTRIES {
                    map.clear();
                }
                map.insert((project_id, name), event_name_id);
            }
        }
    }

    pub(crate) fn insert_group_id(
        &self,
        project_id: ProjectId,
        gti: GroupTypeIndex,
        group_key: String,
        group_id: GroupId,
    ) {
        if let Ok(mut map) = self.group_ids.write() {
            if map.len() >= MAX_GROUP_ID_CACHE_ENTRIES {
                // Bounded eviction keeps RAM strictly <= ~1 MiB without unbounded growth.
                map.clear();
            }
            map.insert((project_id, gti, group_key), group_id);
        }
    }
}

pub(crate) struct StorageInner {
    pub(crate) config: StorageConfig,
    pub(crate) core_db_path: PathBuf,
    pub(crate) events_db_path: PathBuf,
    // STRICT ACYCLIC LOCK ORDERING INVARIANT:
    //   0. `prune_lock` (optional outermost lock, held ONLY by `prune_expired_events` so dual
    //      concurrent pruners cannot delete each other's Phase 2 sentinel row `hwm_id`)
    //   1. `events_writer`
    //   2. `core_writer` (holds `CoreWriterState { conn, phase1_protection }`; zero new locks)
    //   3. `cross_db_commit_lock.write()` (leaf lock, held ONLY across back-to-back
    //      `core_tx.commit(); events_tx.commit();`)
    //
    // Readers check out a pooled connection, acquire `cross_db_commit_lock.read()` ONLY while
    // pinning the two SQLite WAL snapshots (~15 us), and drop it BEFORE running any query.
    pub(crate) prune_lock: Mutex<()>,
    pub(crate) events_writer: Option<Mutex<EventsWriterState>>,
    pub(crate) core_writer: Option<Mutex<CoreWriterState>>,
    pub(crate) cross_db_commit_lock: RwLock<()>,
    pub(crate) readers: ReaderPool,
    pub(crate) sql_console: SqlConsolePool,
    pub(crate) caches: StorageCaches,
}

/// Thread-safe, `Clone`-able handle to Ratata's split SQLite WAL storage engine (`core.db` + `events.db`).
#[derive(Clone)]
pub struct Storage {
    pub(crate) inner: Arc<StorageInner>,
}

impl std::fmt::Debug for Storage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Storage")
            .field("data_dir", &self.inner.config.data_dir)
            .field("core_db_path", &self.inner.core_db_path)
            .field("events_db_path", &self.inner.events_db_path)
            .field("readonly", &self.is_readonly())
            .finish()
    }
}

impl Storage {
    /// Opens (or initializes) `core.db`, `events.db`, `<data_dir>/tmp`, the read-only attached
    /// reader pool, and the dedicated 2-connection Datasette-hardened [`SqlConsolePool`].
    pub fn open(config: StorageConfig) -> Result<Self, StorageError> {
        if config.reader_pool_size == 0 {
            return Err(StorageError::InvalidInput(
                "reader_pool_size must be at least 1".to_owned(),
            ));
        }

        std::fs::create_dir_all(&config.data_dir)?;
        std::fs::create_dir_all(config.data_dir.join("tmp"))?;

        let core_db_path = config.data_dir.join("core.db");
        let events_db_path = config.data_dir.join("events.db");

        // 1. Open and initialize events.db writer FIRST (auto_vacuum=INCREMENTAL strictly pre-DDL!)
        let mut events_conn = open_events_writer(&events_db_path, &config)?;
        migrate_events(&mut events_conn)?;
        let auto_vac: i64 = events_conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
        if auto_vac != 2 {
            return Err(StorageError::Internal(format!(
                "events.db expected PRAGMA auto_vacuum == 2 (INCREMENTAL), got {auto_vac}"
            )));
        }

        // 2. Open and initialize core.db writer
        let mut core_conn = open_core_writer(&core_db_path, &config)?;
        migrate_core(&mut core_conn)?;

        let mut codec = PropsCodec::new()?;
        backfill_perf_tables_if_needed(&mut core_conn, &events_conn, &mut codec)?;

        // 3. Open read-only attached reader pool STRICTLY AFTER writers initialized WAL, migrations & backfill
        let mut reader_conns = Vec::with_capacity(config.reader_pool_size);
        let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        for _ in 0..config.reader_pool_size {
            let conn = Connection::open_with_flags(&core_db_path, ro_flags)?;
            configure_readonly_attached_conn(
                &conn,
                &events_db_path,
                config.reader_core_cache_kib,
                config.reader_events_cache_kib,
                config.busy_timeout_ms,
            )?;
            reader_conns.push(conn);
        }

        // 4. Open dedicated 2-connection Datasette-hardened SQL Console pool
        let sql_console = SqlConsolePool::open(
            &core_db_path,
            &events_db_path,
            DEFAULT_SQL_CONSOLE_POOL_SIZE,
        )?;

        tracing::debug!(
            data_dir = %config.data_dir.display(),
            readers = config.reader_pool_size,
            "opened split SQLite WAL storage (core.db + events.db)"
        );

        Ok(Self {
            inner: Arc::new(StorageInner {
                config,
                core_db_path,
                events_db_path,
                prune_lock: Mutex::new(()),
                events_writer: Some(Mutex::new(EventsWriterState {
                    conn: events_conn,
                    codec,
                })),
                core_writer: Some(Mutex::new(CoreWriterState {
                    conn: core_conn,
                    phase1_protection: None,
                })),
                cross_db_commit_lock: RwLock::new(()),
                readers: ReaderPool::new(reader_conns),
                sql_console,
                caches: StorageCaches::new(),
            }),
        })
    }

    /// Opens an existing `core.db` + `events.db` data directory strictly in read-only mode
    /// (`SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX`, zero writer connections, zero migrations
    /// or DDL writes) so concurrent tools like `ratata-server mcp-stdio` never contend with a live
    /// `ratata-server serve` writer.
    pub fn open_readonly(config: StorageConfig) -> Result<Self, StorageError> {
        if config.reader_pool_size == 0 {
            return Err(StorageError::InvalidInput(
                "reader_pool_size must be at least 1".to_owned(),
            ));
        }

        let core_db_path = config.data_dir.join("core.db");
        let events_db_path = config.data_dir.join("events.db");
        if !core_db_path.is_file() {
            return Err(StorageError::NotFound(format!(
                "core.db not found at {}",
                core_db_path.display()
            )));
        }
        if !events_db_path.is_file() {
            return Err(StorageError::NotFound(format!(
                "events.db not found at {}",
                events_db_path.display()
            )));
        }

        let mut reader_conns = Vec::with_capacity(config.reader_pool_size);
        let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        for _ in 0..config.reader_pool_size {
            let conn = Connection::open_with_flags(&core_db_path, ro_flags)?;
            configure_readonly_attached_conn(
                &conn,
                &events_db_path,
                config.reader_core_cache_kib,
                config.reader_events_cache_kib,
                config.busy_timeout_ms,
            )?;
            reader_conns.push(conn);
        }

        let sql_console = SqlConsolePool::open(
            &core_db_path,
            &events_db_path,
            DEFAULT_SQL_CONSOLE_POOL_SIZE,
        )?;

        tracing::debug!(
            data_dir = %config.data_dir.display(),
            readers = config.reader_pool_size,
            "opened split SQLite WAL storage in read-only mode"
        );

        Ok(Self {
            inner: Arc::new(StorageInner {
                config,
                core_db_path,
                events_db_path,
                prune_lock: Mutex::new(()),
                events_writer: None,
                core_writer: None,
                cross_db_commit_lock: RwLock::new(()),
                readers: ReaderPool::new(reader_conns),
                sql_console,
                caches: StorageCaches::new(),
            }),
        })
    }

    /// Returns `true` if this [`Storage`] handle was opened via [`Self::open_readonly`].
    pub fn is_readonly(&self) -> bool {
        self.inner.core_writer.is_none() || self.inner.events_writer.is_none()
    }

    /// Returns the dedicated Datasette-hardened read-only [`SqlConsolePool`].
    pub fn sql_console(&self) -> &SqlConsolePool {
        &self.inner.sql_console
    }

    /// Executes a hardened read-only SQL Console query with the default 3,000 ms timeout.
    pub fn query_sql(
        &self,
        request: &SqlQueryRequest,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.inner.sql_console.execute_query(request)
    }

    /// Executes a hardened read-only SQL Console query with an optional cancellation token.
    pub fn query_sql_cancellable(
        &self,
        request: &SqlQueryRequest,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.inner
            .sql_console
            .execute_query_cancellable(request, cancel_token)
    }

    /// Executes a hardened, strictly project-scoped read-only SQL Console query with the default
    /// 3,000 ms timeout.
    pub fn query_sql_scoped(
        &self,
        project_id: ProjectId,
        request: &SqlQueryRequest,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.inner
            .sql_console
            .execute_query_scoped_cancellable(project_id, request, None)
    }

    /// Executes a hardened, strictly project-scoped read-only SQL Console query with an optional
    /// cancellation token.
    pub fn query_sql_scoped_cancellable(
        &self,
        project_id: ProjectId,
        request: &SqlQueryRequest,
        cancel_token: Option<&SqlQueryCancelToken>,
    ) -> Result<SqlQueryResponse, SqlConsoleError> {
        self.inner
            .sql_console
            .execute_query_scoped_cancellable(project_id, request, cancel_token)
    }

    /// Returns bounded SQL Console schema metadata for `project_id`.
    pub fn sql_schema(&self, project_id: ProjectId) -> Result<SqlSchemaResponse, SqlConsoleError> {
        self.inner.sql_console.schema(project_id)
    }

    /// Returns strictly project-scoped bounded SQL Console schema metadata for `project_id`
    /// (for project-bound `rat_mcp_*` keys), filtering `row_count_approx` by `project_id`,
    /// excluding global/non-scoped tables such as `backups`, and advertising unqualified
    /// `qualified_name`s matching scoped `run_readonly_sql`.
    pub fn sql_schema_scoped(
        &self,
        project_id: ProjectId,
    ) -> Result<SqlSchemaResponse, SqlConsoleError> {
        self.inner.sql_console.schema_scoped(project_id)
    }

    /// Returns the configured data directory path.
    pub fn data_dir(&self) -> &Path {
        &self.inner.config.data_dir
    }

    /// Returns the path to `core.db`.
    pub fn core_db_path(&self) -> PathBuf {
        self.inner.core_db_path.clone()
    }

    /// Returns the path to `events.db`.
    pub fn events_db_path(&self) -> PathBuf {
        self.inner.events_db_path.clone()
    }

    /// Returns current on-disk file sizes for `core.db`, `events.db`, and WAL/SHM files.
    pub fn db_file_sizes(&self) -> Result<DbFileSizes, StorageError> {
        let core_db_bytes = file_len_or_zero(&self.inner.core_db_path)?;
        let core_wal_bytes = file_len_or_zero(&append_suffix(&self.inner.core_db_path, "-wal"))?;
        let core_shm_bytes = file_len_or_zero(&append_suffix(&self.inner.core_db_path, "-shm"))?;
        let events_db_bytes = file_len_or_zero(&self.inner.events_db_path)?;
        let events_wal_bytes =
            file_len_or_zero(&append_suffix(&self.inner.events_db_path, "-wal"))?;
        let events_shm_bytes =
            file_len_or_zero(&append_suffix(&self.inner.events_db_path, "-shm"))?;
        let total_bytes = core_db_bytes
            .saturating_add(core_wal_bytes)
            .saturating_add(core_shm_bytes)
            .saturating_add(events_db_bytes)
            .saturating_add(events_wal_bytes)
            .saturating_add(events_shm_bytes);

        Ok(DbFileSizes {
            core_db_bytes,
            core_wal_bytes,
            core_shm_bytes,
            events_db_bytes,
            events_wal_bytes,
            events_shm_bytes,
            total_bytes,
        })
    }

    /// Runs `PRAGMA wal_checkpoint(PASSIVE)` on both `events.db` and `core.db`.
    pub fn checkpoint_passive(&self) -> Result<(), StorageError> {
        {
            let guard = self.lock_events_writer()?;
            guard
                .conn
                .execute_batch("PRAGMA wal_checkpoint(PASSIVE);")?;
        }
        {
            let guard = self.lock_core_writer()?;
            guard
                .conn
                .execute_batch("PRAGMA wal_checkpoint(PASSIVE);")?;
        }
        Ok(())
    }

    /// Runs `ANALYZE` and `PRAGMA wal_checkpoint(TRUNCATE)` on both `events.db` and `core.db`.
    ///
    /// Used after bulk seeding (e.g. M2-D 12M-event benchmark) so `sqlite_stat1` reflects the
    /// final index cardinalities and WAL residuals are completely zeroed (`0` bytes).
    pub fn checkpoint_truncate_and_analyze(&self) -> Result<(), StorageError> {
        {
            let guard = self.lock_events_writer()?;
            guard
                .conn
                .execute_batch("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        {
            let guard = self.lock_core_writer()?;
            guard
                .conn
                .execute_batch("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE);")?;
        }
        Ok(())
    }

    /// Executes a closure with exclusive mutable access to the `core.db` writer connection.
    ///
    /// Hook for `ratata-pgsync` (atomic `wh_*` staging table swaps) and M4 replay/backup metadata.
    pub fn with_core_writer<F, T>(&self, f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&mut Connection) -> Result<T, StorageError>,
    {
        let mut guard = self.lock_core_writer()?;
        f(&mut guard.conn)
    }

    /// Executes a closure with a read-only attached connection (`core.db` + `events_db` + `events_v`).
    pub fn with_reader<F, T>(&self, f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&Connection) -> Result<T, StorageError>,
    {
        let conn = self.inner.readers.checkout()?;
        f(&conn)
    }

    /// Executes a closure inside a single SQLite `BEGIN DEFERRED` WAL read snapshot transaction
    /// on a pooled read-only attached connection (`core.db` + `events_db` + `events_v`).
    ///
    /// Guarantees that all `SELECT` statements executed inside `f` observe an atomic point-in-time
    /// WAL snapshot per attached database — eliminating cross-statement torn reads against
    /// concurrent writer commits while preserving full SQLite WAL multi-reader concurrency (zero
    /// reader-writer serialization).
    ///
    /// The read transaction is explicitly rolled back before returning the connection to the pool
    /// (and automatically rolled back via `Transaction::drop` before `ReaderGuard::drop` on panic
    /// unwind) so WAL read marks are released immediately and never block `wal_checkpoint(TRUNCATE)`.
    pub(crate) fn with_reader_snapshot<F, T>(&self, f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&Connection) -> Result<T, StorageError>,
    {
        self.with_reader(|conn| {
            let tx = conn.unchecked_transaction()?;
            let result = f(&tx);
            let rb = tx.rollback();
            match result {
                Ok(val) => {
                    rb?;
                    Ok(val)
                }
                Err(err) => {
                    if let Err(rb_err) = rb {
                        tracing::warn!(
                            error = %rb_err,
                            "failed to rollback read snapshot transaction after closure error"
                        );
                    }
                    Err(err)
                }
            }
        })
    }

    /// Executes a closure inside a cross-DB `BEGIN DEFERRED` WAL read snapshot that pins
    /// `events_db` STRICTLY BEFORE `main` (`core.db`), synchronized with in-process cross-DB
    /// commits via `cross_db_commit_lock`.
    ///
    /// **Dual-Layer Cross-DB Atomicity Guarantee**:
    /// 1. **In-process strict batch atomicity — `(C1, E1)` or `(C2, E2)` only**: Both
    ///    `ingest_batches_coalesced` and `seed_precompressed_events_batch` execute all `core.db`
    ///    and `events.db` DML before acquiring `cross_db_commit_lock.write()` strictly around the
    ///    two back-to-back `commit()` calls (`core_tx.commit()?; events_tx.commit()?;`). This
    ///    method acquires `cross_db_commit_lock.read()` ONLY around the two ~15 µs WAL snapshot
    ///    pins and drops it BEFORE invoking `f(conn)`, so concurrent analytics queries execute
    ///    100% lock-free on pinned WAL snapshots while NEVER observing a half-committed `(C2, E1)`
    ///    or `(C1, E2)` batch (critical for `core.db`-anchored `person_event_first_seen` /
    ///    `flag_exposure_events` queries joined with `events.db.events`).
    /// 2. **Crash-recovery & external-process safety (`t_C < t_E` + `r_E < r_C`)**: Even without
    ///    in-process locking (e.g. an external read-only SQLite process or crash between commits),
    ///    committing `core.db` (`t_C`) strictly before `events.db` (`t_E`) while pinning
    ///    `events_db` (`r_E`) strictly before `core.db` (`r_C`) makes `(C1, E2)` mathematically
    ///    impossible, and [`PersonMergeResolver`] / [`collect_person_id_family`] remain in place
    ///    to remap any un-rewritten `events.db` `person_id`s across merges.
    ///
    /// Pure `core.db`-only readers should continue using [`Self::with_reader_snapshot`] to avoid
    /// acquiring an unnecessary WAL read mark on `events_db`.
    pub(crate) fn with_cross_db_reader_snapshot<F, T>(&self, f: F) -> Result<T, StorageError>
    where
        F: FnOnce(&Connection) -> Result<T, StorageError>,
    {
        self.with_reader_snapshot(|conn| {
            {
                let _pin_guard = self.lock_cross_db_commit_read();
                // Pin events_db WAL read mark FIRST (VDBE only executes OP_Transaction on db=2).
                let _: Option<i64> = conn
                    .prepare_cached("SELECT 1 FROM events_db.sqlite_master LIMIT 1")?
                    .query_row([], |r| r.get(0))
                    .optional()?;
                // Pin main (core.db) WAL read mark immediately afterwards (OP_Transaction on db=0),
                // minimizing the r_C - r_E pin window while guaranteeing r_E < r_C.
                let _: Option<i64> = conn
                    .prepare_cached("SELECT 1 FROM main.sqlite_master LIMIT 1")?
                    .query_row([], |r| r.get(0))
                    .optional()?;
            }
            // `_pin_guard` is dropped before `f(conn)` so queries execute 100% lock-free on their
            // pinned WAL snapshots without blocking subsequent writers!
            f(conn)
        })
    }

    pub(crate) fn lock_prune(&self) -> MutexGuard<'_, ()> {
        self.inner
            .prune_lock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn lock_events_writer(
        &self,
    ) -> Result<MutexGuard<'_, EventsWriterState>, StorageError> {
        let Some(ref writer) = self.inner.events_writer else {
            return Err(StorageError::InvalidInput(
                "storage is opened in read-only mode; write operations are not permitted"
                    .to_owned(),
            ));
        };
        writer
            .lock()
            .map_err(|_| StorageError::Internal("events_writer mutex poisoned".to_owned()))
    }

    pub(crate) fn lock_core_writer(&self) -> Result<MutexGuard<'_, CoreWriterState>, StorageError> {
        let Some(ref writer) = self.inner.core_writer else {
            return Err(StorageError::InvalidInput(
                "storage is opened in read-only mode; write operations are not permitted"
                    .to_owned(),
            ));
        };
        writer
            .lock()
            .map_err(|_| StorageError::Internal("core_writer mutex poisoned".to_owned()))
    }

    pub(crate) fn lock_core_writer_recover_poison(
        &self,
    ) -> Option<MutexGuard<'_, CoreWriterState>> {
        self.inner
            .core_writer
            .as_ref()
            .map(|w| w.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub(crate) fn lock_cross_db_commit_read(&self) -> RwLockReadGuard<'_, ()> {
        self.inner
            .cross_db_commit_lock
            .read()
            .unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn lock_cross_db_commit_write(&self) -> RwLockWriteGuard<'_, ()> {
        self.inner
            .cross_db_commit_lock
            .write()
            .unwrap_or_else(|e| e.into_inner())
    }
}

/// Resolves a `PersonId` through `person_merges` (following chains up to 8 hops via O(1)
/// `WITHOUT ROWID` PK lookups on `(project_id, old_person_id)`).
pub(crate) fn resolve_person_merge_chain(
    conn: &Connection,
    project_id: ProjectId,
    person_id: PersonId,
) -> Result<PersonId, StorageError> {
    let mut curr = person_id;
    let mut stmt = conn.prepare_cached(
        "SELECT new_person_id FROM person_merges WHERE project_id = ?1 AND old_person_id = ?2",
    )?;
    for _ in 0..8 {
        match stmt
            .query_row(params![project_id, curr], |r| r.get::<_, PersonId>(0))
            .optional()?
        {
            Some(next) if next != curr => curr = next,
            _ => break,
        }
    }
    Ok(curr)
}

/// Collects `canonical_id` plus ALL direct and transitive `old_person_id`s merged into it
/// (cycle-safe BFS bounded to 8 hops via O(1) covering index seeks on
/// `idx_person_merges_proj_new (project_id, new_person_id)`), plus an optional distinct
/// `extra_raw_pid`, strictly deduplicated.
///
/// When `!has_merges`, returns immediately with **zero SQL queries**.
pub(crate) fn collect_person_id_family(
    conn: &Connection,
    project_id: ProjectId,
    canonical_id: PersonId,
    extra_raw_pid: Option<PersonId>,
    has_merges: bool,
) -> Result<Vec<PersonId>, StorageError> {
    let distinct_extra = extra_raw_pid.filter(|&p| p != canonical_id);
    let mut family = Vec::with_capacity(if distinct_extra.is_some() { 2 } else { 1 });
    family.push(canonical_id);
    if let Some(raw_pid) = distinct_extra {
        family.push(raw_pid);
    }
    if !has_merges {
        return Ok(family);
    }

    let mut stmt = conn.prepare_cached(
        "SELECT old_person_id FROM person_merges WHERE project_id = ?1 AND new_person_id = ?2",
    )?;

    // Fast hop-0 probe directly from `canonical_id`: avoids HashSet allocation when `canonical_id`
    // has no merged sources (the common case for unmerged users in projects that have some merges).
    let mut hop1 = Vec::new();
    {
        let mut rows = stmt.query(params![project_id, canonical_id])?;
        while let Some(r) = rows.next()? {
            let old_pid: PersonId = r.get(0)?;
            if old_pid != canonical_id {
                hop1.push(old_pid);
            }
        }
    }
    if hop1.is_empty() && distinct_extra.is_none() {
        return Ok(family);
    }

    let mut seen: HashSet<PersonId> = HashSet::with_capacity(family.len() + hop1.len());
    for &p in &family {
        seen.insert(p);
    }
    let mut frontier = Vec::with_capacity(hop1.len() + usize::from(distinct_extra.is_some()));
    for old_pid in hop1 {
        if seen.insert(old_pid) {
            family.push(old_pid);
            frontier.push(old_pid);
        }
    }
    if let Some(raw_pid) = distinct_extra {
        if !frontier.contains(&raw_pid) {
            frontier.push(raw_pid);
        }
    }

    for _hop in 1..8 {
        if frontier.is_empty() {
            break;
        }
        let mut next_frontier = Vec::new();
        for target_id in frontier {
            let mut rows = stmt.query(params![project_id, target_id])?;
            while let Some(r) = rows.next()? {
                let old_pid: PersonId = r.get(0)?;
                if seen.insert(old_pid) {
                    family.push(old_pid);
                    next_frontier.push(old_pid);
                }
            }
        }
        frontier = next_frontier;
    }

    Ok(family)
}

/// RAM-bounded, on-demand `person_merges` resolver for cross-DB snapshot readers.
///
/// - Issues one O(1) `LIMIT 1` primary-key range probe on `person_merges (project_id, old_person_id)`.
/// - When no merges exist for `project_id`, `resolve()` is a zero-cost pass-through.
/// - When merges exist, resolves each distinct `PersonId` on demand via `prepare_cached` O(1)
///   PK lookup (up to 8 hops) with a strictly bounded memoization cache (`MAX_MERGE_RESOLVE_CACHE_ENTRIES`).
pub(crate) struct PersonMergeResolver {
    project_id: ProjectId,
    has_merges: bool,
    cache: HashMap<PersonId, PersonId>,
}

impl PersonMergeResolver {
    pub(crate) fn new(conn: &Connection, project_id: ProjectId) -> Result<Self, StorageError> {
        let has_merges = conn
            .prepare_cached("SELECT 1 FROM person_merges WHERE project_id = ?1 LIMIT 1")?
            .query_row([project_id], |r| r.get::<_, i64>(0))
            .optional()?
            .is_some();
        Ok(Self {
            project_id,
            has_merges,
            cache: HashMap::new(),
        })
    }

    #[inline]
    pub(crate) fn has_merges(&self) -> bool {
        self.has_merges
    }

    #[inline]
    pub(crate) fn resolve(
        &mut self,
        conn: &Connection,
        raw_pid: PersonId,
    ) -> Result<PersonId, StorageError> {
        if !self.has_merges {
            return Ok(raw_pid);
        }
        if let Some(&canonical) = self.cache.get(&raw_pid) {
            return Ok(canonical);
        }
        let canonical = resolve_person_merge_chain(conn, self.project_id, raw_pid)?;
        if self.cache.len() >= MAX_MERGE_RESOLVE_CACHE_ENTRIES {
            self.cache.clear();
        }
        self.cache.insert(raw_pid, canonical);
        Ok(canonical)
    }
}

fn open_core_writer(path: &Path, config: &StorageConfig) -> Result<Connection, StorageError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(path, flags)?;

    let cache = -config.core_writer_cache_kib.abs();
    conn.execute_batch(&format!(
        "PRAGMA page_size = 4096;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = {};
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = {cache};
         PRAGMA wal_autocheckpoint = 1000;
         PRAGMA journal_size_limit = {};
         PRAGMA foreign_keys = ON;",
        config.busy_timeout_ms, config.journal_size_limit_bytes
    ))?;
    install_delta_wal_autocheckpoint(&mut conn)?;

    Ok(conn)
}

fn open_events_writer(path: &Path, config: &StorageConfig) -> Result<Connection, StorageError> {
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let mut conn = Connection::open_with_flags(path, flags)?;

    // CRITICAL: page_size and auto_vacuum = INCREMENTAL MUST run BEFORE any CREATE TABLE!
    let existing_auto_vac: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
    if existing_auto_vac != 2 {
        conn.execute_batch(
            "PRAGMA page_size = 4096;
             PRAGMA auto_vacuum = INCREMENTAL;",
        )?;
        // If the DB had already been initialized without auto_vacuum, VACUUM applies it;
        // on a brand-new empty DB, auto_vacuum takes effect immediately on first write/DDL.
        let post_check: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
        if post_check != 2 {
            conn.execute_batch("VACUUM;")?;
        }
    }

    let cache = -config.events_writer_cache_kib.abs();
    conn.execute_batch(&format!(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA busy_timeout = {};
         PRAGMA mmap_size = 0;
         PRAGMA temp_store = FILE;
         PRAGMA cache_size = {cache};
         PRAGMA wal_autocheckpoint = 1000;
         PRAGMA journal_size_limit = {};",
        config.busy_timeout_ms, config.journal_size_limit_bytes
    ))?;
    install_delta_wal_autocheckpoint(&mut conn)?;

    register_udfs(&conn)?;

    Ok(conn)
}

/// Replaces SQLite's naive default `wal_autocheckpoint` hook (which compares *total* WAL frames
/// `pages >= 1000` and therefore triggers a synchronous `PASSIVE` checkpoint + `2x fdatasync` on
/// **every single commit** whenever concurrent readers hold WAL read marks past frame 1,000) with
/// a delta-aware hook that checkpoints strictly once per `1,000` *new* WAL frames (~4 MiB).
fn install_delta_wal_autocheckpoint(conn: &mut Connection) -> Result<(), StorageError> {
    const WAL_AUTOCHECKPOINT_DELTA_PAGES: i32 = 1000;
    let mut last_checkpoint_pages: i32 = 0;

    conn.wal_hook(Some(
        move |wal: &mut rusqlite::hooks::Wal, pages: std::ffi::c_int| {
            // If WAL wrapped/truncated externally (e.g. wal_checkpoint(TRUNCATE)), reset baseline.
            if pages < last_checkpoint_pages {
                last_checkpoint_pages = 0;
            }
            if pages.saturating_sub(last_checkpoint_pages) < WAL_AUTOCHECKPOINT_DELTA_PAGES {
                return Ok(());
            }
            match wal.checkpoint_v2(rusqlite::wal::CheckpointMode::PASSIVE) {
                Ok(_) => {
                    // Always record `pages` (NOT `0` even when `log == checkpointed`!): SQLite only
                    // resets the WAL on a *subsequent* write if no reader opens in the meantime.
                    // If the WAL does reset, `pages < last_checkpoint_pages` above resets baseline to 0;
                    // if a reader pins it and `pages` keeps growing, we wait a full 1,000 NEW frames!
                    last_checkpoint_pages = pages;
                    Ok(())
                }
                Err(rusqlite::Error::SqliteFailure(err, _))
                    if err.code == rusqlite::ErrorCode::DatabaseBusy
                        || err.code == rusqlite::ErrorCode::DatabaseLocked =>
                {
                    // Transient busy on passive checkpoint is non-fatal (matches SQLite default wal_hook).
                    last_checkpoint_pages = pages;
                    Ok(())
                }
                Err(e) => Err(e),
            }
        },
    ))?;
    Ok(())
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

fn file_len_or_zero(path: &Path) -> Result<u64, StorageError> {
    match std::fs::metadata(path) {
        Ok(meta) => Ok(meta.len()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(0),
        Err(err) => Err(StorageError::Io(err)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn event_names_cache_is_strictly_bounded() {
        let caches = StorageCaches::new();
        for i in 0..(MAX_EVENT_NAME_CACHE_ENTRIES + 250) {
            caches.insert_event_name(1, format!("ev_{i}"), i as i64);
        }
        let len = caches.event_names.read().unwrap().len();
        assert!(
            len <= MAX_EVENT_NAME_CACHE_ENTRIES,
            "event_names cache exceeded cap: {len} > {MAX_EVENT_NAME_CACHE_ENTRIES}"
        );
        assert_eq!(len, 250);
    }

    #[test]
    fn with_reader_snapshot_releases_read_marks_on_ok_empty_err_and_panic() {
        let dir = TempDir::new().unwrap();
        let mut cfg = StorageConfig::new(dir.path());
        cfg.reader_pool_size = 1;
        let storage = Storage::open(cfg).unwrap();

        // 1. 0-statement snapshot returns cleanly and restores autocommit.
        let zero_stmt = storage
            .with_reader_snapshot(|conn| {
                assert!(
                    !conn.is_autocommit(),
                    "must be inside active BEGIN DEFERRED transaction"
                );
                Ok(42usize)
            })
            .unwrap();
        assert_eq!(zero_stmt, 42);
        storage
            .with_reader(|conn| {
                assert!(conn.is_autocommit(), "autocommit must be restored after Ok");
                Ok(())
            })
            .unwrap();

        // 2. Multi-query + prepare_cached across both main & events_db (run twice to verify cache reuse).
        for _ in 0..2 {
            let (p_cnt, e_cnt) = storage
                .with_reader_snapshot(|conn| {
                    assert!(!conn.is_autocommit());
                    let p: i64 = conn
                        .prepare_cached("SELECT COUNT(*) FROM projects")?
                        .query_row([], |r| r.get(0))?;
                    let e: i64 = conn
                        .prepare_cached("SELECT COUNT(*) FROM events_db.events")?
                        .query_row([], |r| r.get(0))?;
                    Ok((p, e))
                })
                .unwrap();
            assert_eq!((p_cnt, e_cnt), (0, 0));
        }

        // 3. Error return after reading preserves original error and releases WAL read marks.
        let err = storage.with_reader_snapshot::<_, ()>(|conn| {
            let _: i64 = conn
                .prepare_cached("SELECT COUNT(*) FROM projects")?
                .query_row([], |r| r.get(0))?;
            Err(StorageError::NotFound("synthetic error".to_owned()))
        });
        assert!(matches!(err, Err(StorageError::NotFound(_))));
        storage
            .with_reader(|conn| {
                assert!(
                    conn.is_autocommit(),
                    "autocommit must be restored after Err"
                );
                Ok(())
            })
            .unwrap();

        // 4. Panic unwind inside closure rolls back tx before returning conn to ReaderPool.
        let storage_ref = &storage;
        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _ = storage_ref.with_reader_snapshot::<_, ()>(|conn| {
                let _: i64 = conn
                    .prepare_cached("SELECT COUNT(*) FROM projects")?
                    .query_row([], |r| r.get(0))?;
                let _: i64 = conn
                    .prepare_cached("SELECT COUNT(*) FROM events_db.events")?
                    .query_row([], |r| r.get(0))?;
                panic!("simulated reader panic");
            });
        }));
        assert!(panicked.is_err(), "panic must propagate cleanly");

        // Pool remains unpoisoned, conn is in autocommit, and subsequent reads succeed.
        storage
            .with_reader(|conn| {
                assert!(
                    conn.is_autocommit(),
                    "autocommit must be restored after panic unwind"
                );
                Ok(())
            })
            .unwrap();

        // 5. Verify WAL read marks are completely released on BOTH core.db & events.db (busy == 0).
        let (core_busy, _, _): (i64, i64, i64) = storage
            .with_core_writer(|conn| {
                Ok(conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })?)
            })
            .unwrap();
        assert_eq!(core_busy, 0, "core.db WAL checkpoint must have busy == 0");

        let (events_busy, _, _): (i64, i64, i64) = {
            let guard = storage.lock_events_writer().unwrap();
            guard
                .conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                })
                .unwrap()
        };
        assert_eq!(
            events_busy, 0,
            "events.db WAL checkpoint must have busy == 0"
        );
    }

    #[test]
    fn checkpoint_truncate_and_analyze_leaves_zero_byte_wals_and_populates_stat1() {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();

        // Write rows to BOTH core.db and events.db so both WALs are non-empty before checkpointing.
        storage
            .with_core_writer(|conn| {
                conn.execute(
                    "INSERT INTO projects (name, slug, created_at_ms, updated_at_ms)
                     VALUES ('WalTest', 'wal-test', 1000, 1000)",
                    [],
                )?;
                Ok(())
            })
            .unwrap();
        {
            let guard = storage.lock_events_writer().unwrap();
            guard
                .conn
                .execute(
                    "INSERT INTO events (project_id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd)
                     VALUES (1, X'0102030405060708090a0b0c0d0e0f10', 1, 1, 1000, 1, X'')",
                    [],
                )
                .unwrap();
        }

        storage.checkpoint_truncate_and_analyze().unwrap();

        let sizes = storage.db_file_sizes().unwrap();
        assert_eq!(
            sizes.core_wal_bytes, 0,
            "checkpoint_truncate_and_analyze must leave core.db-wal at 0 bytes, got {}",
            sizes.core_wal_bytes
        );
        assert_eq!(
            sizes.events_wal_bytes, 0,
            "checkpoint_truncate_and_analyze must leave events.db-wal at 0 bytes, got {}",
            sizes.events_wal_bytes
        );

        // Verify ANALYZE actually populated sqlite_stat1 on both DBs.
        let (core_stat1, events_stat1): (i64, i64) = storage
            .with_reader(|conn| {
                let c: i64 =
                    conn.query_row("SELECT COUNT(*) FROM main.sqlite_stat1", [], |r| r.get(0))?;
                let e: i64 =
                    conn.query_row("SELECT COUNT(*) FROM events_db.sqlite_stat1", [], |r| {
                        r.get(0)
                    })?;
                Ok((c, e))
            })
            .unwrap();
        assert!(core_stat1 > 0, "main.sqlite_stat1 must be populated");
        assert!(events_stat1 > 0, "events_db.sqlite_stat1 must be populated");
    }

    #[test]
    fn with_cross_db_reader_snapshot_pins_events_db_before_main_and_releases_marks() {
        let dir = TempDir::new().unwrap();
        let mut cfg = StorageConfig::new(dir.path());
        cfg.reader_pool_size = 1;
        let storage = Storage::open(cfg).unwrap();

        // 1. Verify via VDBE EXPLAIN that `SELECT 1 FROM events_db.sqlite_master LIMIT 1`
        //    emits OP_Transaction ONLY for db index 2 (`events_db`), NOT db index 0 (`main`)!
        storage
            .with_reader(|conn| {
                let mut stmt =
                    conn.prepare("EXPLAIN SELECT 1 FROM events_db.sqlite_master LIMIT 1")?;
                let tx_dbs: Vec<i64> = stmt
                    .query_map([], |r| {
                        let opcode: String = r.get(1)?;
                        let p1: i64 = r.get(2)?;
                        Ok((opcode, p1))
                    })?
                    .filter_map(|res| match res {
                        Ok((op, p1)) if op == "Transaction" => Some(Ok(p1)),
                        Ok(_) => None,
                        Err(e) => Some(Err(e)),
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                assert_eq!(
                    tx_dbs,
                    vec![2],
                    "events_db pin must open Transaction ONLY on events_db (db=2), got {tx_dbs:?}"
                );
                Ok(())
            })
            .unwrap();

        // 2. Inside with_cross_db_reader_snapshot, BOTH WAL snapshots are already pinned before
        //    any user statement runs, AND `cross_db_commit_lock.read()` has already been released
        //    so concurrent writers are never blocked during query execution.
        let (seen_projects, seen_events) = storage
            .with_cross_db_reader_snapshot(|conn| {
                assert!(
                    storage.inner.cross_db_commit_lock.try_write().is_ok(),
                    "cross_db_commit_lock read guard MUST be dropped before invoking snapshot closure"
                );
                // Commit to BOTH core.db and events.db while snapshot is open.
                storage.with_core_writer(|w| {
                    w.execute(
                        "INSERT INTO projects (name, slug, created_at_ms, updated_at_ms)
                         VALUES ('AfterPin', 'after-pin', 1000, 1000)",
                        [],
                    )?;
                    Ok(())
                })?;
                {
                    let guard = storage.lock_events_writer()?;
                    guard.conn.execute(
                        "INSERT INTO events (project_id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd)
                         VALUES (1, X'0102030405060708090a0b0c0d0e0f11', 1, 1, 1000, 1, X'')",
                        [],
                    )?;
                }

                // Neither post-pin commit may be visible inside the pinned snapshot!
                let p: i64 = conn.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))?;
                let e: i64 =
                    conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?;
                Ok((p, e))
            })
            .unwrap();
        assert_eq!(
            (seen_projects, seen_events),
            (0, 0),
            "both main and events_db snapshots must be pinned before closure executes"
        );

        // 3. Verify read marks are released on both DBs after return (checkpoint succeeds with busy == 0).
        storage.checkpoint_truncate_and_analyze().unwrap();
        let sizes = storage.db_file_sizes().unwrap();
        assert_eq!(sizes.core_wal_bytes, 0);
        assert_eq!(sizes.events_wal_bytes, 0);
    }

    #[test]
    fn collect_person_id_family_handles_empty_fanin_transitive_chains_cycles_and_v1_upgrade() {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();

        // 1. Empty project: has_merges() == false, returns [canonical_id] (+ distinct extra_raw_pid)
        storage
            .with_reader_snapshot(|conn| {
                let resolver = PersonMergeResolver::new(conn, 1)?;
                assert!(!resolver.has_merges());
                assert_eq!(
                    collect_person_id_family(conn, 1, 10, None, resolver.has_merges())?,
                    vec![10]
                );
                assert_eq!(
                    collect_person_id_family(conn, 1, 10, Some(10), resolver.has_merges())?,
                    vec![10]
                );
                assert_eq!(
                    collect_person_id_family(conn, 1, 10, Some(9), resolver.has_merges())?,
                    vec![10, 9]
                );
                Ok(())
            })
            .unwrap();

        // 2. Populate multi-alias fan-in (1 -> 10, 2 -> 10), transitive unflattened chain (3 -> 2 -> 10, 4 -> 3),
        //    a self-loop (50 -> 50), a 2-cycle (60 -> 61 -> 60), and another project (project_id=2: 99 -> 10).
        storage
            .with_core_writer(|conn| {
                conn.execute_batch(
                    "INSERT INTO person_merges (project_id, old_person_id, new_person_id, merged_at_ms) VALUES
                        (1, 1, 10, 1000),
                        (1, 2, 10, 1001),
                        (1, 3, 2, 1002),
                        (1, 4, 3, 1003),
                        (1, 50, 50, 1004),
                        (1, 60, 61, 1005),
                        (1, 61, 60, 1006),
                        (2, 99, 10, 1007);",
                )?;
                Ok(())
            })
            .unwrap();

        storage
            .with_reader_snapshot(|conn| {
                let resolver = PersonMergeResolver::new(conn, 1)?;
                assert!(resolver.has_merges());

                // Unmerged user in a project with merges: returns [77] only
                assert_eq!(
                    collect_person_id_family(conn, 1, 77, None, resolver.has_merges())?,
                    vec![77]
                );

                // Fan-in + transitive chain (and project_id=2's row 99 MUST NOT leak into project 1!)
                let mut fam =
                    collect_person_id_family(conn, 1, 10, Some(1), resolver.has_merges())?;
                fam.sort_unstable();
                assert_eq!(fam, vec![1, 2, 3, 4, 10]);

                // Cycle-safe: self-loop & 2-cycle terminate with deduplicated sets
                let mut self_loop =
                    collect_person_id_family(conn, 1, 50, None, resolver.has_merges())?;
                self_loop.sort_unstable();
                assert_eq!(self_loop, vec![50]);

                let mut two_cycle =
                    collect_person_id_family(conn, 1, 60, None, resolver.has_merges())?;
                two_cycle.sort_unstable();
                assert_eq!(two_cycle, vec![60, 61]);
                Ok(())
            })
            .unwrap();

        // 3. Verify idempotent upgrade of a pre-existing v1 core.db missing idx_person_merges_proj_new
        storage
            .with_core_writer(|conn| {
                conn.execute_batch("DROP INDEX idx_person_merges_proj_new;")?;
                Ok(())
            })
            .unwrap();
        drop(storage);

        let reopened = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let idx_exists: i64 = reopened
            .with_reader(|conn| {
                let c: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                     WHERE type = 'index' AND name = 'idx_person_merges_proj_new'",
                    [],
                    |r| r.get(0),
                )?;
                Ok(c)
            })
            .unwrap();
        assert_eq!(
            idx_exists, 1,
            "re-opening a pre-existing v1 core.db must idempotently recreate idx_person_merges_proj_new"
        );
    }
}
