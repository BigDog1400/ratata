//! ChaCha20-Poly1305 DSN encryption at rest, `SecretDsn` zeroing newtype,
//! and strict DSN parsing/redaction with zero secret leakage.

use crate::error::PgSyncError;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use rand::RngExt;
use ratata_core::ProjectId;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;
use std::str::FromStr;
use tokio_postgres::config::{Host, SslMode};

/// Environment variable supplying the 32-byte (hex/base64) or passphrase master encryption key.
pub const ENCRYPTION_KEY_ENV_VAR: &str = "RATATA_ENCRYPTION_KEY";

/// Current version byte prefix for encrypted warehouse DSNs stored in `core.db`.
pub const DSN_CIPHERTEXT_VERSION: u8 = 0x01;

/// ChaCha20-Poly1305 nonce length in bytes (96-bit).
pub const DSN_NONCE_LEN: usize = 12;

/// Poly1305 authentication tag length in bytes (128-bit).
pub const DSN_TAG_LEN: usize = 16;

/// Minimum valid ciphertext length (`version[1] + nonce[12] + tag[16]`).
pub const DSN_MIN_CIPHERTEXT_LEN: usize = 1 + DSN_NONCE_LEN + DSN_TAG_LEN;

const PASSPHRASE_KDF_DOMAIN: &[u8] = b"ratata-dsn-encryption-v1:";
const DSN_AAD_PREFIX: &[u8; 16] = b"ratata:wh_dsn:v1";

/// Indicates how an [`EncryptionKey`] was initialized.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncryptionKeySource {
    /// Derived from `RATATA_ENCRYPTION_KEY` or explicit caller-supplied key material.
    Configured,
    /// Randomly generated at boot because `RATATA_ENCRYPTION_KEY` was unset/empty.
    Ephemeral,
}

/// 256-bit ChaCha20-Poly1305 master key for encrypting external PostgreSQL DSNs at rest.
///
/// - Never implements `Display` or `Serialize`.
/// - `Debug` always prints `EncryptionKey("[REDACTED]")`.
/// - Zeroes key bytes in memory on `Drop` using safe Rust (zero `unsafe`).
#[derive(Clone)]
pub struct EncryptionKey {
    bytes: [u8; 32],
    source: EncryptionKeySource,
}

impl fmt::Debug for EncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EncryptionKey(\"[REDACTED]\")")
    }
}

impl Drop for EncryptionKey {
    fn drop(&mut self) {
        self.bytes.fill(0);
        std::hint::black_box(&self.bytes);
    }
}

impl FromStr for EncryptionKey {
    type Err = PgSyncError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        Self::parse_non_empty(raw)
    }
}

impl EncryptionKey {
    /// Reads `RATATA_ENCRYPTION_KEY` from the environment, falling back to an ephemeral
    /// CSPRNG key (with a `tracing::warn!`) if unset or empty/whitespace.
    pub fn from_env_or_ephemeral() -> Self {
        let env_val = std::env::var(ENCRYPTION_KEY_ENV_VAR).ok();
        Self::from_optional_str(env_val.as_deref())
    }

    /// Parses an optional key string; falls back to an ephemeral CSPRNG key with a warning
    /// when `None` or empty/whitespace. Never crashes startup and never stores plaintext.
    pub fn from_optional_str(raw: Option<&str>) -> Self {
        match raw.map(str::trim).filter(|s| !s.is_empty()) {
            Some(trimmed) => Self::derive_from_non_empty_trimmed(trimmed),
            None => {
                tracing::warn!(
                    env_var = ENCRYPTION_KEY_ENV_VAR,
                    "RATATA_ENCRYPTION_KEY is not set; using ephemeral key — saved warehouse DSNs will not decrypt after restart"
                );
                Self::ephemeral()
            }
        }
    }

    /// Parses a required non-empty key string (64-char hex, 32-byte base64, or passphrase).
    ///
    /// Rejects empty/whitespace strings with [`PgSyncError::InvalidEncryptionKey`].
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(raw: &str) -> Result<Self, PgSyncError> {
        Self::parse_non_empty(raw)
    }

