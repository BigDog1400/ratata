//! Error definitions for `ratata-pgsync`.
//!
//! All error variants are strictly designed to avoid leaking plaintext PostgreSQL DSNs,
//! passwords, encryption keys, or raw ciphertext into logs, API responses, or SQLite metadata.

use ratata_storage::StorageError;
use thiserror::Error;

/// Maximum UTF-8 byte length persisted into SQLite error status columns.
const MAX_PERSISTED_ERROR_BYTES: usize = 1024;

/// Unified error type for external PostgreSQL read-only warehouse sync operations.
#[derive(Debug, Error)]
pub enum PgSyncError {
    /// Generic parse/validation failure for a PostgreSQL DSN.
    ///
    /// Intentionally carries a static message so raw DSNs or credentials can never leak.
    #[error(
        "invalid postgres DSN: expected a valid TCP PostgreSQL connection string with host, database, and username"
    )]
    InvalidDsn,

    #[error("invalid encryption key: {0}")]
    InvalidEncryptionKey(String),

    #[error("failed to encrypt warehouse DSN")]
    EncryptionFailed,

    #[error("failed to decrypt warehouse DSN")]
    DecryptionFailed,

    #[error("invalid warehouse sync configuration: {0}")]
    InvalidConfig(String),

    #[error("invalid identifier: {0}")]
    InvalidIdentifier(String),

    #[error(
        "duplicate column name in relation '{table}': '{first}' and '{second}' collide case-insensitively in SQLite"
    )]
    DuplicateColumnName {
        table: String,
        first: String,
        second: String,
    },

    #[error("warehouse SQLite table collision on '{sqlite_table}'")]
    TableNameCollision { sqlite_table: String },

    #[error("warehouse source {source_id} sync already in progress")]
    SyncInProgress { source_id: i64 },

    #[error("not found: {0}")]
    NotFound(String),

    #[error("conflict: {0}")]
    Conflict(String),

    #[error(
        "postgres error ({host}:{port}, sqlstate={}): {message}",
        sqlstate.as_deref().unwrap_or("none")
    )]
    Postgres {
        sqlstate: Option<String>,
        message: String,
        host: String,
        port: u16,
    },

    #[error("postgres timeout ({host}:{port}): {message}")]
    Timeout {
        host: String,
        port: u16,
        message: String,
    },

    #[error("storage error: {0}")]
    Storage(#[from] StorageError),

    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("internal pgsync error: {0}")]
    Internal(String),
}

impl PgSyncError {
    /// Returns the PostgreSQL 5-character `SQLSTATE` code if this error came from PostgreSQL.
    pub fn sqlstate(&self) -> Option<&str> {
        match self {
            Self::Postgres { sqlstate, .. } => sqlstate.as_deref(),
            _ => None,
        }
    }

    /// Returns `true` if this error maps cleanly to HTTP `409 Conflict`.
    pub fn is_conflict(&self) -> bool {
        matches!(
            self,
            Self::SyncInProgress { .. }
                | Self::Conflict(_)
                | Self::TableNameCollision { .. }
                | Self::Storage(StorageError::Conflict(_))
        )
    }

    /// Returns `true` if this error maps cleanly to HTTP `404 Not Found`.
    pub fn is_not_found(&self) -> bool {
        matches!(
            self,
            Self::NotFound(_) | Self::Storage(StorageError::NotFound(_))
        )
    }

    /// Returns `true` if this error maps cleanly to HTTP `400 Bad Request`.
    pub fn is_invalid_input(&self) -> bool {
        matches!(
            self,
            Self::InvalidDsn
                | Self::InvalidEncryptionKey(_)
                | Self::InvalidConfig(_)
                | Self::InvalidIdentifier(_)
                | Self::DuplicateColumnName { .. }
                | Self::Storage(StorageError::InvalidInput(_))
        )
    }

    /// Returns `true` if this error represents an external PostgreSQL connect, statement (`57014`),
    /// or lock (`55P03`) timeout (maps cleanly to HTTP `504 Gateway Timeout`).
    pub fn is_timeout(&self) -> bool {
        match self {
            Self::Timeout { .. } => true,
            Self::Postgres {
                sqlstate: Some(code),
                ..
            } => code == "57014" || code == "55P03",
            _ => false,
        }
    }

    /// Returns `true` if this error originated from the external PostgreSQL upstream server
    /// (maps cleanly to HTTP `504` when [`Self::is_timeout`] is true, else HTTP `502 Bad Gateway`).
    pub fn is_upstream_error(&self) -> bool {
        matches!(self, Self::Postgres { .. } | Self::Timeout { .. })
    }

    /// Returns a bounded, secret-free error message safe for persisting in SQLite status columns.
    pub fn sanitized_message(&self) -> String {
        let raw = self.to_string();
        if raw.len() <= MAX_PERSISTED_ERROR_BYTES {
            return raw;
        }
        let mut end = MAX_PERSISTED_ERROR_BYTES;
        while end > 0 && !raw.is_char_boundary(end) {
            end -= 1;
        }
        let mut out = raw[..end].to_owned();
        out.push_str("...");
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn structured_timeout_and_upstream_classification() {
        let conn_timeout = PgSyncError::Timeout {
            host: "db.example.com".to_owned(),
            port: 5432,
            message: "connection timed out".to_owned(),
        };
        assert!(conn_timeout.is_timeout());
        assert!(conn_timeout.is_upstream_error());
        assert!(!conn_timeout.is_invalid_input());
        assert!(!conn_timeout.is_conflict());
        assert!(!conn_timeout.is_not_found());

        let stmt_timeout = PgSyncError::Postgres {
            sqlstate: Some("57014".to_owned()),
            message: "canceling statement due to statement timeout".to_owned(),
            host: "db.example.com".to_owned(),
            port: 5432,
        };
        assert!(stmt_timeout.is_timeout());
        assert!(stmt_timeout.is_upstream_error());

        let lock_timeout = PgSyncError::Postgres {
            sqlstate: Some("55P03".to_owned()),
            message: "canceling statement due to lock timeout".to_owned(),
            host: "db.example.com".to_owned(),
            port: 5432,
        };
        assert!(lock_timeout.is_timeout());
        assert!(lock_timeout.is_upstream_error());

        let pg_auth_err = PgSyncError::Postgres {
            sqlstate: Some("28P01".to_owned()),
            message: "password authentication failed".to_owned(),
            host: "db.example.com".to_owned(),
            port: 5432,
        };
        assert!(!pg_auth_err.is_timeout());
        assert!(pg_auth_err.is_upstream_error());

        let invalid_dsn = PgSyncError::InvalidDsn;
        assert!(!invalid_dsn.is_timeout());
        assert!(!invalid_dsn.is_upstream_error());
        assert!(invalid_dsn.is_invalid_input());
    }
}
