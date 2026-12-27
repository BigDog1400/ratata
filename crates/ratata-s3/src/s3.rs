//! Lightweight AWS SigV4 S3 / Tigris [`BlobStore`] backend (`S3BlobStore`).
//!
//! - Uses path-style addressing (`{endpoint}/{bucket}/{encoded_key}`) for Tigris, MinIO, and local
//!   S3-compatible mocks.
//! - Signs requests with `aws-sigv4 1.7.1` using S3-mandatory `PayloadChecksumKind::XAmzSha256`,
//!   `PercentEncodingMode::Single`, and `UriPathNormalizationMode::Disabled`.
//! - Disables all automatic HTTP response decompression (`no_gzip`, `no_brotli`, `no_deflate`,
//!   `no_zstd`) so `.rpack`/`.rbin.zst` objects preserve exact byte-for-byte Range semantics.
//! - Streams `put_file` with O(1) RAM via streaming SHA-256 precomputation + explicit `Content-Length`
//!   + `tokio::fs::File`, and `put_stream` via `UNSIGNED-PAYLOAD` + `reqwest::Body::wrap_stream`.
//! - Redacts all credentials in `Debug` output and never embeds secrets in error messages.

use crate::xml::{
    build_complete_multipart_xml, build_replays_lifecycle_xml,
    parse_complete_multipart_upload_result, parse_initiate_multipart_upload_result,
    parse_list_bucket_result, parse_s3_error,
};
use crate::{
    encode_key_path, encode_query_component, parse_content_range_spec, parse_content_range_total,
    validate_object_key, validate_ordered_parts, validate_prefix, BlobBackendKind, BlobStore,
    BlobStoreError, BlobStoreMetrics, BlobStoreMetricsSnapshot, BlobStreamResponse,
    BoundedChunkStream, BoxFuture, ByteStream, CompletedPart, MultipartUpload, ObjectInfo,
    ObjectMetadata, PutObjectOutput, MAX_MULTIPART_PART_NUMBER, STREAM_CHUNK_BYTES,
};
use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, PayloadChecksumKind, PercentEncodingMode, SignableBody, SignableRequest, SigningParams,
    SigningSettings, UriPathNormalizationMode,
};
use aws_sigv4::sign::v4;
use aws_smithy_runtime_api::client::identity::Identity;
use bytes::Bytes;
use futures_core::Stream;
use futures_util::StreamExt;
use http::header::{CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, ETAG, LAST_MODIFIED};
use http::{Method, StatusCode};
use reqwest::Body;
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::Read as _;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, SystemTime};

/// Default HTTP connect timeout for S3/Tigris connections (10 seconds).
pub const DEFAULT_S3_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default HTTP request timeout for S3/Tigris transfers (120 seconds).
pub const DEFAULT_S3_REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// Default bounded retry count for repeatable operations on 5xx / transient network errors.
pub const DEFAULT_S3_MAX_RETRIES: u32 = 2;
/// Maximum number of ListObjects pages fetched in a single `list_objects` call (safety bound).
const MAX_LIST_PAGES: usize = 10_000;

/// Configuration for [`S3BlobStore`].
///
/// Implements a secret-redacting [`fmt::Debug`] so credentials never leak into logs.
#[derive(Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub bucket: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub connect_timeout: Duration,
    pub request_timeout: Duration,
    pub max_retries: u32,
}

impl S3Config {
    /// Creates a new [`S3Config`] with production-tuned timeouts and retry defaults.
    pub fn new(
        endpoint: impl Into<String>,
        bucket: impl Into<String>,
        region: impl Into<String>,
        access_key_id: impl Into<String>,
        secret_access_key: impl Into<String>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            bucket: bucket.into(),
            region: region.into(),
            access_key_id: access_key_id.into(),
            secret_access_key: secret_access_key.into(),
            session_token: None,
            connect_timeout: DEFAULT_S3_CONNECT_TIMEOUT,
            request_timeout: DEFAULT_S3_REQUEST_TIMEOUT,
            max_retries: DEFAULT_S3_MAX_RETRIES,
        }
    }

    /// Attaches an optional temporary AWS STS session token.
    pub fn with_session_token(mut self, token: impl Into<String>) -> Self {
        self.session_token = Some(token.into());
        self
    }

    /// Overrides the HTTP connect timeout.
    pub fn with_connect_timeout(mut self, timeout: Duration) -> Self {
        self.connect_timeout = timeout;
        self
    }

    /// Overrides the overall HTTP request timeout.
    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout;
        self
    }

    /// Overrides the bounded retry count for repeatable transient failures.
    pub fn with_max_retries(mut self, max_retries: u32) -> Self {
        self.max_retries = max_retries;
        self
    }
}

impl fmt::Debug for S3Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3Config")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .field("access_key_id", &"[REDACTED]")
            .field("secret_access_key", &"[REDACTED]")
            .field(
                "session_token",
                &self.session_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("connect_timeout", &self.connect_timeout)
            .field("request_timeout", &self.request_timeout)
            .field("max_retries", &self.max_retries)
            .finish()
    }
}

