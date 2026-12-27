//! Embedded local HTTP S3 mock server for `crates/ratata-server` M4 integration tests.
//!
//! Supports path-style addressing (`/{bucket}/{key}`), SigV4 header verification, `PUT`/`GET`
//! Lifecycle XML, `ListObjectsV2`, `PUT`/`GET`/`HEAD`/`DELETE`, RFC 9110 `Range` (`206`/`416`),
//! S3 Multipart Upload (`?uploads`, `?partNumber=&uploadId=`, `POST ?uploadId=`, `DELETE ?uploadId=`),
//! and atomic counters for PUTs, Range GETs, Multipart parts, and Lifecycle syncs.

#![allow(dead_code)]

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Router;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

pub const MOCK_S3_ACCESS_KEY: &str = "AKIA_RATATA_M4_TEST";
pub const MOCK_S3_SECRET_KEY: &str = "SECRET_RATATA_M4_TEST_987654321";
pub const MOCK_S3_BUCKET: &str = "ratata-m4-test-bucket";
pub const MOCK_S3_REGION: &str = "auto";

#[derive(Clone)]
pub struct StoredObj {
    pub data: Bytes,
    pub content_type: String,
    pub etag: String,
}

struct ActiveUpload {
    key: String,
    content_type: String,
    parts: BTreeMap<u32, (Bytes, String)>,
}

struct PauseHook {
    entered_tx: tokio::sync::watch::Sender<bool>,
    release: Arc<tokio::sync::Notify>,
}

#[derive(Default)]
struct MockInner {
    objects: BTreeMap<String, StoredObj>,
    uploads: HashMap<String, ActiveUpload>,
    lifecycle_xml: Option<String>,
    fail_lifecycle_remaining: usize,
    put_keys: Vec<String>,
    range_get_headers: Vec<(String, String)>,
    hold_multipart_part: Option<(u32, PauseHook)>,
    hold_put_prefix: Option<(String, PauseHook)>,
}

#[derive(Clone)]
pub struct MockS3State {
    bucket: String,
    inner: Arc<RwLock<MockInner>>,
    pub put_count: Arc<AtomicUsize>,
    pub get_count: Arc<AtomicUsize>,
    pub range_get_count: Arc<AtomicUsize>,
    pub lifecycle_put_count: Arc<AtomicUsize>,
    pub multipart_create_count: Arc<AtomicUsize>,
    pub multipart_part_count: Arc<AtomicUsize>,
    pub multipart_complete_count: Arc<AtomicUsize>,
    pub multipart_abort_count: Arc<AtomicUsize>,
}

pub struct MockS3Server {
    pub endpoint: String,
    pub bucket: String,
    pub state: MockS3State,
    task: JoinHandle<()>,
}

impl Drop for MockS3Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockS3Server {
    pub async fn start() -> Self {
        Self::start_with_lifecycle_failures(0).await
    }

    pub async fn start_with_lifecycle_failures(fail_lifecycle_count: usize) -> Self {
        let state = MockS3State {
            bucket: MOCK_S3_BUCKET.to_owned(),
            inner: Arc::new(RwLock::new(MockInner {
                fail_lifecycle_remaining: fail_lifecycle_count,
                ..Default::default()
            })),
            put_count: Arc::new(AtomicUsize::new(0)),
            get_count: Arc::new(AtomicUsize::new(0)),
            range_get_count: Arc::new(AtomicUsize::new(0)),
            lifecycle_put_count: Arc::new(AtomicUsize::new(0)),
            multipart_create_count: Arc::new(AtomicUsize::new(0)),
            multipart_part_count: Arc::new(AtomicUsize::new(0)),
            multipart_complete_count: Arc::new(AtomicUsize::new(0)),
            multipart_abort_count: Arc::new(AtomicUsize::new(0)),
        };

        let app = Router::new()
            .fallback(handle_s3_request)
            .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock S3 listener");
        let addr = listener.local_addr().expect("mock S3 addr");
        let endpoint = format!("http://{addr}");
        let task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Self {
            endpoint,
            bucket: MOCK_S3_BUCKET.to_owned(),
            state,
            task,
        }
    }

    pub fn lifecycle_xml(&self) -> Option<String> {
        self.state.inner.read().unwrap().lifecycle_xml.clone()
    }

    pub fn get_object_bytes(&self, key: &str) -> Option<Bytes> {
        self.state
            .inner
            .read()
            .unwrap()
            .objects
            .get(key)
            .map(|o| o.data.clone())
    }

