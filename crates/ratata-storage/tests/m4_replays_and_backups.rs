//! Integration and property tests for M4 storage extensions:
//! - `Storage::open_readonly` concurrent access & write rejection
//! - `core.db` v4 migration (`idx_replay_segments_staging`, `session_persons`) & query plans
//! - Replay metadata staging, idempotent dedup, atomic `.rpack` compaction commit, list/meta/segments
//! - `$session_id` event correlation across `$identify` merges & fallback window scan
//! - Replay TTL pruning & object-storage byte estimation
//! - Backups metadata, online `VACUUM INTO`, `.rbin` v1 streaming codec (`proptest` + corruption),
//!   UTC day discovery/export, and full disaster-recovery restore round-trip.

#![forbid(unsafe_code)]

use chrono::{Duration, Utc};
use proptest::prelude::*;
use ratata_core::{FlagFilters, IngestBatch, IngestEvent, PropertyMap};
use ratata_storage::{
    decode_rbin_stream, finalize_staged_restore_db, import_rbin_stream_into_events_db,
    open_staged_events_db_for_restore, verify_and_prepare_restored_core_db, BackupStatus,
    BackupType, CompactedSegmentUpdate, CreateFlagInput, CreateProjectInput, RbinDecoder,
    RbinEncoder, RbinEventRow, ReplaysListQuery, SqlParams, SqlQueryRequest,
    StagedReplayChunkInput, Storage, StorageConfig, StorageError, CORE_M4_REPLAY_VERSION,
};
use serde_json::json;
use std::io::Cursor;
use tempfile::TempDir;
use uuid::Uuid;

fn new_project(storage: &Storage, name: &str, now: chrono::DateTime<Utc>) -> i64 {
    storage
        .create_project(
            &CreateProjectInput {
                name: name.to_owned(),
                slug: Some(name.to_ascii_lowercase().replace(' ', "-")),
                timezone: None,
                retention_days: None,
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap()
        .id
}

#[test]
fn open_readonly_runs_concurrently_with_rw_storage_and_rejects_writes() {
    let dir = TempDir::new().unwrap();
    let rw = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = Utc::now();
    let pid = new_project(&rw, "RO Project", now);

    let batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: "ro_user".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        }],
    };
    rw.ingest_batch(pid, &batch, now).unwrap();

    // Open read-only concurrently alongside live RW Storage (simulating `mcp-stdio` + `serve`)!
    let ro = Storage::open_readonly(StorageConfig::new(dir.path())).unwrap();
    assert!(ro.is_readonly());
    assert!(!rw.is_readonly());

    // Reads & SQL Console queries succeed cleanly on read-only handle.
    assert!(ro.get_project(pid).unwrap().is_some());
    let sql_res = ro
        .query_sql(&SqlQueryRequest {
            sql: "SELECT COUNT(*) FROM events_v WHERE project_id = ?1".to_owned(),
            params: SqlParams::Positional(vec![json!(pid)]),
            limit: None,
        })
        .unwrap();
    assert_eq!(sql_res.rows, vec![vec![json!(1)]]);
    assert!(!ro.sql_schema(pid).unwrap().tables.is_empty());

    // ALL write attempts fail cleanly with StorageError::InvalidInput (zero panics!).
    assert!(matches!(
        ro.with_core_writer(|_| Ok(())),
        Err(StorageError::InvalidInput(_))
    ));
    assert!(matches!(
        ro.create_project(
            &CreateProjectInput {
                name: "Fail".to_owned(),
                slug: None,
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        ),
        Err(StorageError::InvalidInput(_))
    ));
    assert!(matches!(
        ro.ingest_batch(pid, &batch, now),
        Err(StorageError::InvalidInput(_))
    ));
    let vac_dest = dir.path().join("ro_should_not_exist.db");
    assert!(matches!(
        ro.vacuum_core_into(&vac_dest),
        Err(StorageError::InvalidInput(_))
    ));
    assert!(!vac_dest.exists());
}

