//! Admin authentication endpoints:
//! - `GET  /api/auth/status`
//! - `POST /api/auth/setup`
//! - `POST /api/auth/login`
//! - `POST /api/auth/logout`
//! - `GET  /api/auth/me`

use crate::auth::{
    build_logout_set_cookie, build_session_set_cookie, extract_session_cookie, session_expires_at,
    should_set_secure_cookie, validate_email, validate_password, AdminAuth,
};
use crate::error::{run_storage, ApiError};
use crate::routes::{ApiJson, MAX_AUTH_BODY_BYTES};
use crate::state::AppState;
use axum::extract::State;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use ratata_core::ProjectId;
use ratata_storage::StorageError;
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Serialize)]
pub struct AuthStatusResponse {
    pub setup_required: bool,
}

#[derive(Deserialize)]
pub struct SetupRequest {
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub name: Option<String>,
}

impl fmt::Debug for SetupRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetupRequest")
            .field("email", &self.email)
            .field("password", &"[REDACTED]")
            .field("name", &self.name)
            .finish()
    }
}

#[derive(Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

impl fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LoginRequest")
            .field("email", &self.email)
            .field("password", &"[REDACTED]")
            .finish()
    }
}

#[derive(Debug, Serialize)]
pub struct AuthUserView {
    pub id: i64,
    pub email: String,
    pub name: Option<String>,
    pub role: String,
}

#[derive(Debug, Serialize)]
pub struct AuthUserEnvelope {
    pub user: AuthUserView,
}

#[derive(Debug, Serialize)]
pub struct LogoutResponse {
    pub ok: bool,
}

#[derive(Debug, Serialize)]
#[serde(tag = "auth_type", rename_all = "snake_case")]
pub enum AuthMeResponse {
    Session {
        authenticated: bool,
        user: AuthUserView,
    },
    ApiKey {
        authenticated: bool,
        key_id: i64,
        key_prefix: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_id: Option<ProjectId>,
    },
}

/// `GET /api/auth/status` — unauthenticated check for whether initial setup is still required.
pub async fn auth_status(
    State(state): State<AppState>,
) -> Result<Json<AuthStatusResponse>, ApiError> {
    let storage = state.storage.clone();
    let count = run_storage(move || storage.count_admin_users()).await?;
    Ok(Json(AuthStatusResponse {
        setup_required: count == 0,
    }))
}

/// `POST /api/auth/setup` — creates the initial admin user strictly when `admin_users == 0`.
pub async fn auth_setup(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<SetupRequest, MAX_AUTH_BODY_BYTES>,
) -> Result<Response, ApiError> {
    let email = validate_email(&req.email)?;
    validate_password(&req.password)?;
    let name = req
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    if let Some(ref n) = name {
        if n.chars().count() > 128 {
            return Err(ApiError::bad_request("name must be <= 128 characters"));
        }
    }

    // Fast pre-check BEFORE Argon2id to block CPU/RAM spam once setup is completed.
    let storage_pre = state.storage.clone();
    let existing_count = run_storage(move || storage_pre.count_admin_users()).await?;
    if existing_count > 0 {
        return Err(ApiError::forbidden_with_code(
            "initial admin setup already completed",
            "setup_already_completed",
        ));
    }

    let password_hash = state.passwords.hash_password(req.password).await?;

    let (signed_cookie, token_hash) = state.cookie_signer.issue_session_token();
    let now = Utc::now();
    let expires_at = session_expires_at(now);

    let storage_write = state.storage.clone();
    let email_for_db = email.clone();
    let name_for_db = name.clone();
    let user = tokio::task::spawn_blocking(move || {
        let user = storage_write.create_initial_admin_user(
            &email_for_db,
            &password_hash,
            name_for_db.as_deref(),
            now,
        )?;
        storage_write.create_admin_session(user.id, &token_hash, expires_at, now)?;
        Ok::<_, StorageError>(user)
    })
    .await?
    .map_err(|err| match err {
        StorageError::Conflict(_) => ApiError::forbidden_with_code(
            "initial admin setup already completed",
            "setup_already_completed",
        ),
        other => ApiError::from(other),
    })?;

    let secure = should_set_secure_cookie(state.config.cookie_secure, &headers);
    let set_cookie = build_session_set_cookie(signed_cookie, secure);

    let mut resp = (
        StatusCode::CREATED,
        Json(AuthUserEnvelope {
            user: AuthUserView {
                id: user.id,
                email: user.email,
                name: user.name,
                role: user.role,
            },
        }),
    )
        .into_response();
    resp.headers_mut().append(header::SET_COOKIE, set_cookie);
    Ok(resp)
}

