//! Features #19 & #20 End-to-End Integration Tests:
//! - Feature #19 Automated SQLite-to-Tigris Online Backups & Restore:
//!   - `POST /api/admin/backups/run` with empty POST body (no `Content-Type`) AND with JSON body.
//!   - `GET /api/admin/backups` pagination & `backup_type` filtering + strict auth separation.
//!   - Standard Zstd frame check (`zstd::decode_all` -> `SQLite format 3\0`).
//!   - Spawned CLI `ratata-server backup-now` -> wipe -> `ratata-server restore` round-trip
//!     verifying empty-dir without `--force`, populated-dir refusal without `--force`, `--force`
//!     overwrite with stale `-wal`/`-shm` removal, 100% parity (events, persons, groups, flags,
//!     funnels), and `PRAGMA auto_vacuum == 2`.
//!   - Zero-extra-disk streaming `events.db` multipart upload (`create_multipart_upload` ->
//!     multiple `upload_part` -> `complete_multipart_upload`) + full CRC-32 verified restore.
//! - Feature #20 Live Health, Resource & Projected Monthly Cost Telemetry:
//!   - `GET /healthz` strictly 1-key unauthenticated `{ "status": "ok" }`.
//!   - `GET /api/admin/health` auth separation (`401`, `403` for `rat_pk_*` & `rat_mcp_*`, `200` for
//!     `rat_sk_*` & cookie), live RSS/peak/disk/ingest/query latency/Tigris/backups/`< $5/mo` cost,
//!     strict exclusion of `/backups` & `/health` from `query_latency`, and parity with MCP
//!     `get_server_health`.

mod common;

use chrono::{Duration as ChronoDuration, Utc};
use common::s3_mock::{MockS3Server, MOCK_S3_ACCESS_KEY, MOCK_S3_REGION, MOCK_S3_SECRET_KEY};
use common::{bootstrap_project_and_keys, TestServer};
use ratata_core::{IngestBatch, IngestEvent};
use ratata_s3::{S3BlobStore, S3Config};
use ratata_server::{
    restore_from_backup, BackupRunRequest, BackupScope, BackupService, RestoreParams,
};
use ratata_storage::{
    BreakdownType, DateRange, FunnelOrderType, FunnelQuery, FunnelStepSpec, Storage, StorageConfig,
};
use reqwest::header;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tempfile::TempDir;

