//! Local filesystem [`BlobStore`] backend (`FsBlobStore`) with atomic `.tmp -> rename` writes,
//! strict path-traversal rejection, O(1)-RAM 64 KiB streaming reads/writes, multipart staging
//! under `.ratata_multipart/`, and lifecycle XML persistence under `.ratata_lifecycle.xml`.

use crate::xml::build_replays_lifecycle_xml;
use crate::{
    quoted_sha256_etag, resolve_inclusive_range, validate_object_key, validate_ordered_parts,
    validate_prefix, BlobBackendKind, BlobStore, BlobStoreError, BlobStoreMetrics,
    BlobStoreMetricsSnapshot, BlobStreamResponse, BoundedChunkStream, BoxFuture, ByteStream,
    CompletedPart, MultipartUpload, ObjectInfo, ObjectMetadata, PutObjectOutput,
    INTERNAL_LIFECYCLE_FILE, INTERNAL_MULTIPART_DIR, INTERNAL_TMP_DIR, MAX_MULTIPART_PART_NUMBER,
    STREAM_CHUNK_BYTES,
};
use bytes::Bytes;
use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use ulid::Ulid;

/// Local filesystem [`BlobStore`] backend used when S3/Tigris is not configured.
#[derive(Clone)]
pub struct FsBlobStore {
    root_dir: PathBuf,
    bucket: String,
    metrics: Arc<BlobStoreMetrics>,
}

impl fmt::Debug for FsBlobStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FsBlobStore")
            .field("root_dir", &self.root_dir)
            .field("bucket", &self.bucket)
            .finish()
    }
}

impl FsBlobStore {
    /// Creates (and ensures directories for) a new [`FsBlobStore`] rooted at `root_dir`.
    pub fn new(
        root_dir: impl Into<PathBuf>,
        bucket: impl Into<String>,
    ) -> Result<Self, BlobStoreError> {
        let root_dir = root_dir.into();
        let bucket = bucket.into();
        if bucket.trim().is_empty() {
            return Err(BlobStoreError::InvalidConfig(
                "FsBlobStore bucket name must not be empty".to_owned(),
            ));
        }
        std::fs::create_dir_all(&root_dir).map_err(|e| {
            BlobStoreError::Io(format!(
                "failed to create FsBlobStore root dir {}: {e}",
                root_dir.display()
            ))
        })?;
        std::fs::create_dir_all(root_dir.join(INTERNAL_TMP_DIR)).map_err(|e| {
            BlobStoreError::Io(format!("failed to create FsBlobStore tmp dir: {e}"))
        })?;
        Ok(Self {
            root_dir,
            bucket,
            metrics: Arc::new(BlobStoreMetrics::new()),
        })
    }

    /// Convenience constructor using `"local-fs"` as the bucket identifier.
    pub fn open(root_dir: impl Into<PathBuf>) -> Result<Self, BlobStoreError> {
        Self::new(root_dir, "local-fs")
    }

    /// Returns the filesystem root directory backing this store.
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Strictly validates `key` and resolves it safely inside `self.root_dir`.
    fn resolve_object_path(&self, key: &str) -> Result<PathBuf, BlobStoreError> {
        validate_object_key(key)?;
        let mut path = self.root_dir.clone();
        for segment in key.split('/') {
            path.push(segment);
        }
        if !path.starts_with(&self.root_dir) {
            return Err(BlobStoreError::InvalidKey(
                "object key escapes FsBlobStore root directory".to_owned(),
            ));
        }
        Ok(path)
    }

