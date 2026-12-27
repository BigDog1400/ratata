//! PostgreSQL `pg_catalog` discovery and bounded streaming `FETCH 1000` sync engine
//! supporting atomic staging-table swaps (full sync) and watermark + UPSERT incremental refresh.

use crate::client::{PgReadOnlyClient, ReadOnlyTx};
use crate::error::PgSyncError;
use crate::ident::{
    is_safe_sqlite_warehouse_table, make_schema_qualified_sqlite_table_name,
    make_sqlite_table_name, make_staging_table_name, quote_sqlite_ident,
    validate_columns_no_ci_duplicates, validate_config_pg_ident, MAX_SQLITE_TABLE_NAME_LEN,
    STAGING_TABLE_SUFFIX,
};
use crate::models::{
    PgColumnInfo, PgRelationType, PgTableSchema, SyncedColumnMeta, TableSyncConfig, TableSyncMode,
    TableSyncResult,
};
use crate::types::{
    build_pg_cursor_declare_sql, build_sqlite_create_table_sql, build_sqlite_insert_sql,
    build_sqlite_upsert_sql, extract_pg_row, map_pg_column, map_pg_type_with_array,
};
use chrono::{DateTime, Utc};
use ratata_storage::{SanitizedWarehouseSource, Storage, StorageError, WarehouseTableSyncState};
use rusqlite::types::Value as SqliteValue;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

/// Fixed streaming batch size fetched from PostgreSQL cursors (`FETCH 1000 FROM ratata_cur`).
pub const FETCH_BATCH_SIZE: usize = 1_000;

const FETCH_SQL: &str = "FETCH 1000 FROM ratata_cur";

type TableLockKey = (PathBuf, String);

static TABLE_LOCKS: OnceLock<StdMutex<HashMap<TableLockKey, Arc<AsyncMutex<()>>>>> =
    OnceLock::new();

fn table_locks_map() -> &'static StdMutex<HashMap<TableLockKey, Arc<AsyncMutex<()>>>> {
    TABLE_LOCKS.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn canonical_core_db_path(storage: &Storage) -> PathBuf {
    let path = storage.core_db_path();
    std::fs::canonicalize(&path).unwrap_or(path)
}

/// RAII lock guard for `(core_db_path, sqlite_table)` that automatically prunes idle entries
/// from the registry on `Drop` so memory remains strictly bounded with zero leaks.
pub(crate) struct TableLockGuard {
    key: TableLockKey,
    permit: Option<OwnedMutexGuard<()>>,
}

impl Drop for TableLockGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = table_locks_map().lock() {
            if let Some(permit) = self.permit.take() {
                let is_same_entry = map
                    .get(&self.key)
                    .is_some_and(|entry| Arc::ptr_eq(entry, OwnedMutexGuard::mutex(&permit)));
                drop(permit);
                if is_same_entry {
                    if let Some(entry) = map.get(&self.key) {
                        if Arc::strong_count(entry) == 1 {
                            map.remove(&self.key);
                        }
                    }
                }
            }
        } else {
            drop(self.permit.take());
        }
    }
}

/// Ensures an entry inserted/cloned for an async blocking waiter is pruned cleanly even if the
/// awaiting future is cancelled/dropped before acquiring the mutex permit.
struct WaiterCleanupGuard {
    key: TableLockKey,
    arc: Option<Arc<AsyncMutex<()>>>,
}

impl Drop for WaiterCleanupGuard {
    fn drop(&mut self) {
        if let Some(arc) = self.arc.take() {
            if let Ok(mut map) = table_locks_map().lock() {
                let is_same_entry = map
                    .get(&self.key)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &arc));
                drop(arc);
                if is_same_entry {
                    if let Some(entry) = map.get(&self.key) {
                        if Arc::strong_count(entry) == 1 {
                            map.remove(&self.key);
                        }
                    }
                }
            }
        }
    }
}

/// Attempts to acquire an exclusive non-blocking lock on `(core_db_path, sqlite_table)`.
///
/// Immediately returns [`PgSyncError::TableNameCollision`] if another active sync or delete
/// currently holds the lock for `sqlite_table` on the same `core.db`.
pub(crate) fn try_lock_sqlite_table(
    storage: &Storage,
    sqlite_table: &str,
) -> Result<TableLockGuard, PgSyncError> {
    let key = (canonical_core_db_path(storage), sqlite_table.to_owned());
    let mut map = table_locks_map()
        .lock()
        .map_err(|_| PgSyncError::Internal("table_locks mutex poisoned".to_owned()))?;
    let arc = map
        .entry(key.clone())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone();
    match arc.try_lock_owned() {
        Ok(permit) => Ok(TableLockGuard {
            key,
            permit: Some(permit),
        }),
        Err(_) => {
            if let Some(existing) = map.get(&key) {
                if Arc::strong_count(existing) == 1 {
                    map.remove(&key);
                }
            }
            Err(PgSyncError::TableNameCollision {
                sqlite_table: sqlite_table.to_owned(),
            })
        }
    }
}

/// Acquires an exclusive blocking async lock on `(core_db_path, sqlite_table)`.
///
/// Used ONLY by `PgSyncCoordinator::delete_source` on a source's own persisted `state_tables` in
/// globally sorted `sqlite_table` order (strictly deadlock-free because `sync_table` never blocks
/// on any table lock) so `delete_source(..., drop_tables=true)` deterministically drops every
/// exclusively owned table without ever being transiently skipped by a colliding sync attempt.
pub(crate) async fn lock_sqlite_table_owned(
    storage: &Storage,
    sqlite_table: &str,
) -> Result<TableLockGuard, PgSyncError> {
    let key = (canonical_core_db_path(storage), sqlite_table.to_owned());
    let arc = {
        let mut map = table_locks_map()
            .lock()
            .map_err(|_| PgSyncError::Internal("table_locks mutex poisoned".to_owned()))?;
        map.entry(key.clone())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    };
    let mut waiter_cleanup = WaiterCleanupGuard {
        key: key.clone(),
        arc: Some(Arc::clone(&arc)),
    };
    let permit = arc.lock_owned().await;
    // Disarm cleanup guard now that `TableLockGuard` owns the permit and will prune on Drop.
    waiter_cleanup.arc = None;
    Ok(TableLockGuard {
        key,
        permit: Some(permit),
    })
}

