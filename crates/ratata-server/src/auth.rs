//! Authentication, Argon2id password hashing (256 MB RAM safe), HMAC-SHA256 signed session
//! cookies, bounded positive-only `KeyCache` with instant revocation, and strict Public/Admin
//! key isolation extractors & middleware.

use crate::error::{run_storage, ApiError};
use crate::state::AppState;
use argon2::{Algorithm, Argon2, Params, PasswordHash, PasswordHasher, PasswordVerifier, Version};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::header::{self, HeaderName};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{Duration as ChronoDuration, Utc};
use cookie::{Cookie, SameSite};
use hmac::{Hmac, KeyInit, Mac};
use rand::RngExt;
use ratata_core::ProjectId;
use ratata_mcp::McpAuthContext;
use ratata_storage::{sha256_token, ApiKeyRecord, ApiKeyType, Storage};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use tokio::sync::Semaphore;

/// HTTP header carrying a public Ratata project API key.
pub const X_RATATA_API_KEY: &str = "x-ratata-api-key";
/// Session cookie name for admin dashboard sessions.
pub const SESSION_COOKIE_NAME: &str = "ratata_session";
/// Session cookie & DB session TTL (7 days).
pub const SESSION_TTL_SECS: i64 = 604_800;

/// Argon2id parameters tuned strictly for 256 MB RAM (`19 MiB`, `t=2`, `p=1` — OWASP recommended min).
pub const ARGON2_M_COST_KIB: u32 = 19_456;
pub const ARGON2_T_COST: u32 = 2;
pub const ARGON2_P_COST: u32 = 1;
/// Max concurrent Argon2id hash/verify calls (`2 * 19 MiB = 38 MiB` peak transient RAM).
pub const MAX_CONCURRENT_ARGON2: usize = 2;

/// Hard entry cap on [`KeyCache`] (positive-only cache: misses are NEVER cached).
pub const MAX_KEY_CACHE_ENTRIES: usize = 512;
/// TTL for cached active API keys (revocation additionally invalidates immediately!).
pub const KEY_CACHE_TTL: Duration = Duration::from_secs(10);

const COOKIE_KDF_DOMAIN: &[u8] = b"ratata-session-cookie-hmac-v1:";

type HmacSha256 = Hmac<Sha256>;

/// 256-bit HMAC-SHA256 signing key for `ratata_session` cookies (domain-separated from DSN key).
#[derive(Clone)]
pub struct CookieSigningKey {
    bytes: [u8; 32],
}

impl fmt::Debug for CookieSigningKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("CookieSigningKey(\"[REDACTED]\")")
    }
}

impl Drop for CookieSigningKey {
    fn drop(&mut self) {
        self.bytes.fill(0);
        std::hint::black_box(&self.bytes);
    }
}

impl CookieSigningKey {
    /// Derives a domain-separated 32-byte HMAC-SHA256 signing key from `RATATA_ENCRYPTION_KEY`,
    /// or generates an ephemeral 32-byte CSPRNG key when unset/empty.
    pub fn from_optional_master(master: Option<&str>) -> Self {
        match master.map(str::trim).filter(|s| !s.is_empty()) {
            Some(trimmed) => {
                let mut hasher = Sha256::new();
                hasher.update(COOKIE_KDF_DOMAIN);
                hasher.update(trimmed.as_bytes());
                let digest = hasher.finalize();
                let mut bytes = [0u8; 32];
                bytes.copy_from_slice(&digest);
                Self { bytes }
            }
            None => {
                let mut bytes = [0u8; 32];
                rand::rng().fill(&mut bytes);
                Self { bytes }
            }
        }
    }

    /// Generates a fresh 32-byte CSPRNG session token, signs it with HMAC-SHA256, and returns
    /// `(signed_cookie_value, sha256_db_token_hash)`.
    pub fn issue_session_token(&self) -> (String, [u8; 32]) {
        let mut raw = [0u8; 32];
        rand::rng().fill(&mut raw);
        let token_b64 = URL_SAFE_NO_PAD.encode(raw);
        let sig_b64 = self.sign_token_b64(&token_b64);
        let db_hash = sha256_token(&token_b64);
        (format!("{token_b64}.{sig_b64}"), db_hash)
    }

    /// Verifies a signed cookie value `<token_b64url>.<hmac_sha256_b64url>` in constant time
    /// via `subtle::ConstantTimeEq` BEFORE hitting SQLite. Returns `Some(sha256_db_token_hash)`
    /// iff the format and HMAC signature are valid.
    pub fn verify_session_cookie(&self, cookie_val: &str) -> Option<[u8; 32]> {
        let (token_b64, sig_b64) = cookie_val.split_once('.')?;
        if token_b64.is_empty() || sig_b64.is_empty() || sig_b64.contains('.') {
            return None;
        }
        let raw_token = URL_SAFE_NO_PAD.decode(token_b64).ok()?;
        if raw_token.len() != 32 {
            return None;
        }
        let provided_sig = URL_SAFE_NO_PAD.decode(sig_b64).ok()?;
        if provided_sig.len() != 32 {
            return None;
        }

        let expected_sig = self.compute_mac(token_b64.as_bytes());
        if bool::from(provided_sig.as_slice().ct_eq(&expected_sig)) {
            Some(sha256_token(token_b64))
        } else {
            None
        }
    }

    fn sign_token_b64(&self, token_b64: &str) -> String {
        let mac = self.compute_mac(token_b64.as_bytes());
        URL_SAFE_NO_PAD.encode(mac)
    }

