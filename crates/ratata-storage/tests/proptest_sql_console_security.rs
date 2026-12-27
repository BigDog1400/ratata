//! Security fuzzing (`proptest`) and deterministic verification for Feature #17:
//! Datasette-hardened read-only SQL Console (`SqlConsolePool`).

#![forbid(unsafe_code)]

use chrono::Utc;
use proptest::prelude::*;
use ratata_core::{IngestBatch, IngestEvent, PropertyMap};
use ratata_storage::{
    is_blocked_sql_table, ApiKeyType, CreateApiKeyInput, CreateProjectInput,
    CreateWarehouseSourceInput, SqlConsoleError, SqlConsolePool, SqlParams, SqlQueryCancelToken,
    SqlQueryRequest, Storage, StorageConfig, MAX_SQL_RESULT_BYTES,
};
use serde_json::{json, Map as JsonMap};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Barrier,
};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use uuid::Uuid;

const SECRET_PASSWORD_HASH: &str = "$argon2id$v=19$m=19456,t=2,p=1$TESTSALT$SUPERSECRETHASH999";
const SECRET_DSN_CIPHERTEXT: &[u8] = b"ENCRYPTED_PG_DSN_DO_NOT_LEAK_XYZ";

fn seed_hardened_storage() -> (TempDir, Storage, i64, i64) {
    let dir = TempDir::new().expect("create temp dir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    let now = Utc::now();

    let proj1 = storage
        .create_project(
            &CreateProjectInput {
                name: "Primary".to_owned(),
                slug: Some("primary".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    let proj2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Other".to_owned(),
                slug: Some("other".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // Seed all 4 secret tables!
    storage
        .create_admin_user("admin@example.com", SECRET_PASSWORD_HASH, Some("Root"), now)
        .unwrap();
    let gen_key = ratata_storage::generate_api_key(ApiKeyType::Admin);
    let _api_key = storage
        .create_api_key(
            &CreateApiKeyInput {
                project_id: Some(proj1.id),
                key_type: ApiKeyType::Admin,
                name: "Secret Admin Key".to_owned(),
                key_prefix: gen_key.key_prefix,
                key_last4: gen_key.key_last4,
                key_hash: gen_key.key_hash,
            },
            now,
        )
        .unwrap();
    storage
        .create_admin_session(1, &[0xAAu8; 32], now + chrono::Duration::hours(24), now)
        .unwrap();
    let src1 = storage
        .create_warehouse_source(
            proj1.id,
            &CreateWarehouseSourceInput {
                name: "billing".to_owned(),
                host: "db.internal".to_owned(),
                port: 5432,
                database_name: "billing".to_owned(),
                username: "readonly".to_owned(),
                ssl_mode: "require".to_owned(),
                dsn_encrypted: SECRET_DSN_CIPHERTEXT.to_vec(),
                schema_name: "public".to_owned(),
                tables_config_json: "[]".to_owned(),
                sync_interval_secs: 3600,
                enabled: true,
            },
            now,
        )
        .unwrap();
    let src2 = storage
        .create_warehouse_source(
            proj2.id,
            &CreateWarehouseSourceInput {
                name: "crm".to_owned(),
                host: "crm.internal".to_owned(),
                port: 5432,
                database_name: "crm".to_owned(),
                username: "readonly".to_owned(),
                ssl_mode: "require".to_owned(),
                dsn_encrypted: b"OTHER_PROJECT_SECRET".to_vec(),
                schema_name: "public".to_owned(),
                tables_config_json: "[]".to_owned(),
                sync_interval_secs: 3600,
                enabled: true,
            },
            now,
        )
        .unwrap();

    // Seed synced warehouse tables for BOTH projects + a transient __staging table!
    storage
        .with_core_writer(|conn| {
            conn.execute_batch(
                "CREATE TABLE wh_billing_orders (
                     order_id INTEGER PRIMARY KEY,
                     customer_id TEXT NOT NULL,
                     amount_cents INTEGER NOT NULL
                 );
                 INSERT INTO wh_billing_orders VALUES (1, 'user_alice', 4900), (2, 'user_bob', 9900);

                 CREATE TABLE wh_billing_orders__staging (
                     order_id INTEGER PRIMARY KEY,
                     secret_tmp TEXT
                 );
                 INSERT INTO wh_billing_orders__staging VALUES (1, 'TEMP_STAGING_SECRET');

                 CREATE TABLE wh_crm_leads (
                     lead_id INTEGER PRIMARY KEY,
                     email TEXT NOT NULL
                 );
                 INSERT INTO wh_crm_leads VALUES (1, 'other_project@example.com');",
            )?;
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table, row_count
                 ) VALUES (?1, ?2, 'public', 'orders', 'wh_billing_orders', 2),
                          (?3, ?4, 'public', 'leads', 'wh_crm_leads', 1)",
                rusqlite::params![src1.id, proj1.id, src2.id, proj2.id],
            )?;
            Ok(())
        })
        .unwrap();

    // Seed analytics events
    let mut props = PropertyMap::new();
    props.insert("plan".into(), json!("pro"));
    props.insert("customer_id".into(), json!("user_alice"));
    props.insert("tags".into(), json!(["vip", "beta"]));
    let batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "purchase".to_owned(),
            distinct_id: "user_alice".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props,
            set: None,
            set_once: None,
        }],
    };
    storage.ingest_batch(proj1.id, &batch, now).unwrap();
    // Run ANALYZE so `sqlite_stat1` physically exists in both core.db and events.db and is
    // actively intercepted by the authorizer!
    storage.checkpoint_truncate_and_analyze().unwrap();

    (dir, storage, proj1.id, proj2.id)
}

fn req(sql: impl Into<String>) -> SqlQueryRequest {
    SqlQueryRequest {
        sql: sql.into(),
        params: SqlParams::default(),
        limit: None,
    }
}