/// SigV4-authenticated S3 / Tigris [`BlobStore`] implementation.
#[derive(Clone)]
pub struct S3BlobStore {
    config: Arc<S3Config>,
    endpoint_base: String,
    encoded_bucket: String,
    client: reqwest::Client,
    metrics: Arc<BlobStoreMetrics>,
}

impl fmt::Debug for S3BlobStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("S3BlobStore")
            .field("config", &self.config)
            .finish()
    }
}

impl S3BlobStore {
    /// Validates `config` and constructs a new [`S3BlobStore`].
    pub fn new(mut config: S3Config) -> Result<Self, BlobStoreError> {
        let trimmed_endpoint = config.endpoint.trim().trim_end_matches('/').to_owned();
        if !(trimmed_endpoint.starts_with("http://") || trimmed_endpoint.starts_with("https://")) {
            return Err(BlobStoreError::InvalidConfig(
                "S3 endpoint must start with 'http://' or 'https://'".to_owned(),
            ));
        }
        let parsed_uri: http::Uri = trimmed_endpoint.parse().map_err(|_| {
            BlobStoreError::InvalidConfig("S3 endpoint is not a valid URI".to_owned())
        })?;
        if parsed_uri.authority().is_none() {
            return Err(BlobStoreError::InvalidConfig(
                "S3 endpoint URI must include a host".to_owned(),
            ));
        }

        let bucket = config.bucket.trim().to_owned();
        if bucket.is_empty()
            || bucket.contains('/')
            || bucket
                .bytes()
                .any(|b| b.is_ascii_whitespace() || b < 0x20 || b == 0x7f)
        {
            return Err(BlobStoreError::InvalidConfig(
                "S3 bucket name must be non-empty and must not contain '/' or whitespace"
                    .to_owned(),
            ));
        }
        let region = config.region.trim().to_owned();
        if region.is_empty() {
            return Err(BlobStoreError::InvalidConfig(
                "S3 region must not be empty".to_owned(),
            ));
        }

        config.endpoint = trimmed_endpoint.clone();
        config.bucket = bucket.clone();
        config.region = region;

        let client = reqwest::Client::builder()
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd()
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .build()
            .map_err(|e| {
                BlobStoreError::InvalidConfig(format!("failed to construct HTTP client: {e}"))
            })?;

        let encoded_bucket = encode_query_component(&bucket);

        Ok(Self {
            config: Arc::new(config),
            endpoint_base: trimmed_endpoint,
            encoded_bucket,
            client,
            metrics: Arc::new(BlobStoreMetrics::new()),
        })
    }

    /// Returns a reference to the redacted [`S3Config`].
    pub fn config(&self) -> &S3Config {
        &self.config
    }

    fn bucket_url(&self, query: Option<&str>) -> String {
        match query {
            Some(q) if !q.is_empty() => {
                format!("{}/{}?{q}", self.endpoint_base, self.encoded_bucket)
            }
            _ => format!("{}/{}", self.endpoint_base, self.encoded_bucket),
        }
    }

    fn object_url(&self, key: &str, query: Option<&str>) -> String {
        let encoded_key = encode_key_path(key);
        match query {
            Some(q) if !q.is_empty() => {
                format!(
                    "{}/{}/{encoded_key}?{q}",
                    self.endpoint_base, self.encoded_bucket
                )
            }
            _ => format!(
                "{}/{}/{encoded_key}",
                self.endpoint_base, self.encoded_bucket
            ),
        }
    }

    fn build_signed_request(
        &self,
        method: Method,
        url: &str,
        extra_headers: &[(&str, &str)],
        signable_body: SignableBody<'_>,
        reqwest_body: Option<Body>,
    ) -> Result<reqwest::Request, BlobStoreError> {
        let creds = Credentials::new(
            self.config.access_key_id.clone(),
            self.config.secret_access_key.clone(),
            self.config.session_token.clone(),
            None,
            "ratata-s3",
        );
        let identity: Identity = creds.into();

        let mut settings = SigningSettings::default();
        settings.payload_checksum_kind = PayloadChecksumKind::XAmzSha256;
        settings.percent_encoding_mode = PercentEncodingMode::Single;
        settings.uri_path_normalization_mode = UriPathNormalizationMode::Disabled;

        let v4_params = v4::SigningParams::builder()
            .identity(&identity)
            .region(&self.config.region)
            .name("s3")
            .time(SystemTime::now())
            .settings(settings)
            .build()
            .map_err(|_| {
                BlobStoreError::Signing("failed to build SigV4 signing params".to_owned())
            })?;
        let signing_params = SigningParams::V4(v4_params);

        let signable_req = SignableRequest::new(
            method.as_str(),
            url,
            extra_headers.iter().copied(),
            signable_body,
        )
        .map_err(|_| {
            BlobStoreError::Signing("failed to construct signable S3 request".to_owned())
        })?;

        let (instructions, _sig) = sign(signable_req, &signing_params)
            .map_err(|_| BlobStoreError::Signing("failed to compute SigV4 signature".to_owned()))?
            .into_parts();

        let mut builder = self.client.request(method, url);
        for &(name, value) in extra_headers {
            builder = builder.header(name, value);
        }
        for (name, value) in instructions.headers() {
            builder = builder.header(name, value);
        }
        if let Some(body) = reqwest_body {
            builder = builder.body(body);
        }

        builder
            .build()
            .map_err(|e| BlobStoreError::Io(format!("failed to build HTTP request: {e}")))
    }

