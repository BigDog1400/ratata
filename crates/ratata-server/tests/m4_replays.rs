//! Feature #16 End-to-End Integration Tests:
//! - `POST /api/v1/replay/ingest` auth isolation, Content-Type enforcement, valid Web & Mobile RTRP,
//!   idempotency dedup, CRC-32 flip, privacy violation (`masked + text`), `WIN_FLAG_SECURE` with
//!   nodes, oversized header -> `413`, and deceptive zip-bomb streaming overflow -> `413`.
//! - Staging ceiling saturation -> `429 Too Many Requests` + `Retry-After: 5` + compaction recovery.
//! - `> 8 MiB` threshold-triggered `.rpack` compaction against live local HTTP S3 mock (verifying
//!   1-2 PUTs, valid `RPAK`/`KAPR` index via `ratata_core::rpack::read_index`, startup 7-day
//!   Lifecycle XML, and resilient startup + background retry on transient S3 lifecycle 503).
//! - Admin Replay routes (`/replays`, `/meta`, `/stream`, `/events`): RFC 9110 `200`/`206`/`416`
//!   seamlessly merging `.rpack` + live NVMe staging, coalesced S3 Range-GETs, M2 Advisory #2
//!   (no double-compression, `Accept-Ranges` & `Content-Length` preserved under `Accept-Encoding: gzip, br`),
//!   and chronological `$session_id` event sync across `$identify` merges.

mod common;

use common::s3_mock::{MockS3Server, MOCK_S3_ACCESS_KEY, MOCK_S3_REGION, MOCK_S3_SECRET_KEY};
use common::{bootstrap_project_and_keys, TestServer};
use flate2::write::GzEncoder;
use flate2::Compression as FlateCompression;
use ratata_core::rpack::read_index;
use ratata_core::rtrp::{
    decode_stream, encode_chunk, encode_uvarint, CaptureMode, Compression, MaskReason, NodeKind,
    Orientation, Platform, RecordPayload, RtrpChunk, RtrpChunkHeader, RtrpPayload, RtrpRecord,
    WindowSnapshot, WireframeNode, NODE_FLAG_HAS_TEXT, NODE_FLAG_MASKED, NODE_FLAG_VISIBLE,
    RECORD_KEYFRAME, RTRP_MAGIC, RTRP_VERSION, WIN_FLAG_SECURE,
};
use ratata_server::RTRP_CONTENT_TYPE;
use reqwest::{header, Client};
use serde_json::{json, Value};
use std::io::Write;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use uuid::Uuid;