#[test]
fn replays_staging_compaction_events_linkage_across_identify_and_pruning() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let pid = new_project(&storage, "Replay App", now);

    // 1. Verify v4 migration marker & idx_replay_segments_staging query plan!
    storage
        .with_reader(|conn| {
            let v4_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = ?1",
                [CORE_M4_REPLAY_VERSION],
                |r| r.get(0),
            )?;
            assert_eq!(v4_cnt, 1);

            let plan: Vec<String> = conn
                .prepare(
                    "EXPLAIN QUERY PLAN
                     SELECT project_id, session_id FROM replay_segments INDEXED BY idx_replay_segments_staging
                     WHERE object_key LIKE 'staging:%'",
                )?
                .query_map([], |r| r.get(3))?
                .collect::<Result<Vec<_>, _>>()?;
            assert!(
                plan.iter().any(|p| p.contains("idx_replay_segments_staging")),
                "expected partial index idx_replay_segments_staging, got: {plan:?}"
            );
            Ok(())
        })
        .unwrap();

    // 2. Record staged chunks for 2 sessions (session A before events, session B after events)
    let sid_a = *Uuid::now_v7().as_bytes();
    let sid_a_str = Uuid::from_bytes(sid_a).hyphenated().to_string();
    let win_a1 = *Uuid::now_v7().as_bytes();
    let win_a2 = *Uuid::now_v7().as_bytes();

    let out0 = storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: pid,
            session_id: sid_a,
            window_id: win_a1,
            chunk_seq: 0,
            staging_rel_path: "1/a_0.rtrp".to_owned(),
            byte_len: 1_000,
            start_ts_ms: now_ms - 5_000,
            end_ts_ms: now_ms - 3_000,
            platform: 3,     // web
            capture_mode: 2, // web_rrweb_ndjson
            viewport_w: 1440,
            viewport_h: 900,
            has_full_snapshot: true,
            now_ms,
        })
        .unwrap();
    assert!(!out0.deduplicated);

    // Idempotent retry of same (session, window, seq) MUST deduplicate without changing totals!
    let dup0 = storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: pid,
            session_id: sid_a,
            window_id: win_a1,
            chunk_seq: 0,
            staging_rel_path: "1/a_0_retry.rtrp".to_owned(),
            byte_len: 1_000,
            start_ts_ms: now_ms - 5_000,
            end_ts_ms: now_ms - 3_000,
            platform: 3,
            capture_mode: 2,
            viewport_w: 1440,
            viewport_h: 900,
            has_full_snapshot: true,
            now_ms,
        })
        .unwrap();
    assert!(dup0.deduplicated);
    assert_eq!(dup0.object_key, "staging:1/a_0.rtrp");

    // Second chunk on second window
    let out1 = storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: pid,
            session_id: sid_a,
            window_id: win_a2,
            chunk_seq: 0,
            staging_rel_path: "1/a_1.rtrp".to_owned(),
            byte_len: 800,
            start_ts_ms: now_ms - 2_000,
            end_ts_ms: now_ms - 1_000,
            platform: 3,
            capture_mode: 2,
            viewport_w: 1440,
            viewport_h: 900,
            has_full_snapshot: false,
            now_ms,
        })
        .unwrap();
    assert!(!out1.deduplicated);

    // 3. Ingest anonymous event -> $identify merge -> identified event all tagged with $session_id = sid_a!
    let mut p_anon = PropertyMap::new();
    p_anon.insert("$session_id".into(), json!(sid_a_str.to_uppercase())); // uppercase UUID normalized!
    let mut p_ident = PropertyMap::new();
    p_ident.insert("$anon_distinct_id".into(), json!("anon_replay_1"));
    p_ident.insert("$session_id".into(), json!(sid_a_str.clone()));
    let mut p_click = PropertyMap::new();
    p_click.insert("$session_id".into(), json!(sid_a_str.clone()));

    let ev_batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$pageview".to_owned(),
                distinct_id: "anon_replay_1".to_owned(),
                timestamp: Some((now - Duration::milliseconds(4_500)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: p_anon,
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$identify".to_owned(),
                distinct_id: "alice@example.com".to_owned(),
                timestamp: Some((now - Duration::milliseconds(3_500)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: p_ident,
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "button_clicked".to_owned(),
                distinct_id: "alice@example.com".to_owned(),
                timestamp: Some((now - Duration::milliseconds(1_500)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: p_click,
                set: None,
                set_once: None,
            },
        ],
    };
    storage.ingest_batch(pid, &ev_batch, now).unwrap();

    // Verify lazy backfill populated replay_sessions.{person_id, distinct_id} and list_replay_events returns all 3 in chronological order!
    let meta = storage
        .get_replay_meta(pid, sid_a, now_ms)
        .unwrap()
        .expect("session A meta");
    assert!(meta.session.person_id.is_some());
    assert!(meta.session.distinct_id.is_some());
    assert_eq!(meta.session.chunk_count, 2);
    assert_eq!(meta.session.total_bytes, 1_800);
    assert_eq!(meta.session.duration_ms, 4_000);
    assert_eq!(meta.stream_total_bytes, 1_800);
    assert_eq!(meta.windows.len(), 2);
    assert_eq!(meta.segments.len(), 2);
    assert_eq!(meta.segments[0].storage, "staging");

    let synced_events = storage
        .list_replay_events(pid, sid_a, 100, now_ms)
        .unwrap()
        .expect("session A events");
    let ev_names: Vec<&str> = synced_events.iter().map(|e| e.event.as_str()).collect();
    assert_eq!(ev_names, vec!["$pageview", "$identify", "button_clicked"]);

    // 4. Compact staged segments to `.rpack` with Zstd shrinkage (1000 -> 600, 800 -> 500)!
    let staged = storage.list_staged_replay_segments(None).unwrap();
    assert_eq!(staged.len(), 2);
    let rpack_key = "replays/1/2026/12/25/01TESTRPACK.rpack";
    let updated = storage
        .commit_compacted_rpack_segments(
            pid,
            rpack_key,
            &[
                CompactedSegmentUpdate {
                    session_id: sid_a,
                    window_id: win_a1,
                    chunk_seq: 0,
                    byte_offset: 16,
                    byte_len: 600,
                },
                CompactedSegmentUpdate {
                    session_id: sid_a,
                    window_id: win_a2,
                    chunk_seq: 0,
                    byte_offset: 616,
                    byte_len: 500,
                },
            ],
        )
        .unwrap();
    assert_eq!(updated, 2);
    assert!(storage
        .list_staged_replay_segments(None)
        .unwrap()
        .is_empty());

    // Verify exact total_bytes delta adjustment + single-segment lookup + storage byte estimate!
    let meta_after = storage
        .get_replay_meta(pid, sid_a, now_ms)
        .unwrap()
        .unwrap();
    assert_eq!(meta_after.session.total_bytes, 1_100);
    assert_eq!(meta_after.stream_total_bytes, 1_100);
    assert_eq!(meta_after.segments[0].storage, "rpack");
    assert_eq!(meta_after.segments[0].stream_offset, 0);
    assert_eq!(meta_after.segments[1].stream_offset, 600);

    let single_seg = storage
        .get_replay_segment(pid, sid_a, win_a2, 0, now_ms)
        .unwrap()
        .unwrap();
    assert_eq!(single_seg.object_key, rpack_key);
    assert_eq!(single_seg.byte_offset, 616);
    assert_eq!(single_seg.byte_len, 500);
    assert_eq!(
        storage.estimate_object_storage_bytes(now_ms).unwrap(),
        1_100
    );

    // 5. Keyset pagination & filtering via list_replays
    let sid_b = *Uuid::now_v7().as_bytes();
    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: pid,
            session_id: sid_b,
            window_id: [0u8; 16],
            chunk_seq: 0,
            staging_rel_path: "1/b_0.rtrp".to_owned(),
            byte_len: 300,
            start_ts_ms: now_ms - 1_000,
            end_ts_ms: now_ms,
            platform: 1,     // android
            capture_mode: 0, // mobile_wireframe
            viewport_w: 390,
            viewport_h: 844,
            has_full_snapshot: true,
            now_ms,
        })
        .unwrap();

    let page1 = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                limit: Some(1),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert_eq!(page1.items.len(), 1);
    assert!(page1.has_more);
    assert_eq!(page1.items[0].platform, "android");

    let page2 = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                limit: Some(1),
                cursor: page1.next_cursor.clone(),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert_eq!(page2.items.len(), 1);
    assert!(!page2.has_more);
    assert_eq!(page2.items[0].platform, "web");

    // Filter by distinct_id (alice@example.com) finds session A!
    let by_did = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                distinct_id: Some("alice@example.com".to_owned()),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert_eq!(by_did.items.len(), 1);
    assert_eq!(by_did.items[0].session_id, sid_a_str);

    // 6. Prune expired replays (after 8 days -> segments + sessions pruned, staged orphan returned;
    //    after 95 days -> session_persons pruned too!)
    let prune_8d = storage
        .prune_expired_replays(now + Duration::days(8), 100)
        .unwrap();
    assert_eq!(prune_8d.segments_deleted, 3);
    assert_eq!(prune_8d.sessions_deleted, 2);
    assert_eq!(
        prune_8d.orphaned_staging_paths,
        vec!["1/b_0.rtrp".to_owned()]
    );
    assert_eq!(prune_8d.session_persons_deleted, 0);

    let prune_95d = storage
        .prune_expired_replays(now + Duration::days(95), 100)
        .unwrap();
    assert!(prune_95d.session_persons_deleted >= 1);
}