    fn compute_mac(&self, msg: &[u8]) -> [u8; 32] {
        let mut mac =
            HmacSha256::new_from_slice(&self.bytes).expect("HMAC-SHA256 accepts any 32-byte key");
        mac.update(msg);
        let bytes = mac.finalize().into_bytes();
        let mut out = [0u8; 32];
        out.copy_from_slice(&bytes);
        out
    }
}

/// Memory-bounded Argon2id password hasher/verifier gated by `Semaphore(2)` + `spawn_blocking`,
/// with a precomputed dummy PHC hash to prevent user-enumeration timing oracles on login.
#[derive(Clone)]
pub struct PasswordService {
    semaphore: Arc<Semaphore>,
    dummy_phc: Arc<String>,
}

impl fmt::Debug for PasswordService {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PasswordService")
            .field("m_cost_kib", &ARGON2_M_COST_KIB)
            .field("t_cost", &ARGON2_T_COST)
            .field("p_cost", &ARGON2_P_COST)
            .finish()
    }
}

impl PasswordService {
    /// Initializes [`PasswordService`] and precomputes a valid Argon2id dummy PHC hash.
    pub fn new() -> Result<Self, ApiError> {
        let dummy = hash_password_sync("ratata-dummy-timing-oracle-guard")?;
        Ok(Self {
            semaphore: Arc::new(Semaphore::new(MAX_CONCURRENT_ARGON2)),
            dummy_phc: Arc::new(dummy),
        })
    }

    /// Hashes `password` with Argon2id (`19 MiB, t=2, p=1`) inside `spawn_blocking`.
    ///
    /// Moves `permit` INTO the blocking closure as its first local binding so aborting/dropping
    /// the async request future NEVER releases the semaphore while 19 MiB Argon2id is still running.
    pub async fn hash_password(&self, password: String) -> Result<String, ApiError> {
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::internal("password service unavailable"))?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            hash_password_sync(&password)
        })
        .await?
    }

    /// Verifies `password` against `phc_hash` inside `spawn_blocking`.
    ///
    /// Moves `permit` INTO the blocking closure as its first local binding so aborting/dropping
    /// the async request future NEVER releases the semaphore while 19 MiB Argon2id is still running.
    pub async fn verify_password(
        &self,
        password: String,
        phc_hash: String,
    ) -> Result<bool, ApiError> {
        let permit = self
            .semaphore
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ApiError::internal("password service unavailable"))?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            verify_password_sync(&password, &phc_hash)
        })
        .await?
    }

    /// Performs a dummy Argon2id verification on unknown email addresses so login response
    /// latency does not reveal whether an email exists.
    pub async fn dummy_verify(&self, password: String) -> Result<(), ApiError> {
        let dummy = (*self.dummy_phc).clone();
        let _ = self.verify_password(password, dummy).await?;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn available_permits(&self) -> usize {
        self.semaphore.available_permits()
    }
}

fn build_argon2() -> Result<Argon2<'static>, ApiError> {
    let params = Params::new(ARGON2_M_COST_KIB, ARGON2_T_COST, ARGON2_P_COST, None)
        .map_err(|_| ApiError::internal("failed to construct argon2 parameters"))?;
    Ok(Argon2::new(Algorithm::Argon2id, Version::V0x13, params))
}

fn hash_password_sync(password: &str) -> Result<String, ApiError> {
    let argon2 = build_argon2()?;
    let hash = argon2
        .hash_password(password.as_bytes())
        .map_err(|_| ApiError::internal("password hashing failed"))?;
    Ok(hash.to_string())
}

fn verify_password_sync(password: &str, phc_hash: &str) -> Result<bool, ApiError> {
    let Ok(parsed) = PasswordHash::new(phc_hash) else {
        return Ok(false);
    };
    let argon2 = build_argon2()?;
    Ok(argon2.verify_password(password.as_bytes(), &parsed).is_ok())
}

/// Validates an admin email address for `/api/auth/setup` and env bootstrap.
pub fn validate_email(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 254 {
        return Err(ApiError::bad_request(
            "email must be between 1 and 254 characters",
        ));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(ApiError::bad_request(
            "email must not contain whitespace or control characters",
        ));
    }
    let Some((local, domain)) = trimmed.split_once('@') else {
        return Err(ApiError::bad_request("invalid email address"));
    };
    if local.is_empty() || domain.is_empty() || domain.contains('@') {
        return Err(ApiError::bad_request("invalid email address"));
    }
    Ok(trimmed.to_lowercase())
}

/// Validates an admin password (`8..=1024` bytes) for `/api/auth/setup` and env bootstrap.
pub fn validate_password(password: &str) -> Result<(), ApiError> {
    let len = password.len();
    if !(8..=1024).contains(&len) {
        return Err(ApiError::bad_request(
            "password must be between 8 and 1024 bytes",
        ));
    }
    Ok(())
}

/// Bounded, positive-only API key cache (`<= 512` entries, `10 s` TTL) with instant eviction on
/// revoke and a monotonic revocation `generation` fence preventing TOCTOU stale re-insertion.
///
/// Misses are NEVER cached so unauthenticated floods cannot evict valid active keys!
#[derive(Clone)]
pub struct KeyCache {
    inner: Arc<RwLock<KeyCacheInner>>,
}

struct KeyCacheInner {
    generation: u64,
    entries: HashMap<[u8; 32], CachedApiKey>,
}

impl Default for KeyCache {
    fn default() -> Self {
        Self {
            inner: Arc::new(RwLock::new(KeyCacheInner {
                generation: 0,
                entries: HashMap::new(),
            })),
        }
    }
}

#[derive(Clone)]
struct CachedApiKey {
    record: ApiKeyRecord,
    cached_at: Instant,
}