    /// Parses a required non-empty key string (64-char hex, 32-byte base64, or passphrase).
    ///
    /// Rejects empty/whitespace strings with [`PgSyncError::InvalidEncryptionKey`].
    pub fn parse_non_empty(raw: &str) -> Result<Self, PgSyncError> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err(PgSyncError::InvalidEncryptionKey(
                "encryption key must not be empty or whitespace".to_owned(),
            ));
        }
        Ok(Self::derive_from_non_empty_trimmed(trimmed))
    }

    /// Constructs a configured [`EncryptionKey`] directly from 32 raw bytes.
    pub fn from_bytes(bytes: [u8; 32]) -> Self {
        Self {
            bytes,
            source: EncryptionKeySource::Configured,
        }
    }

    /// Generates a fresh 32-byte CSPRNG ephemeral key (`EncryptionKeySource::Ephemeral`).
    pub fn ephemeral() -> Self {
        let mut bytes = [0u8; 32];
        rand::rng().fill(&mut bytes);
        Self {
            bytes,
            source: EncryptionKeySource::Ephemeral,
        }
    }

    /// Returns whether this key was configured or generated ephemerally.
    pub fn source(&self) -> EncryptionKeySource {
        self.source
    }

    /// Encrypts `dsn` using ChaCha20-Poly1305 with a fresh random 12-byte CSPRNG nonce and
    /// project-bound AAD (`"ratata:wh_dsn:v1" || project_id.to_be_bytes()`).
    ///
    /// Output wire format: `[0x01][12-byte nonce][ciphertext + 16-byte Poly1305 tag]`.
    pub fn encrypt_dsn(
        &self,
        project_id: ProjectId,
        dsn: &SecretDsn,
    ) -> Result<Vec<u8>, PgSyncError> {
        let cipher = ChaCha20Poly1305::new_from_slice(&self.bytes)
            .map_err(|_| PgSyncError::EncryptionFailed)?;

        let mut nonce_bytes = [0u8; DSN_NONCE_LEN];
        rand::rng().fill(&mut nonce_bytes);
        let nonce = Nonce::from(nonce_bytes);
        let aad = build_dsn_aad(project_id);

        let ct_with_tag = cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: dsn.as_bytes(),
                    aad: &aad,
                },
            )
            .map_err(|_| PgSyncError::EncryptionFailed)?;

        let mut out = Vec::with_capacity(1 + DSN_NONCE_LEN + ct_with_tag.len());
        out.push(DSN_CIPHERTEXT_VERSION);
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct_with_tag);
        Ok(out)
    }

    /// Decrypts a versioned ChaCha20-Poly1305 ciphertext into a zeroing [`SecretDsn`].
    ///
    /// Rejects truncated ciphertexts, unknown version bytes, bit-flipped nonces/payloads/tags,
    /// wrong keys, or cross-project AAD swaps.
    pub fn decrypt_dsn(
        &self,
        project_id: ProjectId,
        ciphertext: &[u8],
    ) -> Result<SecretDsn, PgSyncError> {
        if ciphertext.len() < DSN_MIN_CIPHERTEXT_LEN {
            return Err(PgSyncError::DecryptionFailed);
        }
        if ciphertext[0] != DSN_CIPHERTEXT_VERSION {
            return Err(PgSyncError::DecryptionFailed);
        }

        let mut nonce_bytes = [0u8; DSN_NONCE_LEN];
        nonce_bytes.copy_from_slice(&ciphertext[1..1 + DSN_NONCE_LEN]);
        let nonce = Nonce::from(nonce_bytes);
        let aad = build_dsn_aad(project_id);

        let cipher = ChaCha20Poly1305::new_from_slice(&self.bytes)
            .map_err(|_| PgSyncError::DecryptionFailed)?;

        let mut plaintext = cipher
            .decrypt(
                &nonce,
                Payload {
                    msg: &ciphertext[1 + DSN_NONCE_LEN..],
                    aad: &aad,
                },
            )
            .map_err(|_| PgSyncError::DecryptionFailed)?;

        if std::str::from_utf8(&plaintext).is_err() {
            plaintext.fill(0);
            std::hint::black_box(&plaintext);
            return Err(PgSyncError::DecryptionFailed);
        }

        Ok(SecretDsn(plaintext))
    }

    fn derive_from_non_empty_trimmed(trimmed: &str) -> Self {
        // Priority 1: Exact 64 hex characters -> 32 raw bytes.
        if trimmed.len() == 64 {
            if let Ok(decoded) = hex::decode(trimmed) {
                if let Ok(arr) = <[u8; 32]>::try_from(decoded.as_slice()) {
                    return Self::from_bytes(arr);
                }
            }
        }

        // Priority 2: Standard / URL-safe Base64 (padded or unpadded) -> exact 32 raw bytes.
        for engine in [&STANDARD, &URL_SAFE, &STANDARD_NO_PAD, &URL_SAFE_NO_PAD] {
            if let Ok(decoded) = engine.decode(trimmed) {
                if let Ok(arr) = <[u8; 32]>::try_from(decoded.as_slice()) {
                    return Self::from_bytes(arr);
                }
            }
        }

        // Priority 3: Arbitrary non-empty passphrase -> domain-separated SHA-256.
        let mut hasher = Sha256::new();
        hasher.update(PASSPHRASE_KDF_DOMAIN);
        hasher.update(trimmed.as_bytes());
        let digest = hasher.finalize();
        let mut arr = [0u8; 32];
        arr.copy_from_slice(&digest);
        Self::from_bytes(arr)
    }
}

fn build_dsn_aad(project_id: ProjectId) -> [u8; 24] {
    let mut aad = [0u8; 24];
    aad[..16].copy_from_slice(DSN_AAD_PREFIX);
    aad[16..24].copy_from_slice(&project_id.to_be_bytes());
    aad
}

/// Wrapper around a plaintext PostgreSQL connection string that prevents accidental secret leakage.
///
/// - `Debug` always emits `SecretDsn("[REDACTED]")`.
/// - Intentionally does NOT implement `Display` or `Serialize`.
/// - Zeroes its underlying buffer on `Drop` using safe Rust (`fill(0)` + `std::hint::black_box`).
pub struct SecretDsn(Vec<u8>);