const SCHEMA_EXISTS_SQL: &str = "SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1 LIMIT 1";

const DISCOVER_RELATIONS_SQL: &str = r#"
SELECT c.relname AS table_name,
       CASE c.relkind
         WHEN 'r' THEN 'table'
         WHEN 'p' THEN 'table'
         WHEN 'v' THEN 'view'
         WHEN 'm' THEN 'materialized_view'
       END AS relation_type
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm') AND NOT c.relispartition
ORDER BY c.relname
"#;

const DISCOVER_COLUMNS_SQL: &str = r#"
WITH RECURSIVE resolved_types(orig_oid, cur_oid, depth) AS (
    SELECT t.oid, t.oid, 0
    FROM pg_catalog.pg_type t
    WHERE t.oid IN (
        SELECT a.atttypid
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
    )
    UNION ALL
    SELECT rt.orig_oid, bt.typbasetype, rt.depth + 1
    FROM resolved_types rt
    JOIN pg_catalog.pg_type bt ON bt.oid = rt.cur_oid
    WHERE bt.typtype = 'd' AND bt.typbasetype <> 0 AND rt.depth < 16
),
base_types AS (
    SELECT DISTINCT ON (rt.orig_oid)
           rt.orig_oid,
           CASE
               WHEN bn.nspname = 'pg_catalog' AND bt.typtype = 'b' THEN bt.typname::text
               ELSE bn.nspname::text || '.' || bt.typname::text
           END AS base_typname,
           (bt.typcategory = 'A' AND bt.typelem <> 0) AS is_array
    FROM resolved_types rt
    JOIN pg_catalog.pg_type bt ON bt.oid = rt.cur_oid
    JOIN pg_catalog.pg_namespace bn ON bn.oid = bt.typnamespace
    ORDER BY rt.orig_oid, rt.depth DESC
)
SELECT a.attname AS column_name,
       bt.base_typname AS pg_type_name,
       format_type(a.atttypid, a.atttypmod) AS pg_formatted_type,
       NOT a.attnotnull AS is_nullable,
       (pk.ord IS NOT NULL) AS is_primary_key,
       pk.ord::int4 AS pk_ordinal,
       bt.is_array AS is_array
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
JOIN base_types bt ON bt.orig_oid = a.atttypid
LEFT JOIN LATERAL (
    SELECT k.ord
    FROM pg_catalog.pg_index i
    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
    WHERE i.indrelid = c.oid
      AND i.indisprimary
      AND k.ord <= i.indnkeyatts
      AND k.attnum = a.attnum
    LIMIT 1
) pk ON TRUE
WHERE n.nspname = $1 AND c.relname = $2
  AND a.attnum > 0 AND NOT a.attisdropped
ORDER BY a.attnum
"#;

#[derive(Debug, Clone)]
struct ExistingSqliteCol {
    name: String,
    col_type: String,
    pk_ordinal: i64,
}

#[derive(Debug)]
enum IncrementalPlan {
    FullSwap,
    Delta {
        watermark: String,
        new_columns: Vec<PgColumnInfo>,
    },
}

/// Discovers all tables, partitioned tables, views, and materialized views + their columns in
/// `schema_name` inside a single read-only PostgreSQL transaction.
///
/// Fails with [`PgSyncError::InvalidConfig`] if `schema_name` does not exist in `pg_catalog.pg_namespace`.
pub async fn discover_schema(
    client: &mut PgReadOnlyClient,
    schema_name: &str,
) -> Result<Vec<PgTableSchema>, PgSyncError> {
    validate_config_pg_ident(schema_name, "schema")?;
    let schema_owned = schema_name.to_owned();

    client
        .with_readonly_tx(move |tx| {
            Box::pin(async move {
                if !schema_exists_in_tx(tx, &schema_owned).await? {
                    return Err(PgSyncError::InvalidConfig(format!(
                        "schema '{schema_owned}' not found in PostgreSQL pg_catalog"
                    )));
                }
                discover_schema_in_tx(tx, &schema_owned).await
            })
        })
        .await
}

pub(crate) async fn schema_exists_in_tx(
    tx: &ReadOnlyTx<'_>,
    schema_name: &str,
) -> Result<bool, PgSyncError> {
    let row = tx.query_opt(SCHEMA_EXISTS_SQL, &[&schema_name]).await?;
    Ok(row.is_some())
}

pub(crate) async fn discover_schema_in_tx(
    tx: &ReadOnlyTx<'_>,
    schema_name: &str,
) -> Result<Vec<PgTableSchema>, PgSyncError> {
    let rel_rows = tx.query(DISCOVER_RELATIONS_SQL, &[&schema_name]).await?;
    let mut schemas = Vec::with_capacity(rel_rows.len());

    for row in rel_rows {
        let table_name: String = row.try_get(0).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog relation name".to_owned())
        })?;
        let rel_type_str: String = row.try_get(1).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog relation type".to_owned())
        })?;
        let relation_type = PgRelationType::from_catalog_str(&rel_type_str);
        let columns = discover_columns_in_tx(tx, schema_name, &table_name).await?;
        schemas.push(PgTableSchema {
            schema: schema_name.to_owned(),
            name: table_name,
            relation_type,
            columns,
        });
    }

    Ok(schemas)
}