    fn validate_upload_id(upload_id: &str) -> Result<(), BlobStoreError> {
        if upload_id.is_empty()
            || upload_id.len() > 64
            || !upload_id.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return Err(BlobStoreError::InvalidMultipart(
                "invalid multipart upload_id".to_owned(),
            ));
        }
        Ok(())
    }

    fn upload_dir(&self, upload_id: &str) -> Result<PathBuf, BlobStoreError> {
        Self::validate_upload_id(upload_id)?;
        Ok(self.root_dir.join(INTERNAL_MULTIPART_DIR).join(upload_id))
    }

    fn tmp_file_path(&self) -> PathBuf {
        self.root_dir
            .join(INTERNAL_TMP_DIR)
            .join(format!("{}.tmp", Ulid::generate()))
    }

    async fn atomic_publish(
        &self,
        tmp_path: &Path,
        dest_path: &Path,
    ) -> Result<(), BlobStoreError> {
        if let Some(parent) = dest_path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                BlobStoreError::Io(format!(
                    "failed to create parent directories for {}: {e}",
                    dest_path.display()
                ))
            })?;
        }
        tokio::fs::rename(tmp_path, dest_path).await.map_err(|e| {
            BlobStoreError::Io(format!(
                "failed to atomically rename object into {}: {e}",
                dest_path.display()
            ))
        })?;
        Ok(())
    }

    async fn atomic_write_bytes(
        &self,
        dest_path: &Path,
        bytes: &[u8],
    ) -> Result<(), BlobStoreError> {
        let tmp_dir = self.root_dir.join(INTERNAL_TMP_DIR);
        tokio::fs::create_dir_all(&tmp_dir)
            .await
            .map_err(|e| BlobStoreError::Io(format!("failed to ensure tmp dir: {e}")))?;
        let tmp_path = self.tmp_file_path();
        let write_res: Result<(), BlobStoreError> = async {
            let mut file = tokio::fs::File::create(&tmp_path)
                .await
                .map_err(|e| BlobStoreError::Io(format!("failed to create tmp file: {e}")))?;
            file.write_all(bytes)
                .await
                .map_err(|e| BlobStoreError::Io(format!("failed to write tmp file: {e}")))?;
            file.flush()
                .await
                .map_err(|e| BlobStoreError::Io(format!("failed to flush tmp file: {e}")))?;
            drop(file);
            self.atomic_publish(&tmp_path, dest_path).await
        }
        .await;
        if write_res.is_err() {
            let _ = tokio::fs::remove_file(&tmp_path).await;
        }
        write_res
    }
}

fn format_modified(meta: &std::fs::Metadata) -> Option<String> {
    let mtime = meta.modified().ok()?;
    let dt: DateTime<Utc> = mtime.into();
    Some(dt.to_rfc3339())
}

fn walk_fs_objects(
    root: &Path,
    dir: &Path,
    prefix: &str,
    out: &mut Vec<ObjectInfo>,
) -> Result<(), BlobStoreError> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(BlobStoreError::Io(format!(
                "failed to read directory {}: {e}",
                dir.display()
            )));
        }
    };

    for entry_res in entries {
        let entry =
            entry_res.map_err(|e| BlobStoreError::Io(format!("failed to read dir entry: {e}")))?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if dir == root
            && (name_str == INTERNAL_MULTIPART_DIR
                || name_str == INTERNAL_TMP_DIR
                || name_str == INTERNAL_LIFECYCLE_FILE)
        {
            continue;
        }
        let path = entry.path();
        let file_type = entry
            .file_type()
            .map_err(|e| BlobStoreError::Io(format!("failed to read file type: {e}")))?;
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            walk_fs_objects(root, &path, prefix, out)?;
        } else if file_type.is_file() {
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let key = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if key.starts_with(prefix) {
                let meta = entry
                    .metadata()
                    .map_err(|e| BlobStoreError::Io(format!("failed to stat object: {e}")))?;
                out.push(ObjectInfo {
                    key,
                    size: meta.len(),
                    etag: None,
                    last_modified: format_modified(&meta),
                });
            }
        }
    }
    Ok(())
}

