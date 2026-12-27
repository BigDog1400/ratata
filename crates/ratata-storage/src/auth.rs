//! Projects, API keys (SHA-256 + `subtle::ConstantTimeEq`), admin users, and sessions storage.

use crate::error::StorageError;
use crate::pool::Storage;
use chrono::{DateTime, Utc};
use rand::RngExt;
use ratata_core::ProjectId;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// Classification of an API key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApiKeyType {
    Public,
    Admin,
    Mcp,
}

impl ApiKeyType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Admin => "admin",
            Self::Mcp => "mcp",
        }
    }

    pub fn token_prefix(self) -> &'static str {
        match self {
            Self::Public => "rat_pk_",
            Self::Admin => "rat_sk_",
            Self::Mcp => "rat_mcp_",
        }
    }

    pub fn parse(s: &str) -> Result<Self, StorageError> {
        match s {
            "public" => Ok(Self::Public),
            "admin" | "secret" => Ok(Self::Admin),
            "mcp" => Ok(Self::Mcp),
            other => Err(StorageError::InvalidInput(format!(
                "invalid api key_type '{other}'"
            ))),
        }
    }
}

/// Newly generated API key material (plaintext `raw_key` must only be returned once to the caller).
#[derive(Clone)]
pub struct GeneratedApiKey {
    pub raw_key: String,
    pub key_prefix: String,
    pub key_last4: String,
    pub key_hash: [u8; 32],
}

impl std::fmt::Debug for GeneratedApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GeneratedApiKey")
            .field("raw_key", &"[REDACTED]")
            .field("key_prefix", &self.key_prefix)
            .field("key_last4", &self.key_last4)
            .finish()
    }
}

/// Generates a 256-bit cryptographically random API key (`rat_pk_`/`rat_sk_`/`rat_mcp_` + 64 hex chars).
pub fn generate_api_key(key_type: ApiKeyType) -> GeneratedApiKey {
    let mut entropy = [0u8; 32];
    rand::rng().fill(&mut entropy);
    let hex_part = hex::encode(entropy);
    let prefix = key_type.token_prefix();
    let raw_key = format!("{prefix}{hex_part}");
    let key_prefix = format!("{prefix}{}", &hex_part[..8]);
    let key_last4 = hex_part[hex_part.len() - 4..].to_owned();
    let key_hash = sha256_token(&raw_key);
    GeneratedApiKey {
        raw_key,
        key_prefix,
        key_last4,
        key_hash,
    }
}

/// Stored project record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRecord {
    pub id: ProjectId,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub timezone: String,
    pub retention_days: i64,
    pub replay_ttl_days: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Input parameters for creating a project.
#[derive(Debug, Clone)]
pub struct CreateProjectInput {
    pub name: String,
    pub slug: Option<String>,
    pub timezone: Option<String>,
    pub retention_days: Option<i64>,
    pub replay_ttl_days: Option<i64>,
}

/// Stored API key metadata (never includes plaintext key or SHA-256 hash in serialized output).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyRecord {
    pub id: i64,
    pub project_id: Option<ProjectId>,
    pub key_type: ApiKeyType,
    pub name: String,
    pub key_prefix: String,
    pub key_last4: String,
    pub created_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<DateTime<Utc>>,
}

/// Input parameters for inserting a pre-hashed API key.
#[derive(Debug, Clone)]
pub struct CreateApiKeyInput {
    pub project_id: Option<ProjectId>,
    pub key_type: ApiKeyType,
    pub name: String,
    pub key_prefix: String,
    pub key_last4: String,
    pub key_hash: [u8; 32],
}

/// Stored admin user record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminUserRecord {
    pub id: i64,
    pub email: String,
    pub password_hash: String,
    pub name: Option<String>,
    pub role: String,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Authenticated admin session metadata resolved from `admin_sessions JOIN admin_users`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdminSessionLookup {
    pub session_id: i64,
    pub user: AdminUserRecord,
    pub expires_at: DateTime<Utc>,
}

