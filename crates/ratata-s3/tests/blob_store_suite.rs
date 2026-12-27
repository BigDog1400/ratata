//! Comprehensive integration test suite for `crates/ratata-s3`:
//! - Embedded local HTTP S3 mock that INDEPENDENTLY and CRYPTOGRAPHICALLY verifies AWS SigV4
//!   signatures (`Authorization: AWS4-HMAC-SHA256`, `x-amz-date`, `x-amz-content-sha256`,
//!   `Host` with non-standard ephemeral port, canonical path & query encoding).
//! - Verifies `put_object`, `put_file` (O(1) streaming + explicit `Content-Length`), `put_stream`
//!   (`UNSIGNED-PAYLOAD`), Multipart (`create`/`upload_part`/`complete`/`abort` + 200 OK `<Error>`),
//!   `get_object`, `get_object_stream` (64 KiB chunks), `get_range` (`206` & `416`),
//!   `get_range_stream` (64 KiB chunks), `head_object`, `delete_object`, `list_objects`
//!   (`ListObjectsV2` multi-page + `ListObjectsV1` fallback), `put_bucket_lifecycle_replays` +
//!   `get_bucket_lifecycle`, transient `503` retry recovery, and fail-fast on `403`/`404`/`416`.
//! - Verifies full behavioral & metrics parity across `S3BlobStore`, `FsBlobStore`, and
//!   `InMemoryBlobStore`, path-traversal rejection, and secret redaction in `Debug` & errors.

#![forbid(unsafe_code)]

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use futures_util::StreamExt;
use hmac::{Hmac, KeyInit, Mac};
use ratata_s3::{
    encode_query_component, BlobBackendKind, BlobStore, BlobStoreError, ByteStream, FsBlobStore,
    InMemoryBlobStore, MultipartUpload, S3BlobStore, S3Config, STREAM_CHUNK_BYTES,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tempfile::TempDir;
use tokio::net::TcpListener;

type HmacSha256 = Hmac<Sha256>;

const TEST_ACCESS_KEY: &str = "AKIA_RATATA_TEST_KEY";
const TEST_SECRET_KEY: &str = "SECRET_RATATA_SUPER_SENSITIVE_VALUE_999";
const TEST_SESSION_TOKEN: &str = "SESSION_TOKEN_SUPER_SENSITIVE_XYZ";
const TEST_REGION: &str = "auto";
const TEST_BUCKET: &str = "ratata-test-bucket";

#[derive(Clone)]
struct MockObject {
    data: Bytes,
    content_type: String,
    etag: String,
}

struct MockUpload {
    key: String,
    content_type: String,
    parts: BTreeMap<u32, (Bytes, String)>,
}

#[derive(Default)]
struct MockStateInner {
    objects: BTreeMap<String, MockObject>,
    uploads: HashMap<String, MockUpload>,
    lifecycle_xml: Option<String>,
    /// Number of initial requests to fail with HTTP 503 (for retry tests).
    fail_next_503: usize,
    /// Force `ListObjectsV2` (`list-type=2`) to return HTTP 501 so client falls back to V1.
    reject_list_v2: bool,
    /// Page size for ListObjects pagination tests.
    list_page_size: usize,
    /// Reject `CompleteMultipartUpload` with HTTP 200 OK containing S3 `<Error>` XML.
    fail_complete_multipart_200_error: bool,
    /// Return HTTP 200 OK with whitespace-only keepalive body on `CompleteMultipartUpload`.
    complete_multipart_whitespace_200: bool,
    /// Return HTTP 200 OK with missing `<InitiateMultipartUploadResult>` root on initiate.
    initiate_multipart_missing_root: bool,
    /// Serve GET responses using chunked transfer encoding (no Content-Length) and HTTP 200 OK
    /// even when `Range` header is present.
    force_chunked_200_on_get: bool,
    /// Force HTTP 206 `Content-Range` header override to simulate corrupt upstream headers.
    corrupt_206_content_range: Option<String>,
    /// Recorded request metadata for wire-level assertions.
    saw_put_file_content_length: Option<u64>,
    saw_put_file_chunked: bool,
    saw_unsigned_payload: bool,
    saw_session_token: bool,
}

#[derive(Clone)]
struct MockS3State {
    access_key: String,
    secret_key: String,
    region: String,
    bucket: String,
    verified_requests: Arc<AtomicUsize>,
    inner: Arc<RwLock<MockStateInner>>,
}

impl MockS3State {
    fn new() -> Self {
        Self {
            access_key: TEST_ACCESS_KEY.to_owned(),
            secret_key: TEST_SECRET_KEY.to_owned(),
            region: TEST_REGION.to_owned(),
            bucket: TEST_BUCKET.to_owned(),
            verified_requests: Arc::new(AtomicUsize::new(0)),
            inner: Arc::new(RwLock::new(MockStateInner {
                list_page_size: 2,
                ..Default::default()
            })),
        }
    }
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

/// Independent AWS Signature Version 4 verifier checking every component of the wire request.
fn verify_sigv4(
    state: &MockS3State,
    method: &Method,
    uri: &http::Uri,
    headers: &HeaderMap,
    body: &[u8],
) -> Result<(), String> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing Authorization header".to_owned())?;

    let rest = auth
        .strip_prefix("AWS4-HMAC-SHA256 ")
        .ok_or_else(|| format!("unexpected auth scheme: {auth}"))?;

    let mut credential = None;
    let mut signed_headers = None;
    let mut provided_sig = None;
    for part in rest.split(',') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix("Credential=") {
            credential = Some(v);
        } else if let Some(v) = part.strip_prefix("SignedHeaders=") {
            signed_headers = Some(v);
        } else if let Some(v) = part.strip_prefix("Signature=") {
            provided_sig = Some(v);
        }
    }
    let credential = credential.ok_or("missing Credential")?;
    let signed_headers_str = signed_headers.ok_or("missing SignedHeaders")?;
    let provided_sig = provided_sig.ok_or("missing Signature")?;

    let cred_parts: Vec<&str> = credential.split('/').collect();
    if cred_parts.len() != 5 {
        return Err(format!("malformed Credential: {credential}"));
    }
    if cred_parts[0] != state.access_key {
        return Err(format!("access key mismatch: {}", cred_parts[0]));
    }
    let date_stamp = cred_parts[1];
    let region = cred_parts[2];
    let service = cred_parts[3];
    if region != state.region || service != "s3" || cred_parts[4] != "aws4_request" {
        return Err(format!("scope mismatch: {credential}"));
    }

    let amz_date = headers
        .get("x-amz-date")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-amz-date")?;
    if !amz_date.starts_with(date_stamp) {
        return Err("x-amz-date does not match credential date_stamp".to_owned());
    }

    let payload_hash = headers
        .get("x-amz-content-sha256")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing x-amz-content-sha256")?;

    if payload_hash != "UNSIGNED-PAYLOAD" {
        let actual_hash = hex::encode(Sha256::digest(body));
        if payload_hash != actual_hash {
            return Err(format!(
                "x-amz-content-sha256 mismatch: header={payload_hash}, actual={actual_hash}"
            ));
        }
    }

    // Canonical URI (already single-encoded path from HTTP request line).
    let canonical_uri = uri.path();

    // Canonical Query String: parse raw query, RFC3986-encode keys/values, sort lexicographically.
    let mut query_pairs: Vec<(String, String)> = Vec::new();
    if let Some(raw_q) = uri.query() {
        for pair in raw_q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k_raw, v_raw) = pair.split_once('=').unwrap_or((pair, ""));
            // Percent-decode then re-encode per RFC 3986 (canonical query normalization).
            let k_dec = percent_decode(k_raw);
            let v_dec = percent_decode(v_raw);
            query_pairs.push((
                encode_query_component(&k_dec),
                encode_query_component(&v_dec),
            ));
        }
    }
    query_pairs.sort();
    let canonical_query = query_pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    // Canonical Headers (exact headers listed in SignedHeaders).
    let header_names: Vec<&str> = signed_headers_str.split(';').collect();
    if !header_names.contains(&"host")
        || !header_names.contains(&"x-amz-date")
        || !header_names.contains(&"x-amz-content-sha256")
    {
        return Err(format!(
            "SignedHeaders missing mandatory S3 headers: {signed_headers_str}"
        ));
    }

    let mut canonical_headers = String::new();
    for name in &header_names {
        let mut vals: Vec<String> = headers
            .get_all(*name)
            .iter()
            .map(|v| {
                let s = v.to_str().unwrap_or("");
                s.split_whitespace().collect::<Vec<_>>().join(" ")
            })
            .collect();
        if vals.is_empty() {
            return Err(format!("signed header '{name}' missing from HTTP request"));
        }
        vals.sort();
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(&vals.join(","));
        canonical_headers.push('\n');
    }

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        method.as_str(),
        canonical_uri,
        canonical_query,
        canonical_headers,
        signed_headers_str,
        payload_hash
    );

    let hashed_canonical = hex::encode(Sha256::digest(canonical_request.as_bytes()));
    let scope = format!("{date_stamp}/{region}/{service}/aws4_request");
    let string_to_sign = format!("AWS4-HMAC-SHA256\n{amz_date}\n{scope}\n{hashed_canonical}");

    let k_date = hmac_sha256(
        format!("AWS4{}", state.secret_key).as_bytes(),
        date_stamp.as_bytes(),
    );
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let expected_sig = hex::encode(hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    if expected_sig != provided_sig {
        return Err(format!(
            "SigV4 mismatch!\nexpected: {expected_sig}\nprovided: {provided_sig}\ncanonical_request:\n{canonical_request}"
        ));
    }
    Ok(())
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query_map(uri: &http::Uri) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(q) = uri.query() {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            map.insert(percent_decode(k), percent_decode(v));
        }
    }
    map
}

