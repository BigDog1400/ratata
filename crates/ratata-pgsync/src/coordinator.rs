//! High-level [`PgSyncCoordinator`] with per-source concurrency locking, CRUD management,
//! scheduled due-source syncing, connection testing, and catalog discovery.

use crate::client::{PgClientConfig, PgReadOnlyClient};
use crate::crypto::{
    parse_and_redact_dsn, EncryptionKey, EncryptionKeySource, SanitizedPgMeta, SecretDsn,
};
use crate::error::PgSyncError;
use crate::ident::{
    is_safe_sqlite_warehouse_table, make_sqlite_table_name, make_staging_table_name,
    validate_config_pg_ident, validate_source_name,
};
use crate::models::{
    CreateSourceRequest, PgRelationType, PgTableSchema, SourceSyncReport, TableSyncConfig,
    TableSyncMode, TableSyncResult, UpdateSourceRequest, WarehouseSourceView,
};
use crate::sync::{
    discover_schema, discover_schema_in_tx, lock_sqlite_table_owned, resolve_target_sqlite_table,
    run_blocking, schema_exists_in_tx, sync_table, try_lock_sqlite_table, TableLockGuard,
};
use chrono::{DateTime, Utc};
use ratata_core::ProjectId;
use ratata_storage::{
    CreateWarehouseSourceInput, Storage, SyncedWarehouseTableInfo, UpdateWarehouseSourceInput,
    WarehouseSyncRunRecord,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

type SourceLockMap = Arc<StdMutex<HashMap<i64, Arc<AsyncMutex<()>>>>>;

struct SourceLockGuard {
    locks: SourceLockMap,
    source_id: i64,
    permit: Option<OwnedMutexGuard<()>>,
}

impl Drop for SourceLockGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = self.locks.lock() {
            drop(self.permit.take());
            if let Some(arc) = map.get(&self.source_id) {
                if Arc::strong_count(arc) == 1 {
                    map.remove(&self.source_id);
                }
            }
        } else {
            drop(self.permit.take());
        }
    }
}

/// Thread-safe coordinator for managing and syncing external read-only PostgreSQL warehouse sources.
///
/// Enforces per-`source_id` concurrency locking (`PgSyncError::SyncInProgress` -> HTTP `409 Conflict`)
/// paired with per-`(core_db_path, sqlite_table)` locking so overlapping manual/scheduled syncs or
/// deletes can never race on `__staging` tables or corrupt another source's live table.
#[derive(Clone)]
pub struct PgSyncCoordinator {
    storage: Storage,
    encryption_key: Arc<EncryptionKey>,
    client_config: PgClientConfig,
    source_locks: SourceLockMap,
}

impl fmt::Debug for PgSyncCoordinator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PgSyncCoordinator")
            .field("encryption_key", &self.encryption_key)
            .field("client_config", &self.client_config)
            .finish()
    }
}

impl PgSyncCoordinator {
    /// Creates a new [`PgSyncCoordinator`] using default external PG timeouts.
    pub fn new(storage: Storage, encryption_key: EncryptionKey) -> Self {
        Self::with_client_config(storage, encryption_key, PgClientConfig::default())
    }

    /// Creates a new [`PgSyncCoordinator`] with explicit [`PgClientConfig`] timeouts.
    pub fn with_client_config(
        storage: Storage,
        encryption_key: EncryptionKey,
        client_config: PgClientConfig,
    ) -> Self {
        Self {
            storage,
            encryption_key: Arc::new(encryption_key),
            client_config,
            source_locks: Arc::new(StdMutex::new(HashMap::new())),
        }
    }

    /// Returns whether the coordinator's encryption key was configured or generated ephemerally.
    pub fn encryption_key_source(&self) -> EncryptionKeySource {
        self.encryption_key.source()
    }

    /// Returns the configured external PostgreSQL client timeouts.
    pub fn client_config(&self) -> PgClientConfig {
        self.client_config
    }