async fn discover_columns_in_tx(
    tx: &ReadOnlyTx<'_>,
    schema_name: &str,
    table_name: &str,
) -> Result<Vec<PgColumnInfo>, PgSyncError> {
    let col_rows = tx
        .query(DISCOVER_COLUMNS_SQL, &[&schema_name, &table_name])
        .await?;
    let mut columns = Vec::with_capacity(col_rows.len());

    for row in col_rows {
        let name: String = row.try_get(0).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog column name".to_owned())
        })?;
        let pg_type_name: String = row.try_get(1).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog type name".to_owned())
        })?;
        let pg_formatted_type: String = row.try_get(2).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog formatted type".to_owned())
        })?;
        let is_nullable: bool = row.try_get(3).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog nullability".to_owned())
        })?;
        let is_primary_key: bool = row.try_get(4).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog primary key flag".to_owned())
        })?;
        let pk_ordinal_raw: Option<i32> = row.try_get(5).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog pk ordinal".to_owned())
        })?;
        let is_array: bool = row.try_get(6).map_err(|_| {
            PgSyncError::Internal("failed decoding pg_catalog array flag".to_owned())
        })?;
        let pk_ordinal = pk_ordinal_raw.and_then(|v| usize::try_from(v).ok());
        let (affinity, _) = map_pg_type_with_array(&pg_type_name, is_array);

        columns.push(PgColumnInfo {
            name,
            pg_type_name,
            pg_formatted_type,
            sqlite_type: affinity.as_sql().to_owned(),
            is_nullable,
            is_primary_key,
            pk_ordinal,
            is_array,
        });
    }

    Ok(columns)
}

/// Synchronizes a single catalog-validated PostgreSQL table/view into `core.db`.
pub async fn sync_table(
    storage: &Storage,
    client: &mut PgReadOnlyClient,
    source: &SanitizedWarehouseSource,
    plan: &TableSyncConfig,
    discovered: &PgTableSchema,
) -> Result<TableSyncResult, PgSyncError> {
    validate_columns_no_ci_duplicates(&discovered.name, &discovered.columns)?;

    // Resolve and validate cursor column + primary key columns against discovered PG columns.
    let col_by_name: HashMap<&str, &PgColumnInfo> = discovered
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c))
        .collect();

    let cursor_col_info: Option<PgColumnInfo> = match plan.sync_mode {
        TableSyncMode::Full => None,
        TableSyncMode::Incremental => {
            let cursor_name = plan.cursor_column.as_deref().ok_or_else(|| {
                PgSyncError::InvalidConfig(format!(
                    "incremental sync for '{}.{}' requires a cursor_column",
                    discovered.schema, discovered.name
                ))
            })?;
            validate_config_pg_ident(cursor_name, "cursor_column")?;
            let col = col_by_name.get(cursor_name).copied().ok_or_else(|| {
                PgSyncError::InvalidConfig(format!(
                    "cursor_column '{}' not found in PostgreSQL relation '{}.{}'",
                    cursor_name, discovered.schema, discovered.name
                ))
            })?;
            Some(col.clone())
        }
    };

    let pk_cols: Vec<String> = if !plan.primary_key.is_empty() {
        let mut seen_pks: HashSet<&str> = HashSet::with_capacity(plan.primary_key.len());
        for pk in &plan.primary_key {
            validate_config_pg_ident(pk, "primary_key column")?;
            if !seen_pks.insert(pk.as_str()) {
                return Err(PgSyncError::InvalidConfig(format!(
                    "duplicate primary_key column '{}' in '{}.{}'",
                    pk, discovered.schema, discovered.name
                )));
            }
            if !col_by_name.contains_key(pk.as_str()) {
                return Err(PgSyncError::InvalidConfig(format!(
                    "configured primary_key column '{}' not found in PostgreSQL relation '{}.{}'",
                    pk, discovered.schema, discovered.name
                )));
            }
        }
        plan.primary_key.clone()
    } else {
        discovered.primary_key_columns()
    };

    if plan.sync_mode == TableSyncMode::Incremental && pk_cols.is_empty() {
        return Err(PgSyncError::InvalidConfig(format!(
            "incremental sync for '{}.{}' requires a primary key (none found in pg_catalog and no primary_key configured)",
            discovered.schema, discovered.name
        )));
    }

    // Resolve target `sqlite_table` (preserving existing table name across `schema_name` edits
    // and avoiding same-source self-collisions across schemas).
    let sqlite_table =
        resolve_target_sqlite_table(storage, source, &discovered.schema, &discovered.name).await?;

    // Fast read-only pre-check BEFORE acquiring `TABLE_LOCKS` so unauthorized colliding sources
    // reject immediately without ever grabbing an already-owned table's lock.
    verify_sqlite_table_ownership(
        storage,
        source.id,
        &discovered.schema,
        &discovered.name,
        &sqlite_table,
    )
    .await?;

    // Acquire exclusive per-(core_db_path, sqlite_table) lock BEFORE the authoritative post-lock
    // ownership check, staging creation, FETCH streaming, atomic swap, and error cleanup!
    let _table_lock = try_lock_sqlite_table(storage, &sqlite_table)?;

    // Authoritative post-lock ownership check (closes first-sync races).
    verify_sqlite_table_ownership(
        storage,
        source.id,
        &discovered.schema,
        &discovered.name,
        &sqlite_table,
    )
    .await?;

    let started_at = Utc::now();
    let run_id = {
        let storage = storage.clone();
        let source_id = source.id;
        let project_id = source.project_id;
        let qualified_name = format!("{}.{}", discovered.schema, discovered.name);
        let sqlite_table_owned = sqlite_table.clone();
        let sync_mode_str = plan.sync_mode.as_str().to_owned();
        run_blocking(move || {
            storage
                .start_warehouse_sync_run(
                    source_id,
                    project_id,
                    &qualified_name,
                    &sqlite_table_owned,
                    &sync_mode_str,
                    started_at,
                )
                .map_err(PgSyncError::from)
        })
        .await?
    };

    let existing_state = {
        let storage = storage.clone();
        let source_id = source.id;
        let pg_schema = discovered.schema.clone();
        let pg_table = discovered.name.clone();
        run_blocking(move || {
            storage
                .get_warehouse_table_sync_state(source_id, &pg_schema, &pg_table)
                .map_err(PgSyncError::from)
        })
        .await?
    };

    let existing_sqlite_cols = read_existing_sqlite_table_info(storage, &sqlite_table).await?;

    let columns_meta: Vec<SyncedColumnMeta> = discovered
        .columns
        .iter()
        .map(|c| SyncedColumnMeta {
            name: c.name.clone(),
            pg_type: c.pg_formatted_type.clone(),
            sqlite_type: c.sqlite_type.clone(),
            nullable: c.is_nullable,
            primary_key: pk_cols.iter().any(|pk| pk == &c.name),
        })
        .collect();
    let columns_json = serde_json::to_string(&columns_meta)?;
    let primary_key_json = serde_json::to_string(&pk_cols)?;

    let exec_plan = match plan.sync_mode {
        TableSyncMode::Full => IncrementalPlan::FullSwap,
        TableSyncMode::Incremental => decide_incremental_plan(
            existing_state.as_ref(),
            &existing_sqlite_cols,
            &discovered.columns,
            &pk_cols,
            cursor_col_info
                .as_ref()
                .map(|c| c.name.as_str())
                .unwrap_or(""),
        ),
    };

    let sync_outcome = match exec_plan {
        IncrementalPlan::FullSwap => {
            run_full_staging_swap(
                storage,
                client,
                source,
                discovered,
                &sqlite_table,
                plan.sync_mode,
                cursor_col_info.as_ref(),
                &pk_cols,
                &primary_key_json,
                &columns_json,
            )
            .await
        }
        IncrementalPlan::Delta {
            watermark,
            new_columns,
        } => {
            let cursor_col = cursor_col_info
                .as_ref()
                .ok_or_else(|| PgSyncError::Internal("missing cursor_col for delta".to_owned()))?;
            run_incremental_delta_sync(
                storage,
                client,
                source,
                discovered,
                &sqlite_table,
                cursor_col,
                &watermark,
                &pk_cols,
                &new_columns,
                &primary_key_json,
                &columns_json,
            )
            .await
        }
    };

    let finished_at = Utc::now();
    match sync_outcome {
        Ok(result) => {
            let storage = storage.clone();
            let rows_synced_i64 = i64::try_from(result.rows_synced).unwrap_or(i64::MAX);
            let cursor_val = result.last_cursor_value.clone();
            run_blocking(move || {
                storage
                    .finish_warehouse_sync_run(
                        run_id,
                        "succeeded",
                        rows_synced_i64,
                        cursor_val.as_deref(),
                        None,
                        finished_at,
                    )
                    .map_err(PgSyncError::from)
            })
            .await?;
            Ok(result)
        }
        Err(err) => {
            let err_msg = err.sanitized_message();
            // NEVER poison `warehouse_table_sync_state` on collision or on a failed first sync
            // that never created a live SQLite table! Only update `last_status`/`last_error` when
            // this `(source_id, pg_schema, pg_table)` already genuinely owns a live table.
            if !matches!(err, PgSyncError::TableNameCollision { .. }) {
                if let Some(ref prev_state) = existing_state {
                    record_existing_table_sync_error(storage, prev_state, &err_msg).await;
                }
            }

            let storage = storage.clone();
            let err_msg_run = err_msg.clone();
            let _ = run_blocking(move || {
                storage
                    .finish_warehouse_sync_run(
                        run_id,
                        "failed",
                        0,
                        None,
                        Some(&err_msg_run),
                        finished_at,
                    )
                    .map_err(PgSyncError::from)
            })
            .await;

            Err(err)
        }
    }
}

