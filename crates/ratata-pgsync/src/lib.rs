//! Generic read-only external PostgreSQL Data Warehouse sync engine for Ratata.
//!
//! Features:
//! - Versioned ChaCha20-Poly1305 DSN encryption at rest (`RATATA_ENCRYPTION_KEY`) with project-bound
//!   AAD and zero secret leakage (`SecretDsn` zeroed on `Drop`, redacted `Debug`, generic parse errors).
//! - TLS (`tokio-postgres-rustls` + `aws_lc_rs` + `webpki-roots`) and local `sslmode=disable` support.
//! - Mandatory `BEGIN READ ONLY` + `SET LOCAL statement_timeout` + `SET LOCAL lock_timeout` + `ROLLBACK`.
//! - `pg_catalog` discovery across tables, partitioned tables, views, and materialized views.
//! - Bounded-memory streaming `FETCH 1000` cursor sync releasing SQLite write locks between batches.
//! - Atomic staging-table swaps (`__staging`) for full sync with guaranteed rollback cleanup on error.
//! - Watermark + primary-key `ON CONFLICT DO UPDATE` incremental refresh with schema evolution.
//! - Per-source concurrency guard (`PgSyncError::SyncInProgress`) for `ratata-server` routes.

#![forbid(unsafe_code)]

pub mod client;
pub mod coordinator;
pub mod crypto;
pub mod error;
pub mod ident;
pub mod models;
pub mod sync;
pub mod types;

pub use client::{
    PgClientConfig, PgReadOnlyClient, ReadOnlyTx, DEFAULT_CONNECT_TIMEOUT, DEFAULT_LOCK_TIMEOUT,
    DEFAULT_STATEMENT_TIMEOUT,
};
pub use coordinator::PgSyncCoordinator;
pub use crypto::{
    parse_and_redact_dsn, EncryptionKey, EncryptionKeySource, SanitizedPgMeta, SecretDsn,
    DSN_CIPHERTEXT_VERSION, DSN_MIN_CIPHERTEXT_LEN, DSN_NONCE_LEN, DSN_TAG_LEN,
    ENCRYPTION_KEY_ENV_VAR,
};
pub use error::PgSyncError;
pub use ident::{
    is_safe_sqlite_warehouse_table, make_sqlite_table_name, make_staging_table_name,
    quote_pg_ident, quote_sqlite_ident, validate_columns_no_ci_duplicates,
    validate_config_pg_ident, validate_pg_ident, validate_source_name, MAX_CONFIG_PG_IDENT_LEN,
    MAX_PG_IDENT_LEN, MAX_SQLITE_TABLE_NAME_LEN, STAGING_TABLE_SUFFIX,
};
pub use models::{
    CreateSourceRequest, PgColumnInfo, PgRelationType, PgTableSchema, SourceSyncReport,
    SyncedColumnMeta, TableSyncConfig, TableSyncMode, TableSyncResult, UpdateSourceRequest,
    WarehouseSourceView,
};
pub use sync::{discover_schema, sync_table, FETCH_BATCH_SIZE};
pub use types::{
    build_pg_cursor_declare_sql, build_sqlite_create_table_sql, build_sqlite_insert_sql,
    build_sqlite_upsert_sql, coerce_bool_to_sqlite, coerce_float_to_sqlite,
    coerce_numeric_to_sqlite, format_naive_timestamp, format_timestamptz, map_pg_column,
    map_pg_type, map_pg_type_with_array, pg_cursor_watermark_expr, pg_incremental_where_clause,
    pg_select_expr, PgColumnDecodeKind, SqliteAffinity,
};
