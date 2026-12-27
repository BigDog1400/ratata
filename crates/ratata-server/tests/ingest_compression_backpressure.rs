mod common;

use common::{bootstrap_project_and_keys, TestServer};
use flate2::write::GzEncoder;
use flate2::Compression;
use ratata_core::{IngestBatch, IngestEvent};
use ratata_server::BatchWriterConfig;
use ratata_storage::{EventsExplorerQuery, Storage, StorageConfig};
use reqwest::header;
use serde_json::{json, Value};
use std::io::Write;
use std::time::Duration;
use uuid::Uuid;

fn gzip_bytes(data: &[u8]) -> Vec<u8> {
    let mut enc = GzEncoder::new(Vec::new(), Compression::best());
    enc.write_all(data).unwrap();
    enc.finish().unwrap()
}

#[tokio::test]
async fn send_beacon_compression_and_zip_bomb_defense() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. Content-Type: text/plain (CORS-simple sendBeacon) on /capture, /batch, /flags/evaluate
    let beacon_cap = srv
        .client
        .post(srv.url(&format!("/api/v1/capture?api_key={}", env.public_key)))
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(r#"{"event":"beacon_ev","distinct_id":"u_beacon"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(beacon_cap.status(), 202);

    let beacon_batch = srv
        .client
        .post(srv.url(&format!("/api/v1/batch?api_key={}", env.public_key)))
        .header(header::CONTENT_TYPE, "text/plain")
        .body(r#"{"batch":[{"event":"beacon_b1","distinct_id":"u_beacon"}]}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(beacon_batch.status(), 202);

    let beacon_flags = srv
        .client
        .post(srv.url(&format!(
            "/api/v1/flags/evaluate?api_key={}",
            env.public_key
        )))
        .header(header::CONTENT_TYPE, "text/plain")
        .body(r#"{"distinct_id":"u_beacon"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(beacon_flags.status(), 200);

    // 2. Unsupported Content-Type -> 415
    let xml_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/xml")
        .body("<event/>")
        .send()
        .await
        .unwrap();
    assert_eq!(xml_resp.status(), 415);

    // 3. Valid Content-Encoding: gzip & zstd -> succeed
    let payload = br#"{"event":"compressed_ev","distinct_id":"u_comp","properties":{"src":"gz"}}"#;
    let gz_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(payload))
        .send()
        .await
        .unwrap();
    assert_eq!(gz_resp.status(), 202);

    let zstd_payload = zstd::bulk::compress(
        br#"{"batch":[{"event":"zstd_ev","distinct_id":"u_comp"}]}"#,
        3,
    )
    .unwrap();
    let zstd_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "zstd")
        .body(zstd_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(zstd_resp.status(), 202);

    let flags_gz = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(br#"{"distinct_id":"u_comp"}"#))
        .send()
        .await
        .unwrap();
    assert_eq!(flags_gz.status(), 200);

    // 4. Unsupported Content-Encoding -> 415
    for enc in ["deflate", "br", "gzip, gzip"] {
        let resp = srv
            .client
            .post(srv.url("/api/v1/capture"))
            .header("X-Ratata-Api-Key", &env.public_key)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, enc)
            .body("hello")
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 415, "encoding '{enc}' must return 415");
    }

    // 5. Corrupt gzip / zstd -> 400
    let corrupt_gz = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(b"corrupt-not-gzip-bytes".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(corrupt_gz.status(), 400);

    let corrupt_zstd = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "zstd")
        .body(b"corrupt-not-zstd-bytes".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(corrupt_zstd.status(), 400);

    // 6. Wire body > 4 MiB -> 413
    let oversize_raw = vec![b' '; 4 * 1024 * 1024 + 1024];
    let oversize_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .body(oversize_raw)
        .send()
        .await
        .unwrap();
    assert_eq!(oversize_resp.status(), 413);

    // 7. Single-member gzip zip-bomb (~6 KiB wire -> 6 MiB decompressed) -> 413
    let gz_bomb = gzip_bytes(&vec![b'A'; 6 * 1024 * 1024]);
    assert!(gz_bomb.len() < 64 * 1024);
    let gz_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gz_bomb)
        .send()
        .await
        .unwrap();
    assert_eq!(gz_bomb_resp.status(), 413);

    // 8. Multi-member gzip zip-bomb (3 concatenated 2 MiB members = 6 MiB total) -> 413
    let member = gzip_bytes(&vec![b'Z'; 2 * 1024 * 1024]);
    let mut multi_bomb = Vec::with_capacity(member.len() * 3);
    multi_bomb.extend_from_slice(&member);
    multi_bomb.extend_from_slice(&member);
    multi_bomb.extend_from_slice(&member);
    assert!(multi_bomb.len() < 64 * 1024);
    let multi_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(multi_bomb)
        .send()
        .await
        .unwrap();
    assert_eq!(multi_bomb_resp.status(), 413);

    // 9. Zstd zip-bomb (~1 KiB wire -> 6 MiB decompressed) -> 413
    let zstd_bomb = zstd::bulk::compress(&vec![b'B'; 6 * 1024 * 1024], 3).unwrap();
    assert!(zstd_bomb.len() < 64 * 1024);
    let zstd_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "zstd")
        .body(zstd_bomb)
        .send()
        .await
        .unwrap();
    assert_eq!(zstd_bomb_resp.status(), 413);

    // 10. Batch with > 4,096 events -> 413
    let too_many_events: Vec<Value> = (0..4_097)
        .map(|i| json!({ "event": "e", "distinct_id": format!("u{i}") }))
        .collect();
    let too_many_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({ "batch": too_many_events }))
        .send()
        .await
        .unwrap();
    assert_eq!(too_many_resp.status(), 413);

    // 11. Duplicate Content-Type header -> 415 Unsupported Media Type
    let mut dup_headers = header::HeaderMap::new();
    dup_headers.append(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json"),
    );
    dup_headers.append(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/xml"),
    );
    let dup_ct_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .headers(dup_headers)
        .body(r#"{"event":"dup_ct","distinct_id":"u1"}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(dup_ct_resp.status(), 415);

    srv.shutdown().await;
}

