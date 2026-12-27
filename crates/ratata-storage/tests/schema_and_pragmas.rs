//! Verification of split SQLite WAL PRAGMAs, strict 2-index invariant on `events.db.events`,
//! `SQLITE_INNOCUOUS` UDFs + `events_v` under `query_only = 1` & `trusted_schema = 0`,
//! `EXPLAIN QUERY PLAN` zero-scan / zero-temp-B-tree proofs, `PropsCodec` compression ratio
//! & zip-bomb rejection, and batched retention pruning preserving permanent rollups.

use chrono::{DateTime, Duration, Utc};
use ratata_core::{
    ExperimentMetricType, ExperimentStatus, ExperimentVariantSpec, IngestBatch, IngestEvent,
    PropertyMap,
};
use ratata_storage::{
    configure_readonly_attached_conn, AcquisitionDimensions, BreakdownType, CohortDefinition,
    CreateCohortInput, CreateExperimentInput, CreateProjectInput, DateRange,
    ExperimentResultsQuery, ExperimentStatsPayload, OverviewQuery, PrecompressedEventRow,
    PropsCodec, RetentionQuery, RetentionType, RetentionWindowType, SeedPersonRow, Storage,
    StorageConfig, StorageError, TimeInterval, TrendsMath, TrendsQuery, TAG_RAW, TAG_ZSTD_DICT_V1,
    TAG_ZSTD_PLAIN,
};
use rusqlite::{params, Connection, OpenFlags};
use serde_json::json;
use tempfile::TempDir;
use uuid::Uuid;

fn test_storage() -> (TempDir, Storage) {
    let dir = TempDir::new().expect("create temp dir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    (dir, storage)
}

fn explain_plan(conn: &Connection, sql: &str) -> Vec<String> {
    let mut stmt = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .expect("prepare EXPLAIN QUERY PLAN");
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(3))
        .expect("query EXPLAIN")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect EXPLAIN");
    rows
}

fn explain_plan_params<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Vec<String> {
    let mut stmt = conn
        .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
        .expect("prepare EXPLAIN QUERY PLAN");
    let rows = stmt
        .query_map(params, |r| r.get::<_, String>(3))
        .expect("query EXPLAIN")
        .collect::<Result<Vec<_>, _>>()
        .expect("collect EXPLAIN");
    rows
}

fn assert_stat1_loaded(conn: &Connection, phase: &str) {
    let stat1_rows: i64 = conn
        .query_row("SELECT COUNT(*) FROM sqlite_stat1", [], |r| r.get(0))
        .expect("query sqlite_stat1");
    assert!(
        stat1_rows > 0,
        "[{phase}] expected sqlite_stat1 to be populated & loaded before EQP, got {stat1_rows}"
    );
}

fn assert_dpr_read_plans(conn: &Connection, ctx: &str, project_id: i64, today_epoch: i64) {
    let wau_from = today_epoch - 6;
    let mau_from = today_epoch - 29;

    // 1. Bound-parameter EQP (exact verbatim SQL from overview.rs & trends.rs, exercising SQLITE_ENABLE_STAT4!)
    let param_checks: [(&str, Vec<String>, &str, bool); 5] = [
        (
            "DAU (bound params)",
            explain_plan_params(
                conn,
                "SELECT COUNT(*)
                 FROM daily_person_rollups NOT INDEXED
                 WHERE project_id = ?1 AND day_epoch = ?2",
                params![project_id, today_epoch],
            ),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch=?)",
            true,
        ),
        (
            "WAU (bound params)",
            explain_plan_params(
                conn,
                "SELECT COUNT(DISTINCT person_id)
                 FROM daily_person_rollups NOT INDEXED
                 WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                params![project_id, wau_from, today_epoch],
            ),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            false,
        ),
        (
            "MAU (bound params)",
            explain_plan_params(
                conn,
                "SELECT COUNT(DISTINCT person_id)
                 FROM daily_person_rollups NOT INDEXED
                 WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                params![project_id, mau_from, today_epoch],
            ),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            false,
        ),
        (
            "overview single streaming scan (bound params)",
            explain_plan_params(
                conn,
                "SELECT day_epoch, person_id
                 FROM daily_person_rollups NOT INDEXED
                 WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                params![project_id, mau_from, today_epoch],
            ),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            true,
        ),
        (
            "dau_by_day / trends.rs (bound params)",
            explain_plan_params(
                conn,
                "SELECT day_epoch, COUNT(*)
                 FROM daily_person_rollups NOT INDEXED
                 WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3
                 GROUP BY day_epoch",
                params![project_id, mau_from, today_epoch],
            ),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            true,
        ),
    ];

    // 2. Literal EQP (exact SQL with constant predicates)
    let dau_lit = format!(
        "SELECT COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = {project_id} AND day_epoch = {today_epoch}"
    );
    let wau_lit = format!(
        "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = {project_id} AND day_epoch BETWEEN {wau_from} AND {today_epoch}"
    );
    let mau_lit = format!(
        "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = {project_id} AND day_epoch BETWEEN {mau_from} AND {today_epoch}"
    );
    let stream_lit = format!(
        "SELECT day_epoch, person_id FROM daily_person_rollups NOT INDEXED WHERE project_id = {project_id} AND day_epoch BETWEEN {mau_from} AND {today_epoch}"
    );
    let series_lit = format!(
        "SELECT day_epoch, COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = {project_id} AND day_epoch BETWEEN {mau_from} AND {today_epoch} GROUP BY day_epoch"
    );
    let lit_checks: [(&str, Vec<String>, &str, bool); 5] = [
        (
            "DAU (literal)",
            explain_plan(conn, &dau_lit),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch=?)",
            true,
        ),
        (
            "WAU (literal)",
            explain_plan(conn, &wau_lit),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            false,
        ),
        (
            "MAU (literal)",
            explain_plan(conn, &mau_lit),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            false,
        ),
        (
            "overview single streaming scan (literal)",
            explain_plan(conn, &stream_lit),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            true,
        ),
        (
            "dau_by_day / trends.rs (literal)",
            explain_plan(conn, &series_lit),
            "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
            true,
        ),
    ];

    for (label, rows, expected, forbid_temp) in param_checks.into_iter().chain(lit_checks) {
        let plan = rows.join(" | ");
        assert!(
            !plan.contains("SCAN ")
                && !plan.contains("ANY(")
                && !plan.contains("idx_daily_person_rollups_person_proj"),
            "[{ctx}] {label} regressed! Plan: {plan}"
        );
        if forbid_temp {
            assert!(
                !plan.contains("USE TEMP B-TREE"),
                "[{ctx}] {label} triggered USE TEMP B-TREE! Plan: {plan}"
            );
        }
        assert!(
            plan.contains(expected),
            "[{ctx}] {label} expected '{expected}', got: {plan}"
        );
    }
}

fn assert_dpr_merge_plans(
    conn: &Connection,
    ctx: &str,
    project_id: i64,
    primary_pid: i64,
    secondary_pid: i64,
) {
    let ins_lit = format!(
        "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
         SELECT project_id, day_epoch, {primary_pid}
         FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
         WHERE project_id = {project_id} AND person_id = {secondary_pid}"
    );
    let del_lit = format!(
        "DELETE FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
         WHERE project_id = {project_id} AND person_id = {secondary_pid}"
    );

    let checks = [
        (
            "merge INSERT..SELECT (bound params)",
            explain_plan_params(
                conn,
                "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                 SELECT project_id, day_epoch, ?1
                 FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
                 WHERE project_id = ?2 AND person_id = ?3",
                params![primary_pid, project_id, secondary_pid],
            ),
        ),
        (
            "merge DELETE (bound params)",
            explain_plan_params(
                conn,
                "DELETE FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
                 WHERE project_id = ?1 AND person_id = ?2",
                params![project_id, secondary_pid],
            ),
        ),
        (
            "merge INSERT..SELECT (literal)",
            explain_plan(conn, &ins_lit),
        ),
        ("merge DELETE (literal)", explain_plan(conn, &del_lit)),
    ];

    for (label, rows) in checks {
        let plan = rows.join(" | ");
        assert!(
            !plan.contains("SCAN ")
                && !plan.contains("ANY(")
                && !plan.contains("USING PRIMARY KEY (project_id=?)"),
            "[{ctx}] {label} regressed! Plan: {plan}"
        );
        assert!(
            plan.contains(
                "COVERING INDEX idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)"
            ),
            "[{ctx}] {label} expected covering index seek, got: {plan}"
        );
    }
}

#[test]
fn verifies_exact_pragmas_and_directory_creation() {
    let (dir, storage) = test_storage();
    assert!(dir.path().join("tmp").is_dir(), "data_dir/tmp must exist");
    assert!(storage.core_db_path().is_file(), "core.db must exist");
    assert!(storage.events_db_path().is_file(), "events.db must exist");

    // 1. Check core_writer PRAGMAs
    storage
        .with_core_writer(|conn| {
            let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0))?;
            let journal_mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?;
            let mmap_size: i64 = conn.query_row("PRAGMA mmap_size", [], |r| r.get(0))?;
            let temp_store: i64 = conn.query_row("PRAGMA temp_store", [], |r| r.get(0))?;
            let cache_size: i64 = conn.query_row("PRAGMA cache_size", [], |r| r.get(0))?;
            let jsl: i64 = conn.query_row("PRAGMA journal_size_limit", [], |r| r.get(0))?;
            let fk: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;

            assert_eq!(page_size, 4096);
            assert_eq!(journal_mode.to_lowercase(), "wal");
            assert_eq!(mmap_size, 0);
            assert_eq!(temp_store, 1); // FILE
            assert_eq!(cache_size, -8192);
            assert_eq!(jsl, 67_108_864);
            assert_eq!(fk, 1);
            Ok(())
        })
        .expect("check core_writer pragmas");

    // 2. Check events.db PRAGMAs directly via read-only inspect + reader attachment
    {
        let ev_conn =
            Connection::open_with_flags(storage.events_db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
                .expect("open events.db ro");
        let auto_vac: i64 = ev_conn
            .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
            .unwrap();
        let page_size: i64 = ev_conn
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .unwrap();
        let journal_mode: String = ev_conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            auto_vac, 2,
            "events.db must use auto_vacuum=INCREMENTAL (2)"
        );
        assert_eq!(page_size, 4096);
        assert_eq!(journal_mode.to_lowercase(), "wal");
    }

    // 3. Check reader_pool PRAGMAs (BOTH main and attached events_db!)
    storage
        .with_reader(|conn| {
            let main_mmap: i64 = conn.query_row("PRAGMA main.mmap_size", [], |r| r.get(0))?;
            let ev_mmap: i64 = conn.query_row("PRAGMA events_db.mmap_size", [], |r| r.get(0))?;
            let main_cache: i64 = conn.query_row("PRAGMA main.cache_size", [], |r| r.get(0))?;
            let ev_cache: i64 = conn.query_row("PRAGMA events_db.cache_size", [], |r| r.get(0))?;
            let busy_timeout: i64 = conn.query_row("PRAGMA busy_timeout", [], |r| r.get(0))?;
            let temp_store: i64 = conn.query_row("PRAGMA temp_store", [], |r| r.get(0))?;
            let query_only: i64 = conn.query_row("PRAGMA query_only", [], |r| r.get(0))?;
            let ev_auto_vac: i64 =
                conn.query_row("PRAGMA events_db.auto_vacuum", [], |r| r.get(0))?;

            assert_eq!(main_mmap, 0);
            assert_eq!(ev_mmap, 0);
            assert_eq!(main_cache, -1024);
            assert_eq!(ev_cache, -3072);
            assert_eq!(main_cache + ev_cache, -4096);
            assert_eq!(busy_timeout, 5_000);
            assert_eq!(temp_store, 1);
            assert_eq!(query_only, 1);
            assert_eq!(ev_auto_vac, 2);

            // Attempted write on reader MUST fail due to query_only=1 & READ_ONLY!
            let write_attempt = conn.execute(
                "INSERT INTO projects (name, created_at_ms, updated_at_ms) VALUES ('bad', 0, 0)",
                [],
            );
            assert!(write_attempt.is_err(), "reader must reject writes");
            Ok(())
        })
        .expect("check reader pragmas");
}

#[test]
fn verifies_strictly_two_indexes_on_events_table() {
    let (_dir, storage) = test_storage();
    storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT name FROM events_db.sqlite_master
                 WHERE type = 'index' AND tbl_name = 'events'
                 ORDER BY name ASC",
            )?;
            let idx_names: Vec<String> = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                idx_names.len(),
                2,
                "events table MUST have strictly 2 covering indexes, found: {idx_names:?}"
            );
            assert_eq!(
                idx_names,
                vec![
                    "idx_events_proj_person_ts".to_owned(),
                    "idx_events_proj_type_ts".to_owned(),
                ]
            );
            Ok(())
        })
        .expect("verify 2 indexes");
}