impl SecretDsn {
    /// Creates a new [`SecretDsn`] from a UTF-8 string.
    pub fn new(raw: impl Into<String>) -> Self {
        Self(raw.into().into_bytes())
    }

    /// Returns the DSN as a string slice for immediate parsing/connection.
    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or("")
    }

    /// Returns the raw UTF-8 bytes of the DSN.
    pub fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    /// Returns `true` if the underlying DSN is empty.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Returns the byte length of the underlying DSN.
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

impl fmt::Debug for SecretDsn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretDsn(\"[REDACTED]\")")
    }
}

impl Drop for SecretDsn {
    fn drop(&mut self) {
        self.0.fill(0);
        std::hint::black_box(&self.0);
    }
}

/// Non-secret PostgreSQL connection metadata extracted from a [`SecretDsn`].
///
/// Never contains passwords, raw DSN strings, or secret query parameters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SanitizedPgMeta {
    pub host: String,
    pub port: u16,
    pub database_name: String,
    pub username: String,
    pub ssl_mode: String,
}

/// Parses a PostgreSQL DSN with `tokio_postgres::Config::from_str`, validates remote-TCP safety,
/// and returns strictly sanitized non-secret metadata.
///
/// On ANY parse or validation failure, returns [`PgSyncError::InvalidDsn`] with a static generic
/// message so raw DSNs or credentials can never leak into logs or HTTP responses.
pub fn parse_and_redact_dsn(dsn: &SecretDsn) -> Result<SanitizedPgMeta, PgSyncError> {
    let (meta, _) = parse_dsn_internal(dsn)?;
    Ok(meta)
}

/// Internal helper returning both sanitized metadata and the parsed `tokio_postgres::Config`.
pub(crate) fn parse_dsn_internal(
    dsn: &SecretDsn,
) -> Result<(SanitizedPgMeta, tokio_postgres::Config), PgSyncError> {
    let raw = dsn.as_str().trim();
    if raw.is_empty() || raw.as_bytes().contains(&0) {
        return Err(PgSyncError::InvalidDsn);
    }

    let (normalized_dsn, override_ssl_mode, is_uri) = normalize_and_validate_raw_dsn(raw)?;

    let cfg = tokio_postgres::Config::from_str(normalized_dsn.as_str())
        .map_err(|_| PgSyncError::InvalidDsn)?;

    // Enforce remote TCP hosts only: reject empty host lists, ANY Unix socket host,
    // or any host containing suspicious characters / invalid syntax.
    let hosts = cfg.get_hosts();
    if hosts.is_empty() {
        return Err(PgSyncError::InvalidDsn);
    }
    let mut first_tcp_host: Option<&str> = None;
    for host in hosts {
        match host {
            Host::Tcp(h) => {
                if !is_valid_tcp_host(h) {
                    return Err(PgSyncError::InvalidDsn);
                }
                if first_tcp_host.is_none() {
                    first_tcp_host = Some(h.as_str());
                }
            }
            #[cfg(unix)]
            Host::Unix(_) => return Err(PgSyncError::InvalidDsn),
        }
    }
    let host = first_tcp_host.ok_or(PgSyncError::InvalidDsn)?.to_owned();

    // Reject zero in ANY configured port (single-host or multi-host).
    if cfg.get_ports().contains(&0) {
        return Err(PgSyncError::InvalidDsn);
    }
    let port = cfg.get_ports().first().copied().unwrap_or(5432);

    let username = cfg
        .get_user()
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.chars().any(char::is_control))
        .ok_or(PgSyncError::InvalidDsn)?
        .to_owned();

    let database_name = cfg
        .get_dbname()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(username.as_str())
        .to_owned();

    if database_name.chars().any(char::is_control) {
        return Err(PgSyncError::InvalidDsn);
    }
    if is_uri
        && database_name
            .chars()
            .any(|c| matches!(c, '@' | '/' | '#' | '?'))
    {
        return Err(PgSyncError::InvalidDsn);
    }

    // Hard TLS metadata invariant: never report `"verify-full"` or `"verify-ca"` unless
    // `tokio-postgres` strictly parsed `SslMode::Require` (enforced via `MakeRustlsConnect`).
    if override_ssl_mode.is_some() && cfg.get_ssl_mode() != SslMode::Require {
        return Err(PgSyncError::InvalidDsn);
    }

    let ssl_mode = if let Some(explicit_mode) = override_ssl_mode {
        explicit_mode
    } else {
        match cfg.get_ssl_mode() {
            SslMode::Disable => "disable",
            SslMode::Prefer => "prefer",
            SslMode::Require => "require",
            _ => "require",
        }
    }
    .to_owned();

    let meta = SanitizedPgMeta {
        host,
        port,
        database_name,
        username,
        ssl_mode,
    };
    Ok((meta, cfg))
}