impl fmt::Debug for KeyCache {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (len, generation) = self
            .inner
            .read()
            .map(|g| (g.entries.len(), g.generation))
            .unwrap_or((0, 0));
        f.debug_struct("KeyCache")
            .field("entries", &len)
            .field("generation", &generation)
            .finish()
    }
}

impl KeyCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns the current monotonic revocation generation counter.
    pub fn generation(&self) -> u64 {
        self.inner.read().map(|g| g.generation).unwrap_or(0)
    }

    /// Returns a cached active [`ApiKeyRecord`] if present and within [`KEY_CACHE_TTL`].
    pub fn get(&self, key_hash: &[u8; 32]) -> Option<ApiKeyRecord> {
        self.get_or_generation(key_hash).ok()
    }

    /// Atomically returns either the live cached [`ApiKeyRecord`] (`Ok`) or the current revocation
    /// generation (`Err(gen)`) captured under the same lock BEFORE querying SQLite.
    pub fn get_or_generation(&self, key_hash: &[u8; 32]) -> Result<ApiKeyRecord, u64> {
        let Ok(guard) = self.inner.read() else {
            return Err(0);
        };
        if let Some(entry) = guard.entries.get(key_hash) {
            if entry.cached_at.elapsed() < KEY_CACHE_TTL {
                return Ok(entry.record.clone());
            }
        }
        Err(guard.generation)
    }

    /// Inserts a verified active [`ApiKeyRecord`], strictly enforcing `<= MAX_KEY_CACHE_ENTRIES`.
    pub fn insert(&self, key_hash: [u8; 32], record: ApiKeyRecord) {
        if let Ok(mut guard) = self.inner.write() {
            Self::insert_locked(&mut guard.entries, key_hash, record);
        }
    }

    /// Inserts `record` ONLY if no revocation/clear has advanced `generation` since `expected_gen`.
    /// Returns `true` if inserted, `false` if skipped due to concurrent invalidation.
    pub fn insert_if_generation(
        &self,
        expected_gen: u64,
        key_hash: [u8; 32],
        record: ApiKeyRecord,
    ) -> bool {
        let Ok(mut guard) = self.inner.write() else {
            return false;
        };
        if guard.generation != expected_gen {
            return false;
        }
        Self::insert_locked(&mut guard.entries, key_hash, record);
        true
    }

    fn insert_locked(
        map: &mut HashMap<[u8; 32], CachedApiKey>,
        key_hash: [u8; 32],
        record: ApiKeyRecord,
    ) {
        if !map.contains_key(&key_hash) && map.len() >= MAX_KEY_CACHE_ENTRIES {
            let now = Instant::now();
            map.retain(|_, v| now.saturating_duration_since(v.cached_at) < KEY_CACHE_TTL);
            if map.len() >= MAX_KEY_CACHE_ENTRIES {
                if let Some((&oldest_key, _)) = map.iter().min_by_key(|(_, v)| v.cached_at) {
                    map.remove(&oldest_key);
                }
            }
        }
        map.insert(
            key_hash,
            CachedApiKey {
                record,
                cached_at: Instant::now(),
            },
        );
    }

    /// Immediately removes any cached entry for `key_id` upon revocation and bumps `generation`.
    pub fn invalidate_key_id(&self, key_id: i64) {
        if let Ok(mut guard) = self.inner.write() {
            guard.generation = guard.generation.wrapping_add(1);
            guard.entries.retain(|_, v| v.record.id != key_id);
        }
    }

    /// Immediately clears all cached keys and bumps `generation`.
    pub fn clear(&self) {
        if let Ok(mut guard) = self.inner.write() {
            guard.generation = guard.generation.wrapping_add(1);
            guard.entries.clear();
        }
    }

    /// Current entry count (primarily for diagnostics & tests).
    pub fn len(&self) -> usize {
        self.inner.read().map(|g| g.entries.len()).unwrap_or(0)
    }

    /// Returns `true` if the cache has zero entries.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Prefix class of a raw candidate API key string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyPrefixClass {
    Public,
    Admin,
    Mcp,
    Unknown,
}

pub fn classify_key_prefix(token: &str) -> KeyPrefixClass {
    if token.starts_with("rat_pk_") {
        KeyPrefixClass::Public
    } else if token.starts_with("rat_sk_") {
        KeyPrefixClass::Admin
    } else if token.starts_with("rat_mcp_") {
        KeyPrefixClass::Mcp
    } else {
        KeyPrefixClass::Unknown
    }
}

/// Authenticated public write-only project identity (`rat_pk_*`).
///
/// Implements [`FromRequestParts<AppState>`] (extracting from `X-Ratata-Api-Key`,
/// `Authorization: Bearer`, and `?api_key=`) for M4 binary replay endpoints, while JSON
/// ingestion routes additionally incorporate JSON-body `"api_key"` via [`authenticate_public_key`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicProjectAuth {
    pub project_id: ProjectId,
    pub key_id: i64,
    pub key_prefix: String,
}

impl FromRequestParts<AppState> for PublicProjectAuth {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        authenticate_public_request(state, &parts.headers, parts.uri.query(), None).await
    }
}

/// Authenticated administrative identity (valid signed `ratata_session` cookie or `rat_sk_*`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AdminAuth {
    Session {
        session_id: i64,
        user_id: i64,
        email: String,
        name: Option<String>,
        role: String,
    },
    ApiKey {
        key_id: i64,
        key_prefix: String,
        project_id: Option<ProjectId>,
    },
}