    pub fn list_keys_with_prefix(&self, prefix: &str) -> Vec<String> {
        self.state
            .inner
            .read()
            .unwrap()
            .objects
            .keys()
            .filter(|k| k.starts_with(prefix))
            .cloned()
            .collect()
    }

    pub fn put_keys(&self) -> Vec<String> {
        self.state.inner.read().unwrap().put_keys.clone()
    }

    pub fn put_raw_object(&self, key: &str, data: Bytes, content_type: &str) {
        let etag = compute_etag(&data);
        self.state.inner.write().unwrap().objects.insert(
            key.to_owned(),
            StoredObj {
                data,
                content_type: content_type.to_owned(),
                etag,
            },
        );
    }

    pub fn active_upload_count(&self) -> usize {
        self.state.inner.read().unwrap().uploads.len()
    }

    /// Arms a one-shot pause hook triggered when `PUT ?partNumber={part_num}&uploadId=...` arrives.
    /// Returns `(entered_rx, release_notify)` for deterministic cancellation testing.
    pub fn hold_on_multipart_part(
        &self,
        part_num: u32,
    ) -> (tokio::sync::watch::Receiver<bool>, Arc<tokio::sync::Notify>) {
        let (entered_tx, entered_rx) = tokio::sync::watch::channel(false);
        let release = Arc::new(tokio::sync::Notify::new());
        self.state.inner.write().unwrap().hold_multipart_part = Some((
            part_num,
            PauseHook {
                entered_tx,
                release: Arc::clone(&release),
            },
        ));
        (entered_rx, release)
    }

    /// Arms a one-shot pause hook triggered when a standard `PUT` arrives for a key matching `prefix`.
    /// Returns `(entered_rx, release_notify)` for deterministic cancellation testing.
    pub fn hold_on_put_prefix(
        &self,
        prefix: &str,
    ) -> (tokio::sync::watch::Receiver<bool>, Arc<tokio::sync::Notify>) {
        let (entered_tx, entered_rx) = tokio::sync::watch::channel(false);
        let release = Arc::new(tokio::sync::Notify::new());
        self.state.inner.write().unwrap().hold_put_prefix = Some((
            prefix.to_owned(),
            PauseHook {
                entered_tx,
                release: Arc::clone(&release),
            },
        ));
        (entered_rx, release)
    }
}

