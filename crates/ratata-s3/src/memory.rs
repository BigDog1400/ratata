//! Deterministic in-memory [`BlobStore`] backend (`InMemoryBlobStore`) with full Range,
//! 64 KiB streaming, Multipart, Lifecycle XML, and metrics parity.

use crate::xml::build_replays_lifecycle_xml;
use crate::{
    bytes_to_chunked_stream, quoted_sha256_etag, resolve_inclusive_range, validate_object_key,
    validate_ordered_parts, validate_prefix, BlobBackendKind, BlobStore, BlobStoreError,
    BlobStoreMetrics, BlobStoreMetricsSnapshot, BlobStreamResponse, BoxFuture, ByteStream,
    CompletedPart, MultipartUpload, ObjectInfo, ObjectMetadata, PutObjectOutput,
    MAX_MULTIPART_PART_NUMBER,
};
use bytes::{Bytes, BytesMut};
use chrono::Utc;
use futures_util::StreamExt;
use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::sync::{Arc, RwLock};
use ulid::Ulid;

#[derive(Clone)]
struct StoredObject {
    data: Bytes,
    content_type: String,
    etag: String,
    last_modified: String,
}

struct ActiveUpload {
    key: String,
    content_type: String,
    parts: BTreeMap<u32, (Bytes, String)>,
}

#[derive(Default)]
struct MemoryState {
    objects: BTreeMap<String, StoredObject>,
    uploads: BTreeMap<String, ActiveUpload>,
    lifecycle_xml: Option<String>,
}

/// Thread-safe, in-memory [`BlobStore`] backend for deterministic unit and integration tests.
#[derive(Clone)]
pub struct InMemoryBlobStore {
    bucket: String,
    state: Arc<RwLock<MemoryState>>,
    metrics: Arc<BlobStoreMetrics>,
}

impl fmt::Debug for InMemoryBlobStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let object_count = self.state.read().map(|s| s.objects.len()).unwrap_or(0);
        f.debug_struct("InMemoryBlobStore")
            .field("bucket", &self.bucket)
            .field("object_count", &object_count)
            .finish()
    }
}

impl InMemoryBlobStore {
    /// Creates an empty [`InMemoryBlobStore`] for `bucket`.
    pub fn new(bucket: impl Into<String>) -> Self {
        Self {
            bucket: bucket.into(),
            state: Arc::new(RwLock::new(MemoryState::default())),
            metrics: Arc::new(BlobStoreMetrics::new()),
        }
    }

    /// Returns the number of currently stored objects (test helper).
    pub fn object_count(&self) -> usize {
        self.state.read().map(|s| s.objects.len()).unwrap_or(0)
    }

    fn store_bytes(
        &self,
        key: &str,
        body: Bytes,
        content_type: &str,
    ) -> Result<PutObjectOutput, BlobStoreError> {
        let len = body.len() as u64;
        let etag = quoted_sha256_etag(&body);
        let last_modified = Utc::now().to_rfc3339();
        let mut guard = self
            .state
            .write()
            .map_err(|_| BlobStoreError::Io("in-memory store lock poisoned".to_owned()))?;
        guard.objects.insert(
            key.to_owned(),
            StoredObject {
                data: body,
                content_type: content_type.to_owned(),
                etag: etag.clone(),
                last_modified,
            },
        );
        Ok(PutObjectOutput {
            etag: Some(etag),
            content_length: len,
        })
    }
}

impl BlobStore for InMemoryBlobStore {
    fn backend_kind(&self) -> BlobBackendKind {
        BlobBackendKind::InMemory
    }