fn s3_error_response(status: StatusCode, code: &str, message: &str) -> Response {
    let xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>{message}</Message></Error>"
    );
    (
        status,
        [(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/xml"),
        )],
        xml,
    )
        .into_response()
}

async fn mock_s3_handler(State(state): State<MockS3State>, req: Request) -> Response {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let headers = req.headers().clone();
    let body = match axum::body::to_bytes(req.into_body(), 16 * 1024 * 1024).await {
        Ok(b) => b,
        Err(e) => return s3_error_response(StatusCode::BAD_REQUEST, "BadBody", &e.to_string()),
    };

    if let Err(err) = verify_sigv4(&state, &method, &uri, &headers, &body) {
        return s3_error_response(StatusCode::FORBIDDEN, "SignatureDoesNotMatch", &err);
    }
    state.verified_requests.fetch_add(1, Ordering::Relaxed);

    {
        let mut guard = state.inner.write().unwrap();
        if headers
            .get("x-amz-content-sha256")
            .and_then(|v| v.to_str().ok())
            == Some("UNSIGNED-PAYLOAD")
        {
            guard.saw_unsigned_payload = true;
        }
        if headers
            .get("x-amz-security-token")
            .and_then(|v| v.to_str().ok())
            == Some(TEST_SESSION_TOKEN)
        {
            guard.saw_session_token = true;
        }
        if guard.fail_next_503 > 0 {
            guard.fail_next_503 -= 1;
            return s3_error_response(
                StatusCode::SERVICE_UNAVAILABLE,
                "SlowDown",
                "simulated transient 503",
            );
        }
    }

    let path = uri.path();
    let prefix = format!("/{}", state.bucket);
    let Some(after_bucket) = path.strip_prefix(&prefix) else {
        return s3_error_response(StatusCode::NOT_FOUND, "NoSuchBucket", "bucket not found");
    };
    let query = parse_query_map(&uri);

    // Bucket-level operations: `/{bucket}` or `/{bucket}/`
    if after_bucket.is_empty() || after_bucket == "/" {
        if query.contains_key("lifecycle") {
            return match method {
                Method::PUT => {
                    let xml = String::from_utf8_lossy(&body).into_owned();
                    state.inner.write().unwrap().lifecycle_xml = Some(xml);
                    StatusCode::OK.into_response()
                }
                Method::GET => {
                    let xml = state.inner.read().unwrap().lifecycle_xml.clone();
                    match xml {
                        Some(xml) => (
                            StatusCode::OK,
                            [(
                                header::CONTENT_TYPE,
                                HeaderValue::from_static("application/xml"),
                            )],
                            xml,
                        )
                            .into_response(),
                        None => s3_error_response(
                            StatusCode::NOT_FOUND,
                            "NoSuchLifecycleConfiguration",
                            "no lifecycle",
                        ),
                    }
                }
                _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
            };
        }

        if method == Method::GET {
            let guard = state.inner.read().unwrap();
            let is_v2 = query.get("list-type").map(String::as_str) == Some("2");
            if is_v2 && guard.reject_list_v2 {
                return s3_error_response(
                    StatusCode::NOT_IMPLEMENTED,
                    "NotImplemented",
                    "ListObjectsV2 disabled",
                );
            }
            let key_prefix = query.get("prefix").cloned().unwrap_or_default();
            let matching: Vec<(&String, &MockObject)> = guard
                .objects
                .iter()
                .filter(|(k, _)| k.starts_with(&key_prefix))
                .collect();

            let page_size = guard.list_page_size.max(1);
            let start_idx = if is_v2 {
                query
                    .get("continuation-token")
                    .and_then(|t| t.strip_prefix("page_"))
                    .and_then(|n| n.parse::<usize>().ok())
                    .unwrap_or(0)
            } else if let Some(marker) = query.get("marker") {
                matching
                    .iter()
                    .position(|(k, _)| k.as_str() > marker.as_str())
                    .unwrap_or(matching.len())
            } else {
                0
            };
            let end_idx = (start_idx + page_size).min(matching.len());
            let slice = &matching[start_idx..end_idx];
            let is_truncated = end_idx < matching.len();

            let mut xml = String::from(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">",
            );
            xml.push_str(&format!(
                "<IsTruncated>{}</IsTruncated>",
                if is_truncated { "true" } else { "false" }
            ));
            if is_truncated {
                if is_v2 {
                    xml.push_str(&format!(
                        "<NextContinuationToken>page_{end_idx}</NextContinuationToken>"
                    ));
                } else if let Some((last_k, _)) = slice.last() {
                    xml.push_str(&format!(
                        "<NextMarker>{}</NextMarker>",
                        ratata_s3::xml::escape_xml_text(last_k)
                    ));
                }
            }
            for (k, obj) in slice {
                xml.push_str("<Contents>");
                xml.push_str(&format!(
                    "<Key>{}</Key>",
                    ratata_s3::xml::escape_xml_text(k)
                ));
                xml.push_str(&format!("<Size>{}</Size>", obj.data.len()));
                xml.push_str(&format!(
                    "<ETag>{}</ETag>",
                    ratata_s3::xml::escape_xml_text(&obj.etag)
                ));
                xml.push_str("<LastModified>2026-12-25T00:00:00.000Z</LastModified>");
                xml.push_str("</Contents>");
            }
            xml.push_str("</ListBucketResult>");
            return (
                StatusCode::OK,
                [(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/xml"),
                )],
                xml,
            )
                .into_response();
        }
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    let raw_key = after_bucket.trim_start_matches('/');
    let key = raw_key
        .split('/')
        .map(percent_decode)
        .collect::<Vec<_>>()
        .join("/");

    // Multipart operations
    if method == Method::POST && query.contains_key("uploads") {
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        let upload_id = format!("upload_{}", ulid::Ulid::generate());
        state.inner.write().unwrap().uploads.insert(
            upload_id.clone(),
            MockUpload {
                key: key.clone(),
                content_type: ct,
                parts: BTreeMap::new(),
            },
        );
        if state.inner.read().unwrap().initiate_multipart_missing_root {
            return (
                StatusCode::OK,
                [(
                    header::CONTENT_TYPE,
                    HeaderValue::from_static("application/xml"),
                )],
                "   \n<UploadId>orphan-id</UploadId>\n",
            )
                .into_response();
        }
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><InitiateMultipartUploadResult><Bucket>{}</Bucket><Key>{}</Key><UploadId>{upload_id}</UploadId></InitiateMultipartUploadResult>",
            state.bucket,
            ratata_s3::xml::escape_xml_text(&key)
        );
        return (
            StatusCode::OK,
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/xml"),
            )],
            xml,
        )
            .into_response();
    }

    if let Some(upload_id) = query.get("uploadId") {
        match method {
            Method::PUT => {
                let Some(part_num) = query.get("partNumber").and_then(|s| s.parse::<u32>().ok())
                else {
                    return s3_error_response(
                        StatusCode::BAD_REQUEST,
                        "InvalidArgument",
                        "missing partNumber",
                    );
                };
                let etag = format!("\"{}\"", hex::encode(&Sha256::digest(&body)[..16]));
                let mut guard = state.inner.write().unwrap();
                let Some(upload) = guard.uploads.get_mut(upload_id) else {
                    return s3_error_response(
                        StatusCode::NOT_FOUND,
                        "NoSuchUpload",
                        "upload not found",
                    );
                };
                if upload.key != key {
                    return s3_error_response(
                        StatusCode::BAD_REQUEST,
                        "InvalidArgument",
                        "key mismatch",
                    );
                }
                upload.parts.insert(part_num, (body, etag.clone()));
                let mut resp = StatusCode::OK.into_response();
                resp.headers_mut()
                    .insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
                return resp;
            }
            Method::POST => {
                let mut guard = state.inner.write().unwrap();
                if guard.complete_multipart_whitespace_200 {
                    return (
                        StatusCode::OK,
                        [(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/xml"),
                        )],
                        "   \n   \n",
                    )
                        .into_response();
                }
                if guard.fail_complete_multipart_200_error {
                    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>InternalError</Code><Message>simulated 200 OK error</Message></Error>";
                    return (
                        StatusCode::OK,
                        [(
                            header::CONTENT_TYPE,
                            HeaderValue::from_static("application/xml"),
                        )],
                        xml,
                    )
                        .into_response();
                }
                let Some(upload) = guard.uploads.remove(upload_id) else {
                    return s3_error_response(
                        StatusCode::NOT_FOUND,
                        "NoSuchUpload",
                        "upload not found",
                    );
                };
                if upload.key != key {
                    return s3_error_response(
                        StatusCode::BAD_REQUEST,
                        "InvalidArgument",
                        "key mismatch",
                    );
                }
                let mut combined = Vec::new();
                for (_, (part_bytes, _)) in upload.parts {
                    combined.extend_from_slice(&part_bytes);
                }
                let data = Bytes::from(combined);
                let etag = format!("\"{}\"", hex::encode(&Sha256::digest(&data)[..16]));
                guard.objects.insert(
                    key,
                    MockObject {
                        data,
                        content_type: upload.content_type,
                        etag: etag.clone(),
                    },
                );
                let xml = format!(
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?><CompleteMultipartUploadResult><ETag>{}</ETag></CompleteMultipartUploadResult>",
                    ratata_s3::xml::escape_xml_text(&etag)
                );
                return (
                    StatusCode::OK,
                    [(
                        header::CONTENT_TYPE,
                        HeaderValue::from_static("application/xml"),
                    )],
                    xml,
                )
                    .into_response();
            }
            Method::DELETE => {
                let mut guard = state.inner.write().unwrap();
                if let Some(upload) = guard.uploads.get(upload_id) {
                    if upload.key != key {
                        return s3_error_response(
                            StatusCode::BAD_REQUEST,
                            "InvalidArgument",
                            "key mismatch",
                        );
                    }
                    guard.uploads.remove(upload_id);
                }
                return StatusCode::NO_CONTENT.into_response();
            }
            _ => return StatusCode::METHOD_NOT_ALLOWED.into_response(),
        }
    }

    // Standard object CRUD
    match method {
        Method::PUT => {
            if key == "files/streamed_file.rpack" {
                let mut guard = state.inner.write().unwrap();
                guard.saw_put_file_content_length = headers
                    .get(header::CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok());
                guard.saw_put_file_chunked = headers
                    .get(header::TRANSFER_ENCODING)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_ascii_lowercase().contains("chunked"))
                    .unwrap_or(false);
            }
            let ct = headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            let etag = format!("\"{}\"", hex::encode(&Sha256::digest(&body)[..16]));
            state.inner.write().unwrap().objects.insert(
                key,
                MockObject {
                    data: body,
                    content_type: ct,
                    etag: etag.clone(),
                },
            );
            let mut resp = StatusCode::OK.into_response();
            resp.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
            resp
        }
        Method::GET => {
            let (obj, force_chunked_200, corrupt_206_cr) = {
                let guard = state.inner.read().unwrap();
                (
                    guard.objects.get(&key).cloned(),
                    guard.force_chunked_200_on_get,
                    guard.corrupt_206_content_range.clone(),
                )
            };
            let Some(obj) = obj else {
                return s3_error_response(StatusCode::NOT_FOUND, "NoSuchKey", "key not found");
            };
            if force_chunked_200 {
                // Stream chunks via Body::from_stream so HTTP/1.1 uses Transfer-Encoding: chunked
                // with NO Content-Length header!
                let chunks: Vec<Result<Bytes, std::io::Error>> = obj
                    .data
                    .chunks(4096)
                    .map(|c| Ok(Bytes::copy_from_slice(c)))
                    .collect();
                let body = axum::body::Body::from_stream(futures_util::stream::iter(chunks));
                let mut resp = Response::new(body);
                *resp.status_mut() = StatusCode::OK;
                resp.headers_mut().insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_str(&obj.content_type).unwrap(),
                );
                resp.headers_mut()
                    .insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
                return resp;
            }
            if let Some(range_val) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                let total = obj.data.len() as u64;
                if let Some(spec) = range_val.strip_prefix("bytes=") {
                    if let Some((s_str, e_str)) = spec.split_once('-') {
                        if let (Ok(s), Ok(e)) = (s_str.parse::<u64>(), e_str.parse::<u64>()) {
                            if total == 0 || s >= total || s > e {
                                let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                                resp.headers_mut().insert(
                                    header::CONTENT_RANGE,
                                    HeaderValue::from_str(&format!("bytes */{total}")).unwrap(),
                                );
                                return resp;
                            }
                            let clamped_e = e.min(total - 1);
                            let slice = obj.data.slice((s as usize)..=(clamped_e as usize));
                            let mut resp = (StatusCode::PARTIAL_CONTENT, slice).into_response();
                            let cr_header = corrupt_206_cr
                                .unwrap_or_else(|| format!("bytes {s}-{clamped_e}/{total}"));
                            resp.headers_mut().insert(
                                header::CONTENT_RANGE,
                                HeaderValue::from_str(&cr_header).unwrap(),
                            );
                            resp.headers_mut().insert(
                                header::CONTENT_TYPE,
                                HeaderValue::from_str(&obj.content_type).unwrap(),
                            );
                            resp.headers_mut()
                                .insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
                            return resp;
                        }
                    }
                }
            }
            let mut resp = (StatusCode::OK, obj.data).into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_str(&obj.content_type).unwrap(),
            );
            resp.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
            resp
        }
        Method::HEAD => {
            let obj = state.inner.read().unwrap().objects.get(&key).cloned();
            let Some(obj) = obj else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut resp = StatusCode::OK.into_response();
            resp.headers_mut().insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&obj.data.len().to_string()).unwrap(),
            );
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_str(&obj.content_type).unwrap(),
            );
            resp.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
            resp.headers_mut().insert(
                header::LAST_MODIFIED,
                HeaderValue::from_static("Fri, 25 Dec 2026 00:00:00 GMT"),
            );
            resp
        }
        Method::DELETE => {
            state.inner.write().unwrap().objects.remove(&key);
            StatusCode::NO_CONTENT.into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

async fn spawn_mock_s3() -> (String, MockS3State) {
    let state = MockS3State::new();
    let app = Router::new()
        .fallback(mock_s3_handler)
        .with_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), state)
}