fn arb_rbin_row() -> impl Strategy<Value = RbinEventRow> {
    (
        any::<i64>(),
        1i64..100,
        prop::collection::vec(any::<u8>(), 0..=32),
        1i64..1000,
        1i64..100_000,
        any::<i64>(),
        0i64..10_000,
        [
            any::<Option<i64>>(),
            any::<Option<i64>>(),
            any::<Option<i64>>(),
            any::<Option<i64>>(),
            any::<Option<i64>>(),
        ],
        prop::collection::vec(any::<u8>(), 0..512),
    )
        .prop_map(
            |(
                id,
                project_id,
                uuid,
                event_name_id,
                person_id,
                ts_ms,
                seq,
                group_ids,
                props_zstd,
            )| {
                RbinEventRow {
                    id,
                    project_id,
                    uuid,
                    event_name_id,
                    person_id,
                    ts_ms,
                    seq,
                    group_ids,
                    props_zstd,
                }
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn rbin_v1_codec_round_trips_all_13_columns_and_rejects_bit_flips(
        day_epoch in -10_000i64..100_000,
        rows in prop::collection::vec(arb_rbin_row(), 0..24),
        flip_pos in any::<usize>(),
    ) {
        let mut buf = Vec::new();
        let mut enc = RbinEncoder::new(&mut buf, day_epoch).unwrap();
        for r in &rows {
            enc.write_row(r).unwrap();
        }
        let (_, enc_summary) = enc.finish().unwrap();
        prop_assert_eq!(enc_summary.day_epoch, day_epoch);
        prop_assert_eq!(enc_summary.row_count, rows.len() as u64);

        let mut decoded = Vec::new();
        let dec_summary = decode_rbin_stream(Cursor::new(&buf), |r| {
            decoded.push(r);
            Ok(())
        })
        .unwrap();
        prop_assert_eq!(dec_summary, enc_summary);
        prop_assert_eq!(decoded, rows);

        // Single-bit flip anywhere in the encoded buffer MUST fail verification!
        let mut corrupted = buf.clone();
        let idx = flip_pos % corrupted.len();
        corrupted[idx] ^= 0x01;
        let corrupt_res = decode_rbin_stream(Cursor::new(&corrupted), |_| Ok(()));
        prop_assert!(
            corrupt_res.is_err(),
            "single-bit flip at offset {idx}/{} MUST be rejected",
            corrupted.len()
        );

        // Trailing garbage byte MUST be rejected!
        let mut trailing = buf.clone();
        trailing.push(0x00);
        prop_assert!(decode_rbin_stream(Cursor::new(&trailing), |_| Ok(())).is_err());

        // Truncated buffer MUST be rejected!
        let truncated = &buf[..buf.len() - 1];
        prop_assert!(decode_rbin_stream(Cursor::new(truncated), |_| Ok(())).is_err());
    }
}

#[test]
fn rbin_rejects_reserved_group_mask_bits_and_bad_headers() {
    // 1. Bad header magic
    assert!(RbinDecoder::new(Cursor::new(
        b"NOPE\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
    ))
    .is_err());
    // 2. Bad version
    assert!(RbinDecoder::new(Cursor::new(
        b"RBIN\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
    ))
    .is_err());
    // 3. Reserved header flag set
    assert!(RbinDecoder::new(Cursor::new(
        b"RBIN\x01\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00"
    ))
    .is_err());

    // 4. Reserved upper bits in group_mask (bit 5 set)
    let mut bad = Vec::new();
    let mut enc = RbinEncoder::new(&mut bad, 20_000).unwrap();
    enc.write_row(&RbinEventRow {
        id: 1,
        project_id: 1,
        uuid: vec![1u8; 16],
        event_name_id: 1,
        person_id: 1,
        ts_ms: 1_000,
        seq: 0,
        group_ids: [None; 5],
        props_zstd: vec![],
    })
    .unwrap();
    let (_, _) = enc.finish().unwrap();
    // Offset of group_mask: 16 (header) + 1 (tag) + 8 (id) + 8 (proj) + 1 (uuid_len) + 16 (uuid) + 32 (4xi64) = 82
    bad[82] |= 0b0010_0000;
    assert!(decode_rbin_stream(Cursor::new(&bad), |_| Ok(())).is_err());
}

#[test]
fn full_backup_vacuum_into_rbin_zst_export_and_restore_round_trip() {
    let src_dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(src_dir.path())).unwrap();
    let day1 = chrono::DateTime::parse_from_rfc3339("2026-12-20T10:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day2 = chrono::DateTime::parse_from_rfc3339("2026-12-25T15:30:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let pid = new_project(&storage, "DR Prod", day1);

    // Seed feature flag + multi-day events with B2B group!
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "dr-flag".to_owned(),
                name: Some("DR Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters::default(),
            },
            day1,
        )
        .unwrap();

    for (i, ts) in [day1, day2].into_iter().enumerate() {
        let mut props = PropertyMap::new();
        props.insert("day_idx".into(), json!(i));
        props.insert("$groups".into(), json!({ "company": "acme" }));
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "checkout".to_owned(),
                distinct_id: format!("user_{i}"),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(i as u64),
                properties: props,
                set: None,
                set_once: None,
            }],
        };
        storage.ingest_batch(pid, &batch, ts).unwrap();
    }

    // Record backup metadata & verify health summary + succeeded event keys
    let b_core = storage
        .record_backup_started(BackupType::Core, "backups/core/2026-12-25.db.zst", day2)
        .unwrap();
    assert_eq!(b_core.status, BackupStatus::Running);
    let b_core_done = storage
        .record_backup_finished(b_core.id, BackupStatus::Succeeded, 4096, None, day2)
        .unwrap();
    assert_eq!(b_core_done.status, BackupStatus::Succeeded);
    assert_eq!(b_core_done.size_bytes, 4096);

    let b_ev = storage
        .record_backup_started(
            BackupType::Events,
            "backups/events/2026-12-20.rbin.zst",
            day2,
        )
        .unwrap();
    storage
        .record_backup_finished(b_ev.id, BackupStatus::Succeeded, 2048, None, day2)
        .unwrap();

    let summary = storage.backup_health_summary().unwrap();
    assert_eq!(summary.total_count, 2);
    assert_eq!(summary.succeeded_count, 2);
    assert_eq!(summary.failed_count, 0);
    assert_eq!(summary.total_succeeded_bytes, 6144);
    assert!(summary.last_core_backup.is_some());
    assert!(summary.last_events_backup.is_some());
    assert_eq!(storage.list_backups(None, 10).unwrap().len(), 2);
    assert!(storage
        .list_succeeded_event_backup_keys()
        .unwrap()
        .contains("backups/events/2026-12-20.rbin.zst"));

    // Online VACUUM INTO + standard Zstd compression
    let scratch_dir = TempDir::new().unwrap();
    let core_raw = scratch_dir.path().join("core_backup.db");
    storage.vacuum_core_into(&core_raw).unwrap();
    let core_zst = zstd::encode_all(std::fs::File::open(&core_raw).unwrap(), 3).unwrap();

    // Discover populated UTC day epochs and export each day to `.rbin.zst`!
    let days = storage.discover_event_day_epochs().unwrap();
    assert_eq!(
        days,
        vec![
            day1.timestamp_millis().div_euclid(86_400_000),
            day2.timestamp_millis().div_euclid(86_400_000),
        ]
    );

    let mut exported_zst_days: Vec<Vec<u8>> = Vec::new();
    for day_epoch in &days {
        let mut encoder = zstd::stream::write::Encoder::new(Vec::new(), 3).unwrap();
        let rows_exported = storage
            .export_events_day_to_rbin(*day_epoch, &mut encoder)
            .unwrap();
        assert_eq!(rows_exported, 1);
        exported_zst_days.push(encoder.finish().unwrap());
    }

    // Restore into a completely fresh data directory using our synchronous restore helpers!
    let dst_dir = TempDir::new().unwrap();
    let staged_core = dst_dir.path().join("staged_core.db");
    let staged_events = dst_dir.path().join("staged_events.db");

    std::fs::write(
        &staged_core,
        zstd::decode_all(Cursor::new(&core_zst)).unwrap(),
    )
    .unwrap();
    verify_and_prepare_restored_core_db(&staged_core).unwrap();

    let mut ev_conn = open_staged_events_db_for_restore(&staged_events).unwrap();
    for day_zst in &exported_zst_days {
        let decoder = zstd::stream::read::Decoder::new(Cursor::new(day_zst)).unwrap();
        let stats = import_rbin_stream_into_events_db(&mut ev_conn, decoder).unwrap();
        assert_eq!(stats.rows_decoded, 1);
        assert_eq!(stats.rows_inserted, 1);
        assert_eq!(stats.rows_deduplicated, 0);
    }
    // Re-importing same day is 100% idempotent via event_dedup!
    let dup_decoder = zstd::stream::read::Decoder::new(Cursor::new(&exported_zst_days[0])).unwrap();
    let dup_stats = import_rbin_stream_into_events_db(&mut ev_conn, dup_decoder).unwrap();
    assert_eq!(dup_stats.rows_inserted, 0);
    assert_eq!(dup_stats.rows_deduplicated, 1);

    finalize_staged_restore_db(ev_conn, &staged_events).unwrap();

    // Atomic swap into final names & reopen via Storage::open (verifies auto_vacuum == 2 & full parity!)
    std::fs::rename(&staged_core, dst_dir.path().join("core.db")).unwrap();
    std::fs::rename(&staged_events, dst_dir.path().join("events.db")).unwrap();

    let restored = Storage::open(StorageConfig::new(dst_dir.path())).unwrap();
    assert!(restored.get_feature_flag(pid, "dr-flag").unwrap().is_some());
    let sql_cnt = restored
        .query_sql(&SqlQueryRequest {
            sql: "SELECT COUNT(*) FROM events_v WHERE project_id = ?1".to_owned(),
            params: SqlParams::Positional(vec![json!(pid)]),
            limit: None,
        })
        .unwrap();
    assert_eq!(sql_cnt.rows, vec![vec![json!(2)]]);
}