/// `POST /api/auth/login` — verifies credentials with constant-time dummy Argon2id guard on
/// unknown emails and issues a DB-backed HMAC-signed session cookie.
pub async fn auth_login(
    State(state): State<AppState>,
    headers: HeaderMap,
    ApiJson(req): ApiJson<LoginRequest, MAX_AUTH_BODY_BYTES>,
) -> Result<Response, ApiError> {
    let trimmed_email = req.email.trim().to_lowercase();
    if trimmed_email.is_empty() || trimmed_email.len() > 254 || req.password.is_empty() {
        return Err(ApiError::unauthorized_with_code(
            "invalid credentials",
            "invalid_credentials",
        ));
    }
    if req.password.len() > 1024 {
        return Err(ApiError::unauthorized_with_code(
            "invalid credentials",
            "invalid_credentials",
        ));
    }

    let storage_lookup = state.storage.clone();
    let email_lookup = trimmed_email.clone();
    let found_user =
        run_storage(move || storage_lookup.find_admin_user_by_email(&email_lookup)).await?;

    let Some(user) = found_user else {
        // Constant-time timing-oracle defense: execute dummy Argon2id verification on missing email.
        state.passwords.dummy_verify(req.password).await?;
        return Err(ApiError::unauthorized_with_code(
            "invalid credentials",
            "invalid_credentials",
        ));
    };

    let valid = state
        .passwords
        .verify_password(req.password, user.password_hash.clone())
        .await?;
    if !valid {
        return Err(ApiError::unauthorized_with_code(
            "invalid credentials",
            "invalid_credentials",
        ));
    }

    let (signed_cookie, token_hash) = state.cookie_signer.issue_session_token();
    let now = Utc::now();
    let expires_at = session_expires_at(now);
    let user_id = user.id;

    let storage_sess = state.storage.clone();
    run_storage(move || storage_sess.create_admin_session(user_id, &token_hash, expires_at, now))
        .await?;

    let secure = should_set_secure_cookie(state.config.cookie_secure, &headers);
    let set_cookie = build_session_set_cookie(signed_cookie, secure);

    let mut resp = (
        StatusCode::OK,
        Json(AuthUserEnvelope {
            user: AuthUserView {
                id: user.id,
                email: user.email,
                name: user.name,
                role: user.role,
            },
        }),
    )
        .into_response();
    resp.headers_mut().append(header::SET_COOKIE, set_cookie);
    Ok(resp)
}

/// `POST /api/auth/logout` — deletes the active session from SQLite and clears the cookie.
pub async fn auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(cookie_val) = extract_session_cookie(&headers) {
        if let Some(token_hash) = state.cookie_signer.verify_session_cookie(&cookie_val) {
            let storage = state.storage.clone();
            let _ = run_storage(move || storage.delete_admin_session(&token_hash)).await?;
        }
    }

    let secure = should_set_secure_cookie(state.config.cookie_secure, &headers);
    let clear_cookie = build_logout_set_cookie(secure);

    let mut resp = (StatusCode::OK, Json(LogoutResponse { ok: true })).into_response();
    resp.headers_mut().append(header::SET_COOKIE, clear_cookie);
    Ok(resp)
}

/// `GET /api/auth/me` — returns the authenticated admin session or `rat_sk_*` identity.
pub async fn auth_me(auth: AdminAuth) -> Json<AuthMeResponse> {
    match auth {
        AdminAuth::Session {
            user_id,
            email,
            name,
            role,
            ..
        } => Json(AuthMeResponse::Session {
            authenticated: true,
            user: AuthUserView {
                id: user_id,
                email,
                name,
                role,
            },
        }),
        AdminAuth::ApiKey {
            key_id,
            key_prefix,
            project_id,
        } => Json(AuthMeResponse::ApiKey {
            authenticated: true,
            key_id,
            key_prefix,
            project_id,
        }),
    }
}