/// Runs the exact same full parity test suite against ANY [`BlobStore`] backend!
async fn run_backend_parity_suite(store: &dyn BlobStore, expected_kind: BlobBackendKind) {
    assert_eq!(store.backend_kind(), expected_kind);
    assert_eq!(store.bucket_name(), TEST_BUCKET);

    // 1. Key validation / path traversal & reserved internal prefix rejection across ALL 3 backends
    for bad_key in [
        "",
        "/abs/path",
        "dir/trailing/",
        "../escape.bin",
        "a/../b.bin",
        "a/./b.bin",
        "a//b.bin",
        "a\\b.bin",
        "a\0b.bin",
        ".ratata_multipart/secret",
        ".ratata_tmp/foo",
        ".ratata_lifecycle.xml",
    ] {
        let err = store
            .put_object(
                bad_key,
                Bytes::from_static(b"x"),
                "application/octet-stream",
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, BlobStoreError::InvalidKey(_)),
            "expected InvalidKey for {bad_key:?}, got {err:?}"
        );
    }

    // 2. put_object, head_object, get_object, get_object_stream (multi-chunk > 64 KiB)
    let large_payload: Vec<u8> = (0..(STREAM_CHUNK_BYTES * 2 + 1234))
        .map(|i| (i % 251) as u8)
        .collect();
    let put_out = store
        .put_object(
            "replays/1/2026/12/25/session a+b.rpack",
            Bytes::from(large_payload.clone()),
            "application/vnd.ratata.rpack+bin",
        )
        .await
        .unwrap();
    assert_eq!(put_out.content_length, large_payload.len() as u64);

    let head = store
        .head_object("replays/1/2026/12/25/session a+b.rpack")
        .await
        .unwrap()
        .expect("object must exist");
    assert_eq!(head.content_length, large_payload.len() as u64);
    assert!(store
        .head_object("replays/1/does-not-exist.rpack")
        .await
        .unwrap()
        .is_none());

    let got = store
        .get_object("replays/1/2026/12/25/session a+b.rpack")
        .await
        .unwrap();
    assert_eq!(got.as_ref(), large_payload.as_slice());

    let mut stream_resp = store
        .get_object_stream("replays/1/2026/12/25/session a+b.rpack")
        .await
        .unwrap();
    assert_eq!(stream_resp.content_length, large_payload.len() as u64);
    let mut streamed_bytes = Vec::new();
    let mut chunk_count = 0usize;
    while let Some(chunk) = stream_resp.stream.next().await {
        let chunk = chunk.unwrap();
        assert!(
            chunk.len() <= STREAM_CHUNK_BYTES,
            "chunk exceeded 64 KiB cap: {}",
            chunk.len()
        );
        chunk_count += 1;
        streamed_bytes.extend_from_slice(&chunk);
    }
    assert!(chunk_count >= 3, "expected >= 3 chunks of <= 64 KiB");
    assert_eq!(streamed_bytes, large_payload);

    // 3. get_range + get_range_stream (<= 64 KiB chunks) + 416 RangeNotSatisfiable
    let r_start = 10_000u64;
    let r_end = (STREAM_CHUNK_BYTES as u64) + 25_000;
    let range_bytes = store
        .get_range("replays/1/2026/12/25/session a+b.rpack", r_start, r_end)
        .await
        .unwrap();
    assert_eq!(
        range_bytes.as_ref(),
        &large_payload[(r_start as usize)..=(r_end as usize)]
    );

    let mut range_stream = store
        .get_range_stream("replays/1/2026/12/25/session a+b.rpack", r_start, r_end)
        .await
        .unwrap();
    assert_eq!(range_stream.content_length, r_end - r_start + 1);
    assert_eq!(range_stream.total_size, Some(large_payload.len() as u64));
    let mut range_collected = Vec::new();
    let mut range_chunks = 0usize;
    while let Some(chunk) = range_stream.stream.next().await {
        let chunk = chunk.unwrap();
        assert!(chunk.len() <= STREAM_CHUNK_BYTES);
        range_chunks += 1;
        range_collected.extend_from_slice(&chunk);
    }
    assert!(range_chunks >= 2);
    assert_eq!(
        range_collected.as_slice(),
        &large_payload[(r_start as usize)..=(r_end as usize)]
    );

    let err_416 = store
        .get_range(
            "replays/1/2026/12/25/session a+b.rpack",
            large_payload.len() as u64 + 10,
            large_payload.len() as u64 + 20,
        )
        .await
        .unwrap_err();
    assert!(matches!(
        err_416,
        BlobStoreError::RangeNotSatisfiable { .. }
    ));

    // 4. put_file (O(1) streaming from disk)
    let tmp_dir = TempDir::new().unwrap();
    let file_path = tmp_dir.path().join("sample.rpack");
    let file_data: Vec<u8> = (0..(STREAM_CHUNK_BYTES + 500))
        .map(|i| ((i * 7) % 256) as u8)
        .collect();
    std::fs::write(&file_path, &file_data).unwrap();
    let pf_out = store
        .put_file(
            "files/streamed_file.rpack",
            &file_path,
            "application/vnd.ratata.rpack+bin",
        )
        .await
        .unwrap();
    assert_eq!(pf_out.content_length, file_data.len() as u64);
    assert_eq!(
        store
            .get_object("files/streamed_file.rpack")
            .await
            .unwrap()
            .as_ref(),
        file_data.as_slice()
    );

    // 5. put_stream (chunked ByteStream)
    let parts_for_stream = vec![
        Ok(Bytes::from_static(b"chunk-one-")),
        Ok(Bytes::from_static(b"chunk-two-")),
        Ok(Bytes::from_static(b"chunk-three")),
    ];
    let byte_stream: ByteStream = Box::pin(futures_util::stream::iter(parts_for_stream));
    let ps_out = store
        .put_stream(
            "backups/events/2026-12-25.rbin.zst",
            byte_stream,
            None,
            "application/zstd",
        )
        .await
        .unwrap();
    assert_eq!(ps_out.content_length, 31);
    assert_eq!(
        store
            .get_object("backups/events/2026-12-25.rbin.zst")
            .await
            .unwrap()
            .as_ref(),
        b"chunk-one-chunk-two-chunk-three"
    );

    // 6. Multipart upload: create -> upload_part (out of order) -> strict ascending complete,
    //    cross-key poison/abort rejection, empty upload_id rejection, and legitimate abort.
    let upload = store
        .create_multipart_upload("backups/events/multipart.rbin.zst", "application/zstd")
        .await
        .unwrap();
    let p2 = store
        .upload_part(&upload, 2, Bytes::from_static(b"SECOND-PART"))
        .await
        .unwrap();
    let p1 = store
        .upload_part(&upload, 1, Bytes::from_static(b"FIRST-PART-"))
        .await
        .unwrap();

    // Unsorted part list [p2, p1] and duplicate [p1, p1] MUST be rejected (InvalidPartOrder)!
    let unsorted_err = store
        .complete_multipart_upload(&upload, &[p2.clone(), p1.clone()])
        .await
        .unwrap_err();
    assert!(
        matches!(unsorted_err, BlobStoreError::InvalidMultipart(_)),
        "unsorted parts must fail with InvalidMultipart, got {unsorted_err:?}"
    );
    let dup_err = store
        .complete_multipart_upload(&upload, &[p1.clone(), p1.clone()])
        .await
        .unwrap_err();
    assert!(
        matches!(dup_err, BlobStoreError::InvalidMultipart(_)),
        "duplicate parts must fail with InvalidMultipart, got {dup_err:?}"
    );

    // Empty upload_id MUST fail locally with InvalidMultipart on all 3 backends!
    let empty_id_upload = MultipartUpload {
        key: upload.key.clone(),
        upload_id: "   ".to_owned(),
        content_type: upload.content_type.clone(),
    };
    assert!(matches!(
        store
            .upload_part(&empty_id_upload, 1, Bytes::from_static(b"x"))
            .await,
        Err(BlobStoreError::InvalidMultipart(_))
    ));
    assert!(matches!(
        store
            .complete_multipart_upload(&empty_id_upload, std::slice::from_ref(&p1))
            .await,
        Err(BlobStoreError::InvalidMultipart(_))
    ));
    assert!(matches!(
        store.abort_multipart_upload(&empty_id_upload).await,
        Err(BlobStoreError::InvalidMultipart(_))
    ));

    // Cross-key forged upload_part and forged abort MUST fail without poisoning/destroying `upload`!
    let forged_key_upload = MultipartUpload {
        key: "backups/events/other_unrelated.rbin.zst".to_owned(),
        upload_id: upload.upload_id.clone(),
        content_type: upload.content_type.clone(),
    };
    let forged_part_err = store
        .upload_part(&forged_key_upload, 1, Bytes::from_static(b"POISON!"))
        .await
        .unwrap_err();
    let forged_abort_err = store
        .abort_multipart_upload(&forged_key_upload)
        .await
        .unwrap_err();
    if expected_kind == BlobBackendKind::S3 {
        assert!(matches!(forged_part_err, BlobStoreError::Upstream { .. }));
        assert!(matches!(forged_abort_err, BlobStoreError::Upstream { .. }));
    } else {
        assert!(matches!(
            forged_part_err,
            BlobStoreError::InvalidMultipart(_)
        ));
        assert!(matches!(
            forged_abort_err,
            BlobStoreError::InvalidMultipart(_)
        ));
    }

    // Legitimate completion with strictly ascending [p1, p2] MUST still succeed uncorrupted!
    let mp_out = store
        .complete_multipart_upload(&upload, &[p1, p2])
        .await
        .unwrap();
    assert_eq!(mp_out.content_length, 22);
    assert_eq!(
        store
            .get_object("backups/events/multipart.rbin.zst")
            .await
            .unwrap()
            .as_ref(),
        b"FIRST-PART-SECOND-PART"
    );

    let aborted = store
        .create_multipart_upload("backups/events/aborted.rbin.zst", "application/zstd")
        .await
        .unwrap();
    store
        .upload_part(&aborted, 1, Bytes::from_static(b"discard-me"))
        .await
        .unwrap();
    store.abort_multipart_upload(&aborted).await.unwrap();
    // Second abort on already-aborted upload remains idempotent Ok(()).
    store.abort_multipart_upload(&aborted).await.unwrap();
    assert!(store
        .head_object("backups/events/aborted.rbin.zst")
        .await
        .unwrap()
        .is_none());

    // 7. list_objects (multiple objects under shared prefix; internal fs files excluded!)
    store
        .put_object(
            "replays/1/2026/12/25/b.rpack",
            Bytes::from_static(b"b"),
            "application/octet-stream",
        )
        .await
        .unwrap();
    store
        .put_object(
            "replays/1/2026/12/25/c.rpack",
            Bytes::from_static(b"ccc"),
            "application/octet-stream",
        )
        .await
        .unwrap();
    store
        .put_object(
            "replays/1/2026/12/25/d.rpack",
            Bytes::from_static(b"dddd"),
            "application/octet-stream",
        )
        .await
        .unwrap();

    // 8. Lifecycle XML (put & get) — verify NOT exposed in list_objects("")!
    assert_eq!(store.get_bucket_lifecycle().await.unwrap(), None);
    store
        .put_bucket_lifecycle_replays("replays/", 7)
        .await
        .unwrap();
    let lifecycle_xml = store
        .get_bucket_lifecycle()
        .await
        .unwrap()
        .expect("lifecycle XML must be persisted");
    assert!(lifecycle_xml.contains("<Prefix>replays/</Prefix>"));
    assert!(lifecycle_xml.contains("<Days>7</Days>"));
    assert!(lifecycle_xml.contains("<Status>Enabled</Status>"));

    let replay_objs = store.list_objects("replays/").await.unwrap();
    let replay_keys: Vec<&str> = replay_objs.iter().map(|o| o.key.as_str()).collect();
    assert_eq!(
        replay_keys,
        vec![
            "replays/1/2026/12/25/b.rpack",
            "replays/1/2026/12/25/c.rpack",
            "replays/1/2026/12/25/d.rpack",
            "replays/1/2026/12/25/session a+b.rpack",
        ]
    );
    let all_objs = store.list_objects("").await.unwrap();
    assert!(
        all_objs.iter().all(|o| !o.key.starts_with(".ratata_")),
        "internal metadata files must never appear in list_objects: {all_objs:?}"
    );

    // 9. delete_object (idempotent) + NotFound on subsequent get
    store
        .delete_object("replays/1/2026/12/25/b.rpack")
        .await
        .unwrap();
    store
        .delete_object("replays/1/2026/12/25/b.rpack")
        .await
        .unwrap();
    let err_404 = store
        .get_object("replays/1/2026/12/25/b.rpack")
        .await
        .unwrap_err();
    assert!(matches!(err_404, BlobStoreError::NotFound(_)));

    // 10. Metrics sanity check
    let m = store.metrics();
    assert!(m.put_requests >= 6);
    assert!(m.get_requests >= 6);
    assert!(m.range_get_requests >= 3);
    assert!(m.head_requests >= 3);
    assert!(m.delete_requests >= 2);
    assert!(m.list_requests >= 2);
    assert!(m.lifecycle_requests >= 3);
    assert!(m.multipart_requests >= 6);
    assert!(m.bytes_uploaded > 0);
    assert!(m.bytes_downloaded > 0);
    assert!(m.errors >= 1);
}

