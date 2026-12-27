//! External PostgreSQL Data Warehouse metadata CRUD (`warehouse_sources`,
//! `warehouse_table_sync_state`, `warehouse_sync_runs`) for `ratata-pgsync` & `ratata-server`.

use crate::error::StorageError;
use crate::pool::Storage;
use chrono::{DateTime, Utc};
use ratata_core::ProjectId;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Sanitized external PostgreSQL warehouse source metadata (NEVER exposes plaintext DSN or ciphertext).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedWarehouseSource {
    pub id: i64,
    pub project_id: ProjectId,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database_name: String,
    pub username: String,
    pub ssl_mode: String,
    pub schema_name: String,
    pub tables_config_json: String,
    pub sync_interval_secs: i64,
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_sync_error: Option<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Internal warehouse source record including `dsn_encrypted` (for `ratata-pgsync` decryption only).
///
/// Manual `Debug` redacts `dsn_encrypted` so encrypted blobs are never accidentally logged.
#[derive(Clone)]
pub struct WarehouseSourceWithCiphertext {
    pub source: SanitizedWarehouseSource,
    pub dsn_encrypted: Vec<u8>,
}

impl std::fmt::Debug for WarehouseSourceWithCiphertext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WarehouseSourceWithCiphertext")
            .field("source", &self.source)
            .field("dsn_encrypted", &"[REDACTED]")
            .finish()
    }
}

/// Input parameters for creating a warehouse source.
#[derive(Clone)]
pub struct CreateWarehouseSourceInput {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database_name: String,
    pub username: String,
    pub ssl_mode: String,
    pub dsn_encrypted: Vec<u8>,
    pub schema_name: String,
    pub tables_config_json: String,
    pub sync_interval_secs: i64,
    pub enabled: bool,
}

/// Optional partial update parameters for an existing warehouse source.
#[derive(Clone, Default)]
pub struct UpdateWarehouseSourceInput {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database_name: Option<String>,
    pub username: Option<String>,
    pub ssl_mode: Option<String>,
    pub dsn_encrypted: Option<Vec<u8>>,
    pub schema_name: Option<String>,
    pub tables_config_json: Option<String>,
    pub sync_interval_secs: Option<i64>,
    pub enabled: Option<bool>,
}

/// Per-table watermark and schema state tracked in `warehouse_table_sync_state`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WarehouseTableSyncState {
    pub source_id: i64,
    pub project_id: ProjectId,
    pub pg_schema: String,
    pub pg_table: String,
    pub sqlite_table: String,
    pub relation_type: String,
    pub sync_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_column: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cursor_value: Option<String>,
    pub primary_key_json: String,
    pub columns_json: String,
    pub row_count: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

/// Publicly inspectable synced warehouse table entry returned by `GET .../warehouse/tables`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedWarehouseTableInfo {
    pub source_id: i64,
    pub source_name: String,
    pub pg_schema: String,
    pub pg_table: String,
    pub sqlite_table: String,
    pub relation_type: String,
    pub sync_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_column: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cursor_value: Option<String>,
    pub row_count: i64,
    pub columns: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_status: Option<String>,
}

/// Audit log row for `warehouse_sync_runs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WarehouseSyncRunRecord {
    pub id: i64,
    pub source_id: i64,
    pub project_id: ProjectId,
    pub table_name: String,
    pub target_sqlite_table: String,
    pub sync_mode: String,
    pub status: String,
    pub rows_synced: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub started_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<DateTime<Utc>>,
}