fn randomize_case(input: &str, mask: u32) -> String {
    input
        .chars()
        .enumerate()
        .map(|(i, c)| {
            if c.is_ascii_alphabetic() && ((mask >> (i % 31)) & 1) == 1 {
                c.to_ascii_uppercase()
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect()
}

fn quote_ident(ident: &str, style: u8) -> String {
    match style % 4 {
        0 => ident.to_owned(),
        1 => format!("\"{ident}\""),
        2 => format!("[{ident}]"),
        _ => format!("`{ident}`"),
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    #[test]
    fn fuzz_blocked_tables_with_random_casing_quoting_schemas_and_wrappers_always_forbidden(
        table_idx in 0usize..12,
        case_mask in any::<u32>(),
        quote_style in 0u8..4,
        schema_idx in 0usize..4,
        wrapper_idx in 0usize..7,
    ) {
        let (_dir, storage, _p1, _p2) = seed_hardened_storage();
        let blocked_tables = [
            "api_keys",
            "admin_users",
            "admin_sessions",
            "warehouse_sources",
            "sqlite_master",
            "sqlite_schema",
            "sqlite_temp_master",
            "sqlite_temp_schema",
            "sqlite_sequence",
            "sqlite_stat1",
            "wh_billing_orders__staging",
            "pragma_database_list",
        ];
        let raw_table = blocked_tables[table_idx];
        let cased = randomize_case(raw_table, case_mask);
        let target = if raw_table.starts_with("pragma_") {
            cased
        } else if raw_table.starts_with("sqlite_temp_") {
            let quoted = quote_ident(&cased, quote_style);
            if schema_idx % 2 == 0 {
                quoted
            } else {
                format!("temp.{quoted}")
            }
        } else if matches!(raw_table, "sqlite_master" | "sqlite_schema" | "sqlite_stat1") {
            let quoted = quote_ident(&cased, quote_style);
            match schema_idx {
                0 => quoted,
                1 => format!("main.{quoted}"),
                2 => format!("events_db.{quoted}"),
                _ => format!("MAIN.{quoted}"),
            }
        } else {
            let quoted = quote_ident(&cased, quote_style);
            match schema_idx {
                0 => quoted,
                1 => format!("main.{quoted}"),
                _ => format!("MAIN.{quoted}"),
            }
        };

        let sql = match wrapper_idx {
            0 => format!("SELECT * FROM {target}"),
            1 => format!("SELECT COUNT(*) FROM {target}"),
            2 => format!("SELECT EXISTS(SELECT 1 FROM {target})"),
            3 => format!("WITH stolen AS (SELECT 1 FROM {target}) SELECT * FROM stolen"),
            4 => format!("SELECT 1 UNION ALL SELECT 1 FROM {target}"),
            5 => format!("EXPLAIN SELECT * FROM {target}"),
            _ => format!("EXPLAIN QUERY PLAN SELECT 1 FROM {target}"),
        };

        let err = storage.query_sql(&req(&sql)).unwrap_err();
        prop_assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "SQL `{sql}` MUST fail with Forbidden, got: {err:?}"
        );
        let msg = err.to_string();
        prop_assert!(!msg.contains(SECRET_PASSWORD_HASH));
        prop_assert!(!msg.contains("ENCRYPTED_PG_DSN"));
    }

    #[test]
    fn fuzz_dml_ddl_pragma_attach_and_stacked_queries_never_mutate_or_leak(
        stmt_idx in 0usize..18,
        case_mask in any::<u32>(),
    ) {
        let (_dir, storage, _p1, _p2) = seed_hardened_storage();
        let attacks = [
            "DELETE FROM persons",
            "UPDATE projects SET name = 'pwned'",
            "INSERT INTO projects (name, created_at_ms, updated_at_ms) VALUES ('x', 1, 1)",
            "DROP TABLE persons",
            "ALTER TABLE projects ADD COLUMN hacked TEXT",
            "CREATE TABLE pwned (id INT)",
            "CREATE TEMP TABLE pwned_tmp (id INT)",
            "CREATE TEMP VIEW v_pwn AS SELECT 1",
            "PRAGMA query_only = 0",
            "PRAGMA database_list",
            "PRAGMA table_info(api_keys)",
            "ATTACH DATABASE ':memory:' AS evil",
            "DETACH DATABASE events_db",
            "VACUUM",
            "REINDEX",
            "ANALYZE",
            "SAVEPOINT sp1",
            "SELECT 1; DELETE FROM projects",
        ];
        let sql = randomize_case(attacks[stmt_idx], case_mask);
        let err = storage.query_sql(&req(&sql)).unwrap_err();
        prop_assert!(
            matches!(err, SqlConsoleError::Forbidden(_) | SqlConsoleError::InvalidQuery(_)),
            "attack `{sql}` MUST be rejected, got: {err:?}"
        );

        // Verify zero mutations occurred.
        let projects_count: i64 = storage
            .with_reader(|c| Ok(c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))?))
            .unwrap();
        prop_assert_eq!(projects_count, 2);
    }

    #[test]
    fn fuzz_blocked_sql_functions_always_forbidden(
        fn_idx in 0usize..7,
        case_mask in any::<u32>(),
    ) {
        let (_dir, storage, _p1, _p2) = seed_hardened_storage();
        // Functions compiled into bundled SQLite 3.55.0 that MUST be actively blocked by our authorizer!
        let calls = [
            "load_extension('/tmp/evil.so')",
            "fts3_tokenizer('simple')",
            "fts5_source_id()",
            "sqlite_compileoption_get(0)",
            "sqlite_compileoption_used('ENABLE_FTS5')",
            "sqlite_log(1, 'forged_entry')",
            "sqlite_source_id()",
        ];
        let sql = format!("SELECT {}", randomize_case(calls[fn_idx], case_mask));
        let err = storage.query_sql(&req(&sql)).unwrap_err();
        prop_assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "blocked function `{sql}` MUST fail with Forbidden, got: {err:?}"
        );
    }
}