#[test]
fn online_vacuum_core_into_succeeds_under_concurrent_writes_and_fallback_replay_events_works() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let pid = new_project(&storage, "Concurrent Backup", now);

    // 1. Seed a replay session with zero session_persons rows to verify bounded idx_events_proj_type_ts fallback.
    let sid = *Uuid::now_v7().as_bytes();
    let sid_str = Uuid::from_bytes(sid).hyphenated().to_string();
    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: pid,
            session_id: sid,
            window_id: [0u8; 16],
            chunk_seq: 0,
            staging_rel_path: "1/fb_0.rtrp".to_owned(),
            byte_len: 128,
            start_ts_ms: now_ms - 1_000,
            end_ts_ms: now_ms + 1_000,
            platform: 3,
            capture_mode: 2,
            viewport_w: 1280,
            viewport_h: 720,
            has_full_snapshot: true,
            now_ms,
        })
        .unwrap();
    let mut props = PropertyMap::new();
    props.insert("$session_id".into(), json!(sid_str));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "fallback_click".to_owned(),
                    distinct_id: "fb_user".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();
    // Manually clear session_persons & replay_sessions.person_id to force fallback path!
    storage
        .with_core_writer(|conn| {
            conn.execute_batch(
                "DELETE FROM session_persons;
                 UPDATE replay_sessions SET person_id = NULL, distinct_id = NULL;",
            )?;
            Ok(())
        })
        .unwrap();
    let fallback_events = storage
        .list_replay_events(pid, sid, 50, now_ms)
        .unwrap()
        .unwrap();
    assert_eq!(fallback_events.len(), 1);
    assert_eq!(fallback_events[0].event, "fallback_click");

    // 2. Concurrent live writes while online vacuum_core_into runs in parallel!
    let writer_storage = storage.clone();
    let writer_handle = std::thread::spawn(move || {
        for i in 0..20 {
            let b = IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "concurrent_ev".to_owned(),
                    distinct_id: format!("u_{i}"),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(i),
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                }],
            };
            writer_storage.ingest_batch(pid, &b, now).unwrap();
        }
    });

    let vac_dir = TempDir::new().unwrap();
    let vac_path = vac_dir.path().join("online_vac.db");
    storage.vacuum_core_into(&vac_path).unwrap();
    writer_handle.join().unwrap();

    verify_and_prepare_restored_core_db(&vac_path).unwrap();
}