#[tokio::test]
async fn backups_http_empty_and_json_and_cli_backup_now_restore_full_parity() {
    let mock_s3 = MockS3Server::start().await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    let srv = TestServer::start_with_config(move |cfg| {
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.backup_interval = None;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. Seed rich state: events across yesterday + today, person $identify, B2B group, flag with payload.
    let now = Utc::now();
    let yesterday = now - ChronoDuration::days(1);
    let batch_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "batch": [
                {
                    "event": "$groupidentify",
                    "distinct_id": "alice",
                    "timestamp": yesterday.to_rfc3339(),
                    "properties": {
                        "$group_type": "company",
                        "$group_key": "acme_corp",
                        "$group_set": { "tier": "enterprise" }
                    }
                },
                {
                    "event": "visit",
                    "distinct_id": "anon_alice",
                    "timestamp": yesterday.to_rfc3339(),
                    "properties": { "$groups": { "company": "acme_corp" } }
                },
                {
                    "event": "$identify",
                    "distinct_id": "alice",
                    "timestamp": now.to_rfc3339(),
                    "properties": {
                        "$anon_distinct_id": "anon_alice",
                        "$set": { "role": "founder" }
                    }
                },
                {
                    "event": "checkout",
                    "distinct_id": "alice",
                    "timestamp": now.to_rfc3339(),
                    "properties": { "amount": 499, "$groups": { "company": "acme_corp" } }
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(batch_resp.status(), 202);

    let flag_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{}/flags", env.project_id)))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({
            "key": "restore-flag",
            "name": "Restore Parity Flag",
            "active": true,
            "filters": {
                "groups": [{ "rollout_percentage": 100.0, "properties": [] }],
                "payloads": { "true": { "theme": "amber" } }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(flag_resp.status(), 201);

    // 2. Auth separation on backup endpoints
    for bad_key in [&env.public_key, &env.mcp_key] {
        let r = srv
            .client
            .post(srv.url("/api/admin/backups/run"))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);

        let l = srv
            .client
            .get(srv.url("/api/admin/backups"))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(l.status(), 403);
    }

    // 3. POST /api/admin/backups/run with EMPTY body & NO Content-Type header -> 200 OK!
    let empty_run = srv
        .client
        .post(srv.url("/api/admin/backups/run"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(empty_run.status(), 200);
    let run_json: Value = empty_run.json().await.unwrap();
    assert_eq!(run_json["status"], "succeeded");
    assert_eq!(run_json["core"]["backup_type"], "core");
    assert_eq!(run_json["core"]["status"], "succeeded");
    assert!(run_json["events_exported"].as_u64().unwrap() >= 4);
    let core_key = run_json["core"]["object_key"].as_str().unwrap().to_owned();

    // Verify uploaded core.db.zst is a valid standard RFC 8878 Zstd frame (NO custom dictionary!).
    let raw_zst = mock_s3
        .get_object_bytes(&core_key)
        .expect("core backup uploaded to mock S3");
    let decompressed = zstd::decode_all(raw_zst.as_ref()).expect("standard zstd::decode_all");
    assert_eq!(&decompressed[..16], b"SQLite format 3\0");

    // 4. POST /api/admin/backups/run with explicit JSON `{ "scope": "core" }`
    let json_run = srv
        .client
        .post(srv.url("/api/admin/backups/run"))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({ "scope": "core" }))
        .send()
        .await
        .unwrap();
    assert_eq!(json_run.status(), 200);
    let json_run_val: Value = json_run.json().await.unwrap();
    assert!(json_run_val["events"].as_array().unwrap().is_empty());

    // 5. GET /api/admin/backups with filter
    let list_core: Value = srv
        .client
        .get(srv.url("/api/admin/backups?backup_type=core&limit=10"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_core["total"], 2);

    // Record pre-backup funnel result for exact parity check after restore!
    let funnel_query = FunnelQuery {
        steps: vec![
            FunnelStepSpec {
                event: "visit".to_owned(),
                name: None,
                filters: Vec::new(),
            },
            FunnelStepSpec {
                event: "checkout".to_owned(),
                name: None,
                filters: Vec::new(),
            },
        ],
        range: DateRange::last_30_days(now),
        order_type: FunnelOrderType::Ordered,
        window_seconds: 1_209_600,
        breakdown: None,
        breakdown_type: BreakdownType::Event,
        breakdown_group_type_index: None,
        breakdown_limit: None,
        aggregation_group_type_index: None,
        filters: Vec::new(),
    };
    let orig_funnel = srv
        .state
        .storage
        .query_funnel(env.project_id, &funnel_query, now)
        .unwrap();
    assert_eq!(orig_funnel.steps[0].count, 1);
    assert_eq!(orig_funnel.steps[1].count, 1);

    // 6. Run spawned CLI `ratata-server backup-now` against the live data_dir!
    let bin = env!("CARGO_BIN_EXE_ratata-server").to_owned();
    let orig_data_dir = srv.state.config.data_dir.clone();
    let ep_cli = mock_s3.endpoint.clone();
    let bkt_cli = mock_s3.bucket.clone();
    let backup_out = tokio::task::spawn_blocking(move || {
        Command::new(&bin)
            .arg("backup-now")
            .arg("--data-dir")
            .arg(&orig_data_dir)
            .arg("--s3-endpoint")
            .arg(&ep_cli)
            .arg("--s3-bucket")
            .arg(&bkt_cli)
            .arg("--s3-region")
            .arg(MOCK_S3_REGION)
            .arg("--s3-access-key")
            .arg(MOCK_S3_ACCESS_KEY)
            .arg("--s3-secret-key")
            .arg(MOCK_S3_SECRET_KEY)
            .output()
            .expect("run backup-now CLI")
    })
    .await
    .unwrap();
    assert!(
        backup_out.status.success(),
        "backup-now failed: stderr={}",
        String::from_utf8_lossy(&backup_out.stderr)
    );
    let backup_cli_json: Value =
        serde_json::from_slice(&backup_out.stdout).expect("valid JSON stdout");
    assert_eq!(backup_cli_json["status"], "succeeded");

    // Shut down original server before verifying restore into brand-new directory.
    let _orig_tmp = srv.shutdown().await;

    // 7. Spawn CLI `ratata-server restore` into an EMPTY existing directory WITHOUT `--force` -> MUST SUCCEED!
    let restore_dir = TempDir::new().unwrap();
    let restore_out = {
        let bin = env!("CARGO_BIN_EXE_ratata-server").to_owned();
        let dst = restore_dir.path().to_path_buf();
        let ep = mock_s3.endpoint.clone();
        let bkt = mock_s3.bucket.clone();
        tokio::task::spawn_blocking(move || {
            Command::new(&bin)
                .arg("restore")
                .arg("--data-dir")
                .arg(&dst)
                .arg("--from")
                .arg("latest")
                .arg("--s3-endpoint")
                .arg(&ep)
                .arg("--s3-bucket")
                .arg(&bkt)
                .arg("--s3-region")
                .arg(MOCK_S3_REGION)
                .arg("--s3-access-key")
                .arg(MOCK_S3_ACCESS_KEY)
                .arg("--s3-secret-key")
                .arg(MOCK_S3_SECRET_KEY)
                .output()
                .expect("run restore CLI")
        })
        .await
        .unwrap()
    };
    assert!(
        restore_out.status.success(),
        "restore into empty dir without --force must succeed; stderr={}",
        String::from_utf8_lossy(&restore_out.stderr)
    );
    let restore_json: Value =
        serde_json::from_slice(&restore_out.stdout).expect("valid JSON restore summary");
    assert_eq!(restore_json["status"], "restored");
    assert!(restore_json["events_inserted"].as_u64().unwrap() >= 4);

    // 8. Re-running `restore` into now-populated dir WITHOUT `--force` MUST fail non-zero!
    let refuse_out = {
        let bin = env!("CARGO_BIN_EXE_ratata-server").to_owned();
        let dst = restore_dir.path().to_path_buf();
        let ep = mock_s3.endpoint.clone();
        let bkt = mock_s3.bucket.clone();
        tokio::task::spawn_blocking(move || {
            Command::new(&bin)
                .arg("restore")
                .arg("--data-dir")
                .arg(&dst)
                .arg("--from")
                .arg("latest")
                .arg("--s3-endpoint")
                .arg(&ep)
                .arg("--s3-bucket")
                .arg(&bkt)
                .arg("--s3-region")
                .arg(MOCK_S3_REGION)
                .arg("--s3-access-key")
                .arg(MOCK_S3_ACCESS_KEY)
                .arg("--s3-secret-key")
                .arg(MOCK_S3_SECRET_KEY)
                .output()
                .expect("run restore without force")
        })
        .await
        .unwrap()
    };
    assert!(
        !refuse_out.status.success(),
        "restore into populated dir without --force MUST fail"
    );

    // 9. Plant stale corrupt `-wal`/`-shm` sidecars and run `restore --force` -> MUST succeed cleanly!
    std::fs::write(restore_dir.path().join("core.db-wal"), b"STALE_CORRUPT_WAL").unwrap();
    std::fs::write(restore_dir.path().join("core.db-shm"), b"STALE_CORRUPT_SHM").unwrap();
    std::fs::write(
        restore_dir.path().join("events.db-wal"),
        b"STALE_CORRUPT_WAL",
    )
    .unwrap();
    std::fs::write(
        restore_dir.path().join("events.db-shm"),
        b"STALE_CORRUPT_SHM",
    )
    .unwrap();

    let force_out = {
        let bin = env!("CARGO_BIN_EXE_ratata-server").to_owned();
        let dst = restore_dir.path().to_path_buf();
        let ep = mock_s3.endpoint.clone();
        let bkt = mock_s3.bucket.clone();
        tokio::task::spawn_blocking(move || {
            Command::new(&bin)
                .arg("restore")
                .arg("--data-dir")
                .arg(&dst)
                .arg("--from")
                .arg("latest")
                .arg("--force")
                .arg("--s3-endpoint")
                .arg(&ep)
                .arg("--s3-bucket")
                .arg(&bkt)
                .arg("--s3-region")
                .arg(MOCK_S3_REGION)
                .arg("--s3-access-key")
                .arg(MOCK_S3_ACCESS_KEY)
                .arg("--s3-secret-key")
                .arg(MOCK_S3_SECRET_KEY)
                .output()
                .expect("run restore --force")
        })
        .await
        .unwrap()
    };
    assert!(
        force_out.status.success(),
        "restore --force failed: stderr={}",
        String::from_utf8_lossy(&force_out.stderr)
    );

    // 10. Open restored Storage and assert 100% parity + PRAGMA auto_vacuum == 2!
    let restored = Storage::open(StorageConfig::new(restore_dir.path())).expect("open restored DB");
    let event_count: i64 = restored
        .with_reader(|conn| {
            conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))
                .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(event_count, 4);

    let auto_vac: i64 = restored
        .with_reader(|conn| {
            conn.query_row("PRAGMA events_db.auto_vacuum", [], |r| r.get(0))
                .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(
        auto_vac, 2,
        "restored events.db MUST have auto_vacuum == INCREMENTAL (2)"
    );

    let restored_flags = restored.list_feature_flags(env.project_id, false).unwrap();
    assert_eq!(restored_flags.len(), 1);
    assert_eq!(restored_flags[0].key, "restore-flag");

    let restored_funnel = restored
        .query_funnel(env.project_id, &funnel_query, now)
        .unwrap();
    assert_eq!(restored_funnel.steps[0].count, orig_funnel.steps[0].count);
    assert_eq!(restored_funnel.steps[1].count, orig_funnel.steps[1].count);
}

#[tokio::test]
async fn events_backup_streaming_multipart_upload_zero_temp_files_and_restore() {
    let mock_s3 = MockS3Server::start().await;
    let src_dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(src_dir.path())).unwrap();
    let now = Utc::now();
    let proj = storage
        .create_project(
            &ratata_storage::CreateProjectInput {
                name: "Multipart Test".to_owned(),
                slug: Some("mp-test".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Generate 120 events with pseudo-random hex properties so compressed `.rbin.zst` > 24 KiB.
    let mut batch_events = Vec::with_capacity(120);
    for i in 0..120usize {
        let mut blob = String::new();
        for j in 0..8usize {
            let h = Sha256::digest(format!("mp-{i}-{j}").as_bytes());
            blob.push_str(&hex::encode(h));
        }
        let ev: IngestEvent = serde_json::from_value(json!({
            "event": "bulk_ev",
            "distinct_id": format!("user_{i}"),
            "timestamp": now.to_rfc3339(),
            "properties": { "entropy": blob }
        }))
        .unwrap();
        batch_events.push(ev);
    }
    storage
        .ingest_batch(
            proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: batch_events,
            },
            now,
        )
        .unwrap();

    let s3_store = Arc::new(
        S3BlobStore::new(S3Config::new(
            &mock_s3.endpoint,
            &mock_s3.bucket,
            MOCK_S3_REGION,
            MOCK_S3_ACCESS_KEY,
            MOCK_S3_SECRET_KEY,
        ))
        .unwrap(),
    );

    // Lower single-PUT threshold to 8 KiB so our ~30 KiB compressed stream exercises real S3 Multipart Upload!
    let svc = BackupService::new(storage.clone(), s3_store.clone(), src_dir.path())
        .with_single_put_threshold(8 * 1024);

    let res = svc
        .run_backup(
            BackupRunRequest {
                scope: BackupScope::All,
                date: None,
                force: false,
            },
            false,
        )
        .await
        .unwrap();
    assert_eq!(res.events_exported, 120);
    assert!(
        mock_s3.state.multipart_create_count.load(Ordering::Relaxed) >= 1,
        "expected S3 multipart create for stream exceeding threshold"
    );
    assert!(
        mock_s3.state.multipart_part_count.load(Ordering::Relaxed) >= 2,
        "expected >= 2 uploaded multipart parts"
    );
    assert_eq!(
        mock_s3
            .state
            .multipart_complete_count
            .load(Ordering::Relaxed),
        1
    );

    // Zero leftover temp files in `{src_dir}/tmp`!
    let tmp_entries: Vec<_> = std::fs::read_dir(src_dir.path().join("tmp"))
        .unwrap()
        .flatten()
        .collect();
    assert!(
        tmp_entries.is_empty(),
        "expected 0 leftover temp files after backup, found {tmp_entries:?}"
    );

    // Restore into a fresh directory and verify all 120 multipart-uploaded events round-trip with valid CRC-32!
    let dst_dir = TempDir::new().unwrap();
    let summary = restore_from_backup(RestoreParams {
        data_dir: dst_dir.path().to_path_buf(),
        from: "latest".to_owned(),
        date: None,
        force: false,
        blob_store: s3_store,
    })
    .await
    .unwrap();
    assert_eq!(summary.events_decoded, 120);
    assert_eq!(summary.events_inserted, 120);
}

#[tokio::test]
async fn health_and_cost_telemetry_live_metrics_auth_compression_and_latency_exclusion() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. GET /healthz remains unauthenticated strictly 1-key JSON `{ "status": "ok" }`
    let hz: Value = srv
        .client
        .get(srv.url("/healthz"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hz, json!({ "status": "ok" }));
    assert_eq!(hz.as_object().unwrap().len(), 1);

    // 2. GET /api/admin/health auth isolation
    let unauth = srv
        .client
        .get(srv.url("/api/admin/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    for bad_key in [&env.public_key, &env.mcp_key] {
        let forb = srv
            .client
            .get(srv.url("/api/admin/health"))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .send()
            .await
            .unwrap();
        assert_eq!(forb.status(), 403);
    }

    // 3. Verify M2 Advisory #2 CompressionLayer STILL compresses normal JSON routes (`Accept-Encoding: gzip`)
    let raw_client = reqwest::Client::builder()
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .build()
        .unwrap();
    let proj_gz = raw_client
        .get(srv.url("/api/admin/projects"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .header(header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(proj_gz.status(), 200);
    assert_eq!(
        proj_gz
            .headers()
            .get(header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip"),
        "JSON admin endpoints must remain gzip-compressed"
    );

    // 4. Run a backup FIRST, then query /api/admin/health -> query_latency MUST still be 0!
    //    (Proves `/backups/run` and `/health` are strictly EXCLUDED from query latency!)
    let bkp = srv
        .client
        .post(srv.url("/api/admin/backups/run"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(bkp.status(), 200);

    let h_before: Value = srv
        .client
        .get(srv.url("/api/admin/health"))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(h_before["query_latency"]["sample_count"], 0);
    assert_eq!(h_before["query_latency"]["total_queries"], 0);
    assert_eq!(
        h_before["backups"]["last_core_backup"]["status"],
        "succeeded"
    );
    assert!(h_before["object_storage"]["put_count"].as_u64().unwrap() >= 1);

    // 5. Ingest 5 events + run analytics overview & SQL query -> verify live telemetry increments!
    let cap = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "batch": [
                { "event": "ev1", "distinct_id": "u1" },
                { "event": "ev2", "distinct_id": "u2" },
                { "event": "ev3", "distinct_id": "u3" },
                { "event": "ev4", "distinct_id": "u4" },
                { "event": "ev5", "distinct_id": "u5" }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap.status(), 202);

    let ov = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/analytics/overview",
            env.project_id
        )))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(ov.status(), 200);

    let sql_q = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{}/sql/query", env.project_id)))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .json(&json!({ "sql": "SELECT COUNT(*) FROM events_v" }))
        .send()
        .await
        .unwrap();
    assert_eq!(sql_q.status(), 200);

    let h_after: Value = srv
        .client
        .get(srv.url("/api/admin/health"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert_eq!(h_after["status"], "ok");
    let rss = h_after["memory"]["rss_bytes"].as_u64().unwrap();
    let peak = h_after["memory"]["peak_rss_bytes"].as_u64().unwrap();
    assert!(rss > 0);
    assert!(peak >= rss);
    assert_eq!(h_after["memory"]["limit_bytes"], 268_435_456);
    assert!(h_after["disk"]["core_db_bytes"].as_u64().unwrap() > 0);
    assert!(h_after["disk"]["events_db_bytes"].as_u64().unwrap() > 0);
    assert_eq!(h_after["disk"]["budget_bytes"], 5_000_000_000u64);
    assert_eq!(h_after["ingest"]["total_accepted"], 5);
    assert!(h_after["ingest"]["events_per_sec_10s"].as_f64().unwrap() > 0.0);
    assert_eq!(h_after["query_latency"]["sample_count"], 2);
    assert_eq!(h_after["query_latency"]["total_queries"], 2);
    assert!(h_after["query_latency"]["p95_ms"]
        .as_f64()
        .unwrap()
        .is_finite());
    assert!(
        h_after["object_storage"]["bytes_uploaded"]
            .as_u64()
            .unwrap()
            > 0
    );
    let monthly = h_after["cost"]["projected_monthly_usd"].as_f64().unwrap();
    assert!(
        monthly > 0.0 && monthly < 5.0,
        "expected <$5/mo, got {monthly}"
    );
    assert_eq!(h_after["cost"]["within_budget"], true);

    // 6. Verify MCP `get_server_health` returns the exact same live telemetry!
    let mcp_h = srv
        .client
        .post(srv.url("/mcp"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.mcp_key))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json, text/event-stream")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 77,
            "method": "tools/call",
            "params": { "name": "get_server_health", "arguments": {} }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_h.status(), 200);
    let mcp_val: Value = mcp_h.json().await.unwrap();
    let sc = &mcp_val["result"]["structuredContent"];
    assert_eq!(sc["status"], "ok");
    assert_eq!(sc["ingest"]["total_accepted"], 5);
    assert_eq!(sc["query_latency"]["sample_count"], 2);
    assert_eq!(sc["cost"]["within_budget"], true);

    srv.shutdown().await;
}

#[tokio::test]
async fn backups_zstd_checksum_multi_offset_corruption_integrity_check_and_clean_sidecars() {
    use bytes::Bytes;
    use std::io::Write;

    let mock_s3 = MockS3Server::start().await;
    let src_dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(src_dir.path())).unwrap();
    let now = Utc::now();
    let proj = storage
        .create_project(
            &ratata_storage::CreateProjectInput {
                name: "Integrity Test".to_owned(),
                slug: Some("integrity-test".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Seed multiple distinct event names so `sqlite_autoindex_event_names_1` has real entries.
    let batch: Vec<IngestEvent> = [
        ("$pageview", "u1"),
        ("signup", "u2"),
        ("purchase", "u3"),
        ("checkout_completed", "u4"),
    ]
    .into_iter()
    .map(|(ev, uid)| {
        serde_json::from_value(json!({
            "event": ev,
            "distinct_id": uid,
            "timestamp": now.to_rfc3339(),
            "properties": { "plan": "pro" }
        }))
        .unwrap()
    })
    .collect();
    storage
        .ingest_batch(
            proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch,
            },
            now,
        )
        .unwrap();

    let s3_store = Arc::new(
        S3BlobStore::new(S3Config::new(
            &mock_s3.endpoint,
            &mock_s3.bucket,
            MOCK_S3_REGION,
            MOCK_S3_ACCESS_KEY,
            MOCK_S3_SECRET_KEY,
        ))
        .unwrap(),
    );

    let svc = BackupService::new(storage.clone(), s3_store.clone(), src_dir.path());
    let run = svc
        .run_backup(
            BackupRunRequest {
                scope: BackupScope::All,
                date: None,
                force: false,
            },
            false,
        )
        .await
        .unwrap();
    let core_key = run.core.as_ref().unwrap().object_key.clone();
    let events_key = run.events[0].object_key.clone();

    // 1. Verify RFC 8878 Zstd `Content_Checksum_flag` (bit 2 = 0x04 in Frame_Header_Descriptor at
    //    byte offset 4) is set on BOTH `core.db.zst` and `events/*.rbin.zst`!
    let orig_core_zst = mock_s3
        .get_object_bytes(&core_key)
        .expect("core.db.zst in mock S3");
    let orig_events_zst = mock_s3
        .get_object_bytes(&events_key)
        .expect("events.rbin.zst in mock S3");
    assert_eq!(&orig_core_zst[..4], &[0x28, 0xB5, 0x2F, 0xFD]);
    assert_ne!(
        orig_core_zst[4] & 0x04,
        0,
        "core.db.zst MUST set RFC 8878 Content_Checksum_flag (0x04)"
    );
    assert_eq!(&orig_events_zst[..4], &[0x28, 0xB5, 0x2F, 0xFD]);
    assert_ne!(
        orig_events_zst[4] & 0x04,
        0,
        "events/*.rbin.zst MUST set RFC 8878 Content_Checksum_flag (0x04)"
    );

    // 2. Normal restore leaves a completely clean `data_dir` (ONLY `core.db` and `events.db`,
    //    ZERO `-wal` or `-shm` sidecars, and empty `tmp/`).
    let clean_dir = TempDir::new().unwrap();
    let ok_summary = restore_from_backup(RestoreParams {
        data_dir: clean_dir.path().to_path_buf(),
        from: "latest".to_owned(),
        date: None,
        force: false,
        blob_store: s3_store.clone(),
    })
    .await
    .unwrap();
    assert_eq!(ok_summary.events_inserted, 4);

    let mut top_entries: Vec<String> = std::fs::read_dir(clean_dir.path())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    top_entries.sort();
    assert_eq!(
        top_entries,
        vec!["core.db", "events.db", "tmp"],
        "post-restore data_dir must contain ONLY core.db, events.db, and empty tmp/ (zero -wal/-shm sidecars)"
    );
    assert_eq!(
        std::fs::read_dir(clean_dir.path().join("tmp"))
            .unwrap()
            .count(),
        0
    );

    let sha256_file = |p: &std::path::Path| -> String {
        let bytes = std::fs::read(p).unwrap();
        hex::encode(Sha256::digest(&bytes))
    };
    let existing_core_sha = sha256_file(&clean_dir.path().join("core.db"));
    let existing_events_sha = sha256_file(&clean_dir.path().join("events.db"));

    // 3. Multi-offset single-bit flips across `core.db.zst` (10%, 20%, 50%, 80%, EOF-1) MUST
    //    deterministically fail restore, leave empty dirs clean, and leave `--force` DBs untouched!
    let len = orig_core_zst.len();
    let offsets = [
        len / 10,
        len / 5,
        len / 2,
        (len * 4) / 5,
        len.saturating_sub(1),
    ];
    for offset in offsets {
        let mut corrupted = orig_core_zst.to_vec();
        corrupted[offset] ^= 0x01;
        mock_s3.put_raw_object(&core_key, Bytes::from(corrupted), "application/zstd");

        // 3a. Empty dir restore fails cleanly with zero half-restored DBs or tmp files.
        let empty_dir = TempDir::new().unwrap();
        let err = restore_from_backup(RestoreParams {
            data_dir: empty_dir.path().to_path_buf(),
            from: "latest".to_owned(),
            date: None,
            force: false,
            blob_store: s3_store.clone(),
        })
        .await
        .expect_err(&format!(
            "corrupted core.db.zst at offset {offset}/{len} MUST fail restore"
        ));
        assert!(
            !err.to_string().is_empty(),
            "restore failure must carry diagnostic message"
        );
        assert!(!empty_dir.path().join("core.db").exists());
        assert!(!empty_dir.path().join("events.db").exists());
        assert_eq!(
            std::fs::read_dir(empty_dir.path().join("tmp"))
                .unwrap()
                .count(),
            0
        );

        // 3b. Existing `--force` dir remains 100% byte-identical and clean!
        let _ = restore_from_backup(RestoreParams {
            data_dir: clean_dir.path().to_path_buf(),
            from: "latest".to_owned(),
            date: None,
            force: true,
            blob_store: s3_store.clone(),
        })
        .await
        .expect_err(&format!(
            "corrupted core.db.zst at offset {offset}/{len} MUST fail --force restore"
        ));
        assert_eq!(
            sha256_file(&clean_dir.path().join("core.db")),
            existing_core_sha
        );
        assert_eq!(
            sha256_file(&clean_dir.path().join("events.db")),
            existing_events_sha
        );
        assert_eq!(
            std::fs::read_dir(clean_dir.path().join("tmp"))
                .unwrap()
                .count(),
            0
        );
    }

    // 4. Externally compressed `core.db.zst` WITHOUT a Zstd checksum containing a corrupted
    //    secondary SQLite unique index (`sqlite_autoindex_event_names_1`) that passes
    //    `PRAGMA quick_check` MUST still be rejected by defense-in-depth `PRAGMA integrity_check`!
    let mut raw_core_db = zstd::decode_all(orig_core_zst.as_ref()).unwrap();
    let scratch_dir = TempDir::new().unwrap();
    let scratch_db_path = scratch_dir.path().join("index_corrupt.db");
    std::fs::write(&scratch_db_path, &raw_core_db).unwrap();

    let (page_size, index_rootpage): (usize, usize) = {
        let conn = rusqlite::Connection::open(&scratch_db_path).unwrap();
        let ps: i64 = conn
            .query_row("PRAGMA page_size;", [], |r| r.get(0))
            .unwrap();
        let rp: i64 = conn
            .query_row(
                "SELECT rootpage FROM sqlite_master WHERE type = 'index' AND tbl_name = 'event_names' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        (ps as usize, rp as usize)
    };
    let page_start = (index_rootpage - 1) * page_size;
    let page_end = page_start + page_size;
    let needle = b"$pageview";
    let rel_pos = raw_core_db[page_start..page_end]
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("must locate '$pageview' entry inside sqlite_autoindex_event_names_1 page");
    // Corrupt the indexed key byte while keeping B-tree page framing valid!
    raw_core_db[page_start + rel_pos + 1] = b'X';
    std::fs::write(&scratch_db_path, &raw_core_db).unwrap();

    // Confirm independently that `PRAGMA quick_check` returns "ok" while `PRAGMA integrity_check` fails!
    {
        let conn = rusqlite::Connection::open(&scratch_db_path).unwrap();
        let qc: Vec<String> = {
            let mut s = conn.prepare("PRAGMA quick_check;").unwrap();
            let rows = s
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert_eq!(
            qc,
            vec!["ok".to_owned()],
            "test fixture must pass quick_check so it genuinely tests full PRAGMA integrity_check"
        );
        let ic: Vec<String> = {
            let mut s = conn.prepare("PRAGMA integrity_check;").unwrap();
            let rows = s
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        assert!(
            ic.len() > 1 || ic[0] != "ok",
            "mutated secondary index must fail PRAGMA integrity_check"
        );
    }

    // Compress WITHOUT Zstd content checksum (`Content_Checksum_flag = 0`).
    let mut no_checksum_zst = Vec::new();
    {
        let mut enc = zstd::stream::write::Encoder::new(&mut no_checksum_zst, 3).unwrap();
        enc.include_checksum(false).unwrap();
        enc.write_all(&raw_core_db).unwrap();
        enc.finish().unwrap();
    }
    assert_eq!(no_checksum_zst[4] & 0x04, 0);
    mock_s3.put_raw_object(&core_key, Bytes::from(no_checksum_zst), "application/zstd");

    let ic_err = restore_from_backup(RestoreParams {
        data_dir: clean_dir.path().to_path_buf(),
        from: "latest".to_owned(),
        date: None,
        force: true,
        blob_store: s3_store,
    })
    .await
    .expect_err("externally compressed index-corrupted core.db MUST fail PRAGMA integrity_check");
    assert!(
        ic_err.to_string().contains("PRAGMA integrity_check"),
        "expected PRAGMA integrity_check error, got: {ic_err}"
    );
    assert_eq!(
        sha256_file(&clean_dir.path().join("core.db")),
        existing_core_sha
    );
    assert_eq!(
        sha256_file(&clean_dir.path().join("events.db")),
        existing_events_sha
    );
    assert_eq!(
        std::fs::read_dir(clean_dir.path().join("tmp"))
            .unwrap()
            .count(),
        0
    );
}

#[tokio::test]
async fn backup_service_cancellation_aborts_multipart_marks_failed_and_cleans_tmp() {
    use ratata_storage::BackupStatus;
    use std::time::{Duration, Instant};

    let mock_s3 = MockS3Server::start().await;
    let src_dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(src_dir.path())).unwrap();
    let now = Utc::now();
    let proj = storage
        .create_project(
            &ratata_storage::CreateProjectInput {
                name: "Cancel Backup Test".to_owned(),
                slug: Some("cancel-bkp".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Seed 120 high-entropy events so compressed `.rbin.zst` > 24 KiB (> 3 parts at 8 KiB threshold).
    let mut batch_events = Vec::with_capacity(120);
    for i in 0..120usize {
        let mut blob = String::new();
        for j in 0..8usize {
            let h = Sha256::digest(format!("cancel-mp-{i}-{j}").as_bytes());
            blob.push_str(&hex::encode(h));
        }
        let ev: IngestEvent = serde_json::from_value(json!({
            "event": "cancel_ev",
            "distinct_id": format!("u_{i}"),
            "timestamp": now.to_rfc3339(),
            "properties": { "entropy": blob }
        }))
        .unwrap();
        batch_events.push(ev);
    }
    storage
        .ingest_batch(
            proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: batch_events,
            },
            now,
        )
        .unwrap();

    let s3_store = Arc::new(
        S3BlobStore::new(S3Config::new(
            &mock_s3.endpoint,
            &mock_s3.bucket,
            MOCK_S3_REGION,
            MOCK_S3_ACCESS_KEY,
            MOCK_S3_SECRET_KEY,
        ))
        .unwrap(),
    );
    let svc = BackupService::new(storage.clone(), s3_store, src_dir.path())
        .with_single_put_threshold(8 * 1024);

    // 1. Abort an in-flight S3 Multipart events backup while UploadPart(2) is suspended!
    let (mut part2_entered, part2_release) = mock_s3.hold_on_multipart_part(2);
    let svc_mp = svc.clone();
    let mp_task = tokio::spawn(async move {
        let _ = svc_mp
            .run_backup(
                BackupRunRequest {
                    scope: BackupScope::Events,
                    date: None,
                    force: true,
                },
                false,
            )
            .await;
    });

    tokio::time::timeout(Duration::from_secs(5), part2_entered.wait_for(|&v| v))
        .await
        .expect("multipart upload should reach part 2 within 5s")
        .expect("watch channel open");
    assert_eq!(mock_s3.active_upload_count(), 1);

    // Cancel the backup task mid-multipart upload!
    mp_task.abort();
    let _ = mp_task.await;
    part2_release.notify_waiters();

    // Poll until detached AbortMultipartGuard + BackupStatusGuard finish cleaning up.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let aborts = mock_s3.state.multipart_abort_count.load(Ordering::Relaxed);
        let active = mock_s3.active_upload_count();
        let rows = storage.list_backups(None, 20).unwrap();
        let running = rows
            .iter()
            .filter(|r| r.status == BackupStatus::Running)
            .count();
        if aborts == 1 && active == 0 && running == 0 && !rows.is_empty() {
            assert_eq!(rows[0].status, BackupStatus::Failed);
            assert_eq!(rows[0].error_message.as_deref(), Some("backup cancelled"));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for multipart cancel cleanup: aborts={aborts}, active={active}, running={running}, rows={rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 2. Abort an in-flight core.db backup while `put_file` is suspended -> temp files cleaned
    //    and `'running'` DB row marked `'failed'` (`"backup cancelled"`).
    let (mut core_put_entered, core_put_release) = mock_s3.hold_on_put_prefix("backups/core/");
    let svc_core = svc.clone();
    let core_task = tokio::spawn(async move {
        let _ = svc_core
            .run_backup(
                BackupRunRequest {
                    scope: BackupScope::Core,
                    date: None,
                    force: true,
                },
                false,
            )
            .await;
    });

    tokio::time::timeout(Duration::from_secs(5), core_put_entered.wait_for(|&v| v))
        .await
        .expect("core backup should reach S3 PUT within 5s")
        .expect("watch channel open");

    core_task.abort();
    let _ = core_task.await;
    core_put_release.notify_waiters();

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let rows = storage.list_backups(None, 20).unwrap();
        let running = rows
            .iter()
            .filter(|r| r.status == BackupStatus::Running)
            .count();
        let tmp_count = std::fs::read_dir(src_dir.path().join("tmp"))
            .map(|rd| rd.flatten().count())
            .unwrap_or(0);
        if running == 0 && tmp_count == 0 && rows.len() >= 2 {
            assert_eq!(rows[0].status, BackupStatus::Failed);
            assert_eq!(rows[0].error_message.as_deref(), Some("backup cancelled"));
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for core backup cancel cleanup: running={running}, tmp_count={tmp_count}, rows={rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 3. Subsequent backup succeeds cleanly, proving `run_lock` was released and service recovered.
    let ok = svc
        .run_backup(
            BackupRunRequest {
                scope: BackupScope::All,
                date: None,
                force: true,
            },
            false,
        )
        .await
        .unwrap();
    assert_eq!(ok.status, "succeeded");
    assert_eq!(ok.events_exported, 120);
    assert_eq!(
        std::fs::read_dir(src_dir.path().join("tmp"))
            .unwrap()
            .flatten()
            .count(),
        0
    );
}

#[tokio::test]
async fn single_backup_dr_reconciles_running_metadata_and_startup_cleans_orphans() {
    let mock_s3 = MockS3Server::start().await;
    let s3_ep = mock_s3.endpoint.clone();
    let s3_bucket = mock_s3.bucket.clone();

    // 1. Boot Server #1, seed events, run ONE `POST /api/admin/backups/run` (empty body), stop Server #1.
    let srv1 = TestServer::start_with_config(move |cfg| {
        cfg.s3.endpoint = Some(s3_ep.clone());
        cfg.s3.bucket = Some(s3_bucket.clone());
        cfg.s3.region = MOCK_S3_REGION.to_owned();
        cfg.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
        cfg.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());
        cfg.backup_interval = None;
    })
    .await;
    let env = bootstrap_project_and_keys(&srv1).await;

    assert_eq!(
        srv1.client
            .post(srv1.url("/api/v1/capture"))
            .header("x-ratata-api-key", &env.public_key)
            .json(&json!({
                "event": "dr_reconcile_event",
                "distinct_id": "dr_user_1"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );

    let run_resp = srv1
        .client
        .post(srv1.url("/api/admin/backups/run"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(run_resp.status(), 200);
    let run_val: Value = run_resp.json().await.unwrap();
    assert_eq!(run_val["core"]["status"], "succeeded");
    let expected_core_bytes = run_val["core"]["size_bytes"].as_u64().unwrap();
    assert!(expected_core_bytes > 0);

    let _tmp1 = srv1.shutdown().await;

    // 2. Restore into a brand-new empty directory.
    let restore_dir = TempDir::new().unwrap();
    let s3_store = Arc::new(
        S3BlobStore::new(S3Config::new(
            &mock_s3.endpoint,
            &mock_s3.bucket,
            MOCK_S3_REGION,
            MOCK_S3_ACCESS_KEY,
            MOCK_S3_SECRET_KEY,
        ))
        .unwrap(),
    );
    let summary = restore_from_backup(RestoreParams {
        data_dir: restore_dir.path().to_path_buf(),
        from: "latest".to_owned(),
        date: None,
        force: false,
        blob_store: s3_store,
    })
    .await
    .unwrap();
    assert_eq!(summary.events_inserted, 1);

    // 3. Boot Server #2 directly against the restored data_dir and verify BOTH
    //    `GET /api/admin/backups` AND `GET /api/admin/health` have ZERO `'running'` rows!
    let mut cfg2 = ratata_server::ServerConfig::new(restore_dir.path());
    cfg2.enable_background_tasks = false;
    cfg2.s3.endpoint = Some(mock_s3.endpoint.clone());
    cfg2.s3.bucket = Some(mock_s3.bucket.clone());
    cfg2.s3.region = MOCK_S3_REGION.to_owned();
    cfg2.s3.access_key = Some(MOCK_S3_ACCESS_KEY.to_owned());
    cfg2.s3.secret_key = Some(MOCK_S3_SECRET_KEY.to_owned());

    let state2 = ratata_server::AppState::init(cfg2).await.unwrap();
    let router2 = ratata_server::build_router(state2.clone());
    let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let srv2_task = tokio::spawn(async move {
        let _ = axum::serve(listener2, router2).await;
    });

    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let backups_resp: Value = client
        .get(format!("http://{addr2}/api/admin/backups"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let backups_arr = backups_resp["backups"].as_array().unwrap();
    assert!(
        backups_arr.len() >= 2,
        "expected reconciled core + events backup rows, got {backups_resp}"
    );
    assert!(
        backups_arr.iter().all(|b| b["status"] != "running"),
        "post-DR GET /api/admin/backups MUST have zero 'running' rows: {backups_resp}"
    );

    let health_resp: Value = client
        .get(format!("http://{addr2}/api/admin/health"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let b_health = &health_resp["backups"];
    assert_eq!(b_health["last_core_backup"]["status"], "succeeded");
    assert!(b_health["last_core_backup"]["size_bytes"].as_u64().unwrap() > 0);
    assert!(b_health["last_core_backup"]["finished_at"].is_string());
    assert_eq!(b_health["last_events_backup"]["status"], "succeeded");
    assert!(
        b_health["last_events_backup"]["size_bytes"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert!(b_health["last_events_backup"]["finished_at"].is_string());
    assert!(b_health["succeeded_count"].as_u64().unwrap() >= 2);
    assert!(b_health["total_succeeded_bytes"].as_u64().unwrap() > 0);

    // 4. Plant a simulated SIGKILL orphaned `'running'` row, restart AppState::init, and prove
    //    startup reconciliation marks it `'failed'` (`"interrupted by server restart"`).
    let orphan = state2
        .storage
        .record_backup_started(
            ratata_storage::BackupType::Core,
            "backups/core/2026-12-26.db.zst",
            Utc::now(),
        )
        .unwrap();
    state2.shutdown().await;
    srv2_task.abort();
    drop(state2);

    let mut cfg3 = ratata_server::ServerConfig::new(restore_dir.path());
    cfg3.enable_background_tasks = false;
    let state3 = ratata_server::AppState::init(cfg3).await.unwrap();
    let rows3 = state3.storage.list_backups(None, 20).unwrap();
    assert!(
        rows3
            .iter()
            .all(|r| r.status != ratata_storage::BackupStatus::Running),
        "AppState::init MUST reconcile all orphaned running rows: {rows3:?}"
    );
    let orphan_after = rows3.iter().find(|r| r.id == orphan.id).unwrap();
    assert_eq!(orphan_after.status, ratata_storage::BackupStatus::Failed);
    assert_eq!(
        orphan_after.error_message.as_deref(),
        Some("interrupted by server restart")
    );
    state3.shutdown().await;
}
