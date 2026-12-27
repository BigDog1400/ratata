//! Structured HTTP JSON error mapping for `ratata-server`.
//!
//! Guarantees clean JSON `{ "error": ..., "code": ... }` responses with exact HTTP status codes,
//! `Retry-After` headers on `429 Too Many Requests`, `Content-Range` + `Accept-Ranges` headers on
//! `416 Range Not Satisfiable`, and zero credential or secret leakage.

use crate::ingest_writer::IngestEnqueueError;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use ratata_core::RtrpError;
use ratata_pgsync::PgSyncError;
use ratata_s3::BlobStoreError;
use ratata_storage::{SqlConsoleError, StorageError};
use serde::Serialize;

/// Unified API error type returned by all `ratata-server` extractors, middleware, and handlers.
#[derive(Debug)]
pub enum ApiError {
    BadRequest {
        message: String,
        code: &'static str,
    },
    Unauthorized {
        message: String,
        code: &'static str,
    },
    Forbidden {
        message: String,
        code: &'static str,
    },
    NotFound {
        message: String,
        code: &'static str,
    },
    RequestTimeout {
        message: String,
        code: &'static str,
    },
    Conflict {
        message: String,
        code: &'static str,
    },
    PayloadTooLarge {
        message: String,
        code: &'static str,
    },
    UnsupportedMediaType {
        message: String,
        code: &'static str,
    },
    RangeNotSatisfiable {
        message: String,
        code: &'static str,
        total_len: u64,
    },
    TooManyRequests {
        message: String,
        code: &'static str,
        retry_after_secs: u64,
    },
    BadGateway {
        message: String,
        code: &'static str,
    },
    ServiceUnavailable {
        message: String,
        code: &'static str,
    },
    GatewayTimeout {
        message: String,
        code: &'static str,
    },
    Internal {
        message: String,
        code: &'static str,
    },
}

#[derive(Debug, Serialize)]
struct ErrorBody<'a> {
    error: &'a str,
    code: &'a str,
}