    fn bucket_name(&self) -> &str {
        &self.bucket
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
            let out = self.store_bytes(key, body, content_type)?;
            self.metrics.add_uploaded(out.content_length);
            Ok(out)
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
            let data = tokio::fs::read(path).await.map_err(|e| {
                self.metrics.inc_error();
                BlobStoreError::Io(format!("failed to read file {}: {e}", path.display()))
            })?;
            let out = self.store_bytes(key, Bytes::from(data), content_type)?;
            self.metrics.add_uploaded(out.content_length);
            Ok(out)
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        mut stream: ByteStream,
        content_length: Option<u64>,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_put();
            let mut buf = match content_length {
                Some(len) if len <= 16 * 1024 * 1024 => BytesMut::with_capacity(len as usize),
                _ => BytesMut::new(),
            };
            while let Some(item) = stream.next().await {
                match item {
                    Ok(chunk) => buf.extend_from_slice(&chunk),
                    Err(err) => {
                        self.metrics.inc_error();
                        return Err(err);
                    }
                }
            }
            let body = buf.freeze();
            if let Some(expected) = content_length {
                if body.len() as u64 != expected {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::Io(format!(
                        "stream length mismatch: expected {expected} bytes, got {}",
                        body.len()
                    )));
                }
            }
            let out = self.store_bytes(key, body, content_type)?;
            self.metrics.add_uploaded(out.content_length);
            Ok(out)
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
            let upload_id = Ulid::generate().to_string();
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            guard.uploads.insert(
                upload_id.clone(),
                ActiveUpload {
                    key: key.to_owned(),
                    content_type: content_type.to_owned(),
                    parts: BTreeMap::new(),
                },
            );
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
            let size_bytes = body.len() as u64;
            let etag = quoted_sha256_etag(&body);
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            let Some(active) = guard.uploads.get_mut(&upload.upload_id) else {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(format!(
                    "multipart upload '{}' not found",
                    upload.upload_id
                )));
            };
            if active.key != upload.key {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload key mismatch".to_owned(),
                ));
            }
            active.parts.insert(part_number, (body, etag.clone()));
            self.metrics.add_uploaded(size_bytes);
            Ok(CompletedPart {
                part_number,
                etag,
                size_bytes,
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
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            let Some(active) = guard.uploads.get(&upload.upload_id) else {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(format!(
                    "multipart upload '{}' not found",
                    upload.upload_id
                )));
            };
            if active.key != upload.key {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload key mismatch".to_owned(),
                ));
            }
            let mut total_len = 0usize;
            for p in parts {
                let Some((bytes, etag)) = active.parts.get(&p.part_number) else {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::InvalidMultipart(format!(
                        "missing uploaded part {}",
                        p.part_number
                    )));
                };
                if etag != &p.etag {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::InvalidMultipart(format!(
                        "ETag mismatch for part {}",
                        p.part_number
                    )));
                }
                total_len = total_len.saturating_add(bytes.len());
            }
            let mut combined = BytesMut::with_capacity(total_len);
            for p in parts {
                let (bytes, _) = &active.parts[&p.part_number];
                combined.extend_from_slice(bytes);
            }
            let data = combined.freeze();
            let content_length = data.len() as u64;
            let etag = quoted_sha256_etag(&data);
            let content_type = active.content_type.clone();
            let key = active.key.clone();
            guard.uploads.remove(&upload.upload_id);
            guard.objects.insert(
                key,
                StoredObject {
                    data,
                    content_type,
                    etag: etag.clone(),
                    last_modified: Utc::now().to_rfc3339(),
                },
            );
            Ok(PutObjectOutput {
                etag: Some(etag),
                content_length,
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
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            if let Some(active) = guard.uploads.get(&upload.upload_id) {
                if active.key != upload.key {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::InvalidMultipart(
                        "multipart upload key mismatch".to_owned(),
                    ));
                }
                guard.uploads.remove(&upload.upload_id);
            }
            Ok(())
        })
    }

    fn get_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Bytes, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_get();
            let guard = self.state.read().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            let Some(obj) = guard.objects.get(key) else {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            };
            self.metrics.add_downloaded(obj.data.len() as u64);
            Ok(obj.data.clone())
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
            let obj = {
                let guard = self.state.read().map_err(|_| {
                    self.metrics.inc_error();
                    BlobStoreError::Io("in-memory store lock poisoned".to_owned())
                })?;
                guard.objects.get(key).cloned()
            };
            let Some(obj) = obj else {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            };
            let len = obj.data.len() as u64;
            let stream = bytes_to_chunked_stream(obj.data, Arc::clone(&self.metrics));
            Ok(BlobStreamResponse {
                content_length: len,
                total_size: Some(len),
                content_type: Some(obj.content_type),
                etag: Some(obj.etag),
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
            if let Err(err) = validate_object_key(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_get();
            self.metrics.inc_range_get();
            let obj = {
                let guard = self.state.read().map_err(|_| {
                    self.metrics.inc_error();
                    BlobStoreError::Io("in-memory store lock poisoned".to_owned())
                })?;
                guard.objects.get(key).cloned()
            };
            let Some(obj) = obj else {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            };
            let total = obj.data.len() as u64;
            let (s, e) = match resolve_inclusive_range(start, end_inclusive, total) {
                Ok(r) => r,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            let slice = obj.data.slice((s as usize)..=(e as usize));
            self.metrics.add_downloaded(slice.len() as u64);
            Ok(slice)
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
            self.metrics.inc_get();
            self.metrics.inc_range_get();
            let obj = {
                let guard = self.state.read().map_err(|_| {
                    self.metrics.inc_error();
                    BlobStoreError::Io("in-memory store lock poisoned".to_owned())
                })?;
                guard.objects.get(key).cloned()
            };
            let Some(obj) = obj else {
                self.metrics.inc_error();
                return Err(BlobStoreError::NotFound(key.to_owned()));
            };
            let total = obj.data.len() as u64;
            let (s, e) = match resolve_inclusive_range(start, end_inclusive, total) {
                Ok(r) => r,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            let slice = obj.data.slice((s as usize)..=(e as usize));
            let content_length = slice.len() as u64;
            let stream = bytes_to_chunked_stream(slice, Arc::clone(&self.metrics));
            Ok(BlobStreamResponse {
                content_length,
                total_size: Some(total),
                content_type: Some(obj.content_type),
                etag: Some(obj.etag),
                stream,
            })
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
            let guard = self.state.read().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            Ok(guard.objects.get(key).map(|obj| ObjectMetadata {
                content_length: obj.data.len() as u64,
                content_type: Some(obj.content_type.clone()),
                etag: Some(obj.etag.clone()),
                last_modified: Some(obj.last_modified.clone()),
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
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            guard.objects.remove(key);
            Ok(())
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
            self.metrics.inc_list();
            let guard = self.state.read().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            let items = guard
                .objects
                .iter()
                .filter(|(k, _)| k.starts_with(prefix))
                .map(|(k, v)| ObjectInfo {
                    key: k.clone(),
                    size: v.data.len() as u64,
                    etag: Some(v.etag.clone()),
                    last_modified: Some(v.last_modified.clone()),
                })
                .collect();
            Ok(items)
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
            let mut guard = self.state.write().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            guard.lifecycle_xml = Some(xml);
            Ok(())
        })
    }

    fn get_bucket_lifecycle<'a>(&'a self) -> BoxFuture<'a, Result<Option<String>, BlobStoreError>> {
        Box::pin(async move {
            self.metrics.inc_lifecycle();
            let guard = self.state.read().map_err(|_| {
                self.metrics.inc_error();
                BlobStoreError::Io("in-memory store lock poisoned".to_owned())
            })?;
            Ok(guard.lifecycle_xml.clone())
        })
    }
}