    async fn send_with_retries<F>(
        &self,
        mut make_req: F,
    ) -> Result<reqwest::Response, BlobStoreError>
    where
        F: FnMut() -> BoxFuture<'static, Result<reqwest::Request, BlobStoreError>>,
    {
        let max_attempts = self.config.max_retries.saturating_add(1);
        for attempt in 0..max_attempts {
            let req = make_req().await?;
            match self.client.execute(req).await {
                Ok(resp) => {
                    let status = resp.status();
                    if is_retryable_status(status) && attempt + 1 < max_attempts {
                        // Drain/drop response and back off before re-signing.
                        drop(resp);
                        tokio::time::sleep(retry_backoff(attempt)).await;
                        continue;
                    }
                    return Ok(resp);
                }
                Err(err) => {
                    let retryable = err.is_timeout() || err.is_connect() || err.is_request();
                    if retryable && attempt + 1 < max_attempts {
                        tokio::time::sleep(retry_backoff(attempt)).await;
                        continue;
                    }
                    return Err(map_reqwest_error(err));
                }
            }
        }
        unreachable!("retry loop always returns on final attempt")
    }

    async fn list_objects_v1(
        &self,
        prefix: &str,
        initial_marker: Option<String>,
        mut items: Vec<ObjectInfo>,
    ) -> Result<Vec<ObjectInfo>, BlobStoreError> {
        let mut marker = initial_marker;
        for _ in 0..MAX_LIST_PAGES {
            let mut query_parts = Vec::new();
            if !prefix.is_empty() {
                query_parts.push(format!("prefix={}", encode_query_component(prefix)));
            }
            if let Some(ref m) = marker {
                query_parts.push(format!("marker={}", encode_query_component(m)));
            }
            let query = query_parts.join("&");
            let url = self.bucket_url((!query.is_empty()).then_some(query.as_str()));

            self.metrics.inc_list();
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::GET,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await?;

            if !resp.status().is_success() {
                return Err(read_upstream_error(resp).await);
            }
            let xml_body = resp.text().await.map_err(map_reqwest_error)?;
            let page = parse_list_bucket_result(&xml_body)?;
            let last_key = page.contents.last().map(|c| c.key.clone());
            items.extend(page.contents);

            if !page.is_truncated {
                return Ok(items);
            }
            let next = page.next_marker.or(last_key);
            if next.is_none() || next == marker {
                return Ok(items);
            }
            marker = next;
        }
        Err(BlobStoreError::Upstream {
            status: 200,
            code: Some("TooManyListPages".to_owned()),
            message: format!("list_objects exceeded safety cap of {MAX_LIST_PAGES} pages"),
        })
    }
}

fn is_retryable_status(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::INTERNAL_SERVER_ERROR
            | StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT
    )
}

fn retry_backoff(attempt: u32) -> Duration {
    // 50ms, 150ms, 450ms (capped at 1s).
    let mult = 3u64.saturating_pow(attempt.min(4));
    Duration::from_millis((50u64.saturating_mul(mult)).min(1_000))
}

fn map_reqwest_error(err: reqwest::Error) -> BlobStoreError {
    // Strip URL/query details so signed URLs or tokens can never surface in errors.
    let kind = if err.is_timeout() {
        return BlobStoreError::Timeout("S3 HTTP request timed out".to_owned());
    } else if err.is_connect() {
        "connection failed"
    } else if err.is_body() {
        "body transfer failed"
    } else if err.is_decode() {
        "response decode failed"
    } else {
        "HTTP transport error"
    };
    BlobStoreError::Io(format!("S3 {kind}: {}", err.without_url()))
}

async fn read_upstream_error(resp: reqwest::Response) -> BlobStoreError {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let (code, message) = parse_s3_error(&body).unwrap_or((None, None));
    let sanitized_msg = message.unwrap_or_else(|| {
        let trimmed = body.trim();
        if trimmed.is_empty() {
            format!("HTTP {status} from S3 endpoint")
        } else {
            trimmed.chars().take(256).collect()
        }
    });
    BlobStoreError::Upstream {
        status,
        code,
        message: sanitized_msg,
    }
}