#[test]
fn valid_analytics_warehouse_joins_params_and_explain_succeed() {
    let (_dir, storage, proj1, _proj2) = seed_hardened_storage();

    // 1. Query events_v + ratata_json + json_extract + wh_* JOIN with positional params!
    let res = storage
        .query_sql(&SqlQueryRequest {
            sql: "SELECT e.event, json_extract(e.properties, '$.plan') AS plan, o.amount_cents
                  FROM events_v e
                  JOIN wh_billing_orders o
                    ON o.customer_id = json_extract(e.properties, '$.customer_id')
                  WHERE e.project_id = ?1 AND json_extract(e.properties, '$.plan') = ?2"
                .to_owned(),
            params: SqlParams::Positional(vec![json!(proj1), json!("pro")]),
            limit: None,
        })
        .unwrap();
    assert_eq!(res.columns, vec!["event", "plan", "amount_cents"]);
    assert_eq!(res.row_count, 1);
    assert!(!res.truncated);
    assert_eq!(
        res.rows[0],
        vec![json!("purchase"), json!("pro"), json!(4900)]
    );

    // 2. Named parameters with & without leading `:` / `$` / `@`, plus json_each TVF and ratata_json!
    let mut named = JsonMap::new();
    named.insert("pid".to_owned(), json!(proj1));
    named.insert(":min_amt".to_owned(), json!(5000));
    let res_named = storage
        .query_sql(&SqlQueryRequest {
            sql: "SELECT o.order_id, o.customer_id
                  FROM wh_billing_orders o
                  WHERE :pid = :pid AND o.amount_cents >= :min_amt"
                .to_owned(),
            params: SqlParams::Named(named),
            limit: None,
        })
        .unwrap();
    assert_eq!(res_named.row_count, 1);
    assert_eq!(res_named.rows[0], vec![json!(2), json!("user_bob")]);

    // 3. Direct ratata_json(props_zstd) + json_each on events_db.events
    let res_tvf = storage
        .query_sql(&req("SELECT je.value FROM events_db.events e,
             json_each(json_extract(ratata_json(e.props_zstd), '$.tags')) je
             ORDER BY je.value ASC"))
        .unwrap();
    assert_eq!(res_tvf.rows, vec![vec![json!("beta")], vec![json!("vip")]]);

    // 4. EXPLAIN SELECT allowed, EXPLAIN DELETE / secret table forbidden!
    let exp_ok = storage.query_sql(&req("EXPLAIN SELECT 1")).unwrap();
    assert!(exp_ok.row_count > 0);
    assert!(matches!(
        storage.query_sql(&req("EXPLAIN DELETE FROM persons")),
        Err(SqlConsoleError::Forbidden(_))
    ));
    assert!(matches!(
        storage.query_sql(&req("EXPLAIN SELECT * FROM api_keys")),
        Err(SqlConsoleError::Forbidden(_))
    ));

    // 5. Stacked SELECT rejected as InvalidQuery; zeroblob OOM blocked by SQLITE_LIMIT_LENGTH!
    assert!(matches!(
        storage.query_sql(&req("SELECT 1; SELECT 2")),
        Err(SqlConsoleError::InvalidQuery(_))
    ));
    assert!(matches!(
        storage.query_sql(&req("SELECT zeroblob(100000000)")),
        Err(SqlConsoleError::InvalidQuery(_))
    ));
}

#[test]
fn enforces_1000_row_truncation_and_limit_bounds() {
    let (_dir, storage, _p1, _p2) = seed_hardened_storage();

    // limit: Some(0) -> InvalidQuery
    let err_zero = storage
        .query_sql(&SqlQueryRequest {
            sql: "SELECT 1".to_owned(),
            params: SqlParams::default(),
            limit: Some(0),
        })
        .unwrap_err();
    assert!(matches!(err_zero, SqlConsoleError::InvalidQuery(_)));

    // Exact 1000 rows -> truncated == false
    let exact = storage
        .query_sql(&req(
            "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1000)
             SELECT x FROM cnt",
        ))
        .unwrap();
    assert_eq!(exact.row_count, 1000);
    assert!(!exact.truncated);

    // 1001+ rows with limit: Some(5000) silently caps at 1000 and sets truncated == true
    let over = storage
        .query_sql(&SqlQueryRequest {
            sql:
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1500)
                  SELECT x FROM cnt"
                    .to_owned(),
            params: SqlParams::default(),
            limit: Some(5000),
        })
        .unwrap();
    assert_eq!(over.row_count, 1000);
    assert_eq!(over.rows.len(), 1000);
    assert!(over.truncated);
}

#[test]
fn infinite_recursive_cte_times_out_at_3s_and_connection_recovers() {
    let (_dir, storage, _p1, _p2) = seed_hardened_storage();
    let started = Instant::now();
    let err = storage
        .query_sql(&req(
            "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf)
             SELECT COUNT(*) FROM inf",
        ))
        .unwrap_err();
    let elapsed = started.elapsed();

    assert!(
        matches!(err, SqlConsoleError::Timeout(_)),
        "expected Timeout, got {err:?}"
    );
    assert!(
        elapsed >= Duration::from_millis(2_800) && elapsed <= Duration::from_secs(6),
        "expected ~3s timeout, elapsed = {elapsed:?}"
    );

    // Connection must be cleanly disarmed and usable immediately afterward!
    let ok = storage.query_sql(&req("SELECT 42 AS answer")).unwrap();
    assert_eq!(ok.rows, vec![vec![json!(42)]]);
}

#[test]
fn cancel_token_interrupts_inflight_query_and_pool_isolates_readers() {
    let (_dir, storage, proj1, _p2) = seed_hardened_storage();

    // 1. Cancel token interrupts infinite CTE in < 500ms!
    let token = SqlQueryCancelToken::new();
    let token_clone = token.clone();
    let storage_clone = storage.clone();
    let cancel_thread = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        token_clone.cancel();
    });
    let started = Instant::now();
    let res = storage_clone.query_sql_cancellable(
        &req(
            "WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf)
             SELECT COUNT(*) FROM inf",
        ),
        Some(&token),
    );
    cancel_thread.join().unwrap();
    assert!(matches!(res, Err(SqlConsoleError::Timeout(_))));
    assert!(
        started.elapsed() < Duration::from_millis(1_500),
        "InterruptHandle must abort query well before 3s timeout, took {:?}",
        started.elapsed()
    );

    // 2. Occupy BOTH SQL console connections concurrently and prove ReaderPool is 100% unblocked!
    let t1_storage = storage.clone();
    let t2_storage = storage.clone();
    let h1 = std::thread::spawn(move || {
        let _ = t1_storage.sql_console().execute_query_with_timeout(
            &req("WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf"),
            Duration::from_millis(500),
            None,
        );
    });
    let h2 = std::thread::spawn(move || {
        let _ = t2_storage.sql_console().execute_query_with_timeout(
            &req("WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf"),
            Duration::from_millis(500),
            None,
        );
    });

    std::thread::sleep(Duration::from_millis(80));
    let reader_start = Instant::now();
    let proj = storage.get_project(proj1).unwrap();
    assert!(proj.is_some());
    assert!(
        reader_start.elapsed() < Duration::from_millis(200),
        "ReaderPool must NEVER block behind saturated SqlConsolePool"
    );

    h1.join().unwrap();
    h2.join().unwrap();
}

#[test]
fn sql_schema_exposes_analytics_and_scoped_warehouse_and_hides_secrets() {
    let (_dir, storage, proj1, proj2) = seed_hardened_storage();

    let s1 = storage.sql_schema(proj1).unwrap();
    let names1: Vec<&str> = s1
        .tables
        .iter()
        .map(|t| t.qualified_name.as_str())
        .collect();

    assert!(names1.contains(&"events_v"));
    assert!(names1.contains(&"events_db.events"));
    assert!(names1.contains(&"events_db.events_raw_v"));
    assert!(names1.contains(&"persons"));
    assert!(names1.contains(&"replay_sessions"));
    assert!(names1.contains(&"wh_billing_orders"));

    // Strictly excluded: secrets, sqlite_*, __staging, internal tables, AND proj2's wh_crm_leads!
    for forbidden in [
        "api_keys",
        "admin_users",
        "admin_sessions",
        "warehouse_sources",
        "wh_billing_orders__staging",
        "wh_crm_leads",
        "schema_migrations",
        "daily_person_bitmaps",
        "daily_person_bitmap_dirty",
    ] {
        assert!(
            !names1.contains(&forbidden),
            "schema(proj1) MUST NOT expose '{forbidden}': {names1:?}"
        );
    }
    assert!(names1.iter().all(|n| !n.starts_with("sqlite_")));

    let wh_entry = s1
        .tables
        .iter()
        .find(|t| t.name == "wh_billing_orders")
        .unwrap();
    assert_eq!(wh_entry.category, "warehouse");
    assert_eq!(wh_entry.source_name.as_deref(), Some("billing"));
    assert_eq!(wh_entry.pg_schema.as_deref(), Some("public"));
    assert_eq!(wh_entry.pg_table.as_deref(), Some("orders"));
    assert_eq!(wh_entry.row_count_approx, Some(2));
    assert!(!wh_entry.row_count_truncated);

    // Project 2 sees wh_crm_leads and NOT wh_billing_orders!
    let s2 = storage.sql_schema(proj2).unwrap();
    let names2: Vec<&str> = s2.tables.iter().map(|t| t.name.as_str()).collect();
    assert!(names2.contains(&"wh_crm_leads"));
    assert!(!names2.contains(&"wh_billing_orders"));
}