impl Storage {
    /// Lists all sanitized warehouse sources configured for `project_id`.
    pub fn list_warehouse_sources(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<SanitizedWarehouseSource>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, name, host, port, database_name, username, ssl_mode,
                        schema_name, tables_config_json, sync_interval_secs, enabled,
                        last_synced_at_ms, last_sync_status, last_sync_error,
                        created_at_ms, updated_at_ms
                 FROM warehouse_sources
                 WHERE project_id = ?1
                 ORDER BY created_at_ms DESC, id DESC",
            )?;
            let rows = stmt
                .query_map([project_id], map_sanitized_source)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Lists all enabled warehouse sources across all projects (for periodic background sync).
    pub fn list_enabled_warehouse_sources(
        &self,
    ) -> Result<Vec<WarehouseSourceWithCiphertext>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, name, host, port, database_name, username, ssl_mode,
                        schema_name, tables_config_json, sync_interval_secs, enabled,
                        last_synced_at_ms, last_sync_status, last_sync_error,
                        created_at_ms, updated_at_ms, dsn_encrypted
                 FROM warehouse_sources
                 WHERE enabled = 1
                 ORDER BY id ASC",
            )?;
            let rows = stmt
                .query_map([], map_source_with_ciphertext)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Retrieves a single warehouse source including `dsn_encrypted` for `ratata-pgsync`.
    pub fn get_warehouse_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
    ) -> Result<Option<WarehouseSourceWithCiphertext>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, project_id, name, host, port, database_name, username, ssl_mode,
                            schema_name, tables_config_json, sync_interval_secs, enabled,
                            last_synced_at_ms, last_sync_status, last_sync_error,
                            created_at_ms, updated_at_ms, dsn_encrypted
                     FROM warehouse_sources
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, source_id],
                    map_source_with_ciphertext,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Creates a new external PostgreSQL warehouse source.
    pub fn create_warehouse_source(
        &self,
        project_id: ProjectId,
        input: &CreateWarehouseSourceInput,
        now: DateTime<Utc>,
    ) -> Result<SanitizedWarehouseSource, StorageError> {
        validate_warehouse_source_name(&input.name)?;
        if input.dsn_encrypted.is_empty() {
            return Err(StorageError::InvalidInput(
                "dsn_encrypted must not be empty".to_owned(),
            ));
        }
        if input.sync_interval_secs < 0 {
            return Err(StorageError::InvalidInput(
                "sync_interval_secs must be >= 0".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: i64 = conn
                .query_row(
                    "INSERT INTO warehouse_sources (
                         project_id, name, host, port, database_name, username, ssl_mode,
                         dsn_encrypted, schema_name, tables_config_json, sync_interval_secs,
                         enabled, created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?13)
                     RETURNING id",
                    params![
                        project_id,
                        input.name.as_str(),
                        input.host.as_str(),
                        i64::from(input.port),
                        input.database_name.as_str(),
                        input.username.as_str(),
                        input.ssl_mode.as_str(),
                        input.dsn_encrypted.as_slice(),
                        input.schema_name.as_str(),
                        input.tables_config_json.as_str(),
                        input.sync_interval_secs,
                        i64::from(input.enabled),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        format!("warehouse source '{}' already exists", input.name),
                        format!("project {project_id} not found"),
                    )
                })?;

            Ok(SanitizedWarehouseSource {
                id,
                project_id,
                name: input.name.clone(),
                host: input.host.clone(),
                port: input.port,
                database_name: input.database_name.clone(),
                username: input.username.clone(),
                ssl_mode: input.ssl_mode.clone(),
                schema_name: input.schema_name.clone(),
                tables_config_json: input.tables_config_json.clone(),
                sync_interval_secs: input.sync_interval_secs,
                enabled: input.enabled,
                last_synced_at: None,
                last_sync_status: None,
                last_sync_error: None,
                created_at: ms_to_dt(now_ms),
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Partially updates a warehouse source and returns the sanitized updated record.
    pub fn update_warehouse_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
        input: &UpdateWarehouseSourceInput,
        now: DateTime<Utc>,
    ) -> Result<SanitizedWarehouseSource, StorageError> {
        if let Some(ref dsn) = input.dsn_encrypted {
            if dsn.is_empty() {
                return Err(StorageError::InvalidInput(
                    "dsn_encrypted must not be empty".to_owned(),
                ));
            }
        }
        if let Some(interval) = input.sync_interval_secs {
            if interval < 0 {
                return Err(StorageError::InvalidInput(
                    "sync_interval_secs must be >= 0".to_owned(),
                ));
            }
        }
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let existing = conn
                .query_row(
                    "SELECT id, project_id, name, host, port, database_name, username, ssl_mode,
                            schema_name, tables_config_json, sync_interval_secs, enabled,
                            last_synced_at_ms, last_sync_status, last_sync_error,
                            created_at_ms, updated_at_ms, dsn_encrypted
                     FROM warehouse_sources
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, source_id],
                    map_source_with_ciphertext,
                )
                .optional()?
                .ok_or_else(|| {
                    StorageError::NotFound(format!("warehouse source {source_id} not found"))
                })?;

            let host = input.host.as_deref().unwrap_or(&existing.source.host);
            let port = input.port.unwrap_or(existing.source.port);
            let database_name = input
                .database_name
                .as_deref()
                .unwrap_or(&existing.source.database_name);
            let username = input
                .username
                .as_deref()
                .unwrap_or(&existing.source.username);
            let ssl_mode = input
                .ssl_mode
                .as_deref()
                .unwrap_or(&existing.source.ssl_mode);
            let dsn_encrypted = input
                .dsn_encrypted
                .as_deref()
                .unwrap_or(&existing.dsn_encrypted);
            if dsn_encrypted.is_empty() {
                return Err(StorageError::InvalidInput(
                    "dsn_encrypted must not be empty".to_owned(),
                ));
            }
            let schema_name = input
                .schema_name
                .as_deref()
                .unwrap_or(&existing.source.schema_name);
            let tables_config_json = input
                .tables_config_json
                .as_deref()
                .unwrap_or(&existing.source.tables_config_json);
            let sync_interval_secs = input
                .sync_interval_secs
                .unwrap_or(existing.source.sync_interval_secs);
            if sync_interval_secs < 0 {
                return Err(StorageError::InvalidInput(
                    "sync_interval_secs must be >= 0".to_owned(),
                ));
            }
            let enabled = input.enabled.unwrap_or(existing.source.enabled);

            conn.execute(
                "UPDATE warehouse_sources
                 SET host = ?1, port = ?2, database_name = ?3, username = ?4, ssl_mode = ?5,
                     dsn_encrypted = ?6, schema_name = ?7, tables_config_json = ?8,
                     sync_interval_secs = ?9, enabled = ?10, updated_at_ms = ?11
                 WHERE project_id = ?12 AND id = ?13",
                params![
                    host,
                    i64::from(port),
                    database_name,
                    username,
                    ssl_mode,
                    dsn_encrypted,
                    schema_name,
                    tables_config_json,
                    sync_interval_secs,
                    i64::from(enabled),
                    now_ms,
                    project_id,
                    source_id,
                ],
            )?;

            Ok(SanitizedWarehouseSource {
                id: existing.source.id,
                project_id: existing.source.project_id,
                name: existing.source.name,
                host: host.to_owned(),
                port,
                database_name: database_name.to_owned(),
                username: username.to_owned(),
                ssl_mode: ssl_mode.to_owned(),
                schema_name: schema_name.to_owned(),
                tables_config_json: tables_config_json.to_owned(),
                sync_interval_secs,
                enabled,
                last_synced_at: existing.source.last_synced_at,
                last_sync_status: existing.source.last_sync_status,
                last_sync_error: existing.source.last_sync_error,
                created_at: existing.source.created_at,
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Updates a warehouse source's sync status metadata after a sync attempt.
    pub fn update_warehouse_source_sync_status(
        &self,
        source_id: i64,
        status: &str,
        error: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<(), StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            conn.execute(
                "UPDATE warehouse_sources
                 SET last_synced_at_ms = ?1, last_sync_status = ?2, last_sync_error = ?3, updated_at_ms = ?1
                 WHERE id = ?4",
                params![now_ms, status, error, source_id],
            )?;
            Ok(())
        })
    }

    /// Deletes a warehouse source (cascading its sync state/runs) and optionally drops its `wh_*` tables.
    pub fn delete_warehouse_source(
        &self,
        project_id: ProjectId,
        source_id: i64,
        drop_tables: bool,
    ) -> Result<bool, StorageError> {
        self.with_core_writer(|conn| {
            let sqlite_tables: Vec<String> = {
                let mut stmt = conn.prepare(
                    "SELECT sqlite_table FROM warehouse_table_sync_state
                     WHERE project_id = ?1 AND source_id = ?2",
                )?;
                let tables = stmt
                    .query_map(params![project_id, source_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                tables
            };

            let deleted = conn.execute(
                "DELETE FROM warehouse_sources WHERE project_id = ?1 AND id = ?2",
                params![project_id, source_id],
            )?;
            if deleted == 0 {
                return Ok(false);
            }

            if drop_tables {
                for tbl in sqlite_tables {
                    if is_safe_warehouse_table_name(&tbl) {
                        let sql = format!("DROP TABLE IF EXISTS \"{tbl}\"");
                        conn.execute(&sql, [])?;
                    }
                }
            }
            Ok(true)
        })
    }

    /// Upserts per-table sync state inside `warehouse_table_sync_state`.
    pub fn upsert_warehouse_table_sync_state(
        &self,
        state: &WarehouseTableSyncState,
    ) -> Result<(), StorageError> {
        if !is_safe_warehouse_table_name(&state.sqlite_table) {
            return Err(StorageError::InvalidInput(format!(
                "invalid warehouse sqlite table name '{}'",
                state.sqlite_table
            )));
        }
        let synced_ms = state.last_synced_at.map(|d| d.timestamp_millis());
        self.with_core_writer(|conn| {
            conn.execute(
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
        })
    }

    /// Reads the persisted sync state for a single `(source_id, pg_schema, pg_table)`.
    pub fn get_warehouse_table_sync_state(
        &self,
        source_id: i64,
        pg_schema: &str,
        pg_table: &str,
    ) -> Result<Option<WarehouseTableSyncState>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT source_id, project_id, pg_schema, pg_table, sqlite_table, relation_type,
                            sync_mode, cursor_column, last_cursor_value, primary_key_json,
                            columns_json, row_count, last_synced_at_ms, last_status, last_error
                     FROM warehouse_table_sync_state
                     WHERE source_id = ?1 AND pg_schema = ?2 AND pg_table = ?3",
                    params![source_id, pg_schema, pg_table],
                    map_table_sync_state,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Lists all synced warehouse tables for `project_id`.
    pub fn list_synced_warehouse_tables(
        &self,
        project_id: ProjectId,
    ) -> Result<Vec<SyncedWarehouseTableInfo>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT st.source_id, src.name, st.pg_schema, st.pg_table, st.sqlite_table,
                        st.relation_type, st.sync_mode, st.cursor_column, st.last_cursor_value,
                        st.row_count, st.columns_json, st.last_synced_at_ms, st.last_status
                 FROM warehouse_table_sync_state st
                 JOIN warehouse_sources src ON src.id = st.source_id
                 WHERE st.project_id = ?1
                 ORDER BY st.sqlite_table ASC",
            )?;
            let rows = stmt
                .query_map([project_id], |r| {
                    let cols_json: String = r.get(10)?;
                    let columns = serde_json::from_str(&cols_json)
                        .unwrap_or_else(|_| serde_json::Value::Array(Vec::new()));
                    let synced_ms: Option<i64> = r.get(11)?;
                    Ok(SyncedWarehouseTableInfo {
                        source_id: r.get(0)?,
                        source_name: r.get(1)?,
                        pg_schema: r.get(2)?,
                        pg_table: r.get(3)?,
                        sqlite_table: r.get(4)?,
                        relation_type: r.get(5)?,
                        sync_mode: r.get(6)?,
                        cursor_column: r.get(7)?,
                        last_cursor_value: r.get(8)?,
                        row_count: r.get(9)?,
                        columns,
                        last_synced_at: synced_ms.map(ms_to_dt),
                        last_status: r.get(12)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Inserts a starting `running` record into `warehouse_sync_runs` and returns its run ID.
    pub fn start_warehouse_sync_run(
        &self,
        source_id: i64,
        project_id: ProjectId,
        table_name: &str,
        target_sqlite_table: &str,
        sync_mode: &str,
        now: DateTime<Utc>,
    ) -> Result<i64, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let id: i64 = conn.query_row(
                "INSERT INTO warehouse_sync_runs (
                     source_id, project_id, table_name, target_sqlite_table,
                     sync_mode, status, rows_synced, started_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'running', 0, ?6)
                 RETURNING id",
                params![
                    source_id,
                    project_id,
                    table_name,
                    target_sqlite_table,
                    sync_mode,
                    now_ms
                ],
                |r| r.get(0),
            )?;
            Ok(id)
        })
    }

    /// Finalizes a `warehouse_sync_runs` record as `'succeeded'` or `'failed'`.
    pub fn finish_warehouse_sync_run(
        &self,
        run_id: i64,
        status: &str,
        rows_synced: i64,
        cursor_value: Option<&str>,
        error_message: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<(), StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            conn.execute(
                "UPDATE warehouse_sync_runs
                 SET status = ?1, rows_synced = ?2, cursor_value = ?3,
                     error_message = ?4, finished_at_ms = ?5
                 WHERE id = ?6",
                params![
                    status,
                    rows_synced,
                    cursor_value,
                    error_message,
                    now_ms,
                    run_id
                ],
            )?;
            Ok(())
        })
    }

    /// Lists recent sync runs for `source_id`.
    pub fn list_warehouse_sync_runs(
        &self,
        source_id: i64,
        limit: usize,
    ) -> Result<Vec<WarehouseSyncRunRecord>, StorageError> {
        let cap = limit.clamp(1, 200) as i64;
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, source_id, project_id, table_name, target_sqlite_table,
                        sync_mode, status, rows_synced, cursor_value, error_message,
                        started_at_ms, finished_at_ms
                 FROM warehouse_sync_runs
                 WHERE source_id = ?1
                 ORDER BY started_at_ms DESC, id DESC
                 LIMIT ?2",
            )?;
            let rows = stmt
                .query_map(params![source_id, cap], |r| {
                    let finished_ms: Option<i64> = r.get(11)?;
                    Ok(WarehouseSyncRunRecord {
                        id: r.get(0)?,
                        source_id: r.get(1)?,
                        project_id: r.get(2)?,
                        table_name: r.get(3)?,
                        target_sqlite_table: r.get(4)?,
                        sync_mode: r.get(5)?,
                        status: r.get(6)?,
                        rows_synced: r.get(7)?,
                        cursor_value: r.get(8)?,
                        error_message: r.get(9)?,
                        started_at: ms_to_dt(r.get(10)?),
                        finished_at: finished_ms.map(ms_to_dt),
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }
}

fn validate_warehouse_source_name(name: &str) -> Result<(), StorageError> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return Err(StorageError::InvalidInput(
            "warehouse source name must be 1..=32 lowercase alphanumeric/underscore chars starting with [a-z]".to_owned(),
        ));
    }
    if !bytes[0].is_ascii_lowercase()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(StorageError::InvalidInput(
            "warehouse source name must match ^[a-z][a-z0-9_]{0,31}$".to_owned(),
        ));
    }
    Ok(())
}

fn is_safe_warehouse_table_name(name: &str) -> bool {
    name.starts_with("wh_")
        && name.len() <= 112
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn ms_to_dt(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)
}

fn map_sanitized_source(r: &rusqlite::Row<'_>) -> rusqlite::Result<SanitizedWarehouseSource> {
    let port_i64: i64 = r.get(4)?;
    let enabled_i64: i64 = r.get(11)?;
    let synced_ms: Option<i64> = r.get(12)?;
    Ok(SanitizedWarehouseSource {
        id: r.get(0)?,
        project_id: r.get(1)?,
        name: r.get(2)?,
        host: r.get(3)?,
        port: u16::try_from(port_i64).unwrap_or(5432),
        database_name: r.get(5)?,
        username: r.get(6)?,
        ssl_mode: r.get(7)?,
        schema_name: r.get(8)?,
        tables_config_json: r.get(9)?,
        sync_interval_secs: r.get(10)?,
        enabled: enabled_i64 != 0,
        last_synced_at: synced_ms.map(ms_to_dt),
        last_sync_status: r.get(13)?,
        last_sync_error: r.get(14)?,
        created_at: ms_to_dt(r.get(15)?),
        updated_at: ms_to_dt(r.get(16)?),
    })
}

fn map_source_with_ciphertext(
    r: &rusqlite::Row<'_>,
) -> rusqlite::Result<WarehouseSourceWithCiphertext> {
    let source = map_sanitized_source(r)?;
    let dsn_encrypted: Vec<u8> = r.get(17)?;
    Ok(WarehouseSourceWithCiphertext {
        source,
        dsn_encrypted,
    })
}

fn map_table_sync_state(r: &rusqlite::Row<'_>) -> rusqlite::Result<WarehouseTableSyncState> {
    let synced_ms: Option<i64> = r.get(12)?;
    Ok(WarehouseTableSyncState {
        source_id: r.get(0)?,
        project_id: r.get(1)?,
        pg_schema: r.get(2)?,
        pg_table: r.get(3)?,
        sqlite_table: r.get(4)?,
        relation_type: r.get(5)?,
        sync_mode: r.get(6)?,
        cursor_column: r.get(7)?,
        last_cursor_value: r.get(8)?,
        primary_key_json: r.get(9)?,
        columns_json: r.get(10)?,
        row_count: r.get(11)?,
        last_synced_at: synced_ms.map(ms_to_dt),
        last_status: r.get(13)?,
        last_error: r.get(14)?,
    })
}