fn header_str(headers: &http::HeaderMap, name: http::HeaderName) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(ToOwned::to_owned)
}

fn header_u64(headers: &http::HeaderMap, name: http::HeaderName) -> Option<u64> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
}

fn compute_file_len_and_sha256(path: &Path) -> Result<(u64, String), BlobStoreError> {
    let mut file = std::fs::File::open(path).map_err(|e| {
        BlobStoreError::Io(format!("failed to open {} for upload: {e}", path.display()))
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; STREAM_CHUNK_BYTES];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            BlobStoreError::Io(format!(
                "failed to read {} for SHA-256: {e}",
                path.display()
            ))
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

/// Counting wrapper for `put_stream` converting `BlobStoreError` to `std::io::Error` for reqwest.
struct CountingUploadStream {
    inner: ByteStream,
    uploaded: Arc<AtomicU64>,
}

impl Stream for CountingUploadStream {
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_next(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Ready(Some(Ok(chunk))) => {
                this.uploaded
                    .fetch_add(chunk.len() as u64, Ordering::Relaxed);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(err))) => {
                Poll::Ready(Some(Err(std::io::Error::other(err.to_string()))))
            }
        }
    }
}

impl BlobStore for S3BlobStore {
    fn backend_kind(&self) -> BlobBackendKind {
        BlobBackendKind::S3
    }

    fn bucket_name(&self) -> &str {
        &self.config.bucket
    }

    fn metrics(&self) -> BlobStoreMetricsSnapshot {
        self.metrics.snapshot()
    }

    fn put_object<'a>(
        &'a self,
        key: &'a str,
        body: Bytes,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_put();
            let url = self.object_url(key, None);
            let len = body.len() as u64;
            let len_str = len.to_string();
            let sha_hex = hex::encode(Sha256::digest(&body));
            let ct = content_type.to_owned();

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let body_clone = body.clone();
                    let ct_clone = ct.clone();
                    let len_clone = len_str.clone();
                    let sha_clone = sha_hex.clone();
                    Box::pin(async move {
                        let headers = [
                            ("content-type", ct_clone.as_str()),
                            ("content-length", len_clone.as_str()),
                        ];
                        this.build_signed_request(
                            Method::PUT,
                            &url_owned,
                            &headers,
                            SignableBody::Precomputed(sha_clone),
                            Some(Body::from(body_clone)),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let etag = header_str(resp.headers(), ETAG);
            self.metrics.add_uploaded(len);
            Ok(PutObjectOutput {
                etag,
                content_length: len,
            })
        })
    }

    fn put_file<'a>(
        &'a self,
        key: &'a str,
        path: &'a Path,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_put();
            let path_owned = path.to_path_buf();
            let (file_len, sha_hex) =
                tokio::task::spawn_blocking(move || compute_file_len_and_sha256(&path_owned))
                    .await
                    .map_err(|e| {
                        self.metrics.inc_error();
                        BlobStoreError::Io(format!("SHA-256 blocking task failed: {e}"))
                    })?
                    .inspect_err(|_| self.metrics.inc_error())?;

            let url = self.object_url(key, None);
            let len_str = file_len.to_string();
            let ct = content_type.to_owned();
            let file_path = path.to_path_buf();

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let ct_clone = ct.clone();
                    let len_clone = len_str.clone();
                    let sha_clone = sha_hex.clone();
                    let path_clone = file_path.clone();
                    Box::pin(async move {
                        let file = tokio::fs::File::open(&path_clone).await.map_err(|e| {
                            BlobStoreError::Io(format!(
                                "failed to open {} for streaming upload: {e}",
                                path_clone.display()
                            ))
                        })?;
                        let headers = [
                            ("content-type", ct_clone.as_str()),
                            ("content-length", len_clone.as_str()),
                        ];
                        this.build_signed_request(
                            Method::PUT,
                            &url_owned,
                            &headers,
                            SignableBody::Precomputed(sha_clone),
                            Some(Body::from(file)),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let etag = header_str(resp.headers(), ETAG);
            self.metrics.add_uploaded(file_len);
            Ok(PutObjectOutput {
                etag,
                content_length: file_len,
            })
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        stream: ByteStream,
        content_length: Option<u64>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_put();
            let url = self.object_url(key, None);
            let uploaded = Arc::new(AtomicU64::new(0));
            let wrapped = CountingUploadStream {
                inner: stream,
                uploaded: Arc::clone(&uploaded),
            };
            let len_str = content_length.map(|l| l.to_string());
            let mut headers: Vec<(&str, &str)> = vec![("content-type", content_type)];
            if let Some(ref s) = len_str {
                headers.push(("content-length", s.as_str()));
            }
            let req = self
                .build_signed_request(
                    Method::PUT,
                    &url,
                    &headers,
                    SignableBody::UnsignedPayload,
                    Some(Body::wrap_stream(wrapped)),
                )
                .inspect_err(|_| self.metrics.inc_error())?;

            let resp = self
                .client
                .execute(req)
                .await
                .map_err(map_reqwest_error)
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let etag = header_str(resp.headers(), ETAG);
            let sent = uploaded.load(Ordering::Relaxed);
            self.metrics.add_uploaded(sent);
            Ok(PutObjectOutput {
                etag,
                content_length: content_length.unwrap_or(sent),
            })
        })
    }