/// Computes the 32-byte SHA-256 digest of a raw API key or session token.
pub fn sha256_token(raw: &str) -> [u8; 32] {
    let digest = Sha256::digest(raw.as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Constant-time comparison of two 32-byte digests via `subtle::ConstantTimeEq`.
pub fn constant_time_hash_eq(a: &[u8], b: &[u8; 32]) -> bool {
    a.len() == 32 && bool::from(a.ct_eq(b.as_slice()))
}

impl Storage {
    /// Lists all projects ordered by `id ASC`.
    pub fn list_projects(&self) -> Result<Vec<ProjectRecord>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, name, slug, timezone, retention_days, replay_ttl_days, created_at_ms, updated_at_ms
                 FROM projects
                 ORDER BY id ASC",
            )?;
            let rows = stmt
                .query_map([], map_project_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Retrieves a single project by ID.
    pub fn get_project(
        &self,
        project_id: ProjectId,
    ) -> Result<Option<ProjectRecord>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, name, slug, timezone, retention_days, replay_ttl_days, created_at_ms, updated_at_ms
                     FROM projects WHERE id = ?1",
                    [project_id],
                    map_project_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Creates a new project with validated retention/TTL bounds.
    pub fn create_project(
        &self,
        input: &CreateProjectInput,
        now: DateTime<Utc>,
    ) -> Result<ProjectRecord, StorageError> {
        let name = input.name.trim();
        if name.is_empty() || name.chars().count() > 128 {
            return Err(StorageError::InvalidInput(
                "project name must be 1..=128 characters".to_owned(),
            ));
        }
        let slug = input
            .slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let timezone = input
            .timezone
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("UTC");
        let retention_days = input.retention_days.unwrap_or(90);
        if !(1..=3650).contains(&retention_days) {
            return Err(StorageError::InvalidInput(
                "retention_days must be between 1 and 3650".to_owned(),
            ));
        }
        let replay_ttl_days = input.replay_ttl_days.unwrap_or(7);
        if !(1..=365).contains(&replay_ttl_days) {
            return Err(StorageError::InvalidInput(
                "replay_ttl_days must be between 1 and 365".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: ProjectId = conn
                .query_row(
                    "INSERT INTO projects (name, slug, timezone, retention_days, replay_ttl_days, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
                     RETURNING id",
                    params![name, slug, timezone, retention_days, replay_ttl_days, now_ms],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_conflict(e, "project with that slug already exists")
                })?;

            Ok(ProjectRecord {
                id,
                name: name.to_owned(),
                slug,
                timezone: timezone.to_owned(),
                retention_days,
                replay_ttl_days,
                created_at: ms_to_dt(now_ms),
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Persists a newly generated API key (stores strictly its 32-byte SHA-256 hash).
    pub fn create_api_key(
        &self,
        input: &CreateApiKeyInput,
        now: DateTime<Utc>,
    ) -> Result<ApiKeyRecord, StorageError> {
        let name = input.name.trim();
        if name.is_empty() || name.chars().count() > 128 {
            return Err(StorageError::InvalidInput(
                "API key name must be 1..=128 characters".to_owned(),
            ));
        }
        if input.key_type == ApiKeyType::Public && input.project_id.is_none() {
            return Err(StorageError::InvalidInput(
                "public API keys must be bound to a project_id".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: i64 = conn
                .query_row(
                    "INSERT INTO api_keys (
                         project_id, key_type, name, key_prefix, key_last4, key_hash, created_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                     RETURNING id",
                    params![
                        input.project_id,
                        input.key_type.as_str(),
                        name,
                        input.key_prefix.as_str(),
                        input.key_last4.as_str(),
                        input.key_hash.as_slice(),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        "API key hash collision",
                        "project not found",
                    )
                })?;

            Ok(ApiKeyRecord {
                id,
                project_id: input.project_id,
                key_type: input.key_type,
                name: name.to_owned(),
                key_prefix: input.key_prefix.clone(),
                key_last4: input.key_last4.clone(),
                created_at: ms_to_dt(now_ms),
                last_used_at: None,
                revoked_at: None,
            })
        })
    }

    /// Lists API keys associated with `project_id` (active keys by default; optionally includes revoked).
    pub fn list_api_keys(
        &self,
        project_id: ProjectId,
        include_revoked: bool,
    ) -> Result<Vec<ApiKeyRecord>, StorageError> {
        self.with_reader(|conn| {
            let sql = if include_revoked {
                "SELECT id, project_id, key_type, name, key_prefix, key_last4, created_at_ms, last_used_at_ms, revoked_at_ms
                 FROM api_keys
                 WHERE project_id = ?1
                 ORDER BY created_at_ms DESC, id DESC"
            } else {
                "SELECT id, project_id, key_type, name, key_prefix, key_last4, created_at_ms, last_used_at_ms, revoked_at_ms
                 FROM api_keys
                 WHERE project_id = ?1 AND revoked_at_ms IS NULL
                 ORDER BY created_at_ms DESC, id DESC"
            };
            let mut stmt = conn.prepare(sql)?;
            let rows = stmt
                .query_map([project_id], map_api_key_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Revokes an active API key scoped to `project_id`. Returns `true` if a key was revoked.
    pub fn revoke_api_key(
        &self,
        project_id: ProjectId,
        key_id: i64,
        now: DateTime<Utc>,
    ) -> Result<bool, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let updated = conn.execute(
                "UPDATE api_keys
                 SET revoked_at_ms = ?1
                 WHERE id = ?2 AND project_id = ?3 AND revoked_at_ms IS NULL",
                params![now_ms, key_id, project_id],
            )?;
            Ok(updated > 0)
        })
    }

    /// Looks up an active (non-revoked) API key by its 32-byte SHA-256 digest and verifies
    /// the stored digest in constant time via `subtle::ConstantTimeEq`.
    pub fn lookup_active_api_key_by_hash(
        &self,
        sha256: &[u8; 32],
    ) -> Result<Option<ApiKeyRecord>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT id, project_id, key_type, name, key_prefix, key_last4, created_at_ms, last_used_at_ms, revoked_at_ms, key_hash
                 FROM api_keys
                 WHERE key_hash = ?1 AND revoked_at_ms IS NULL",
            )?;
            let row = stmt
                .query_row([sha256.as_slice()], |r| {
                    let stored_hash: Vec<u8> = r.get(9)?;
                    let rec = map_api_key_row(r)?;
                    Ok((rec, stored_hash))
                })
                .optional()?;
            match row {
                Some((rec, stored_hash)) if constant_time_hash_eq(&stored_hash, sha256) => {
                    Ok(Some(rec))
                }
                _ => Ok(None),
            }
        })
    }

    /// Verifies a raw API key string (hashes with SHA-256 + constant-time verify).
    pub fn verify_api_key(&self, raw_key: &str) -> Result<Option<ApiKeyRecord>, StorageError> {
        let hash = sha256_token(raw_key);
        self.lookup_active_api_key_by_hash(&hash)
    }

    /// Updates `last_used_at_ms` on an API key (best-effort audit timestamp).
    pub fn touch_api_key_last_used(
        &self,
        key_id: i64,
        now: DateTime<Utc>,
    ) -> Result<(), StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            conn.execute(
                "UPDATE api_keys SET last_used_at_ms = ?1 WHERE id = ?2",
                params![now_ms, key_id],
            )?;
            Ok(())
        })
    }

    /// Returns the total number of admin users (used by `/api/auth/setup` & `/api/auth/status`).
    pub fn count_admin_users(&self) -> Result<u64, StorageError> {
        self.with_reader(|conn| {
            let count: i64 =
                conn.query_row("SELECT COUNT(*) FROM admin_users", [], |r| r.get(0))?;
            Ok(count.max(0) as u64)
        })
    }

    /// Atomically creates the very first admin user inside a `BEGIN IMMEDIATE` transaction
    /// checking `COUNT(*) == 0` so concurrent `/api/auth/setup` calls cannot race!
    ///
    /// Returns `Err(StorageError::Conflict(_))` if any admin user already exists.
    pub fn create_initial_admin_user(
        &self,
        email: &str,
        password_hash: &str,
        name: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<AdminUserRecord, StorageError> {
        let normalized_email = validate_admin_email(email)?;
        if password_hash.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "password_hash must not be empty".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let count: i64 =
                tx.query_row("SELECT COUNT(*) FROM admin_users", [], |r| r.get(0))?;
            if count > 0 {
                return Err(StorageError::Conflict(
                    "initial admin setup already completed".to_owned(),
                ));
            }
            let id: i64 = tx
                .query_row(
                    "INSERT INTO admin_users (email, password_hash, name, role, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, 'admin', ?4, ?4)
                     RETURNING id",
                    params![normalized_email.as_str(), password_hash, name, now_ms],
                    |r| r.get(0),
                )
                .map_err(|e| StorageError::from_sqlite_conflict(e, "admin user already exists"))?;
            tx.commit()?;

            Ok(AdminUserRecord {
                id,
                email: normalized_email,
                password_hash: password_hash.to_owned(),
                name: name.map(ToOwned::to_owned),
                role: "admin".to_owned(),
                created_at: ms_to_dt(now_ms),
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Creates an admin user (rejecting duplicate email with `StorageError::Conflict`).
    pub fn create_admin_user(
        &self,
        email: &str,
        password_hash: &str,
        name: Option<&str>,
        now: DateTime<Utc>,
    ) -> Result<AdminUserRecord, StorageError> {
        let normalized_email = validate_admin_email(email)?;
        if password_hash.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "password_hash must not be empty".to_owned(),
            ));
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: i64 = conn
                .query_row(
                    "INSERT INTO admin_users (email, password_hash, name, role, created_at_ms, updated_at_ms)
                     VALUES (?1, ?2, ?3, 'admin', ?4, ?4)
                     RETURNING id",
                    params![normalized_email.as_str(), password_hash, name, now_ms],
                    |r| r.get(0),
                )
                .map_err(|e| StorageError::from_sqlite_conflict(e, "admin user already exists"))?;

            Ok(AdminUserRecord {
                id,
                email: normalized_email,
                password_hash: password_hash.to_owned(),
                name: name.map(ToOwned::to_owned),
                role: "admin".to_owned(),
                created_at: ms_to_dt(now_ms),
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Finds an admin user by email (case-insensitive).
    pub fn find_admin_user_by_email(
        &self,
        email: &str,
    ) -> Result<Option<AdminUserRecord>, StorageError> {
        let trimmed = email.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, email, password_hash, name, role, created_at_ms, updated_at_ms
                     FROM admin_users
                     WHERE email = ?1 COLLATE NOCASE",
                    [trimmed],
                    map_admin_user_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Creates a new DB-backed admin session storing the 32-byte SHA-256 hash of the session token.
    pub fn create_admin_session(
        &self,
        user_id: i64,
        token_hash: &[u8; 32],
        expires_at: DateTime<Utc>,
        now: DateTime<Utc>,
    ) -> Result<i64, StorageError> {
        let now_ms = now.timestamp_millis();
        let exp_ms = expires_at.timestamp_millis();
        self.with_core_writer(|conn| {
            let id: i64 = conn
                .query_row(
                    "INSERT INTO admin_sessions (user_id, token_hash, expires_at_ms, created_at_ms, last_seen_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?4)
                     RETURNING id",
                    params![user_id, token_hash.as_slice(), exp_ms, now_ms],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        "session token hash collision",
                        "admin user not found",
                    )
                })?;
            Ok(id)
        })
    }

    /// Looks up a non-expired admin session by its 32-byte SHA-256 token hash with constant-time check.
    pub fn lookup_admin_session(
        &self,
        token_hash: &[u8; 32],
        now: DateTime<Utc>,
    ) -> Result<Option<AdminSessionLookup>, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_reader(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT s.id, s.token_hash, s.expires_at_ms,
                        u.id, u.email, u.password_hash, u.name, u.role, u.created_at_ms, u.updated_at_ms
                 FROM admin_sessions s
                 JOIN admin_users u ON u.id = s.user_id
                 WHERE s.token_hash = ?1 AND s.expires_at_ms > ?2",
            )?;
            let row = stmt
                .query_row(params![token_hash.as_slice(), now_ms], |r| {
                    let session_id: i64 = r.get(0)?;
                    let stored_hash: Vec<u8> = r.get(1)?;
                    let expires_at_ms: i64 = r.get(2)?;
                    let user = AdminUserRecord {
                        id: r.get(3)?,
                        email: r.get(4)?,
                        password_hash: r.get(5)?,
                        name: r.get(6)?,
                        role: r.get(7)?,
                        created_at: ms_to_dt(r.get(8)?),
                        updated_at: ms_to_dt(r.get(9)?),
                    };
                    Ok((session_id, stored_hash, expires_at_ms, user))
                })
                .optional()?;
            match row {
                Some((session_id, stored_hash, expires_at_ms, user))
                    if constant_time_hash_eq(&stored_hash, token_hash) =>
                {
                    Ok(Some(AdminSessionLookup {
                        session_id,
                        user,
                        expires_at: ms_to_dt(expires_at_ms),
                    }))
                }
                _ => Ok(None),
            }
        })
    }

    /// Deletes an admin session by its 32-byte SHA-256 token hash (logout).
    pub fn delete_admin_session(&self, token_hash: &[u8; 32]) -> Result<bool, StorageError> {
        self.with_core_writer(|conn| {
            let deleted = conn.execute(
                "DELETE FROM admin_sessions WHERE token_hash = ?1",
                [token_hash.as_slice()],
            )?;
            Ok(deleted > 0)
        })
    }
}

fn validate_admin_email(email: &str) -> Result<String, StorageError> {
    let trimmed = email.trim().to_lowercase();
    if trimmed.is_empty() || trimmed.len() > 254 || !trimmed.contains('@') {
        return Err(StorageError::InvalidInput(
            "invalid admin email address".to_owned(),
        ));
    }
    Ok(trimmed)
}

fn ms_to_dt(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)
}

fn map_project_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRecord> {
    Ok(ProjectRecord {
        id: r.get(0)?,
        name: r.get(1)?,
        slug: r.get(2)?,
        timezone: r.get(3)?,
        retention_days: r.get(4)?,
        replay_ttl_days: r.get(5)?,
        created_at: ms_to_dt(r.get(6)?),
        updated_at: ms_to_dt(r.get(7)?),
    })
}

fn map_api_key_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ApiKeyRecord> {
    let key_type_str: String = r.get(2)?;
    let key_type = match key_type_str.as_str() {
        "public" => ApiKeyType::Public,
        "admin" => ApiKeyType::Admin,
        "mcp" => ApiKeyType::Mcp,
        other => {
            return Err(rusqlite::Error::FromSqlConversionFailure(
                2,
                rusqlite::types::Type::Text,
                Box::new(StorageError::Internal(format!(
                    "unknown key_type '{other}'"
                ))),
            ))
        }
    };
    let last_used_ms: Option<i64> = r.get(7)?;
    let revoked_ms: Option<i64> = r.get(8)?;
    Ok(ApiKeyRecord {
        id: r.get(0)?,
        project_id: r.get(1)?,
        key_type,
        name: r.get(3)?,
        key_prefix: r.get(4)?,
        key_last4: r.get(5)?,
        created_at: ms_to_dt(r.get(6)?),
        last_used_at: last_used_ms.map(ms_to_dt),
        revoked_at: revoked_ms.map(ms_to_dt),
    })
}

fn map_admin_user_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AdminUserRecord> {
    Ok(AdminUserRecord {
        id: r.get(0)?,
        email: r.get(1)?,
        password_hash: r.get(2)?,
        name: r.get(3)?,
        role: r.get(4)?,
        created_at: ms_to_dt(r.get(5)?),
        updated_at: ms_to_dt(r.get(6)?),
    })
}