#[test]
fn verifies_events_v_and_udfs_under_query_only_and_trusted_schema_zero() {
    let (_dir, storage) = test_storage();
    let now = Utc::now();
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "UDF Test".to_owned(),
                slug: Some("udf-test".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .expect("create project");

    let ev_uuid = Uuid::now_v7();
    let mut props = PropertyMap::new();
    props.insert("$current_url".into(), json!("https://example.com/pricing"));
    props.insert("$browser".into(), json!("Chrome"));
    props.insert("plan".into(), json!("pro"));

    let batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(ev_uuid),
            event: "$pageview".to_owned(),
            distinct_id: "user_udf".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(7),
            properties: props,
            set: None,
            set_once: None,
        }],
    };
    let resp = storage.ingest_batch(proj.id, &batch, now).unwrap();
    assert_eq!(resp.accepted, 1);

    // Test standalone M4 SQL Console connection configured via exported configure_readonly_attached_conn
    // with BOTH PRAGMA query_only = 1 AND PRAGMA trusted_schema = 0!
    let ro_conn = Connection::open_with_flags(
        storage.core_db_path(),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .expect("open standalone ro conn");
    configure_readonly_attached_conn(&ro_conn, &storage.events_db_path(), 512, 1536, 2000)
        .expect("configure M4 readonly conn");
    ro_conn
        .execute_batch("PRAGMA trusted_schema = 0;")
        .expect("disable trusted_schema");

    let (uuid_str, event_name, plan, browser): (String, String, String, String) = ro_conn
        .query_row(
            "SELECT uuid, event, json_extract(properties, '$.plan'), json_extract(properties, '$.$browser')
             FROM events_v
             WHERE project_id = ?1
             LIMIT 1",
            [proj.id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .expect("query events_v under trusted_schema=0 & query_only=1");

    assert_eq!(uuid_str, ev_uuid.hyphenated().to_string());
    assert_eq!(event_name, "$pageview");
    assert_eq!(plan, "pro");
    assert_eq!(browser, "Chrome");

    // Also verify Storage's internal reader_pool exposes events_v directly!
    let pool_event_name: String = storage
        .with_reader(|conn| {
            let name: String = conn.query_row(
                "SELECT event FROM events_v WHERE project_id = ?1 LIMIT 1",
                [proj.id],
                |r| r.get(0),
            )?;
            Ok(name)
        })
        .expect("query events_v on reader_pool");
    assert_eq!(pool_event_name, "$pageview");

    // Also verify events_raw_v on standalone events.db connection with UDFs registered
    let ev_only =
        Connection::open_with_flags(storage.events_db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    ratata_storage::register_udfs(&ev_only).unwrap();
    ev_only
        .execute_batch("PRAGMA trusted_schema = 0; PRAGMA query_only = 1;")
        .unwrap();
    let (raw_uuid, raw_plan): (String, String) = ev_only
        .query_row(
            "SELECT uuid, json_extract(properties, '$.plan') FROM events_raw_v LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("query events_raw_v");
    assert_eq!(raw_uuid, ev_uuid.hyphenated().to_string());
    assert_eq!(raw_plan, "pro");
}

#[test]
fn verifies_explain_query_plans_have_zero_scan_events_and_zero_temp_btree() {
    let (dir, storage) = test_storage();
    let now = Utc::now();
    let base_day_epoch = now.timestamp().div_euclid(86_400);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Query Plan".to_owned(),
                slug: Some("qplan".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    // Seed a second project so multi-project index selectivity is realistic both pre- & post-ANALYZE.
    let proj2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Query Plan Two".to_owned(),
                slug: Some("qplan-two".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Seed enough rows across both projects (with hash_key_overrides intentionally EMPTY at first!)
    for (p_idx, project_id) in [proj.id, proj2.id].into_iter().enumerate() {
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: (0..200)
                .map(|i| IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: if i % 2 == 0 { "$pageview" } else { "signup" }.to_owned(),
                    distinct_id: format!("p{p_idx}_u_{}", i % 20),
                    timestamp: Some((now - Duration::seconds(200 - i)).to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(i as u64),
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                })
                .collect(),
        };
        storage.ingest_batch(project_id, &batch, now).unwrap();
    }

    let seed_groups: Vec<ratata_storage::SeedGroupRow> = (0..50)
        .map(|i| ratata_storage::SeedGroupRow {
            group_key: format!("org_{i}"),
            properties_json: format!(r#"{{"name":"Org {i}"}}"#),
            created_at_ms: now.timestamp_millis() - (50 - i) * 1000,
            updated_at_ms: now.timestamp_millis() - (50 - i) * 1000,
        })
        .collect();
    storage
        .seed_groups_batch(proj.id, "company", &seed_groups)
        .unwrap();
    storage
        .seed_groups_batch(proj2.id, "company", &seed_groups)
        .unwrap();
    // Seed 10 lightweight sibling projects with a group_type_mappings entry so
    // `group_type_mappings` (max 5 rows/project) has realistic multi-project selectivity
    // post-ANALYZE rather than a 2-row table (50% selectivity) where SQLite prefers a table scan.
    for extra in 3..=12 {
        let sibling = storage
            .create_project(
                &CreateProjectInput {
                    name: format!("Query Plan Sibling {extra}"),
                    slug: Some(format!("qplan-sibling-{extra}")),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();
        storage
            .seed_groups_batch(sibling.id, "company", &seed_groups[..1])
            .unwrap();
    }

    // Seed 50 realistic person_merges rows per project + cohort_memberships.
    for (p_idx, project_id) in [proj.id, proj2.id].into_iter().enumerate() {
        let mut merge_seed = Vec::with_capacity(150);
        for i in 0..50 {
            merge_seed.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$pageview".to_owned(),
                distinct_id: format!("p{p_idx}_m_anon_{i}"),
                timestamp: Some((now - Duration::seconds(300 - i)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some((i * 3) as u64),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            merge_seed.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$pageview".to_owned(),
                distinct_id: format!("p{p_idx}_m_user_{i}"),
                timestamp: Some((now - Duration::seconds(299 - i)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some((i * 3 + 1) as u64),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            let mut id_props = PropertyMap::new();
            id_props.insert(
                "$anon_distinct_id".into(),
                json!(format!("p{p_idx}_m_anon_{i}")),
            );
            merge_seed.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$identify".to_owned(),
                distinct_id: format!("p{p_idx}_m_user_{i}"),
                timestamp: Some((now - Duration::seconds(298 - i)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some((i * 3 + 2) as u64),
                properties: id_props,
                set: None,
                set_once: None,
            });
        }
        storage
            .ingest_batch(
                project_id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: merge_seed,
                },
                now,
            )
            .unwrap();

        let person_ids: Vec<i64> = storage
            .with_reader(|conn| {
                let mut stmt =
                    conn.prepare("SELECT id FROM persons WHERE project_id = ?1 LIMIT 30")?;
                let ids = stmt
                    .query_map([project_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(ids)
            })
            .unwrap();
        storage
            .create_cohort(
                project_id,
                &CreateCohortInput {
                    name: format!("Static Cohort P{p_idx}"),
                    description: None,
                    is_static: true,
                    definition: CohortDefinition::default(),
                    static_person_ids: person_ids.clone(),
                },
                now,
            )
            .unwrap();

        // Seed 365 days of permanent rollup rows + M4 replay_sessions / replay_segments across
        // BOTH projects so SQLite's post-ANALYZE planner is exercised on all 10 WITHOUT ROWID tables!
        storage
            .with_core_writer(|conn| {
                let tx = conn.unchecked_transaction()?;
                let mut ename_stmt =
                    tx.prepare("SELECT id FROM event_names WHERE project_id = ?1")?;
                let ename_ids: Vec<i64> = ename_stmt
                    .query_map([project_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                drop(ename_stmt);

                {
                    let mut dpr_stmt = tx.prepare_cached(
                        "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                         VALUES (?1, ?2, ?3)",
                    )?;
                    let mut der_stmt = tx.prepare_cached(
                        "INSERT OR IGNORE INTO daily_event_rollups (project_id, day, event_name_id, event_count)
                         VALUES (?1, ?2, ?3, ?4)",
                    )?;
                    let mut dar_stmt = tx.prepare_cached(
                        "INSERT OR IGNORE INTO daily_acquisition_rollups
                         (project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path, event_count, new_person_count)
                         VALUES (?1, ?2, ?3, 'organic', 'launch', 'google.com', '/pricing', 10, 2)",
                    )?;
                    for day_off in 0..365i64 {
                        let day_ep = base_day_epoch - day_off;
                        let day_str = (now - Duration::days(day_off))
                            .format("%Y-%m-%d")
                            .to_string();
                        for &pid in person_ids.iter().take(10) {
                            dpr_stmt.execute(params![project_id, day_ep, pid])?;
                        }
                        for &eid in &ename_ids {
                            der_stmt.execute(params![project_id, day_str.as_str(), eid, 25i64])?;
                        }
                        dar_stmt.execute(params![
                            project_id,
                            day_str.as_str(),
                            if day_off % 2 == 0 { "google" } else { "github" }
                        ])?;
                    }

                    let mut rs_stmt = tx.prepare_cached(
                        "INSERT OR IGNORE INTO replay_sessions
                         (project_id, session_id, person_id, distinct_id, platform, capture_mode, start_ts_ms, end_ts_ms, duration_ms, chunk_count, total_bytes, viewport_w, viewport_h, has_full_snapshot, expires_at_ms)
                         VALUES (?1, ?2, ?3, 'p_replay', 1, 1, ?4, ?5, 1000, 1, 512, 1280, 720, 1, ?6)",
                    )?;
                    let mut rseg_stmt = tx.prepare_cached(
                        "INSERT OR IGNORE INTO replay_segments
                         (project_id, session_id, window_id, chunk_seq, object_key, byte_offset, byte_len, start_ts_ms, end_ts_ms, capture_mode, has_full_snapshot, expires_at_ms)
                         VALUES (?1, ?2, ?3, 0, 'replay/obj', 0, 512, ?4, ?5, 1, 1, ?6)",
                    )?;
                    let now_ms = now.timestamp_millis();
                    for s_idx in 0..10i64 {
                        let sid = Uuid::now_v7();
                        let wid = Uuid::now_v7();
                        let start_ms = now_ms - s_idx * 10_000;
                        let end_ms = start_ms + 1_000;
                        let exp_ms = now_ms + 7 * 86_400_000;
                        rs_stmt.execute(params![
                            project_id,
                            sid.as_bytes().as_slice(),
                            person_ids[0],
                            start_ms,
                            end_ms,
                            exp_ms
                        ])?;
                        rseg_stmt.execute(params![
                            project_id,
                            sid.as_bytes().as_slice(),
                            wid.as_bytes().as_slice(),
                            start_ms,
                            end_ms,
                            exp_ms
                        ])?;
                    }
                }
                tx.commit()?;
                Ok(())
            })
            .unwrap();
    }

    let (merge_count, hko_count): (i64, i64) = storage
        .with_reader(|conn| {
            let m: i64 = conn.query_row("SELECT COUNT(*) FROM person_merges", [], |r| r.get(0))?;
            let h: i64 =
                conn.query_row("SELECT COUNT(*) FROM hash_key_overrides", [], |r| r.get(0))?;
            Ok((m, h))
        })
        .unwrap();
    assert_eq!(
        merge_count, 100,
        "expected 100 seeded person_merges rows (50 per project) before EQP verification"
    );
    assert_eq!(
        hko_count, 0,
        "hash_key_overrides must start empty (0 rows) to verify zero-SCAN FK cascades even on empty tables"
    );

    let verify_all_query_plans = |st: &Storage, phase: &str, expect_stat1: bool| {
        let events_queries = [
            // 1. Events Explorer by event_name_id (reverse seek)
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd
             FROM events_db.events
             WHERE project_id = 1 AND event_name_id = 1 AND ts_ms >= 0 AND ts_ms <= 9999999999999
             ORDER BY ts_ms DESC
             LIMIT 51",
            // 2. Events Explorer exact boundary tie lookup (event_name_id)
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd
             FROM events_db.events
             WHERE project_id = 1 AND event_name_id = 1 AND ts_ms = 1700000000000 AND id < 100",
            // 3. Events Explorer by person_id (reverse seek)
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd
             FROM events_db.events
             WHERE project_id = 1 AND person_id = 1 AND ts_ms >= 0 AND ts_ms <= 9999999999999
             ORDER BY ts_ms DESC
             LIMIT 51",
            // 4. Events Explorer exact boundary tie lookup (person_id)
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd
             FROM events_db.events
             WHERE project_id = 1 AND person_id = 1 AND ts_ms = 1700000000000 AND id < 100",
            // 5. Funnels / Trends / Retention covering index scan
            "SELECT id, ts_ms, person_id
             FROM events_db.events
             WHERE project_id = 1 AND event_name_id = 1 AND ts_ms >= 0 AND ts_ms <= 9999999999999",
            // 6. Experiment exposure scan ordered by ts_ms ASC
            "SELECT person_id, ts_ms, seq, uuid, props_zstd
             FROM events_db.events
             WHERE project_id = 1 AND event_name_id = 1 AND ts_ms >= 0 AND ts_ms <= 9999999999999
             ORDER BY ts_ms ASC",
            // 7. Retention pruning batched index seek (bounded strictly below pre-Phase-1 HWM)
            "SELECT id, uuid
             FROM events_db.events INDEXED BY idx_events_proj_type_ts
             WHERE project_id = 1 AND event_name_id = 1 AND ts_ms < 1700000000000 AND id < 999999999
             ORDER BY ts_ms ASC
             LIMIT 10000",
            // 8. Retention pruning pre-Phase-1 sentinel metadata O(1) PK seek
            "SELECT project_id, event_name_id, ts_ms
             FROM events_db.events
             WHERE id = 1",
            // 9. Retention pruning Phase 2 final-chunk sentinel O(1) PK seek
            "SELECT id, uuid
             FROM events_db.events
             WHERE id = 1 AND project_id = 1 AND event_name_id = 1 AND ts_ms < 1700000000000",
        ];

        st.with_reader(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("{phase} reader main"));
                let ev_stat1: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM events_db.sqlite_stat1",
                    [],
                    |r| r.get(0),
                )?;
                assert!(
                    ev_stat1 > 0,
                    "[{phase}] expected events_db.sqlite_stat1 to be populated & loaded on reader, got {ev_stat1}"
                );
            }
            for (idx, sql) in events_queries.iter().enumerate() {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] Events query #{idx} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("ANY("),
                        "[{phase}] Events query #{idx} triggered skip-scan ANY(...)! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("USE TEMP B-TREE"),
                        "[{phase}] Events query #{idx} triggered USE TEMP B-TREE! Plan: {joined}"
                    );
                    assert!(
                        joined.contains("SEARCH events_db.events USING")
                            || joined.contains("SEARCH events USING"),
                        "[{phase}] Events query #{idx} did not use index SEARCH! Plan: {joined}"
                    );
                }
                // Verify pre-Phase-1 O(1) rightmost rowid B-tree HWM seek (`SELECT MAX(id) FROM events_db.events`)
                let max_id_plan =
                    explain_plan(conn, "SELECT MAX(id) FROM events_db.events").join(" | ");
                assert!(
                    !max_id_plan.contains("SCAN ")
                        && !max_id_plan.contains("ANY(")
                        && !max_id_plan.contains("USE TEMP B-TREE")
                        && max_id_plan.contains("SEARCH events_db.events"),
                    "[{phase}] Pre-Phase-1 MAX(id) HWM seek regressed! Plan: {max_id_plan}"
                );
                // Verify bound-parameter EQP of HWM-bounded Phase 2 victim query (exercises SQLITE_ENABLE_STAT4!)
                let prune_param_plan = explain_plan_params(
                    conn,
                    "SELECT id, uuid
                     FROM events_db.events INDEXED BY idx_events_proj_type_ts
                     WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms < ?3 AND id < ?4
                     ORDER BY ts_ms ASC
                     LIMIT ?5",
                    params![proj.id, 1i64, now.timestamp_millis(), 999_999i64, 10_000i64],
                )
                .join(" | ");
                assert!(
                    !prune_param_plan.contains("SCAN ")
                        && !prune_param_plan.contains("ANY(")
                        && !prune_param_plan.contains("USE TEMP B-TREE")
                        && prune_param_plan
                            .contains("SEARCH events_db.events USING INDEX idx_events_proj_type_ts"),
                    "[{phase}] Phase 2 HWM-bounded prune (bound params) regressed! Plan: {prune_param_plan}"
                );
                // Verify query #5 is strictly a COVERING INDEX scan!
                let covering = explain_plan(conn, events_queries[4]).join(" | ");
                assert!(
                    covering.contains("COVERING INDEX idx_events_proj_type_ts"),
                    "[{phase}] Expected covering index scan on idx_events_proj_type_ts, got: {covering}"
                );

                // Verify persons & groups Explorer row-value B-tree seeks use their composite DESC indexes
                // with ZERO SCAN and ZERO USE TEMP B-TREE (and no regression from UNIQUE(project_id, id))!
                let core_keyset_queries = [
                    (
                        "persons keyset",
                        "SELECT id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms
                         FROM persons
                         WHERE project_id = 1
                           AND (1 IS NULL OR is_identified = 1)
                           AND (updated_at_ms, id) < (9999999999999, 999999)
                         ORDER BY updated_at_ms DESC, id DESC
                         LIMIT 51",
                        "idx_persons_proj_updated",
                    ),
                    (
                        "persons search keyset",
                        "SELECT p.id, p.project_id, p.uuid, p.is_identified, p.properties, p.created_at_ms, p.updated_at_ms
                         FROM persons p
                         WHERE p.project_id = 1
                           AND (NULL IS NULL OR p.is_identified = NULL)
                           AND (p.updated_at_ms, p.id) < (9999999999999, 999999)
                           AND (
                               p.properties LIKE '%u_%' ESCAPE '\\'
                               OR EXISTS (
                                   SELECT 1 FROM person_distinct_ids pdi
                                   WHERE pdi.project_id = p.project_id AND pdi.person_id = p.id
                                     AND pdi.distinct_id LIKE '%u_%' ESCAPE '\\'
                               )
                           )
                         ORDER BY p.updated_at_ms DESC, p.id DESC
                         LIMIT 51",
                        "idx_persons_proj_updated",
                    ),
                    (
                        "groups keyset",
                        "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                         FROM groups
                         WHERE project_id = 1 AND group_type_index = 0
                           AND (updated_at_ms, id) < (9999999999999, 999999)
                         ORDER BY updated_at_ms DESC, id DESC
                         LIMIT 51",
                        "idx_groups_proj_type_updated",
                    ),
                    (
                        "groups search keyset",
                        "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                         FROM groups
                         WHERE project_id = 1 AND group_type_index = 0
                           AND (updated_at_ms, id) < (9999999999999, 999999)
                           AND (group_key LIKE '%org%' ESCAPE '\\' OR properties LIKE '%org%' ESCAPE '\\')
                         ORDER BY updated_at_ms DESC, id DESC
                         LIMIT 51",
                        "idx_groups_proj_type_updated",
                    ),
                ];
                for (label, sql, expected_idx) in core_keyset_queries {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("USE TEMP B-TREE"),
                        "[{phase}] {label} triggered USE TEMP B-TREE! Plan: {joined}"
                    );
                    assert!(
                        joined.contains(expected_idx),
                        "[{phase}] {label} did not seek via {expected_idx}! Plan: {joined}"
                    );
                }

                // Verify correlated EXISTS in persons search keyset uses idx_pdi_proj_person (NOT project-wide PK scan!)
                let search_plan = explain_plan(conn, core_keyset_queries[1].1).join(" | ");
                assert!(
                    search_plan.contains("idx_pdi_proj_person"),
                    "[{phase}] persons search EXISTS subquery did not use idx_pdi_proj_person! Plan: {search_plan}"
                );

                // Verify ALL persons lookup & listing queries have ZERO SCAN and ZERO TEMP B-TREE!
                let persons_read_queries = [
                    (
                        "persons by id (ingest)",
                        "SELECT properties, created_at_ms, is_identified FROM persons WHERE id = 1",
                    ),
                    (
                        "persons by id (flags)",
                        "SELECT properties, created_at_ms FROM persons WHERE id = 1",
                    ),
                    (
                        "persons by project_id + id (get_person)",
                        "SELECT id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms
                         FROM persons WHERE project_id = 1 AND id = 1",
                    ),
                    (
                        "persons id by project_id (cohorts/analytics)",
                        "SELECT id FROM persons WHERE project_id = 1",
                    ),
                    (
                        "persons id+properties by project_id (cohorts/analytics, 2 projects)",
                        "SELECT id, properties FROM persons WHERE project_id = 1",
                    ),
                    (
                        "persons count by project_id (overview)",
                        "SELECT COUNT(*) FROM persons WHERE project_id = 1",
                    ),
                ];
                for (label, sql) in persons_read_queries {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("USE TEMP B-TREE"),
                        "[{phase}] {label} triggered USE TEMP B-TREE! Plan: {joined}"
                    );
                }

                // Verify ALL read-side WITHOUT ROWID queries (across all 12 WITHOUT ROWID tables,
                // plus group_type_mappings & groups) use selective indexes with ZERO SCAN and ZERO ANY(...)!
                let without_rowid_read_checks: [(&str, &str, &[&str], bool); 38] = [
                    (
                        "pdi lookup by distinct_id",
                        "SELECT person_id FROM person_distinct_ids WHERE project_id = 1 AND distinct_id = 'p0_u_0'",
                        &["SEARCH person_distinct_ids USING PRIMARY KEY (distinct_id=? AND project_id=?)"],
                        true,
                    ),
                    (
                        "pdi join persons by distinct_id",
                        "SELECT p.id, p.is_identified FROM person_distinct_ids pdi JOIN persons p ON p.id = pdi.person_id WHERE pdi.project_id = 1 AND pdi.distinct_id = 'p0_u_0'",
                        &[
                            "SEARCH pdi USING PRIMARY KEY (distinct_id=? AND project_id=?) | SEARCH p USING INTEGER PRIMARY KEY (rowid=?)",
                            // Under SQLITE_ENABLE_STAT4 when every distinct_id is globally unique (stat1: N 1 1),
                            // SQLite sees nEq=1 (distinct_id=?) already identifies <= 1 row and omits project_id from the seek key.
                            "SEARCH pdi USING PRIMARY KEY (distinct_id=?) | SEARCH p USING INTEGER PRIMARY KEY (rowid=?)",
                        ],
                        true,
                    ),
                    (
                        "pdi by person_id (plain)",
                        "SELECT distinct_id FROM person_distinct_ids WHERE project_id = 1 AND person_id = 1",
                        &["idx_pdi_proj_person"],
                        true,
                    ),
                    (
                        "pdi by person_id ORDER BY created_at_ms (explorer list_persons/get_person)",
                        "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person WHERE project_id = 1 AND person_id = 1 ORDER BY created_at_ms ASC, distinct_id ASC",
                        &["idx_pdi_proj_person (project_id=? AND person_id=?)"],
                        false,
                    ),
                    (
                        "pdi by person_id ORDER BY created_at_ms LIMIT 1 (explorer hydrate_events)",
                        "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person WHERE project_id = 1 AND person_id = 1 ORDER BY created_at_ms ASC, distinct_id ASC LIMIT 1",
                        &["idx_pdi_proj_person (project_id=? AND person_id=?)"],
                        false,
                    ),
                    (
                        "pdi by project_id covering",
                        "SELECT distinct_id, person_id FROM person_distinct_ids WHERE project_id = 1",
                        &["SEARCH person_distinct_ids USING COVERING INDEX idx_pdi_proj_person (project_id=?)"],
                        true,
                    ),
                    (
                        "person_merges PK chain lookup",
                        "SELECT new_person_id FROM person_merges WHERE project_id = 1 AND old_person_id = 42",
                        &["SEARCH person_merges USING PRIMARY KEY (project_id=? AND old_person_id=?)"],
                        true,
                    ),
                    (
                        "person_merges reverse covering lookup",
                        "SELECT old_person_id FROM person_merges WHERE project_id = 1 AND new_person_id = 42",
                        &["SEARCH person_merges USING COVERING INDEX idx_person_merges_proj_new"],
                        true,
                    ),
                    (
                        "hash_key_overrides by person_id (flags)",
                        "SELECT feature_flag_key, hash_key FROM hash_key_overrides WHERE project_id = 1 AND person_id = 1",
                        &["SEARCH hash_key_overrides USING PRIMARY KEY (project_id=? AND person_id=?)"],
                        true,
                    ),
                    (
                        "cohort_memberships by person_id (ingest)",
                        "SELECT cohort_id FROM cohort_memberships WHERE project_id = 1 AND person_id = 1",
                        &["idx_cohort_members_person"],
                        true,
                    ),
                    (
                        "cohort_memberships by person_id ORDER BY cohort_id (explorer)",
                        "SELECT cohort_id FROM cohort_memberships WHERE project_id = 1 AND person_id = 1 ORDER BY cohort_id ASC",
                        &["idx_cohort_members_person"],
                        true,
                    ),
                    (
                        "cohort_memberships by cohort_id (cohorts/analytics)",
                        "SELECT person_id FROM cohort_memberships WHERE project_id = 1 AND cohort_id = 1 ORDER BY person_id ASC",
                        &["SEARCH cohort_memberships USING PRIMARY KEY (cohort_id=? AND project_id=?)"],
                        true,
                    ),
                    (
                        "cohort_memberships IN lookup (flags)",
                        "SELECT 1 FROM cohort_memberships WHERE project_id = 1 AND cohort_id = 1 AND person_id IN (1, 2) LIMIT 1",
                        &[
                            "SEARCH cohort_memberships USING PRIMARY KEY (cohort_id=? AND project_id=? AND person_id=?)",
                            // Post-ANALYZE, SQLite may prefer the narrower 3-col covering index (omits added_at_ms);
                            // both are exact 3-column O(log N) point seeks.
                            "SEARCH cohort_memberships USING COVERING INDEX idx_cohort_members_person (project_id=? AND person_id=? AND cohort_id=?)",
                        ],
                        true,
                    ),
                    (
                        "daily_person_rollups DAU (overview.rs)",
                        "SELECT COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch = 20800",
                        &["SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch=?)"],
                        true,
                    ),
                    (
                        "daily_person_rollups WAU (overview.rs)",
                        "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20794 AND 20800",
                        &["SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)"],
                        false,
                    ),
                    (
                        "daily_person_rollups MAU (overview.rs)",
                        "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20771 AND 20800",
                        &["SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)"],
                        false,
                    ),
                    (
                        "daily_person_rollups dau_by_day (overview.rs / trends.rs)",
                        "SELECT day_epoch, COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20771 AND 20800 GROUP BY day_epoch",
                        &["SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)"],
                        true,
                    ),
                    (
                        "daily_event_rollups total_events (overview.rs)",
                        "SELECT COALESCE(SUM(event_count), 0) FROM daily_event_rollups WHERE project_id = 1 AND day BETWEEN '2026-11-21' AND '2026-12-21'",
                        &["SEARCH daily_event_rollups USING PRIMARY KEY (project_id=? AND day>? AND day<?)"],
                        true,
                    ),
                    (
                        "daily_event_rollups top_events (overview.rs)",
                        "SELECT en.name, SUM(r.event_count) AS cnt FROM daily_event_rollups r JOIN event_names en ON en.id = r.event_name_id WHERE r.project_id = 1 AND r.day BETWEEN '2026-11-21' AND '2026-12-21' GROUP BY r.event_name_id ORDER BY cnt DESC, en.name ASC LIMIT 10",
                        &["SEARCH r USING PRIMARY KEY (project_id=? AND day>? AND day<?)"],
                        false,
                    ),
                    (
                        "daily_event_rollups single event (trends.rs)",
                        "SELECT day, event_count FROM daily_event_rollups WHERE project_id = 1 AND event_name_id = 1 AND day BETWEEN '2026-11-21' AND '2026-12-21'",
                        &["SEARCH daily_event_rollups USING PRIMARY KEY (project_id=? AND day>? AND day<?)"],
                        true,
                    ),
                    (
                        "daily_event_rollups all events by day (trends.rs)",
                        "SELECT day, SUM(event_count) FROM daily_event_rollups WHERE project_id = 1 AND day BETWEEN '2026-11-21' AND '2026-12-21' GROUP BY day",
                        &["SEARCH daily_event_rollups USING PRIMARY KEY (project_id=? AND day>? AND day<?)"],
                        true,
                    ),
                    (
                        "daily_acquisition_rollups range (acquisition.rs)",
                        "SELECT utm_source, utm_medium, utm_campaign, referring_domain, landing_path, event_count, new_person_count FROM daily_acquisition_rollups WHERE project_id = 1 AND day BETWEEN '2026-11-21' AND '2026-12-21'",
                        &["SEARCH daily_acquisition_rollups USING PRIMARY KEY (project_id=? AND day>? AND day<?)"],
                        true,
                    ),
                    (
                        "replay_sessions by project+start_ts_ms",
                        "SELECT session_id, start_ts_ms FROM replay_sessions WHERE project_id = 1 ORDER BY start_ts_ms DESC LIMIT 20",
                        &["idx_replay_sessions_proj_start (project_id=?)"],
                        true,
                    ),
                    (
                        "replay_sessions by expires_at_ms",
                        "SELECT project_id, session_id FROM replay_sessions WHERE expires_at_ms < 1700000000000",
                        &["idx_replay_sessions_expires (expires_at_ms<?)"],
                        true,
                    ),
                    (
                        "replay_segments by project+session_id",
                        "SELECT window_id, chunk_seq, object_key FROM replay_segments WHERE project_id = 1 AND session_id = X'0102030405060708090a0b0c0d0e0f10'",
                        &["SEARCH replay_segments USING PRIMARY KEY (project_id=? AND session_id=?)"],
                        true,
                    ),
                    (
                        "replay_segments by expires_at_ms",
                        "SELECT project_id, session_id FROM replay_segments WHERE expires_at_ms < 1700000000000",
                        &["idx_replay_segments_expires (expires_at_ms<?)"],
                        true,
                    ),
                    (
                        "group_type_mappings by project_id",
                        "SELECT group_type, group_type_index FROM group_type_mappings WHERE project_id = 1",
                        &["SEARCH group_type_mappings USING"],
                        true,
                    ),
                    (
                        "groups by project+type+key (flags/ingest)",
                        "SELECT id, properties FROM groups WHERE project_id = 1 AND group_type_index = 0 AND group_key = 'org_0'",
                        &["SEARCH groups USING INDEX sqlite_autoindex_groups_1 (project_id=? AND group_type_index=? AND group_key=?)"],
                        true,
                    ),
                    (
                        "event_dedup lookup",
                        "SELECT 1 FROM events_db.event_dedup WHERE project_id = 1 AND uuid = X'0102030405060708090a0b0c0d0e0f10'",
                        &["USING PRIMARY KEY (project_id=? AND uuid=?)"],
                        true,
                    ),
                    (
                        "daily_person_rollups single streaming scan (overview.rs)",
                        "SELECT day_epoch, person_id FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20771 AND 20800",
                        &["SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)"],
                        true,
                    ),
                    (
                        "person_event_first_seen FirstTime retention covering scan (retention.rs)",
                        "SELECT person_id, first_ts_ms FROM person_event_first_seen INDEXED BY idx_pefs_proj_ename_ts WHERE event_name_id = 1 AND project_id = 1 AND first_ts_ms >= 1700000000000 AND first_ts_ms <= 1800000000000",
                        &["SEARCH person_event_first_seen USING COVERING INDEX idx_pefs_proj_ename_ts (event_name_id=? AND project_id=? AND first_ts_ms>? AND first_ts_ms<?)"],
                        true,
                    ),
                    (
                        "person_event_first_seen point PK lookup",
                        "SELECT first_ts_ms FROM person_event_first_seen WHERE event_name_id = 1 AND project_id = 1 AND person_id = 1",
                        &["SEARCH person_event_first_seen USING PRIMARY KEY (event_name_id=? AND project_id=? AND person_id=?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events experiment scan (experiments.rs)",
                        "SELECT person_id, ts_ms, variant FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key = 'checkout-exp' AND project_id = 1 AND ts_ms >= 1700000000000 AND ts_ms <= 1800000000000 ORDER BY ts_ms ASC, seq ASC, uuid ASC",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND ts_ms>? AND ts_ms<?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events prune loose-index step 1 (prune.rs)",
                        "SELECT feature_flag_key FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key > '' ORDER BY feature_flag_key ASC LIMIT 1",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key>?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events prune loose-index step 2 (prune.rs)",
                        "SELECT project_id FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key = 'checkout-exp' AND project_id > -9223372036854775808 ORDER BY project_id ASC LIMIT 1",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id>?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events prune loose-index has_expired (prune.rs)",
                        "SELECT 1 FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key = 'checkout-exp' AND project_id = 1 AND ts_ms < 1700000000000 LIMIT 1",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND ts_ms<?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events prune victims chunk 1 (prune.rs)",
                        "SELECT ts_ms, seq, uuid FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key = 'checkout-exp' AND project_id = 1 AND ts_ms < 1700000000000 ORDER BY ts_ms DESC, seq DESC, uuid DESC LIMIT 10000",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND ts_ms<?)"],
                        true,
                    ),
                    (
                        "flag_exposure_events prune victims keyset cursor (prune.rs)",
                        "SELECT ts_ms, seq, uuid FROM flag_exposure_events NOT INDEXED WHERE feature_flag_key = 'checkout-exp' AND project_id = 1 AND (ts_ms, seq, uuid) < (1699999999000, 0, X'0102030405060708090a0b0c0d0e0f10') ORDER BY ts_ms DESC, seq DESC, uuid DESC LIMIT 10000",
                        &["SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND (ts_ms,seq,uuid)<(?,?,?))"],
                        true,
                    ),
                ];
                for (label, sql, expected_substrs, forbid_temp_btree) in without_rowid_read_checks {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("ANY("),
                        "[{phase}] {label} triggered skip-scan ANY(...)! Plan: {joined}"
                    );
                    if forbid_temp_btree {
                        assert!(
                            !joined.contains("USE TEMP B-TREE"),
                            "[{phase}] {label} triggered USE TEMP B-TREE! Plan: {joined}"
                        );
                    }
                    assert!(
                        expected_substrs.iter().any(|s| joined.contains(s)),
                        "[{phase}] {label} expected one of {expected_substrs:?}, got: {joined}"
                    );
                    if label.starts_with("daily_person_rollups ") {
                        assert!(
                            !joined.contains("idx_daily_person_rollups_person_proj"),
                            "[{phase}] {label} MUST NOT pick idx_daily_person_rollups_person_proj! Plan: {joined}"
                        );
                    }
                }

                // Verify bound-parameter EQP of Phase 1 keyset-paginated `flag_exposure_events` query
                // under SQLITE_ENABLE_STAT4 (PRE- and reopened POST-ANALYZE).
                let dummy_uuid = [0x01u8; 16];
                let fee_keyset_param_plan = explain_plan_params(
                    conn,
                    "SELECT ts_ms, seq, uuid
                     FROM flag_exposure_events NOT INDEXED
                     WHERE feature_flag_key = ?1 AND project_id = ?2
                       AND (ts_ms, seq, uuid) < (?3, ?4, ?5)
                     ORDER BY ts_ms DESC, seq DESC, uuid DESC
                     LIMIT ?6",
                    params![
                        "checkout-exp",
                        proj.id,
                        now.timestamp_millis() - 5_000,
                        0i64,
                        dummy_uuid.as_slice(),
                        10_000i64
                    ],
                )
                .join(" | ");
                assert!(
                    !fee_keyset_param_plan.contains("SCAN ")
                        && !fee_keyset_param_plan.contains("ANY(")
                        && !fee_keyset_param_plan.contains("USE TEMP B-TREE")
                        && fee_keyset_param_plan.contains(
                            "SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND (ts_ms,seq,uuid)<(?,?,?))"
                        ),
                    "[{phase}] Phase 1 keyset-paginated flag_exposure_events query (bound params) regressed! Plan: {fee_keyset_param_plan}"
                );

                // Also exercise bound-parameter (?1, ?2, ?3) DPR plans on the actual seeded day range
                // so SQLITE_ENABLE_STAT4 value histograms are evaluated against real seeded rows.
                assert_dpr_read_plans(conn, phase, proj.id, base_day_epoch);

                // Verify person_merges O(1) has_merges probe
                let has_merges_plan = explain_plan(
                    conn,
                    "SELECT 1 FROM person_merges WHERE project_id = 1 LIMIT 1",
                )
                .join(" | ");
                assert!(
                    !has_merges_plan.contains("SCAN "),
                    "[{phase}] person_merges has_merges probe triggered full SCAN! Plan: {has_merges_plan}"
                );
                assert!(
                    !has_merges_plan.contains("USE TEMP B-TREE"),
                    "[{phase}] person_merges has_merges probe triggered USE TEMP B-TREE! Plan: {has_merges_plan}"
                );
                assert!(
                    has_merges_plan.contains("SEARCH person_merges USING PRIMARY KEY")
                        || has_merges_plan.contains(
                            "SEARCH person_merges USING COVERING INDEX idx_person_merges_proj_new"
                        ),
                    "[{phase}] person_merges has_merges probe did not use O(1) index seek! Plan: {has_merges_plan}"
                );
                Ok(())
            })
            .expect("verify reader explain plans");

        // Verify ALL write-side core_writer queries (4 WITHOUT ROWID merge statements, persons UPDATE/DELETE,
        // hash_key_overrides migrate/delete, cohorts DELETE, and FK cascades with PRAGMA foreign_keys = ON)!
        st.with_core_writer(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("{phase} core_writer"));
            }
            let fk_on: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0))?;
            assert_eq!(fk_on, 1, "[{phase}] core_writer must have foreign_keys=ON");

                // 1. All WITHOUT ROWID merge statements in ingest.rs MUST use their exact covering/secondary
                //    indexes both pre-ANALYZE and post-ANALYZE (NEVER project-wide PK scan or ANY(...) skip-scan!).
                let merge_write_checks: [(&str, &str, &str); 12] = [
                    (
                        "UPDATE person_distinct_ids (ingest.rs)",
                        "UPDATE person_distinct_ids INDEXED BY idx_pdi_proj_person
                         SET person_id = 1
                         WHERE project_id = 1 AND person_id = 2",
                        "idx_pdi_proj_person (project_id=? AND person_id=?)",
                    ),
                    (
                        "INSERT..SELECT cohort_memberships (ingest.rs)",
                        "INSERT OR IGNORE INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                         SELECT project_id, cohort_id, 1, added_at_ms
                         FROM cohort_memberships INDEXED BY idx_cohort_members_person
                         WHERE project_id = 1 AND person_id = 2",
                        "idx_cohort_members_person (project_id=? AND person_id=?)",
                    ),
                    (
                        "DELETE cohort_memberships (ingest.rs)",
                        "DELETE FROM cohort_memberships INDEXED BY idx_cohort_members_person
                         WHERE project_id = 1 AND person_id = 2",
                        "idx_cohort_members_person (project_id=? AND person_id=?)",
                    ),
                    (
                        "INSERT..SELECT daily_person_rollups (ingest.rs)",
                        "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                         SELECT project_id, day_epoch, 1
                         FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
                         WHERE project_id = 1 AND person_id = 2",
                        "COVERING INDEX idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)",
                    ),
                    (
                        "DELETE daily_person_rollups (ingest.rs)",
                        "DELETE FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj
                         WHERE project_id = 1 AND person_id = 2",
                        "COVERING INDEX idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)",
                    ),
                    (
                        "UPDATE person_merges (ingest.rs)",
                        "UPDATE person_merges INDEXED BY idx_person_merges_proj_new
                         SET new_person_id = 99
                         WHERE project_id = 1 AND new_person_id = 42",
                        "idx_person_merges_proj_new (project_id=? AND new_person_id=?)",
                    ),
                    (
                        "INSERT..SELECT hash_key_overrides (ingest.rs)",
                        "INSERT OR IGNORE INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                         SELECT project_id, 1, feature_flag_key, hash_key, created_at_ms
                         FROM hash_key_overrides
                         WHERE project_id = 1 AND person_id = 2",
                        "SEARCH hash_key_overrides USING PRIMARY KEY (project_id=? AND person_id=?)",
                    ),
                    (
                        "DELETE hash_key_overrides (ingest.rs)",
                        "DELETE FROM hash_key_overrides WHERE project_id = 1 AND person_id = 2",
                        "SEARCH hash_key_overrides USING PRIMARY KEY (project_id=? AND person_id=?)",
                    ),
                    (
                        "INSERT..SELECT ON CONFLICT person_event_first_seen (ingest.rs)",
                        "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
                         SELECT project_id, event_name_id, 1, first_ts_ms
                         FROM person_event_first_seen INDEXED BY idx_pefs_person_proj
                         WHERE project_id = 1 AND person_id = 2
                         ON CONFLICT(event_name_id, project_id, person_id)
                         DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms)
                         WHERE excluded.first_ts_ms < first_ts_ms",
                        "idx_pefs_person_proj (person_id=? AND project_id=?)",
                    ),
                    (
                        "DELETE person_event_first_seen (ingest.rs)",
                        "DELETE FROM person_event_first_seen INDEXED BY idx_pefs_person_proj
                         WHERE project_id = 1 AND person_id = 2",
                        "idx_pefs_person_proj (person_id=? AND project_id=?)",
                    ),
                    (
                        "UPDATE flag_exposure_events (ingest.rs)",
                        "UPDATE flag_exposure_events INDEXED BY idx_flag_exposure_events_person_proj
                         SET person_id = 1
                         WHERE project_id = 1 AND person_id = 2",
                        "idx_flag_exposure_events_person_proj (person_id=? AND project_id=?)",
                    ),
                    (
                        "DELETE flag_exposure_events point PK (prune.rs)",
                        "DELETE FROM flag_exposure_events
                         WHERE feature_flag_key = 'checkout-exp' AND project_id = 1
                           AND ts_ms = 1700000000000 AND seq = 0 AND uuid = X'0102030405060708090a0b0c0d0e0f10'",
                        "SEARCH flag_exposure_events USING PRIMARY KEY (feature_flag_key=? AND project_id=? AND ts_ms=? AND seq=? AND uuid=?)",
                    ),
                ];
                for (label, sql, expected_substr) in merge_write_checks {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("ANY("),
                        "[{phase}] {label} triggered skip-scan ANY(...)! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("USING PRIMARY KEY (project_id=?)"),
                        "[{phase}] {label} fell back to project-wide PK scan! Plan: {joined}"
                    );
                    assert!(
                        joined.contains(expected_substr),
                        "[{phase}] {label} expected '{expected_substr}', got: {joined}"
                    );
                }

                // 2. Persons UPDATE & cohort insert-select statements (no regression from UNIQUE(project_id, id))
                for (label, sql) in [
                    (
                        "UPDATE persons props (ingest.rs)",
                        "UPDATE persons SET properties = '{}', is_identified = 1, updated_at_ms = 1000 WHERE id = 1",
                    ),
                    (
                        "UPDATE persons merge (ingest.rs)",
                        "UPDATE persons SET properties = '{}', created_at_ms = 1000, is_identified = 1, updated_at_ms = 1000 WHERE id = 1",
                    ),
                    (
                        "INSERT..SELECT cohort_memberships from persons (cohorts.rs)",
                        "INSERT OR IGNORE INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                         SELECT 1, 1, id, 1000 FROM persons WHERE project_id = 1 AND id = 1",
                    ),
                ] {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("USE TEMP B-TREE"),
                        "[{phase}] {label} triggered USE TEMP B-TREE! Plan: {joined}"
                    );
                }

                // 3. DELETE FROM persons WHERE id = ?1 with PRAGMA foreign_keys = ON:
                //    MUST have ZERO SCAN, ZERO ANY(...) skip-scan, and ZERO project-wide PK scan
                //    across ALL 3 child tables BOTH pre-ANALYZE and post-ANALYZE (even with hko=0)!
                let del_person_plan =
                    explain_plan(conn, "DELETE FROM persons WHERE id = 1").join(" | ");
                assert!(
                    !del_person_plan.contains("SCAN "),
                    "[{phase}] DELETE FROM persons triggered full-table SCAN! Plan: {del_person_plan}"
                );
                assert!(
                    !del_person_plan.contains("ANY("),
                    "[{phase}] DELETE FROM persons triggered skip-scan ANY(...)! Plan: {del_person_plan}"
                );
                assert!(
                    !del_person_plan.contains("USING PRIMARY KEY (project_id=?)"),
                    "[{phase}] DELETE FROM persons fell back to project-wide PK scan! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan.contains("SEARCH persons USING INTEGER PRIMARY KEY (rowid=?)"),
                    "[{phase}] DELETE FROM persons missing INTEGER PRIMARY KEY seek! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan
                        .contains("idx_cohort_members_person (project_id=? AND person_id=?)"),
                    "[{phase}] DELETE FROM persons cascade on cohort_memberships unexpected! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan.contains(
                        "SEARCH hash_key_overrides USING PRIMARY KEY (project_id=? AND person_id=?)"
                    ),
                    "[{phase}] DELETE FROM persons cascade on hash_key_overrides unexpected! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan
                        .contains("idx_pdi_proj_person (project_id=? AND person_id=?)"),
                    "[{phase}] DELETE FROM persons cascade on person_distinct_ids unexpected! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan.contains("idx_pefs_person_proj (person_id=? AND project_id=?)"),
                    "[{phase}] DELETE FROM persons cascade on person_event_first_seen unexpected! Plan: {del_person_plan}"
                );
                assert!(
                    del_person_plan.contains(
                        "idx_flag_exposure_events_person_proj (person_id=? AND project_id=?)"
                    ),
                    "[{phase}] DELETE FROM persons cascade on flag_exposure_events unexpected! Plan: {del_person_plan}"
                );

                // 4. Audit ALL other FK cascade DELETEs (cohorts, feature_flags, experiments,
                //    warehouse_sources, admin_users, event_names, projects)!
                for (label, sql) in [
                    (
                        "DELETE FROM cohorts (FK=ON)",
                        "DELETE FROM cohorts WHERE project_id = 1 AND id = 1",
                    ),
                    (
                        "DELETE FROM feature_flags (FK=ON)",
                        "DELETE FROM feature_flags WHERE project_id = 1 AND id = 1",
                    ),
                    (
                        "DELETE FROM experiments (FK=ON)",
                        "DELETE FROM experiments WHERE project_id = 1 AND id = 1",
                    ),
                    (
                        "DELETE FROM warehouse_sources (FK=ON)",
                        "DELETE FROM warehouse_sources WHERE project_id = 1 AND id = 1",
                    ),
                    (
                        "DELETE FROM admin_users (FK=ON)",
                        "DELETE FROM admin_users WHERE id = 1",
                    ),
                    (
                        "DELETE FROM event_names (FK=ON)",
                        "DELETE FROM event_names WHERE id = 1",
                    ),
                    (
                        "DELETE FROM projects (FK=ON)",
                        "DELETE FROM projects WHERE id = 1",
                    ),
                ] {
                    let joined = explain_plan(conn, sql).join(" | ");
                    assert!(
                        !joined.contains("SCAN "),
                        "[{phase}] {label} triggered full-table SCAN! Plan: {joined}"
                    );
                    assert!(
                        !joined.contains("ANY("),
                        "[{phase}] {label} triggered skip-scan ANY(...)! Plan: {joined}"
                    );
                }

                let del_cohort_plan =
                    explain_plan(conn, "DELETE FROM cohorts WHERE project_id = 1 AND id = 1")
                        .join(" | ");
                assert!(
                    del_cohort_plan.contains(
                        "SEARCH cohort_memberships USING PRIMARY KEY (cohort_id=? AND project_id=?)"
                    ),
                    "[{phase}] DELETE FROM cohorts cascade on cohort_memberships unexpected! Plan: {del_cohort_plan}"
                );

                Ok(())
            })
            .expect("verify core_writer explain plans");

        // Verify prune.rs DELETE FROM event_dedup uses WITHOUT ROWID PK (project_id=? AND uuid=?)
        let ev_conn = Connection::open(st.events_db_path()).expect("open events.db for EQP");
        if expect_stat1 {
            assert_stat1_loaded(&ev_conn, &format!("{phase} events.db"));
        }
        let del_dedup_plan = explain_plan(
            &ev_conn,
            "DELETE FROM event_dedup WHERE project_id = 1 AND uuid = X'0102030405060708090a0b0c0d0e0f10'",
        )
        .join(" | ");
        assert!(
            !del_dedup_plan.contains("SCAN "),
            "[{phase}] DELETE FROM event_dedup triggered full SCAN! Plan: {del_dedup_plan}"
        );
        assert!(
            del_dedup_plan
                .contains("SEARCH event_dedup USING PRIMARY KEY (project_id=? AND uuid=?)"),
            "[{phase}] DELETE FROM event_dedup unexpected plan: {del_dedup_plan}"
        );
    };

    // Phase 1: PRE-ANALYZE (fresh DB, empty sqlite_stat1, empty hash_key_overrides & flag_exposure_events)
    verify_all_query_plans(&storage, "PRE-ANALYZE (hko=0, fee=0)", false);

    // Phase 2: POST-ANALYZE (drop & reopen Storage so pooled readers genuinely load sqlite_stat1/sqlite_stat4,
    //          while hash_key_overrides and flag_exposure_events are STILL empty = 0 rows!)
    storage.checkpoint_truncate_and_analyze().unwrap();
    drop(storage);
    let storage = Storage::open(StorageConfig::new(dir.path()))
        .expect("reopen storage for POST-ANALYZE (hko=0, fee=0)");
    verify_all_query_plans(&storage, "POST-ANALYZE (hko=0, fee=0)", true);

    // Phase 3: Populate hash_key_overrides AND flag_exposure_events across BOTH projects & multiple flags,
    //          ANALYZE, drop & reopen Storage, and re-verify POST-ANALYZE!
    storage
        .with_core_writer(|conn| {
            let pid1: i64 = conn.query_row(
                "SELECT id FROM persons WHERE project_id = ?1 LIMIT 1",
                [proj.id],
                |r| r.get(0),
            )?;
            let pid2: i64 = conn.query_row(
                "SELECT id FROM persons WHERE project_id = ?1 LIMIT 1",
                [proj2.id],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                 VALUES (?1, ?2, 'flag_a', 'anon_a', 1000)",
                params![proj.id, pid1],
            )?;
            conn.execute(
                "INSERT INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                 VALUES (?1, ?2, 'flag_a', 'anon_b', 1000)",
                params![proj2.id, pid2],
            )?;
            for (proj_id, pid, flag_key, variant, ts_off) in [
                (proj.id, pid1, "checkout-exp", "control", 1000i64),
                (proj.id, pid1, "dark-mode", "true", 2000),
                (proj2.id, pid2, "checkout-exp", "variant_a", 3000),
                (proj2.id, pid2, "dark-mode", "false", 4000),
            ] {
                let u = Uuid::now_v7();
                conn.execute(
                    "INSERT INTO flag_exposure_events (project_id, feature_flag_key, ts_ms, seq, uuid, person_id, variant)
                     VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)",
                    params![
                        proj_id,
                        flag_key,
                        now.timestamp_millis() - ts_off,
                        u.as_bytes().as_slice(),
                        pid,
                        variant
                    ],
                )?;
            }
            Ok(())
        })
        .unwrap();
    storage.checkpoint_truncate_and_analyze().unwrap();
    drop(storage);
    let storage = Storage::open(StorageConfig::new(dir.path()))
        .expect("reopen storage for POST-ANALYZE (hko>0, fee>0)");
    verify_all_query_plans(&storage, "POST-ANALYZE (hko>0, fee>0)", true);
}