pub(crate) async fn resolve_target_sqlite_table(
    storage: &Storage,
    source: &SanitizedWarehouseSource,
    pg_schema: &str,
    pg_table: &str,
) -> Result<String, PgSyncError> {
    let storage_clone = storage.clone();
    let source_id = source.id;
    let source_name = source.name.clone();
    let default_schema = source.schema_name.clone();
    let pg_schema_owned = pg_schema.to_owned();
    let pg_table_owned = pg_table.to_owned();

    run_blocking(move || {
        // Keep `sqlite_table` stable across `schema_name` edits if already synced.
        if let Some(existing) = storage_clone.get_warehouse_table_sync_state(
            source_id,
            &pg_schema_owned,
            &pg_table_owned,
        )? {
            if is_safe_sqlite_warehouse_table(&existing.sqlite_table)
                && existing.sqlite_table.len() <= MAX_SQLITE_TABLE_NAME_LEN
                && !existing.sqlite_table.ends_with(STAGING_TABLE_SUFFIX)
            {
                return Ok(existing.sqlite_table);
            }
        }

        let candidate = make_sqlite_table_name(
            &source_name,
            &default_schema,
            &pg_schema_owned,
            &pg_table_owned,
        )?;

        // If the SAME source already owns `candidate` under a different schema/relation
        // (e.g., after `update_source` changed `schema_name`), disambiguate with the
        // deterministic schema-qualified hashed name so a source never self-collides.
        let owned_by_same_source_other_rel = storage_clone.with_reader(|conn| {
            let found: Option<i64> = conn
                .query_row(
                    "SELECT 1
                     FROM warehouse_table_sync_state
                     WHERE sqlite_table = ?1
                       AND source_id = ?2
                       AND NOT (pg_schema = ?3 AND pg_table = ?4)
                     LIMIT 1",
                    params![
                        candidate.as_str(),
                        source_id,
                        pg_schema_owned.as_str(),
                        pg_table_owned.as_str()
                    ],
                    |r| r.get(0),
                )
                .optional()?;
            Ok(found.is_some())
        })?;

        if owned_by_same_source_other_rel {
            make_schema_qualified_sqlite_table_name(&source_name, &pg_schema_owned, &pg_table_owned)
        } else {
            Ok(candidate)
        }
    })
    .await
}