#[test]
fn cancel_token_aborts_queued_checkout_immediately_and_survives_bind_step_races() {
    let (_dir, storage, _proj1, _proj2) = seed_hardened_storage();
    let inf_sql =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c";

    // 1. Saturate BOTH SQL console pool connections with infinite recursive CTEs.
    let tok_s1 = SqlQueryCancelToken::new();
    let tok_s2 = SqlQueryCancelToken::new();
    let s1 = storage.clone();
    let s2 = storage.clone();
    let t1_tok = tok_s1.clone();
    let t2_tok = tok_s2.clone();
    let h1 = std::thread::spawn(move || s1.query_sql_cancellable(&req(inf_sql), Some(&t1_tok)));
    let h2 = std::thread::spawn(move || s2.query_sql_cancellable(&req(inf_sql), Some(&t2_tok)));

    std::thread::sleep(Duration::from_millis(80));

    // 2. Spawn Query #3 which blocks queued inside `checkout_with_cancel()`.
    let tok_q3 = SqlQueryCancelToken::new();
    let s3 = storage.clone();
    let t3_tok = tok_q3.clone();
    let h3 = std::thread::spawn(move || {
        let start = Instant::now();
        let res = s3.query_sql_cancellable(&req(inf_sql), Some(&t3_tok));
        (start.elapsed(), res)
    });

    std::thread::sleep(Duration::from_millis(80));

    // 3. Cancel Query #3 WHILE BOTH POOL SLOTS ARE STILL BUSY!
    //    Query #3 MUST wake up and abort immediately without waiting for slots or running 3s CTE!
    let cancel_start = Instant::now();
    tok_q3.cancel();
    let (_q3_total, q3_res) = h3.join().unwrap();
    let since_cancel = cancel_start.elapsed();

    assert!(
        since_cancel < Duration::from_millis(400),
        "queued checkout MUST wake and abort immediately on cancel(), took {since_cancel:?}"
    );
    match q3_res {
        Err(SqlConsoleError::Timeout(msg)) => {
            assert_eq!(msg, "SQL query cancelled");
        }
        other => panic!("expected Timeout(\"SQL query cancelled\"), got {other:?}"),
    }

    // 4. Cancel both active saturating queries and verify clean cancellation message.
    tok_s1.cancel();
    tok_s2.cancel();
    for res in [h1.join().unwrap(), h2.join().unwrap()] {
        match res {
            Err(SqlConsoleError::Timeout(msg)) => assert_eq!(msg, "SQL query cancelled"),
            other => panic!("expected Timeout(\"SQL query cancelled\"), got {other:?}"),
        }
    }

    // 5. Tight race stress: cancel immediately around checkout/bind/step across 40 iterations.
    for _ in 0..40 {
        let tok = SqlQueryCancelToken::new();
        let tok_c = tok.clone();
        let s = storage.clone();
        let runner =
            std::thread::spawn(move || s.query_sql_cancellable(&req(inf_sql), Some(&tok_c)));
        tok.cancel();
        let res = runner.join().unwrap();
        match res {
            Err(SqlConsoleError::Timeout(msg)) => assert_eq!(msg, "SQL query cancelled"),
            other => panic!("expected Timeout(\"SQL query cancelled\"), got {other:?}"),
        }
    }

    // 6. Pool must remain 100% healthy after all cancellations.
    let healthy = storage.query_sql(&req("SELECT 42")).unwrap();
    assert_eq!(healthy.rows, vec![vec![json!(42)]]);
}

#[test]
fn json_escape_amplification_nul_bytes_raw_length_and_sqlite_355_blocklist_are_enforced() {
    let (_dir, storage, _p1, _p2) = seed_hardened_storage();

    // 1. 6x JSON escaping amplification DoS (ASCII 0x01 -> `\u0001`) MUST be rejected!
    let amp_err = storage
        .query_sql(&req(
            "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 15)
             SELECT replace(CAST(zeroblob(500000) AS TEXT), char(0), char(1)) FROM c",
        ))
        .unwrap_err();
    assert!(
        matches!(amp_err, SqlConsoleError::InvalidQuery(_)),
        "6x JSON amplification attack MUST fail with InvalidQuery, got {amp_err:?}"
    );

    // 2. Legitimate control-character output that fits under 8 MiB MUST serialize <= MAX_SQL_RESULT_BYTES!
    let ok_ctrl = storage
        .query_sql(&req(
            "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 2)
             SELECT replace(CAST(zeroblob(500000) AS TEXT), char(0), char(1)) FROM c",
        ))
        .unwrap();
    let serialized = serde_json::to_string(&ok_ctrl).unwrap();
    assert!(
        serialized.len() <= MAX_SQL_RESULT_BYTES,
        "serialized JSON ({} bytes) exceeded MAX_SQL_RESULT_BYTES ({MAX_SQL_RESULT_BYTES})",
        serialized.len()
    );

    // 3. Embedded NUL bytes & >64 KiB whitespace-padded SQL MUST be rejected with InvalidQuery!
    for bad_sql in [
        "SELECT 1\0; DROP TABLE persons".to_owned(),
        "SELECT 1\0SELECT * FROM api_keys".to_owned(),
        format!("{}SELECT 1", " ".repeat(70_000)),
    ] {
        let err = storage.query_sql(&req(bad_sql)).unwrap_err();
        assert!(
            matches!(err, SqlConsoleError::InvalidQuery(_)),
            "expected InvalidQuery for NUL/oversized SQL, got {err:?}"
        );
    }

    // 4. Bundled SQLite 3.55.0 blocklist completeness: fts5_source_id, sqlite_log, dbstat, etc.
    for forbidden_sql in [
        "SELECT fts5_source_id()",
        "SELECT FTS5_SOURCE_ID()",
        "SELECT sqlite_log(1, 'forged_sqlite_log_entry')",
        "SELECT * FROM dbstat('nonexistent')",
        "SELECT * FROM dbstat('main') WHERE 1 = 0",
        "SELECT * FROM dbstat('events_db')",
        "SELECT COUNT(*) FROM DBSTAT('nonexistent')",
    ] {
        let err = storage.query_sql(&req(forbidden_sql)).unwrap_err();
        assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "SQLite 3.55.0 blocked target `{forbidden_sql}` MUST fail with Forbidden, got {err:?}"
        );
    }

    for tbl in [
        "dbstat",
        "DBSTAT",
        "dbpage",
        "bytecode",
        "tables_used",
        "fts3tokenize",
        "fts5vocab",
        "fts4aux",
    ] {
        assert!(
            is_blocked_sql_table(tbl),
            "is_blocked_sql_table({tbl:?}) MUST be true"
        );
    }
}