impl FromRequestParts<AppState> for AdminAuth {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        if let Some(existing) = parts.extensions.get::<AdminAuth>() {
            return Ok(existing.clone());
        }
        authenticate_admin(state, &parts.headers).await
    }
}

/// Router-level middleware guarding ALL `/api/admin/*` endpoints (defense-in-depth alongside
/// the typed [`AdminAuth`] extractor).
pub async fn require_admin_auth(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let auth = authenticate_admin(&state, req.headers()).await?;
    req.extensions_mut().insert(auth);
    Ok(next.run(req).await)
}

/// Router-level middleware guarding `/mcp` and `/mcp/` Streamable HTTP endpoints.
///
/// Authenticates strictly via `Authorization: Bearer <rat_mcp_* | rat_sk_*>` (sharing `KeyCache`
/// and instant revocation generation fencing), fails closed with `403 forbidden_key_scope` on
/// `rat_pk_*` across ANY transport OR unbound `ApiKeyType::Mcp { project_id: None }`, and inserts
/// [`McpAuthContext`] into `req.extensions_mut()`.
pub async fn require_mcp_auth(
    State(state): State<AppState>,
    mut req: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let auth = authenticate_mcp(&state, req.headers(), req.uri().query()).await?;
    req.extensions_mut().insert(auth);
    Ok(next.run(req).await)
}