fn decide_incremental_plan(
    existing_state: Option<&WarehouseTableSyncState>,
    existing_sqlite_cols: &[ExistingSqliteCol],
    discovered_cols: &[PgColumnInfo],
    pk_cols: &[String],
    cursor_col_name: &str,
) -> IncrementalPlan {
    // Bootstrap with atomic full swap if live table or watermark is absent, or cursor changed.
    if existing_sqlite_cols.is_empty() {
        return IncrementalPlan::FullSwap;
    }
    let Some(state) = existing_state else {
        return IncrementalPlan::FullSwap;
    };
    let Some(watermark) = state.last_cursor_value.as_ref().filter(|s| !s.is_empty()) else {
        return IncrementalPlan::FullSwap;
    };
    if state.cursor_column.as_deref() != Some(cursor_col_name) {
        return IncrementalPlan::FullSwap;
    }

    // Check PK compatibility against live SQLite table `PRAGMA table_info`.
    let mut existing_pks: Vec<(i64, &str)> = existing_sqlite_cols
        .iter()
        .filter(|c| c.pk_ordinal > 0)
        .map(|c| (c.pk_ordinal, c.name.as_str()))
        .collect();
    existing_pks.sort_by_key(|&(ord, _)| ord);
    let existing_pk_names: Vec<&str> = existing_pks.into_iter().map(|(_, n)| n).collect();
    let target_pk_names: Vec<&str> = pk_cols.iter().map(String::as_str).collect();
    if existing_pk_names != target_pk_names {
        return IncrementalPlan::FullSwap;
    }

    // Schema evolution check:
    // - If any existing SQLite column was dropped, renamed, or changed SQLite DDL type ->
    //   rebuild cleanly via atomic full swap.
    // - If PG added new non-PK columns -> evolve cleanly via `ALTER TABLE ADD COLUMN`.
    let pg_col_map: HashMap<&str, &PgColumnInfo> = discovered_cols
        .iter()
        .map(|c| (c.name.as_str(), c))
        .collect();
    for sq_col in existing_sqlite_cols {
        match pg_col_map.get(sq_col.name.as_str()) {
            None => return IncrementalPlan::FullSwap,
            Some(pg_col) => {
                let (expected_affinity, _) = map_pg_column(pg_col);
                if !sq_col
                    .col_type
                    .eq_ignore_ascii_case(expected_affinity.ddl_type())
                {
                    return IncrementalPlan::FullSwap;
                }
            }
        }
    }

    let existing_col_names: HashSet<&str> = existing_sqlite_cols
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    let new_columns: Vec<PgColumnInfo> = discovered_cols
        .iter()
        .filter(|c| !existing_col_names.contains(c.name.as_str()))
        .cloned()
        .collect();

    IncrementalPlan::Delta {
        watermark: watermark.clone(),
        new_columns,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_full_staging_swap(
    storage: &Storage,
    client: &mut PgReadOnlyClient,
    source: &SanitizedWarehouseSource,
    discovered: &PgTableSchema,
    sqlite_table: &str,
    sync_mode: TableSyncMode,
    cursor_col: Option<&PgColumnInfo>,
    pk_cols: &[String],
    primary_key_json: &str,
    columns_json: &str,
) -> Result<TableSyncResult, PgSyncError> {
    let staging_table = make_staging_table_name(sqlite_table)?;
    let create_staging_sql =
        build_sqlite_create_table_sql(&staging_table, &discovered.columns, pk_cols)?;
    let insert_staging_sql = build_sqlite_insert_sql(&staging_table, &discovered.columns)?;
    let declare_sql = build_pg_cursor_declare_sql(
        &discovered.schema,
        &discovered.name,
        &discovered.columns,
        cursor_col,
        pk_cols,
        false,
    )?;

    // 1. Verify ownership and create fresh empty staging table inside one short BEGIN IMMEDIATE tx.
    {
        let storage = storage.clone();
        let staging_q = quote_sqlite_ident(&staging_table)?;
        let create_sql = create_staging_sql;
        let source_id = source.id;
        let pg_schema = discovered.schema.clone();
        let pg_table = discovered.name.clone();
        let sqlite_table_owned = sqlite_table.to_owned();
        run_blocking(move || {
            storage
                .with_core_writer(|conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    if is_sqlite_table_owned_by_other(
                        &tx,
                        source_id,
                        &pg_schema,
                        &pg_table,
                        &sqlite_table_owned,
                    )? {
                        return Err(StorageError::Conflict(format!(
                            "warehouse SQLite table '{sqlite_table_owned}' already owned by another source"
                        )));
                    }
                    tx.execute(&format!("DROP TABLE IF EXISTS {staging_q}"), [])?;
                    tx.execute(&create_sql, [])?;
                    tx.commit()?;
                    Ok(())
                })
                .map_err(|e| match e {
                    StorageError::Conflict(_) => PgSyncError::TableNameCollision {
                        sqlite_table: sqlite_table_owned.clone(),
                    },
                    other => PgSyncError::from(other),
                })
        })
        .await?;
    }

    // 2. Stream PG rows in bounded FETCH 1000 batches, releasing SQLite write locks between fetches.
    let has_cursor_col = cursor_col.is_some();
    let stream_res = stream_pg_cursor_into_sqlite(
        storage,
        client,
        &declare_sql,
        None,
        &discovered.columns,
        has_cursor_col,
        &insert_staging_sql,
        None,
    )
    .await;

    let (rows_synced, last_cursor_value) = match stream_res {
        Ok(stats) => stats,
        Err(err) => {
            drop_staging_table_best_effort(storage, &staging_table).await;
            return Err(err);
        }
    };

    // 3. Atomic swap: DROP live + ALTER staging RENAME TO live + upsert sync state in ONE tx!
    let synced_at = Utc::now();
    let swap_res = {
        let storage = storage.clone();
        let live_q = quote_sqlite_ident(sqlite_table)?;
        let staging_q = quote_sqlite_ident(&staging_table)?;
        let state = WarehouseTableSyncState {
            source_id: source.id,
            project_id: source.project_id,
            pg_schema: discovered.schema.clone(),
            pg_table: discovered.name.clone(),
            sqlite_table: sqlite_table.to_owned(),
            relation_type: discovered.relation_type.as_str().to_owned(),
            sync_mode: sync_mode.as_str().to_owned(),
            cursor_column: cursor_col.map(|c| c.name.clone()),
            last_cursor_value: last_cursor_value.clone(),
            primary_key_json: primary_key_json.to_owned(),
            columns_json: columns_json.to_owned(),
            row_count: i64::try_from(rows_synced).unwrap_or(i64::MAX),
            last_synced_at: Some(synced_at),
            last_status: Some("ok".to_owned()),
            last_error: None,
        };
        run_blocking(move || {
            storage
                .with_core_writer(|conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    if is_sqlite_table_owned_by_other(
                        &tx,
                        state.source_id,
                        &state.pg_schema,
                        &state.pg_table,
                        &state.sqlite_table,
                    )? {
                        return Err(StorageError::Conflict(format!(
                            "warehouse SQLite table '{}' already owned by another source",
                            state.sqlite_table
                        )));
                    }
                    tx.execute(&format!("DROP TABLE IF EXISTS {live_q}"), [])?;
                    tx.execute(&format!("ALTER TABLE {staging_q} RENAME TO {live_q}"), [])?;
                    upsert_table_sync_state_in_tx(&tx, &state)?;
                    tx.commit()?;
                    Ok(())
                })
                .map_err(|e| match e {
                    StorageError::Conflict(_) => PgSyncError::TableNameCollision {
                        sqlite_table: state.sqlite_table.clone(),
                    },
                    other => PgSyncError::from(other),
                })
        })
        .await
    };

    if let Err(err) = swap_res {
        drop_staging_table_best_effort(storage, &staging_table).await;
        return Err(err);
    }

    Ok(TableSyncResult {
        pg_schema: discovered.schema.clone(),
        pg_table: discovered.name.clone(),
        sqlite_table: sqlite_table.to_owned(),
        relation_type: discovered.relation_type,
        sync_mode,
        rows_synced,
        total_rows: rows_synced,
        last_cursor_value,
        status: "ok".to_owned(),
        error: None,
    })
}