#[test]
fn cancelled_waiter_relays_notify_one_without_stalling_peer_waiters() {
    const ROUNDS: usize = 200;
    const CONTENTION_THREADS: usize = 3;
    const INF_SQL: &str =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c";

    let (dir, storage, _p1, _p2) = seed_hardened_storage();
    let ro_storage = Storage::open_readonly(StorageConfig::new(dir.path()))
        .expect("open readonly storage for cancel-token contention");
    let single_pool = Arc::new(
        SqlConsolePool::open(dir.path().join("core.db"), dir.path().join("events.db"), 1)
            .expect("open 1-conn SqlConsolePool"),
    );

    // Part A: 1-connection `SqlConsolePool` — if cancelled Q3 steals S1's `notify_one()`,
    // uncancelled Q4 stalls for the full 5.0s checkout timeout on an idle pool (or fails PoolBusy).
    let mut cancelled_q3_1conn = 0usize;
    for round in 0..ROUNDS {
        let tok_s1 = SqlQueryCancelToken::new();
        let tok_q3 = SqlQueryCancelToken::new();
        let stop_contention = Arc::new(AtomicBool::new(false));

        let s1_start = Arc::new(Barrier::new(2));
        let h_s1 = {
            let pool = Arc::clone(&single_pool);
            let tok = tok_s1.clone();
            let bar = Arc::clone(&s1_start);
            std::thread::spawn(move || {
                bar.wait();
                pool.execute_query_with_timeout(&req(INF_SQL), Duration::from_secs(3), Some(&tok))
            })
        };
        s1_start.wait();
        std::thread::sleep(Duration::from_millis(2));

        let contention_handles: Vec<_> = (0..CONTENTION_THREADS)
            .map(|_| {
                let ro = ro_storage.clone();
                let tok = tok_q3.clone();
                let stop = Arc::clone(&stop_contention);
                std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) && !tok.is_cancelled() {
                        let _ = ro.query_sql_cancellable(&req("SELECT 1"), Some(&tok));
                    }
                })
            })
            .collect();

        let park_barrier = Arc::new(Barrier::new(3));
        let h_q3 = {
            let pool = Arc::clone(&single_pool);
            let tok = tok_q3.clone();
            let bar = Arc::clone(&park_barrier);
            std::thread::spawn(move || {
                bar.wait();
                pool.execute_query_cancellable(&req("SELECT 3"), Some(&tok))
            })
        };
        let h_q4 = {
            let pool = Arc::clone(&single_pool);
            let bar = Arc::clone(&park_barrier);
            std::thread::spawn(move || {
                bar.wait();
                pool.execute_query(&req("SELECT 44"))
            })
        };
        park_barrier.wait();
        std::thread::sleep(Duration::from_millis(2));

        // Fire S1 release and Q3 cancellation simultaneously across a Barrier(2).
        let race_barrier = Arc::new(Barrier::new(2));
        let h_rel = {
            let tok = tok_s1.clone();
            let bar = Arc::clone(&race_barrier);
            std::thread::spawn(move || {
                bar.wait();
                tok.cancel();
            })
        };
        race_barrier.wait();
        let released_at = Instant::now();
        tok_q3.cancel();

        let q4_res = h_q4.join().expect("Q4 thread panicked");
        let q4_elapsed = released_at.elapsed();

        stop_contention.store(true, Ordering::Relaxed);
        h_rel.join().expect("releaser thread panicked");
        let _ = h_s1.join().expect("S1 thread panicked");
        let q3_res = h_q3.join().expect("Q3 thread panicked");
        for h in contention_handles {
            h.join().expect("contention thread panicked");
        }

        let q4_ok = q4_res.unwrap_or_else(|e| {
            panic!(
                "1-conn round {round}: uncancelled Q4 MUST NEVER fail (e.g. spurious PoolBusy), got {e:?} after {q4_elapsed:?}"
            )
        });
        assert_eq!(q4_ok.rows, vec![vec![json!(44)]]);
        assert!(
            q4_elapsed < Duration::from_secs(1),
            "1-conn round {round}: stolen notify_one() lost wakeup! Q4 stalled {q4_elapsed:?} on idle pool"
        );
        match q3_res {
            Ok(ok) => assert_eq!(ok.rows, vec![vec![json!(3)]]),
            Err(SqlConsoleError::Timeout(msg)) => {
                assert_eq!(msg, "SQL query cancelled");
                cancelled_q3_1conn += 1;
            }
            other => panic!("1-conn round {round}: unexpected Q3 result: {other:?}"),
        }
    }
    assert!(
        cancelled_q3_1conn > 0,
        "1-conn race test must exercise parked Q3 cancellation"
    );

    // Part B: Default 2-connection `Storage` pool — saturate BOTH slots with S1 & S2,
    // release S1 simultaneously with cancelling Q3 while S2 remains busy. Uncancelled Q4
    // must immediately inherit S1's freed slot (< 500 ms) without waiting on S2 or failing PoolBusy.
    let mut cancelled_q3_2conn = 0usize;
    for round in 0..ROUNDS {
        let tok_s1 = SqlQueryCancelToken::new();
        let tok_s2 = SqlQueryCancelToken::new();
        let tok_q3 = SqlQueryCancelToken::new();
        let stop_contention = Arc::new(AtomicBool::new(false));

        let sat_barrier = Arc::new(Barrier::new(3));
        let h_s1 = {
            let s = storage.clone();
            let tok = tok_s1.clone();
            let bar = Arc::clone(&sat_barrier);
            std::thread::spawn(move || {
                bar.wait();
                s.sql_console().execute_query_with_timeout(
                    &req(INF_SQL),
                    Duration::from_secs(3),
                    Some(&tok),
                )
            })
        };
        let h_s2 = {
            let s = storage.clone();
            let tok = tok_s2.clone();
            let bar = Arc::clone(&sat_barrier);
            std::thread::spawn(move || {
                bar.wait();
                s.sql_console().execute_query_with_timeout(
                    &req(INF_SQL),
                    Duration::from_secs(2),
                    Some(&tok),
                )
            })
        };
        sat_barrier.wait();
        std::thread::sleep(Duration::from_millis(2));

        let contention_handles: Vec<_> = (0..CONTENTION_THREADS)
            .map(|_| {
                let ro = ro_storage.clone();
                let tok = tok_q3.clone();
                let stop = Arc::clone(&stop_contention);
                std::thread::spawn(move || {
                    while !stop.load(Ordering::Relaxed) && !tok.is_cancelled() {
                        let _ = ro.query_sql_cancellable(&req("SELECT 1"), Some(&tok));
                    }
                })
            })
            .collect();

        let park_barrier = Arc::new(Barrier::new(3));
        let h_q3 = {
            let s = storage.clone();
            let tok = tok_q3.clone();
            let bar = Arc::clone(&park_barrier);
            std::thread::spawn(move || {
                bar.wait();
                s.query_sql_cancellable(&req("SELECT 3"), Some(&tok))
            })
        };
        let h_q4 = {
            let s = storage.clone();
            let bar = Arc::clone(&park_barrier);
            std::thread::spawn(move || {
                bar.wait();
                s.query_sql(&req("SELECT 44"))
            })
        };
        park_barrier.wait();
        std::thread::sleep(Duration::from_millis(2));

        // Release slot 1 (S1) and cancel Q3 simultaneously while S2 stays busy on slot 2.
        let race_barrier = Arc::new(Barrier::new(2));
        let h_rel = {
            let tok = tok_s1.clone();
            let bar = Arc::clone(&race_barrier);
            std::thread::spawn(move || {
                bar.wait();
                tok.cancel();
            })
        };
        race_barrier.wait();
        let released_at = Instant::now();
        tok_q3.cancel();

        let q4_res = h_q4.join().expect("Q4 thread panicked");
        let q4_elapsed = released_at.elapsed();

        // Release S2 only AFTER Q4 has finished (so any lost wakeup stalls Q4 until S2 times out at 2s).
        tok_s2.cancel();
        stop_contention.store(true, Ordering::Relaxed);
        h_rel.join().expect("releaser thread panicked");
        let _ = h_s1.join().expect("S1 thread panicked");
        let _ = h_s2.join().expect("S2 thread panicked");
        let q3_res = h_q3.join().expect("Q3 thread panicked");
        for h in contention_handles {
            h.join().expect("contention thread panicked");
        }

        let q4_ok = q4_res.unwrap_or_else(|e| {
            panic!(
                "2-conn round {round}: uncancelled Q4 MUST NEVER fail (e.g. spurious PoolBusy), got {e:?} after {q4_elapsed:?}"
            )
        });
        assert_eq!(q4_ok.rows, vec![vec![json!(44)]]);
        assert!(
            q4_elapsed < Duration::from_millis(500),
            "2-conn round {round}: stolen notify_one() lost wakeup while S2 stayed busy! Q4 stalled {q4_elapsed:?}"
        );
        match q3_res {
            Ok(ok) => assert_eq!(ok.rows, vec![vec![json!(3)]]),
            Err(SqlConsoleError::Timeout(msg)) => {
                assert_eq!(msg, "SQL query cancelled");
                cancelled_q3_2conn += 1;
            }
            other => panic!("2-conn round {round}: unexpected Q3 result: {other:?}"),
        }
    }
    assert!(
        cancelled_q3_2conn > 0,
        "2-conn race test must exercise parked Q3 cancellation"
    );

    // Final health check: both pools remain immediately usable.
    assert_eq!(
        single_pool.execute_query(&req("SELECT 42")).unwrap().rows,
        vec![vec![json!(42)]]
    );
    assert_eq!(
        storage.query_sql(&req("SELECT 42")).unwrap().rows,
        vec![vec![json!(42)]]
    );
}