    /// Validates, encrypts, and creates a new external PostgreSQL warehouse source.
    pub async fn create_source(
        &self,
        project_id: ProjectId,
        req: CreateSourceRequest,
    ) -> Result<WarehouseSourceView, PgSyncError> {
        validate_source_name(&req.name)?;
        validate_config_pg_ident(&req.schema_name, "schema")?;
        if req.sync_interval_secs < 0 {
            return Err(PgSyncError::InvalidConfig(
                "sync_interval_secs must be >= 0".to_owned(),
            ));
        }
        validate_tables_config(&req.schema_name, &req.tables)?;

        let meta = parse_and_redact_dsn(&req.dsn)?;
        let dsn_encrypted = self.encryption_key.encrypt_dsn(project_id, &req.dsn)?;
        let tables_config_json = serde_json::to_string(&req.tables)?;

        let input = CreateWarehouseSourceInput {
            name: req.name,
            host: meta.host,
            port: meta.port,
            database_name: meta.database_name,
            username: meta.username,
            ssl_mode: meta.ssl_mode,
            dsn_encrypted,
            schema_name: req.schema_name,
            tables_config_json,
            sync_interval_secs: req.sync_interval_secs,
            enabled: req.enabled,
        };

        let storage = self.storage.clone();
        let now = Utc::now();
        let stored = run_blocking(move || {
            storage
                .create_warehouse_source(project_id, &input, now)
                .map_err(PgSyncError::from)
        })
        .await?;

        WarehouseSourceView::from_storage(stored)
    }

