//! Pure read-only verification test for canonical `RTRP` v1 golden vectors in `spec/rtrp-vectors/`.

use ratata_core::rtrp::{
    decode_chunk, decode_chunk_detailed, encode_chunk, parse_header, CaptureMode, Compression,
    RtrpChunk,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Manifest {
    spec_version: u8,
    protocol: String,
    valid: Vec<ValidVectorEntry>,
    invalid: Vec<InvalidVectorEntry>,
}

#[derive(Deserialize)]
struct ValidVectorEntry {
    name: String,
    file: String,
    expected_json: String,
    file_bytes: usize,
    file_sha256: String,
    uncompressed_len: u32,
    compressed_len: u32,
    uncompressed_payload_sha256: String,
    compression: Compression,
    capture_mode: CaptureMode,
    has_crc32: bool,
    deterministic_wire_bytes: bool,
}

#[derive(Deserialize)]
struct InvalidVectorEntry {
    name: String,
    file: String,
    file_bytes: usize,
    file_sha256: String,
    expected_error: String,
}

fn vectors_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../spec/rtrp-vectors")
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[test]
fn verify_all_canonical_rtrp_golden_vectors() {
    let dir = vectors_dir();
    let manifest_raw = fs::read_to_string(dir.join("manifest.json"))
        .expect("spec/rtrp-vectors/manifest.json must exist");
    let manifest: Manifest =
        serde_json::from_str(&manifest_raw).expect("manifest.json must parse cleanly");

    assert_eq!(manifest.spec_version, 1);
    assert_eq!(manifest.protocol, "RTRP");
    assert_eq!(manifest.valid.len(), 6);
    assert_eq!(manifest.invalid.len(), 14);

    let mut listed_files = BTreeSet::new();

    for entry in &manifest.valid {
        listed_files.insert(entry.file.clone());

        let wire = fs::read(dir.join(&entry.file))
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", entry.file));
        assert_eq!(
            wire.len(),
            entry.file_bytes,
            "size mismatch for {}",
            entry.name
        );
        assert_eq!(
            sha256_hex(&wire),
            entry.file_sha256,
            "file SHA-256 mismatch for {}",
            entry.name
        );

        let wh_only = parse_header(&wire)
            .unwrap_or_else(|e| panic!("parse_header failed for {}: {e}", entry.name));
        assert_eq!(wh_only.total_wire_len, wire.len());
        assert_eq!(wh_only.uncompressed_len, entry.uncompressed_len);
        assert_eq!(wh_only.compressed_len, entry.compressed_len);
        assert_eq!(wh_only.meta.compression, entry.compression);
        assert_eq!(wh_only.meta.capture_mode, entry.capture_mode);
        assert_eq!(wh_only.meta.has_crc32, entry.has_crc32);

        let (wh, decoded, raw_payload) = decode_chunk_detailed(&wire)
            .unwrap_or_else(|e| panic!("decode_chunk_detailed failed for {}: {e}", entry.name));
        assert_eq!(wh, wh_only);
        assert_eq!(raw_payload.len(), entry.uncompressed_len as usize);
        assert_eq!(
            sha256_hex(&raw_payload),
            entry.uncompressed_payload_sha256,
            "uncompressed payload SHA-256 mismatch for {}",
            entry.name
        );

        let expected_raw = fs::read_to_string(dir.join(&entry.expected_json))
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", entry.expected_json));
        let expected_chunk: RtrpChunk = serde_json::from_str(&expected_raw)
            .unwrap_or_else(|e| panic!("failed to parse {}: {e}", entry.expected_json));
        assert_eq!(decoded, expected_chunk, "AST mismatch for {}", entry.name);

        let reencoded = encode_chunk(&decoded)
            .unwrap_or_else(|e| panic!("re-encode failed for {}: {e}", entry.name));
        if entry.deterministic_wire_bytes {
            assert_eq!(
                reencoded, wire,
                "deterministic wire bytes mismatch for {}",
                entry.name
            );
        }
        let redecoded = decode_chunk(&reencoded)
            .unwrap_or_else(|e| panic!("re-decode failed for {}: {e}", entry.name));
        assert_eq!(redecoded, expected_chunk);
    }

    for entry in &manifest.invalid {
        listed_files.insert(entry.file.clone());

        let wire = fs::read(dir.join(&entry.file))
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", entry.file));
        assert_eq!(
            wire.len(),
            entry.file_bytes,
            "size mismatch for {}",
            entry.name
        );
        assert_eq!(
            sha256_hex(&wire),
            entry.file_sha256,
            "file SHA-256 mismatch for {}",
            entry.name
        );

        let err = decode_chunk(&wire)
            .expect_err(&format!("invalid vector {} must fail decoding", entry.name));
        assert_eq!(
            err.code(),
            entry.expected_error,
            "error code mismatch for {}: got {}, expected {}",
            entry.name,
            err.code(),
            entry.expected_error
        );
    }

    // Ensure zero unlisted orphan .rtrp files exist in spec/rtrp-vectors/ or invalid/
    let mut disk_rtrp = BTreeSet::new();
    for entry in fs::read_dir(&dir).expect("read spec/rtrp-vectors") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) == Some("rtrp") {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            disk_rtrp.insert(name);
        }
    }
    for entry in fs::read_dir(dir.join("invalid")).expect("read spec/rtrp-vectors/invalid") {
        let path = entry.expect("dir entry").path();
        if path.extension().and_then(|s| s.to_str()) == Some("rtrp") {
            let name = format!("invalid/{}", path.file_name().unwrap().to_string_lossy());
            disk_rtrp.insert(name);
        }
    }

    assert_eq!(
        disk_rtrp, listed_files,
        "orphan or missing .rtrp golden vector files detected"
    );
}
