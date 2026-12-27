//! Storage error definitions for `ratata-storage`.

use thiserror::Error;

/// Unified error type returned by [`crate::Storage`] operations.
#[derive(Debug, Error)]
pub enum StorageError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),

    #[error("json serialization error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("experiment stats error: {0}")]
    Stats(#[from] ratata_core::StatsError),

    #[error("property codec error: {0}")]
    Codec(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("conflict: {0}")]
    Conflict(String),

    #[error("invalid input: {0}")]
    InvalidInput(String),

    #[error("internal storage error: {0}")]
    Internal(String),
}

impl StorageError {
    /// Converts SQLite unique / primary-key constraint violations into [`StorageError::Conflict`].
    pub(crate) fn from_sqlite_conflict(
        err: rusqlite::Error,
        conflict_msg: impl Into<String>,
    ) -> Self {
        if let rusqlite::Error::SqliteFailure(ref code, _) = err {
            if matches!(
                code.extended_code.get(),
                rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                    | rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
            ) || (code.code == rusqlite::ErrorCode::ConstraintViolation
                && err.to_string().contains("UNIQUE"))
            {
                return Self::Conflict(conflict_msg.into());
            }
        }
        Self::Sqlite(err)
    }

    /// Converts SQLite foreign-key constraint violations into [`StorageError::NotFound`].
    pub(crate) fn from_sqlite_fk_or_conflict(
        err: rusqlite::Error,
        conflict_msg: impl Into<String>,
        fk_msg: impl Into<String>,
    ) -> Self {
        if let rusqlite::Error::SqliteFailure(ref code, _) = err {
            let ext = code.extended_code.get();
            if ext == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY {
                return Self::NotFound(fk_msg.into());
            }
            if matches!(
                ext,
                rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE
                    | rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY
            ) {
                return Self::Conflict(conflict_msg.into());
            }
        }
        Self::Sqlite(err)
    }
}