fn is_valid_tcp_host(h: &str) -> bool {
    if h.is_empty() || h.len() > 253 {
        return false;
    }
    if h.chars().any(|c| {
        c.is_control()
            || c.is_whitespace()
            || matches!(c, '@' | '/' | '?' | '#' | '\'' | '"' | '\\' | ';')
    }) {
        return false;
    }
    if h.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    if h.starts_with('.') || h.ends_with('.') || h.contains("..") {
        return false;
    }
    h.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

/// Transient UTF-8 string buffer that zeroes its bytes on `Drop` so sensitive password/DSN
/// fragments are wiped even when parsing exits early with `Err(PgSyncError::InvalidDsn)`.
struct ZeroizingString(String);

impl ZeroizingString {
    fn new() -> Self {
        Self(String::new())
    }

    fn with_capacity(cap: usize) -> Self {
        Self(String::with_capacity(cap))
    }

    fn into_secret_dsn(mut self) -> SecretDsn {
        let s = std::mem::take(&mut self.0);
        SecretDsn::new(s)
    }
}

impl Drop for ZeroizingString {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.0).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
    }
}

fn uri_scheme_len(raw: &str) -> Option<usize> {
    let bytes = raw.as_bytes();
    if bytes.len() >= 13 && bytes[..13].eq_ignore_ascii_case(b"postgresql://") {
        Some(13)
    } else if bytes.len() >= 11 && bytes[..11].eq_ignore_ascii_case(b"postgres://") {
        Some(11)
    } else {
        None
    }
}

fn normalize_and_validate_raw_dsn(
    raw: &str,
) -> Result<(SecretDsn, Option<&'static str>, bool), PgSyncError> {
    if let Some(scheme_len) = uri_scheme_len(raw) {
        // Reject any unescaped `#` anywhere in a PostgreSQL URI DSN.
        if raw.contains('#') {
            return Err(PgSyncError::InvalidDsn);
        }

        let after_scheme = &raw[scheme_len..];

        // Reject > 1 unescaped `@` across the ENTIRE URI after the scheme (blocks unescaped `@`
        // in passwords combined with `?` query params as well as multi-`@` authorities).
        if after_scheme.bytes().filter(|&b| b == b'@').count() > 1 {
            return Err(PgSyncError::InvalidDsn);
        }

        // Align strictly with `tokio_postgres::UrlParser::parse_credentials`, which scans for `@`
        // BEFORE splitting on `/` or `?`. If `@` is present, split on `@` first and forbid
        // unescaped `/`, `?`, or `#` in `userinfo` (simultaneously defeating unescaped `?`/`/`
        // in passwords AND unescaped `@` inside paths or query strings).
        let (userinfo_opt, host_path_query) = match after_scheme.split_once('@') {
            Some((userinfo, rest)) => {
                if userinfo.contains('/') || userinfo.contains('?') || userinfo.contains('#') {
                    return Err(PgSyncError::InvalidDsn);
                }
                (Some(userinfo), rest)
            }
            None => (None, after_scheme),
        };

        let (host_and_path, query_opt) = match host_path_query.split_once('?') {
            Some((hp, q)) => (hp, Some(q)),
            None => (host_path_query, None),
        };
        let (_host_port, path_opt) = match host_and_path.split_once('/') {
            Some((hp, path)) => (hp, Some(path)),
            None => (host_and_path, None),
        };

        // Defeat unescaped `/`, `@`, `#`, or `?` inside the URI path.
        if let Some(path) = path_opt {
            if path.contains('@') || path.contains('/') || path.contains('#') || path.contains('?')
            {
                return Err(PgSyncError::InvalidDsn);
            }
        }

        // Normalize `sslmode=verify-full` / `sslmode=verify-ca` strictly inside query params
        // so `tokio-postgres` accepts them while `MakeRustlsConnect` enforces full TLS verification.
        let mut override_ssl_mode: Option<&'static str> = None;
        if let Some(query) = query_opt {
            let mut rewritten_parts: Vec<&str> = Vec::new();
            let mut modified = false;
            for part in query.split('&') {
                if let Some((k, v)) = part.split_once('=') {
                    if k == "sslmode" {
                        match v {
                            "verify-full" => {
                                override_ssl_mode = Some("verify-full");
                                rewritten_parts.push("sslmode=require");
                                modified = true;
                                continue;
                            }
                            "verify-ca" => {
                                override_ssl_mode = Some("verify-ca");
                                rewritten_parts.push("sslmode=require");
                                modified = true;
                                continue;
                            }
                            _ => {
                                override_ssl_mode = None;
                            }
                        }
                    }
                }
                rewritten_parts.push(part);
            }
            if modified {
                let mut out = ZeroizingString::with_capacity(raw.len());
                out.0.push_str(&raw[..scheme_len]);
                if let Some(userinfo) = userinfo_opt {
                    out.0.push_str(userinfo);
                    out.0.push('@');
                }
                out.0.push_str(host_and_path);
                out.0.push('?');
                for (idx, part) in rewritten_parts.iter().enumerate() {
                    if idx > 0 {
                        out.0.push('&');
                    }
                    out.0.push_str(part);
                }
                return Ok((out.into_secret_dsn(), override_ssl_mode, true));
            }
        }

        return Ok((SecretDsn::new(raw), override_ssl_mode, true));
    }

    let (normalized_kv, override_ssl_mode) = normalize_kv_dsn(raw)?;
    Ok((normalized_kv, override_ssl_mode, false))
}

