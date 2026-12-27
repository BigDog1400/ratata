//! Domain models, sync configuration types, and sanitized API views for `ratata-pgsync`.

use crate::crypto::SecretDsn;
use crate::error::PgSyncError;
use chrono::{DateTime, Utc};
use ratata_core::ProjectId;
use ratata_storage::SanitizedWarehouseSource;
use serde::{Deserialize, Serialize};

/// Sync strategy for an individual PostgreSQL table or view.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TableSyncMode {
    /// Streams all rows into `wh_<src>_<tbl>__staging` and atomically swaps into `wh_<src>_<tbl>`.
    #[default]
    Full,
    /// Uses a validated cursor watermark and primary-key `ON CONFLICT DO UPDATE` incremental refresh.
    Incremental,
}

impl TableSyncMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Incremental => "incremental",
        }
    }
}

/// PostgreSQL catalog relation kind discovered from `pg_catalog.pg_class`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PgRelationType {
    Table,
    View,
    MaterializedView,
}

impl PgRelationType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Table => "table",
            Self::View => "view",
            Self::MaterializedView => "materialized_view",
        }
    }

    pub fn from_catalog_str(s: &str) -> Self {
        match s {
            "view" => Self::View,
            "materialized_view" => Self::MaterializedView,
            _ => Self::Table,
        }
    }
}

fn deserialize_primary_key<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum PrimaryKeyInput {
        Single(String),
        Multiple(Vec<String>),
    }

    match Option::<PrimaryKeyInput>::deserialize(deserializer)? {
        None => Ok(Vec::new()),
        Some(PrimaryKeyInput::Single(col)) => Ok(vec![col]),
        Some(PrimaryKeyInput::Multiple(cols)) => Ok(cols),
    }
}

/// Per-table synchronization configuration stored inside `warehouse_sources.tables_config_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableSyncConfig {
    /// PostgreSQL table, view, or materialized view name.
    #[serde(alias = "table_name")]
    pub table: String,
    /// Optional PostgreSQL schema override (defaults to the source's `schema_name`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// Sync mode (`"full"` or `"incremental"`).
    #[serde(default)]
    pub sync_mode: TableSyncMode,
    /// Cursor column name required for incremental sync (e.g., `"updated_at"` or `"id"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor_column: Option<String>,
    /// Optional explicit primary key columns (useful for views or tables without a PG PK).
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_primary_key"
    )]
    pub primary_key: Vec<String>,
}

impl TableSyncConfig {
    /// Creates a full-sync configuration for `table`.
    pub fn full(table: impl Into<String>) -> Self {
        Self {
            table: table.into(),
            schema: None,
            sync_mode: TableSyncMode::Full,
            cursor_column: None,
            primary_key: Vec::new(),
        }
    }

    /// Creates an incremental-sync configuration for `table` with `cursor_column` and optional `primary_key`.
    pub fn incremental(
        table: impl Into<String>,
        cursor_column: impl Into<String>,
        primary_key: Vec<String>,
    ) -> Self {
        Self {
            table: table.into(),
            schema: None,
            sync_mode: TableSyncMode::Incremental,
            cursor_column: Some(cursor_column.into()),
            primary_key,
        }
    }
}

/// Discovered column metadata from `pg_catalog.pg_attribute` + `pg_type` + `pg_index`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PgColumnInfo {
    pub name: String,
    pub pg_type_name: String,
    pub pg_formatted_type: String,
    pub sqlite_type: String,
    pub is_nullable: bool,
    pub is_primary_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pk_ordinal: Option<usize>,
    /// True when `pg_type.typcategory = 'A' AND pg_type.typelem <> 0` (after unwrapping domains).
    #[serde(default)]
    pub is_array: bool,
}

/// Discovered PostgreSQL relation and its columns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PgTableSchema {
    pub schema: String,
    pub name: String,
    pub relation_type: PgRelationType,
    pub columns: Vec<PgColumnInfo>,
}

impl PgTableSchema {
    /// Returns the discovered primary key column names ordered by their PG PK index ordinal.
    pub fn primary_key_columns(&self) -> Vec<String> {
        let mut pk_cols: Vec<(usize, usize, &str)> = self
            .columns
            .iter()
            .enumerate()
            .filter(|(_, c)| c.is_primary_key)
            .map(|(idx, c)| (c.pk_ordinal.unwrap_or(usize::MAX), idx, c.name.as_str()))
            .collect();
        pk_cols.sort_by_key(|&(ord, idx, _)| (ord, idx));
        pk_cols
            .into_iter()
            .map(|(_, _, name)| name.to_owned())
            .collect()
    }
}

/// Persisted column descriptor written into `warehouse_table_sync_state.columns_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncedColumnMeta {
    pub name: String,
    pub pg_type: String,
    pub sqlite_type: String,
    pub nullable: bool,
    pub primary_key: bool,
}

/// Request payload to create an external PostgreSQL warehouse source.
///
/// `Debug` is safe because [`SecretDsn`] always redacts itself.
#[derive(Debug)]
pub struct CreateSourceRequest {
    pub name: String,
    pub dsn: SecretDsn,
    pub schema_name: String,
    pub tables: Vec<TableSyncConfig>,
    pub sync_interval_secs: i64,
    pub enabled: bool,
}