#[test]
fn project_scoped_sql_enforces_tenant_isolation_and_trusted_schema_zero_queries() {
    let (_dir, storage, proj1, proj2) = seed_hardened_storage();
    let now = Utc::now();

    // Seed confidential Project 2 event, person, feature flag, and a global backup record.
    let mut p2_props = PropertyMap::new();
    p2_props.insert(
        "secret_field".into(),
        json!("PROJECT_TWO_CONFIDENTIAL_TOKEN_777"),
    );
    let p2_batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "beta_confidential_event".to_owned(),
            distinct_id: "beta_secret_user_1".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: p2_props,
            set: None,
            set_once: None,
        }],
    };
    storage.ingest_batch(proj2, &p2_batch, now).unwrap();

    storage
        .create_feature_flag(
            proj1,
            &ratata_storage::CreateFlagInput {
                key: "alpha_flag".to_owned(),
                name: Some("Alpha Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: ratata_core::FlagFilters::default(),
            },
            now,
        )
        .unwrap();
    storage
        .create_feature_flag(
            proj2,
            &ratata_storage::CreateFlagInput {
                key: "beta_secret_flag".to_owned(),
                name: Some("PROJECT_TWO_CONFIDENTIAL_TOKEN_777".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: ratata_core::FlagFilters::default(),
            },
            now,
        )
        .unwrap();
    let bkp = storage
        .record_backup_started(
            ratata_storage::BackupType::Core,
            "backups/core/2026-12-25.db.zst",
            now,
        )
        .unwrap();
    storage
        .record_backup_finished(
            bkp.id,
            ratata_storage::BackupStatus::Succeeded,
            4096,
            None,
            now,
        )
        .unwrap();

    // 1. Unscoped SQL Console continues to support events_v, events_raw_v, ratata_json,
    //    ratata_uuid, and wh_* cleanly under PRAGMA trusted_schema = 0!
    let raw_v_ok = storage
        .query_sql(&SqlQueryRequest {
            sql: "SELECT uuid, json_extract(properties, '$.plan') FROM events_db.events_raw_v WHERE project_id = ?1".to_owned(),
            params: SqlParams::Positional(vec![json!(proj1)]),
            limit: None,
        })
        .unwrap();
    assert_eq!(raw_v_ok.row_count, 1);
    assert_eq!(raw_v_ok.rows[0][1], json!("pro"));

    // 2. Scoped Project 1 sees ONLY Project 1's rows across ALL multi-tenant tables!
    let p_rows = storage
        .query_sql_scoped(proj1, &req("SELECT id, slug FROM projects ORDER BY id"))
        .unwrap();
    assert_eq!(p_rows.rows, vec![vec![json!(proj1), json!("primary")]]);

    assert_eq!(
        storage
            .query_sql_scoped(proj1, &req("SELECT * FROM persons WHERE project_id = 2"),)
            .unwrap()
            .row_count,
        0
    );
    assert_eq!(
        storage
            .query_sql_scoped(proj1, &req("SELECT * FROM events_v WHERE project_id = 2"),)
            .unwrap()
            .row_count,
        0
    );
    let scoped_events = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT project_id, event, json_extract(properties, '$.plan') FROM events_v"),
        )
        .unwrap();
    assert_eq!(
        scoped_events.rows,
        vec![vec![json!(proj1), json!("purchase"), json!("pro")]]
    );

    let scoped_flags = storage
        .query_sql_scoped(proj1, &req("SELECT key FROM feature_flags ORDER BY key"))
        .unwrap();
    assert_eq!(scoped_flags.rows, vec![vec![json!("alpha_flag")]]);

    let scoped_wh_state = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT project_id, sqlite_table FROM warehouse_table_sync_state"),
        )
        .unwrap();
    assert_eq!(
        scoped_wh_state.rows,
        vec![vec![json!(proj1), json!("wh_billing_orders")]]
    );

    // 3. Valid Project 1 queries: ratata_json/ratata_uuid on `events` & `events_raw_v`,
    //    `events_v JOIN wh_billing_orders`, WITH CTEs, json_each, json_tree, EXPLAIN SELECT!
    let scoped_udf = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT ratata_uuid(uuid), json_extract(ratata_json(props_zstd), '$.plan') FROM events"),
        )
        .unwrap();
    assert_eq!(scoped_udf.row_count, 1);
    assert_eq!(scoped_udf.rows[0][1], json!("pro"));

    let scoped_raw_v = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT project_id, json_extract(properties, '$.plan') FROM events_raw_v"),
        )
        .unwrap();
    assert_eq!(scoped_raw_v.rows, vec![vec![json!(proj1), json!("pro")]]);

    let scoped_join = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT e.event, o.amount_cents
                  FROM events_v e
                  JOIN wh_billing_orders o
                    ON o.customer_id = json_extract(e.properties, '$.customer_id')"),
        )
        .unwrap();
    assert_eq!(scoped_join.rows, vec![vec![json!("purchase"), json!(4900)]]);

    let scoped_cte = storage
        .query_sql_scoped(
            proj1,
            &req("WITH ev AS (SELECT event FROM events_v) SELECT COUNT(*) FROM ev"),
        )
        .unwrap();
    assert_eq!(scoped_cte.rows, vec![vec![json!(1)]]);

    let scoped_json_each = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT je.value
                  FROM events e,
                       json_each(json_extract(ratata_json(e.props_zstd), '$.tags')) je
                  ORDER BY je.value ASC"),
        )
        .unwrap();
    assert_eq!(
        scoped_json_each.rows,
        vec![vec![json!("beta")], vec![json!("vip")]]
    );

    let scoped_json_tree = storage
        .query_sql_scoped(
            proj1,
            &req("SELECT value FROM json_tree('{\"a\":1,\"b\":2}') WHERE type = 'integer' ORDER BY value"),
        )
        .unwrap();
    assert_eq!(scoped_json_tree.rows, vec![vec![json!(1)], vec![json!(2)]]);

    let scoped_explain = storage
        .query_sql_scoped(proj1, &req("EXPLAIN SELECT * FROM events_v"))
        .unwrap();
    assert!(scoped_explain.row_count > 0);

    // `colUsed == 0` queries (`COUNT(*)`, `INTEGER PRIMARY KEY`-only) on owned tables & views!
    assert_eq!(
        storage
            .query_sql_scoped(proj1, &req("SELECT COUNT(*) FROM projects"))
            .unwrap()
            .rows,
        vec![vec![json!(1)]]
    );
    assert_eq!(
        storage
            .query_sql_scoped(proj1, &req("SELECT COUNT(*) FROM persons"))
            .unwrap()
            .rows,
        vec![vec![json!(1)]]
    );
    assert_eq!(
        storage
            .query_sql_scoped(proj1, &req("SELECT COUNT(*) FROM wh_billing_orders"))
            .unwrap()
            .rows,
        vec![vec![json!(2)]]
    );
    assert_eq!(
        storage
            .query_sql_scoped(
                proj1,
                &req("SELECT order_id FROM wh_billing_orders ORDER BY order_id"),
            )
            .unwrap()
            .rows,
        vec![vec![json!(1)], vec![json!(2)]]
    );

    // 4. Direct base-table reads, global/internal tables, other project's wh_* tables
    //    (including COUNT(*) & INTEGER PRIMARY KEY-only probes!), CTE accessor-spoofing,
    //    and DML/DDL mutations MUST ALL fail with Forbidden!
    for forbidden_sql in [
        "SELECT * FROM main.persons",
        "SELECT COUNT(*) FROM main.persons",
        "SELECT * FROM main.projects",
        "SELECT COUNT(*) FROM main.projects",
        "SELECT * FROM MAIN.feature_flags",
        "SELECT * FROM events_db.events",
        "SELECT COUNT(*) FROM events_db.events",
        "SELECT * FROM events_db.events_raw_v",
        "SELECT * FROM events_db.event_dedup",
        "SELECT * FROM backups",
        "SELECT COUNT(*) FROM backups",
        "SELECT * FROM main.backups",
        "SELECT * FROM schema_migrations",
        "SELECT * FROM daily_person_bitmaps",
        "SELECT * FROM daily_person_bitmap_dirty",
        "SELECT * FROM wh_crm_leads",
        "SELECT COUNT(*) FROM wh_crm_leads",
        "SELECT lead_id FROM wh_crm_leads",
        "SELECT * FROM main.wh_crm_leads",
        "SELECT * FROM wh_billing_orders__staging",
        "SELECT * FROM api_keys",
        "SELECT * FROM admin_users",
        "SELECT * FROM warehouse_sources",
        "SELECT * FROM sqlite_master",
        "SELECT * FROM sqlite_temp_master",
        "WITH events_v AS (SELECT * FROM events_db.events) SELECT * FROM events_v",
        "WITH persons AS (SELECT * FROM main.persons) SELECT * FROM persons",
        "WITH projects AS (SELECT * FROM main.projects) SELECT * FROM projects",
        "WITH evil AS (SELECT * FROM main.persons) SELECT COUNT(*) FROM evil",
        "DELETE FROM persons",
        "UPDATE feature_flags SET active = 0",
        "INSERT INTO event_names (project_id, name, first_seen_ms, last_seen_ms) VALUES (1, 'x', 0, 0)",
        "DROP TABLE persons",
        "ALTER TABLE persons RENAME TO pwn",
        "CREATE TEMP VIEW evil AS SELECT * FROM main.persons",
        "DROP VIEW temp.persons",
        "EXPLAIN SELECT * FROM main.persons",
        "EXPLAIN SELECT * FROM wh_crm_leads",
    ] {
        let err = storage
            .query_sql_scoped(proj1, &req(forbidden_sql))
            .unwrap_err();
        assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "scoped SQL `{forbidden_sql}` MUST return Forbidden, got {err:?}"
        );
    }

    // Also verify unscoped HTTP SQL Console returns Forbidden (403 / sql_forbidden) on
    // `ALTER TABLE <view> RENAME TO` (parity with ADD/RENAME/DROP COLUMN).
    let rename_view_err = storage
        .query_sql(&req("ALTER TABLE events_v RENAME TO pwn"))
        .unwrap_err();
    assert!(
        matches!(rename_view_err, SqlConsoleError::Forbidden(_)),
        "unscoped ALTER TABLE events_v RENAME TO must return Forbidden, got {rename_view_err:?}"
    );

    // 5. Cancellation token interrupts a scoped infinite recursive CTE promptly and releases
    //    its bounded pool slot cleanly for both scoped and unscoped follow-up queries!
    let tok = SqlQueryCancelToken::new();
    let tok_c = tok.clone();
    let st = storage.clone();
    let cancel_thread = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(120));
        tok_c.cancel();
    });
    let started = Instant::now();
    let cancel_res = st.query_sql_scoped_cancellable(
        proj1,
        &req("WITH RECURSIVE inf(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM inf) SELECT COUNT(*) FROM inf"),
        Some(&tok),
    );
    cancel_thread.join().unwrap();
    assert!(matches!(cancel_res, Err(SqlConsoleError::Timeout(_))));
    assert!(
        started.elapsed() < Duration::from_millis(1_500),
        "scoped cancel token must abort well before 3s timeout, took {:?}",
        started.elapsed()
    );
    assert_eq!(
        storage.query_sql(&req("SELECT 99")).unwrap().rows,
        vec![vec![json!(99)]]
    );
    assert_eq!(
        storage
            .query_sql_scoped(proj2, &req("SELECT id, slug FROM projects"))
            .unwrap()
            .rows,
        vec![vec![json!(proj2), json!("other")]]
    );
}