#[test]
fn verifies_fresh_db_composite_fks_cross_project_isolation_and_zero_legacy_fallback_indexes() {
    let (dir, storage) = test_storage();
    let now = Utc::now();
    let proj_a = storage
        .create_project(
            &CreateProjectInput {
                name: "Project A".to_owned(),
                slug: Some("proj-a".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    let proj_b = storage
        .create_project(
            &CreateProjectInput {
                name: "Project B".to_owned(),
                slug: Some("proj-b".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Seed one person in project A and one cohort in project A + one person in project B.
    let pid_a = storage
        .seed_persons_batch(
            proj_a.id,
            &[SeedPersonRow {
                uuid: *Uuid::now_v7().as_bytes(),
                is_identified: true,
                distinct_ids: vec!["alice_a".to_owned()],
                properties_json: "{}".to_owned(),
                created_at_ms: now.timestamp_millis(),
                updated_at_ms: now.timestamp_millis(),
            }],
        )
        .unwrap()[0];
    let pid_b = storage
        .seed_persons_batch(
            proj_b.id,
            &[SeedPersonRow {
                uuid: *Uuid::now_v7().as_bytes(),
                is_identified: true,
                distinct_ids: vec!["bob_b".to_owned()],
                properties_json: "{}".to_owned(),
                created_at_ms: now.timestamp_millis(),
                updated_at_ms: now.timestamp_millis(),
            }],
        )
        .unwrap()[0];
    let cohort_a = storage
        .create_cohort(
            proj_a.id,
            &CreateCohortInput {
                name: "Cohort A".to_owned(),
                description: None,
                is_static: true,
                definition: CohortDefinition::default(),
                static_person_ids: vec![pid_a],
            },
            now,
        )
        .unwrap();
    let cohort_b = storage
        .create_cohort(
            proj_b.id,
            &CreateCohortInput {
                name: "Cohort B".to_owned(),
                description: None,
                is_static: true,
                definition: CohortDefinition::default(),
                static_person_ids: vec![pid_b],
            },
            now,
        )
        .unwrap();

    let assert_fresh_fk_and_index_invariants = |st: &Storage, label: &str| {
        st.with_reader(|conn| {
            // 1. Verify composite 2-column FKs referencing `persons(project_id, id)` on all 5 child tables
            //    and `cohorts(project_id, id)` on `cohort_memberships`.
            for (child, parent, expected_cols) in [
                ("person_distinct_ids", "persons", vec!["project_id", "person_id"]),
                ("hash_key_overrides", "persons", vec!["project_id", "person_id"]),
                ("cohort_memberships", "persons", vec!["project_id", "person_id"]),
                ("cohort_memberships", "cohorts", vec!["project_id", "cohort_id"]),
                ("person_event_first_seen", "persons", vec!["project_id", "person_id"]),
                ("flag_exposure_events", "persons", vec!["project_id", "person_id"]),
            ] {
                let mut stmt = conn.prepare(&format!("PRAGMA foreign_key_list({child})"))?;
                let mut grouped: std::collections::HashMap<i64, Vec<(i64, String, String)>> =
                    std::collections::HashMap::new();
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let fk_id: i64 = r.get(0)?;
                    let seq: i64 = r.get(1)?;
                    let table: String = r.get(2)?;
                    let from_col: String = r.get(3)?;
                    let to_col: String = r.get(4)?;
                    if table.eq_ignore_ascii_case(parent) {
                        grouped.entry(fk_id).or_default().push((seq, from_col, to_col));
                    }
                }
                assert_eq!(
                    grouped.len(),
                    1,
                    "[{label}] expected exactly 1 FK from {child} -> {parent}, got {grouped:?}"
                );
                let mut cols = grouped.into_values().next().unwrap();
                cols.sort_by_key(|(seq, _, _)| *seq);
                let from_cols: Vec<String> = cols.iter().map(|(_, f, _)| f.clone()).collect();
                let to_cols: Vec<String> = cols.iter().map(|(_, _, t)| t.clone()).collect();
                assert_eq!(
                    from_cols, expected_cols,
                    "[{label}] {child} -> {parent} expected composite from-cols {expected_cols:?}, got {from_cols:?}"
                );
                assert_eq!(
                    to_cols,
                    vec!["project_id".to_owned(), "id".to_owned()],
                    "[{label}] {child} -> {parent} expected composite to-cols [project_id, id], got {to_cols:?}"
                );
            }

            // 2. Verify NONE of the legacy fallback indexes exist on fresh DBs (0 extra child indexes!),
            //    while all required indexes ARE present.
            for forbidden_idx in [
                "idx_pdi_person",
                "idx_hko_person",
                "idx_cm_person",
                "idx_cm_cohort",
                "idx_persons_proj_id",
            ] {
                let cnt: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    [forbidden_idx],
                    |r| r.get(0),
                )?;
                assert_eq!(
                    cnt, 0,
                    "[{label}] fresh DB MUST NOT create legacy fallback index '{forbidden_idx}'"
                );
            }
            for required_idx in [
                "idx_pdi_proj_person",
                "idx_cohort_members_person",
                "idx_person_merges_proj_new",
                "idx_daily_person_rollups_person_proj",
                "idx_pefs_proj_ename_ts",
                "idx_pefs_person_proj",
                "idx_flag_exposure_events_person_proj",
            ] {
                let cnt: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    [required_idx],
                    |r| r.get(0),
                )?;
                assert_eq!(
                    cnt, 1,
                    "[{label}] fresh DB must have required index '{required_idx}'"
                );
            }

            // 3. Verify events_db.events strictly has 2 indexes.
            let ev_idx_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events_db.sqlite_master WHERE type = 'index' AND tbl_name = 'events'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(
                ev_idx_cnt, 2,
                "[{label}] events_db.events must strictly have 2 indexes, got {ev_idx_cnt}"
            );
            Ok(())
        })
        .expect("check fresh DB FK & index invariants");
    };

    assert_fresh_fk_and_index_invariants(&storage, "initial open");

    let ename_b = storage
        .ensure_event_name(proj_b.id, "$pageview", now.timestamp_millis())
        .unwrap();

    // Verify cross-project FK isolation on all 5 child tables!
    storage
        .with_core_writer(|conn| {
            let pdi_res = conn.execute(
                "INSERT INTO person_distinct_ids (project_id, distinct_id, person_id, created_at_ms)
                 VALUES (?1, 'cross_proj_did', ?2, 1000)",
                params![proj_b.id, pid_a],
            );
            assert!(
                pdi_res.is_err(),
                "inserting (project_B, person_from_project_A) into person_distinct_ids MUST fail FK check"
            );

            let hko_res = conn.execute(
                "INSERT INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                 VALUES (?1, ?2, 'flag_cross', 'anon_cross', 1000)",
                params![proj_b.id, pid_a],
            );
            assert!(
                hko_res.is_err(),
                "inserting (project_B, person_from_project_A) into hash_key_overrides MUST fail FK check"
            );

            let cm_person_res = conn.execute(
                "INSERT INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                 VALUES (?1, ?2, ?3, 1000)",
                params![proj_b.id, cohort_b.id, pid_a],
            );
            assert!(
                cm_person_res.is_err(),
                "inserting (project_B, cohort_B, person_from_project_A) into cohort_memberships MUST fail FK check"
            );

            let cm_cohort_res = conn.execute(
                "INSERT INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                 VALUES (?1, ?2, ?3, 1000)",
                params![proj_b.id, cohort_a.id, pid_b],
            );
            assert!(
                cm_cohort_res.is_err(),
                "inserting (project_B, cohort_from_project_A, person_B) into cohort_memberships MUST fail FK check"
            );

            let pefs_res = conn.execute(
                "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
                 VALUES (?1, ?2, ?3, 1000)",
                params![proj_b.id, ename_b, pid_a],
            );
            assert!(
                pefs_res.is_err(),
                "inserting (project_B, event_B, person_from_project_A) into person_event_first_seen MUST fail FK check"
            );

            let fee_res = conn.execute(
                "INSERT INTO flag_exposure_events (project_id, feature_flag_key, ts_ms, seq, uuid, person_id, variant)
                 VALUES (?1, 'cross-flag', 1000, 0, ?2, ?3, 'control')",
                params![proj_b.id, Uuid::now_v7().as_bytes().as_slice(), pid_a],
            );
            assert!(
                fee_res.is_err(),
                "inserting (project_B, person_from_project_A) into flag_exposure_events MUST fail FK check"
            );
            Ok(())
        })
        .expect("verify cross-project FK rejections");

    // Reopen fresh DB (exercises `current >= CORE_SCHEMA_VERSION` branch in migrate_core) and confirm
    // ZERO fallback indexes were added!
    drop(storage);
    let reopened = Storage::open(StorageConfig::new(dir.path())).expect("reopen fresh storage");
    assert_fresh_fk_and_index_invariants(&reopened, "after reopen");
}

#[test]
fn verifies_legacy_v1_db_upgrade_creates_fallback_indexes_idempotently_and_eliminates_delete_scans()
{
    let dir = TempDir::new().expect("create temp dir");
    std::fs::create_dir_all(dir.path().join("tmp")).unwrap();
    let core_path = dir.path().join("core.db");
    let now = Utc::now();
    let now_ms = now.timestamp_millis();
    let base_day_epoch = now.timestamp().div_euclid(86_400);

    // 1. Construct a realistic pre-Iter8 v1 core.db (NO UNIQUE(project_id, id) on persons/cohorts,
    //    single-column REFERENCES persons(id) / cohorts(id) ON DELETE CASCADE on the 3 child tables,
    //    and NO idx_person_merges_proj_new).
    {
        let conn = Connection::open(&core_path).expect("create legacy core.db");
        conn.execute_batch(
            "PRAGMA page_size = 4096;
             PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;

             CREATE TABLE schema_migrations (
                 version       INTEGER PRIMARY KEY,
                 name          TEXT    NOT NULL,
                 applied_at_ms INTEGER NOT NULL
             );
             CREATE TABLE projects (
                 id              INTEGER PRIMARY KEY AUTOINCREMENT,
                 name            TEXT    NOT NULL,
                 slug            TEXT    UNIQUE,
                 timezone        TEXT    NOT NULL DEFAULT 'UTC',
                 retention_days  INTEGER NOT NULL DEFAULT 90 CHECK (retention_days >= 1),
                 replay_ttl_days INTEGER NOT NULL DEFAULT 7  CHECK (replay_ttl_days >= 1),
                 created_at_ms   INTEGER NOT NULL,
                 updated_at_ms   INTEGER NOT NULL
             );
             CREATE TABLE event_names (
                 id            INTEGER PRIMARY KEY,
                 project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 name          TEXT    NOT NULL,
                 first_seen_ms INTEGER NOT NULL,
                 last_seen_ms  INTEGER NOT NULL,
                 UNIQUE (project_id, name)
             );
             CREATE INDEX idx_event_names_proj_last ON event_names (project_id, last_seen_ms DESC);
             CREATE TABLE persons (
                 id            INTEGER PRIMARY KEY AUTOINCREMENT,
                 project_id    INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 uuid          BLOB    NOT NULL,
                 is_identified INTEGER NOT NULL DEFAULT 0 CHECK (is_identified IN (0, 1)),
                 properties    TEXT    NOT NULL DEFAULT '{}',
                 created_at_ms INTEGER NOT NULL,
                 updated_at_ms INTEGER NOT NULL,
                 UNIQUE (project_id, uuid)
             );
             CREATE INDEX idx_persons_proj_updated ON persons (project_id, updated_at_ms DESC, id DESC);
             CREATE TABLE person_distinct_ids (
                 project_id    INTEGER NOT NULL,
                 distinct_id   TEXT    NOT NULL,
                 person_id     INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
                 created_at_ms INTEGER NOT NULL,
                 PRIMARY KEY (project_id, distinct_id)
             ) WITHOUT ROWID;
             CREATE INDEX idx_pdi_proj_person ON person_distinct_ids (project_id, person_id);
             CREATE TABLE person_merges (
                 project_id    INTEGER NOT NULL,
                 old_person_id INTEGER NOT NULL,
                 new_person_id INTEGER NOT NULL,
                 merged_at_ms  INTEGER NOT NULL,
                 PRIMARY KEY (project_id, old_person_id)
             ) WITHOUT ROWID;
             CREATE TABLE group_type_mappings (
                 project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 group_type       TEXT    NOT NULL,
                 group_type_index INTEGER NOT NULL CHECK (group_type_index BETWEEN 0 AND 4),
                 name_singular    TEXT,
                 name_plural      TEXT,
                 created_at_ms    INTEGER NOT NULL,
                 PRIMARY KEY (project_id, group_type),
                 UNIQUE (project_id, group_type_index)
             );
             CREATE TABLE groups (
                 id               INTEGER PRIMARY KEY,
                 project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 group_type_index INTEGER NOT NULL CHECK (group_type_index BETWEEN 0 AND 4),
                 group_key        TEXT    NOT NULL,
                 properties       TEXT    NOT NULL DEFAULT '{}',
                 created_at_ms    INTEGER NOT NULL,
                 updated_at_ms    INTEGER NOT NULL,
                 UNIQUE (project_id, group_type_index, group_key)
             );
             CREATE INDEX idx_groups_proj_type_updated ON groups (project_id, group_type_index, updated_at_ms DESC, id DESC);
             CREATE TABLE hash_key_overrides (
                 project_id       INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 person_id        INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
                 feature_flag_key TEXT    NOT NULL,
                 hash_key         TEXT    NOT NULL,
                 created_at_ms    INTEGER NOT NULL,
                 PRIMARY KEY (project_id, person_id, feature_flag_key)
             ) WITHOUT ROWID;
             CREATE TABLE feature_flags (
                 id                           INTEGER PRIMARY KEY AUTOINCREMENT,
                 project_id                   INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 key                          TEXT    NOT NULL,
                 name                         TEXT,
                 active                       INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
                 deleted                      INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
                 ensure_experience_continuity INTEGER NOT NULL DEFAULT 0 CHECK (ensure_experience_continuity IN (0, 1)),
                 filters_json                 TEXT    NOT NULL DEFAULT '{}',
                 created_at_ms                INTEGER NOT NULL,
                 updated_at_ms                INTEGER NOT NULL
             );
             CREATE UNIQUE INDEX idx_feature_flags_proj_key_alive ON feature_flags (project_id, key) WHERE deleted = 0;
             CREATE INDEX idx_feature_flags_proj_active ON feature_flags (project_id, deleted, active);
             CREATE TABLE cohorts (
                 id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                 project_id          INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                 name                TEXT    NOT NULL,
                 description         TEXT,
                 is_static           INTEGER NOT NULL DEFAULT 0 CHECK (is_static IN (0, 1)),
                 definition_json     TEXT    NOT NULL DEFAULT '{}',
                 member_count        INTEGER NOT NULL DEFAULT 0,
                 last_computed_at_ms INTEGER,
                 created_at_ms       INTEGER NOT NULL,
                 updated_at_ms       INTEGER NOT NULL
             );
             CREATE INDEX idx_cohorts_proj ON cohorts (project_id);
             CREATE TABLE cohort_memberships (
                 project_id  INTEGER NOT NULL,
                 cohort_id   INTEGER NOT NULL REFERENCES cohorts(id) ON DELETE CASCADE,
                 person_id   INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
                 added_at_ms INTEGER NOT NULL,
                 PRIMARY KEY (project_id, cohort_id, person_id)
             ) WITHOUT ROWID;
             CREATE INDEX idx_cohort_members_person ON cohort_memberships (project_id, person_id, cohort_id);
             CREATE TABLE daily_event_rollups (
                 project_id    INTEGER NOT NULL,
                 day           TEXT    NOT NULL,
                 event_name_id INTEGER NOT NULL,
                 event_count   INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (project_id, day, event_name_id)
             ) WITHOUT ROWID;
             CREATE TABLE daily_person_rollups (
                 project_id INTEGER NOT NULL,
                 day_epoch  INTEGER NOT NULL,
                 person_id  INTEGER NOT NULL,
                 PRIMARY KEY (project_id, day_epoch, person_id)
             ) WITHOUT ROWID;
             CREATE TABLE daily_acquisition_rollups (
                 project_id       INTEGER NOT NULL,
                 day              TEXT    NOT NULL,
                 utm_source       TEXT    NOT NULL DEFAULT '',
                 utm_medium       TEXT    NOT NULL DEFAULT '',
                 utm_campaign     TEXT    NOT NULL DEFAULT '',
                 referring_domain TEXT    NOT NULL DEFAULT '',
                 landing_path     TEXT    NOT NULL DEFAULT '',
                 event_count      INTEGER NOT NULL DEFAULT 0,
                 new_person_count INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path)
             ) WITHOUT ROWID;",
        )
        .expect("create legacy v1 schema");

        conn.execute(
            "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (1, 'v1_initial_core_schema', ?1)",
            [now_ms],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO projects (id, name, slug, created_at_ms, updated_at_ms) VALUES (1, 'Legacy', 'legacy', ?1, ?1)",
            [now_ms],
        )
        .unwrap();
        // Seed 20 persons + 1 cohort with memberships (leave hash_key_overrides empty!)
        for i in 1..=20i64 {
            let uuid = Uuid::now_v7();
            conn.execute(
                "INSERT INTO persons (id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms)
                 VALUES (?1, 1, ?2, 0, '{}', ?3, ?3)",
                params![i, uuid.as_bytes().as_slice(), now_ms],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO person_distinct_ids (project_id, distinct_id, person_id, created_at_ms)
                 VALUES (1, ?1, ?2, ?3)",
                params![format!("legacy_anon_{i}"), i, now_ms],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO cohorts (id, project_id, name, is_static, definition_json, member_count, created_at_ms, updated_at_ms)
             VALUES (1, 1, 'Legacy Cohort', 1, '{}', 10, ?1, ?1)",
            [now_ms],
        )
        .unwrap();
        for i in 1..=10i64 {
            conn.execute(
                "INSERT INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                 VALUES (1, 1, ?1, ?2)",
                params![i, now_ms],
            )
            .unwrap();
        }
        // Seed multi-day daily_person_rollups in legacy v1 DB (no secondary index yet!)
        for day_off in 0..45i64 {
            for pid in 1..=20i64 {
                conn.execute(
                    "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                     VALUES (1, ?1, ?2)",
                    params![base_day_epoch - day_off, pid],
                )
                .unwrap();
            }
        }
    }

    // 2. Reopen via Storage::open (first upgrade pass) and verify all INDEXED BY & fallback indexes exist!
    let verify_legacy_indexes = |st: &Storage, label: &str| {
        st.with_reader(|conn| {
            for expected_idx in [
                "idx_pdi_proj_person",
                "idx_cohort_members_person",
                "idx_person_merges_proj_new",
                "idx_daily_person_rollups_person_proj",
                "idx_persons_proj_id",
                "idx_pefs_proj_ename_ts",
                "idx_pefs_person_proj",
                "idx_flag_exposure_events_person_proj",
                "idx_pdi_person",
                "idx_hko_person",
                "idx_cm_person",
                "idx_cm_cohort",
            ] {
                let cnt: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    [expected_idx],
                    |r| r.get(0),
                )?;
                assert_eq!(
                    cnt, 1,
                    "[{label}] upgraded legacy v1 DB must have index '{expected_idx}'"
                );
            }
            let ev_idx_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events_db.sqlite_master WHERE type = 'index' AND tbl_name = 'events'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(ev_idx_cnt, 2, "[{label}] events_db.events must keep strictly 2 indexes");
            Ok(())
        })
        .expect("check legacy upgraded indexes");
    };

    let storage = Storage::open(StorageConfig::new(dir.path())).expect("upgrade legacy v1 DB");
    verify_legacy_indexes(&storage, "first reopen");

    // 3. Reopen a second time to verify strict idempotency!
    drop(storage);
    let storage =
        Storage::open(StorageConfig::new(dir.path())).expect("reopen upgraded legacy v1 DB twice");
    verify_legacy_indexes(&storage, "second reopen");

    // 4. Verify DELETE FROM persons, DELETE FROM cohorts, ALL merge statements (including
    //    daily_person_rollups, person_event_first_seen, flag_exposure_events), overview/trends
    //    rollup queries, AND read-side queries produce ZERO SCAN, ZERO ANY(...), and ZERO
    //    project-wide PK scan both pre- and post-ANALYZE!
    let verify_legacy_delete_eqp = |st: &Storage, phase: &str, expect_stat1: bool| {
        st.with_core_writer(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("LEGACY {phase} core_writer"));
            }
            let del_p = explain_plan(conn, "DELETE FROM persons WHERE id = 1").join(" | ");
            assert!(
                !del_p.contains("SCAN "),
                "[LEGACY {phase}] DELETE FROM persons triggered full SCAN! Plan: {del_p}"
            );
            assert!(
                !del_p.contains("ANY("),
                "[LEGACY {phase}] DELETE FROM persons triggered skip-scan! Plan: {del_p}"
            );
            assert!(
                del_p.contains("idx_cm_person")
                    && del_p.contains("idx_hko_person")
                    && del_p.contains("idx_pdi_person")
                    && del_p.contains("idx_pefs_person_proj")
                    && del_p.contains("idx_flag_exposure_events_person_proj"),
                "[LEGACY {phase}] DELETE FROM persons must use all fallback & perf indexes! Plan: {del_p}"
            );

            let del_c =
                explain_plan(conn, "DELETE FROM cohorts WHERE project_id = 1 AND id = 1")
                    .join(" | ");
            assert!(
                !del_c.contains("SCAN "),
                "[LEGACY {phase}] DELETE FROM cohorts triggered full SCAN! Plan: {del_c}"
            );
            assert!(
                !del_c.contains("ANY("),
                "[LEGACY {phase}] DELETE FROM cohorts triggered skip-scan! Plan: {del_c}"
            );
            assert!(
                del_c.contains("idx_cm_cohort"),
                "[LEGACY {phase}] DELETE FROM cohorts must use idx_cm_cohort! Plan: {del_c}"
            );

            // Verify INDEXED BY merge statements on legacy v1 PK layout also avoid project-wide PK scans!
            for (label, sql, expected) in [
                (
                    "UPDATE person_distinct_ids",
                    "UPDATE person_distinct_ids INDEXED BY idx_pdi_proj_person SET person_id = 2 WHERE project_id = 1 AND person_id = 1",
                    "idx_pdi_proj_person (project_id=? AND person_id=?)",
                ),
                (
                    "INSERT..SELECT cohort_memberships",
                    "INSERT OR IGNORE INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms) SELECT project_id, cohort_id, 2, added_at_ms FROM cohort_memberships INDEXED BY idx_cohort_members_person WHERE project_id = 1 AND person_id = 1",
                    "idx_cohort_members_person (project_id=? AND person_id=?)",
                ),
                (
                    "DELETE cohort_memberships",
                    "DELETE FROM cohort_memberships INDEXED BY idx_cohort_members_person WHERE project_id = 1 AND person_id = 1",
                    "idx_cohort_members_person (project_id=? AND person_id=?)",
                ),
                (
                    "INSERT..SELECT daily_person_rollups",
                    "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id) SELECT project_id, day_epoch, 2 FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj WHERE project_id = 1 AND person_id = 1",
                    "COVERING INDEX idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)",
                ),
                (
                    "DELETE daily_person_rollups",
                    "DELETE FROM daily_person_rollups INDEXED BY idx_daily_person_rollups_person_proj WHERE project_id = 1 AND person_id = 1",
                    "COVERING INDEX idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)",
                ),
                (
                    "UPDATE person_merges",
                    "UPDATE person_merges INDEXED BY idx_person_merges_proj_new SET new_person_id = 2 WHERE project_id = 1 AND new_person_id = 1",
                    "idx_person_merges_proj_new (project_id=? AND new_person_id=?)",
                ),
                (
                    "INSERT..SELECT ON CONFLICT person_event_first_seen",
                    "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms) SELECT project_id, event_name_id, 2, first_ts_ms FROM person_event_first_seen INDEXED BY idx_pefs_person_proj WHERE project_id = 1 AND person_id = 1 ON CONFLICT(event_name_id, project_id, person_id) DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms) WHERE excluded.first_ts_ms < first_ts_ms",
                    "idx_pefs_person_proj (person_id=? AND project_id=?)",
                ),
                (
                    "DELETE person_event_first_seen",
                    "DELETE FROM person_event_first_seen INDEXED BY idx_pefs_person_proj WHERE project_id = 1 AND person_id = 1",
                    "idx_pefs_person_proj (person_id=? AND project_id=?)",
                ),
                (
                    "UPDATE flag_exposure_events",
                    "UPDATE flag_exposure_events INDEXED BY idx_flag_exposure_events_person_proj SET person_id = 2 WHERE project_id = 1 AND person_id = 1",
                    "idx_flag_exposure_events_person_proj (person_id=? AND project_id=?)",
                ),
            ] {
                let plan = explain_plan(conn, sql).join(" | ");
                assert!(
                    !plan.contains("SCAN "),
                    "[LEGACY {phase}] {label} triggered full SCAN! Plan: {plan}"
                );
                assert!(
                    !plan.contains("ANY("),
                    "[LEGACY {phase}] {label} triggered skip-scan ANY(...)! Plan: {plan}"
                );
                assert!(
                    !plan.contains("USING PRIMARY KEY (project_id=?)"),
                    "[LEGACY {phase}] {label} fell back to project-wide PK scan! Plan: {plan}"
                );
                assert!(
                    plan.contains(expected),
                    "[LEGACY {phase}] {label} expected '{expected}', got: {plan}"
                );
            }
            Ok(())
        })
        .expect("verify legacy delete & merge EQP");

        // Verify read-side queries on upgraded legacy v1 DB (explorer.rs, ingest.rs affected_cohorts,
        // overview.rs DAU/WAU/MAU/dau_by_day, trends.rs).
        st.with_reader(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("LEGACY {phase} reader"));
            }
            let search_exists_plan = explain_plan(
                conn,
                "SELECT p.id FROM persons p
                 WHERE p.project_id = 1
                   AND (p.updated_at_ms, p.id) < (9999999999999, 999999)
                   AND (
                       p.properties LIKE '%anon%' ESCAPE '\\'
                       OR EXISTS (
                           SELECT 1 FROM person_distinct_ids pdi
                           WHERE pdi.project_id = p.project_id AND pdi.person_id = p.id
                             AND pdi.distinct_id LIKE '%anon%' ESCAPE '\\'
                       )
                   )
                 ORDER BY p.updated_at_ms DESC, p.id DESC
                 LIMIT 51",
            )
            .join(" | ");
            assert!(
                !search_exists_plan.contains("SCAN ")
                    && !search_exists_plan.contains("ANY(")
                    && !search_exists_plan.contains("USING PRIMARY KEY (project_id=?)"),
                "[LEGACY {phase}] explorer.rs:321 search EXISTS regression! Plan: {search_exists_plan}"
            );
            assert!(
                search_exists_plan.contains("idx_pdi_proj_person")
                    || search_exists_plan.contains("idx_pdi_person"),
                "[LEGACY {phase}] explorer.rs:321 search EXISTS must use pdi person index! Plan: {search_exists_plan}"
            );

            for (label, sql, expected) in [
                (
                    "explorer.rs:364/411 pdi hydrate",
                    "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person WHERE project_id = 1 AND person_id = 1 ORDER BY created_at_ms ASC, distinct_id ASC",
                    "idx_pdi_proj_person (project_id=? AND person_id=?)",
                ),
                (
                    "explorer.rs:883 pdi hydrate LIMIT 1",
                    "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person WHERE project_id = 1 AND person_id = 1 ORDER BY created_at_ms ASC, distinct_id ASC LIMIT 1",
                    "idx_pdi_proj_person (project_id=? AND person_id=?)",
                ),
                (
                    "overview.rs DAU",
                    "SELECT COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch = 20800",
                    "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch=?)",
                ),
                (
                    "overview.rs WAU",
                    "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20794 AND 20800",
                    "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
                ),
                (
                    "overview.rs MAU",
                    "SELECT COUNT(DISTINCT person_id) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20771 AND 20800",
                    "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
                ),
                (
                    "overview.rs/trends.rs dau_by_day",
                    "SELECT day_epoch, COUNT(*) FROM daily_person_rollups NOT INDEXED WHERE project_id = 1 AND day_epoch BETWEEN 20771 AND 20800 GROUP BY day_epoch",
                    "SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch>? AND day_epoch<?)",
                ),
            ] {
                let plan = explain_plan(conn, sql).join(" | ");
                assert!(
                    !plan.contains("SCAN ")
                        && !plan.contains("ANY(")
                        && !plan.contains("USING PRIMARY KEY (project_id=?)")
                        && !plan.contains("idx_daily_person_rollups_person_proj"),
                    "[LEGACY {phase}] {label} regression! Plan: {plan}"
                );
                assert!(
                    plan.contains(expected),
                    "[LEGACY {phase}] {label} expected '{expected}', got: {plan}"
                );
            }

            // Exercise bound-parameter (?1, ?2, ?3) DPR EQP on the actual seeded legacy day range!
            assert_dpr_read_plans(conn, &format!("LEGACY {phase}"), 1, base_day_epoch);

            for (label, sql) in [
                (
                    "explorer.rs:423 get_person cohorts",
                    "SELECT cohort_id FROM cohort_memberships WHERE project_id = 1 AND person_id = 1 ORDER BY cohort_id ASC",
                ),
                (
                    "ingest.rs:1361 affected_cohorts",
                    "SELECT cohort_id FROM cohort_memberships WHERE project_id = 1 AND person_id = 1",
                ),
            ] {
                let plan = explain_plan(conn, sql).join(" | ");
                assert!(
                    !plan.contains("SCAN ")
                        && !plan.contains("ANY(")
                        && !plan.contains("USING PRIMARY KEY (project_id=?)"),
                    "[LEGACY {phase}] {label} regression! Plan: {plan}"
                );
                assert!(
                    plan.contains("idx_cohort_members_person") || plan.contains("idx_cm_person"),
                    "[LEGACY {phase}] {label} must use person cohort index! Plan: {plan}"
                );
            }
            Ok(())
        })
        .expect("verify legacy read-side EQP");
    };

    verify_legacy_delete_eqp(&storage, "PRE-ANALYZE", false);

    // 5. Execute a real `$identify` merge on the upgraded legacy DB (both pre-ANALYZE and post-ANALYZE)!
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!("legacy_anon_1"));
    let mut set_props = PropertyMap::new();
    set_props.insert("plan".into(), json!("enterprise"));

    let resp = storage
        .ingest_batch(
            1,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "legacy_user_1".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "legacy_user_1".to_owned(),
                        timestamp: Some((now + Duration::seconds(1)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: id_props,
                        set: Some(set_props),
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .expect("ingest $identify merge on upgraded legacy v1 DB");
    assert_eq!(resp.accepted, 2);
    assert!(
        resp.warnings.is_empty(),
        "unexpected warnings: {:?}",
        resp.warnings
    );

    // Verify merge migrated distinct_id, cohort membership, and person_merges cleanly!
    let merged_pid: i64 = storage
        .with_reader(|conn| {
            let p1: i64 = conn.query_row(
                "SELECT person_id FROM person_distinct_ids WHERE project_id = 1 AND distinct_id = 'legacy_user_1'",
                [],
                |r| r.get(0),
            )?;
            let p2: i64 = conn.query_row(
                "SELECT person_id FROM person_distinct_ids WHERE project_id = 1 AND distinct_id = 'legacy_anon_1'",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(p1, p2, "legacy_anon_1 must now point to legacy_user_1's person_id");
            let redirected: i64 = conn.query_row(
                "SELECT new_person_id FROM person_merges WHERE project_id = 1 AND old_person_id = 1",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(redirected, p1);
            let in_cohort: i64 = conn.query_row(
                "SELECT COUNT(*) FROM cohort_memberships WHERE project_id = 1 AND cohort_id = 1 AND person_id = ?1",
                [p1],
                |r| r.get(0),
            )?;
            assert_eq!(in_cohort, 1, "cohort membership must migrate onto surviving person");
            let old_deleted: i64 =
                conn.query_row("SELECT COUNT(*) FROM persons WHERE id = 1", [], |r| r.get(0))?;
            assert_eq!(old_deleted, 0, "merged secondary person row must be deleted");
            let old_dpr: i64 = conn.query_row(
                "SELECT COUNT(*) FROM daily_person_rollups WHERE project_id = 1 AND person_id = 1",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(
                old_dpr, 0,
                "legacy merge must delete all migrated daily_person_rollups rows for secondary"
            );
            let new_dpr: i64 = conn.query_row(
                "SELECT COUNT(*) FROM daily_person_rollups WHERE project_id = 1 AND person_id = ?1",
                [p1],
                |r| r.get(0),
            )?;
            assert_eq!(
                new_dpr, 45,
                "legacy merge must migrate all 45 historical daily_person_rollups days onto surviving person"
            );
            Ok(p1)
        })
        .unwrap();
    let detail = storage
        .get_person(1, 1, 20)
        .unwrap()
        .expect("old person_id=1 must redirect to surviving person");
    assert_eq!(detail.person.id, merged_pid);
    assert_eq!(
        detail.person.properties.get("plan"),
        Some(&json!("enterprise"))
    );
    assert_eq!(detail.cohorts, vec![1]);

    // 6. Run ANALYZE, drop & reopen Storage so pooled readers genuinely load sqlite_stat1/sqlite_stat4,
    //    and re-verify DELETE & read EQP post-ANALYZE on the upgraded legacy DB!
    storage.checkpoint_truncate_and_analyze().unwrap();
    drop(storage);
    let storage = Storage::open(StorageConfig::new(dir.path()))
        .expect("reopen upgraded legacy v1 DB post-ANALYZE");
    verify_legacy_delete_eqp(&storage, "POST-ANALYZE", true);
}

#[test]
fn verifies_props_codec_framing_zipbomb_rejection_and_disk_budget() {
    let mut codec = PropsCodec::new().expect("init codec");

    // 1. Empty object -> 0 bytes
    let empty_blob = codec.compress_map(&PropertyMap::new()).unwrap();
    assert!(empty_blob.is_empty());
    assert_eq!(codec.decompress_to_string(&empty_blob).unwrap(), "{}");

    // 2. Tiny JSON -> 0x00 raw tag (never expands!)
    let mut tiny = PropertyMap::new();
    tiny.insert("a".into(), json!(1));
    let tiny_blob = codec.compress_map(&tiny).unwrap();
    assert_eq!(tiny_blob[0], TAG_RAW);
    assert_eq!(codec.decompress_to_map(&tiny_blob).unwrap(), tiny);

    // 3. Plain Zstd (0x01) + raw Zstd magic fallback
    let sample_json = br#"{"$current_url":"https://app.example.com/pricing","$pathname":"/pricing","$browser":"Chrome","$os":"macOS","$device_type":"Desktop","plan":"pro"}"#;
    let plain_tagged = codec.compress_plain_zstd(sample_json).unwrap();
    assert_eq!(plain_tagged[0], TAG_ZSTD_PLAIN);
    assert_eq!(
        codec
            .decompress_to_string(&plain_tagged)
            .unwrap()
            .as_bytes(),
        sample_json
    );
    // Strip 0x01 tag so leading bytes are raw Zstd magic 0x28 B5 2F FD
    let raw_zstd_magic = &plain_tagged[1..];
    assert_eq!(&raw_zstd_magic[..4], &[0x28, 0xB5, 0x2F, 0xFD]);
    assert_eq!(
        codec
            .decompress_to_string(raw_zstd_magic)
            .unwrap()
            .as_bytes(),
        sample_json
    );

    // 4. Corrupt blobs & unknown tags cleanly return StorageError::Codec (never panic)
    assert!(matches!(
        codec.decompress_to_string(&[0xFF, 1, 2, 3]),
        Err(StorageError::Codec(_))
    ));
    assert!(matches!(
        codec.decompress_to_string(&[TAG_ZSTD_DICT_V1, 0xDE, 0xAD, 0xBE, 0xEF]),
        Err(StorageError::Codec(_))
    ));
    assert!(matches!(
        codec.decompress_to_string(&[TAG_ZSTD_PLAIN]),
        Err(StorageError::Codec(_))
    ));
    assert!(matches!(
        codec.decompress_to_string(&[TAG_RAW, 0xFF, 0xFE]),
        Err(StorageError::Codec(_))
    ));

    // 4b. Large legitimate payload (24 KiB > 8 KiB fast scratch) exercises bounded streaming slow path!
    let mut big_map = PropertyMap::new();
    for i in 0..300 {
        big_map.insert(
            format!("attr_{i:03}"),
            json!(format!(
                "value_payload_for_streaming_path_{i:03}_abcdefghijklmnopqrstuvwxyz"
            )),
        );
    }
    let big_raw = serde_json::to_vec(&big_map).unwrap();
    assert!(big_raw.len() > 20_000 && big_raw.len() < 100_000);
    let big_dict = codec.compress_map(&big_map).unwrap();
    assert_eq!(big_dict[0], TAG_ZSTD_DICT_V1);
    assert_eq!(codec.decompress_to_map(&big_dict).unwrap(), big_map);
    let big_plain = codec.compress_plain_zstd(&big_raw).unwrap();
    assert_eq!(big_plain[0], TAG_ZSTD_PLAIN);
    assert_eq!(codec.decompress_to_map(&big_plain).unwrap(), big_map);

    // 5. Zip-bomb rejection: 5 MiB of zeros compresses into < 1 KiB of Zstd, MUST be rejected cleanly!
    let bomb_raw = vec![b' '; 5 * 1024 * 1024];
    let bomb_frame = zstd::bulk::compress(&bomb_raw, 3).expect("compress 5 MiB bomb");
    assert!(bomb_frame.len() < 4096, "5 MiB spaces should compress tiny");
    let mut bomb_tagged = Vec::with_capacity(1 + bomb_frame.len());
    bomb_tagged.push(TAG_ZSTD_PLAIN);
    bomb_tagged.extend_from_slice(&bomb_frame);
    let bomb_res = codec.decompress_to_string(&bomb_tagged);
    assert!(
        matches!(bomb_res, Err(StorageError::Codec(_))),
        "5 MiB zip-bomb MUST be rejected with Codec error, got: {bomb_res:?}"
    );
    // Also test raw Zstd magic fallback path with the 5 MiB bomb!
    assert!(matches!(
        codec.decompress_to_string(&bomb_frame),
        Err(StorageError::Codec(_))
    ));

    // 6. Realistic 280-350 B analytics payloads disk budget over 5,000 rows (< 230 B/row in events.db!)
    let (_dir, storage) = test_storage();
    let now = Utc::now();
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Disk Budget".to_owned(),
                slug: Some("disk-budget".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    let base_ts = now.timestamp_millis() - 5_000_000;
    let ename_id = storage
        .ensure_event_name(proj.id, "$pageview", base_ts)
        .unwrap();

    let person_rows: Vec<SeedPersonRow> = (0..500)
        .map(|i| SeedPersonRow {
            uuid: *Uuid::now_v7().as_bytes(),
            is_identified: i % 10 == 0,
            distinct_ids: vec![format!("u_{i}")],
            properties_json: "{}".to_owned(),
            created_at_ms: base_ts,
            updated_at_ms: base_ts,
        })
        .collect();
    let person_ids = storage.seed_persons_batch(proj.id, &person_rows).unwrap();

    let paths = ["/pricing", "/signup", "/dashboard", "/docs", "/checkout"];
    let browsers = ["Chrome", "Safari", "Firefox", "Edge"];
    let oses = ["macOS", "Windows", "iOS", "Android", "Linux"];
    let sources = ["google", "github", "twitter", "newsletter", "direct"];

    let mut raw_bytes_total = 0usize;
    let mut comp_bytes_total = 0usize;
    let mut rows = Vec::with_capacity(5_000);

    for i in 0..5_000usize {
        let mut p = PropertyMap::new();
        let path = paths[i % paths.len()];
        let browser = browsers[i % browsers.len()];
        let os = oses[i % oses.len()];
        let src = sources[i % sources.len()];
        p.insert(
            "$current_url".into(),
            json!(format!("https://app.example.com{path}")),
        );
        p.insert("$pathname".into(), json!(path));
        p.insert("$browser".into(), json!(browser));
        p.insert("$os".into(), json!(os));
        p.insert("$os_name".into(), json!(os));
        p.insert(
            "$device_type".into(),
            json!(if i % 3 == 0 { "Mobile" } else { "Desktop" }),
        );
        p.insert(
            "$referrer".into(),
            json!(format!("https://{src}.com/search")),
        );
        p.insert("$referring_domain".into(), json!(format!("{src}.com")));
        p.insert("utm_source".into(), json!(src));
        p.insert("utm_medium".into(), json!("organic"));
        p.insert("utm_campaign".into(), json!("launch"));
        p.insert("$screen_width".into(), json!(1920));
        p.insert("$screen_height".into(), json!(1080));

        let raw_json = serde_json::to_vec(&p).unwrap();
        assert!(
            (280..=380).contains(&raw_json.len()),
            "realistic payload size should be ~280-350 B, got {}",
            raw_json.len()
        );
        raw_bytes_total += raw_json.len();
        let blob = codec.compress_json_bytes(&raw_json).unwrap();
        assert_eq!(blob[0], TAG_ZSTD_DICT_V1);
        comp_bytes_total += blob.len();

        let ts_ms = base_ts + (i as i64) * 1_000;
        let uuid = Uuid::now_v7();
        rows.push(PrecompressedEventRow {
            project_id: proj.id,
            uuid: *uuid.as_bytes(),
            event_name_id: ename_id,
            person_id: person_ids[i % person_ids.len()],
            ts_ms,
            seq: i as i64,
            group_ids: [None; 5],
            props_zstd: blob,
            acquisition: Some(AcquisitionDimensions {
                utm_source: src.to_owned(),
                utm_medium: "organic".to_owned(),
                utm_campaign: "launch".to_owned(),
                referring_domain: format!("{src}.com"),
                landing_path: path.to_owned(),
            }),
            is_new_person: i < 500,
        });
    }

    let inserted = storage.seed_precompressed_events_batch(&rows).unwrap();
    assert_eq!(inserted, 5_000);
    storage.checkpoint_truncate_and_analyze().unwrap();

    let sizes = storage.db_file_sizes().unwrap();
    assert_eq!(
        sizes.core_wal_bytes, 0,
        "checkpoint_truncate_and_analyze must leave core.db-wal at 0 bytes, got {}",
        sizes.core_wal_bytes
    );
    assert_eq!(
        sizes.events_wal_bytes, 0,
        "checkpoint_truncate_and_analyze must leave events.db-wal at 0 bytes, got {}",
        sizes.events_wal_bytes
    );
    let avg_raw = raw_bytes_total as f64 / 5_000.0;
    let avg_comp = comp_bytes_total as f64 / 5_000.0;
    let bytes_per_row = sizes.events_db_bytes as f64 / 5_000.0;

    eprintln!(
        "Codec measurement (5,000 realistic rows): avg_raw={avg_raw:.1}B, avg_props_zstd={avg_comp:.1}B ({:.1}x), events.db={:.1} B/row ({} B total)",
        avg_raw / avg_comp,
        bytes_per_row,
        sizes.events_db_bytes
    );

    assert!(
        avg_comp < 90.0,
        "expected dict-v1 compressed props < 90 B avg, got {avg_comp:.1} B"
    );
    assert!(
        bytes_per_row < 230.0,
        "expected events.db < 230 B/row effective budget (3 GB @ 12M), got {bytes_per_row:.1} B/row"
    );
}

#[test]
fn verifies_batched_retention_pruning_preserves_permanent_rollups() {
    let (_dir, storage) = test_storage();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Retention Prune".to_owned(),
                slug: Some("prune-test".to_owned()),
                timezone: None,
                retention_days: Some(30),
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // 25 expired events (45 days old) + 15 active events (5 days old)
    let mut events = Vec::new();
    for i in 0..25 {
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("old_u_{}", i % 5),
            timestamp: Some((now - Duration::days(45) + Duration::minutes(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
    }
    for i in 0..15 {
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("new_u_{}", i % 5),
            timestamp: Some((now - Duration::days(5) + Duration::minutes(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: events,
            },
            now,
        )
        .unwrap();

    // Also add 1 expired admin session + 1 active admin session
    let admin = storage
        .create_admin_user("prune@ratata.local", "hash", None, now)
        .unwrap();
    storage
        .create_admin_session(admin.id, &[1u8; 32], now - Duration::hours(1), now)
        .unwrap();
    storage
        .create_admin_session(admin.id, &[2u8; 32], now + Duration::hours(24), now)
        .unwrap();

    let overview_before = storage
        .query_overview(
            proj.id,
            &OverviewQuery {
                range: DateRange::new(
                    (now - Duration::days(60)).timestamp_millis(),
                    now.timestamp_millis(),
                )
                .unwrap(),
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!(overview_before.total_events, 40);

    // Prune with small batch_size=7 so multiple incremental batches run!
    let stats = storage.prune_expired_events(now, 7).unwrap();
    assert_eq!(stats.events_deleted, 25);
    assert_eq!(stats.dedup_deleted, 25);
    assert_eq!(stats.batches_executed, 4); // 7 + 7 + 7 + 4
    assert_eq!(stats.sessions_deleted, 1);

    // Raw events count in events.db should now be strictly 15
    let (rem_events, rem_dedup): (i64, i64) = storage
        .with_reader(|conn| {
            let e: i64 =
                conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?;
            let d: i64 = conn.query_row("SELECT COUNT(*) FROM events_db.event_dedup", [], |r| {
                r.get(0)
            })?;
            Ok((e, d))
        })
        .unwrap();
    assert_eq!(rem_events, 15);
    assert_eq!(rem_dedup, 15);

    // Active session preserved, expired session deleted
    assert!(storage
        .lookup_admin_session(&[1u8; 32], now)
        .unwrap()
        .is_none());
    assert!(storage
        .lookup_admin_session(&[2u8; 32], now)
        .unwrap()
        .is_some());

    // Permanent daily_*_rollups MUST remain 100% identical to pre-prune overview!
    let overview_after = storage
        .query_overview(
            proj.id,
            &OverviewQuery {
                range: DateRange::new(
                    (now - Duration::days(60)).timestamp_millis(),
                    now.timestamp_millis(),
                )
                .unwrap(),
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!(overview_after, overview_before);
}

#[test]
fn verifies_incremental_vacuum_reclaims_all_freed_pages_on_prune() {
    let (_dir, storage) = test_storage();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Incremental Vacuum".to_owned(),
                slug: Some("inc-vac".to_owned()),
                timezone: None,
                retention_days: Some(30),
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Ingest 500 expired events (40 days old) + 100 fresh events (2 days old) with substantial
    // properties so deleting expired events frees many 4 KiB pages in events.db.
    let mut events = Vec::with_capacity(600);
    for i in 0..500 {
        let mut props = PropertyMap::new();
        props.insert(
            "payload".into(),
            json!(format!("expired_event_payload_{i:04}_{}", "x".repeat(320))),
        );
        props.insert("$pathname".into(), json!(format!("/old/page/{i}")));
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("old_u_{}", i % 25),
            timestamp: Some((now - Duration::days(40) + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    for i in 0..100 {
        let mut props = PropertyMap::new();
        props.insert(
            "payload".into(),
            json!(format!("fresh_event_payload_{i:04}_{}", "y".repeat(160))),
        );
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("fresh_u_{}", i % 10),
            timestamp: Some((now - Duration::days(2) + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: events,
            },
            now,
        )
        .unwrap();
    storage.checkpoint_truncate_and_analyze().unwrap();

    let (pages_before, freelist_before): (i64, i64) = storage
        .with_reader(|conn| {
            let p: i64 = conn.query_row("PRAGMA events_db.page_count", [], |r| r.get(0))?;
            let f: i64 = conn.query_row("PRAGMA events_db.freelist_count", [], |r| r.get(0))?;
            Ok((p, f))
        })
        .unwrap();
    assert!(
        pages_before > 15,
        "expected > 15 pages before prune, got {pages_before}"
    );
    assert_eq!(freelist_before, 0);

    // Prune 500 expired events in 10 batches of 50; each batch steps PRAGMA incremental_vacuum(500) to completion!
    let stats = storage.prune_expired_events(now, 50).unwrap();
    assert_eq!(stats.events_deleted, 500);
    assert_eq!(stats.dedup_deleted, 500);
    assert_eq!(stats.batches_executed, 10);

    // Immediately after prune_expired_events, freelist_count MUST be 0 (not stuck with unreclaimed pages!).
    let (pages_after_prune, freelist_after_prune): (i64, i64) = storage
        .with_reader(|conn| {
            let p: i64 = conn.query_row("PRAGMA events_db.page_count", [], |r| r.get(0))?;
            let f: i64 = conn.query_row("PRAGMA events_db.freelist_count", [], |r| r.get(0))?;
            Ok((p, f))
        })
        .unwrap();
    assert_eq!(
        freelist_after_prune, 0,
        "PRAGMA incremental_vacuum(500) must reclaim ALL freed pages immediately during prune (pages_before={pages_before}, pages_after={pages_after_prune})"
    );
    assert!(
        pages_after_prune < pages_before,
        "expected events.db page_count to shrink after pruning 500/600 rows (before={pages_before}, after={pages_after_prune})"
    );

    storage.checkpoint_truncate_and_analyze().unwrap();
    let freelist_post_ckpt: i64 = storage
        .with_reader(|conn| {
            let f: i64 = conn.query_row("PRAGMA events_db.freelist_count", [], |r| r.get(0))?;
            Ok(f)
        })
        .unwrap();
    assert_eq!(freelist_post_ckpt, 0);
}

#[test]
fn verifies_daily_person_rollups_planner_invariants_across_cardinalities() {
    // Exercise SQLite's planner (with SQLITE_ENABLE_STAT4 genuinely loaded on reopened readers!)
    // across mixed, sticky returning-user, multi-tenant SaaS, skewed B2B, and stale-ANALYZE
    // organic-growth cardinality shapes to prove:
    // 1. overview.rs DAU/WAU/MAU/dau_by_day and trends.rs (pinned with `NOT INDEXED`) ALWAYS use
    //    `SEARCH daily_person_rollups USING PRIMARY KEY (project_id=? AND day_epoch...)` with
    //    ZERO `SCAN`, ZERO `ANY(`, and ZERO `idx_daily_person_rollups_person_proj` (both bound
    //    parameters AND literals; PRE-ANALYZE, fresh POST-ANALYZE, and stale POST-ANALYZE),
    // 2. ingest.rs merge INSERT..SELECT & DELETE ALWAYS use `COVERING INDEX
    //    idx_daily_person_rollups_person_proj (person_id=? AND project_id=?)` with zero SCAN/ANY(.
    #[derive(Clone, Copy)]
    enum SeedMode {
        Mixed,
        Returning,
    }

    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let today_epoch = now.timestamp().div_euclid(86_400);

    let seed_returning_cte =
        |conn: &Connection, project_id: i64, num_days: i64, num_users: i64, base_person: i64| {
            conn.execute(
                "WITH RECURSIVE
                     days(day_ep) AS (
                         SELECT ?2 - ?4 + 1
                         UNION ALL
                         SELECT day_ep + 1 FROM days WHERE day_ep < ?2
                     ),
                     users(u) AS (
                         SELECT 0
                         UNION ALL
                         SELECT u + 1 FROM users WHERE u + 1 < ?5
                     )
                 INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                 SELECT ?1, days.day_ep, ?3 + users.u
                 FROM days CROSS JOIN users",
                params![project_id, today_epoch, base_person, num_days, num_users],
            )
        };

    let seed_mixed_cte =
        |conn: &Connection, project_id: i64, num_days: i64, dau_per_day: i64, base_person: i64| {
            conn.execute(
                "WITH RECURSIVE
                     days(d) AS (
                         SELECT 0
                         UNION ALL
                         SELECT d + 1 FROM days WHERE d + 1 < ?4
                     ),
                     users(u) AS (
                         SELECT 0
                         UNION ALL
                         SELECT u + 1 FROM users WHERE u + 1 < ?5
                     )
                 INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                 SELECT ?1, ?2 - days.d,
                        CASE WHEN (users.u % 3) = 0
                             THEN ?3 + users.u
                             ELSE ?3 + days.d * ?5 + users.u
                        END
                 FROM days CROSS JOIN users",
                params![project_id, today_epoch, base_person, num_days, dau_per_day],
            )
        };

    let verify_dpr_plans = |st: &Storage,
                            scenario_name: &str,
                            phase: &str,
                            target_pids: &[i64],
                            expect_stat1: bool| {
        st.with_reader(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("{scenario_name} | {phase} reader"));
                let dpr_stat1: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_stat1 WHERE tbl = 'daily_person_rollups'",
                    [],
                    |r| r.get(0),
                )?;
                assert!(
                    dpr_stat1 > 0,
                    "[{scenario_name} | {phase}] expected sqlite_stat1 entry for daily_person_rollups, got {dpr_stat1}"
                );
            }
            for &pid in target_pids {
                assert_dpr_read_plans(
                    conn,
                    &format!("{scenario_name} | pid={pid} | {phase}"),
                    pid,
                    today_epoch,
                );
            }
            Ok(())
        })
        .unwrap();

        st.with_core_writer(|conn| {
            if expect_stat1 {
                assert_stat1_loaded(conn, &format!("{scenario_name} | {phase} writer"));
            }
            for &pid in target_pids {
                assert_dpr_merge_plans(
                    conn,
                    &format!("{scenario_name} | pid={pid} | {phase}"),
                    pid,
                    1,
                    2,
                );
            }
            Ok(())
        })
        .unwrap();
    };

    // Part A: Mixed + sticky returning-user single- and multi-tenant shapes
    // (including 10-proj 365d 50 returning users/proj where COUNT(DISTINCT +person_id) still failed!)
    let scenarios: [(&str, usize, i64, i64, SeedMode); 8] = [
        (
            "1-proj 10d full-window MAU (mixed)",
            1,
            10,
            50,
            SeedMode::Mixed,
        ),
        (
            "1-proj 30d high-person-cardinality (mixed)",
            1,
            30,
            250,
            SeedMode::Mixed,
        ),
        (
            "1-proj 365d permanent rollups (mixed)",
            1,
            365,
            50,
            SeedMode::Mixed,
        ),
        (
            "2-proj 365d permanent rollups (mixed)",
            2,
            365,
            25,
            SeedMode::Mixed,
        ),
        (
            "1-proj 30d 1,000 returning users",
            1,
            30,
            1_000,
            SeedMode::Returning,
        ),
        (
            "1-proj 365d 500 returning users",
            1,
            365,
            500,
            SeedMode::Returning,
        ),
        (
            "5-proj 365d 100 returning users/proj",
            5,
            365,
            100,
            SeedMode::Returning,
        ),
        (
            "10-proj 365d 50 returning users/proj",
            10,
            365,
            50,
            SeedMode::Returning,
        ),
    ];

    for (scenario_name, num_projects, num_days, dau_per_day, mode) in scenarios {
        let (dir, storage) = test_storage();
        let mut project_ids = Vec::with_capacity(num_projects);
        for p in 0..num_projects {
            let proj = storage
                .create_project(
                    &CreateProjectInput {
                        name: format!("Planner P{p}"),
                        slug: Some(format!("planner-p{p}")),
                        timezone: None,
                        retention_days: None,
                        replay_ttl_days: None,
                    },
                    now,
                )
                .unwrap();
            project_ids.push(proj.id);
        }

        storage
            .with_core_writer(|conn| {
                let tx = conn.unchecked_transaction()?;
                for (p_idx, &pid) in project_ids.iter().enumerate() {
                    let base_person = (p_idx as i64) * 1_000_000 + 1;
                    match mode {
                        SeedMode::Mixed => {
                            seed_mixed_cte(&tx, pid, num_days, dau_per_day, base_person)?;
                        }
                        SeedMode::Returning => {
                            seed_returning_cte(&tx, pid, num_days, dau_per_day, base_person)?;
                        }
                    }
                }
                tx.commit()?;
                Ok(())
            })
            .unwrap();

        let target_pid = project_ids[0];
        verify_dpr_plans(&storage, scenario_name, "PRE-ANALYZE", &[target_pid], false);

        storage.checkpoint_truncate_and_analyze().unwrap();
        drop(storage);
        let storage = Storage::open(StorageConfig::new(dir.path()))
            .expect("reopen storage for POST-ANALYZE DPR EQP");
        verify_dpr_plans(&storage, scenario_name, "POST-ANALYZE", &[target_pid], true);
    }

    // Part B: 2-proj skewed B2B (P1 = 2,000 returning users x 365d = 730,000 rows vs P2 = 5u x 7d = 35 rows)
    {
        let scenario_name = "2-proj skewed B2B (P1=2000ux365d vs P2=5ux7d)";
        let (dir, storage) = test_storage();
        let p1 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Enterprise Tenant".to_owned(),
                    slug: Some("b2b-enterprise".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();
        let p2 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Tiny Tenant".to_owned(),
                    slug: Some("b2b-tiny".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        storage
            .with_core_writer(|conn| {
                let tx = conn.unchecked_transaction()?;
                seed_returning_cte(&tx, p1.id, 365, 2_000, 1)?;
                seed_returning_cte(&tx, p2.id, 7, 5, 10_000_001)?;
                tx.commit()?;
                Ok(())
            })
            .unwrap();

        verify_dpr_plans(
            &storage,
            scenario_name,
            "PRE-ANALYZE",
            &[p1.id, p2.id],
            false,
        );
        storage.checkpoint_truncate_and_analyze().unwrap();
        drop(storage);
        let storage = Storage::open(StorageConfig::new(dir.path()))
            .expect("reopen skewed B2B storage post-ANALYZE");
        verify_dpr_plans(
            &storage,
            scenario_name,
            "POST-ANALYZE",
            &[p1.id, p2.id],
            true,
        );
    }

    // Part C: Stale-ANALYZE organic growth (500 returning users x 365d -> ANALYZE -> reopen ->
    // insert historical 1-day visitors on days 31..365 WITHOUT re-running ANALYZE -> verify EQP
    // AND end-to-end Storage::query_overview & Storage::query_trends exact counts!).
    {
        let scenario_name = "stale-ANALYZE organic growth";
        let (dir, storage) = test_storage();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Organic Growth".to_owned(),
                    slug: Some("organic-growth".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        storage
            .with_core_writer(|conn| {
                let tx = conn.unchecked_transaction()?;
                seed_returning_cte(&tx, proj.id, 365, 500, 1)?;
                tx.commit()?;
                Ok(())
            })
            .unwrap();

        storage.checkpoint_truncate_and_analyze().unwrap();
        drop(storage);
        let storage = Storage::open(StorageConfig::new(dir.path()))
            .expect("reopen organic growth storage post-ANALYZE");
        verify_dpr_plans(
            &storage,
            scenario_name,
            "FRESH POST-ANALYZE",
            &[proj.id],
            true,
        );

        // Insert 335 historical days (day_off 30..365, i.e., days 31..365 back from today) x 300
        // unique 1-day visitors/day (= 100,500 distinct historical visitors) WITHOUT re-running ANALYZE!
        storage
            .with_core_writer(|conn| {
                let tx = conn.unchecked_transaction()?;
                tx.execute(
                    "WITH RECURSIVE
                         days(d) AS (
                             SELECT 30
                             UNION ALL
                             SELECT d + 1 FROM days WHERE d + 1 < 365
                         ),
                         users(u) AS (
                             SELECT 0
                             UNION ALL
                             SELECT u + 1 FROM users WHERE u + 1 < ?4
                         )
                     INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                     SELECT ?1, ?2 - days.d, ?3 + (days.d - 30) * ?4 + users.u
                     FROM days CROSS JOIN users",
                    params![proj.id, today_epoch, 10_000_000i64, 300i64],
                )?;
                tx.commit()?;
                Ok(())
            })
            .unwrap();

        // Reopen without running ANALYZE so sqlite_stat1/sqlite_stat4 remains genuinely stale!
        drop(storage);
        let storage = Storage::open(StorageConfig::new(dir.path()))
            .expect("reopen organic growth storage with stale ANALYZE");
        verify_dpr_plans(
            &storage,
            scenario_name,
            "STALE POST-ANALYZE",
            &[proj.id],
            true,
        );

        // Execute real Storage::query_overview over 35 days ([now - 34d, now]) verifying exact
        // DAU/WAU/MAU (all strictly 500) and dau_series (800 on days 31..35, 500 on last 30 days)!
        let range_35d = DateRange::new(
            (now - Duration::days(34)).timestamp_millis(),
            now.timestamp_millis(),
        )
        .unwrap();
        let overview = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range: range_35d,
                    top_events_limit: Some(10),
                },
            )
            .expect("query_overview on stale-ANALYZE organic growth");
        assert_eq!(overview.dau, 500, "DAU must equal 500 returning users");
        assert_eq!(overview.wau, 500, "WAU must equal 500 returning users");
        assert_eq!(overview.mau, 500, "MAU must equal 500 returning users");
        assert_eq!(overview.dau_series.len(), 35);
        for (idx, pt) in overview.dau_series.iter().enumerate() {
            let expected = if idx < 5 { 800 } else { 500 };
            assert_eq!(
                pt.count, expected,
                "dau_series[{idx}] ({}) expected {expected}, got {}",
                pt.date, pt.count
            );
        }

        // Also execute real Storage::query_trends (UniqueUsers fast path on daily_person_rollups)!
        let trends = storage
            .query_trends(
                proj.id,
                &TrendsQuery {
                    event: None,
                    range: range_35d,
                    interval: TimeInterval::Day,
                    math: TrendsMath::UniqueUsers,
                    math_group_type_index: None,
                    math_property: None,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: Vec::new(),
                },
                now,
            )
            .expect("query_trends UniqueUsers fast path on stale-ANALYZE organic growth");
        assert_eq!(trends.series.len(), 1);
        assert_eq!(trends.series[0].data.len(), 35);
        for (idx, &val) in trends.series[0].data.iter().enumerate() {
            let expected = if idx < 5 { 800.0 } else { 500.0 };
            assert_eq!(
                val, expected,
                "trends UniqueUsers[{idx}] expected {expected}, got {val}"
            );
        }
    }
}

#[test]
fn verifies_legacy_v1_upgrade_backfills_pefs_and_flag_exposures_crash_safely_and_idempotently() {
    let dir = TempDir::new().expect("create temp dir");
    std::fs::create_dir_all(dir.path().join("tmp")).unwrap();
    let core_path = dir.path().join("core.db");
    let events_path = dir.path().join("events.db");

    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let d0 = (now - Duration::days(3)).timestamp_millis();
    let d1 = (now - Duration::days(2)).timestamp_millis();
    let d2 = (now - Duration::days(1)).timestamp_millis();
    let now_ms = now.timestamp_millis();

    // 1. Seed a realistic legacy v1 `core.db` (no UNIQUE(project_id, id) on persons, no PEFS,
    //    no flag_exposure_events, schema_migrations version=1 only) + populated `events.db`!
    {
        let core = Connection::open(&core_path).expect("create legacy core.db");
        core.execute_batch(
            "PRAGMA page_size = 4096;
             PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at_ms INTEGER NOT NULL);
             CREATE TABLE projects (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, slug TEXT UNIQUE, timezone TEXT NOT NULL DEFAULT 'UTC', retention_days INTEGER NOT NULL DEFAULT 90, replay_ttl_days INTEGER NOT NULL DEFAULT 7, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
             CREATE TABLE event_names (id INTEGER PRIMARY KEY, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, first_seen_ms INTEGER NOT NULL, last_seen_ms INTEGER NOT NULL, UNIQUE (project_id, name));
             CREATE TABLE persons (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, uuid BLOB NOT NULL, is_identified INTEGER NOT NULL DEFAULT 0, properties TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, UNIQUE (project_id, uuid));
             CREATE TABLE person_distinct_ids (project_id INTEGER NOT NULL, distinct_id TEXT NOT NULL, person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE, created_at_ms INTEGER NOT NULL, PRIMARY KEY (project_id, distinct_id)) WITHOUT ROWID;
             CREATE TABLE person_merges (project_id INTEGER NOT NULL, old_person_id INTEGER NOT NULL, new_person_id INTEGER NOT NULL, merged_at_ms INTEGER NOT NULL, PRIMARY KEY (project_id, old_person_id)) WITHOUT ROWID;
             CREATE TABLE hash_key_overrides (project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE, feature_flag_key TEXT NOT NULL, hash_key TEXT NOT NULL, created_at_ms INTEGER NOT NULL, PRIMARY KEY (project_id, person_id, feature_flag_key)) WITHOUT ROWID;
             CREATE TABLE cohorts (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT, is_static INTEGER NOT NULL DEFAULT 0, definition_json TEXT NOT NULL DEFAULT '{}', member_count INTEGER NOT NULL DEFAULT 0, last_computed_at_ms INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
             CREATE TABLE cohort_memberships (project_id INTEGER NOT NULL, cohort_id INTEGER NOT NULL REFERENCES cohorts(id) ON DELETE CASCADE, person_id INTEGER NOT NULL REFERENCES persons(id) ON DELETE CASCADE, added_at_ms INTEGER NOT NULL, PRIMARY KEY (project_id, cohort_id, person_id)) WITHOUT ROWID;
             CREATE TABLE experiments (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, description TEXT, feature_flag_key TEXT NOT NULL, metric_type TEXT NOT NULL DEFAULT 'conversion', goal_event TEXT NOT NULL, goal_property TEXT, control_variant TEXT NOT NULL DEFAULT 'control', variants_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'draft', alpha REAL NOT NULL DEFAULT 0.05, min_sample_size INTEGER NOT NULL DEFAULT 100, start_at_ms INTEGER, end_at_ms INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
             CREATE TABLE feature_flags (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE, key TEXT NOT NULL, name TEXT, active INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0, ensure_experience_continuity INTEGER NOT NULL DEFAULT 0, filters_json TEXT NOT NULL DEFAULT '{}', created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
             CREATE TABLE daily_event_rollups (project_id INTEGER NOT NULL, day TEXT NOT NULL, event_name_id INTEGER NOT NULL, event_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, day, event_name_id)) WITHOUT ROWID;
             CREATE TABLE daily_person_rollups (project_id INTEGER NOT NULL, day_epoch INTEGER NOT NULL, person_id INTEGER NOT NULL, PRIMARY KEY (project_id, day_epoch, person_id)) WITHOUT ROWID;
             CREATE TABLE daily_acquisition_rollups (project_id INTEGER NOT NULL, day TEXT NOT NULL, utm_source TEXT NOT NULL DEFAULT '', utm_medium TEXT NOT NULL DEFAULT '', utm_campaign TEXT NOT NULL DEFAULT '', referring_domain TEXT NOT NULL DEFAULT '', landing_path TEXT NOT NULL DEFAULT '', event_count INTEGER NOT NULL DEFAULT 0, new_person_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path)) WITHOUT ROWID;",
        )
        .unwrap();
        core.execute(
            "INSERT INTO schema_migrations (version, name, applied_at_ms) VALUES (1, 'v1_initial_core_schema', ?1)",
            [now_ms],
        )
        .unwrap();
        core.execute(
            "INSERT INTO projects (id, name, slug, created_at_ms, updated_at_ms) VALUES (1, 'Backfill', 'backfill', ?1, ?1)",
            [now_ms],
        )
        .unwrap();
        core.execute(
            "INSERT INTO event_names (id, project_id, name, first_seen_ms, last_seen_ms) VALUES (1, 1, '$pageview', ?1, ?2), (2, 1, '$feature_flag_called', ?1, ?2), (3, 1, 'purchase', ?1, ?2)",
            params![d0, now_ms],
        )
        .unwrap();
        // Persons 1 and 2 exist; person 10 was merged into person 1; person 999999 is an orphan!
        for pid in [1i64, 2] {
            let u = Uuid::now_v7();
            core.execute(
                "INSERT INTO persons (id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms) VALUES (?1, 1, ?2, 1, '{}', ?3, ?3)",
                params![pid, u.as_bytes().as_slice(), d0],
            )
            .unwrap();
        }
        core.execute(
            "INSERT INTO person_merges (project_id, old_person_id, new_person_id, merged_at_ms) VALUES (1, 10, 1, ?1)",
            [d1],
        )
        .unwrap();

        let mut events = Connection::open(&events_path).expect("create legacy events.db");
        events
            .execute_batch(
                "PRAGMA page_size = 4096;
                 PRAGMA auto_vacuum = INCREMENTAL;
                 PRAGMA journal_mode = WAL;",
            )
            .unwrap();
        ratata_storage::migrations::migrate_events(&mut events).unwrap();

        let mut codec = PropsCodec::new().unwrap();
        let insert_ev = |ename_id: i64, pid: i64, ts_ms: i64, seq: i64, blob: &[u8]| {
            let u = Uuid::now_v7();
            events
                .execute(
                    "INSERT INTO event_dedup (project_id, uuid) VALUES (1, ?1)",
                    [u.as_bytes().as_slice()],
                )
                .unwrap();
            events
                .execute(
                    "INSERT INTO events (project_id, uuid, event_name_id, person_id, ts_ms, seq, props_zstd) VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6)",
                    params![u.as_bytes().as_slice(), ename_id, pid, ts_ms, seq, blob],
                )
                .unwrap();
        };

        // Person 1: un-rewritten merged old_person_id=10 had earlier $pageview at d0; person 1 at d2.
        // Backfill MUST resolve 10 -> 1 and pick MIN(d0, d2) = d0!
        insert_ev(1, 10, d0, 0, &[]);
        insert_ev(1, 1, d2, 1, &[]);
        // Person 2: $pageview at d1 and d2 -> MIN = d1.
        insert_ev(1, 2, d1, 0, &[]);
        insert_ev(1, 2, d2, 1, &[]);
        // Orphaned synthetic person_id=999999 -> MUST be skipped cleanly without FK error!
        insert_ev(1, 999_999, d0, 0, &[]);

        // Flag exposures:
        // - old_person_id=10 exposed to string variant "control" at d0 (resolved to person 1)
        let exp_ctrl = codec
            .compress_json_bytes(
                br#"{"$feature_flag":"legacy-exp","$feature_flag_response":"control"}"#,
            )
            .unwrap();
        insert_ev(2, 10, d0, 0, &exp_ctrl);
        // - person 2 exposed to bool `true` variant on bool-flag and "variant_a" on legacy-exp
        let exp_var = codec
            .compress_json_bytes(
                br#"{"$feature_flag":"legacy-exp","$feature_flag_response":"variant_a"}"#,
            )
            .unwrap();
        insert_ev(2, 2, d1, 0, &exp_var);
        let exp_bool = codec
            .compress_json_bytes(br#"{"$feature_flag":"bool-flag","$feature_flag_response":true}"#)
            .unwrap();
        insert_ev(2, 2, d1, 1, &exp_bool);
        // - Invalid response types, empty flag, corrupt blob, and orphaned person MUST be skipped cleanly!
        let exp_num = codec
            .compress_json_bytes(br#"{"$feature_flag":"legacy-exp","$feature_flag_response":42}"#)
            .unwrap();
        insert_ev(2, 1, d2, 2, &exp_num);
        let exp_empty = codec
            .compress_json_bytes(br#"{"$feature_flag":"","$feature_flag_response":"control"}"#)
            .unwrap();
        insert_ev(2, 1, d2, 3, &exp_empty);
        insert_ev(2, 1, d2, 4, &[TAG_ZSTD_DICT_V1, 0xFF, 0x00]);
        insert_ev(2, 999_999, d0, 5, &exp_ctrl);

        // Purchase goal for person 1 at d2 (after exposure at d0)
        insert_ev(3, 1, d2, 0, &[]);
    }

    // 2. Open via Storage::open -> runs migrate_core + crash-safe backfill version 2!
    let verify_backfilled_state = |st: &Storage, label: &str| {
        st.with_reader(|conn| {
            let v2_exists: i64 = conn.query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 2",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(v2_exists, 1, "[{label}] expected schema_migrations version 2");

            // Check exact person_event_first_seen rows for $pageview (ename_id=1)
            let p1_first: i64 = conn.query_row(
                "SELECT first_ts_ms FROM person_event_first_seen WHERE event_name_id = 1 AND project_id = 1 AND person_id = 1",
                [],
                |r| r.get(0),
            )?;
            let p2_first: i64 = conn.query_row(
                "SELECT first_ts_ms FROM person_event_first_seen WHERE event_name_id = 1 AND project_id = 1 AND person_id = 2",
                [],
                |r| r.get(0),
            )?;
            let pefs_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM person_event_first_seen WHERE event_name_id = 1",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(p1_first, d0, "[{label}] person 1 merged first_ts_ms must be d0");
            assert_eq!(p2_first, d1, "[{label}] person 2 first_ts_ms must be d1");
            assert_eq!(pefs_cnt, 2, "[{label}] orphan 999999 & old_person_id 10 must not appear");

            // Check exact flag_exposure_events rows
            let mut stmt = conn.prepare(
                "SELECT feature_flag_key, person_id, variant
                 FROM flag_exposure_events
                 ORDER BY feature_flag_key ASC, ts_ms ASC, seq ASC",
            )?;
            let fee_rows: Vec<(String, i64, String)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                fee_rows,
                vec![
                    ("bool-flag".to_owned(), 2, "true".to_owned()),
                    ("legacy-exp".to_owned(), 1, "control".to_owned()),
                    ("legacy-exp".to_owned(), 2, "variant_a".to_owned()),
                ],
                "[{label}] backfilled flag_exposure_events mismatch"
            );
            Ok(())
        })
        .unwrap();

        // End-to-end FirstTime retention query over [d1, d2]: person 1 had prior d0 so MUST be
        // excluded; person 2 entered at d1 and returned at d2!
        let ret = st
            .query_retention(
                1,
                &RetentionQuery {
                    target_event: "$pageview".to_owned(),
                    returning_event: None,
                    range: DateRange::new(d1, d2).unwrap(),
                    period: TimeInterval::Day,
                    periods_count: 2,
                    retention_type: RetentionType::FirstTime,
                    window_type: RetentionWindowType::Fixed,
                    filters: Vec::new(),
                },
                now,
            )
            .unwrap();
        assert_eq!(ret.cohorts.len(), 2, "[{label}] expected 2 daily cohorts");
        assert_eq!(
            ret.cohorts[0].size, 1,
            "[{label}] day d1 cohort size must be 1 (person 2 only)"
        );
        assert_eq!(
            ret.cohorts[0].counts,
            vec![1, 1],
            "[{label}] person 2 retained on d2"
        );
        assert_eq!(
            ret.cohorts[1].size, 0,
            "[{label}] person 1 excluded as prior visitor"
        );
    };

    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open & backfill legacy DB");
    verify_backfilled_state(&storage, "first open");

    // Verify end-to-end experiment results against backfilled flag_exposure_events!
    let exp = storage
        .create_experiment(
            1,
            &CreateExperimentInput {
                name: "Legacy Backfill Exp".to_owned(),
                description: None,
                feature_flag_key: "legacy-exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(DateTime::from_timestamp_millis(d0).unwrap()),
                end_at: None,
            },
            now,
        )
        .unwrap();
    let res = storage
        .compute_experiment_results(1, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(res.total_exposures, 2);
    if let ExperimentStatsPayload::Conversion(c) = res.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let var_a = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
        assert_eq!((ctrl.exposures, ctrl.conversions), (1, 1));
        assert_eq!((var_a.exposures, var_a.conversions), (1, 0));
    } else {
        panic!("expected conversion experiment payload");
    }

    // 3. Reopen a second time: version 2 short-circuits in O(1) and state remains strictly identical!
    drop(storage);
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("second open idempotency");
    verify_backfilled_state(&storage, "second open");
}

#[test]
fn verifies_prune_deletes_expired_flag_exposures_in_batches_while_preserving_pefs() {
    let (_dir, storage) = test_storage();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj_short = storage
        .create_project(
            &CreateProjectInput {
                name: "Short Retention".to_owned(),
                slug: Some("short-ret".to_owned()),
                timezone: None,
                retention_days: Some(30),
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    let proj_long = storage
        .create_project(
            &CreateProjectInput {
                name: "Long Retention".to_owned(),
                slug: Some("long-ret".to_owned()),
                timezone: None,
                retention_days: Some(90),
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Ingest expired (45d old) and fresh (5d old) events across two projects and two unregistered flag keys!
    let mut short_events = Vec::new();
    for i in 0..8 {
        let mut props = PropertyMap::new();
        props.insert(
            "$feature_flag".into(),
            json!(if i % 2 == 0 {
                "unregistered-a"
            } else {
                "unregistered-b"
            }),
        );
        props.insert("$feature_flag_response".into(), json!("variant_a"));
        short_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: format!("short_old_{i}"),
            timestamp: Some((now - Duration::days(45) + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    for i in 0..4 {
        let mut props = PropertyMap::new();
        props.insert("$feature_flag".into(), json!("unregistered-a"));
        props.insert("$feature_flag_response".into(), json!("control"));
        short_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: format!("short_fresh_{i}"),
            timestamp: Some((now - Duration::days(5) + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            proj_short.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: short_events,
            },
            now,
        )
        .unwrap();

    // Long-retention project has 45d-old exposures (NOT expired under 90d retention!)
    let mut long_events = Vec::new();
    for i in 0..3 {
        let mut props = PropertyMap::new();
        props.insert("$feature_flag".into(), json!("unregistered-a"));
        props.insert("$feature_flag_response".into(), json!(true));
        long_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: format!("long_u_{i}"),
            timestamp: Some((now - Duration::days(45) + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            proj_long.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: long_events,
            },
            now,
        )
        .unwrap();

    // Before prune: 15 total PEFS rows and 15 total flag_exposure_events rows.
    let (pefs_before, fee_before): (i64, i64) = storage
        .with_reader(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM person_event_first_seen", [], |r| {
                    r.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM flag_exposure_events", [], |r| {
                    r.get(0)
                })?,
            ))
        })
        .unwrap();
    assert_eq!((pefs_before, fee_before), (15, 15));

    // Prune with small batch_size=3 to force multi-chunk bounded deletions on both events.db and flag_exposure_events!
    let stats = storage.prune_expired_events(now, 3).unwrap();
    assert_eq!(
        stats.events_deleted, 8,
        "PruneStats must track events.db rows only"
    );
    assert_eq!(stats.dedup_deleted, 8);
    assert_eq!(stats.batches_executed, 3); // 3 + 3 + 2

    // After prune: ALL 15 PEFS rows preserved permanently; 8 expired short-project exposures deleted,
    // 4 fresh short-project + 3 active long-project exposures (= 7) preserved!
    let (pefs_after, fee_short_after, fee_long_after): (i64, i64, i64) = storage
        .with_reader(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM person_event_first_seen", [], |r| {
                    r.get(0)
                })?,
                conn.query_row(
                    "SELECT COUNT(*) FROM flag_exposure_events WHERE project_id = ?1",
                    [proj_short.id],
                    |r| r.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM flag_exposure_events WHERE project_id = ?1",
                    [proj_long.id],
                    |r| r.get(0),
                )?,
            ))
        })
        .unwrap();
    assert_eq!(
        pefs_after, 15,
        "person_event_first_seen MUST be preserved permanently across prune_expired_events"
    );
    assert_eq!(
        fee_short_after, 4,
        "all 8 expired exposures in short-retention project must be pruned"
    );
    assert_eq!(
        fee_long_after, 3,
        "all 3 active exposures in long-retention project must be preserved"
    );
}

#[test]
fn verifies_prune_expired_sentinel_preserves_exact_batch_counts_across_targets() {
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);

    // Exercise exact-multiple, non-multiple, single-row, and multi-target sentinel-last reordering
    // where EVERY row in `events.db` is expired (so row `id == max_event_id` itself MUST be
    // retained through all preceding chunks/targets and deleted atomically in the final chunk).
    for (target_a_count, target_b_count, batch_size, expected_batches) in [
        (21usize, 0usize, 7usize, 3u64), // exact multiple: 7 + 7 + (6 + sentinel)
        (22, 0, 7, 4),                   // +1 over multiple: 7 + 7 + 7 + (0 + sentinel)
        (25, 0, 7, 4),                   // partial final chunk: 7 + 7 + 7 + (3 + sentinel)
        (1, 0, 7, 1),                    // sentinel-only single row
        (5, 0, 1, 5),                    // batch_size = 1
        (7, 5, 3, 5), // multi-target where sentinel belongs to FIRST target (A): B=ceil(5/3)=2 + A=ceil(7/3)=3
    ] {
        let (_dir, storage) = test_storage();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Sentinel Prune".to_owned(),
                    slug: Some("sentinel-prune".to_owned()),
                    timezone: None,
                    retention_days: Some(30),
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        let mut events = Vec::with_capacity(target_a_count + target_b_count);
        // Insert A first (minus 1), then all B, then A's final row LAST so `max_event_id`
        // belongs to the FIRST event_name_id (target A), forcing sentinel-last reordering!
        let a_prefix = target_a_count.saturating_sub(1);
        for i in 0..a_prefix {
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "ev_a".to_owned(),
                distinct_id: format!("u_a_{i}"),
                timestamp: Some(
                    (now - Duration::days(45) + Duration::seconds(i as i64)).to_rfc3339(),
                ),
                offset: None,
                sent_at: None,
                seq: Some(i as u64),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        for i in 0..target_b_count {
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "ev_b".to_owned(),
                distinct_id: format!("u_b_{i}"),
                timestamp: Some(
                    (now - Duration::days(44) + Duration::seconds(i as i64)).to_rfc3339(),
                ),
                offset: None,
                sent_at: None,
                seq: Some(i as u64),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        if target_a_count > 0 {
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "ev_a".to_owned(),
                distinct_id: "u_a_sentinel".to_owned(),
                timestamp: Some((now - Duration::days(43)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(9999),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }

        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: events,
                },
                now,
            )
            .unwrap();

        let total = (target_a_count + target_b_count) as u64;
        let stats = storage.prune_expired_events(now, batch_size).unwrap();
        assert_eq!(
            stats.events_deleted, total,
            "case=({target_a_count},{target_b_count},bs={batch_size}) events_deleted mismatch"
        );
        assert_eq!(
            stats.dedup_deleted, total,
            "case=({target_a_count},{target_b_count},bs={batch_size}) dedup_deleted mismatch"
        );
        assert_eq!(
            stats.batches_executed, expected_batches,
            "case=({target_a_count},{target_b_count},bs={batch_size}) batches_executed mismatch"
        );

        let (rem_ev, rem_dedup): (i64, i64) = storage
            .with_reader(|conn| {
                Ok((
                    conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?,
                    conn.query_row("SELECT COUNT(*) FROM events_db.event_dedup", [], |r| {
                        r.get(0)
                    })?,
                ))
            })
            .unwrap();
        assert_eq!((rem_ev, rem_dedup), (0, 0));
    }
}