/// Request payload to partially update an external PostgreSQL warehouse source.
///
/// `Debug` is safe because [`SecretDsn`] always redacts itself.
#[derive(Debug, Default)]
pub struct UpdateSourceRequest {
    pub dsn: Option<SecretDsn>,
    pub schema_name: Option<String>,
    pub tables: Option<Vec<TableSyncConfig>>,
    pub sync_interval_secs: Option<i64>,
    pub enabled: Option<bool>,
}

/// Publicly inspectable, sanitized external PostgreSQL warehouse source view.
///
/// Never exposes plaintext DSN, password, query parameters, or encrypted ciphertext.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WarehouseSourceView {
    pub id: i64,
    pub project_id: ProjectId,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub database_name: String,
    pub username: String,
    pub ssl_mode: String,
    pub schema_name: String,
    pub tables: Vec<TableSyncConfig>,
    pub sync_interval_secs: i64,
    #[serde(default)]
    pub sync_interval_minutes: i64,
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

impl WarehouseSourceView {
    /// Converts a stored [`SanitizedWarehouseSource`] into an API-ready [`WarehouseSourceView`].
    pub fn from_storage(src: SanitizedWarehouseSource) -> Result<Self, PgSyncError> {
        let tables: Vec<TableSyncConfig> = if src.tables_config_json.trim().is_empty() {
            Vec::new()
        } else {
            serde_json::from_str(&src.tables_config_json)?
        };
        Ok(Self {
            id: src.id,
            project_id: src.project_id,
            name: src.name,
            host: src.host,
            port: src.port,
            database_name: src.database_name,
            username: src.username,
            ssl_mode: src.ssl_mode,
            schema_name: src.schema_name,
            tables,
            sync_interval_secs: src.sync_interval_secs,
            sync_interval_minutes: src.sync_interval_secs / 60,
            enabled: src.enabled,
            last_synced_at: src.last_synced_at,
            last_sync_status: src.last_sync_status,
            last_sync_error: src.last_sync_error,
            created_at: src.created_at,
            updated_at: src.updated_at,
        })
    }
}

/// Per-table outcome returned inside [`SourceSyncReport`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TableSyncResult {
    pub pg_schema: String,
    pub pg_table: String,
    pub sqlite_table: String,
    pub relation_type: PgRelationType,
    pub sync_mode: TableSyncMode,
    pub rows_synced: u64,
    pub total_rows: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cursor_value: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Summary report returned by `POST /api/admin/projects/{pid}/warehouse/sources/{sid}/sync`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceSyncReport {
    pub source_id: i64,
    pub source_name: String,
    pub status: String,
    pub elapsed_ms: u64,
    pub tables: Vec<TableSyncResult>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_sync_config_accepts_table_name_alias_and_string_or_array_primary_key() {
        let single_pk: TableSyncConfig = serde_json::from_str(
            r#"{"table_name":"orders","sync_mode":"incremental","cursor_column":"updated_at","primary_key":"id"}"#,
        )
        .expect("single string primary_key and table_name alias");
        assert_eq!(single_pk.table, "orders");
        assert_eq!(single_pk.sync_mode, TableSyncMode::Incremental);
        assert_eq!(single_pk.cursor_column.as_deref(), Some("updated_at"));
        assert_eq!(single_pk.primary_key, vec!["id".to_owned()]);

        // Serialization remains canonical Vec<String>
        let serialized = serde_json::to_value(&single_pk).expect("serialize");
        assert_eq!(serialized["table"], serde_json::json!("orders"));
        assert_eq!(serialized["primary_key"], serde_json::json!(["id"]));

        let multi_pk: TableSyncConfig =
            serde_json::from_str(r#"{"table":"orders","primary_key":["tenant_id","id"]}"#)
                .expect("array primary_key");
        assert_eq!(multi_pk.primary_key, vec!["tenant_id", "id"]);

        let null_pk: TableSyncConfig =
            serde_json::from_str(r#"{"table_name":"customers","primary_key":null}"#)
                .expect("null primary_key");
        assert!(null_pk.primary_key.is_empty());

        let omitted_pk: TableSyncConfig =
            serde_json::from_str(r#"{"table_name":"customers"}"#).expect("omitted primary_key");
        assert!(omitted_pk.primary_key.is_empty());

        // Malicious SQLi string is preserved verbatim so validate_config_pg_ident rejects it
        let sqli_pk: TableSyncConfig =
            serde_json::from_str(r#"{"table_name":"orders","primary_key":"id; DROP TABLE x"}"#)
                .expect("deserialize raw string for downstream validation");
        assert_eq!(sqli_pk.primary_key, vec!["id; DROP TABLE x".to_owned()]);
        assert!(
            crate::ident::validate_config_pg_ident(&sqli_pk.primary_key[0], "primary_key").is_err()
        );

        // Non-string/non-array rejected
        assert!(
            serde_json::from_str::<TableSyncConfig>(r#"{"table":"orders","primary_key":123}"#)
                .is_err()
        );
    }
}