impl BlobStore for FsBlobStore {
    fn backend_kind(&self) -> BlobBackendKind {
        BlobBackendKind::Filesystem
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
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            let dest = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_put();
            let len = body.len() as u64;
            let etag = quoted_sha256_etag(&body);
            if let Err(err) = self.atomic_write_bytes(&dest, &body).await {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.add_uploaded(len);
            Ok(PutObjectOutput {
                etag: Some(etag),
                content_length: len,
            })
        })
    }

    fn put_file<'a>(
        &'a self,
        key: &'a str,
        path: &'a Path,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            let dest = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_put();
            let tmp_dir = self.root_dir.join(INTERNAL_TMP_DIR);
            if let Err(e) = tokio::fs::create_dir_all(&tmp_dir).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!("failed to ensure tmp dir: {e}")));
            }
            let tmp_path = self.tmp_file_path();

            let copy_res: Result<(u64, String), BlobStoreError> = async {
                let mut src = tokio::fs::File::open(path).await.map_err(|e| {
                    BlobStoreError::Io(format!("failed to open {}: {e}", path.display()))
                })?;
                let mut dst = tokio::fs::File::create(&tmp_path)
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("failed to create tmp file: {e}")))?;
                let mut hasher = Sha256::new();
                let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
                let mut total = 0u64;
                loop {
                    let n = src
                        .read(&mut buf)
                        .await
                        .map_err(|e| BlobStoreError::Io(format!("read error: {e}")))?;
                    if n == 0 {
                        break;
                    }
                    hasher.update(&buf[..n]);
                    dst.write_all(&buf[..n])
                        .await
                        .map_err(|e| BlobStoreError::Io(format!("write error: {e}")))?;
                    total += n as u64;
                }
                dst.flush()
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("flush error: {e}")))?;
                drop(dst);
                self.atomic_publish(&tmp_path, &dest).await?;
                let digest = hasher.finalize();
                Ok((total, format!("\"{}\"", hex::encode(&digest[..16]))))
            }
            .await;

            match copy_res {
                Ok((total, etag)) => {
                    self.metrics.add_uploaded(total);
                    Ok(PutObjectOutput {
                        etag: Some(etag),
                        content_length: total,
                    })
                }
                Err(err) => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    self.metrics.inc_error();
                    Err(err)
                }
            }
        })
    }

    fn put_stream<'a>(
        &'a self,
        key: &'a str,
        mut stream: ByteStream,
        content_length: Option<u64>,
        _content_type: &'a str,
    ) -> BoxFuture<'a, Result<PutObjectOutput, BlobStoreError>> {
        Box::pin(async move {
            let dest = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_put();
            let tmp_dir = self.root_dir.join(INTERNAL_TMP_DIR);
            if let Err(e) = tokio::fs::create_dir_all(&tmp_dir).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!("failed to ensure tmp dir: {e}")));
            }
            let tmp_path = self.tmp_file_path();

            let res: Result<(u64, String), BlobStoreError> = async {
                let mut dst = tokio::fs::File::create(&tmp_path)
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("failed to create tmp file: {e}")))?;
                let mut hasher = Sha256::new();
                let mut total = 0u64;
                while let Some(item) = stream.next().await {
                    let chunk = item?;
                    if !chunk.is_empty() {
                        hasher.update(&chunk);
                        dst.write_all(&chunk)
                            .await
                            .map_err(|e| BlobStoreError::Io(format!("write error: {e}")))?;
                        total += chunk.len() as u64;
                    }
                }
                if let Some(expected) = content_length {
                    if total != expected {
                        return Err(BlobStoreError::Io(format!(
                            "stream length mismatch: expected {expected} bytes, got {total}"
                        )));
                    }
                }
                dst.flush()
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("flush error: {e}")))?;
                drop(dst);
                self.atomic_publish(&tmp_path, &dest).await?;
                let digest = hasher.finalize();
                Ok((total, format!("\"{}\"", hex::encode(&digest[..16]))))
            }
            .await;

            match res {
                Ok((total, etag)) => {
                    self.metrics.add_uploaded(total);
                    Ok(PutObjectOutput {
                        etag: Some(etag),
                        content_length: total,
                    })
                }
                Err(err) => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    self.metrics.inc_error();
                    Err(err)
                }
            }
        })
    }

    fn create_multipart_upload<'a>(
        &'a self,
        key: &'a str,
        content_type: &'a str,
    ) -> BoxFuture<'a, Result<MultipartUpload, BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = self.resolve_object_path(key) {
                self.metrics.inc_error();
                return Err(err);
            }
            self.metrics.inc_multipart();
            let upload_id = Ulid::generate().to_string();
            let dir = self.upload_dir(&upload_id)?;
            if let Err(e) = tokio::fs::create_dir_all(&dir).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!(
                    "failed to create multipart staging dir: {e}"
                )));
            }
            let meta = format!("{key}\n{content_type}");
            if let Err(e) = tokio::fs::write(dir.join("meta.txt"), meta.as_bytes()).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!(
                    "failed to write multipart metadata: {e}"
                )));
            }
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
            if let Err(err) = self.resolve_object_path(&upload.key) {
                self.metrics.inc_error();
                return Err(err);
            }
            if part_number == 0 || part_number > MAX_MULTIPART_PART_NUMBER {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(format!(
                    "part_number {part_number} out of range 1..={MAX_MULTIPART_PART_NUMBER}"
                )));
            }
            let dir = match self.upload_dir(&upload.upload_id) {
                Ok(d) => d,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_put();
            self.metrics.inc_multipart();
            let meta_bytes = match tokio::fs::read_to_string(dir.join("meta.txt")).await {
                Ok(s) => s,
                Err(_) => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::InvalidMultipart(format!(
                        "multipart upload '{}' not found",
                        upload.upload_id
                    )));
                }
            };
            let recorded_key = meta_bytes.lines().next().unwrap_or("");
            if recorded_key != upload.key {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload key mismatch".to_owned(),
                ));
            }
            let size_bytes = body.len() as u64;
            let etag = quoted_sha256_etag(&body);
            let part_path = dir.join(format!("part_{part_number:05}.bin"));
            if let Err(err) = self.atomic_write_bytes(&part_path, &body).await {
                self.metrics.inc_error();
                return Err(err);
            }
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
            let dest = match self.resolve_object_path(&upload.key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            if let Err(err) = validate_ordered_parts(parts) {
                self.metrics.inc_error();
                return Err(err);
            }
            let dir = match self.upload_dir(&upload.upload_id) {
                Ok(d) => d,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_multipart();

            let meta_bytes = match tokio::fs::read_to_string(dir.join("meta.txt")).await {
                Ok(s) => s,
                Err(_) => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::InvalidMultipart(format!(
                        "multipart upload '{}' not found",
                        upload.upload_id
                    )));
                }
            };
            let recorded_key = meta_bytes.lines().next().unwrap_or("");
            if recorded_key != upload.key {
                self.metrics.inc_error();
                return Err(BlobStoreError::InvalidMultipart(
                    "multipart upload key mismatch".to_owned(),
                ));
            }

            let tmp_dir = self.root_dir.join(INTERNAL_TMP_DIR);
            if let Err(e) = tokio::fs::create_dir_all(&tmp_dir).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!("failed to ensure tmp dir: {e}")));
            }
            let tmp_path = self.tmp_file_path();
            let res: Result<(u64, String), BlobStoreError> = async {
                let mut dst = tokio::fs::File::create(&tmp_path)
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("failed to create tmp file: {e}")))?;
                let mut full_hasher = Sha256::new();
                let mut total = 0u64;
                let mut buf = vec![0u8; STREAM_CHUNK_BYTES];

                for part in parts {
                    let part_path = dir.join(format!("part_{:05}.bin", part.part_number));
                    let mut pf = tokio::fs::File::open(&part_path).await.map_err(|_| {
                        BlobStoreError::InvalidMultipart(format!(
                            "missing uploaded part {}",
                            part.part_number
                        ))
                    })?;
                    let mut part_hasher = Sha256::new();
                    loop {
                        let n = pf
                            .read(&mut buf)
                            .await
                            .map_err(|e| BlobStoreError::Io(format!("part read error: {e}")))?;
                        if n == 0 {
                            break;
                        }
                        part_hasher.update(&buf[..n]);
                        full_hasher.update(&buf[..n]);
                        dst.write_all(&buf[..n])
                            .await
                            .map_err(|e| BlobStoreError::Io(format!("part write error: {e}")))?;
                        total += n as u64;
                    }
                    let part_etag = format!("\"{}\"", hex::encode(&part_hasher.finalize()[..16]));
                    if part_etag != part.etag {
                        return Err(BlobStoreError::InvalidMultipart(format!(
                            "ETag mismatch for part {}",
                            part.part_number
                        )));
                    }
                }
                dst.flush()
                    .await
                    .map_err(|e| BlobStoreError::Io(format!("flush error: {e}")))?;
                drop(dst);
                self.atomic_publish(&tmp_path, &dest).await?;
                let _ = tokio::fs::remove_dir_all(&dir).await;
                let final_etag = format!("\"{}\"", hex::encode(&full_hasher.finalize()[..16]));
                Ok((total, final_etag))
            }
            .await;

            match res {
                Ok((total, etag)) => Ok(PutObjectOutput {
                    etag: Some(etag),
                    content_length: total,
                }),
                Err(err) => {
                    let _ = tokio::fs::remove_file(&tmp_path).await;
                    self.metrics.inc_error();
                    Err(err)
                }
            }
        })
    }

    fn abort_multipart_upload<'a>(
        &'a self,
        upload: &'a MultipartUpload,
    ) -> BoxFuture<'a, Result<(), BlobStoreError>> {
        Box::pin(async move {
            if let Err(err) = self.resolve_object_path(&upload.key) {
                self.metrics.inc_error();
                return Err(err);
            }
            let dir = match self.upload_dir(&upload.upload_id) {
                Ok(d) => d,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_multipart();
            match tokio::fs::read_to_string(dir.join("meta.txt")).await {
                Ok(meta_bytes) => {
                    let recorded_key = meta_bytes.lines().next().unwrap_or("");
                    if recorded_key != upload.key {
                        self.metrics.inc_error();
                        return Err(BlobStoreError::InvalidMultipart(
                            "multipart upload key mismatch".to_owned(),
                        ));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::Io(format!(
                        "failed to read multipart metadata for abort: {e}"
                    )));
                }
            }
            match tokio::fs::remove_dir_all(&dir).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::Io(format!(
                        "failed to remove aborted multipart dir: {e}"
                    )))
                }
            }
        })
    }

    fn get_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<Bytes, BlobStoreError>> {
        Box::pin(async move {
            let path = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_get();
            match tokio::fs::read(&path).await {
                Ok(bytes) => {
                    self.metrics.add_downloaded(bytes.len() as u64);
                    Ok(Bytes::from(bytes))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::NotFound(key.to_owned()))
                }
                Err(e) => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::Io(format!("failed to read object: {e}")))
                }
            }
        })
    }

    fn get_object_stream<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<BlobStreamResponse, BlobStoreError>> {
        Box::pin(async move {
            let path = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_get();
            let file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::NotFound(key.to_owned()));
                }
                Err(e) => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::Io(format!("failed to open object: {e}")));
                }
            };
            let meta = file.metadata().await.map_err(|e| {
                self.metrics.inc_error();
                BlobStoreError::Io(format!("failed to stat object: {e}"))
            })?;
            let total = meta.len();
            let reader_stream = ReaderStream::with_capacity(file, STREAM_CHUNK_BYTES)
                .map(|res| res.map_err(|e| BlobStoreError::Io(format!("file stream error: {e}"))));
            let stream: ByteStream = Box::pin(BoundedChunkStream::new(
                Box::pin(reader_stream),
                0,
                Some(total),
                Arc::clone(&self.metrics),
            ));
            Ok(BlobStreamResponse {
                content_length: total,
                total_size: Some(total),
                content_type: None,
                etag: None,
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
            let mut out = bytes::BytesMut::with_capacity(resp.content_length as usize);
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
            let path = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_get();
            self.metrics.inc_range_get();
            let mut file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::NotFound(key.to_owned()));
                }
                Err(e) => {
                    self.metrics.inc_error();
                    return Err(BlobStoreError::Io(format!("failed to open object: {e}")));
                }
            };
            let meta = file.metadata().await.map_err(|e| {
                self.metrics.inc_error();
                BlobStoreError::Io(format!("failed to stat object: {e}"))
            })?;
            let total = meta.len();
            let (s, e) = match resolve_inclusive_range(start, end_inclusive, total) {
                Ok(r) => r,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            let range_len = e - s + 1;
            if let Err(err) = file.seek(SeekFrom::Start(s)).await {
                self.metrics.inc_error();
                return Err(BlobStoreError::Io(format!("failed to seek object: {err}")));
            }
            let limited = file.take(range_len);
            let reader_stream = ReaderStream::with_capacity(limited, STREAM_CHUNK_BYTES)
                .map(|res| res.map_err(|e| BlobStoreError::Io(format!("range stream error: {e}"))));
            let stream: ByteStream = Box::pin(BoundedChunkStream::new_range(
                Box::pin(reader_stream),
                0,
                Some(range_len),
                Arc::clone(&self.metrics),
            ));
            Ok(BlobStreamResponse {
                content_length: range_len,
                total_size: Some(total),
                content_type: None,
                etag: None,
                stream,
            })
        })
    }

    fn head_object<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<ObjectMetadata>, BlobStoreError>> {
        Box::pin(async move {
            let path = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_head();
            match tokio::fs::metadata(&path).await {
                Ok(meta) if meta.is_file() => Ok(Some(ObjectMetadata {
                    content_length: meta.len(),
                    content_type: None,
                    etag: None,
                    last_modified: format_modified(&meta),
                })),
                Ok(_) => Ok(None),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::Io(format!("failed to stat object: {e}")))
                }
            }
        })
    }

    fn delete_object<'a>(&'a self, key: &'a str) -> BoxFuture<'a, Result<(), BlobStoreError>> {
        Box::pin(async move {
            let path = match self.resolve_object_path(key) {
                Ok(p) => p,
                Err(err) => {
                    self.metrics.inc_error();
                    return Err(err);
                }
            };
            self.metrics.inc_delete();
            match tokio::fs::remove_file(&path).await {
                Ok(()) => {
                    // Best-effort cleanup of empty parent dirs strictly inside root_dir.
                    let mut cur = path.parent();
                    while let Some(dir) = cur {
                        if dir == self.root_dir || !dir.starts_with(&self.root_dir) {
                            break;
                        }
                        if tokio::fs::remove_dir(dir).await.is_err() {
                            break;
                        }
                        cur = dir.parent();
                    }
                    Ok(())
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::Io(format!("failed to delete object: {e}")))
                }
            }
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
            let root = self.root_dir.clone();
            let prefix_owned = prefix.to_owned();
            let listed = tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                walk_fs_objects(&root, &root, &prefix_owned, &mut out)?;
                out.sort_by(|a, b| a.key.cmp(&b.key));
                Ok::<Vec<ObjectInfo>, BlobStoreError>(out)
            })
            .await
            .map_err(|e| {
                self.metrics.inc_error();
                BlobStoreError::Io(format!("list_objects blocking task failed: {e}"))
            })?;
            if listed.is_err() {
                self.metrics.inc_error();
            }
            listed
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
            let dest = self.root_dir.join(INTERNAL_LIFECYCLE_FILE);
            if let Err(err) = self.atomic_write_bytes(&dest, xml.as_bytes()).await {
                self.metrics.inc_error();
                return Err(err);
            }
            Ok(())
        })
    }

    fn get_bucket_lifecycle<'a>(&'a self) -> BoxFuture<'a, Result<Option<String>, BlobStoreError>> {
        Box::pin(async move {
            self.metrics.inc_lifecycle();
            let path = self.root_dir.join(INTERNAL_LIFECYCLE_FILE);
            match tokio::fs::read_to_string(&path).await {
                Ok(xml) => Ok(Some(xml)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => {
                    self.metrics.inc_error();
                    Err(BlobStoreError::Io(format!(
                        "failed to read lifecycle XML: {e}"
                    )))
                }
            }
        })
    }
}