#[allow(clippy::too_many_arguments)]
async fn run_incremental_delta_sync(
    storage: &Storage,
    client: &mut PgReadOnlyClient,
    source: &SanitizedWarehouseSource,
    discovered: &PgTableSchema,
    sqlite_table: &str,
    cursor_col: &PgColumnInfo,
    previous_watermark: &str,
    pk_cols: &[String],
    new_columns: &[PgColumnInfo],
    primary_key_json: &str,
    columns_json: &str,
) -> Result<TableSyncResult, PgSyncError> {
    let declare_sql = build_pg_cursor_declare_sql(
        &discovered.schema,
        &discovered.name,
        &discovered.columns,
        Some(cursor_col),
        pk_cols,
        true,
    )?;
    let upsert_sql = build_sqlite_upsert_sql(sqlite_table, &discovered.columns, pk_cols)?;

    let pending_add_col_sqls = build_add_column_sqls(sqlite_table, new_columns)?;

    let (rows_synced, delta_max_cursor) = stream_pg_cursor_into_sqlite(
        storage,
        client,
        &declare_sql,
        Some(previous_watermark),
        &discovered.columns,
        true,
        &upsert_sql,
        if pending_add_col_sqls.is_empty() {
            None
        } else {
            Some(pending_add_col_sqls.clone())
        },
    )
    .await?;

    let final_cursor = delta_max_cursor.or_else(|| Some(previous_watermark.to_owned()));
    let synced_at = Utc::now();

    // Finalize schema evolution (if 0 delta rows arrived) + count total rows + commit new watermark.
    let total_rows = {
        let storage = storage.clone();
        let live_q = quote_sqlite_ident(sqlite_table)?;
        let add_cols_if_needed = pending_add_col_sqls;
        let state_template = WarehouseTableSyncState {
            source_id: source.id,
            project_id: source.project_id,
            pg_schema: discovered.schema.clone(),
            pg_table: discovered.name.clone(),
            sqlite_table: sqlite_table.to_owned(),
            relation_type: discovered.relation_type.as_str().to_owned(),
            sync_mode: TableSyncMode::Incremental.as_str().to_owned(),
            cursor_column: Some(cursor_col.name.clone()),
            last_cursor_value: final_cursor.clone(),
            primary_key_json: primary_key_json.to_owned(),
            columns_json: columns_json.to_owned(),
            row_count: 0,
            last_synced_at: Some(synced_at),
            last_status: Some("ok".to_owned()),
            last_error: None,
        };
        let sqlite_table_owned = sqlite_table.to_owned();
        run_blocking(move || {
            storage
                .with_core_writer(|conn| {
                    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                    if !add_cols_if_needed.is_empty() {
                        apply_missing_add_columns_in_tx(
                            &tx,
                            &sqlite_table_owned,
                            &add_cols_if_needed,
                        )?;
                    }
                    let count: i64 =
                        tx.query_row(&format!("SELECT COUNT(*) FROM {live_q}"), [], |r| r.get(0))?;
                    let mut final_state = state_template;
                    final_state.row_count = count;
                    upsert_table_sync_state_in_tx(&tx, &final_state)?;
                    tx.commit()?;
                    Ok(u64::try_from(count).unwrap_or(0))
                })
                .map_err(PgSyncError::from)
        })
        .await?
    };

    Ok(TableSyncResult {
        pg_schema: discovered.schema.clone(),
        pg_table: discovered.name.clone(),
        sqlite_table: sqlite_table.to_owned(),
        relation_type: discovered.relation_type,
        sync_mode: TableSyncMode::Incremental,
        rows_synced,
        total_rows,
        last_cursor_value: final_cursor,
        status: "ok".to_owned(),
        error: None,
    })
}