#[tokio::test]
async fn s3_blob_store_passes_cryptographic_sigv4_and_full_parity_suite() {
    let (endpoint, state) = spawn_mock_s3().await;
    let cfg = S3Config::new(
        format!("{endpoint}/"), // verify trailing slash handling
        TEST_BUCKET,
        TEST_REGION,
        TEST_ACCESS_KEY,
        TEST_SECRET_KEY,
    )
    .with_session_token(TEST_SESSION_TOKEN);

    // Verify Debug redaction before doing anything!
    let debug_cfg = format!("{cfg:?}");
    assert!(!debug_cfg.contains(TEST_ACCESS_KEY));
    assert!(!debug_cfg.contains(TEST_SECRET_KEY));
    assert!(!debug_cfg.contains(TEST_SESSION_TOKEN));
    assert!(debug_cfg.contains("[REDACTED]"));

    let store = S3BlobStore::new(cfg).unwrap();
    let debug_store = format!("{store:?}");
    assert!(!debug_store.contains(TEST_SECRET_KEY));
    assert!(!debug_store.contains(TEST_SESSION_TOKEN));

    run_backend_parity_suite(&store, BlobBackendKind::S3).await;

    // Verify wire-level invariants recorded by mock S3 server.
    assert!(
        state.verified_requests.load(Ordering::Relaxed) >= 20,
        "every S3 HTTP call must pass cryptographic SigV4 verification"
    );
    let inner = state.inner.read().unwrap();
    assert_eq!(
        inner.saw_put_file_content_length,
        Some((STREAM_CHUNK_BYTES + 500) as u64),
        "put_file MUST send exact Content-Length"
    );
    assert!(
        !inner.saw_put_file_chunked,
        "put_file MUST NOT use Transfer-Encoding: chunked"
    );
    assert!(
        inner.saw_unsigned_payload,
        "put_stream MUST sign with UNSIGNED-PAYLOAD"
    );
    assert!(
        inner.saw_session_token,
        "session token MUST be sent and signed via x-amz-security-token"
    );
}