#[test]
fn scoped_schema_isolates_counts_excludes_backups_and_matches_run_readonly_sql() {
    let dir = TempDir::new().expect("tempdir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    let now = Utc::now();

    let proj1 = storage
        .create_project(
            &CreateProjectInput {
                name: "Empty Tenant 1".to_owned(),
                slug: Some("empty-1".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap()
        .id;
    let proj2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Populated Tenant 2".to_owned(),
                slug: Some("populated-2".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap()
        .id;

    // Populate ONLY Project 2 (events, persons, flags, experiments, synced wh_*, global backups,
    // and an arbitrary custom main view) while leaving Project 1 completely empty!
    storage
        .ingest_batch(
            proj2,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "p2_signup".to_owned(),
                        distinct_id: "p2_user_1".to_owned(),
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
                        event: "p2_purchase".to_owned(),
                        distinct_id: "p2_user_2".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    storage
        .create_feature_flag(
            proj2,
            &ratata_storage::CreateFlagInput {
                key: "p2-flag".to_owned(),
                name: Some("P2 Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: ratata_core::FlagFilters::default(),
            },
            now,
        )
        .unwrap();
    storage
        .create_experiment(
            proj2,
            &ratata_storage::CreateExperimentInput {
                name: "P2 Exp".to_owned(),
                description: None,
                feature_flag_key: "p2-flag".to_owned(),
                metric_type: ratata_core::ExperimentMetricType::Conversion,
                goal_event: "p2_purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ratata_core::ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 0.5,
                    },
                    ratata_core::ExperimentVariantSpec {
                        key: "test".to_owned(),
                        weight: 0.5,
                    },
                ],
                status: ratata_core::ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 100,
                start_at: Some(now),
                end_at: None,
            },
            now,
        )
        .unwrap();

    let src2 = storage
        .create_warehouse_source(
            proj2,
            &CreateWarehouseSourceInput {
                name: "crm".to_owned(),
                host: "db.internal".to_owned(),
                port: 5432,
                database_name: "crm".to_owned(),
                username: "ro".to_owned(),
                ssl_mode: "require".to_owned(),
                dsn_encrypted: SECRET_DSN_CIPHERTEXT.to_vec(),
                schema_name: "public".to_owned(),
                tables_config_json: "[]".to_owned(),
                sync_interval_secs: 3600,
                enabled: true,
            },
            now,
        )
        .unwrap();
    storage
        .with_core_writer(|conn| {
            conn.execute_batch(
                "CREATE TABLE wh_p2_secret (id INTEGER PRIMARY KEY, secret TEXT);
                 INSERT INTO wh_p2_secret VALUES (1, 'P2_WH_CANARY');
                 CREATE VIEW custom_unscoped_main_v AS SELECT id, name FROM projects;",
            )?;
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json,
                     last_synced_at_ms, last_status
                 ) VALUES (?1, ?2, 'public', 'secret', 'wh_p2_secret',
                           'table', 'full', 1, '[\"id\",\"secret\"]', 1000, 'succeeded')",
                rusqlite::params![src2.id, proj2],
            )?;
            conn.execute(
                "INSERT INTO backups (backup_type, object_key, size_bytes, status, started_at_ms, finished_at_ms)
                 VALUES ('core', 'backups/core/2026-12-25.db.zst', 4096, 'succeeded', 1000, 1100)",
                [],
            )?;
            Ok(())
        })
        .unwrap();

    // 1. Scoped schema for empty Project 1 MUST NOT leak Project 2 counts, backups, wh_p2_secret,
    //    custom_unscoped_main_v, or forbidden `events_db.*` qualified_names!
    let scoped = storage.sql_schema_scoped(proj1).expect("scoped schema");
    assert_eq!(scoped.project_id, proj1);

    let by_name: std::collections::HashMap<&str, &ratata_storage::SqlTableSchema> =
        scoped.tables.iter().map(|t| (t.name.as_str(), t)).collect();

    for excluded in [
        "backups",
        "wh_p2_secret",
        "custom_unscoped_main_v",
        "api_keys",
        "admin_users",
        "admin_sessions",
        "warehouse_sources",
        "schema_migrations",
    ] {
        assert!(
            !by_name.contains_key(excluded),
            "scoped schema must exclude '{excluded}'"
        );
    }

    assert_eq!(by_name["projects"].row_count_approx, Some(1));
    assert_eq!(by_name["persons"].row_count_approx, Some(0));
    assert_eq!(by_name["events"].row_count_approx, Some(0));
    assert_eq!(by_name["events_v"].row_count_approx, Some(0));
    assert_eq!(by_name["events_raw_v"].row_count_approx, Some(0));
    assert_eq!(by_name["feature_flags"].row_count_approx, Some(0));
    assert_eq!(by_name["experiments"].row_count_approx, Some(0));
    assert_eq!(
        by_name["warehouse_table_sync_state"].row_count_approx,
        Some(0)
    );

    assert_eq!(by_name["events"].qualified_name, "events");
    assert_eq!(by_name["events_raw_v"].qualified_name, "events_raw_v");
    assert_eq!(by_name["events_v"].qualified_name, "events_v");

    // 2. 100% contract parity: EVERY advertised `qualified_name` MUST succeed in scoped SQL!
    for tbl in &scoped.tables {
        assert!(
            !tbl.qualified_name.contains("events_db."),
            "scoped schema must not advertise events_db.*: {}",
            tbl.qualified_name
        );
        let q = format!(
            "SELECT * FROM \"{}\" LIMIT 1",
            tbl.qualified_name.replace('"', "\"\"")
        );
        let res = storage.query_sql_scoped(
            proj1,
            &SqlQueryRequest {
                sql: q.clone(),
                params: SqlParams::default(),
                limit: Some(1),
            },
        );
        assert!(
            res.is_ok(),
            "advertised qualified_name '{}' failed in scoped query `{q}`: {:?}",
            tbl.qualified_name,
            res.err()
        );
    }

    // 3. Project 2's scoped schema sees Project 2's exact counts & own wh_p2_secret (and 100% parity).
    let scoped2 = storage.sql_schema_scoped(proj2).expect("scoped schema p2");
    let by_name2: std::collections::HashMap<&str, &ratata_storage::SqlTableSchema> = scoped2
        .tables
        .iter()
        .map(|t| (t.name.as_str(), t))
        .collect();
    assert_eq!(by_name2["projects"].row_count_approx, Some(1));
    assert_eq!(by_name2["persons"].row_count_approx, Some(2));
    assert_eq!(by_name2["events"].row_count_approx, Some(2));
    assert_eq!(by_name2["events_v"].row_count_approx, Some(2));
    assert_eq!(by_name2["events_raw_v"].row_count_approx, Some(2));
    assert_eq!(by_name2["feature_flags"].row_count_approx, Some(1));
    assert_eq!(by_name2["experiments"].row_count_approx, Some(1));
    assert_eq!(by_name2["wh_p2_secret"].row_count_approx, Some(1));
    assert!(!by_name2.contains_key("backups"));
    for tbl in &scoped2.tables {
        let q = format!(
            "SELECT * FROM \"{}\" LIMIT 1",
            tbl.qualified_name.replace('"', "\"\"")
        );
        assert!(
            storage
                .query_sql_scoped(
                    proj2,
                    &SqlQueryRequest {
                        sql: q.clone(),
                        params: SqlParams::default(),
                        limit: Some(1),
                    },
                )
                .is_ok(),
            "p2 advertised qualified_name '{}' failed in `{q}`",
            tbl.qualified_name
        );
    }
}

#[test]
fn view_mutation_error_anchor_avoids_false_positive_forbidden_on_select_errors() {
    let (_dir, storage, proj1, _proj2) = seed_hardened_storage();

    // 1. Legitimate read-only SELECT errors whose SQL literals, comments, or missing column/table
    //    identifiers contain phrases like "may not be altered" or "cannot modify ... because it is
    //    a view" MUST return `InvalidQuery` (400 / sql_invalid), NEVER `Forbidden` (403)!
    let invalid_select_cases = [
        "SELECT 'record may not be altered' FROM nonexistent_table",
        "-- note: this column may not be altered\nSELECT bad_col FROM persons",
        "SELECT [foo may not be altered] FROM persons",
        r#"SELECT persons."foo may not be altered" FROM persons"#,
        r#"SELECT * FROM "foo may not be altered""#,
        "SELECT [view events_v may not be altered] FROM persons",
        r#"SELECT * FROM "view events_v may not be altered""#,
        "SELECT [table persons may not be altered] FROM persons",
        "SELECT 'cannot modify persons because it is a view' FROM nonexistent_table",
        "SELECT [cannot modify persons because it is a view] FROM persons",
        "SELECT 'views may not be indexed' FROM nonexistent_table",
        "SELECT 'use DROP VIEW to delete view persons' FROM nonexistent_table",
    ];

    for sql in invalid_select_cases {
        let unscoped_err = storage.query_sql(&req(sql)).unwrap_err();
        assert!(
            matches!(unscoped_err, SqlConsoleError::InvalidQuery(_)),
            "unscoped SELECT error `{sql}` MUST return InvalidQuery (not Forbidden), got {unscoped_err:?}"
        );

        let scoped_err = storage.query_sql_scoped(proj1, &req(sql)).unwrap_err();
        assert!(
            matches!(scoped_err, SqlConsoleError::InvalidQuery(_)),
            "scoped SELECT error `{sql}` MUST return InvalidQuery (not Forbidden), got {scoped_err:?}"
        );
    }

    // 2. Genuine DDL/DML mutations targeting views & tables MUST STILL return `Forbidden` (403)!
    for sql in [
        "ALTER TABLE events_v RENAME TO pwn",
        "ALTER TABLE events_v ADD COLUMN x INT",
        "ALTER TABLE events_v RENAME COLUMN event TO pwn",
        "ALTER TABLE events_v DROP COLUMN event",
        "ALTER TABLE events_db.events_raw_v RENAME TO pwn",
        "ALTER TABLE persons RENAME TO pwn",
        "ALTER TABLE projects RENAME TO pwn",
        "CREATE INDEX idx_pwn ON events_v(event)",
        "DROP TABLE events_v",
        "DELETE FROM events_v",
        "UPDATE events_v SET event = 'pwn'",
    ] {
        let err = storage.query_sql(&req(sql)).unwrap_err();
        assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "unscoped mutation `{sql}` MUST return Forbidden, got {err:?}"
        );
    }

    for sql in [
        "ALTER TABLE persons RENAME TO pwn",
        "ALTER TABLE persons ADD COLUMN x INT",
        "ALTER TABLE persons RENAME COLUMN id TO pwn",
        "ALTER TABLE persons DROP COLUMN id",
        "ALTER TABLE projects RENAME TO pwn",
        "ALTER TABLE events_v RENAME TO pwn",
        "ALTER TABLE events_raw_v RENAME TO pwn",
        "CREATE INDEX idx_pwn ON events_v(event)",
        "CREATE INDEX idx_pwn ON persons(id)",
        "DROP TABLE events_v",
        "DROP TABLE persons",
        "DELETE FROM persons",
        "UPDATE persons SET id = 99",
    ] {
        let err = storage.query_sql_scoped(proj1, &req(sql)).unwrap_err();
        assert!(
            matches!(err, SqlConsoleError::Forbidden(_)),
            "scoped mutation `{sql}` MUST return Forbidden, got {err:?}"
        );
    }
}