fn make_web_chunk(
    session_id: [u8; 16],
    window_id: [u8; 16],
    chunk_seq: u32,
    base_ts_ms: u64,
    compression: Compression,
    lines: Vec<String>,
) -> Vec<u8> {
    let chunk = RtrpChunk {
        header: RtrpChunkHeader {
            compression,
            capture_mode: CaptureMode::WebRrwebNdjson,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: chunk_seq == 0,
            session_id,
            window_id,
            chunk_seq,
            base_ts_ms,
            end_ts_ms: base_ts_ms + 1_000,
            platform: Platform::Web,
            viewport_w: 1440,
            viewport_h: 900,
            density_x100: 200,
            orientation: Orientation::LandscapeLeft,
            sdk_ver: "web-0.1.0".to_owned(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::WebRrwebNdjson(lines),
    };
    encode_chunk(&chunk).expect("encode web RTRP chunk")
}

fn make_mobile_chunk(
    session_id: [u8; 16],
    window_id: [u8; 16],
    chunk_seq: u32,
    base_ts_ms: u64,
) -> Vec<u8> {
    let chunk = RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::Zstd,
            capture_mode: CaptureMode::MobileWireframe,
            has_crc32: true,
            is_final: false,
            has_full_snapshot: true,
            session_id,
            window_id,
            chunk_seq,
            base_ts_ms,
            end_ts_ms: base_ts_ms + 500,
            platform: Platform::Android,
            viewport_w: 360,
            viewport_h: 800,
            density_x100: 300,
            orientation: Orientation::Portrait,
            sdk_ver: "rn-0.1.0".to_owned(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::Mobile(vec![RtrpRecord {
            delta_ts_ms: 0,
            payload: RecordPayload::Keyframe {
                windows: vec![WindowSnapshot {
                    win_id: 1,
                    win_flags: 0,
                    x: 0,
                    y: 0,
                    w: 360,
                    h: 800,
                    dim_alpha: 0,
                    nodes: vec![WireframeNode {
                        node_id: 1,
                        parent_id: 0,
                        kind: NodeKind::Input,
                        visible: true,
                        masked: true,
                        clipped: false,
                        clickable: true,
                        focused: false,
                        checked: false,
                        disabled: false,
                        x: 16,
                        y: 120,
                        w: 328,
                        h: 48,
                        bg_rgba: None,
                        fg_rgba: None,
                        border: None,
                        radius_dp: None,
                        opacity: None,
                        text: None,
                        scroll: None,
                        test_id_sid: None,
                        mask_reason: Some(MaskReason::PasswordInput),
                    }],
                }],
            },
        }]),
    };
    encode_chunk(&chunk).expect("encode mobile RTRP chunk")
}

/// Builds a raw RTRP v1 wire frame with exact CRC-32 trailer over custom header fields & payload,
/// enabling adversarial test crafting (deceptive zip-bombs, privacy violations, `WIN_FLAG_SECURE`).
#[allow(clippy::too_many_arguments)]
fn build_raw_rtrp_frame(
    compression: Compression,
    capture_mode: CaptureMode,
    platform: Platform,
    session_id: [u8; 16],
    window_id: [u8; 16],
    chunk_seq: u32,
    uncompressed_len: u32,
    compressed_len_override: Option<u32>,
    payload: &[u8],
) -> Vec<u8> {
    let sdk_ver = b"test-0.1";
    let header_len: u16 = (69 + sdk_ver.len()) as u16;
    let flags: u8 =
        (compression.to_u8() & 0x03) | ((capture_mode.to_u8() & 0x03) << 2) | 0x10 | 0x40;

    let mut frame = Vec::new();
    frame.extend_from_slice(&RTRP_MAGIC);
    frame.push(RTRP_VERSION);
    frame.push(flags);
    frame.extend_from_slice(&header_len.to_le_bytes());
    frame.extend_from_slice(&session_id);
    frame.extend_from_slice(&window_id);
    frame.extend_from_slice(&chunk_seq.to_le_bytes());
    frame.extend_from_slice(&1_700_000_000_000u64.to_le_bytes());
    frame.extend_from_slice(&1_700_000_001_000u64.to_le_bytes());
    frame.push(platform.to_u8());
    frame.extend_from_slice(&360u16.to_le_bytes());
    frame.extend_from_slice(&800u16.to_le_bytes());
    frame.extend_from_slice(&200u16.to_le_bytes());
    frame.push(Orientation::Portrait.to_u8());
    frame.push(sdk_ver.len() as u8);
    frame.extend_from_slice(sdk_ver);
    frame.extend_from_slice(&uncompressed_len.to_le_bytes());
    frame.extend_from_slice(
        &compressed_len_override
            .unwrap_or(payload.len() as u32)
            .to_le_bytes(),
    );
    frame.extend_from_slice(payload);
    let crc = crc32fast::hash(&frame);
    frame.extend_from_slice(&crc.to_le_bytes());
    frame
}

fn encode_bad_mobile_keyframe_payload(
    win_flags: u8,
    node_flags: u16,
    include_text: bool,
) -> Vec<u8> {
    // Encode single Keyframe record body: win_count=1, window(1 node).
    let mut body = Vec::new();
    encode_uvarint(1, &mut body); // win_count
    encode_uvarint(1, &mut body); // win_id
    body.push(win_flags);
    body.push(0); // x zigzag(0)
    body.push(0); // y zigzag(0)
    encode_uvarint(360, &mut body); // w
    encode_uvarint(800, &mut body); // h
    body.push(0); // dim_alpha
    encode_uvarint(1, &mut body); // node_count = 1
                                  // Single WireframeNode:
    encode_uvarint(1, &mut body); // node_id
    encode_uvarint(0, &mut body); // parent_id
    body.push(NodeKind::Input.to_u8());
    body.extend_from_slice(&node_flags.to_le_bytes());
    body.push(0); // x
    body.push(0); // y
    encode_uvarint(100, &mut body); // w
    encode_uvarint(40, &mut body); // h
    if include_text {
        encode_uvarint(0, &mut body); // text_sid
        body.push(14); // font_sp
        body.push(0); // style
    }

    let mut rec = Vec::new();
    rec.push(RECORD_KEYFRAME);
    encode_uvarint(0, &mut rec); // delta_ts_ms
    encode_uvarint(body.len() as u64, &mut rec);
    rec.extend_from_slice(&body);
    rec
}

#[tokio::test]
async fn replay_ingest_validation_privacy_zip_bomb_auth_and_idempotency() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    let sid_web = *Uuid::now_v7().as_bytes();
    let wid_web = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    let web_chunk = make_web_chunk(
        sid_web,
        wid_web,
        0,
        now_ms,
        Compression::Gzip,
        vec![r#"{"type":2,"timestamp":1700000000000,"data":{"node":{}}}"#.to_owned()],
    );

    // 1. Auth isolation on POST /api/v1/replay/ingest
    let unauth = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(web_chunk.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    for bad_key in [&env.admin_key, &env.mcp_key] {
        let forbidden = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", bad_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(web_chunk.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), 403);
    }

    // Wrong Content-Type -> 415
    let bad_ct = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .body(web_chunk.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_ct.status(), 415);

    // 2. Valid Web chunk via X-Ratata-Api-Key -> 202 Accepted (deduplicated: false)
    let ok_web = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .header("idempotency-key", "idem-web-0")
        .body(web_chunk.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_web.status(), 202);
    let ok_web_json: Value = ok_web.json().await.unwrap();
    assert_eq!(ok_web_json["chunk_seq"], 0);
    assert_eq!(ok_web_json["deduplicated"], false);

    // 3. Idempotent duplicate retry via Bearer transport -> 202 Accepted (deduplicated: true)
    let dup_web = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.public_key))
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .body(web_chunk.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(dup_web.status(), 202);
    let dup_web_json: Value = dup_web.json().await.unwrap();
    assert_eq!(dup_web_json["deduplicated"], true);

    // 4. Valid Mobile chunk via ?api_key= transport -> 202 Accepted
    let sid_mob = *Uuid::now_v7().as_bytes();
    let wid_mob = *Uuid::now_v7().as_bytes();
    let mob_chunk = make_mobile_chunk(sid_mob, wid_mob, 0, now_ms);
    let ok_mob = srv
        .client
        .post(srv.url(&format!("/api/v1/replay/ingest?api_key={}", env.public_key)))
        .body(mob_chunk)
        .send()
        .await
        .unwrap();
    assert_eq!(ok_mob.status(), 202);
    let ok_mob_json: Value = ok_mob.json().await.unwrap();
    assert_eq!(ok_mob_json["deduplicated"], false);

    // 5. Invalid magic -> 400 (invalid_magic)
    let bad_magic = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(b"NOPE1234567890".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_magic.status(), 400);
    let bm_json: Value = bad_magic.json().await.unwrap();
    assert_eq!(bm_json["code"], "invalid_magic");

    // 6. CRC-32 bit flip -> 400 (crc_mismatch)
    let mut flipped = web_chunk.clone();
    let last_idx = flipped.len() - 1;
    flipped[last_idx] ^= 0x01;
    let crc_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(flipped)
        .send()
        .await
        .unwrap();
    assert_eq!(crc_resp.status(), 400);
    let crc_json: Value = crc_resp.json().await.unwrap();
    assert_eq!(crc_json["code"], "crc_mismatch");

    // 7. Privacy violation: WireframeNode masked=1 WITH has_text=1 -> 400 (privacy_violation)
    let priv_payload = encode_bad_mobile_keyframe_payload(
        0,
        NODE_FLAG_VISIBLE | NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT,
        true,
    );
    let priv_frame = build_raw_rtrp_frame(
        Compression::None,
        CaptureMode::MobileWireframe,
        Platform::Android,
        *Uuid::now_v7().as_bytes(),
        [0u8; 16],
        0,
        priv_payload.len() as u32,
        None,
        &priv_payload,
    );
    let priv_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(priv_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(priv_resp.status(), 400);
    let priv_json: Value = priv_resp.json().await.unwrap();
    assert_eq!(priv_json["code"], "privacy_violation");

    // 8. WIN_FLAG_SECURE window with non-empty nodes -> 400 (privacy_violation)
    let secure_payload =
        encode_bad_mobile_keyframe_payload(WIN_FLAG_SECURE, NODE_FLAG_VISIBLE, false);
    let secure_frame = build_raw_rtrp_frame(
        Compression::None,
        CaptureMode::MobileWireframe,
        Platform::Ios,
        *Uuid::now_v7().as_bytes(),
        [0u8; 16],
        0,
        secure_payload.len() as u32,
        None,
        &secure_payload,
    );
    let secure_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(secure_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(secure_resp.status(), 400);
    let secure_json: Value = secure_resp.json().await.unwrap();
    assert_eq!(secure_json["code"], "privacy_violation");

    // 9. Oversized compressed_len header (> 524,288) -> 413 (compressed_too_large)
    let oversized_frame = build_raw_rtrp_frame(
        Compression::Zstd,
        CaptureMode::WebRrwebNdjson,
        Platform::Web,
        *Uuid::now_v7().as_bytes(),
        [0u8; 16],
        0,
        1_000_000,
        Some(524_289),
        &[0u8; 32],
    );
    let over_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(oversized_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(over_resp.status(), 413);
    let over_json: Value = over_resp.json().await.unwrap();
    assert_eq!(over_json["code"], "compressed_too_large");

    // 10. Deceptive zip-bomb: header claims uncompressed_len = 512, valid CRC-32, but gzip stream
    //     actually expands to 8,192 bytes -> caught by decode_chunk_detailed -> 413 (decompressed_overflow)!
    let mut gz = GzEncoder::new(Vec::new(), FlateCompression::best());
    gz.write_all(&vec![b'A'; 8_192]).unwrap();
    let bomb_compressed = gz.finish().unwrap();
    let bomb_frame = build_raw_rtrp_frame(
        Compression::Gzip,
        CaptureMode::WebRrwebNdjson,
        Platform::Web,
        *Uuid::now_v7().as_bytes(),
        [0u8; 16],
        0,
        512, // deceptive lie!
        None,
        &bomb_compressed,
    );
    let bomb_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(bomb_frame)
        .send()
        .await
        .unwrap();
    assert_eq!(bomb_resp.status(), 413);
    let bomb_json: Value = bomb_resp.json().await.unwrap();
    assert_eq!(bomb_json["code"], "decompressed_overflow");

    // Verify chunk_count on web session is strictly 1 (duplicate did not double-count!).
    let meta_resp = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{}/meta",
            env.project_id,
            Uuid::from_bytes(sid_web)
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(meta_resp.status(), 200);
    let meta_json: Value = meta_resp.json().await.unwrap();
    assert_eq!(meta_json["chunk_count"], 1);

    srv.shutdown().await;
}

#[tokio::test]
async fn replay_staging_saturation_returns_429_and_recovers_after_compaction() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.replay.staging_max_bytes = 512; // tiny staging ceiling
        cfg.enable_background_tasks = false;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    let chunk0 = make_web_chunk(
        sid,
        wid,
        0,
        now_ms,
        Compression::None,
        vec![format!(r#"{{"type":2,"pad":"{}"}}"#, "x".repeat(220))],
    );
    let chunk1 = make_web_chunk(
        sid,
        wid,
        1,
        now_ms + 1_000,
        Compression::None,
        vec![format!(r#"{{"type":3,"pad":"{}"}}"#, "y".repeat(220))],
    );
    assert!(chunk0.len() < 512 && chunk0.len() + chunk1.len() > 512);

    let r0 = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(chunk0)
        .send()
        .await
        .unwrap();
    assert_eq!(r0.status(), 202);

    let r1 = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(chunk1.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 429);
    assert_eq!(
        r1.headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()),
        Some("5")
    );

    // Compact staged chunk -> staging frees up -> chunk1 now succeeds with 202!
    let report = srv.state.replay_pipeline.flush_now().await.unwrap();
    assert_eq!(report.packs_uploaded, 1);
    assert_eq!(report.segments_compacted, 1);
    assert_eq!(srv.state.replay_pipeline.staged_bytes(), 0);

    let r1_retry = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(chunk1)
        .send()
        .await
        .unwrap();
    assert_eq!(r1_retry.status(), 202);

    srv.shutdown().await;
}

#[tokio::test]
async fn replay_8mib_auto_compaction_lifecycle_range_proxy_no_double_compress_and_events_sync() {
    let mock_s3 = MockS3Server::start().await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    let srv = TestServer::start_with_config(move |cfg| {
        cfg.enable_background_tasks = true;
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.replay.flush_interval = Duration::from_secs(300); // 5 min timer (proves 8 MiB threshold wakes compactor!)
        cfg.replay.flush_bytes = 8 * 1024 * 1024;
        cfg.replay.ttl_days = 7;
        cfg.backup_interval = None;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. Startup eagerly applied 7-day S3 Lifecycle XML for `replays/`!
    let lifecycle_xml = mock_s3
        .lifecycle_xml()
        .expect("startup must apply S3 lifecycle XML eagerly");
    assert!(lifecycle_xml.contains("<Prefix>replays/</Prefix>"));
    assert!(lifecycle_xml.contains("<Days>7</Days>"));
    assert!(lifecycle_xml.contains("<Status>Enabled</Status>"));

    // 2. Ingest > 8 MiB of valid RTRP chunks (20 chunks × ~440 KiB uncompressed = ~8.8 MiB)
    //    across 2 sessions so threshold Notify triggers automatic `.rpack` compaction!
    let sid1 = *Uuid::now_v7().as_bytes();
    let wid1 = *Uuid::now_v7().as_bytes();
    let sid2 = *Uuid::now_v7().as_bytes();
    let wid2 = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    // Build a deterministic 440 KiB JSON line (stored with Compression::None so raw wire is ~440 KiB).
    let big_pad = "a".repeat(440 * 1024);
    for seq in 0..10u32 {
        let c1 = make_web_chunk(
            sid1,
            wid1,
            seq,
            now_ms + u64::from(seq) * 1_000,
            Compression::None,
            vec![format!(r#"{{"type":3,"seq":{seq},"pad":"{big_pad}"}}"#)],
        );
        let r1 = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(c1)
            .send()
            .await
            .unwrap();
        assert_eq!(r1.status(), 202);

        let c2 = make_web_chunk(
            sid2,
            wid2,
            seq,
            now_ms + u64::from(seq) * 1_000,
            Compression::None,
            vec![format!(
                r#"{{"type":3,"s":2,"seq":{seq},"pad":"{big_pad}"}}"#
            )],
        );
        let r2 = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(c2)
            .send()
            .await
            .unwrap();
        assert_eq!(r2.status(), 202);
    }

    // Wait up to 10s for threshold-triggered compaction (NOT 300s timer!) to upload .rpack!
    let deadline = Instant::now() + Duration::from_secs(10);
    while mock_s3.state.put_count.load(Ordering::Relaxed) == 0 {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for > 8 MiB threshold-triggered .rpack compaction"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Wait briefly for SQLite commit & unlinks to settle.
    while srv.state.replay_pipeline.staged_bytes() > 2 * 1024 * 1024 {
        assert!(Instant::now() < deadline);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let put_keys = mock_s3.put_keys();
    assert!(
        (1..=3).contains(&put_keys.len()),
        "expected 1..=3 batched .rpack PUTs for >8 MiB burst, got {}: {put_keys:?}",
        put_keys.len()
    );
    for key in &put_keys {
        assert!(key.starts_with(&format!("replays/{}/", env.project_id)));
        assert!(key.ends_with(".rpack"));
        let pack_bytes = mock_s3
            .get_object_bytes(key)
            .expect("pack stored in mock S3");
        let manifest = read_index(&pack_bytes).expect("valid RPAK/KAPR .rpack container");
        assert!(!manifest.entries.is_empty());
    }

    // Flush any remaining trailing chunk(s) so all 10 chunks of sid1 are compacted, then add
    // chunk seq=10 that stays live in NVMe staging!
    srv.state.replay_pipeline.flush_now().await.unwrap();
    let live_chunk = make_web_chunk(
        sid1,
        wid1,
        10,
        now_ms + 10_000,
        Compression::Zstd,
        vec![r#"{"type":3,"live_staged":true,"seq":10}"#.to_owned()],
    );
    let live_resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(live_chunk)
        .send()
        .await
        .unwrap();
    assert_eq!(live_resp.status(), 202);

    // 3. Admin Replay auth isolation: rat_pk_* and rat_mcp_* MUST get 403!
    let sid1_str = Uuid::from_bytes(sid1).hyphenated().to_string();
    for bad_key in [&env.public_key, &env.mcp_key] {
        let r = srv
            .client
            .get(srv.url(&format!("/api/admin/projects/{}/replays", env.project_id)))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);
    }

    // 4. GET /replays list + cursor pagination
    let list_p1: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays?platform=web&limit=1",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_p1["items"].as_array().unwrap().len(), 1);
    assert_eq!(list_p1["has_more"], true);
    let next_cursor = list_p1["next_cursor"].as_str().unwrap();

    let list_p2: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays?platform=web&limit=10&cursor={next_cursor}",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_p2["items"].as_array().unwrap().len(), 1);
    assert_eq!(list_p2["has_more"], false);

    // 5. GET /meta shows BOTH compacted `.rpack` segments AND live `staging` segment!
    let meta: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/meta",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let segs = meta["segments"].as_array().unwrap();
    assert_eq!(segs.len(), 11);
    assert_eq!(segs[0]["storage"], "rpack");
    assert_eq!(segs[10]["storage"], "staging");
    let stream_total = meta["stream_total_bytes"].as_u64().unwrap();
    assert!(stream_total > 0);

    // 6. GET /stream with raw client sending `Accept-Encoding: gzip, br` (M2 Advisory #2 check!)
    let raw_client = Client::builder()
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .unwrap();

    let range_gets_before = mock_s3.state.range_get_count.load(Ordering::Relaxed);
    let full_resp = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::ACCEPT_ENCODING, "gzip, br")
        .send()
        .await
        .unwrap();
    assert_eq!(full_resp.status(), 200);
    assert!(
        full_resp.headers().get(header::CONTENT_ENCODING).is_none(),
        "M2 Advisory #2: replay stream MUST NOT be double-compressed!"
    );
    assert_eq!(
        full_resp
            .headers()
            .get(header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        full_resp
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()),
        Some(stream_total.to_string().as_str())
    );
    assert_eq!(
        full_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some(RTRP_CONTENT_TYPE)
    );
    let full_bytes = full_resp.bytes().await.unwrap();
    assert_eq!(full_bytes.len() as u64, stream_total);

    // Verify S3 coalesced adjacent `.rpack` segments into strictly fewer Range-GETs than 10 segments!
    let range_gets_used = mock_s3.state.range_get_count.load(Ordering::Relaxed) - range_gets_before;
    assert!(
        (1..=3).contains(&range_gets_used),
        "expected coalesced S3 Range-GETs (1..=3), got {range_gets_used}"
    );

    // Decode entire merged `.rpack` + `staging` stream into all 11 valid RTRP chunks!
    let decoded = decode_stream(&full_bytes).expect("merged stream must decode cleanly via RTRP");
    assert_eq!(decoded.len(), 11);
    for (idx, chunk) in decoded.iter().enumerate() {
        assert_eq!(chunk.header.chunk_seq, idx as u32);
    }

    // 7. 206 Partial Content across `.rpack` -> live `staging` boundary!
    let last_seg_offset = segs[10]["stream_offset"].as_u64().unwrap();
    let cross_start = last_seg_offset.saturating_sub(32);
    let cross_end = (last_seg_offset + 31).min(stream_total - 1);
    let partial_resp = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::ACCEPT_ENCODING, "gzip, br")
        .header(header::RANGE, format!("bytes={cross_start}-{cross_end}"))
        .send()
        .await
        .unwrap();
    assert_eq!(partial_resp.status(), 206);
    assert!(partial_resp
        .headers()
        .get(header::CONTENT_ENCODING)
        .is_none());
    assert_eq!(
        partial_resp
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes {cross_start}-{cross_end}/{stream_total}").as_str())
    );
    let partial_bytes = partial_resp.bytes().await.unwrap();
    assert_eq!(
        partial_bytes.as_ref(),
        &full_bytes[(cross_start as usize)..=(cross_end as usize)]
    );

    // Suffix range `bytes=-48`
    let suffix_resp = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, "bytes=-48")
        .send()
        .await
        .unwrap();
    assert_eq!(suffix_resp.status(), 206);
    let suffix_bytes = suffix_resp.bytes().await.unwrap();
    assert_eq!(
        suffix_bytes.as_ref(),
        &full_bytes[(full_bytes.len() - 48)..]
    );

    // 8. 416 Range Not Satisfiable with mandatory `Content-Range: bytes */{total}` + `Accept-Ranges: bytes`
    let bad_range = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, format!("bytes={stream_total}-"))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_range.status(), 416);
    assert_eq!(
        bad_range
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok()),
        Some(format!("bytes */{stream_total}").as_str())
    );
    assert_eq!(
        bad_range
            .headers()
            .get(header::ACCEPT_RANGES)
            .and_then(|v| v.to_str().ok()),
        Some("bytes")
    );

    // 9. GET /events chronological sync across `$identify` person merge!
    let t0 = chrono::Utc::now() - chrono::Duration::seconds(10);
    let t1 = t0 + chrono::Duration::seconds(2);
    let t2 = t0 + chrono::Duration::seconds(5);
    let batch_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "batch": [
                {
                    "event": "replay_step_2",
                    "distinct_id": "user_identified_1",
                    "timestamp": t2.to_rfc3339(),
                    "properties": { "$session_id": sid1_str }
                },
                {
                    "event": "$identify",
                    "distinct_id": "user_identified_1",
                    "timestamp": t1.to_rfc3339(),
                    "properties": {
                        "$anon_distinct_id": "anon_pre_merge",
                        "$session_id": sid1_str
                    }
                },
                {
                    "event": "replay_step_0",
                    "distinct_id": "anon_pre_merge",
                    "timestamp": t0.to_rfc3339(),
                    "properties": { "$session_id": sid1_str }
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(batch_resp.status(), 202);

    let ev_resp = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid1_str}/events",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(ev_resp.status(), 200);
    let ev_json: Value = ev_resp.json().await.unwrap();
    assert_eq!(ev_json["session_id"], sid1_str);
    let events = ev_json["events"].as_array().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["event"], "replay_step_0");
    assert_eq!(events[1]["event"], "$identify");
    assert_eq!(events[2]["event"], "replay_step_2");

    srv.shutdown().await;
}

#[tokio::test]
async fn startup_survives_transient_s3_lifecycle_failure_and_retries_in_background() {
    // First PUT ?lifecycle returns 503; second succeeds (after 2s background retry).
    let mock_s3 = MockS3Server::start_with_lifecycle_failures(1).await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    let srv = TestServer::start_with_config(move |cfg| {
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.replay.ttl_days = 7;
    })
    .await;

    // Server booted cleanly despite transient 503 on startup lifecycle PUT!
    let hz = srv.client.get(srv.url("/healthz")).send().await.unwrap();
    assert_eq!(hz.status(), 200);

    // Wait up to 6s for background retry (first retry at 2s) to succeed.
    let deadline = Instant::now() + Duration::from_secs(6);
    while mock_s3.lifecycle_xml().is_none() {
        assert!(
            Instant::now() < deadline,
            "background S3 lifecycle retry did not succeed within 6s"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let xml = mock_s3.lifecycle_xml().unwrap();
    assert!(xml.contains("<Prefix>replays/</Prefix>"));
    assert!(xml.contains("<Days>7</Days>"));

    srv.shutdown().await;
}

#[tokio::test]
async fn replay_ingest_cancellation_never_exceeds_staging_ceiling_or_drifts_accounting() {
    let mock_s3 = MockS3Server::start().await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    let hard_cap: usize = 64 * 1024; // 64 KiB strict ceiling
    let srv = TestServer::start_with_config(move |cfg| {
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.replay.staging_max_bytes = hard_cap;
        cfg.replay.flush_bytes = hard_cap;
        cfg.replay.flush_interval = Duration::from_secs(3600);
        cfg.enable_background_tasks = false;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    // Craft unique ~18 KiB incompressible chunks so at most 3 fit inside the 64 KiB cap.
    let make_incompressible_chunk = |seq: u32| -> Vec<u8> {
        let mut s = String::with_capacity(18_000);
        let mut x: u64 = 0x9e37_79b9_7f4a_7c15 ^ u64::from(seq).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        for _ in 0..9_000 {
            x ^= x >> 12;
            x ^= x << 25;
            x ^= x >> 27;
            let b = (x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 56) as u8;
            let hi = b"0123456789abcdef"[(b >> 4) as usize] as char;
            let lo = b"0123456789abcdef"[(b & 0x0f) as usize] as char;
            s.push(hi);
            s.push(lo);
        }
        make_web_chunk(
            sid,
            wid,
            seq,
            now_ms + u64::from(seq) * 100,
            Compression::Zstd,
            vec![format!(r#"{{"type":3,"seq":{seq},"d":"{s}"}}"#)],
        )
    };

    // Send 8 waves × 4 concurrent requests where clients abruptly cancel/abort mid-flight
    // across staggered microsecond delays to hammer the `spawn_blocking` staging commit window.
    let mut next_seq: u32 = 0;
    for wave in 0..8u32 {
        let mut handles = Vec::with_capacity(4);
        for lane in 0..4u32 {
            let seq = next_seq;
            next_seq += 1;
            let body = make_incompressible_chunk(seq);
            let url = srv.url("/api/v1/replay/ingest");
            let pk = env.public_key.clone();
            let client = srv.client.clone();
            let delay_us = u64::from(lane) * 250 + u64::from(wave % 3) * 150;
            handles.push(tokio::spawn(async move {
                let req_task = tokio::spawn(async move {
                    let _ = client
                        .post(url)
                        .header("x-ratata-api-key", pk)
                        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
                        .body(body)
                        .send()
                        .await;
                });
                if delay_us > 0 {
                    tokio::time::sleep(Duration::from_micros(delay_us)).await;
                } else {
                    tokio::task::yield_now().await;
                }
                req_task.abort();
                let _ = req_task.await;
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    // Also blast raw TCP connections that transmit the full HTTP POST body and immediately drop.
    let srv_host_port = srv.base_url.trim_start_matches("http://");
    for _ in 0..12 {
        let seq = next_seq;
        next_seq += 1;
        let body = make_incompressible_chunk(seq);
        if let Ok(mut stream) = tokio::net::TcpStream::connect(srv_host_port).await {
            use tokio::io::AsyncWriteExt;
            let req = format!(
                "POST /api/v1/replay/ingest HTTP/1.1\r\n\
                 Host: 127.0.0.1\r\n\
                 X-Ratata-Api-Key: {}\r\n\
                 Content-Type: {}\r\n\
                 Content-Length: {}\r\n\
                 Connection: close\r\n\r\n",
                env.public_key,
                RTRP_CONTENT_TYPE,
                body.len()
            );
            let _ = stream.write_all(req.as_bytes()).await;
            let _ = stream.write_all(&body).await;
            let _ = stream.flush().await;
            tokio::time::sleep(Duration::from_micros(400)).await;
            drop(stream);
        }
    }

    // Allow any already-running `spawn_blocking` staging commits to settle cleanly.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let actual_disk = ratata_mcp::dir_size_bytes(srv.state.replay_pipeline.staging_dir());
    let tracked = srv.state.replay_pipeline.staged_bytes();
    assert!(
        actual_disk <= hard_cap as u64,
        "NVMe staging disk ({actual_disk} B) MUST NEVER exceed hard cap ({hard_cap} B) under cancellation"
    );
    assert_eq!(
        tracked, actual_disk,
        "tracked staged_bytes ({tracked}) MUST stay strictly reconciled with NVMe disk ({actual_disk})"
    );

    // Fill any remaining headroom with normal requests until 429 Too Many Requests triggers.
    let mut saw_429 = false;
    for _ in 0..8 {
        let seq = next_seq;
        next_seq += 1;
        let body = make_incompressible_chunk(seq);
        let resp = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(body)
            .send()
            .await
            .unwrap();
        if resp.status() == 429 {
            saw_429 = true;
            assert_eq!(
                resp.headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok()),
                Some("5")
            );
            break;
        }
        assert_eq!(resp.status(), 202);
    }
    assert!(
        saw_429,
        "expected hard staging ceiling to enforce 429 Too Many Requests"
    );

    let capped_disk = ratata_mcp::dir_size_bytes(srv.state.replay_pipeline.staging_dir());
    assert!(capped_disk <= hard_cap as u64);
    assert_eq!(srv.state.replay_pipeline.staged_bytes(), capped_disk);

    // Compaction MUST reclaim all staged files and bring both disk and counter back to 0.
    srv.state.replay_pipeline.flush_now().await.unwrap();
    assert_eq!(srv.state.replay_pipeline.staged_bytes(), 0);
    assert_eq!(
        ratata_mcp::dir_size_bytes(srv.state.replay_pipeline.staging_dir()),
        0
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn replay_compaction_strict_lt_preserves_equal_length_non_zstd_chunk_wire_bytes() {
    let mock_s3 = MockS3Server::start().await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    let srv = TestServer::start_with_config(move |cfg| {
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.replay.flush_interval = Duration::from_secs(3600);
        cfg.enable_background_tasks = false;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    // Deterministically construct a valid `Compression::None` RTRP chunk whose Zstd-transcoded
    // wire length equals its raw length (`z.len() == raw.len()`).
    let mut equal_len_chunk: Option<Vec<u8>> = None;
    'search: for rep in 1..=64usize {
        for tail in 0..=64usize {
            let suffix: String = (0..tail).map(|i| (b'a' + (i % 26) as u8) as char).collect();
            let line = format!(
                r#"{{"type":3,"data":{{"a":"{}","b":"{}"}}}}"#,
                "x".repeat(rep),
                suffix
            );
            let candidate = make_web_chunk(sid, wid, 0, now_ms, Compression::None, vec![line]);
            if let Ok(transcoded) =
                ratata_core::rtrp::transcode_compression(&candidate, Compression::Zstd)
            {
                if transcoded.len() == candidate.len() {
                    equal_len_chunk = Some(candidate);
                    break 'search;
                }
            }
        }
    }
    let raw_eq = equal_len_chunk.expect("must find a valid RTRP chunk with zstd_len == raw_len");
    assert_eq!(raw_eq[5] & 0x03, Compression::None.to_u8());

    // 1. Ingest the equal-length `Compression::None` chunk.
    let resp = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(raw_eq.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 202);

    let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
    let raw_client = Client::builder()
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .unwrap();

    // 2. Read prefix [0..50) while staged.
    let prefix_resp = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, "bytes=0-49")
        .send()
        .await
        .unwrap();
    assert_eq!(prefix_resp.status(), 206);
    let prefix_bytes = prefix_resp.bytes().await.unwrap();
    assert_eq!(prefix_bytes.len(), 50);
    assert_eq!(prefix_bytes[5] & 0x03, Compression::None.to_u8());

    // 3. Compact to `.rpack` — strict `<` MUST NOT transcode equal-length chunks!
    let report = srv.state.replay_pipeline.flush_now().await.unwrap();
    assert_eq!(report.packs_uploaded, 1);
    assert_eq!(report.segments_compacted, 1);

    // 4. Read suffix [50..) AFTER compaction and stitch with pre-compaction prefix.
    let suffix_resp = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, "bytes=50-")
        .send()
        .await
        .unwrap();
    assert_eq!(suffix_resp.status(), 206);
    let suffix_bytes = suffix_resp.bytes().await.unwrap();

    let mut stitched = Vec::with_capacity(raw_eq.len());
    stitched.extend_from_slice(&prefix_bytes);
    stitched.extend_from_slice(&suffix_bytes);
    assert_eq!(
        stitched, raw_eq,
        "equal-length chunk wire bytes MUST NOT be mutated during .rpack compaction"
    );
    let decoded = decode_stream(&stitched).expect("stitched stream must keep valid CRC-32");
    assert_eq!(decoded.len(), 1);
    assert_eq!(decoded[0].header.compression, Compression::None);

    // 5. Verify a strictly shrinking `Compression::None` chunk STILL transcodes to `Compression::Zstd`.
    let sid2 = *Uuid::now_v7().as_bytes();
    let wid2 = *Uuid::now_v7().as_bytes();
    let compressible_raw = make_web_chunk(
        sid2,
        wid2,
        0,
        now_ms + 5000,
        Compression::None,
        vec![format!(r#"{{"type":2,"pad":"{}"}}"#, "z".repeat(2048))],
    );
    let r2 = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(compressible_raw.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 202);
    srv.state.replay_pipeline.flush_now().await.unwrap();

    let sid2_str = Uuid::from_bytes(sid2).hyphenated().to_string();
    let compacted_stream = raw_client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid2_str}/stream",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert!(
        compacted_stream.len() < compressible_raw.len(),
        "strictly compressible chunk should shrink via Zstd transcode"
    );
    assert_eq!(compacted_stream[5] & 0x03, Compression::Zstd.to_u8());
    let decoded2 = decode_stream(&compacted_stream).expect("transcoded chunk must decode cleanly");
    assert_eq!(decoded2.len(), 1);
    assert_eq!(decoded2[0].header.compression, Compression::Zstd);

    srv.shutdown().await;
}

#[tokio::test]
async fn replay_stream_missing_local_staging_returns_clean_404_json() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.enable_background_tasks = false;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;

    // 1. Ingest chunk 0 and compact it to `.rpack`.
    let chunk0 = make_web_chunk(
        sid,
        wid,
        0,
        now_ms,
        Compression::Zstd,
        vec![r#"{"type":2,"seq":0,"msg":"compacted-in-rpack"}"#.to_owned()],
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(chunk0.clone())
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    let rep = srv.state.replay_pipeline.flush_now().await.unwrap();
    assert_eq!(rep.segments_compacted, 1);

    // 2. Ingest chunk 1 and leave it uncompacted in local NVMe `replay_staging/`.
    let chunk1 = make_web_chunk(
        sid,
        wid,
        1,
        now_ms + 1_000,
        Compression::Zstd,
        vec![r#"{"type":3,"seq":1,"msg":"uncompacted-local-staging"}"#.to_owned()],
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(chunk1)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );

    // Simulate DR loss of local NVMe `replay_staging/` while `core.db` metadata still references `staging:*`.
    let staged_rows = srv.state.storage.list_staged_replay_segments(None).unwrap();
    assert_eq!(staged_rows.len(), 1);
    let missing_file = srv
        .state
        .replay_pipeline
        .staging_dir()
        .join(&staged_rows[0].staging_rel_path);
    std::fs::remove_file(&missing_file).expect("delete staged file to simulate DR");

    let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
    let stream_url = srv.url(&format!(
        "/api/admin/projects/{}/replays/{sid_str}/stream",
        env.project_id
    ));

    // 3. Full GET overlapping the missing staged segment MUST return clean HTTP 404 JSON
    //    BEFORE committing 200 OK headers (zero mid-body socket abort)!
    let full_resp = srv
        .client
        .get(&stream_url)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(full_resp.status(), 404);
    let full_json: Value = full_resp.json().await.unwrap();
    assert_eq!(full_json["code"], "replay_segment_unavailable");

    // 4. Range-GET overlapping the missing staged segment MUST also return clean HTTP 404 JSON!
    let range_missing = srv
        .client
        .get(&stream_url)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, format!("bytes={}-", chunk0.len()))
        .send()
        .await
        .unwrap();
    assert_eq!(range_missing.status(), 404);
    let rm_json: Value = range_missing.json().await.unwrap();
    assert_eq!(rm_json["code"], "replay_segment_unavailable");

    // 5. Range-GET covering ONLY the compacted `.rpack` segment 0 STILL streams cleanly with 206!
    let range_ok = srv
        .client
        .get(&stream_url)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::RANGE, format!("bytes=0-{}", chunk0.len() - 1))
        .send()
        .await
        .unwrap();
    assert_eq!(range_ok.status(), 206);
    let bytes = range_ok.bytes().await.unwrap();
    assert_eq!(bytes.as_ref(), chunk0.as_slice());

    srv.shutdown().await;
}

#[tokio::test]
async fn live_compaction_zstd_shrink_race_has_zero_mid_body_resets() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.enable_background_tasks = false;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let now_ms = chrono::Utc::now().timestamp_millis() as u64;
    // Highly compressible ~90 KiB `Compression::None` Web NDJSON chunk that shrinks to ~200 B
    // when compacted & Zstd-transcoded into `.rpack` (exact Challenger 1 TOCTOU trigger!).
    let big_line = format!(
        r#"{{"type":2,"timestamp":{now_ms},"data":{{"html":"{}"}}}}"#,
        "A".repeat(90_000)
    );

    let mut total_requests = 0usize;
    for round in 0..8usize {
        let sid = *Uuid::now_v7().as_bytes();
        let wid = *Uuid::now_v7().as_bytes();
        let raw_chunk = make_web_chunk(
            sid,
            wid,
            0,
            now_ms + round as u64 * 10_000,
            Compression::None,
            vec![big_line.clone()],
        );
        assert!(
            raw_chunk.len() > 85_000,
            "expected ~90 KiB uncompressed RTRP chunk, got {}",
            raw_chunk.len()
        );

        let ing = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(raw_chunk.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(ing.status(), 202);

        let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
        let stream_url = srv.url(&format!(
            "/api/admin/projects/{}/replays/{sid_str}/stream",
            env.project_id
        ));

        // Spawn 6 concurrent streaming readers (mix of full `200` and high-offset `Range: bytes=50000-50063`)
        // racing live `.rpack` Zstd-shrink compaction + unlink!
        let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut readers = Vec::new();
        for worker in 0..6usize {
            let client = srv.client.clone();
            let url = stream_url.clone();
            let key = env.admin_key.clone();
            let done_flag = std::sync::Arc::clone(&done);
            let raw_expected = raw_chunk.clone();
            readers.push(tokio::spawn(async move {
                let mut count = 0usize;
                for iter in 0..24usize {
                    let is_range = (worker + iter) % 2 == 1;
                    let mut req = client
                        .get(&url)
                        .header(header::AUTHORIZATION, format!("Bearer {key}"))
                        .header(header::ACCEPT_ENCODING, "gzip, br");
                    if is_range {
                        req = req.header(header::RANGE, "bytes=50000-50063");
                    }
                    let resp = req
                        .send()
                        .await
                        .expect("stream HTTP request must never fail on transport");
                    let status = resp.status();
                    let cl_hdr = resp
                        .headers()
                        .get(header::CONTENT_LENGTH)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.parse::<usize>().ok());
                    assert!(
                        resp.headers().get(header::CONTENT_ENCODING).is_none(),
                        "replay stream must never set Content-Encoding"
                    );
                    let body = resp
                        .bytes()
                        .await
                        .expect("committed HTTP stream MUST NEVER abort/reset mid-body!");

                    if let Some(cl) = cl_hdr {
                        assert_eq!(
                            body.len(),
                            cl,
                            "delivered body length must match committed Content-Length (status={status})"
                        );
                    }

                    if !is_range {
                        assert_eq!(status, 200);
                        if body.len() == raw_expected.len() {
                            assert_eq!(body.as_ref(), raw_expected.as_slice());
                        } else {
                            // Post-compaction Zstd-transcoded representation: strictly smaller and valid RTRP!
                            assert!(body.len() < 2_000, "expected Zstd-shrunk chunk, got {}", body.len());
                            assert_eq!(body[5] & 0x03, Compression::Zstd.to_u8());
                            let decoded = decode_stream(&body).expect("compacted stream decodes cleanly");
                            assert_eq!(decoded.len(), 1);
                        }
                    } else {
                        // Before compaction: 206 with exact 64 bytes from raw_expected[50000..=50063].
                        // After Zstd-shrink compaction (~200 B total): 416 Range Not Satisfiable!
                        match status.as_u16() {
                            206 => {
                                assert_eq!(body.as_ref(), &raw_expected[50000..=50063]);
                            }
                            416 => {}
                            other => panic!("unexpected status {other} for Range across shrink compaction"),
                        }
                    }
                    count += 1;
                    if done_flag.load(Ordering::Acquire) && iter >= 4 {
                        break;
                    }
                }
                count
            }));
        }

        // Trigger live `.rpack` compaction right in the middle of the concurrent stream readers!
        tokio::time::sleep(Duration::from_millis(2)).await;
        let rep = srv.state.replay_pipeline.flush_now().await.unwrap();
        assert_eq!(rep.segments_compacted, 1);
        done.store(true, Ordering::Release);

        for h in readers {
            total_requests += h.await.unwrap();
        }

        // Verify post-compaction full stream is Zstd-shrunk and decodes cleanly.
        let post_resp = srv
            .client
            .get(&stream_url)
            .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
            .send()
            .await
            .unwrap();
        assert_eq!(post_resp.status(), 200);
        let post_bytes = post_resp.bytes().await.unwrap();
        assert!(post_bytes.len() < 2_000);
        assert_eq!(post_bytes[5] & 0x03, Compression::Zstd.to_u8());
    }
    assert!(
        total_requests >= 240,
        "expected >= 240 raced stream requests, got {total_requests}"
    );

    // Also verify a truncated-on-disk staged file returns clean HTTP 404 JSON BEFORE committing headers.
    let trunc_sid = *Uuid::now_v7().as_bytes();
    let trunc_wid = *Uuid::now_v7().as_bytes();
    let trunc_chunk = make_web_chunk(
        trunc_sid,
        trunc_wid,
        0,
        now_ms + 999_000,
        Compression::Zstd,
        vec![r#"{"type":2,"msg":"will-be-truncated"}"#.to_owned()],
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(trunc_chunk)
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    let staged = srv.state.storage.list_staged_replay_segments(None).unwrap();
    assert_eq!(staged.len(), 1);
    let staged_path = srv
        .state
        .replay_pipeline
        .staging_dir()
        .join(&staged[0].staging_rel_path);
    std::fs::write(&staged_path, b"short").expect("truncate staged file");

    let trunc_url = srv.url(&format!(
        "/api/admin/projects/{}/replays/{}/stream",
        env.project_id,
        Uuid::from_bytes(trunc_sid).hyphenated()
    ));
    let trunc_resp = srv
        .client
        .get(&trunc_url)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(trunc_resp.status(), 404);
    let trunc_json: Value = trunc_resp.json().await.unwrap();
    assert_eq!(trunc_json["code"], "replay_segment_unavailable");

    srv.shutdown().await;
}

#[tokio::test]
async fn over_70_staged_compressible_chunks_race_live_zstd_compaction_zero_aborts() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.enable_background_tasks = false;
        cfg.replay.flush_bytes = 32 * 1024 * 1024;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    const CHUNK_COUNT: u32 = 75;
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;
    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();

    // Stage 75 highly compressible `Compression::None` chunks (~24 KiB each -> ~1.8 MiB total;
    // shrinks >100x under Zstd compaction). Previously, segment #64+ lost FD-pin protection!
    let mut expected_wire_total = 0usize;
    for seq in 0..CHUNK_COUNT {
        let line = format!(
            r#"{{"type":3,"timestamp":{},"seq":{seq},"data":{{"pad":"{}"}}}}"#,
            now_ms + u64::from(seq) * 50,
            "Z".repeat(24_000)
        );
        let raw_chunk = make_web_chunk(
            sid,
            wid,
            seq,
            now_ms + u64::from(seq) * 50,
            Compression::None,
            vec![line],
        );
        expected_wire_total += raw_chunk.len();
        let resp = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(raw_chunk)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 202);
    }

    assert_eq!(
        srv.state.replay_pipeline.staged_bytes(),
        expected_wire_total as u64
    );

    let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
    let stream_url = srv.url(&format!(
        "/api/admin/projects/{}/replays/{sid_str}/stream",
        env.project_id
    ));

    // Open 3 concurrent HTTP `/stream` readers and confirm ALL 3 have committed HTTP 200 OK
    // + full uncompressed `Content-Length` and started reading body bytes BEFORE compaction runs!
    let mut open_resps = Vec::with_capacity(3);
    for _ in 0..3 {
        let mut resp = srv
            .client
            .get(&stream_url)
            .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let cl: usize = resp
            .headers()
            .get(header::CONTENT_LENGTH)
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(cl, expected_wire_total);
        // Read first body chunk so headers & stream plan are committed while segments 1..74 remain unread.
        let first = resp
            .chunk()
            .await
            .expect("first stream chunk")
            .expect("non-empty first chunk");
        assert!(!first.is_empty());
        open_resps.push((resp, first.to_vec()));
    }

    // Trigger live Zstd-shrink `.rpack` compaction while all 3 readers are mid-stream on 75 chunks!
    let report = srv.state.replay_pipeline.flush_now().await.unwrap();
    assert_eq!(report.packs_uploaded, 1);
    assert_eq!(report.segments_compacted, CHUNK_COUNT as usize);
    assert!(
        report.bytes_uploaded < 100_000,
        "expected Zstd compaction to shrink 75 chunks dramatically, uploaded {}",
        report.bytes_uploaded
    );

    // Every single reader MUST finish streaming all 75 chunks with ZERO mid-body aborts!
    let readers: Vec<_> = open_resps
        .into_iter()
        .map(|(mut resp, mut buf)| {
            tokio::spawn(async move {
                while let Some(chunk) = resp.chunk().await.expect(
                    "pinned >64-chunk stream MUST NOT abort mid-body across Zstd compaction",
                ) {
                    buf.extend_from_slice(&chunk);
                }
                buf
            })
        })
        .collect();

    for h in readers {
        let body = h.await.unwrap();
        assert_eq!(body.len(), expected_wire_total);
        let decoded = decode_stream(&body).expect("streamed 75-chunk RTRP must decode cleanly");
        assert_eq!(decoded.len(), CHUNK_COUNT as usize);
        assert_eq!(decoded[0].header.chunk_seq, 0);
        assert_eq!(decoded[74].header.chunk_seq, 74);
    }

    // Once all 3 readers finish, deferred unlinks MUST remove every staged `.rtrp` file and
    // release `staged_bytes` cleanly back to `0`!
    let project_staging_dir = srv
        .state
        .replay_pipeline
        .staging_dir()
        .join(env.project_id.to_string());
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let remaining_rtrp = std::fs::read_dir(&project_staging_dir)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("rtrp"))
                    .count()
            })
            .unwrap_or(0);
        if remaining_rtrp == 0 && srv.state.replay_pipeline.staged_bytes() == 0 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "deferred unlink did not finish in time: remaining_rtrp={remaining_rtrp}, staged_bytes={}",
            srv.state.replay_pipeline.staged_bytes()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Fresh post-compaction reader serves the Zstd-shrunk `.rpack` representation cleanly.
    let post = srv
        .client
        .get(&stream_url)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 200);
    let post_bytes = post.bytes().await.unwrap();
    assert!(post_bytes.len() < 100_000);
    let post_decoded = decode_stream(&post_bytes).expect("post-compaction Zstd stream decodes");
    assert_eq!(post_decoded.len(), CHUNK_COUNT as usize);
    assert!(post_decoded
        .iter()
        .all(|c| c.header.compression == Compression::Zstd));

    srv.shutdown().await;
}

#[tokio::test]
async fn twenty_concurrent_streams_over_75_staged_chunks_hold_minimal_fds() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.enable_background_tasks = false;
        cfg.replay.flush_bytes = 32 * 1024 * 1024;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    const CHUNK_COUNT: u32 = 75;
    const CONCURRENT_STREAMS: usize = 20;
    let now_ms = chrono::Utc::now().timestamp_millis() as u64;
    let sid = *Uuid::now_v7().as_bytes();
    let wid = *Uuid::now_v7().as_bytes();

    let mut expected_wire_total = 0usize;
    for seq in 0..CHUNK_COUNT {
        let line = format!(
            r#"{{"type":3,"timestamp":{},"seq":{seq},"pad":"{}"}}"#,
            now_ms + u64::from(seq) * 20,
            "B".repeat(8_192)
        );
        let raw_chunk = make_web_chunk(
            sid,
            wid,
            seq,
            now_ms + u64::from(seq) * 20,
            Compression::None,
            vec![line],
        );
        expected_wire_total += raw_chunk.len();
        let resp = srv
            .client
            .post(srv.url("/api/v1/replay/ingest"))
            .header("x-ratata-api-key", &env.public_key)
            .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
            .body(raw_chunk)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 202);
    }

    let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
    let stream_url = srv.url(&format!(
        "/api/admin/projects/{}/replays/{sid_str}/stream",
        env.project_id
    ));

    // Open all 20 streams concurrently and hold them open simultaneously after reading the first
    // chunk so all 20 have completed `precheck_staged_plan_items` over all 75 staged segments!
    let mut open_streams = Vec::with_capacity(CONCURRENT_STREAMS);
    for _ in 0..CONCURRENT_STREAMS {
        let mut resp = srv
            .client
            .get(&stream_url)
            .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let first = resp
            .chunk()
            .await
            .expect("first chunk")
            .expect("non-empty chunk");
        open_streams.push((resp, first.to_vec()));
    }

    // With path-based `StagingPinRegistry`, holding 20 concurrent streams over 75 staged chunks
    // MUST hold at most ~1 open `.rtrp` FD per stream (<= 25 total), NEVER 20 * 64 = 1,280 FDs!
    #[cfg(target_os = "linux")]
    {
        let staging_dir = srv.state.replay_pipeline.staging_dir();
        let open_rtrp_fds = std::fs::read_dir("/proc/self/fd")
            .expect("read /proc/self/fd")
            .flatten()
            .filter_map(|e| std::fs::read_link(e.path()).ok())
            .filter(|target| {
                target.starts_with(staging_dir)
                    && target.extension().and_then(|s| s.to_str()) == Some("rtrp")
            })
            .count();
        assert!(
            open_rtrp_fds <= CONCURRENT_STREAMS + 5,
            "expected <= {} open .rtrp FDs for {CONCURRENT_STREAMS} concurrent streams over {CHUNK_COUNT} chunks, found {open_rtrp_fds}",
            CONCURRENT_STREAMS + 5
        );
    }

    // Drain all 20 streams concurrently and verify every single one delivers all 75 valid chunks.
    let tasks: Vec<_> = open_streams
        .into_iter()
        .map(|(mut resp, mut buf)| {
            tokio::spawn(async move {
                while let Some(chunk) = resp.chunk().await.expect("stream chunk") {
                    buf.extend_from_slice(&chunk);
                }
                buf
            })
        })
        .collect();

    for h in tasks {
        let body = h.await.unwrap();
        assert_eq!(body.len(), expected_wire_total);
        let decoded = decode_stream(&body).expect("concurrent staged stream decodes cleanly");
        assert_eq!(decoded.len(), CHUNK_COUNT as usize);
    }

    srv.shutdown().await;
}