impl ApiError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::BadRequest {
            message: message.into(),
            code: "bad_request",
        }
    }

    pub fn bad_request_with_code(message: impl Into<String>, code: &'static str) -> Self {
        Self::BadRequest {
            message: message.into(),
            code,
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::Unauthorized {
            message: message.into(),
            code: "unauthorized",
        }
    }

    pub fn unauthorized_with_code(message: impl Into<String>, code: &'static str) -> Self {
        Self::Unauthorized {
            message: message.into(),
            code,
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden {
            message: message.into(),
            code: "forbidden",
        }
    }

    pub fn forbidden_with_code(message: impl Into<String>, code: &'static str) -> Self {
        Self::Forbidden {
            message: message.into(),
            code,
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound {
            message: message.into(),
            code: "not_found",
        }
    }

    pub fn request_timeout(message: impl Into<String>, code: &'static str) -> Self {
        Self::RequestTimeout {
            message: message.into(),
            code,
        }
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict {
            message: message.into(),
            code: "conflict",
        }
    }

    pub fn payload_too_large(message: impl Into<String>) -> Self {
        Self::PayloadTooLarge {
            message: message.into(),
            code: "payload_too_large",
        }
    }

    pub fn payload_too_large_with_code(message: impl Into<String>, code: &'static str) -> Self {
        Self::PayloadTooLarge {
            message: message.into(),
            code,
        }
    }

    pub fn unsupported_media_type(message: impl Into<String>) -> Self {
        Self::UnsupportedMediaType {
            message: message.into(),
            code: "unsupported_media_type",
        }
    }

    pub fn range_not_satisfiable(message: impl Into<String>, total_len: u64) -> Self {
        Self::RangeNotSatisfiable {
            message: message.into(),
            code: "range_not_satisfiable",
            total_len,
        }
    }

    pub fn rate_limited(retry_after_secs: u64) -> Self {
        Self::rate_limited_with_message("ingestion queue saturated", retry_after_secs)
    }

    pub fn rate_limited_with_message(message: impl Into<String>, retry_after_secs: u64) -> Self {
        Self::TooManyRequests {
            message: message.into(),
            code: "rate_limited",
            retry_after_secs: retry_after_secs.max(1),
        }
    }

    pub fn bad_gateway(message: impl Into<String>, code: &'static str) -> Self {
        Self::BadGateway {
            message: message.into(),
            code,
        }
    }

    pub fn service_unavailable(message: impl Into<String>) -> Self {
        Self::ServiceUnavailable {
            message: message.into(),
            code: "service_unavailable",
        }
    }

    pub fn gateway_timeout(message: impl Into<String>, code: &'static str) -> Self {
        Self::GatewayTimeout {
            message: message.into(),
            code,
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::Internal {
            message: message.into(),
            code: "internal_error",
        }
    }

    pub fn status_code(&self) -> StatusCode {
        match self {
            Self::BadRequest { .. } => StatusCode::BAD_REQUEST,
            Self::Unauthorized { .. } => StatusCode::UNAUTHORIZED,
            Self::Forbidden { .. } => StatusCode::FORBIDDEN,
            Self::NotFound { .. } => StatusCode::NOT_FOUND,
            Self::RequestTimeout { .. } => StatusCode::REQUEST_TIMEOUT,
            Self::Conflict { .. } => StatusCode::CONFLICT,
            Self::PayloadTooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            Self::UnsupportedMediaType { .. } => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::RangeNotSatisfiable { .. } => StatusCode::RANGE_NOT_SATISFIABLE,
            Self::TooManyRequests { .. } => StatusCode::TOO_MANY_REQUESTS,
            Self::BadGateway { .. } => StatusCode::BAD_GATEWAY,
            Self::ServiceUnavailable { .. } => StatusCode::SERVICE_UNAVAILABLE,
            Self::GatewayTimeout { .. } => StatusCode::GATEWAY_TIMEOUT,
            Self::Internal { .. } => StatusCode::INTERNAL_SERVER_ERROR,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        match self {
            Self::TooManyRequests {
                message,
                code,
                retry_after_secs,
            } => {
                let mut resp = (
                    status,
                    Json(ErrorBody {
                        error: &message,
                        code,
                    }),
                )
                    .into_response();
                if let Ok(val) = HeaderValue::from_str(&retry_after_secs.to_string()) {
                    resp.headers_mut().insert(header::RETRY_AFTER, val);
                }
                resp
            }
            Self::RangeNotSatisfiable {
                message,
                code,
                total_len,
            } => {
                let mut resp = (
                    status,
                    Json(ErrorBody {
                        error: &message,
                        code,
                    }),
                )
                    .into_response();
                if let Ok(val) = HeaderValue::from_str(&format!("bytes */{total_len}")) {
                    resp.headers_mut().insert(header::CONTENT_RANGE, val);
                }
                resp.headers_mut()
                    .insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
                resp
            }
            Self::BadRequest { message, code }
            | Self::Unauthorized { message, code }
            | Self::Forbidden { message, code }
            | Self::NotFound { message, code }
            | Self::RequestTimeout { message, code }
            | Self::Conflict { message, code }
            | Self::PayloadTooLarge { message, code }
            | Self::UnsupportedMediaType { message, code }
            | Self::BadGateway { message, code }
            | Self::ServiceUnavailable { message, code }
            | Self::GatewayTimeout { message, code }
            | Self::Internal { message, code } => (
                status,
                Json(ErrorBody {
                    error: &message,
                    code,
                }),
            )
                .into_response(),
        }
    }
}

impl From<RtrpError> for ApiError {
    fn from(err: RtrpError) -> Self {
        let code = err.code();
        let message = err.to_string();
        match err {
            RtrpError::CompressedTooLarge { .. }
            | RtrpError::UncompressedTooLarge { .. }
            | RtrpError::DecompressedOverflow { .. }
            | RtrpError::CollectionLimitExceeded { .. } => {
                Self::payload_too_large_with_code(message, code)
            }
            _ => Self::bad_request_with_code(message, code),
        }
    }
}

impl From<SqlConsoleError> for ApiError {
    fn from(err: SqlConsoleError) -> Self {
        match err {
            SqlConsoleError::Forbidden(msg) => Self::forbidden_with_code(msg, "sql_forbidden"),
            SqlConsoleError::Timeout(msg) => Self::request_timeout(msg, "sql_timeout"),
            SqlConsoleError::InvalidQuery(msg) => Self::bad_request_with_code(msg, "sql_invalid"),
            SqlConsoleError::PoolBusy(msg) => Self::ServiceUnavailable {
                message: msg,
                code: "sql_pool_busy",
            },
            SqlConsoleError::Storage(storage_err) => Self::from(storage_err),
        }
    }
}

impl From<BlobStoreError> for ApiError {
    fn from(err: BlobStoreError) -> Self {
        match err {
            BlobStoreError::NotFound(_) => Self::not_found("object not found in object storage"),
            BlobStoreError::RangeNotSatisfiable { total_size, .. } => Self::range_not_satisfiable(
                "requested byte range is not satisfiable",
                total_size.unwrap_or(0),
            ),
            BlobStoreError::InvalidKey(_) => {
                Self::bad_request_with_code("invalid object storage key", "invalid_object_key")
            }
            BlobStoreError::InvalidConfig(_) => {
                tracing::error!(error = %err, "object storage configuration error");
                Self::internal("object storage configuration error")
            }
            BlobStoreError::Timeout(_) => {
                tracing::warn!(error = %err, "object storage request timed out");
                Self::gateway_timeout("object storage request timed out", "blob_store_timeout")
            }
            BlobStoreError::Upstream {
                status, ref code, ..
            } => {
                tracing::warn!(
                    status,
                    s3_code = code.as_deref().unwrap_or(""),
                    "upstream object storage returned error"
                );
                Self::bad_gateway(
                    format!("object storage upstream error (HTTP {status})"),
                    "blob_store_upstream_error",
                )
            }
            BlobStoreError::Signing(_)
            | BlobStoreError::Xml(_)
            | BlobStoreError::Io(_)
            | BlobStoreError::InvalidMultipart(_) => {
                tracing::error!(error = %err, "object storage transfer failed");
                Self::bad_gateway("object storage transfer failed", "blob_store_error")
            }
        }
    }
}

impl From<StorageError> for ApiError {
    fn from(err: StorageError) -> Self {
        match err {
            StorageError::NotFound(msg) => Self::not_found(msg),
            StorageError::Conflict(msg) => Self::conflict(msg),
            StorageError::InvalidInput(msg) => Self::bad_request(msg),
            StorageError::Stats(e) => Self::bad_request(e.to_string()),
            StorageError::Codec(msg) => {
                if msg.to_ascii_lowercase().contains("limit")
                    || msg.to_ascii_lowercase().contains("exceed")
                {
                    Self::payload_too_large(msg)
                } else {
                    Self::bad_request(msg)
                }
            }
            StorageError::Json(e) => Self::bad_request(format!("invalid json payload: {e}")),
            StorageError::Sqlite(e) => {
                tracing::error!(error = %e, "sqlite storage error");
                Self::internal("storage operation failed")
            }
            StorageError::Io(e) => {
                tracing::error!(error = %e, "storage i/o error");
                Self::internal("storage i/o operation failed")
            }
            StorageError::Internal(msg) => {
                tracing::error!(error = %msg, "internal storage error");
                Self::internal("internal storage error")
            }
        }
    }
}

impl From<PgSyncError> for ApiError {
    fn from(err: PgSyncError) -> Self {
        let msg = err.sanitized_message();
        if err.is_invalid_input() {
            Self::BadRequest {
                message: msg,
                code: "invalid_warehouse_input",
            }
        } else if err.is_not_found() {
            Self::NotFound {
                message: msg,
                code: "not_found",
            }
        } else if err.is_conflict() {
            Self::Conflict {
                message: msg,
                code: "conflict",
            }
        } else if err.is_timeout() {
            Self::GatewayTimeout {
                message: msg,
                code: "upstream_timeout",
            }
        } else if err.is_upstream_error() {
            Self::BadGateway {
                message: msg,
                code: "upstream_error",
            }
        } else {
            tracing::error!(error = %msg, "internal pgsync error");
            Self::Internal {
                message: "warehouse sync internal error".to_owned(),
                code: "internal_error",
            }
        }
    }
}

impl From<IngestEnqueueError> for ApiError {
    fn from(err: IngestEnqueueError) -> Self {
        match err {
            IngestEnqueueError::PayloadTooLarge(msg) => Self::payload_too_large(msg),
            IngestEnqueueError::Backpressure { retry_after_secs } => {
                Self::rate_limited(retry_after_secs)
            }
            IngestEnqueueError::ShuttingDown => {
                Self::service_unavailable("server is shutting down")
            }
            IngestEnqueueError::InvalidInput(msg) => Self::bad_request(msg),
            IngestEnqueueError::Storage(msg) => {
                tracing::error!(error = %msg, "batch writer storage error");
                Self::internal("ingestion storage error")
            }
        }
    }
}

impl From<tokio::task::JoinError> for ApiError {
    fn from(err: tokio::task::JoinError) -> Self {
        tracing::error!(error = %err, "blocking worker task failed");
        Self::internal("internal task execution failure")
    }
}

/// Executes a blocking `Storage` closure on Tokio's blocking pool and maps both join and storage errors.
pub async fn run_storage<T, F>(f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, StorageError> + Send + 'static,
{
    let res = tokio::task::spawn_blocking(f).await?;
    res.map_err(ApiError::from)
}