#[tokio::test]
async fn s3_blob_store_handles_list_v1_fallback_5xx_retries_and_200_error_body() {
    let (endpoint, state) = spawn_mock_s3().await;
    let cfg = S3Config::new(
        &endpoint,
        TEST_BUCKET,
        TEST_REGION,
        TEST_ACCESS_KEY,
        TEST_SECRET_KEY,
    );
    let store = S3BlobStore::new(cfg).unwrap();

    // 1. Seed 5 keys and force ListObjectsV2 -> 501 so client falls back to ListObjectsV1 pagination!
    for i in 0..5 {
        store
            .put_object(
                &format!("logs/item_{i}.bin"),
                Bytes::from(format!("v{i}")),
                "application/octet-stream",
            )
            .await
            .unwrap();
    }
    state.inner.write().unwrap().reject_list_v2 = true;
    let listed = store.list_objects("logs/").await.unwrap();
    let keys: Vec<&str> = listed.iter().map(|o| o.key.as_str()).collect();
    assert_eq!(
        keys,
        vec![
            "logs/item_0.bin",
            "logs/item_1.bin",
            "logs/item_2.bin",
            "logs/item_3.bin",
            "logs/item_4.bin",
        ]
    );
    state.inner.write().unwrap().reject_list_v2 = false;

    // 2. Transient 503 recovery with fresh re-signing on retry (2 failures -> 3rd succeeds)
    state.inner.write().unwrap().fail_next_503 = 2;
    let got = store.get_object("logs/item_2.bin").await.unwrap();
    assert_eq!(got.as_ref(), b"v2");

    // 3. CompleteMultipartUpload returning HTTP 200 OK with embedded <Error> XML MUST fail!
    let up = store
        .create_multipart_upload("logs/bad_mp.bin", "application/octet-stream")
        .await
        .unwrap();
    let p1 = store
        .upload_part(&up, 1, Bytes::from_static(b"hello"))
        .await
        .unwrap();
    state
        .inner
        .write()
        .unwrap()
        .fail_complete_multipart_200_error = true;
    let err = store
        .complete_multipart_upload(&up, &[p1])
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        BlobStoreError::Upstream {
            status: 200,
            code: Some(_),
            ..
        }
    ));

    // 4. Bad secret key fails fast on HTTP 403 (no silent success, secret never in error)
    let bad_cfg = S3Config::new(
        &endpoint,
        TEST_BUCKET,
        TEST_REGION,
        TEST_ACCESS_KEY,
        "WRONG_SECRET_DO_NOT_LEAK",
    );
    let bad_store = S3BlobStore::new(bad_cfg).unwrap();
    let auth_err = bad_store.get_object("logs/item_0.bin").await.unwrap_err();
    assert!(matches!(
        auth_err,
        BlobStoreError::Upstream { status: 403, .. }
    ));
    let err_text = auth_err.to_string();
    assert!(!err_text.contains("WRONG_SECRET_DO_NOT_LEAK"));
    assert!(!err_text.contains(TEST_SECRET_KEY));
}