#[tokio::test]
async fn batch_writer_backpressure_429_recovery_dedup_identity_and_graceful_shutdown() {
    // Part A: Event-permit saturation -> genuine 429 Too Many Requests + Retry-After: 1 + recovery
    let srv = TestServer::start_with_config(|cfg| {
        cfg.batch_writer = BatchWriterConfig {
            max_queue_events: 12,
            max_queue_bytes: 256 * 1024,
            max_batch_events: 100,
            coalesce_window: Duration::from_millis(120),
            max_flush_interval: Duration::from_millis(200),
            channel_capacity: 64,
        };
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    let make_batch = |prefix: &str, count: usize| {
        let events: Vec<Value> = (0..count)
            .map(|i| json!({ "event": format!("{prefix}_{i}"), "distinct_id": "bp_user" }))
            .collect();
        json!({ "batch": events })
    };

    // Launch 5 concurrent 6-event batches (total 30 > 12 max_queue_events while coalescing 120ms)
    let mut handles = Vec::new();
    for b in 0..5 {
        let client = srv.client.clone();
        let url = srv.url("/api/v1/batch");
        let pk = env.public_key.clone();
        let payload = make_batch(&format!("bp_{b}"), 6);
        handles.push(tokio::spawn(async move {
            let resp = client
                .post(url)
                .header("X-Ratata-Api-Key", pk)
                .json(&payload)
                .send()
                .await
                .unwrap();
            let status = resp.status().as_u16();
            let retry_after = resp
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .map(ToOwned::to_owned);
            let body: Value = resp.json().await.unwrap();
            (status, retry_after, body)
        }));
    }

    let mut accepted_reqs = 0usize;
    let mut rejected_429 = 0usize;
    for h in handles {
        let (status, retry_after, body) = h.await.unwrap();
        if status == 202 {
            accepted_reqs += 1;
        } else if status == 429 {
            rejected_429 += 1;
            assert_eq!(retry_after.as_deref(), Some("1"));
            assert_eq!(body["code"], "rate_limited");
        } else {
            panic!("unexpected status {status}: {body}");
        }
    }
    assert!(accepted_reqs >= 1, "at least one batch must be accepted");
    assert!(rejected_429 >= 1, "expected genuine 429 saturation");

    // Once drained, recovery MUST succeed with 202 and queue depth must be 0
    let recovery = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&make_batch("recovered", 4))
        .send()
        .await
        .unwrap();
    assert_eq!(recovery.status(), 202);
    let snap = srv.state.metrics.snapshot();
    assert_eq!(snap.queue_depth_events, 0);
    assert_eq!(snap.queue_depth_bytes, 0);
    assert!(snap.total_rejected_backpressure >= 1);

    // Part B: Idempotent dedup + $identify + $create_alias + $groupidentify + $groups
    let dup_uuid = Uuid::now_v7();
    let ident_batch = json!({
        "batch": [
            {
                "uuid": dup_uuid,
                "event": "$pageview",
                "distinct_id": "anon_42",
                "properties": { "$current_url": "https://app.test/pricing", "$groups": { "company": "acme" } }
            },
            {
                "event": "$groupidentify",
                "distinct_id": "anon_42",
                "properties": {
                    "$group_type": "company",
                    "$group_key": "acme",
                    "$group_set": { "name": "Acme Corp", "plan": "enterprise" }
                }
            },
            {
                "event": "$identify",
                "distinct_id": "user_42",
                "properties": {
                    "$anon_distinct_id": "anon_42",
                    "$set": { "email": "u42@acme.test" }
                }
            },
            {
                "event": "$create_alias",
                "distinct_id": "user_42",
                "properties": { "alias": "legacy_42" }
            }
        ]
    });

    let first_ing: Value = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&ident_batch)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(first_ing["accepted"], 4);
    assert_eq!(first_ing["deduplicated"], 0);

    // Retry same UUID -> deduplicated == 1, accepted == 0
    let retry_resp: Value = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({
            "uuid": dup_uuid,
            "event": "$pageview",
            "distinct_id": "anon_42"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(retry_resp["accepted"], 0);
    assert_eq!(retry_resp["deduplicated"], 1);

    // Verify immediate read-after-write visibility of merged person & group
    let persons: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/persons?search=user_42",
            env.project_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let p_items = persons["items"].as_array().unwrap();
    assert_eq!(p_items.len(), 1);
    let dids: Vec<&str> = p_items[0]["distinct_ids"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(dids.contains(&"anon_42"));
    assert!(dids.contains(&"user_42"));
    assert!(dids.contains(&"legacy_42"));

    let groups: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/groups?group_type=company",
            env.project_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(groups["items"].as_array().unwrap().len(), 1);
    assert_eq!(groups["items"][0]["group_key"], "acme");
    assert_eq!(groups["items"][0]["properties"]["plan"], "enterprise");

    srv.shutdown().await;

    // Part C: Byte-permit saturation -> 429 + Retry-After: 1
    let srv_bytes = TestServer::start_with_config(|cfg| {
        cfg.batch_writer = BatchWriterConfig {
            max_queue_events: 4_096,
            // Single event with 600-byte property + BTreeMap LeafNode estimates ~1,984 B heap,
            // so 1 fits cleanly (<= 3,072 B) while 2+ concurrent events saturate with 429!
            max_queue_bytes: 3_072,
            max_batch_events: 100,
            coalesce_window: Duration::from_millis(120),
            max_flush_interval: Duration::from_millis(200),
            channel_capacity: 64,
        };
    })
    .await;
    let env_b = bootstrap_project_and_keys(&srv_bytes).await;
    let pad = "x".repeat(600);
    let mut byte_handles = Vec::new();
    for i in 0..4 {
        let client = srv_bytes.client.clone();
        let url = srv_bytes.url("/api/v1/capture");
        let pk = env_b.public_key.clone();
        let pad_clone = pad.clone();
        byte_handles.push(tokio::spawn(async move {
            let resp = client
                .post(url)
                .header("X-Ratata-Api-Key", pk)
                .json(&json!({
                    "event": format!("big_{i}"),
                    "distinct_id": "u_byte",
                    "properties": { "pad": pad_clone }
                }))
                .send()
                .await
                .unwrap();
            (
                resp.status().as_u16(),
                resp.headers()
                    .get(header::RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .map(ToOwned::to_owned),
            )
        }));
    }
    let mut saw_429_bytes = false;
    for h in byte_handles {
        let (st, ra) = h.await.unwrap();
        if st == 429 {
            saw_429_bytes = true;
            assert_eq!(ra.as_deref(), Some("1"));
        } else {
            assert_eq!(st, 202);
        }
    }
    assert!(saw_429_bytes, "expected byte-permit 429 backpressure");
    srv_bytes.shutdown().await;

    // Part D: Graceful shutdown drains ALL pending async-queued batches before exit!
    let srv_drain = TestServer::start_with_config(|cfg| {
        cfg.batch_writer = BatchWriterConfig {
            max_queue_events: 4_096,
            max_queue_bytes: 8 * 1024 * 1024,
            max_batch_events: 1_000,
            coalesce_window: Duration::from_millis(5),
            // Very long async flush interval proves shutdown itself forces the drain!
            max_flush_interval: Duration::from_secs(30),
            channel_capacity: 4_096,
        };
    })
    .await;
    let env_d = bootstrap_project_and_keys(&srv_drain).await;
    let pid_d = env_d.project_id;

    for i in 0..15 {
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "shutdown_drain_ev".to_owned(),
                distinct_id: format!("drain_user_{i}"),
                timestamp: None,
                offset: None,
                sent_at: None,
                seq: Some(i),
                properties: Default::default(),
                set: None,
                set_once: None,
            }],
        };
        srv_drain
            .state
            .batch_writer
            .enqueue_async(pid_d, batch, 128)
            .expect("enqueue_async");
    }

    // Trigger graceful shutdown immediately while batches are waiting on 30s max_flush_interval
    let tmp_dir = srv_drain.shutdown().await;

    // Reopen SQLite cleanly and verify all 15 events were drained & committed!
    let reopened = Storage::open(StorageConfig::new(tmp_dir.path())).expect("reopen storage");
    let page = reopened
        .list_events(
            pid_d,
            &EventsExplorerQuery {
                event: Some("shutdown_drain_ev".to_owned()),
                limit: Some(50),
                ..Default::default()
            },
        )
        .expect("list_events");
    assert_eq!(
        page.items.len(),
        15,
        "all 15 queued events must survive graceful shutdown"
    );
}

fn build_zstd_wlog22_bomb_bytes() -> Vec<u8> {
    // 1,606-byte RFC 8878 Zstd RLE frame with window_log=22 expanding to 50 MiB (400 * 128 KiB).
    let rle_blocks = 400usize;
    let block_len = 131_072u32;
    let mut frame = Vec::with_capacity(6 + rle_blocks * 4);
    frame.extend_from_slice(&[0x28, 0xb5, 0x2f, 0xfd]);
    frame.push(0x00);
    frame.push(((22u32 - 10) << 3) as u8); // 0x60 -> window_log = 22
    for i in 0..rle_blocks {
        let last = u32::from(i + 1 == rle_blocks);
        let hdr = (block_len << 3) | (1 << 1) | last;
        frame.extend_from_slice(&hdr.to_le_bytes()[..3]);
        frame.push(b' ');
    }
    frame
}

#[tokio::test]
async fn single_capture_preserves_set_and_set_once_without_api_key_leak_and_413_has_headers() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;
    let pid = env.project_id;
    let auth = format!("Bearer {}", env.admin_key);

    // 1. Single-event /api/v1/capture with top-level `api_key`, `$set`, and `$set_once`.
    let cap1 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .json(&json!({
            "api_key": env.public_key,
            "event": "profile_updated",
            "distinct_id": "single_cap_user",
            "properties": { "source": "web" },
            "$set": { "plan": "pro", "role": "founder" },
            "$set_once": { "initial_referrer": "https://hn.example" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap1.status(), 202);
    let cap1_body: Value = cap1.json().await.unwrap();
    assert_eq!(cap1_body["accepted"], 1);

    // Second capture attempts to overwrite `$set_once` (must NOT overwrite) and updates `$set`.
    let cap2 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .json(&json!({
            "api_key": env.public_key,
            "event": "profile_updated",
            "distinct_id": "single_cap_user",
            "$set": { "plan": "enterprise" },
            "$set_once": { "initial_referrer": "https://should-not-overwrite.example" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap2.status(), 202);

    // Verify person received both `$set` and `$set_once` properly.
    let persons: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/persons?search=single_cap_user"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let person = &persons["items"][0];
    assert_eq!(person["properties"]["plan"], "enterprise");
    assert_eq!(person["properties"]["role"], "founder");
    assert_eq!(
        person["properties"]["initial_referrer"],
        "https://hn.example"
    );

    // Verify ZERO `api_key` leakage into stored event `properties`!
    let events: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/events?distinct_id=single_cap_user"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let items = events["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    for ev in items {
        let props = ev["properties"].as_object().unwrap();
        assert!(
            !props.contains_key("api_key"),
            "api_key leaked into stored event properties: {props:?}"
        );
        let raw_ev = serde_json::to_string(ev).unwrap();
        assert!(
            !raw_ev.contains(&env.public_key),
            "raw public_key leaked into stored event!"
        );
    }

    // 2. Content-Length: 4194305 with Origin header -> immediate JSON 413 + nosniff + DENY + CORS!
    //    Send HTTP/1.1 headers directly over TCP (without uploading 4 MiB) to prove fast-reject
    //    happens BEFORE reading body bytes and returns complete JSON + headers cleanly.
    let addr = srv.base_url.strip_prefix("http://").unwrap().to_owned();
    let send_raw_413 = |req_text: String| {
        let addr = addr.clone();
        async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut stream = tokio::net::TcpStream::connect(&addr).await.unwrap();
            stream.write_all(req_text.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
            let mut resp_buf = Vec::new();
            stream.read_to_end(&mut resp_buf).await.unwrap();
            let raw = String::from_utf8(resp_buf).unwrap();
            let (head, body) = raw
                .split_once("\r\n\r\n")
                .expect("HTTP response head/body separator");
            (head.to_owned(), body.to_owned())
        }
    };

    let (cap_head, cap_body) = send_raw_413(
        "POST /api/v1/capture HTTP/1.1\r\n\
         Host: localhost\r\n\
         Origin: https://app.example.com\r\n\
         Content-Type: application/json\r\n\
         Content-Length: 4194305\r\n\
         Connection: close\r\n\r\n"
            .to_owned(),
    )
    .await;
    let cap_head_lower = cap_head.to_ascii_lowercase();
    assert!(
        cap_head.starts_with("HTTP/1.1 413 "),
        "expected 413, got:\n{cap_head}"
    );
    assert!(
        cap_head_lower.contains("x-content-type-options: nosniff"),
        "missing nosniff:\n{cap_head}"
    );
    assert!(
        cap_head_lower.contains("x-frame-options: deny"),
        "missing DENY:\n{cap_head}"
    );
    assert!(
        cap_head_lower.contains("access-control-allow-origin: *"),
        "missing CORS header:\n{cap_head}"
    );
    assert!(
        cap_head_lower.contains("content-type: application/json"),
        "expected JSON content-type:\n{cap_head}"
    );
    let body_413: Value = serde_json::from_str(&cap_body).expect("valid JSON 413 body");
    assert_eq!(body_413["code"], "payload_too_large");

    // Also verify /api/auth/login with Content-Length: 4194305 returns JSON 413 + security headers!
    let (auth_head, auth_body) = send_raw_413(
        "POST /api/auth/login HTTP/1.1\r\n\
         Host: localhost\r\n\
         Content-Type: application/json\r\n\
         Content-Length: 4194305\r\n\
         Connection: close\r\n\r\n"
            .to_owned(),
    )
    .await;
    let auth_head_lower = auth_head.to_ascii_lowercase();
    assert!(
        auth_head.starts_with("HTTP/1.1 413 "),
        "expected 413, got:\n{auth_head}"
    );
    assert!(auth_head_lower.contains("x-content-type-options: nosniff"));
    assert!(auth_head_lower.contains("x-frame-options: deny"));
    assert!(auth_head_lower.contains("content-type: application/json"));
    let auth_413_json: Value = serde_json::from_str(&auth_body).expect("valid JSON 413 body");
    assert_eq!(auth_413_json["code"], "payload_too_large");

    // 3. Concurrent unauthenticated Zstd wlog=22 zip-bomb storm (32 concurrent 1,606 B bombs):
    //    Bounded by Semaphore(4), all return structured JSON 413 + CORS + security headers!
    let bomb = bytes::Bytes::from(build_zstd_wlog22_bomb_bytes());
    assert_eq!(bomb.len(), 1_606);
    let mut bomb_handles = Vec::new();
    for _ in 0..32 {
        let client = srv.client.clone();
        let url = srv.url("/api/v1/capture");
        let payload = bomb.clone();
        bomb_handles.push(tokio::spawn(async move {
            let resp = client
                .post(url)
                .header(header::ORIGIN, "https://app.example.com")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_ENCODING, "zstd")
                .body(payload)
                .send()
                .await
                .unwrap();
            let status = resp.status().as_u16();
            let has_nosniff = resp
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok())
                == Some("nosniff");
            let has_cors = resp
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok())
                == Some("*");
            let body: Value = resp.json().await.unwrap();
            (status, has_nosniff, has_cors, body)
        }));
    }
    for h in bomb_handles {
        let (status, has_nosniff, has_cors, body) = h.await.unwrap();
        assert_eq!(status, 413);
        assert!(has_nosniff);
        assert!(has_cors);
        assert_eq!(body["code"], "payload_too_large");
    }
    assert_eq!(
        srv.state.decompress_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_DECOMPRESSIONS
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn json_dom_bombs_and_global_body_byte_budget_defeated() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // Build exact 4 MiB `[0,0,...]` array bomb (~4.0 KiB gzip) and `{"a":[[0],[0],...]}` object bomb (~4.1 KiB gzip).
    let mut arr_raw = Vec::with_capacity(4 * 1024 * 1024);
    arr_raw.push(b'[');
    for i in 0..2_097_147 {
        if i > 0 {
            arr_raw.push(b',');
        }
        arr_raw.push(b'0');
    }
    arr_raw.push(b']');
    assert!(arr_raw.len() <= ratata_server::MAX_INGEST_DECOMPRESSED_BYTES);
    let arr_gz = bytes::Bytes::from(gzip_bytes(&arr_raw));
    assert!(arr_gz.len() < 8 * 1024);

    let mut nested_raw = Vec::with_capacity(4 * 1024 * 1024);
    nested_raw.extend_from_slice(br#"{"a":["#);
    for i in 0..1_048_573 {
        if i > 0 {
            nested_raw.push(b',');
        }
        nested_raw.extend_from_slice(b"[0]");
    }
    nested_raw.extend_from_slice(b"]}");
    assert!(nested_raw.len() <= ratata_server::MAX_INGEST_DECOMPRESSED_BYTES);
    let nested_gz = bytes::Bytes::from(gzip_bytes(&nested_raw));
    assert!(nested_gz.len() < 8 * 1024);

    // 1. Unauthenticated gzipped 4 MiB JSON-DOM bombs across `/api/v1/capture` & `/api/v1/batch`:
    //    - `[0,0,...]` -> instant 401 Unauthorized (aborted on first token `[`)
    //    - `{"a":[[0],[0],...]}` -> instant 413 Payload Too Large (aborted at MAX_JSON_NODES)
    for endpoint in ["/api/v1/capture", "/api/v1/batch"] {
        let resp_arr = srv
            .client
            .post(srv.url(endpoint))
            .header(header::ORIGIN, "https://app.example.com")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(arr_gz.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp_arr.status(), 401, "unauth array bomb on {endpoint}");
        assert_eq!(
            resp_arr
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp_arr
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );

        let resp_obj = srv
            .client
            .post(srv.url(endpoint))
            .header(header::ORIGIN, "https://app.example.com")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(nested_gz.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp_obj.status(), 413, "unauth nested bomb on {endpoint}");
        assert_eq!(
            resp_obj
                .headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp_obj
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let obj_json: Value = resp_obj.json().await.unwrap();
        assert_eq!(obj_json["code"], "payload_too_large");
    }

    // On `/api/v1/flags/evaluate` (`MAX_FLAGS_EVALUATE_BODY_BYTES = 256 KiB`):
    // - 4 MiB gzipped `[0,0,...]` exceeds 256 KiB cap -> 413 Payload Too Large!
    // - <= 256 KiB gzipped `[0,0,...]` aborts on first token `[` -> 401 Unauthorized!
    let flags_4m_arr = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header(header::ORIGIN, "https://app.example.com")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(arr_gz)
        .send()
        .await
        .unwrap();
    assert_eq!(flags_4m_arr.status(), 413);
    let mut small_arr_raw = Vec::with_capacity(200 * 1024);
    small_arr_raw.push(b'[');
    for i in 0..90_000 {
        if i > 0 {
            small_arr_raw.push(b',');
        }
        small_arr_raw.push(b'0');
    }
    small_arr_raw.push(b']');
    assert!(small_arr_raw.len() <= ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES);
    let flags_small_arr = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header(header::ORIGIN, "https://app.example.com")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(&small_arr_raw))
        .send()
        .await
        .unwrap();
    assert_eq!(flags_small_arr.status(), 401);

    // 2. Wrong-scope body `rat_sk_*` appearing BEFORE complexity bomb -> 403 Forbidden!
    let mut sk_bomb_raw = format!(r#"{{"api_key":"{}","a":["#, env.admin_key).into_bytes();
    for i in 0..70_000 {
        if i > 0 {
            sk_bomb_raw.push(b',');
        }
        sk_bomb_raw.extend_from_slice(b"[0]");
    }
    sk_bomb_raw.extend_from_slice(b"]}");
    let sk_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(&sk_bomb_raw))
        .send()
        .await
        .unwrap();
    assert_eq!(sk_bomb_resp.status(), 403);

    // 3. Authenticated public `rat_pk_*` gzipped valid-schema `properties` & `person_properties` bombs -> 413!
    let mut cap_props_bomb = br#"{"event":"e","distinct_id":"u","properties":{"a":["#.to_vec();
    for i in 0..70_000 {
        if i > 0 {
            cap_props_bomb.push(b',');
        }
        cap_props_bomb.extend_from_slice(b"[0]");
    }
    cap_props_bomb.extend_from_slice(b"]}}");
    let cap_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(&cap_props_bomb))
        .send()
        .await
        .unwrap();
    assert_eq!(cap_bomb_resp.status(), 413);
    let cap_bomb_body: Value = cap_bomb_resp.json().await.unwrap();
    assert_eq!(cap_bomb_body["code"], "payload_too_large");

    let mut flags_props_bomb = br#"{"distinct_id":"u","person_properties":{"a":["#.to_vec();
    for i in 0..70_000 {
        if i > 0 {
            flags_props_bomb.push(b',');
        }
        flags_props_bomb.push(b'0');
    }
    flags_props_bomb.extend_from_slice(b"]}}");
    let flags_bomb_resp = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(&flags_props_bomb))
        .send()
        .await
        .unwrap();
    assert_eq!(flags_bomb_resp.status(), 413);

    // 4. `ApiJson` complexity bomb protection on `/api/auth/login` (node cap) and `/api/admin/projects` (depth > 32)!
    let mut api_node_bomb = br#"{"email":"a@b.c","password":"p","x":["#.to_vec();
    for i in 0..70_000 {
        if i > 0 {
            api_node_bomb.push(b',');
        }
        api_node_bomb.push(b'0');
    }
    api_node_bomb.extend_from_slice(b"]}");
    let login_bomb_resp = srv
        .client
        .post(srv.url("/api/auth/login"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(api_node_bomb.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(login_bomb_resp.status(), 413);
    assert_eq!(
        login_bomb_resp
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        login_bomb_resp
            .headers()
            .get("x-frame-options")
            .and_then(|v| v.to_str().ok()),
        Some("DENY")
    );

    // 4 MiB-capped admin route rejects > MAX_JSON_NODES even though body is only ~140 KiB!
    let admin_node_bomb_resp = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, &env.cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(api_node_bomb)
        .send()
        .await
        .unwrap();
    assert_eq!(admin_node_bomb_resp.status(), 413);

    let deep_payload = format!(
        "{}1{}",
        r#"{"a":"#.repeat(ratata_server::MAX_JSON_DEPTH + 2),
        "}".repeat(ratata_server::MAX_JSON_DEPTH + 2)
    );
    let deep_resp = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, &env.cookie)
        .header(header::CONTENT_TYPE, "application/json")
        .body(deep_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(deep_resp.status(), 413);

    // 5. Global `body_byte_budget` (`12 MiB`) saturation -> 429 Too Many Requests + Retry-After: 1
    //    with `nosniff`, `DENY`, and CORS headers, recovering cleanly on permit release!
    let held_permits = srv
        .state
        .body_byte_budget
        .clone()
        .try_acquire_many_owned((ratata_server::MAX_INFLIGHT_BODY_BYTES - 100) as u32)
        .expect("acquire most of body_byte_budget");

    let saturated_payload = json!({
        "event": "budget_test",
        "distinct_id": "u_budget",
        "properties": { "pad": "x".repeat(400) }
    });
    let sat_pub = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header(header::ORIGIN, "https://app.example.com")
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&saturated_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(sat_pub.status(), 429);
    assert_eq!(
        sat_pub
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    assert_eq!(
        sat_pub
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        sat_pub
            .headers()
            .get("x-frame-options")
            .and_then(|v| v.to_str().ok()),
        Some("DENY")
    );
    assert_eq!(
        sat_pub
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );
    let sat_pub_json: Value = sat_pub.json().await.unwrap();
    assert_eq!(sat_pub_json["code"], "rate_limited");

    let sat_api = srv
        .client
        .post(srv.url("/api/auth/login"))
        .json(&json!({ "email": "a@b.c", "password": "x".repeat(300) }))
        .send()
        .await
        .unwrap();
    assert_eq!(sat_api.status(), 429);
    assert_eq!(
        sat_api
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );

    // Release permits -> immediate recovery and zero semaphore permit leaks!
    drop(held_permits);
    let recovered = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&saturated_payload)
        .send()
        .await
        .unwrap();
    assert_eq!(recovered.status(), 202);

    assert_eq!(
        srv.state.decompress_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_DECOMPRESSIONS
    );
    assert_eq!(
        srv.state.json_parse_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_JSON_PARSES
    );
    assert_eq!(
        srv.state.body_byte_budget.available_permits(),
        ratata_server::MAX_INFLIGHT_BODY_BYTES
    );
    assert_eq!(
        srv.state.large_body_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_LARGE_BODIES
    );
    assert_eq!(
        srv.state.flags_eval_heavy_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_HEAVY_FLAG_EVALS
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn flags_256kib_cap_btreemap_bombs_and_trends_filters_depth_guard() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. `/api/v1/flags/evaluate` exact 256 KiB accepted (200), 256 KiB + 1 B wire & gzip rejected (413 + headers)!
    let prefix = br#"{"distinct_id":"u_exact","person_properties":{"pad":""#;
    let suffix = br#""}}"#;
    let exact_pad_len = ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES - prefix.len() - suffix.len();
    let mut exact_256k = Vec::with_capacity(ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES);
    exact_256k.extend_from_slice(prefix);
    exact_256k.extend(std::iter::repeat_n(b'A', exact_pad_len));
    exact_256k.extend_from_slice(suffix);
    assert_eq!(
        exact_256k.len(),
        ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES
    );

    let mut over_256k = Vec::with_capacity(ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES + 1);
    over_256k.extend_from_slice(prefix);
    over_256k.extend(std::iter::repeat_n(b'A', exact_pad_len + 1));
    over_256k.extend_from_slice(suffix);
    assert_eq!(
        over_256k.len(),
        ratata_server::MAX_FLAGS_EVALUATE_BODY_BYTES + 1
    );

    // Exact 256 KiB uncompressed -> 200 OK
    let ok_wire = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .body(exact_256k.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_wire.status(), 200);

    // Exact 256 KiB gzipped -> 200 OK
    let ok_gz = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(&exact_256k))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_gz.status(), 200);

    // 256 KiB + 1 B uncompressed AND gzipped -> 413 JSON + nosniff + DENY + ACAO: *
    for (label, encoding, body) in [
        ("wire", None, over_256k.clone()),
        ("gzip", Some("gzip"), gzip_bytes(&over_256k)),
    ] {
        let mut req = srv
            .client
            .post(srv.url("/api/v1/flags/evaluate"))
            .header(header::ORIGIN, "https://app.example.com")
            .header("X-Ratata-Api-Key", &env.public_key)
            .header(header::CONTENT_TYPE, "application/json")
            .body(body);
        if let Some(enc) = encoding {
            req = req.header(header::CONTENT_ENCODING, enc);
        }
        let resp = req.send().await.unwrap();
        assert_eq!(
            resp.status(),
            413,
            "flags 256 KiB + 1 ({label}) must return 413"
        );
        assert_eq!(
            resp.headers()
                .get("x-content-type-options")
                .and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        assert_eq!(
            resp.headers()
                .get("x-frame-options")
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        assert_eq!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("*")
        );
        let j: Value = resp.json().await.unwrap();
        assert_eq!(j["code"], "payload_too_large");
    }

    // 2. BTreeMap heap-amplification bombs (`440×29` <= 64 KiB and `1,100×29`) rejected with 413 JSON
    //    on BOTH `/api/v1/flags/evaluate` AND `/api/v1/capture`!
    let chain29 = format!("{}0{}", r#"{"":"#.repeat(29), "}".repeat(29));
    let mut btree_flags = String::from(r#"{"distinct_id":"u","person_properties":{"a":["#);
    for i in 0..440 {
        if i > 0 {
            btree_flags.push(',');
        }
        btree_flags.push_str(&chain29);
    }
    btree_flags.push_str("]}}");
    let flags_btree_resp = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header(header::ORIGIN, "https://app.example.com")
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(btree_flags.as_bytes()))
        .send()
        .await
        .unwrap();
    assert_eq!(flags_btree_resp.status(), 413);
    let flags_btree_json: Value = flags_btree_resp.json().await.unwrap();
    assert_eq!(flags_btree_json["code"], "payload_too_large");

    let mut btree_cap = String::from(r#"{"event":"e","distinct_id":"u","properties":{"a":["#);
    for i in 0..1_100 {
        if i > 0 {
            btree_cap.push(',');
        }
        btree_cap.push_str(&chain29);
    }
    btree_cap.push_str("]}}");
    let cap_btree_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(gzip_bytes(btree_cap.as_bytes()))
        .send()
        .await
        .unwrap();
    assert_eq!(cap_btree_resp.status(), 413);
    let cap_btree_json: Value = cap_btree_resp.json().await.unwrap();
    assert_eq!(cap_btree_json["code"], "payload_too_large");

    // 3. `GET /api/admin/projects/{pid}/analytics/trends?filters=` enforces depth-33 budget -> 413 JSON!
    let deep_filters_encoded = format!(
        "{}1{}",
        "%5B".repeat(ratata_server::MAX_JSON_DEPTH + 1),
        "%5D".repeat(ratata_server::MAX_JSON_DEPTH + 1)
    );
    let trends_deep = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/analytics/trends?filters={deep_filters_encoded}",
            env.project_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(trends_deep.status(), 413);
    let trends_deep_json: Value = trends_deep.json().await.unwrap();
    assert_eq!(trends_deep_json["code"], "payload_too_large");

    // Clean permit release verification across all bounded pools.
    assert_eq!(
        srv.state.flags_eval_heavy_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_HEAVY_FLAG_EVALS
    );
    assert_eq!(
        srv.state.json_parse_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_JSON_PARSES
    );
    assert_eq!(
        srv.state
            .json_work_pool
            .heavy_semaphore()
            .available_permits(),
        1
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn duplicate_batch_key_rejection_and_empty_batch_byte_budget_enforced() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    let ev = r#"{"event":"e","distinct_id":"u"}"#;
    let make_arr = |n: usize| {
        let mut s = String::new();
        for i in 0..n {
            if i > 0 {
                s.push(',');
            }
            s.push_str(ev);
        }
        s
    };
    let arr_5000 = make_arr(5_000);

    // 1. `{"batch":[5,000],"batch":[]}`:
    //    - Unauthenticated -> 401
    //    - Wrong-scope `rat_sk_*` -> 403
    //    - Authenticated `rat_pk_*` -> 413 Payload Too Large (both /batch and /capture)
    let dup_5k_empty = format!(r#"{{"batch":[{arr_5000}],"batch":[]}}"#);
    let dup_5k_empty_gz = gzip_bytes(dup_5k_empty.as_bytes());
    for endpoint in ["/api/v1/batch", "/api/v1/capture"] {
        let unauth = srv
            .client
            .post(srv.url(endpoint))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(dup_5k_empty_gz.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), 401, "unauth dup 5k on {endpoint}");

        let sk_payload = format!(
            r#"{{"api_key":"{}","batch":[{arr_5000}],"batch":[]}}"#,
            env.admin_key
        );
        let wrong_scope = srv
            .client
            .post(srv.url(endpoint))
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(gzip_bytes(sk_payload.as_bytes()))
            .send()
            .await
            .unwrap();
        assert_eq!(
            wrong_scope.status(),
            403,
            "wrong-scope dup 5k on {endpoint}"
        );

        let authed = srv
            .client
            .post(srv.url(endpoint))
            .header("X-Ratata-Api-Key", &env.public_key)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(dup_5k_empty_gz.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(authed.status(), 413, "authed dup 5k on {endpoint}");
        let j: Value = authed.json().await.unwrap();
        assert_eq!(j["code"], "payload_too_large");
    }

    // 2. Both orderings `{"batch":[1],"batch":[5,000]}` and `{"batch":[5,000],"batch":[1]}` -> 413!
    for raw in [
        format!(r#"{{"batch":[{ev}],"batch":[{arr_5000}]}}"#),
        format!(r#"{{"batch":[{arr_5000}],"batch":[{ev}]}}"#),
    ] {
        let resp = srv
            .client
            .post(srv.url("/api/v1/batch"))
            .header("X-Ratata-Api-Key", &env.public_key)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_ENCODING, "gzip")
            .body(gzip_bytes(raw.as_bytes()))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 413);
    }

    // 3. `{"batch":[1],"batch":[]}` -> 400 Bad Request (`duplicate field \`batch\``) on BOTH routes!
    let dup_small = format!(r#"{{"batch":[{ev}],"batch":[]}}"#);
    for endpoint in ["/api/v1/batch", "/api/v1/capture"] {
        let resp = srv
            .client
            .post(srv.url(endpoint))
            .header("X-Ratata-Api-Key", &env.public_key)
            .header(header::CONTENT_TYPE, "application/json")
            .body(dup_small.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "dup small batch on {endpoint}");
        let j: Value = resp.json().await.unwrap();
        assert_eq!(j["code"], "bad_request");
        assert!(
            j["error"].as_str().unwrap_or("").contains("batch"),
            "expected duplicate batch error message, got {j}"
        );
    }

    // 4. `{"batch":[],"junk":"<3.5 MiB>"}` respects BatchWriter byte-budget admission cleanly!
    let empty_junk = format!(r#"{{"batch":[],"junk":"{}"}}"#, "A".repeat(3_500_000));
    let empty_junk_gz = gzip_bytes(empty_junk.as_bytes());

    // When unsaturated -> 202 Accepted (`accepted: 0`), and all queue byte permits release to 0!
    let ok_empty = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(empty_junk_gz.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(ok_empty.status(), 202);
    let ok_json: Value = ok_empty.json().await.unwrap();
    assert_eq!(ok_json["accepted"], 0);
    assert_eq!(srv.state.metrics.snapshot().queue_depth_bytes, 0);

    // When 5 MiB of the 8 MiB queue byte budget is held, the 3.5 MiB empty-batch junk payload
    // (reserving 7 MiB) is rejected immediately with 429 + Retry-After: 1 BEFORE Phase C!
    let held_reservation = srv
        .state
        .batch_writer
        .try_reserve(1, 5 * 1024 * 1024)
        .expect("reserve 5 MiB");
    let sat_empty = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_ENCODING, "gzip")
        .body(empty_junk_gz)
        .send()
        .await
        .unwrap();
    assert_eq!(sat_empty.status(), 429);
    assert_eq!(
        sat_empty
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    drop(held_reservation);

    assert_eq!(srv.state.metrics.snapshot().queue_depth_events, 0);
    assert_eq!(srv.state.metrics.snapshot().queue_depth_bytes, 0);
    assert_eq!(
        srv.state.decompress_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_DECOMPRESSIONS
    );
    assert_eq!(
        srv.state.json_parse_semaphore.available_permits(),
        ratata_server::MAX_CONCURRENT_JSON_PARSES
    );
    assert_eq!(
        srv.state
            .json_work_pool
            .heavy_semaphore()
            .available_permits(),
        1
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn oversized_body_lingering_half_close_avoids_tcp_rst_and_returns_413_json() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;
    let addr = srv.base_url.strip_prefix("http://").unwrap().to_owned();

    // Write a full > 4 MiB JSON body via raw TcpStream BEFORE reading the response.
    // Without RFC 9112 §9.6 lingering half-close, Linux loopback emits TCP RST causing
    // write_all to fail with EPIPE/ECONNRESET (the exact failure mode undici/fetch hits).
    let body_bytes = format!(
        r#"{{"event":"oversized","distinct_id":"u_rst","properties":{{"pad":"{}"}}}}"#,
        "x".repeat(4 * 1024 * 1024 + 16_384)
    );
    let headers = format!(
        "POST /api/v1/capture HTTP/1.1\r\n\
         Host: localhost\r\n\
         X-Ratata-Api-Key: {}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n",
        env.public_key,
        body_bytes.len()
    );

    let mut stream = tokio::net::TcpStream::connect(&addr).await.unwrap();
    stream.write_all(headers.as_bytes()).await.unwrap();
    stream
        .write_all(body_bytes.as_bytes())
        .await
        .expect("full >4 MiB write_all must complete cleanly without EPIPE/ECONNRESET");
    stream.flush().await.unwrap();

    let mut resp_buf = Vec::new();
    stream.read_to_end(&mut resp_buf).await.unwrap();
    let raw = String::from_utf8(resp_buf).unwrap();
    let (head, body) = raw
        .split_once("\r\n\r\n")
        .expect("HTTP response head/body separator");
    assert!(
        head.starts_with("HTTP/1.1 413 "),
        "expected HTTP/1.1 413 response, got:\n{head}"
    );
    let json_body: Value = serde_json::from_str(body).expect("valid JSON 413 response body");
    assert_eq!(json_body["code"], "payload_too_large");

    // Server remains healthy and accepts subsequent valid requests cleanly.
    let ok_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({ "event": "after_linger_413", "distinct_id": "u_ok" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), 202);

    srv.shutdown().await;
}

#[tokio::test]
async fn single_capture_rejects_invalid_event_and_distinct_id_with_400_and_releases_permits() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    let long_event = "e".repeat(257);
    let long_did = "d".repeat(401);
    let invalid_cases = [
        json!({ "event": "", "distinct_id": "u1" }),
        json!({ "event": "   \t\n", "distinct_id": "u1" }),
        json!({ "event": "bad\0event", "distinct_id": "u1" }),
        json!({ "event": long_event, "distinct_id": "u1" }),
        json!({ "event": "valid_ev", "distinct_id": "" }),
        json!({ "event": "valid_ev", "distinct_id": "   \t " }),
        json!({ "event": "valid_ev", "distinct_id": "bad\0did" }),
        json!({ "event": "valid_ev", "distinct_id": long_did }),
    ];

    for payload in invalid_cases {
        let resp = srv
            .client
            .post(srv.url("/api/v1/capture"))
            .header("X-Ratata-Api-Key", &env.public_key)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            400,
            "single /api/v1/capture must return 400 for payload={payload}"
        );
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "bad_request");
    }

    // Batch envelope on BOTH /api/v1/batch and /api/v1/capture preserves partial-batch 202 + warnings!
    for endpoint in ["/api/v1/batch", "/api/v1/capture"] {
        let resp = srv
            .client
            .post(srv.url(endpoint))
            .header("X-Ratata-Api-Key", &env.public_key)
            .json(&json!({
                "batch": [
                    { "event": "", "distinct_id": "u1" },
                    { "event": "batch_ok", "distinct_id": "u1" }
                ]
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 202, "batch envelope on {endpoint}");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["accepted"], 1);
        assert_eq!(body["warnings"].as_array().unwrap().len(), 1);
    }

    // All queue permits released cleanly back to 0.
    let snap = srv.state.metrics.snapshot();
    assert_eq!(snap.queue_depth_events, 0);
    assert_eq!(snap.queue_depth_bytes, 0);

    srv.shutdown().await;
}