    fn create_multipart_upload<'a>(
        &'a self,
        key: &'a str,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<MultipartUpload, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_multipart();
            let url = self.object_url(key, Some("uploads"));
            let ct = content_type.to_owned();

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let ct_clone = ct.clone();
                    Box::pin(async move {
                        let headers = [("content-type", ct_clone.as_str())];
                        this.build_signed_request(
                            Method::POST,
                            &url_owned,
                            &headers,
                            SignableBody::Bytes(&[]),
                            Some(Body::from(Bytes::new())),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let xml = resp
                .text()
                .await
                .map_err(map_reqwest_error)
                .inspect_err(|_| self.metrics.inc_error())?;
            let upload_id = parse_initiate_multipart_upload_result(&xml)
                .inspect_err(|_| self.metrics.inc_error())?;
            Ok(MultipartUpload {
                key: key.to_owned(),
                upload_id,
                content_type: content_type.to_owned(),
            })
        })
    }

    fn upload_part<'a>(
        &'a self,
        upload: &'a MultipartUpload,
        part_number: u32,
        body: Bytes,
    ) -> BoxFuture<'a, Result<CompletedPart, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(&upload.key) {
                self.metrics.inc_error();
                return Err(err);
            }
            if part_number == 0 || part_number > MAX_MULTIPART_PART_NUMBER {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(format!(
                    "part_number {part_number} out of range 1..={MAX_MULTIPART_PART_NUMBER}"
                )));
            }
            if upload.upload_id.trim().is_empty() {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload_id must not be empty".to_owned(),
                ));
            }
            self.metrics.inc_put();
            self.metrics.inc_multipart();
            let query = format!(
                "partNumber={part_number}&uploadId={}",
                encode_query_component(&upload.upload_id)
            );
            let url = self.object_url(&upload.key, Some(&query));
            let len = body.len() as u64;
            let len_str = len.to_string();
            let sha_hex = hex::encode(Sha256::digest(&body));

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let body_clone = body.clone();
                    let len_clone = len_str.clone();
                    let sha_clone = sha_hex.clone();
                    Box::pin(async move {
                        let headers = [("content-length", len_clone.as_str())];
                        this.build_signed_request(
                            Method::PUT,
                            &url_owned,
                            &headers,
                            SignableBody::Precomputed(sha_clone),
                            Some(Body::from(body_clone)),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let etag = header_str(resp.headers(), ETAG).ok_or_else(|| {
                self.metrics.inc_error();
                BlobStoreError::Upstream {
                    status: resp.status().as_u16(),
                    code: Some("MissingETag".to_owned()),
                    message: format!("S3 upload_part {part_number} response missing ETag header"),
                }
            })?;
            self.metrics.add_uploaded(len);
            Ok(CompletedPart {
                part_number,
                etag,
                size_bytes: len,
            })
        })
    }

    fn complete_multipart_upload<'a>(
        &'a self,
        upload: &'a MultipartUpload,
        parts: &'a [CompletedPart],
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(&upload.key) {
                self.metrics.inc_error();
                return Err(err);
            }
            if upload.upload_id.trim().is_empty() {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload_id must not be empty".to_owned(),
                ));
            }
            if let Err(err) = validate_ordered_parts(parts) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_multipart();
            let total_size: u64 = parts
                .iter()
                .fold(0u64, |acc, p| acc.saturating_add(p.size_bytes));
            let xml_bytes = Bytes::from(build_complete_multipart_xml(parts));
            let len_str = xml_bytes.len().to_string();
            let sha_hex = hex::encode(Sha256::digest(&xml_bytes));
            let query = format!("uploadId={}", encode_query_component(&upload.upload_id));
            let url = self.object_url(&upload.key, Some(&query));

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let body_clone = xml_bytes.clone();
                    let len_clone = len_str.clone();
                    let sha_clone = sha_hex.clone();
                    Box::pin(async move {
                        let headers = [
                            ("content-type", "application/xml"),
                            ("content-length", len_clone.as_str()),
                        ];
                        this.build_signed_request(
                            Method::POST,
                            &url_owned,
                            &headers,
                            SignableBody::Precomputed(sha_clone),
                            Some(Body::from(body_clone)),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let header_etag = header_str(resp.headers(), ETAG);
            let body_text = resp
                .text()
                .await
                .map_err(map_reqwest_error)
                .inspect_err(|_| self.metrics.inc_error())?;
            let xml_etag = parse_complete_multipart_upload_result(&body_text)
                .inspect_err(|_| self.metrics.inc_error())?;
            Ok(PutObjectOutput {
                etag: xml_etag.or(header_etag),
                content_length: total_size,
            })
        })
    }

    fn abort_multipart_upload<'a>(
        &'a self,
        upload: &'a MultipartUpload,
    ) -> BoxFuture<'a, Result<(), BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(&upload.key) {
                self.metrics.inc_error();
                return Err(err);
            }
            if upload.upload_id.trim().is_empty() {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload_id must not be empty".to_owned(),
                ));
            }
            self.metrics.inc_multipart();
            let query = format!("uploadId={}", encode_query_component(&upload.upload_id));
            let url = self.object_url(&upload.key, Some(&query));

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::DELETE,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            let status = resp.status();
            if status.is_success() || status == StatusCode::NOT_FOUND {
                return Ok(());
            }
            self.metrics.inc_error();
            Err(read_upstream_error(resp).await)
        })
    }

    fn get_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Bytes, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_get();
            let url = self.object_url(key, None);
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::GET,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if resp.status() == StatusCode::NOT_FOUND {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            }
            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let bytes = resp
                .bytes()
                .await
                .map_err(map_reqwest_error)
                .inspect_err(|_| self.metrics.inc_error())?;
            self.metrics.add_downloaded(bytes.len() as u64);
            Ok(bytes)
        })
    }

    fn get_object_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<BlobStreamResponse, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_get();
            let url = self.object_url(key, None);
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::GET,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if resp.status() == StatusCode::NOT_FOUND {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            }
            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }

            let header_content_length = header_u64(resp.headers(), CONTENT_LENGTH);
            let content_length = header_content_length.unwrap_or(0);
            let content_type = header_str(resp.headers(), CONTENT_TYPE);
            let etag = header_str(resp.headers(), ETAG);
            let raw_stream = resp.bytes_stream().map(|r| r.map_err(map_reqwest_error));
            let stream: ByteStream = Box::pin(BoundedChunkStream::new(
                Box::pin(raw_stream),
                0,
                None,
                Arc::clone(&self.metrics),
            ));
            Ok(BlobStreamResponse {
                content_length,
                total_size: header_content_length,
                content_type,
                etag,
                stream,
            })
        })
    }

    fn get_range<'a>(
        &'a self,
        key: &'a str,
        start: u64,
        end_inclusive: u64,
    ) -> BoxFuture<'a, Result<Bytes, BlobStoreError>> {
        Box::pin(async move {
            let resp = self.get_range_stream(key, start, end_inclusive).await?;
            let mut stream = resp.stream;
            let cap = usize::try_from(resp.content_length)
                .unwrap_or(0)
                .min(16 * 1024 * 1024);
            let mut out = bytes::BytesMut::with_capacity(cap);
            while let Some(chunk) = stream.next().await {
                out.extend_from_slice(&chunk?);
            }
            Ok(out.freeze())
        })
    }

    fn get_range_stream<'a>(
        &'a self,
        key: &'a str,
        start: u64,
        end_inclusive: u64,
    ) -> BoxFuture<'a, Result<BlobStreamResponse, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            if start > end_inclusive {
                self.metrics.inc_error();
                return Err(BlobStoreError::RangeNotSatisfiable {
                    total_size: None,
                    message: format!("range start {start} exceeds end {end_inclusive}"),
                });
            }
            self.metrics.inc_get();
            self.metrics.inc_range_get();
            let url = self.object_url(key, None);
            let range_header = format!("bytes={start}-{end_inclusive}");

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let range_owned = range_header.clone();
                    Box::pin(async move {
                        let headers = [("range", range_owned.as_str())];
                        this.build_signed_request(
                            Method::GET,
                            &url_owned,
                            &headers,
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            let status = resp.status();
            if status == StatusCode::NOT_FOUND {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            }
            if status == StatusCode::RANGE_NOT_SATISFIABLE {
                let total_size = header_str(resp.headers(), CONTENT_RANGE)
                    .as_deref()
                    .and_then(parse_content_range_total);
                self.metrics.inc_error();
                return Err(BlobStoreError::RangeNotSatisfiable {
                    total_size,
                    message: format!("HTTP 416 for range bytes={start}-{end_inclusive}"),
                });
            }
            if status != StatusCode::PARTIAL_CONTENT && status != StatusCode::OK {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }

            let content_type = header_str(resp.headers(), CONTENT_TYPE);
            let etag = header_str(resp.headers(), ETAG);
            let expected_len = end_inclusive.saturating_sub(start).saturating_add(1);

            if status == StatusCode::PARTIAL_CONTENT {
                let content_range_hdr = header_str(resp.headers(), CONTENT_RANGE);
                let (range_expected_len, total_size) = if let Some(ref cr) = content_range_hdr {
                    let Some((cr_start, cr_end, cr_total)) = parse_content_range_spec(cr) else {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::Upstream {
                            status: status.as_u16(),
                            code: Some("InvalidContentRange".to_owned()),
                            message: format!(
                                "malformed Content-Range header '{cr}' in HTTP 206 response"
                            ),
                        });
                    };
                    if cr_start != start || cr_end < cr_start {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::Upstream {
                            status: status.as_u16(),
                            code: Some("InvalidContentRange".to_owned()),
                            message: format!(
                                "inconsistent Content-Range '{cr}' for requested range bytes={start}-{end_inclusive}"
                            ),
                        });
                    }
                    if cr_end > end_inclusive {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::Upstream {
                            status: status.as_u16(),
                            code: Some("InvalidContentRange".to_owned()),
                            message: format!(
                                "Content-Range '{cr}' exceeds requested end {end_inclusive}"
                            ),
                        });
                    }
                    if let Some(t) = cr_total {
                        if t == 0 || cr_end >= t {
                            self.metrics.inc_error();
                            return Err(BlobStoreError::Upstream {
                                status: status.as_u16(),
                                code: Some("InvalidContentRange".to_owned()),
                                message: format!(
                                    "Content-Range '{cr}' end {cr_end} out of bounds for total size {t}"
                                ),
                            });
                        }
                    }
                    let cr_len = cr_end
                        .checked_sub(cr_start)
                        .and_then(|d| d.checked_add(1))
                        .ok_or_else(|| {
                            self.metrics.inc_error();
                            BlobStoreError::Upstream {
                                status: status.as_u16(),
                                code: Some("InvalidContentRange".to_owned()),
                                message: format!(
                                    "overflow computing length for Content-Range '{cr}'"
                                ),
                            }
                        })?;
                    (Some(cr_len), cr_total)
                } else {
                    (None, None)
                };

                let header_len = header_u64(resp.headers(), CONTENT_LENGTH);
                if let (Some(cr_len), Some(cl)) = (range_expected_len, header_len) {
                    if cl != cr_len {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::Upstream {
                            status: status.as_u16(),
                            code: Some("InvalidContentRange".to_owned()),
                            message: format!(
                                "Content-Length {cl} does not match Content-Range length {cr_len}"
                            ),
                        });
                    }
                }
                let content_length = header_len.or(range_expected_len).unwrap_or(expected_len);
                if content_length == 0 {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::RangeNotSatisfiable {
                        total_size,
                        message: format!(
                            "empty HTTP 206 response for range bytes={start}-{end_inclusive}"
                        ),
                    });
                }
                let raw_stream = resp.bytes_stream().map(|r| r.map_err(map_reqwest_error));
                let stream: ByteStream = Box::pin(BoundedChunkStream::new_range(
                    Box::pin(raw_stream),
                    0,
                    Some(content_length),
                    Arc::clone(&self.metrics),
                ));
                Ok(BlobStreamResponse {
                    content_length,
                    total_size,
                    content_type,
                    etag,
                    stream,
                })
            } else {
                // Upstream returned 200 OK instead of 206 Partial Content; slice requested span safely.
                let total = header_u64(resp.headers(), CONTENT_LENGTH);
                if let Some(total_len) = total {
                    if total_len == 0 || start >= total_len {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::RangeNotSatisfiable {
                            total_size: Some(total_len),
                            message: format!(
                                "range start {start} out of bounds for object size {total_len}"
                            ),
                        });
                    }
                }
                let content_length = match total {
                    Some(total_len) => end_inclusive.min(total_len - 1).saturating_sub(start) + 1,
                    None => expected_len,
                };
                let raw_stream = resp.bytes_stream().map(|r| r.map_err(map_reqwest_error));
                let stream: ByteStream = Box::pin(BoundedChunkStream::new_range(
                    Box::pin(raw_stream),
                    start,
                    Some(content_length),
                    Arc::clone(&self.metrics),
                ));
                Ok(BlobStreamResponse {
                    content_length,
                    total_size: total,
                    content_type,
                    etag,
                    stream,
                })
            }
        })
    }

    fn head_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectMetadata>, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_head();
            let url = self.object_url(key, None);
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::HEAD,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if resp.status() == StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let content_length = header_u64(resp.headers(), CONTENT_LENGTH).unwrap_or(0);
            let content_type = header_str(resp.headers(), CONTENT_TYPE);
            let etag = header_str(resp.headers(), ETAG);
            let last_modified = header_str(resp.headers(), LAST_MODIFIED);
            Ok(Some(ObjectMetadata {
                content_length,
                content_type,
                etag,
                last_modified,
            }))
        })
    }

    fn delete_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_delete();
            let url = self.object_url(key, None);
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::DELETE,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if resp.status().is_success() || resp.status() == StatusCode::NOT_FOUND {
                return Ok(());
            }
            self.metrics.inc_error();
            Err(read_upstream_error(resp).await)
        })
    }

    fn list_objects<'a>(
        &'a self,
        prefix: &'a str,
    ) -> BoxFuture<'a, Result<Vec<ObjectInfo>, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_prefix(prefix) {
                self.metrics.inc_error();
                return Err(err);
            }
            let mut items = Vec::new();
            let mut continuation_token: Option<String> = None;

            for page_idx in 0..MAX_LIST_PAGES {
                let mut query_parts = vec!["list-type=2".to_owned()];
                if !prefix.is_empty() {
                    query_parts.push(format!("prefix={}", encode_query_component(prefix)));
                }
                if let Some(ref tok) = continuation_token {
                    query_parts.push(format!(
                        "continuation-token={}",
                        encode_query_component(tok)
                    ));
                }
                let query = query_parts.join("&");
                let url = self.bucket_url(Some(&query));

                self.metrics.inc_list();
                let resp = self
                    .send_with_retries(|| {
                        let this = self.clone();
                        let url_owned = url.clone();
                        Box::pin(async move {
                            this.build_signed_request(
                                Method::GET,
                                &url_owned,
                                &[],
                                SignableBody::Bytes(&[]),
                                None,
                            )
                        })
                    })
                    .await
                    .inspect_err(|_| self.metrics.inc_error())?;

                let status = resp.status();
                if page_idx == 0
                    && (status == StatusCode::BAD_REQUEST || status == StatusCode::NOT_IMPLEMENTED)
                {
                    return self
                        .list_objects_v1(prefix, None, items)
                        .await
                        .inspect_err(|_| self.metrics.inc_error());
                }
                if !status.is_success() {
                    self.metrics.inc_error();
                    return Err(read_upstream_error(resp).await);
                }

                let xml_body = resp
                    .text()
                    .await
                    .map_err(map_reqwest_error)
                    .inspect_err(|_| self.metrics.inc_error())?;
                let page = parse_list_bucket_result(&xml_body)
                    .inspect_err(|_| self.metrics.inc_error())?;
                let last_key = page.contents.last().map(|c| c.key.clone());
                items.extend(page.contents);

                if !page.is_truncated {
                    return Ok(items);
                }
                if let Some(next_tok) = page.next_continuation_token {
                    if Some(&next_tok) == continuation_token.as_ref() {
                        return Ok(items);
                    }
                    continuation_token = Some(next_tok);
                } else if let Some(next_marker) = page.next_marker.or(last_key) {
                    // Server ignored list-type=2 and responded with V1 pagination markers.
                    return self
                        .list_objects_v1(prefix, Some(next_marker), items)
                        .await
                        .inspect_err(|_| self.metrics.inc_error());
                } else {
                    return Ok(items);
                }
            }

            self.metrics.inc_error();
            Err(BlobStoreError::Upstream {
                status: 200,
                code: Some("TooManyListPages".to_owned()),
                message: format!("list_objects exceeded safety cap of {MAX_LIST_PAGES} pages"),
            })
        })
    }

    fn put_bucket_lifecycle_replays<'a>(
        &'a self,
        prefix: &'a str,
        expiration_days: u32,
    ) -> BoxFuture<'a, Result<(), BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_prefix(prefix) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_lifecycle();
            let xml = match build_replays_lifecycle_xml(prefix, expiration_days) {
                Ok(xml) => xml,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            let body = Bytes::from(xml);
            let len_str = body.len().to_string();
            let sha_hex = hex::encode(Sha256::digest(&body));
            let url = self.bucket_url(Some("lifecycle"));

            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    let body_clone = body.clone();
                    let len_clone = len_str.clone();
                    let sha_clone = sha_hex.clone();
                    Box::pin(async move {
                        let headers = [
                            ("content-type", "application/xml"),
                            ("content-length", len_clone.as_str()),
                        ];
                        this.build_signed_request(
                            Method::PUT,
                            &url_owned,
                            &headers,
                            SignableBody::Precomputed(sha_clone),
                            Some(Body::from(body_clone)),
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            Ok(())
        })
    }

    fn get_bucket_lifecycle<'a>(&'a self) -> BoxFuture<'a, Result<Option<String>, BlobStoreError>> {
        Box::pin(async move {
            self.metrics.inc_lifecycle();
            let url = self.bucket_url(Some("lifecycle"));
            let resp = self
                .send_with_retries(|| {
                    let this = self.clone();
                    let url_owned = url.clone();
                    Box::pin(async move {
                        this.build_signed_request(
                            Method::GET,
                            &url_owned,
                            &[],
                            SignableBody::Bytes(&[]),
                            None,
                        )
                    })
                })
                .await
                .inspect_err(|_| self.metrics.inc_error())?;

            if resp.status() == StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !resp.status().is_success() {
                self.metrics.inc_error();
                return Err(read_upstream_error(resp).await);
            }
            let xml = resp
                .text()
                .await
                .map_err(map_reqwest_error)
                .inspect_err(|_| self.metrics.inc_error())?;
            Ok(Some(xml))
        })
    }
}