/// Tokenizes a libpq `key=value` connection string respecting single-quoted values and `\'`/`\\`
/// escapes so passwords are NEVER modified, while normalizing `sslmode=verify-full` and
/// `sslmode=verify-ca` to `sslmode=require` for `tokio_postgres::Config::from_str`.
fn normalize_kv_dsn(raw: &str) -> Result<(SecretDsn, Option<&'static str>), PgSyncError> {
    let bytes = raw.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut override_ssl_mode: Option<&'static str> = None;
    let mut replacements: Vec<(usize, usize)> = Vec::new();

    while i < len {
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }

        let key_start = i;
        while i < len && bytes[i] != b'=' && !bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key = &raw[key_start..i];
        if key.is_empty() {
            return Err(PgSyncError::InvalidDsn);
        }

        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len || bytes[i] != b'=' {
            return Err(PgSyncError::InvalidDsn);
        }
        i += 1; // consume '='

        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= len {
            if key == "sslmode" {
                override_ssl_mode = None;
            }
            break;
        }

        let val_start = i;
        let mut unescaped = ZeroizingString::new();
        if bytes[i] == b'\'' {
            i += 1;
            let mut closed = false;
            while i < len {
                if bytes[i] == b'\\' {
                    i += 1;
                    if i >= len {
                        return Err(PgSyncError::InvalidDsn);
                    }
                    let ch = raw[i..].chars().next().ok_or(PgSyncError::InvalidDsn)?;
                    unescaped.0.push(ch);
                    i += ch.len_utf8();
                } else if bytes[i] == b'\'' {
                    i += 1;
                    closed = true;
                    break;
                } else {
                    let ch = raw[i..].chars().next().ok_or(PgSyncError::InvalidDsn)?;
                    unescaped.0.push(ch);
                    i += ch.len_utf8();
                }
            }
            if !closed {
                return Err(PgSyncError::InvalidDsn);
            }
        } else {
            while i < len && !bytes[i].is_ascii_whitespace() {
                if bytes[i] == b'\\' {
                    i += 1;
                    if i >= len {
                        return Err(PgSyncError::InvalidDsn);
                    }
                    let ch = raw[i..].chars().next().ok_or(PgSyncError::InvalidDsn)?;
                    unescaped.0.push(ch);
                    i += ch.len_utf8();
                } else {
                    let ch = raw[i..].chars().next().ok_or(PgSyncError::InvalidDsn)?;
                    unescaped.0.push(ch);
                    i += ch.len_utf8();
                }
            }
        }
        let val_end = i;

        if key == "sslmode" {
            match unescaped.0.as_str() {
                "verify-full" => {
                    override_ssl_mode = Some("verify-full");
                    replacements.push((val_start, val_end));
                }
                "verify-ca" => {
                    override_ssl_mode = Some("verify-ca");
                    replacements.push((val_start, val_end));
                }
                _ => {
                    override_ssl_mode = None;
                }
            }
        }
    }

    if replacements.is_empty() {
        return Ok((SecretDsn::new(raw), override_ssl_mode));
    }

    let mut out = ZeroizingString::with_capacity(raw.len());
    let mut cursor = 0usize;
    for (start, end) in replacements {
        out.0.push_str(&raw[cursor..start]);
        if bytes[start] == b'\'' {
            out.0.push_str("'require'");
        } else {
            out.0.push_str("require");
        }
        cursor = end;
    }
    out.0.push_str(&raw[cursor..]);
    Ok((out.into_secret_dsn(), override_ssl_mode))
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn encryption_key_derivation_modes_and_redaction() {
        let raw_bytes = [0x42u8; 32];
        let hex_key = EncryptionKey::from_str(&hex::encode(raw_bytes)).unwrap();
        let b64_std = EncryptionKey::from_str(&STANDARD.encode(raw_bytes)).unwrap();
        let b64_url = EncryptionKey::from_str(&URL_SAFE.encode(raw_bytes)).unwrap();
        let b64_std_np = EncryptionKey::from_str(&STANDARD_NO_PAD.encode(raw_bytes)).unwrap();
        let b64_url_np = EncryptionKey::from_str(&URL_SAFE_NO_PAD.encode(raw_bytes)).unwrap();
        let direct = EncryptionKey::from_bytes(raw_bytes);

        assert_eq!(hex_key.source(), EncryptionKeySource::Configured);
        assert_eq!(format!("{hex_key:?}"), "EncryptionKey(\"[REDACTED]\")");

        // All encodings of the exact same 32 bytes must decrypt each other's ciphertexts.
        let secret = SecretDsn::new("postgres://ro:super_secret_pw@db.example.com:5432/appdb");
        let ct = direct.encrypt_dsn(7, &secret).unwrap();
        for key in [&hex_key, &b64_std, &b64_url, &b64_std_np, &b64_url_np] {
            let dec = key.decrypt_dsn(7, &ct).unwrap();
            assert_eq!(dec.as_str(), secret.as_str());
        }

        // Passphrase uses exact domain-separated SHA-256.
        let pass = "my-custom-passphrase-2026";
        let pass_key = EncryptionKey::from_str(&format!("  {pass}  ")).unwrap();
        let expected_hash = Sha256::digest([PASSPHRASE_KDF_DOMAIN, pass.as_bytes()].concat());
        let mut expected_arr = [0u8; 32];
        expected_arr.copy_from_slice(&expected_hash);
        let expected_key = EncryptionKey::from_bytes(expected_arr);
        let ct_pass = pass_key.encrypt_dsn(9, &secret).unwrap();
        assert_eq!(
            expected_key.decrypt_dsn(9, &ct_pass).unwrap().as_str(),
            secret.as_str()
        );

        // Empty/unset falls back to ephemeral without crashing.
        let eph_none = EncryptionKey::from_optional_str(None);
        let eph_ws = EncryptionKey::from_optional_str(Some("   \t\n "));
        assert_eq!(eph_none.source(), EncryptionKeySource::Ephemeral);
        assert_eq!(eph_ws.source(), EncryptionKeySource::Ephemeral);
        assert!(EncryptionKey::from_str("   ").is_err());
    }

    #[test]
    fn ciphertext_nonce_uniqueness_tamper_and_aad_rejection() {
        let key = EncryptionKey::from_bytes([0xABu8; 32]);
        let dsn = SecretDsn::new("postgres://user:secret_pass_12345@127.0.0.1:5432/prod");

        let ct1 = key.encrypt_dsn(1, &dsn).unwrap();
        let ct2 = key.encrypt_dsn(1, &dsn).unwrap();
        assert_eq!(ct1[0], DSN_CIPHERTEXT_VERSION);
        assert_eq!(ct2[0], DSN_CIPHERTEXT_VERSION);
        assert_ne!(&ct1[1..13], &ct2[1..13], "nonces must be freshly generated");
        assert_ne!(ct1, ct2);
        assert!(
            !ct1.windows(b"secret_pass_12345".len())
                .any(|w| w == b"secret_pass_12345"),
            "plaintext password must never appear in ciphertext"
        );

        // Cross-project AAD swap must be rejected.
        assert!(matches!(
            key.decrypt_dsn(2, &ct1),
            Err(PgSyncError::DecryptionFailed)
        ));

        // Wrong version byte rejected.
        let mut bad_ver = ct1.clone();
        bad_ver[0] = 0x02;
        assert!(matches!(
            key.decrypt_dsn(1, &bad_ver),
            Err(PgSyncError::DecryptionFailed)
        ));

        // Truncated ciphertext rejected.
        assert!(matches!(
            key.decrypt_dsn(1, &ct1[..DSN_MIN_CIPHERTEXT_LEN - 1]),
            Err(PgSyncError::DecryptionFailed)
        ));

        // Every single bit flip across version, nonce, ciphertext, and Poly1305 tag must fail!
        for idx in 0..ct1.len() {
            let mut tampered = ct1.clone();
            tampered[idx] ^= 0x01;
            assert!(
                matches!(
                    key.decrypt_dsn(1, &tampered),
                    Err(PgSyncError::DecryptionFailed)
                ),
                "bit flip at byte {idx} must be rejected"
            );
        }

        // Wrong key rejected.
        let other_key = EncryptionKey::from_bytes([0xCDu8; 32]);
        assert!(matches!(
            other_key.decrypt_dsn(1, &ct1),
            Err(PgSyncError::DecryptionFailed)
        ));
    }

    #[test]
    fn secret_dsn_redaction_and_dsn_parsing_never_leak_passwords() {
        let secret_pw = "ultra_secret_pw_998877";
        let dsn = SecretDsn::new(format!(
            "postgres://ratata_ro:{secret_pw}@db.internal.example:6432/analytics?sslmode=require&application_name=custom"
        ));
        assert_eq!(format!("{dsn:?}"), "SecretDsn(\"[REDACTED]\")");
        assert!(!format!("{dsn:?}").contains(secret_pw));

        let meta = parse_and_redact_dsn(&dsn).unwrap();
        assert_eq!(
            meta,
            SanitizedPgMeta {
                host: "db.internal.example".to_owned(),
                port: 6432,
                database_name: "analytics".to_owned(),
                username: "ratata_ro".to_owned(),
                ssl_mode: "require".to_owned(),
            }
        );
        let meta_json = serde_json::to_string(&meta).unwrap();
        assert!(!meta_json.contains(secret_pw));

        // IPv6 & Docker service name hosts accepted cleanly.
        let ipv6_meta = parse_and_redact_dsn(&SecretDsn::new(format!(
            "postgres://ratata_ro:{secret_pw}@[::1]:5432/appdb?sslmode=disable"
        )))
        .unwrap();
        assert_eq!(ipv6_meta.host, "::1");
        let docker_meta = parse_and_redact_dsn(&SecretDsn::new(format!(
            "postgres://ratata_ro:{secret_pw}@pg_db:5432/appdb?sslmode=disable"
        )))
        .unwrap();
        assert_eq!(docker_meta.host, "pg_db");

        // Percent-encoded `@`, `/`, `#`, `?` in URI passwords & query params remain valid!
        let enc_meta = parse_and_redact_dsn(&SecretDsn::new(
            "postgres://ratata_ro:p%40ss%2Fw%23rd%3Fq@127.0.0.1:5432/appdb?sslmode=disable",
        ))
        .unwrap();
        assert_eq!(enc_meta.host, "127.0.0.1");
        assert_eq!(enc_meta.database_name, "appdb");

        let (enc_vf_meta, enc_vf_cfg) = parse_dsn_internal(&SecretDsn::new(
            "postgres://role:my%3Fpass%40tail@127.0.0.1:5432/appdb?sslmode=verify-full",
        ))
        .unwrap();
        assert_eq!(enc_vf_meta.host, "127.0.0.1");
        assert_eq!(enc_vf_meta.ssl_mode, "verify-full");
        assert_eq!(enc_vf_cfg.get_ssl_mode(), SslMode::Require);
        assert_eq!(enc_vf_cfg.get_password(), Some(b"my?pass@tail".as_slice()));

        let (enc_query_user_meta, enc_query_user_cfg) = parse_dsn_internal(&SecretDsn::new(
            "postgres://db.example.com:5432/appdb?password=SECRET_PW&user=alice%40corp.com",
        ))
        .unwrap();
        assert_eq!(enc_query_user_meta.host, "db.example.com");
        assert_eq!(enc_query_user_meta.username, "alice@corp.com");
        assert_eq!(
            enc_query_user_cfg.get_password(),
            Some(b"SECRET_PW".as_slice())
        );

        // Libpq KV DSNs with multi-byte UTF-8 passwords straddling byte 11 and byte 13
        // MUST parse cleanly without panicking!
        for utf8_kv in [
            "password=aé host=127.0.0.1 user=ro dbname=appdb",
            "password=aaaé host=127.0.0.1 user=ro dbname=appdb",
        ] {
            let m = parse_and_redact_dsn(&SecretDsn::new(utf8_kv)).unwrap();
            assert_eq!(m.host, "127.0.0.1");
            assert_eq!(m.username, "ro");
            assert_eq!(m.database_name, "appdb");
        }
        // Adjacent single-quoted KV `sslmode='verify-full'connect_timeout=5` preserves quote boundary!
        let (adj_meta, adj_cfg) = parse_dsn_internal(&SecretDsn::new(
            "host=127.0.0.1 user=ro password=pw dbname=appdb sslmode='verify-full'connect_timeout=5",
        ))
        .unwrap();
        assert_eq!(adj_meta.ssl_mode, "verify-full");
        assert_eq!(adj_cfg.get_ssl_mode(), SslMode::Require);
        assert_eq!(
            adj_cfg.get_connect_timeout(),
            Some(&std::time::Duration::from_secs(5))
        );

        // Libpq key-value format + fallback database=username + default port=5432
        let kv_dsn = SecretDsn::new(format!(
            "host=10.0.0.5 user=readonly_u password={secret_pw} sslmode=disable"
        ));
        let kv_meta = parse_and_redact_dsn(&kv_dsn).unwrap();
        assert_eq!(kv_meta.host, "10.0.0.5");
        assert_eq!(kv_meta.port, 5432);
        assert_eq!(kv_meta.username, "readonly_u");
        assert_eq!(kv_meta.database_name, "readonly_u");
        assert_eq!(kv_meta.ssl_mode, "disable");

        // Cloud PostgreSQL sslmode=verify-full & sslmode=verify-ca (URI + libpq KV).
        let (vf_meta, vf_cfg) = parse_dsn_internal(&SecretDsn::new(format!(
            "postgresql://ratata_ro:{secret_pw}@ep-cool-123.us-east-2.aws.neon.tech:5432/neondb?sslmode=verify-full"
        )))
        .unwrap();
        assert_eq!(vf_meta.ssl_mode, "verify-full");
        assert_eq!(vf_cfg.get_ssl_mode(), SslMode::Require);

        let (vc_meta, vc_cfg) = parse_dsn_internal(&SecretDsn::new(format!(
            "postgres://ratata_ro:{secret_pw}@db.supabase.co:5432/postgres?sslmode=verify-ca&connect_timeout=5"
        )))
        .unwrap();
        assert_eq!(vc_meta.ssl_mode, "verify-ca");
        assert_eq!(vc_cfg.get_ssl_mode(), SslMode::Require);

        // Libpq KV with quoted password containing `sslmode=verify-full` literal MUST NOT corrupt password!
        let kv_verify_dsn = SecretDsn::new(
            "host=db.rds.amazonaws.com port=5432 user=ro password='p@ss\\' sslmode=verify-full \\\\ end' dbname=prod sslmode=verify-full",
        );
        let (kv_vf_meta, kv_vf_cfg) = parse_dsn_internal(&kv_verify_dsn).unwrap();
        assert_eq!(kv_vf_meta.ssl_mode, "verify-full");
        assert_eq!(kv_vf_cfg.get_ssl_mode(), SslMode::Require);
        assert_eq!(
            kv_vf_cfg.get_password(),
            Some(b"p@ss' sslmode=verify-full \\ end".as_slice())
        );

        let (kv_vc_meta, kv_vc_cfg) = parse_dsn_internal(&SecretDsn::new(
            "host=db.rds.amazonaws.com user=ro password=secret dbname=prod sslmode='verify-ca'",
        ))
        .unwrap();
        assert_eq!(kv_vc_meta.ssl_mode, "verify-ca");
        assert_eq!(kv_vc_cfg.get_ssl_mode(), SslMode::Require);

        // Last sslmode wins in both URI and KV.
        let (override_meta, override_cfg) = parse_dsn_internal(&SecretDsn::new(format!(
            "postgres://ro:{secret_pw}@127.0.0.1:5432/appdb?sslmode=verify-full&sslmode=disable"
        )))
        .unwrap();
        assert_eq!(override_meta.ssl_mode, "disable");
        assert_eq!(override_cfg.get_ssl_mode(), SslMode::Disable);

        // Invalid DSNs, Unix sockets, unescaped @ / ? / # in URI passwords/queries, multi-byte
        // malformed UTF-8 strings, bad hosts, and secondary port=0 MUST all fail with static
        // generic InvalidDsn (ZERO panics & ZERO password leak!).
        let bad_cases = [
            format!("not-a-dsn://{secret_pw}@:::bad"),
            "ééééééé".to_owned(),
            "éééééé".to_owned(),
            format!("postgres://user:{secret_pw}@/mydb?host=/var/run/postgresql"),
            format!("host=/var/run/postgresql user=u password={secret_pw} dbname=d"),
            format!("host=127.0.0.1,/var/run/postgresql user=u password={secret_pw} dbname=d"),
            format!("postgres://:{secret_pw}@127.0.0.1:5432/db"),
            format!("postgres://user:{secret_pw}@127.0.0.1:0/db"),
            format!("host=127.0.0.1,127.0.0.1 port=5432,0 user=u password={secret_pw} dbname=db"),
            format!("postgres://ratata_ro:p@{secret_pw}@127.0.0.1:5432/appdb?sslmode=disable"),
            format!(
                "postgres://ratata_ro:p@{secret_pw}/SECRET_DB_999@127.0.0.1:5432/appdb?sslmode=disable"
            ),
            format!("postgres://ratata_ro:my_secret/{secret_pw}@127.0.0.1:5432/appdb"),
            format!("postgres://ratata_ro:{secret_pw}@127.0.0.1:5432/appdb#FRAG_{secret_pw}"),
            // URI parser-differential attacks (unescaped ? and/or @ across userinfo/query):
            format!("postgres://ro:p?x@{secret_pw}/LEAK_DB?options=y@127.0.0.1:5432/appdb"),
            format!(
                "postgres://ratata_rw:p@{secret_pw}?application_name=x@127.0.0.1:5432/appdb"
            ),
            "postgres://role:p?x=1&sslmode=verify-full&z=@127.0.0.1:5432/appdb".to_owned(),
            "postgres://role:my?pass@127.0.0.1:5432/appdb?sslmode=verify-full".to_owned(),
            format!("postgres://db.example.com:5432/appdb?password={secret_pw}&user=alice@corp.com"),
            format!("host=evil@127.0.0.1 user=u password={secret_pw} dbname=appdb"),
            format!("host=127.0.0.1/evil user=u password={secret_pw} dbname=appdb"),
            format!("host=.bad.example user=u password={secret_pw} dbname=appdb"),
            format!("host=a..b.example user=u password={secret_pw} dbname=appdb"),
            format!("host=db.example user=u password='{secret_pw} dbname=appdb"),
            String::new(),
        ];
        for bad in bad_cases {
            let err = parse_and_redact_dsn(&SecretDsn::new(bad.clone())).unwrap_err();
            assert!(
                matches!(err, PgSyncError::InvalidDsn),
                "expected InvalidDsn for {bad:?}, got {err:?}"
            );
            let msg = err.to_string();
            assert!(!msg.contains(secret_pw), "error leaked password: {msg}");
        }
    }

    proptest! {
        #[test]
        fn prop_parse_and_redact_dsn_never_panics_on_arbitrary_utf8(raw in "\\PC{0,128}") {
            let _ = parse_and_redact_dsn(&SecretDsn::new(raw));
        }

        #[test]
        fn prop_chacha20poly1305_roundtrip_and_project_aad_isolation(
            key_bytes in any::<[u8; 32]>(),
            project_a in any::<i64>(),
            project_b in any::<i64>(),
            plaintext in "\\PC{0,256}",
        ) {
            let key = EncryptionKey::from_bytes(key_bytes);
            let secret = SecretDsn::new(plaintext.clone());
            let ct = key.encrypt_dsn(project_a, &secret).unwrap();

            prop_assert!(ct.len() >= DSN_MIN_CIPHERTEXT_LEN);
            prop_assert_eq!(ct[0], DSN_CIPHERTEXT_VERSION);

            let dec = key.decrypt_dsn(project_a, &ct).unwrap();
            prop_assert_eq!(dec.as_str(), plaintext.as_str());

            if project_a != project_b {
                prop_assert!(matches!(
                    key.decrypt_dsn(project_b, &ct),
                    Err(PgSyncError::DecryptionFailed)
                ));
            }
        }
    }
}