/// Authenticates an MCP Streamable HTTP request according to strict fail-closed scope rules:
/// 1. Any `rat_pk_*` appearing in `Authorization`, `X-Ratata-Api-Key`, or `?api_key=` -> `403`.
/// 2. Requires a single `Authorization: Bearer <token>` header (`rat_mcp_*` or `rat_sk_*`) -> else `401`.
/// 3. Validates against `lookup_active_key` (positive-only `KeyCache` + revocation generation fence) -> else `401`.
/// 4. Rejects unbound `ApiKeyType::Mcp { project_id: None }` and any non-`Mcp`/`Admin` `key_type`
///    with **`403 Forbidden`** BEFORE forwarding to `StreamableHttpService` (M4-B Advisory #1).
pub async fn authenticate_mcp(
    state: &AppState,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<McpAuthContext, ApiError> {
    let x_api_key_header = HeaderName::from_static(X_RATATA_API_KEY);
    let x_values: Vec<&HeaderValue> = headers.get_all(&x_api_key_header).iter().collect();
    let auth_values: Vec<&HeaderValue> = headers.get_all(header::AUTHORIZATION).iter().collect();

    // 1. Fail closed with 403 if ANY transport carries a public key (`rat_pk_*`).
    for val in &x_values {
        if let Ok(s) = val.to_str() {
            if classify_key_prefix(s.trim()) == KeyPrefixClass::Public {
                return Err(ApiError::forbidden_with_code(
                    "public keys are forbidden on /mcp endpoints",
                    "forbidden_key_scope",
                ));
            }
        }
    }
    for val in &auth_values {
        if let Ok(s) = val.to_str() {
            let trimmed = s.trim();
            if classify_key_prefix(trimmed) == KeyPrefixClass::Public
                || parse_bearer_token(trimmed)
                    .is_some_and(|tok| classify_key_prefix(tok) == KeyPrefixClass::Public)
            {
                return Err(ApiError::forbidden_with_code(
                    "public keys are forbidden on /mcp endpoints",
                    "forbidden_key_scope",
                ));
            }
        }
    }
    if has_query_public_api_key(query) {
        return Err(ApiError::forbidden_with_code(
            "public keys are forbidden on /mcp endpoints",
            "forbidden_key_scope",
        ));
    }

    // 2. Require a single `Authorization: Bearer <token>` header.
    if auth_values.is_empty() {
        return Err(ApiError::unauthorized(
            "missing Bearer authorization token for /mcp",
        ));
    }
    if auth_values.len() > 1 {
        return Err(ApiError::unauthorized("multiple Authorization headers"));
    }

    let raw = auth_values[0]
        .to_str()
        .map_err(|_| ApiError::unauthorized("invalid Authorization header"))?;
    let token = parse_bearer_token(raw)
        .ok_or_else(|| ApiError::unauthorized("expected Bearer authorization token"))?;

    match classify_key_prefix(token) {
        KeyPrefixClass::Public => {
            return Err(ApiError::forbidden_with_code(
                "public keys are forbidden on /mcp endpoints",
                "forbidden_key_scope",
            ));
        }
        KeyPrefixClass::Mcp | KeyPrefixClass::Admin => {}
        KeyPrefixClass::Unknown => {
            return Err(ApiError::unauthorized("invalid MCP API key"));
        }
    }

    // 3. Verify active key (reuses positive-only KeyCache + instant revocation generation fence).
    let rec = lookup_active_key(state, token)
        .await?
        .ok_or_else(|| ApiError::unauthorized("invalid or revoked MCP API key"))?;

    // 4. Fail-closed key type & project-binding gate (M4-B Advisory #1).
    match rec.key_type {
        ApiKeyType::Admin => {}
        ApiKeyType::Mcp => {
            if rec.project_id.is_none() {
                return Err(ApiError::forbidden_with_code(
                    "MCP API key is not bound to a project",
                    "forbidden_key_scope",
                ));
            }
        }
        _ => {
            return Err(ApiError::forbidden_with_code(
                "API key does not have MCP or admin scope",
                "forbidden_key_scope",
            ));
        }
    }

    Ok(McpAuthContext {
        key_id: rec.id,
        key_type: rec.key_type,
        key_prefix: rec.key_prefix,
        project_id: rec.project_id,
    })
}

/// Authenticates an admin request using `Authorization: Bearer rat_sk_*` or signed `ratata_session`
/// cookie, strictly rejecting `rat_pk_*` and `rat_mcp_*` with **`403 Forbidden`** (even if a valid
/// session cookie is also present!).
pub async fn authenticate_admin(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<AdminAuth, ApiError> {
    let x_api_key_header = HeaderName::from_static(X_RATATA_API_KEY);
    let x_keys: Vec<&HeaderValue> = headers.get_all(&x_api_key_header).iter().collect();

    // Fail closed immediately if ANY `X-Ratata-Api-Key` header carries a public or mcp key,
    // regardless of whether an `Authorization` header or session cookie is also attached.
    for val in &x_keys {
        if let Ok(s) = val.to_str() {
            let tok = s.trim();
            if matches!(
                classify_key_prefix(tok),
                KeyPrefixClass::Public | KeyPrefixClass::Mcp
            ) {
                return Err(ApiError::forbidden_with_code(
                    "public and mcp keys are forbidden on admin endpoints",
                    "forbidden_key_scope",
                ));
            }
        }
    }

    // 1. Inspect ALL `Authorization` headers first.
    let auth_values: Vec<&HeaderValue> = headers.get_all(header::AUTHORIZATION).iter().collect();
    if !auth_values.is_empty() {
        // Check wrong-scope keys across all values first so `rat_pk_*`/`rat_mcp_*` ALWAYS yields 403.
        for val in &auth_values {
            if let Ok(s) = val.to_str() {
                if let Some(tok) = parse_bearer_token(s) {
                    if matches!(
                        classify_key_prefix(tok),
                        KeyPrefixClass::Public | KeyPrefixClass::Mcp
                    ) {
                        return Err(ApiError::forbidden_with_code(
                            "public and mcp keys are forbidden on admin endpoints",
                            "forbidden_key_scope",
                        ));
                    }
                }
            }
        }

        if auth_values.len() > 1 {
            return Err(ApiError::unauthorized("multiple Authorization headers"));
        }

        let raw = auth_values[0]
            .to_str()
            .map_err(|_| ApiError::unauthorized("invalid Authorization header"))?;
        let token = parse_bearer_token(raw)
            .ok_or_else(|| ApiError::unauthorized("expected Bearer authorization token"))?;

        if classify_key_prefix(token) != KeyPrefixClass::Admin {
            return Err(ApiError::unauthorized("invalid admin API key"));
        }

        let rec = lookup_active_key(state, token)
            .await?
            .ok_or_else(|| ApiError::unauthorized("invalid or revoked admin API key"))?;
        if rec.key_type != ApiKeyType::Admin {
            return Err(ApiError::forbidden_with_code(
                "API key does not have admin scope",
                "forbidden_key_scope",
            ));
        }

        return Ok(AdminAuth::ApiKey {
            key_id: rec.id,
            key_prefix: rec.key_prefix,
            project_id: rec.project_id,
        });
    }

    // 2. Reject any other `X-Ratata-Api-Key` header on admin endpoints (admin uses Bearer rat_sk_* or session cookie).
    if !x_keys.is_empty() {
        return Err(ApiError::unauthorized(
            "admin endpoints require Bearer rat_sk_* key or admin session cookie",
        ));
    }

    // 3. Inspect signed `ratata_session` cookie.
    let Some(cookie_val) = extract_session_cookie(headers) else {
        return Err(ApiError::unauthorized("authentication required"));
    };

    // Constant-time HMAC verification BEFORE hitting SQLite!
    let Some(token_hash) = state.cookie_signer.verify_session_cookie(&cookie_val) else {
        return Err(ApiError::unauthorized("invalid session cookie"));
    };

    let storage = state.storage.clone();
    let now = Utc::now();
    let session = run_storage(move || storage.lookup_admin_session(&token_hash, now)).await?;

    let Some(lookup) = session else {
        return Err(ApiError::unauthorized("session expired or invalid"));
    };

    Ok(AdminAuth::Session {
        session_id: lookup.session_id,
        user_id: lookup.user.id,
        email: lookup.user.email,
        name: lookup.user.name,
        role: lookup.user.role,
    })
}

/// Phase A of public `/api/v1/*` authentication (BEFORE reading or decompressing the body):
/// - Scans ALL `X-Ratata-Api-Key`, `Authorization`, and `?api_key=` transports for wrong-scope
///   `rat_sk_*` / `rat_mcp_*` keys, immediately rejecting with **`403 Forbidden`**.
/// - Rejects duplicate `X-Ratata-Api-Key` or duplicate `Authorization` headers with **`401`**.
/// - If any header/query candidate is present (precedence: `X-Ratata-Api-Key` -> `Authorization: Bearer`
///   -> `?api_key=`), validates it against SQLite/`KeyCache` immediately and returns `Ok(Some(auth))`
///   or `Err(401/403)` with ZERO body reading or decompression!
/// - Returns `Ok(None)` ONLY when NO header/query credential was provided (so the caller may check
///   the JSON body `"api_key"` transport via [`finish_public_auth`]).
pub async fn authenticate_public_pre_body(
    state: &AppState,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<Option<PublicProjectAuth>, ApiError> {
    let x_api_key_header = HeaderName::from_static(X_RATATA_API_KEY);
    let x_values: Vec<&HeaderValue> = headers.get_all(&x_api_key_header).iter().collect();
    let auth_values: Vec<&HeaderValue> = headers.get_all(header::AUTHORIZATION).iter().collect();

    // 1. Fail closed with 403 if ANY header/query transport carries `rat_sk_*` or `rat_mcp_*`.
    for val in &x_values {
        if let Ok(s) = val.to_str() {
            let trimmed = s.trim();
            if matches!(
                classify_key_prefix(trimmed),
                KeyPrefixClass::Admin | KeyPrefixClass::Mcp
            ) {
                return Err(ApiError::forbidden_with_code(
                    "admin and mcp keys are forbidden on public ingestion endpoints",
                    "forbidden_key_scope",
                ));
            }
        }
    }
    for val in &auth_values {
        if let Ok(s) = val.to_str() {
            if let Some(tok) = parse_bearer_token(s) {
                if matches!(
                    classify_key_prefix(tok),
                    KeyPrefixClass::Admin | KeyPrefixClass::Mcp
                ) {
                    return Err(ApiError::forbidden_with_code(
                        "admin and mcp keys are forbidden on public ingestion endpoints",
                        "forbidden_key_scope",
                    ));
                }
            }
        }
    }
    let query_key = extract_query_api_key(query)?;
    if let Some(ref qk) = query_key {
        if matches!(
            classify_key_prefix(qk),
            KeyPrefixClass::Admin | KeyPrefixClass::Mcp
        ) {
            return Err(ApiError::forbidden_with_code(
                "admin and mcp keys are forbidden on public ingestion endpoints",
                "forbidden_key_scope",
            ));
        }
    }

    // 2. Reject duplicate `X-Ratata-Api-Key` or `Authorization` headers (eliminating smuggling ambiguity).
    if x_values.len() > 1 {
        return Err(ApiError::unauthorized("multiple X-Ratata-Api-Key headers"));
    }
    if auth_values.len() > 1 {
        return Err(ApiError::unauthorized("multiple Authorization headers"));
    }

    // 3. Parse single header values strictly.
    let header_x_key = if let Some(val) = x_values.first() {
        let raw = val
            .to_str()
            .map_err(|_| ApiError::unauthorized("invalid X-Ratata-Api-Key header"))?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    } else {
        None
    };

    let bearer_key = if let Some(val) = auth_values.first() {
        let raw = val
            .to_str()
            .map_err(|_| ApiError::unauthorized("invalid Authorization header"))?;
        let tok = parse_bearer_token(raw)
            .ok_or_else(|| ApiError::unauthorized("expected Bearer authorization token"))?;
        Some(tok.to_owned())
    } else {
        None
    };

    let candidate = header_x_key.or(bearer_key).or(query_key);
    match candidate {
        Some(token) => authenticate_public_token(state, &token).await.map(Some),
        None => Ok(None),
    }
}

/// Phase B of public `/api/v1/*` authentication (AFTER reading the JSON body object, BEFORE full
/// schema validation):
/// - ALWAYS rejects wrong-scope `rat_sk_*` / `rat_mcp_*` in `body_api_key` with **`403 Forbidden`**,
///   even if `pre_auth` already succeeded via header/query (fail-closed against dual-credential smuggling!).
/// - Reuses `pre_auth` if present, otherwise authenticates `body_api_key` (or returns `401`).
pub async fn finish_public_auth(
    state: &AppState,
    pre_auth: Option<PublicProjectAuth>,
    body_api_key: Option<&str>,
) -> Result<PublicProjectAuth, ApiError> {
    let body_key = body_api_key.map(str::trim).filter(|s| !s.is_empty());
    if let Some(bk) = body_key {
        if matches!(
            classify_key_prefix(bk),
            KeyPrefixClass::Admin | KeyPrefixClass::Mcp
        ) {
            return Err(ApiError::forbidden_with_code(
                "admin and mcp keys are forbidden on public ingestion endpoints",
                "forbidden_key_scope",
            ));
        }
    }

    if let Some(auth) = pre_auth {
        return Ok(auth);
    }

    let token = body_key.ok_or_else(|| ApiError::unauthorized("missing public API key"))?;
    authenticate_public_token(state, token).await
}

/// Authenticates a public `/api/v1/*` request across all 4 transports in exact precedence:
/// 1. `X-Ratata-Api-Key` header
/// 2. `Authorization: Bearer <token>` header
/// 3. Query string `?api_key=<token>`
/// 4. JSON body `"api_key"` field
///
/// Explicitly rejects `rat_sk_*` and `rat_mcp_*` appearing in ANY of the 4 transports with
/// **`403 Forbidden`**, and rejects missing/unknown/revoked/non-`rat_pk_*` with **`401 Unauthorized`**.
pub async fn authenticate_public_request(
    state: &AppState,
    headers: &HeaderMap,
    query: Option<&str>,
    body_api_key: Option<&str>,
) -> Result<PublicProjectAuth, ApiError> {
    let pre_auth = authenticate_public_pre_body(state, headers, query).await?;
    finish_public_auth(state, pre_auth, body_api_key).await
}

async fn authenticate_public_token(
    state: &AppState,
    candidate: &str,
) -> Result<PublicProjectAuth, ApiError> {
    if classify_key_prefix(candidate) != KeyPrefixClass::Public {
        return Err(ApiError::unauthorized("invalid public API key"));
    }

    let rec = lookup_active_key(state, candidate)
        .await?
        .ok_or_else(|| ApiError::unauthorized("invalid or revoked public API key"))?;

    if rec.key_type != ApiKeyType::Public {
        return Err(ApiError::forbidden_with_code(
            "API key does not have public scope",
            "forbidden_key_scope",
        ));
    }

    let Some(project_id) = rec.project_id else {
        return Err(ApiError::unauthorized(
            "public API key is not bound to a project",
        ));
    };

    Ok(PublicProjectAuth {
        project_id,
        key_id: rec.id,
        key_prefix: rec.key_prefix,
    })
}

async fn lookup_active_key(
    state: &AppState,
    raw_key: &str,
) -> Result<Option<ApiKeyRecord>, ApiError> {
    let key_hash = sha256_token(raw_key);
    let observed_gen = match state.key_cache.get_or_generation(&key_hash) {
        Ok(cached) => return Ok(Some(cached)),
        Err(g) => g,
    };

    let storage = state.storage.clone();
    let rec = run_storage(move || storage.lookup_active_api_key_by_hash(&key_hash)).await?;

    // Positive-only cache with revocation generation fence: NEVER cache misses, and NEVER
    // resurrect a key if any invalidation occurred while SQLite was being queried!
    if let Some(ref active) = rec {
        state
            .key_cache
            .insert_if_generation(observed_gen, key_hash, active.clone());
    }

    Ok(rec)
}

/// Parses `"Bearer <token>"` case-insensitively on the scheme, returning trimmed non-empty token.
pub fn parse_bearer_token(header_val: &str) -> Option<&str> {
    let trimmed = header_val.trim();
    let (scheme, rest) = trimmed.split_once(char::is_whitespace)?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let token = rest.trim();
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// Extracts `ratata_session` cookie value across all `Cookie` headers.
pub fn extract_session_cookie(headers: &HeaderMap) -> Option<String> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for parsed in Cookie::split_parse(raw).flatten() {
            if parsed.name() == SESSION_COOKIE_NAME {
                let v = parsed.value().trim();
                if !v.is_empty() {
                    return Some(v.to_owned());
                }
            }
        }
    }
    None
}

/// Returns `true` if `Set-Cookie` should include `; Secure`.
pub fn should_set_secure_cookie(cookie_secure_cfg: bool, headers: &HeaderMap) -> bool {
    if cookie_secure_cfg {
        return true;
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(',').next())
        .map(str::trim)
        .is_some_and(|proto| proto.eq_ignore_ascii_case("https"))
}

/// Builds the `Set-Cookie` header value for an active signed `ratata_session` cookie.
pub fn build_session_set_cookie(signed_value: String, secure: bool) -> HeaderValue {
    let cookie = Cookie::build((SESSION_COOKIE_NAME, signed_value))
        .http_only(true)
        .same_site(SameSite::Lax)
        .path("/")
        .max_age(cookie::time::Duration::seconds(SESSION_TTL_SECS))
        .secure(secure)
        .build();
    HeaderValue::from_str(&cookie.to_string()).expect("valid Set-Cookie header")
}

/// Builds the `Set-Cookie` header value that clears `ratata_session` (`Max-Age=0`).
pub fn build_logout_set_cookie(secure: bool) -> HeaderValue {
    let cookie = Cookie::build((SESSION_COOKIE_NAME, ""))
        .http_only(true)
        .same_site(SameSite::Lax)
        .path("/")
        .max_age(cookie::time::Duration::seconds(0))
        .secure(secure)
        .build();
    HeaderValue::from_str(&cookie.to_string()).expect("valid clearing Set-Cookie header")
}

/// Extracts `?api_key=<tok>` from a raw URI query string (scanning all occurrences so a wrong-scope
/// `rat_sk_*`/`rat_mcp_*` cannot hide behind a second `?api_key=`).
pub(crate) fn extract_query_api_key(query: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(q) = query else {
        return Ok(None);
    };
    let mut first: Option<String> = None;
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        if raw_k == "api_key" {
            let decoded = percent_decode_query_value(raw_v);
            let trimmed = decoded.trim();
            if !trimmed.is_empty() {
                if matches!(
                    classify_key_prefix(trimmed),
                    KeyPrefixClass::Admin | KeyPrefixClass::Mcp
                ) {
                    return Err(ApiError::forbidden_with_code(
                        "admin and mcp keys are forbidden on public ingestion endpoints",
                        "forbidden_key_scope",
                    ));
                }
                if first.is_none() {
                    first = Some(trimmed.to_owned());
                }
            }
        }
    }
    Ok(first)
}

fn has_query_public_api_key(query: Option<&str>) -> bool {
    let Some(q) = query else {
        return false;
    };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        if raw_k == "api_key" {
            let decoded = percent_decode_query_value(raw_v);
            if classify_key_prefix(decoded.trim()) == KeyPrefixClass::Public {
                return true;
            }
        }
    }
    false
}