/// Streams rows from a PostgreSQL `NO SCROLL CURSOR` in `FETCH 1000` batches and commits each
/// batch to SQLite via a short `BEGIN IMMEDIATE ... COMMIT` inside `spawn_blocking`.
///
/// Crucially, NO SQLite writer lock is ever held while awaiting PostgreSQL network I/O.
#[allow(clippy::too_many_arguments)]
async fn stream_pg_cursor_into_sqlite(
    storage: &Storage,
    client: &mut PgReadOnlyClient,
    declare_sql: &str,
    bound_watermark: Option<&str>,
    columns: &[PgColumnInfo],
    has_cursor_watermark_col: bool,
    sqlite_write_sql: &str,
    pending_add_columns: Option<Vec<(String, String)>>,
) -> Result<(u64, Option<String>), PgSyncError> {
    let storage = storage.clone();
    let declare_sql = declare_sql.to_owned();
    let bound_watermark = bound_watermark.map(ToOwned::to_owned);
    let columns = columns.to_vec();
    let sqlite_write_sql = sqlite_write_sql.to_owned();

    client
        .with_readonly_tx(move |tx| {
            Box::pin(async move {
                match bound_watermark.as_deref() {
                    Some(wm) => {
                        tx.execute(&declare_sql, &[&wm]).await?;
                    }
                    None => {
                        tx.execute(&declare_sql, &[]).await?;
                    }
                }

                let mut total_synced: u64 = 0;
                let mut last_seen_cursor: Option<String> = None;
                let mut add_cols_once = pending_add_columns;

                loop {
                    let pg_rows = tx.query(FETCH_SQL, &[]).await?;
                    if pg_rows.is_empty() {
                        break;
                    }

                    let mut batch: Vec<Vec<SqliteValue>> = Vec::with_capacity(pg_rows.len());
                    for row in &pg_rows {
                        let (vals, row_cursor) =
                            extract_pg_row(row, &columns, has_cursor_watermark_col)?;
                        if let Some(c) = row_cursor {
                            last_seen_cursor = Some(c);
                        }
                        batch.push(vals);
                    }

                    let batch_len = u64::try_from(batch.len()).unwrap_or(0);
                    let storage_batch = storage.clone();
                    let write_sql_batch = sqlite_write_sql.clone();
                    let add_cols_batch = add_cols_once.take();

                    run_blocking(move || {
                        storage_batch
                            .with_core_writer(|conn| {
                                let sq_tx =
                                    conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                                if let Some(add_sqls) = add_cols_batch {
                                    for (_, alter_sql) in &add_sqls {
                                        sq_tx.execute(alter_sql, [])?;
                                    }
                                }
                                {
                                    let mut stmt = sq_tx.prepare(&write_sql_batch)?;
                                    for row_vals in &batch {
                                        stmt.execute(rusqlite::params_from_iter(row_vals.iter()))?;
                                    }
                                }
                                sq_tx.commit()?;
                                Ok(())
                            })
                            .map_err(PgSyncError::from)
                    })
                    .await?;

                    total_synced = total_synced.saturating_add(batch_len);
                }

                tx.execute("CLOSE ratata_cur", &[]).await?;
                Ok((total_synced, last_seen_cursor))
            })
        })
        .await
}

fn build_add_column_sqls(
    sqlite_table: &str,
    new_columns: &[PgColumnInfo],
) -> Result<Vec<(String, String)>, PgSyncError> {
    let q_table = quote_sqlite_ident(sqlite_table)?;
    let mut out = Vec::with_capacity(new_columns.len());
    for col in new_columns {
        let q_col = quote_sqlite_ident(&col.name)?;
        let (affinity, _) = map_pg_column(col);
        let ddl = affinity.ddl_type();
        let sql = if ddl.is_empty() {
            format!("ALTER TABLE {q_table} ADD COLUMN {q_col}")
        } else {
            format!("ALTER TABLE {q_table} ADD COLUMN {q_col} {ddl}")
        };
        out.push((col.name.clone(), sql));
    }
    Ok(out)
}

fn apply_missing_add_columns_in_tx(
    tx: &rusqlite::Transaction<'_>,
    sqlite_table: &str,
    add_col_sqls: &[(String, String)],
) -> Result<(), StorageError> {
    let q_table = format!("\"{}\"", sqlite_table.replace('"', "\"\""));
    let mut stmt = tx.prepare(&format!("PRAGMA table_info({q_table})"))?;
    let existing: HashSet<String> = stmt
        .query_map([], |r| r.get::<_, String>(1))?
        .collect::<Result<HashSet<_>, _>>()?;
    drop(stmt);

    for (col_name, alter_sql) in add_col_sqls {
        if !existing.contains(col_name) {
            tx.execute(alter_sql, [])?;
        }
    }
    Ok(())
}

pub(crate) fn is_sqlite_table_owned_by_other(
    conn: &rusqlite::Connection,
    source_id: i64,
    pg_schema: &str,
    pg_table: &str,
    sqlite_table: &str,
) -> Result<bool, StorageError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM warehouse_table_sync_state
             WHERE sqlite_table = ?1
               AND NOT (source_id = ?2 AND pg_schema = ?3 AND pg_table = ?4)
             LIMIT 1",
            params![sqlite_table, source_id, pg_schema, pg_table],
            |r| r.get(0),
        )
        .optional()?;

    Ok(found.is_some())
}

async fn verify_sqlite_table_ownership(
    storage: &Storage,
    source_id: i64,
    pg_schema: &str,
    pg_table: &str,
    sqlite_table: &str,
) -> Result<(), PgSyncError> {
    let storage = storage.clone();
    let pg_schema = pg_schema.to_owned();
    let pg_table = pg_table.to_owned();
    let sqlite_table = sqlite_table.to_owned();

    run_blocking(move || {
        let collision = storage.with_reader(|conn| {
            is_sqlite_table_owned_by_other(conn, source_id, &pg_schema, &pg_table, &sqlite_table)
        })?;
        if collision {
            return Err(PgSyncError::TableNameCollision { sqlite_table });
        }
        Ok(())
    })
    .await
}