#[test]
fn list_replays_enforces_conjunctive_and_for_combined_person_id_and_distinct_id() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let pid = new_project(&storage, "Conjunctive Filter App", now);

    // Record replays for Alice (linked to anon_alice -> $identify -> alice@example.com) and Bob!
    let sid_alice = *Uuid::now_v7().as_bytes();
    let sid_alice_str = Uuid::from_bytes(sid_alice).hyphenated().to_string();
    let sid_bob = *Uuid::now_v7().as_bytes();
    let sid_bob_str = Uuid::from_bytes(sid_bob).hyphenated().to_string();

    for (sid, path, offset_ms) in [
        (sid_alice, "1/alice_0.rtrp", 3_000i64),
        (sid_bob, "1/bob_0.rtrp", 1_000i64),
    ] {
        storage
            .record_staged_replay_chunk(&StagedReplayChunkInput {
                project_id: pid,
                session_id: sid,
                window_id: [0u8; 16],
                chunk_seq: 0,
                staging_rel_path: path.to_owned(),
                byte_len: 256,
                start_ts_ms: now_ms - offset_ms,
                end_ts_ms: now_ms - offset_ms + 500,
                platform: 3,
                capture_mode: 2,
                viewport_w: 1280,
                viewport_h: 720,
                has_full_snapshot: true,
                now_ms,
            })
            .unwrap();
    }

    let mut p_alice_anon = PropertyMap::new();
    p_alice_anon.insert("$session_id".into(), json!(sid_alice_str.clone()));
    let mut p_alice_ident = PropertyMap::new();
    p_alice_ident.insert("$anon_distinct_id".into(), json!("anon_alice"));
    p_alice_ident.insert("$session_id".into(), json!(sid_alice_str.clone()));
    let mut p_bob = PropertyMap::new();
    p_bob.insert("$session_id".into(), json!(sid_bob_str.clone()));

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "anon_alice".to_owned(),
                        timestamp: Some((now - Duration::milliseconds(2_800)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: p_alice_anon,
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "alice@example.com".to_owned(),
                        timestamp: Some((now - Duration::milliseconds(2_600)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: p_alice_ident,
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "bob@example.com".to_owned(),
                        timestamp: Some((now - Duration::milliseconds(800)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(3),
                        properties: p_bob,
                        set: None,
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    let alice_pid = storage
        .get_replay_meta(pid, sid_alice, now_ms)
        .unwrap()
        .unwrap()
        .session
        .person_id
        .expect("alice person_id");
    let bob_pid = storage
        .get_replay_meta(pid, sid_bob, now_ms)
        .unwrap()
        .unwrap()
        .session
        .person_id
        .expect("bob person_id");
    assert_ne!(alice_pid, bob_pid);

    // Mismatched person_id + distinct_id MUST return 0 items (strict AND, never OR!).
    let mismatch_ab = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                person_id: Some(alice_pid),
                distinct_id: Some("bob@example.com".to_owned()),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert!(
        mismatch_ab.items.is_empty(),
        "combined alice_pid + bob distinct_id must return empty, got {:?}",
        mismatch_ab.items
    );

    let mismatch_ba = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                person_id: Some(bob_pid),
                distinct_id: Some("alice@example.com".to_owned()),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert!(mismatch_ba.items.is_empty());

    let mismatch_unknown = storage
        .list_replays(
            pid,
            &ReplaysListQuery {
                person_id: Some(alice_pid),
                distinct_id: Some("nobody@example.com".to_owned()),
                ..Default::default()
            },
            now_ms,
        )
        .unwrap();
    assert!(mismatch_unknown.items.is_empty());

    // Matching person_id + distinct_id (post-$identify AND pre-merge anon_alice) MUST return Alice's replay!
    for valid_did in ["alice@example.com", "anon_alice"] {
        let matched = storage
            .list_replays(
                pid,
                &ReplaysListQuery {
                    person_id: Some(alice_pid),
                    distinct_id: Some(valid_did.to_owned()),
                    ..Default::default()
                },
                now_ms,
            )
            .unwrap();
        assert_eq!(matched.items.len(), 1);
        assert_eq!(matched.items[0].session_id, sid_alice_str);
    }
}

#[test]
fn backup_metadata_reconciliation_cleans_captured_running_and_startup_orphans() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let t0 = Utc::now() - Duration::minutes(10);
    let t1 = Utc::now();

    // 1. Seed a stale prior `'running'` row plus the active core `'running'` row (captured by VACUUM INTO).
    let stale_ev = storage
        .record_backup_started(BackupType::Events, "backups/events/2026-12-23.rbin.zst", t0)
        .unwrap();
    let active_core = storage
        .record_backup_started(BackupType::Core, "backups/core/2026-12-25.db.zst", t0)
        .unwrap();

    // Snapshot via VACUUM INTO so the snapshot captures both `'running'` rows.
    let staged_core = dir.path().join("staged_core_reconcile.db");
    storage.vacuum_core_into(&staged_core).unwrap();
    verify_and_prepare_restored_core_db(&staged_core).unwrap();

    // Reconcile restored backup metadata!
    ratata_storage::reconcile_restored_backup_metadata(
        &staged_core,
        "backups/core/2026-12-25.db.zst",
        12_345,
        &[
            ("backups/events/2026-12-24.rbin.zst".to_owned(), 4_567),
            ("backups/events/2026-12-25.rbin.zst".to_owned(), 8_910),
        ],
        t1,
    )
    .unwrap();

    // Open reconciled DB into a fresh Storage dir and verify ZERO `'running'` rows remain!
    let restored_dir = TempDir::new().unwrap();
    std::fs::copy(&staged_core, restored_dir.path().join("core.db")).unwrap();
    let restored = Storage::open(StorageConfig::new(restored_dir.path())).unwrap();
    let rows = restored.list_backups(None, 50).unwrap();
    assert!(
        rows.iter().all(|r| r.status != BackupStatus::Running),
        "reconciled restored DB MUST have zero running backup rows: {rows:?}"
    );
    let core_row = rows
        .iter()
        .find(|r| r.id == active_core.id)
        .expect("reconciled core row");
    assert_eq!(core_row.status, BackupStatus::Succeeded);
    assert_eq!(core_row.size_bytes, 12_345);
    assert!(core_row.finished_at.is_some());

    let stale_row = rows
        .iter()
        .find(|r| r.id == stale_ev.id)
        .expect("reconciled stale running row");
    assert_eq!(stale_row.status, BackupStatus::Failed);
    assert_eq!(
        stale_row.error_message.as_deref(),
        Some("interrupted prior to backup snapshot")
    );

    let health = restored.backup_health_summary().unwrap();
    assert_eq!(health.succeeded_count, 3);
    assert_eq!(health.failed_count, 1);
    assert_eq!(health.total_succeeded_bytes, 12_345 + 4_567 + 8_910);
    assert_eq!(
        health.last_core_backup.as_ref().map(|b| b.status),
        Some(BackupStatus::Succeeded)
    );
    assert_eq!(
        health.last_events_backup.as_ref().map(|b| b.status),
        Some(BackupStatus::Succeeded)
    );

    // 2. Startup orphan reconciliation marks leftover `'running'` rows on live Storage as `'failed'`.
    let reconciled = storage.reconcile_orphaned_running_backups(t1).unwrap();
    assert_eq!(reconciled, 2);
    let live_rows = storage.list_backups(None, 50).unwrap();
    assert!(live_rows.iter().all(|r| r.status == BackupStatus::Failed));
    assert!(live_rows
        .iter()
        .all(|r| r.error_message.as_deref() == Some("interrupted by server restart")));
    assert_eq!(storage.reconcile_orphaned_running_backups(t1).unwrap(), 0);
}