#[tokio::test]
async fn s3_blob_store_adversarial_xml_range_and_content_length_regressions() {
    let (endpoint, state) = spawn_mock_s3().await;
    let cfg = S3Config::new(
        &endpoint,
        TEST_BUCKET,
        TEST_REGION,
        TEST_ACCESS_KEY,
        TEST_SECRET_KEY,
    );
    let store = S3BlobStore::new(cfg).unwrap();

    // 1. CompleteMultipartUpload returning HTTP 200 OK with whitespace-only keepalive body MUST fail with Xml!
    let up = store
        .create_multipart_upload("adv/whitespace_complete.bin", "application/octet-stream")
        .await
        .unwrap();
    let p1 = store
        .upload_part(&up, 1, Bytes::from_static(b"part1"))
        .await
        .unwrap();
    state
        .inner
        .write()
        .unwrap()
        .complete_multipart_whitespace_200 = true;
    let ws_err = store
        .complete_multipart_upload(&up, &[p1])
        .await
        .unwrap_err();
    assert!(
        matches!(ws_err, BlobStoreError::Xml(_)),
        "whitespace-only 200 OK complete multipart MUST fail with Xml, got {ws_err:?}"
    );
    state
        .inner
        .write()
        .unwrap()
        .complete_multipart_whitespace_200 = false;

    // 2. InitiateMultipartUpload missing <InitiateMultipartUploadResult> root MUST fail with Xml!
    state.inner.write().unwrap().initiate_multipart_missing_root = true;
    let init_err = store
        .create_multipart_upload("adv/missing_init_root.bin", "application/octet-stream")
        .await
        .unwrap_err();
    assert!(
        matches!(init_err, BlobStoreError::Xml(_)),
        "missing root on initiate multipart MUST fail with Xml, got {init_err:?}"
    );
    state.inner.write().unwrap().initiate_multipart_missing_root = false;

    // 3. Chunked 200 OK (no Content-Length) for get_object_stream preserves total_size = None,
    //    and get_range / get_range_stream returns RangeNotSatisfiable on OOB / exact EOF / empty!
    let payload: Vec<u8> = (0..10_000usize).map(|i| (i % 251) as u8).collect();
    store
        .put_object(
            "adv/chunked_obj.bin",
            Bytes::from(payload.clone()),
            "application/octet-stream",
        )
        .await
        .unwrap();
    store
        .put_object(
            "adv/empty_obj.bin",
            Bytes::new(),
            "application/octet-stream",
        )
        .await
        .unwrap();

    state.inner.write().unwrap().force_chunked_200_on_get = true;

    // 3a. get_object_stream without Content-Length -> total_size == None and full body streamed!
    let mut obj_stream = store
        .get_object_stream("adv/chunked_obj.bin")
        .await
        .unwrap();
    assert_eq!(obj_stream.total_size, None);
    let mut collected = Vec::new();
    while let Some(chunk) = obj_stream.stream.next().await {
        collected.extend_from_slice(&chunk.unwrap());
    }
    assert_eq!(collected, payload);

    // 3b. Valid mid-range & clamped tail range on chunked 200 OK succeed with exact slices.
    let mid = store
        .get_range("adv/chunked_obj.bin", 123, 456)
        .await
        .unwrap();
    assert_eq!(mid.as_ref(), &payload[123..=456]);
    let tail = store
        .get_range("adv/chunked_obj.bin", 9_950, 20_000)
        .await
        .unwrap();
    assert_eq!(tail.as_ref(), &payload[9_950..]);

    // 3c. Strictly OOB (start > total), exact boundary (start == total), and empty object MUST fail with RangeNotSatisfiable!
    for (key, s, e) in [
        ("adv/chunked_obj.bin", 10_100u64, 10_200u64),
        ("adv/chunked_obj.bin", 10_000u64, 10_010u64),
        ("adv/empty_obj.bin", 0u64, 10u64),
    ] {
        let err = store.get_range(key, s, e).await.unwrap_err();
        assert!(
            matches!(err, BlobStoreError::RangeNotSatisfiable { total_size: None, .. }),
            "chunked 200 OOB range ({key}, {s}..={e}) MUST fail with RangeNotSatisfiable, got {err:?}"
        );
    }
    state.inner.write().unwrap().force_chunked_200_on_get = false;

    // 4. Corrupt HTTP 206 Content-Range headers MUST be rejected!
    for bad_cr in [
        "bytes 5-19/10000",  // wrong start (requested 10-19)
        "bytes 10-5/10000",  // inverted end < start
        "bytes 10-25/10000", // end exceeds requested end_inclusive (19)
        "bytes */10000",     // invalid unsatisfied spec on 206
        "bytes 10-19/15",    // end >= total
        "bytes 10-18/10000", // Content-Length (10) != Content-Range len (9)
    ] {
        state.inner.write().unwrap().corrupt_206_content_range = Some(bad_cr.to_owned());
        let err = store
            .get_range_stream("adv/chunked_obj.bin", 10, 19)
            .await
            .unwrap_err();
        assert!(
            matches!(err, BlobStoreError::Upstream { status: 206, .. }),
            "corrupt Content-Range {bad_cr:?} MUST fail with Upstream 206, got {err:?}"
        );
    }
    state.inner.write().unwrap().corrupt_206_content_range = None;

    // 5. Lifecycle XML escapes all 5 special XML entities (<, >, &, ", ').
    store
        .put_bucket_lifecycle_replays("replays/a<b>c&d\"e'f/", 7)
        .await
        .unwrap();
    let lc = store.get_bucket_lifecycle().await.unwrap().unwrap();
    assert!(lc.contains("<Prefix>replays/a&lt;b&gt;c&amp;d&quot;e&apos;f/</Prefix>"));
}