async fn read_existing_sqlite_table_info(
    storage: &Storage,
    sqlite_table: &str,
) -> Result<Vec<ExistingSqliteCol>, PgSyncError> {
    let storage = storage.clone();
    let q_table = quote_sqlite_ident(sqlite_table)?;

    run_blocking(move || {
        storage
            .with_reader(|conn| {
                let mut stmt = conn.prepare(&format!("PRAGMA table_info({q_table})"))?;
                let cols = stmt
                    .query_map([], |r| {
                        Ok(ExistingSqliteCol {
                            name: r.get(1)?,
                            col_type: r.get(2)?,
                            pk_ordinal: r.get(5)?,
                        })
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(cols)
            })
            .map_err(PgSyncError::from)
    })
    .await
}

async fn drop_staging_table_best_effort(storage: &Storage, staging_table: &str) {
    if !is_safe_sqlite_warehouse_table(staging_table) {
        return;
    }
    let storage = storage.clone();
    let staging_owned = staging_table.to_owned();
    let res = run_blocking(move || {
        storage
            .with_core_writer(|conn| {
                conn.execute(&format!("DROP TABLE IF EXISTS \"{staging_owned}\""), [])?;
                Ok(())
            })
            .map_err(PgSyncError::from)
    })
    .await;
    if let Err(err) = res {
        tracing::warn!(
            staging_table = %staging_table,
            error = %err,
            "failed to drop staging warehouse table after sync error"
        );
    }
}

async fn record_existing_table_sync_error(
    storage: &Storage,
    existing: &WarehouseTableSyncState,
    err_msg: &str,
) {
    let storage = storage.clone();
    let source_id = existing.source_id;
    let pg_schema = existing.pg_schema.clone();
    let pg_table = existing.pg_table.clone();
    let sqlite_table = existing.sqlite_table.clone();
    let err_msg_owned = err_msg.to_owned();

    if let Err(err) = run_blocking(move || {
        storage
            .with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                if is_sqlite_table_owned_by_other(
                    &tx,
                    source_id,
                    &pg_schema,
                    &pg_table,
                    &sqlite_table,
                )? {
                    return Ok(());
                }
                tx.execute(
                    "UPDATE warehouse_table_sync_state
                     SET last_status = 'error', last_error = ?1
                     WHERE source_id = ?2 AND pg_schema = ?3 AND pg_table = ?4",
                    params![err_msg_owned, source_id, pg_schema, pg_table],
                )?;
                tx.commit()?;
                Ok(())
            })
            .map_err(PgSyncError::from)
    })
    .await
    {
        tracing::warn!(error = %err, "failed to persist warehouse table error state");
    }
}

fn upsert_table_sync_state_in_tx(
    tx: &rusqlite::Transaction<'_>,
    state: &WarehouseTableSyncState,
) -> Result<(), StorageError> {
    let synced_ms: Option<i64> = state
        .last_synced_at
        .map(|dt: DateTime<Utc>| dt.timestamp_millis());
    tx.execute(
        "INSERT INTO warehouse_table_sync_state (
             source_id, project_id, pg_schema, pg_table, sqlite_table, relation_type,
             sync_mode, cursor_column, last_cursor_value, primary_key_json, columns_json,
             row_count, last_synced_at_ms, last_status, last_error
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(source_id, pg_schema, pg_table) DO UPDATE SET
             sqlite_table = excluded.sqlite_table,
             relation_type = excluded.relation_type,
             sync_mode = excluded.sync_mode,
             cursor_column = excluded.cursor_column,
             last_cursor_value = excluded.last_cursor_value,
             primary_key_json = excluded.primary_key_json,
             columns_json = excluded.columns_json,
             row_count = excluded.row_count,
             last_synced_at_ms = excluded.last_synced_at_ms,
             last_status = excluded.last_status,
             last_error = excluded.last_error",
        params![
            state.source_id,
            state.project_id,
            state.pg_schema.as_str(),
            state.pg_table.as_str(),
            state.sqlite_table.as_str(),
            state.relation_type.as_str(),
            state.sync_mode.as_str(),
            state.cursor_column.as_deref(),
            state.last_cursor_value.as_deref(),
            state.primary_key_json.as_str(),
            state.columns_json.as_str(),
            state.row_count,
            synced_ms,
            state.last_status.as_deref(),
            state.last_error.as_deref(),
        ],
    )?;
    Ok(())
}

pub(crate) async fn run_blocking<F, T>(f: F) -> Result<T, PgSyncError>
where
    F: FnOnce() -> Result<T, PgSyncError> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f).await.map_err(|_| {
        PgSyncError::Internal("blocking storage task panicked or cancelled".to_owned())
    })?
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratata_storage::StorageConfig;
    use std::time::Duration;
    use tempfile::tempdir;

    #[tokio::test]
    async fn table_locks_handoff_and_cancelled_waiter_prune_without_leaks() {
        let dir = tempdir().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let db_path = canonical_core_db_path(&storage);
        let tbl = "wh_lock_unit_test_tbl";
        let key = (db_path.clone(), tbl.to_owned());

        // 1. Contended handoff: try_lock holder -> blocking waiter -> clean prune on drop.
        let g1 = try_lock_sqlite_table(&storage, tbl).unwrap();
        assert!(matches!(
            try_lock_sqlite_table(&storage, tbl),
            Err(PgSyncError::TableNameCollision { .. })
        ));

        let storage_w = storage.clone();
        let waiter = tokio::spawn(async move {
            let g2 = lock_sqlite_table_owned(&storage_w, tbl).await.unwrap();
            assert!(matches!(
                try_lock_sqlite_table(&storage_w, tbl),
                Err(PgSyncError::TableNameCollision { .. })
            ));
            drop(g2);
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(g1);
        waiter.await.unwrap();

        {
            let map = table_locks_map().lock().unwrap();
            assert!(
                !map.contains_key(&key),
                "TABLE_LOCKS entry must be pruned after waiter releases lock"
            );
        }

        // 2. Cancelled waiter while holder drops -> WaiterCleanupGuard prunes cleanly!
        let g3 = try_lock_sqlite_table(&storage, tbl).unwrap();
        let storage_c = storage.clone();
        let cancelled = tokio::spawn(async move {
            let _g = lock_sqlite_table_owned(&storage_c, tbl).await.unwrap();
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        cancelled.abort();
        let _ = cancelled.await;
        drop(g3);

        {
            let map = table_locks_map().lock().unwrap();
            assert!(
                !map.contains_key(&key),
                "TABLE_LOCKS entry must be pruned even after waiter cancellation"
            );
        }
    }
}