fn percent_decode_query_value(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Idempotent startup bootstrap: if both `RATATA_ADMIN_EMAIL` and `RATATA_ADMIN_PASSWORD` are
/// non-empty and zero admin users exist, creates the initial admin user without logging secrets.
pub async fn bootstrap_initial_admin(
    storage: &Storage,
    passwords: &PasswordService,
    email: Option<&str>,
    password: Option<&str>,
) -> Result<(), ApiError> {
    let (Some(raw_email), Some(raw_password)) = (
        email.map(str::trim).filter(|s| !s.is_empty()),
        password.filter(|s| !s.is_empty()),
    ) else {
        return Ok(());
    };

    let storage_check = storage.clone();
    let count = run_storage(move || storage_check.count_admin_users()).await?;
    if count > 0 {
        return Ok(());
    }

    let normalized_email = validate_email(raw_email)?;
    validate_password(raw_password)?;

    let hash = passwords.hash_password(raw_password.to_owned()).await?;
    let storage_write = storage.clone();
    let email_clone = normalized_email.clone();
    let now = Utc::now();
    let res = tokio::task::spawn_blocking(move || {
        storage_write.create_initial_admin_user(&email_clone, &hash, None, now)
    })
    .await?;

    match res {
        Ok(user) => {
            tracing::info!(admin_id = user.id, email = %user.email, "bootstrapped initial admin user from environment");
            Ok(())
        }
        Err(ratata_storage::StorageError::Conflict(_)) => {
            // Concurrent bootstrap race: already initialized idempotently.
            Ok(())
        }
        Err(err) => Err(ApiError::from(err)),
    }
}

/// Computes session expiration timestamp (`now + 7 days`).
pub fn session_expires_at(now: chrono::DateTime<Utc>) -> chrono::DateTime<Utc> {
    now + ChronoDuration::seconds(SESSION_TTL_SECS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_signing_and_tamper_detection() {
        let signer = CookieSigningKey::from_optional_master(Some("test-master-secret"));
        let (signed, hash) = signer.issue_session_token();
        assert_eq!(signer.verify_session_cookie(&signed), Some(hash));

        // Flip a character in the signature
        let mut tampered = signed.clone();
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert_eq!(signer.verify_session_cookie(&tampered), None);

        // Wrong signing key rejects
        let other = CookieSigningKey::from_optional_master(Some("different-secret"));
        assert_eq!(other.verify_session_cookie(&signed), None);
    }

    #[test]
    fn key_cache_respects_512_cap_and_evicts_on_revoke() {
        let cache = KeyCache::new();
        let now = Utc::now();
        for i in 0..600i64 {
            let hash = sha256_token(&format!("rat_pk_{i:064x}"));
            let rec = ApiKeyRecord {
                id: i,
                project_id: Some(1),
                key_type: ApiKeyType::Public,
                name: format!("k{i}"),
                key_prefix: "rat_pk_00000000".to_owned(),
                key_last4: "0000".to_owned(),
                created_at: now,
                last_used_at: None,
                revoked_at: None,
            };
            cache.insert(hash, rec);
        }
        assert!(cache.len() <= MAX_KEY_CACHE_ENTRIES);

        let last_hash = sha256_token(&format!("rat_pk_{:064x}", 599i64));
        assert!(cache.get(&last_hash).is_some());
        cache.invalidate_key_id(599);
        assert!(cache.get(&last_hash).is_none());
    }

    #[test]
    fn key_cache_revocation_generation_blocks_stale_toctou_insert() {
        let cache = KeyCache::new();
        let now = Utc::now();
        let hash = sha256_token("rat_pk_toctou_race_test_key_000000000000000000000000");
        let rec = ApiKeyRecord {
            id: 42,
            project_id: Some(1),
            key_type: ApiKeyType::Public,
            name: "raced-key".to_owned(),
            key_prefix: "rat_pk_toctou".to_owned(),
            key_last4: "0000".to_owned(),
            created_at: now,
            last_used_at: None,
            revoked_at: None,
        };

        // 1. Thread A misses cache and captures generation BEFORE querying SQLite.
        let gen_before_revoke = cache.get_or_generation(&hash).unwrap_err();

        // 2. Thread B revokes key 42 in SQLite and invalidates cache (bumping generation).
        cache.invalidate_key_id(42);
        assert_ne!(cache.generation(), gen_before_revoke);

        // 3. Thread A tries to cache its stale SQLite read -> MUST be rejected!
        let inserted = cache.insert_if_generation(gen_before_revoke, hash, rec.clone());
        assert!(!inserted, "stale insert after revocation must be ignored");
        assert!(cache.get(&hash).is_none());

        // 4. Fresh read capturing current generation succeeds normally, and clear() also fences.
        let fresh_gen = cache.get_or_generation(&hash).unwrap_err();
        cache.clear();
        assert!(!cache.insert_if_generation(fresh_gen, hash, rec.clone()));
        let post_clear_gen = cache.get_or_generation(&hash).unwrap_err();
        assert!(cache.insert_if_generation(post_clear_gen, hash, rec));
        assert!(cache.get(&hash).is_some());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn password_service_retains_semaphore_permits_when_future_cancelled() {
        let svc = tokio::task::spawn_blocking(PasswordService::new)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(svc.available_permits(), MAX_CONCURRENT_ARGON2);

        // Spawn MAX_CONCURRENT_ARGON2 tasks so all permits are consumed inside spawn_blocking.
        let h1 = tokio::spawn({
            let s = svc.clone();
            async move {
                let _ = s.hash_password("cancel-test-password-1".to_owned()).await;
            }
        });
        let h2 = tokio::spawn({
            let s = svc.clone();
            async move {
                let _ = s.dummy_verify("cancel-test-password-2".to_owned()).await;
            }
        });

        // Wait until both permits are acquired and handed to blocking Argon2id threads.
        let wait_deadline = Instant::now() + Duration::from_secs(2);
        while svc.available_permits() > 0 {
            assert!(
                Instant::now() < wait_deadline,
                "timed out waiting for Argon2id permits to be acquired"
            );
            tokio::task::yield_now().await;
        }

        // Immediately cancel/drop BOTH async futures (simulating aborted HTTP client connections).
        h1.abort();
        h2.abort();
        let _ = h1.await;
        let _ = h2.await;

        // Permits MUST still be held by the in-flight blocking Argon2id threads (NOT released on drop!).
        assert_eq!(
            svc.available_permits(),
            0,
            "dropping async futures must NOT release Argon2id permits before blocking threads finish"
        );

        // Once the blocking Argon2id threads complete, all permits return cleanly.
        let release_deadline = Instant::now() + Duration::from_secs(10);
        while svc.available_permits() < MAX_CONCURRENT_ARGON2 {
            assert!(
                Instant::now() < release_deadline,
                "timed out waiting for Argon2id blocking threads to release permits"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(svc.available_permits(), MAX_CONCURRENT_ARGON2);
    }
}