#[tokio::test]
async fn fs_blob_store_passes_full_parity_suite_and_recreates_missing_tmp_dir() {
    let dir = TempDir::new().unwrap();
    let store = FsBlobStore::new(dir.path(), TEST_BUCKET).unwrap();
    run_backend_parity_suite(&store, BlobBackendKind::Filesystem).await;

    // Defensively verify complete_multipart_upload succeeds even if `.ratata_tmp` was removed!
    let up = store
        .create_multipart_upload("backups/recreate_tmp.bin", "application/octet-stream")
        .await
        .unwrap();
    let p1 = store
        .upload_part(&up, 1, Bytes::from_static(b"ok-after-tmp-rm"))
        .await
        .unwrap();
    std::fs::remove_dir_all(dir.path().join(".ratata_tmp")).unwrap();
    let out = store.complete_multipart_upload(&up, &[p1]).await.unwrap();
    assert_eq!(out.content_length, 15);
    assert_eq!(
        store
            .get_object("backups/recreate_tmp.bin")
            .await
            .unwrap()
            .as_ref(),
        b"ok-after-tmp-rm"
    );
}

#[tokio::test]
async fn in_memory_blob_store_passes_full_parity_suite() {
    let store = InMemoryBlobStore::new(TEST_BUCKET);
    run_backend_parity_suite(&store, BlobBackendKind::InMemory).await;
}