async fn handle_s3_request(State(state): State<MockS3State>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method;
    let uri = parts.uri;
    let headers = parts.headers;

    let body_bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };

    // Verify SigV4 headers are present & payload hash matches unless UNSIGNED-PAYLOAD.
    if let Err(msg) = check_sigv4_headers(&headers, &body_bytes) {
        return (StatusCode::FORBIDDEN, msg).into_response();
    }

    let path = uri.path().trim_start_matches('/');
    let (bucket, key_opt) = match path.split_once('/') {
        Some((b, k)) => (b, if k.is_empty() { None } else { Some(k) }),
        None => (path, None),
    };
    if bucket != state.bucket {
        return (
            StatusCode::NOT_FOUND,
            "<Error><Code>NoSuchBucket</Code></Error>",
        )
            .into_response();
    }

    let query = parse_query(uri.query());

    // Bucket-level operations (`/{bucket}?lifecycle` and `/{bucket}?list-type=2...`).
    if key_opt.is_none() {
        if query.contains_key("lifecycle") {
            return handle_lifecycle(&state, &method, &body_bytes);
        }
        if method == Method::GET {
            return handle_list_objects(&state, &query);
        }
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    let key = percent_decode(key_opt.unwrap());

    // Multipart upload operations
    if query.contains_key("uploads") && method == Method::POST {
        let upload_id = format!("up{}", ulid::Ulid::generate());
        let ct = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_owned();
        state.inner.write().unwrap().uploads.insert(
            upload_id.clone(),
            ActiveUpload {
                key: key.clone(),
                content_type: ct,
                parts: BTreeMap::new(),
            },
        );
        state.multipart_create_count.fetch_add(1, Ordering::Relaxed);
        let xml = format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <InitiateMultipartUploadResult>\
             <Bucket>{}</Bucket><Key>{}</Key><UploadId>{upload_id}</UploadId>\
             </InitiateMultipartUploadResult>",
            state.bucket,
            xml_escape(&key)
        );
        return (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/xml")],
            xml,
        )
            .into_response();
    }

    if let Some(upload_id) = query.get("uploadId") {
        if method == Method::PUT {
            let part_num: u32 = query
                .get("partNumber")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if part_num == 0 {
                return StatusCode::BAD_REQUEST.into_response();
            }
            let pause_hook = {
                let mut inner = state.inner.write().unwrap();
                if inner
                    .hold_multipart_part
                    .as_ref()
                    .is_some_and(|(target, _)| *target == part_num)
                {
                    inner.hold_multipart_part.take().map(|(_, hook)| hook)
                } else {
                    None
                }
            };
            if let Some(hook) = pause_hook {
                let _ = hook.entered_tx.send(true);
                hook.release.notified().await;
            }
            let etag = compute_etag(&body_bytes);
            let mut inner = state.inner.write().unwrap();
            let Some(up) = inner.uploads.get_mut(upload_id) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            if up.key != key {
                return StatusCode::BAD_REQUEST.into_response();
            }
            up.parts.insert(part_num, (body_bytes, etag.clone()));
            state.multipart_part_count.fetch_add(1, Ordering::Relaxed);
            let mut resp = StatusCode::OK.into_response();
            resp.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
            return resp;
        } else if method == Method::POST {
            let mut inner = state.inner.write().unwrap();
            let Some(up) = inner.uploads.remove(upload_id) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut combined = Vec::new();
            for (_n, (bytes, _etag)) in up.parts {
                combined.extend_from_slice(&bytes);
            }
            let etag = compute_etag(&combined);
            inner.objects.insert(
                key.clone(),
                StoredObj {
                    data: Bytes::from(combined),
                    content_type: up.content_type,
                    etag: etag.clone(),
                },
            );
            inner.put_keys.push(key.clone());
            state
                .multipart_complete_count
                .fetch_add(1, Ordering::Relaxed);
            let xml = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
                 <CompleteMultipartUploadResult>\
                 <Bucket>{}</Bucket><Key>{}</Key><ETag>{}</ETag>\
                 </CompleteMultipartUploadResult>",
                state.bucket,
                xml_escape(&key),
                xml_escape(&etag)
            );
            return (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "application/xml")],
                xml,
            )
                .into_response();
        } else if method == Method::DELETE {
            state.inner.write().unwrap().uploads.remove(upload_id);
            state.multipart_abort_count.fetch_add(1, Ordering::Relaxed);
            return StatusCode::NO_CONTENT.into_response();
        }
    }

    // Standard object operations (`PUT`, `GET`, `HEAD`, `DELETE`)
    match method {
        Method::PUT => {
            let pause_hook = {
                let mut inner = state.inner.write().unwrap();
                if inner
                    .hold_put_prefix
                    .as_ref()
                    .is_some_and(|(prefix, _)| key.starts_with(prefix))
                {
                    inner.hold_put_prefix.take().map(|(_, hook)| hook)
                } else {
                    None
                }
            };
            if let Some(hook) = pause_hook {
                let _ = hook.entered_tx.send(true);
                hook.release.notified().await;
            }
            let ct = headers
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("application/octet-stream")
                .to_owned();
            let etag = compute_etag(&body_bytes);
            {
                let mut inner = state.inner.write().unwrap();
                inner.objects.insert(
                    key.clone(),
                    StoredObj {
                        data: body_bytes,
                        content_type: ct,
                        etag: etag.clone(),
                    },
                );
                inner.put_keys.push(key);
            }
            state.put_count.fetch_add(1, Ordering::Relaxed);
            let mut resp = StatusCode::OK.into_response();
            resp.headers_mut()
                .insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
            resp
        }
        Method::GET => {
            let obj = {
                let inner = state.inner.read().unwrap();
                inner.objects.get(&key).cloned()
            };
            let Some(obj) = obj else {
                return (
                    StatusCode::NOT_FOUND,
                    "<Error><Code>NoSuchKey</Code></Error>",
                )
                    .into_response();
            };
            state.get_count.fetch_add(1, Ordering::Relaxed);

            if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                state.range_get_count.fetch_add(1, Ordering::Relaxed);
                state
                    .inner
                    .write()
                    .unwrap()
                    .range_get_headers
                    .push((key, range_hdr.to_owned()));

                let total = obj.data.len() as u64;
                let Some((start, end)) = parse_s3_range(range_hdr, total) else {
                    let mut resp = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
                    resp.headers_mut().insert(
                        header::CONTENT_RANGE,
                        HeaderValue::from_str(&format!("bytes */{total}")).unwrap(),
                    );
                    return resp;
                };
                let slice = obj.data.slice((start as usize)..=(end as usize));
                let mut resp = (StatusCode::PARTIAL_CONTENT, slice).into_response();
                let h = resp.headers_mut();
                h.insert(
                    header::CONTENT_TYPE,
                    HeaderValue::from_str(&obj.content_type).unwrap(),
                );
                h.insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
                h.insert(
                    header::CONTENT_RANGE,
                    HeaderValue::from_str(&format!("bytes {start}-{end}/{total}")).unwrap(),
                );
                h.insert(
                    header::CONTENT_LENGTH,
                    HeaderValue::from_str(&(end - start + 1).to_string()).unwrap(),
                );
                return resp;
            }

            let mut resp = (StatusCode::OK, obj.data.clone()).into_response();
            let h = resp.headers_mut();
            h.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_str(&obj.content_type).unwrap(),
            );
            h.insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
            h.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&obj.data.len().to_string()).unwrap(),
            );
            resp
        }
        Method::HEAD => {
            let obj = state.inner.read().unwrap().objects.get(&key).cloned();
            let Some(obj) = obj else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut resp = StatusCode::OK.into_response();
            let h = resp.headers_mut();
            h.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_str(&obj.content_type).unwrap(),
            );
            h.insert(header::ETAG, HeaderValue::from_str(&obj.etag).unwrap());
            h.insert(
                header::CONTENT_LENGTH,
                HeaderValue::from_str(&obj.data.len().to_string()).unwrap(),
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

fn handle_lifecycle(state: &MockS3State, method: &Method, body: &[u8]) -> Response {
    match *method {
        Method::PUT => {
            state.lifecycle_put_count.fetch_add(1, Ordering::Relaxed);
            let mut inner = state.inner.write().unwrap();
            if inner.fail_lifecycle_remaining > 0 {
                inner.fail_lifecycle_remaining -= 1;
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "<Error><Code>SlowDown</Code><Message>transient mock error</Message></Error>",
                )
                    .into_response();
            }
            let xml = String::from_utf8_lossy(body).into_owned();
            inner.lifecycle_xml = Some(xml);
            StatusCode::OK.into_response()
        }
        Method::GET => {
            let inner = state.inner.read().unwrap();
            match &inner.lifecycle_xml {
                Some(xml) => (
                    StatusCode::OK,
                    [(header::CONTENT_TYPE, "application/xml")],
                    xml.clone(),
                )
                    .into_response(),
                None => (
                    StatusCode::NOT_FOUND,
                    "<Error><Code>NoSuchLifecycleConfiguration</Code></Error>",
                )
                    .into_response(),
            }
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

fn handle_list_objects(state: &MockS3State, query: &HashMap<String, String>) -> Response {
    let prefix = query.get("prefix").map(String::as_str).unwrap_or("");
    let inner = state.inner.read().unwrap();
    let mut xml = String::from(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><ListBucketResult><IsTruncated>false</IsTruncated>",
    );
    for (k, obj) in &inner.objects {
        if k.starts_with(prefix) {
            xml.push_str("<Contents>");
            xml.push_str(&format!("<Key>{}</Key>", xml_escape(k)));
            xml.push_str(&format!("<Size>{}</Size>", obj.data.len()));
            xml.push_str(&format!("<ETag>{}</ETag>", xml_escape(&obj.etag)));
            xml.push_str("</Contents>");
        }
    }
    xml.push_str("</ListBucketResult>");
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/xml")],
        xml,
    )
        .into_response()
}

fn check_sigv4_headers(headers: &HeaderMap, body: &[u8]) -> Result<(), String> {
    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing Authorization".to_owned())?;
    if !auth.starts_with("AWS4-HMAC-SHA256 ") {
        return Err("expected AWS4-HMAC-SHA256 authorization".to_owned());
    }
    if headers.get("x-amz-date").is_none() {
        return Err("missing x-amz-date".to_owned());
    }
    let sha = headers
        .get("x-amz-content-sha256")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "missing x-amz-content-sha256".to_owned())?;
    if sha != "UNSIGNED-PAYLOAD" {
        let actual = hex::encode(Sha256::digest(body));
        if sha != actual {
            return Err(format!("sha256 mismatch: header={sha}, actual={actual}"));
        }
    }
    Ok(())
}

fn parse_s3_range(raw: &str, total: u64) -> Option<(u64, u64)> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    let (s, e) = spec.split_once('-')?;
    let start: u64 = s.parse().ok()?;
    let end: u64 = e.parse().ok()?;
    if start > end || start >= total || total == 0 {
        return None;
    }
    Some((start, end.min(total - 1)))
}

fn compute_etag(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

fn parse_query(raw: Option<&str>) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(q) = raw else {
        return map;
    };
    for pair in q.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