    /// Partially updates an existing warehouse source (re-encrypting with a fresh nonce if DSN
    /// changes, always validating the effective table list against the effective `schema_name`,
    /// and resetting incremental watermarks if the DSN target database changes).
    pub async fn update_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
        req: UpdateSourceRequest,
    ) -> Result<WarehouseSourceView, PgSyncError> {
        if let Some(interval) = req.sync_interval_secs {
            if interval < 0 {
                return Err(PgSyncError::InvalidConfig(
                    "sync_interval_secs must be >= 0".to_owned(),
                ));
            }
        }
        if let Some(ref schema) = req.schema_name {
            validate_config_pg_ident(schema, "schema")?;
        }
        if let Some(ref tables) = req.tables {
            validate_table_configs_identifiers(tables)?;
        }

        // Verify `(project_id, source_id)` exists BEFORE allocating/acquiring `source_locks`
        // to eliminate cross-project existence/sync-status side channels and bogus-ID map bloat.
        if !self.source_exists(project_id, source_id).await? {
            return Err(PgSyncError::NotFound(format!(
                "warehouse source {source_id} not found"
            )));
        }

        let _guard = self.try_lock_source(source_id)?;

        // Re-load existing source under lock (closes TOCTOU with concurrent delete).
        let existing = {
            let storage = self.storage.clone();
            run_blocking(move || {
                storage
                    .get_warehouse_source(project_id, source_id)
                    .map_err(PgSyncError::from)
            })
            .await?
            .ok_or_else(|| {
                PgSyncError::NotFound(format!("warehouse source {source_id} not found"))
            })?
        };

        let existing_tables: Vec<TableSyncConfig> =
            if existing.source.tables_config_json.trim().is_empty() {
                Vec::new()
            } else {
                serde_json::from_str(&existing.source.tables_config_json)?
            };
        let effective_schema = req
            .schema_name
            .as_deref()
            .unwrap_or(&existing.source.schema_name);
        let effective_tables = req.tables.as_deref().unwrap_or(&existing_tables);
        validate_tables_config(effective_schema, effective_tables)?;

        let mut update = UpdateWarehouseSourceInput {
            schema_name: req.schema_name,
            tables_config_json: req.tables.as_ref().map(serde_json::to_string).transpose()?,
            sync_interval_secs: req.sync_interval_secs,
            enabled: req.enabled,
            ..UpdateWarehouseSourceInput::default()
        };

        let mut target_db_changed = false;
        if let Some(ref dsn) = req.dsn {
            let meta = parse_and_redact_dsn(dsn)?;
            let dsn_encrypted = self.encryption_key.encrypt_dsn(project_id, dsn)?;
            target_db_changed = meta.host != existing.source.host
                || meta.port != existing.source.port
                || meta.database_name != existing.source.database_name;
            update.host = Some(meta.host);
            update.port = Some(meta.port);
            update.database_name = Some(meta.database_name);
            update.username = Some(meta.username);
            update.ssl_mode = Some(meta.ssl_mode);
            update.dsn_encrypted = Some(dsn_encrypted);
        }

        let storage = self.storage.clone();
        let now = Utc::now();
        let updated = run_blocking(move || {
            let updated = storage
                .update_warehouse_source(project_id, source_id, &update, now)
                .map_err(PgSyncError::from)?;
            if target_db_changed {
                storage.with_core_writer(|conn| {
                    conn.execute(
                        "UPDATE warehouse_table_sync_state
                         SET last_cursor_value = NULL
                         WHERE project_id = ?1 AND source_id = ?2",
                        params![project_id, source_id],
                    )?;
                    Ok(())
                })?;
            }
            Ok(updated)
        })
        .await?;

        WarehouseSourceView::from_storage(updated)
    }

    /// Deletes a warehouse source (blocking deletion while a sync is active), drops its
    /// exclusively-owned `wh_*` tables if `drop_tables == true`, and cleans up any stray
    /// `__staging` tables not owned or actively locked by any other source.
    pub async fn delete_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
        drop_tables: bool,
    ) -> Result<bool, PgSyncError> {
        // Pre-check ownership before acquiring `source_locks` (prevents cross-project 409 leak).
        if !self.source_exists(project_id, source_id).await? {
            return Ok(false);
        }

        let _source_guard = self.try_lock_source(source_id)?;

        // Re-load source record & its persisted table state under lock (closes TOCTOU).
        let (existing_opt, state_tables) = {
            let storage = self.storage.clone();
            run_blocking(move || {
                let existing = storage.get_warehouse_source(project_id, source_id)?;
                if existing.is_none() {
                    return Ok((None, Vec::new()));
                }
                let tables: Vec<String> = storage.with_reader(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT DISTINCT sqlite_table FROM warehouse_table_sync_state
                         WHERE project_id = ?1 AND source_id = ?2",
                    )?;
                    let rows = stmt
                        .query_map(params![project_id, source_id], |r| r.get(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })?;
                Ok((existing, tables))
            })
            .await?
        };

        let Some(existing_rec) = existing_opt else {
            return Ok(false);
        };

        // Deduplicate and sort `state_tables` so `delete_source` acquires blocking table locks in
        // strict global sorted order and NEVER silently skips `DROP TABLE` on its exclusively
        // owned tables due to a transient lock held by a colliding sync attempt!
        let state_table_set: HashSet<String> = state_tables.into_iter().collect();
        let mut sorted_state_tables: Vec<String> = state_table_set.iter().cloned().collect();
        sorted_state_tables.sort();

        // Also derive candidate-only `sqlite_table` names from `tables_config_json` (not in
        // `state_tables`) so crashed first-sync `__staging` tables are cleaned up without
        // interfering with another source's active sync.
        let mut candidate_only_set: HashSet<String> = HashSet::new();
        if !existing_rec.source.tables_config_json.trim().is_empty() {
            if let Ok(cfgs) = serde_json::from_str::<Vec<TableSyncConfig>>(
                &existing_rec.source.tables_config_json,
            ) {
                for cfg in cfgs {
                    let pg_schema = cfg
                        .schema
                        .as_deref()
                        .unwrap_or(&existing_rec.source.schema_name);
                    if let Ok(tbl) = make_sqlite_table_name(
                        &existing_rec.source.name,
                        &existing_rec.source.schema_name,
                        pg_schema,
                        &cfg.table,
                    ) {
                        if !state_table_set.contains(&tbl) {
                            candidate_only_set.insert(tbl);
                        }
                    }
                }
            }
        }
        let mut sorted_candidate_only: Vec<String> = candidate_only_set.into_iter().collect();
        sorted_candidate_only.sort();

        // Strict acyclic lock order:
        // 1. `source_lock` (already held via `_source_guard`)
        // 2. Blocking `lock_sqlite_table_owned` on `sorted_state_tables` in global sorted order
        //    (deadlock-free because `sync_table` never blocks on any table lock)
        // 3. Non-blocking `try_lock_sqlite_table` on `sorted_candidate_only` (crashed first-sync staging)
        let mut table_guards: Vec<TableLockGuard> =
            Vec::with_capacity(sorted_state_tables.len() + sorted_candidate_only.len());
        let mut locked_tables: Vec<String> =
            Vec::with_capacity(sorted_state_tables.len() + sorted_candidate_only.len());

        for tbl in &sorted_state_tables {
            let guard = lock_sqlite_table_owned(&self.storage, tbl).await?;
            table_guards.push(guard);
            locked_tables.push(tbl.clone());
        }
        for tbl in &sorted_candidate_only {
            if let Ok(guard) = try_lock_sqlite_table(&self.storage, tbl) {
                table_guards.push(guard);
                locked_tables.push(tbl.clone());
            }
        }

        let storage = self.storage.clone();
        let deleted = run_blocking(move || {
            // Defense-in-depth guard: while holding exclusive table locks for all
            // `sorted_state_tables`, ONLY strip a state row for `source_id` if another `source_id`
            // ALSO owns `sqlite_table` in `warehouse_table_sync_state`, guaranteeing:
            // - `delete_warehouse_source` NEVER drops another source's live table, AND
            // - `delete_warehouse_source(..., drop_tables=true)` ALWAYS drops `source_id`'s
            //   exclusively owned live tables with zero orphaned-table leaks!
            let staging_cleanup_targets: Vec<String> = storage.with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                for tbl in &sorted_state_tables {
                    let other_owner: Option<i64> = tx
                        .query_row(
                            "SELECT 1 FROM warehouse_table_sync_state
                             WHERE sqlite_table = ?1 AND source_id != ?2
                             LIMIT 1",
                            params![tbl.as_str(), source_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if other_owner.is_some() {
                        tx.execute(
                            "DELETE FROM warehouse_table_sync_state
                             WHERE project_id = ?1 AND source_id = ?2 AND sqlite_table = ?3",
                            params![project_id, source_id, tbl.as_str()],
                        )?;
                    }
                }

                let mut safe_staging_targets = Vec::new();
                for tbl in &locked_tables {
                    let other_owner: Option<i64> = tx
                        .query_row(
                            "SELECT 1 FROM warehouse_table_sync_state
                             WHERE sqlite_table = ?1 AND source_id != ?2
                             LIMIT 1",
                            params![tbl.as_str(), source_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if other_owner.is_none() {
                        safe_staging_targets.push(tbl.clone());
                    }
                }
                tx.commit()?;
                Ok(safe_staging_targets)
            })?;

            let deleted = storage.delete_warehouse_source(project_id, source_id, drop_tables)?;
            if deleted && !staging_cleanup_targets.is_empty() {
                storage.with_core_writer(|conn| {
                    for tbl in &staging_cleanup_targets {
                        if let Ok(staging) = make_staging_table_name(tbl) {
                            if is_safe_sqlite_warehouse_table(&staging) {
                                conn.execute(&format!("DROP TABLE IF EXISTS \"{staging}\""), [])?;
                            }
                        }
                    }
                    Ok(())
                })?;
            }
            Ok(deleted)
        })
        .await?;

        drop(table_guards);
        Ok(deleted)
    }

    /// Lists all sanitized warehouse sources configured for `project_id`.
    pub async fn list_sources(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<WarehouseSourceView>, PgSyncError> {
        let storage = self.storage.clone();
        let raw = run_blocking(move || {
            storage
                .list_warehouse_sources(project_id)
                .map_err(PgSyncError::from)
        })
        .await?;

        raw.into_iter()
            .map(WarehouseSourceView::from_storage)
            .collect()
    }

    /// Retrieves a single sanitized warehouse source for `project_id`.
    pub async fn get_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
    ) -> Result<Option<WarehouseSourceView>, PgSyncError> {
        let storage = self.storage.clone();
        let raw = run_blocking(move || {
            storage
                .get_warehouse_source(project_id, source_id)
                .map_err(PgSyncError::from)
        })
        .await?;

        raw.map(|rec| WarehouseSourceView::from_storage(rec.source))
            .transpose()
    }

    /// Lists all synced warehouse tables (`wh_*`) for `project_id`.
    pub async fn list_tables(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<SyncedWarehouseTableInfo>, PgSyncError> {
        let storage = self.storage.clone();
        run_blocking(move || {
            storage
                .list_synced_warehouse_tables(project_id)
                .map_err(PgSyncError::from)
        })
        .await
    }

    /// Lists recent sync audit runs for `(project_id, source_id)`.
    ///
    /// Verifies that `source_id` belongs to `project_id`, returning [`PgSyncError::NotFound`]
    /// otherwise.
    pub async fn list_sync_runs(
        &self,
        project_id: ProjectId,
        source_id: i64,
        limit: usize,
    ) -> Result<Vec<WarehouseSyncRunRecord>, PgSyncError> {
        let storage = self.storage.clone();
        run_blocking(move || {
            if storage
                .get_warehouse_source(project_id, source_id)?
                .is_none()
            {
                return Err(PgSyncError::NotFound(format!(
                    "warehouse source {source_id} not found"
                )));
            }
            storage
                .list_warehouse_sync_runs(source_id, limit)
                .map_err(PgSyncError::from)
        })
        .await
    }

    /// Tests external PostgreSQL connectivity strictly inside `BEGIN READ ONLY` and returns
    /// sanitized non-secret metadata.
    pub async fn test_connection(&self, dsn: &SecretDsn) -> Result<SanitizedPgMeta, PgSyncError> {
        let mut client = PgReadOnlyClient::connect(dsn, self.client_config).await?;
        let meta = client.meta().clone();
        let ping_res = client.ping().await;
        client.close().await;
        ping_res?;
        Ok(meta)
    }

    /// Discovers all tables, partitioned tables, views, and materialized views in `schema_name`.
    pub async fn discover_tables(
        &self,
        dsn: &SecretDsn,
        schema_name: &str,
    ) -> Result<Vec<PgTableSchema>, PgSyncError> {
        validate_config_pg_ident(schema_name, "schema")?;
        let mut client = PgReadOnlyClient::connect(dsn, self.client_config).await?;
        let res = discover_schema(&mut client, schema_name).await;
        client.close().await;
        res
    }

    /// Synchronizes all configured (or auto-discovered) relations for `(project_id, source_id)`.
    ///
    /// Verifies `(project_id, source_id)` exists before acquiring the per-`source_id` lock via
    /// `try_lock_owned()`; returns [`PgSyncError::SyncInProgress`] immediately if a sync is
    /// already running for `source_id`.
    pub async fn sync_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
    ) -> Result<SourceSyncReport, PgSyncError> {
        // Pre-check ownership before acquiring `source_locks` (prevents cross-project 409 leak).
        if !self.source_exists(project_id, source_id).await? {
            return Err(PgSyncError::NotFound(format!(
                "warehouse source {source_id} not found"
            )));
        }

        let _guard = self.try_lock_source(source_id)?;

        let started = Instant::now();
        let rec = {
            let storage = self.storage.clone();
            run_blocking(move || {
                storage
                    .get_warehouse_source(project_id, source_id)
                    .map_err(PgSyncError::from)
            })
            .await?
            .ok_or_else(|| {
                PgSyncError::NotFound(format!("warehouse source {source_id} not found"))
            })?
        };

        let secret_dsn = match self
            .encryption_key
            .decrypt_dsn(project_id, &rec.dsn_encrypted)
        {
            Ok(dsn) => dsn,
            Err(err) => {
                let msg = err.sanitized_message();
                self.record_source_status(source_id, "error", Some(&msg))
                    .await;
                return Err(err);
            }
        };

        let configured_tables: Vec<TableSyncConfig> =
            if rec.source.tables_config_json.trim().is_empty() {
                Vec::new()
            } else {
                serde_json::from_str(&rec.source.tables_config_json)?
            };

        let mut client = match PgReadOnlyClient::connect(&secret_dsn, self.client_config).await {
            Ok(c) => c,
            Err(err) => {
                let msg = err.sanitized_message();
                self.record_source_status(source_id, "error", Some(&msg))
                    .await;
                return Err(err);
            }
        };

        // Drop decrypted secret DSN from memory as soon as connection is established.
        drop(secret_dsn);

        let sync_res = self
            .sync_connected_source(&mut client, &rec.source, &configured_tables, started)
            .await;

        client.close().await;

        match sync_res {
            Ok(report) => {
                let first_error = report.tables.iter().find_map(|t| t.error.as_deref());
                self.record_source_status(source_id, &report.status, first_error)
                    .await;
                Ok(report)
            }
            Err(err) => {
                let msg = err.sanitized_message();
                self.record_source_status(source_id, "error", Some(&msg))
                    .await;
                Err(err)
            }
        }
    }

    /// Synchronizes all enabled warehouse sources whose `sync_interval_secs > 0` and are due as of `now`.
    ///
    /// Runs sequentially to keep peak memory strictly bounded within the 256 MB server budget, and
    /// skips sources that are already syncing without aborting the rest of the sweep.
    pub async fn sync_due_sources(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<Result<SourceSyncReport, (i64, PgSyncError)>>, PgSyncError> {
        let storage = self.storage.clone();
        let enabled = run_blocking(move || {
            storage
                .list_enabled_warehouse_sources()
                .map_err(PgSyncError::from)
        })
        .await?;

        let mut outcomes = Vec::new();
        for rec in enabled {
            let src = &rec.source;
            if src.sync_interval_secs <= 0 {
                continue;
            }
            let is_due = match src.last_synced_at {
                None => true,
                Some(last) => (now - last).num_seconds() >= src.sync_interval_secs,
            };
            if !is_due {
                continue;
            }

            match self.sync_source(src.project_id, src.id).await {
                Ok(report) => outcomes.push(Ok(report)),
                Err(PgSyncError::SyncInProgress { .. }) => {
                    tracing::debug!(source_id = src.id, "skipping due source already syncing");
                }
                Err(err) => outcomes.push(Err((src.id, err))),
            }
        }
        Ok(outcomes)
    }

    async fn sync_connected_source(
        &self,
        client: &mut PgReadOnlyClient,
        source: &ratata_storage::SanitizedWarehouseSource,
        configured_tables: &[TableSyncConfig],
        started: Instant,
    ) -> Result<SourceSyncReport, PgSyncError> {
        // Validate and collect all referenced PostgreSQL schemas for one read-only catalog snapshot.
        let mut schemas_to_discover: Vec<String> = Vec::new();
        if configured_tables.is_empty() {
            validate_config_pg_ident(&source.schema_name, "schema")?;
            schemas_to_discover.push(source.schema_name.clone());
        } else {
            for cfg in configured_tables {
                let s = cfg.schema.as_deref().unwrap_or(&source.schema_name);
                validate_config_pg_ident(s, "schema")?;
                validate_config_pg_ident(&cfg.table, "table")?;
                if let Some(ref cursor) = cfg.cursor_column {
                    validate_config_pg_ident(cursor, "cursor_column")?;
                }
                for pk in &cfg.primary_key {
                    validate_config_pg_ident(pk, "primary_key column")?;
                }
                if !schemas_to_discover.iter().any(|existing| existing == s) {
                    schemas_to_discover.push(s.to_owned());
                }
            }
        }

        let (existing_schemas, catalog_map): (
            HashSet<String>,
            HashMap<(String, String), PgTableSchema>,
        ) = {
            let schemas_owned = schemas_to_discover.clone();
            client
                .with_readonly_tx(move |tx| {
                    Box::pin(async move {
                        let mut existing = HashSet::with_capacity(schemas_owned.len());
                        let mut map = HashMap::new();
                        for schema_name in &schemas_owned {
                            if schema_exists_in_tx(tx, schema_name).await? {
                                existing.insert(schema_name.clone());
                                let discovered = discover_schema_in_tx(tx, schema_name).await?;
                                for tbl in discovered {
                                    map.insert((tbl.schema.clone(), tbl.name.clone()), tbl);
                                }
                            }
                        }
                        Ok((existing, map))
                    })
                })
                .await?
        };

        // In auto-discover mode (`tables` empty), fail cleanly if the configured `schema_name`
        // does not exist in PostgreSQL instead of silently succeeding with 0 tables.
        if configured_tables.is_empty() && !existing_schemas.contains(&source.schema_name) {
            return Err(PgSyncError::InvalidConfig(format!(
                "schema '{}' not found in PostgreSQL pg_catalog",
                source.schema_name
            )));
        }

        // Resolve the ordered worklist of (TableSyncConfig, discovered PgTableSchema).
        let worklist: Vec<TableSyncConfig> = if configured_tables.is_empty() {
            let mut auto_tables: Vec<String> = catalog_map
                .keys()
                .filter(|(s, _)| s == &source.schema_name)
                .map(|(_, t)| t.clone())
                .collect();
            auto_tables.sort();
            auto_tables.into_iter().map(TableSyncConfig::full).collect()
        } else {
            configured_tables.to_vec()
        };

        let mut results = Vec::with_capacity(worklist.len());
        let mut ok_count = 0usize;
        let mut err_count = 0usize;

        for plan in &worklist {
            let schema_name = plan
                .schema
                .as_deref()
                .unwrap_or(&source.schema_name)
                .to_owned();
            let key = (schema_name.clone(), plan.table.clone());

            let Some(discovered) = catalog_map.get(&key) else {
                err_count += 1;
                let msg = if existing_schemas.contains(&schema_name) {
                    format!(
                        "relation '{schema_name}.{}' not found in PostgreSQL pg_catalog",
                        plan.table
                    )
                } else {
                    format!(
                        "schema '{schema_name}' (for relation '{schema_name}.{}') not found in PostgreSQL pg_catalog",
                        plan.table
                    )
                };
                results.push(TableSyncResult {
                    pg_schema: schema_name,
                    pg_table: plan.table.clone(),
                    sqlite_table: String::new(),
                    relation_type: PgRelationType::Table,
                    sync_mode: plan.sync_mode,
                    rows_synced: 0,
                    total_rows: 0,
                    last_cursor_value: None,
                    status: "error".to_owned(),
                    error: Some(msg),
                });
                continue;
            };

            match sync_table(&self.storage, client, source, plan, discovered).await {
                Ok(tbl_res) => {
                    ok_count += 1;
                    results.push(tbl_res);
                }
                Err(err) => {
                    err_count += 1;
                    let sqlite_table = match &err {
                        PgSyncError::TableNameCollision { sqlite_table } => sqlite_table.clone(),
                        _ => resolve_target_sqlite_table(
                            &self.storage,
                            source,
                            &discovered.schema,
                            &discovered.name,
                        )
                        .await
                        .unwrap_or_else(|_| {
                            make_sqlite_table_name(
                                &source.name,
                                &source.schema_name,
                                &discovered.schema,
                                &discovered.name,
                            )
                            .unwrap_or_default()
                        }),
                    };
                    results.push(TableSyncResult {
                        pg_schema: discovered.schema.clone(),
                        pg_table: discovered.name.clone(),
                        sqlite_table,
                        relation_type: discovered.relation_type,
                        sync_mode: plan.sync_mode,
                        rows_synced: 0,
                        total_rows: 0,
                        last_cursor_value: None,
                        status: "error".to_owned(),
                        error: Some(err.sanitized_message()),
                    });
                }
            }
        }

        let status = if err_count == 0 {
            "ok"
        } else if ok_count == 0 {
            "error"
        } else {
            "partial"
        }
        .to_owned();

        let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);

        Ok(SourceSyncReport {
            source_id: source.id,
            source_name: source.name.clone(),
            status,
            elapsed_ms,
            tables: results,
        })
    }

    async fn source_exists(
        &self,
        project_id: ProjectId,
        source_id: i64,
    ) -> Result<bool, PgSyncError> {
        let storage = self.storage.clone();
        run_blocking(move || {
            storage
                .get_warehouse_source(project_id, source_id)
                .map(|opt| opt.is_some())
                .map_err(PgSyncError::from)
        })
        .await
    }

    async fn record_source_status(&self, source_id: i64, status: &str, error: Option<&str>) {
        let storage = self.storage.clone();
        let status_owned = status.to_owned();
        let error_owned = error.map(ToOwned::to_owned);
        let now = Utc::now();
        if let Err(err) = run_blocking(move || {
            storage
                .update_warehouse_source_sync_status(
                    source_id,
                    &status_owned,
                    error_owned.as_deref(),
                    now,
                )
                .map_err(PgSyncError::from)
        })
        .await
        {
            tracing::warn!(
                source_id,
                error = %err,
                "failed to update warehouse_sources sync status"
            );
        }
    }

    fn try_lock_source(&self, source_id: i64) -> Result<SourceLockGuard, PgSyncError> {
        let mut map = self
            .source_locks
            .lock()
            .map_err(|_| PgSyncError::Internal("source_locks mutex poisoned".to_owned()))?;
        let arc = map
            .entry(source_id)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone();
        match arc.try_lock_owned() {
            Ok(permit) => Ok(SourceLockGuard {
                locks: self.source_locks.clone(),
                source_id,
                permit: Some(permit),
            }),
            Err(_) => {
                if let Some(existing) = map.get(&source_id) {
                    if Arc::strong_count(existing) == 1 {
                        map.remove(&source_id);
                    }
                }
                Err(PgSyncError::SyncInProgress { source_id })
            }
        }
    }
}

fn validate_table_configs_identifiers(tables: &[TableSyncConfig]) -> Result<(), PgSyncError> {
    for cfg in tables {
        if let Some(ref schema) = cfg.schema {
            validate_config_pg_ident(schema, "schema")?;
        }
        validate_config_pg_ident(&cfg.table, "table")?;
        if let Some(ref cursor) = cfg.cursor_column {
            validate_config_pg_ident(cursor, "cursor_column")?;
        }
        for pk in &cfg.primary_key {
            validate_config_pg_ident(pk, "primary_key column")?;
        }
    }
    Ok(())
}

fn validate_tables_config(
    default_schema: &str,
    tables: &[TableSyncConfig],
) -> Result<(), PgSyncError> {
    validate_config_pg_ident(default_schema, "schema")?;
    validate_table_configs_identifiers(tables)?;

    let mut seen_relations: HashSet<(&str, &str)> = HashSet::with_capacity(tables.len());
    for cfg in tables {
        let schema = cfg.schema.as_deref().unwrap_or(default_schema);
        if !seen_relations.insert((schema, cfg.table.as_str())) {
            return Err(PgSyncError::InvalidConfig(format!(
                "duplicate table configuration for '{schema}.{}'",
                cfg.table
            )));
        }

        if cfg.sync_mode == TableSyncMode::Incremental && cfg.cursor_column.is_none() {
            return Err(PgSyncError::InvalidConfig(format!(
                "incremental sync for '{schema}.{}' requires a cursor_column",
                cfg.table
            )));
        }

        let mut seen_pks: HashSet<&str> = HashSet::with_capacity(cfg.primary_key.len());
        for pk in &cfg.primary_key {
            if !seen_pks.insert(pk.as_str()) {
                return Err(PgSyncError::InvalidConfig(format!(
                    "duplicate primary_key column '{pk}' in '{schema}.{}'",
                    cfg.table
                )));
            }
        }
    }
    Ok(())
}
