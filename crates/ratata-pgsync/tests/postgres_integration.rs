//! Live `postgres:16-alpine` integration test suite for `ratata-pgsync`.
//!
//! Spawns ephemeral `postgres:16-alpine` Docker containers with unique names
//! (`ratata-pgsync-it-<uuid>`), ephemeral host ports (`-p 127.0.0.1::5432`), and guaranteed
//! RAII `Drop` cleanup (`docker rm -f -v`).

use chrono::{Duration as ChronoDuration, Utc};
use ratata_core::{IngestBatch, IngestEvent, PropertyMap};
use ratata_pgsync::{
    sync_table, CreateSourceRequest, EncryptionKey, PgClientConfig, PgReadOnlyClient,
    PgRelationType, PgSyncCoordinator, PgSyncError, SecretDsn, TableSyncConfig, TableSyncMode,
    UpdateSourceRequest,
};
use ratata_storage::{
    configure_readonly_attached_conn, CreateProjectInput, Storage, StorageConfig,
    DEFAULT_BUSY_TIMEOUT_MS, DEFAULT_READER_CORE_CACHE_KIB, DEFAULT_READER_EVENTS_CACHE_KIB,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::json;
use std::process::Command;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio_postgres::NoTls;
use uuid::Uuid;

const ADMIN_USER: &str = "pgadmin";
const ADMIN_PASS: &str = "admin_super_secret_4455";
const RO_USER: &str = "ratata_ro";
const RO_PASS: &str = "ro_secret_pass_98765";
const DB_NAME: &str = "appdb";

/// Ephemeral `postgres:16-alpine` Docker container with guaranteed `Drop` cleanup.
struct PgContainerGuard {
    name: String,
    host_port: u16,
}

impl PgContainerGuard {
    async fn start() -> Self {
        let name = format!("ratata-pgsync-it-{}", Uuid::new_v4().simple());
        let output = Command::new("docker")
            .args([
                "run",
                "-d",
                "--name",
                &name,
                "-p",
                "127.0.0.1::5432",
                "-e",
                &format!("POSTGRES_USER={ADMIN_USER}"),
                "-e",
                &format!("POSTGRES_PASSWORD={ADMIN_PASS}"),
                "-e",
                &format!("POSTGRES_DB={DB_NAME}"),
                "postgres:16-alpine",
            ])
            .output()
            .expect("failed to execute docker run for postgres:16-alpine");

        assert!(
            output.status.success(),
            "docker run failed: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );

        // Construct guard immediately so any failure below still triggers `Drop` cleanup!
        let mut guard = Self { name, host_port: 0 };

        let port_out = Command::new("docker")
            .args(["port", &guard.name, "5432/tcp"])
            .output()
            .expect("failed to execute docker port");
        assert!(
            port_out.status.success(),
            "docker port failed: {}",
            String::from_utf8_lossy(&port_out.stderr)
        );
        let port_stdout = String::from_utf8_lossy(&port_out.stdout);
        let first_line = port_stdout
            .lines()
            .next()
            .expect("docker port returned empty output")
            .trim();
        let port_str = first_line
            .rsplit(':')
            .next()
            .expect("unexpected docker port format");
        guard.host_port = port_str.parse::<u16>().expect("failed to parse host port");

        guard.wait_ready().await;
        guard
    }

    fn admin_dsn(&self) -> String {
        format!(
            "postgres://{ADMIN_USER}:{ADMIN_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=disable",
            self.host_port
        )
    }

    fn ro_dsn(&self) -> String {
        format!(
            "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=disable",
            self.host_port
        )
    }

    async fn wait_ready(&self) {
        let deadline = Instant::now() + Duration::from_secs(30);
        let dsn = self.admin_dsn();
        while Instant::now() < deadline {
            if let Ok((client, conn)) = tokio_postgres::connect(&dsn, NoTls).await {
                let handle = tokio::spawn(async move {
                    let _ = conn.await;
                });
                let ok = client.simple_query("SELECT 1").await.is_ok();
                drop(client);
                handle.abort();
                if ok {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        panic!(
            "postgres:16-alpine container '{}' on port {} did not become ready within 30s",
            self.name, self.host_port
        );
    }

    async fn exec_admin(&self, sql: &str) {
        let (client, conn) = tokio_postgres::connect(&self.admin_dsn(), NoTls)
            .await
            .expect("failed to connect as admin");
        let handle = tokio::spawn(async move {
            let _ = conn.await;
        });
        client
            .batch_execute(sql)
            .await
            .unwrap_or_else(|e| panic!("admin SQL failed: {e}\nSQL:\n{sql}"));
        drop(client);
        let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
    }

    async fn query_admin_i64(&self, sql: &str) -> i64 {
        let (client, conn) = tokio_postgres::connect(&self.admin_dsn(), NoTls)
            .await
            .expect("failed to connect as admin");
        let handle = tokio::spawn(async move {
            let _ = conn.await;
        });
        let row = client
            .query_one(sql, &[])
            .await
            .unwrap_or_else(|e| panic!("admin query failed: {e}"));
        let val: i64 = row.get(0);
        drop(client);
        let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        val
    }
}

impl Drop for PgContainerGuard {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.name])
            .output();
    }
}

fn open_test_storage() -> (TempDir, Storage, i64) {
    let dir = TempDir::new().expect("create tempdir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    let project = storage
        .create_project(
            &CreateProjectInput {
                name: "Test Project".to_owned(),
                slug: Some("test-project".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .expect("create project");
    (dir, storage, project.id)
}

async fn wait_for_table_exists(storage: &Storage, table_name: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        let exists = storage
            .with_reader(|conn| {
                let found: Option<String> = conn
                    .query_row(
                        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1",
                        [table_name],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(found.is_some())
            })
            .unwrap();
        if exists {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for SQLite table '{table_name}' to appear");
}

async fn seed_rich_schema(pg: &PgContainerGuard) {
    pg.exec_admin(&format!(
        r#"
        CREATE ROLE {RO_USER} LOGIN PASSWORD '{RO_PASS}';
        GRANT CONNECT ON DATABASE {DB_NAME} TO {RO_USER};
        GRANT USAGE ON SCHEMA public TO {RO_USER};
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO {RO_USER};

        CREATE TABLE accounts (
            id           BIGSERIAL PRIMARY KEY,
            org_uid      UUID NOT NULL,
            name         TEXT NOT NULL,
            mrr          NUMERIC(12, 2),
            active       BOOLEAN,
            score        DOUBLE PRECISION,
            tags         TEXT[],
            meta         JSONB,
            raw_bin      BYTEA,
            created_date DATE,
            local_ts     TIMESTAMP,
            updated_at   TIMESTAMPTZ NOT NULL
        );

        INSERT INTO accounts
            (id, org_uid, name, mrr, active, score, tags, meta, raw_bin, created_date, local_ts, updated_at)
        VALUES
            (1, '11111111-1111-1111-1111-111111111111', 'Acme Corp', 250.50, true, 98.5,
             ARRAY['enterprise', 'b2b'], '{{"tier":"pro","seats":25}}'::jsonb, E'\\xdeadbeef0102',
             DATE '2026-01-15', TIMESTAMP '2026-01-15 10:20:30.123456',
             TIMESTAMPTZ '2026-06-01 12:00:00.123456+00'),
            (2, '22222222-2222-2222-2222-222222222222', 'Beta Labs', 100.00, true, 'NaN'::float8,
             ARRAY['startup'], '{{"tier":"starter","seats":5}}'::jsonb, NULL,
             DATE '2026-02-01', TIMESTAMP 'infinity',
             TIMESTAMPTZ '2026-06-02 12:00:00.000000+00'),
            (3, '33333333-3333-3333-3333-333333333333', 'Gamma Inactive', 0.00, false, 'Infinity'::float8,
             ARRAY[]::text[], '{{"tier":"free","seats":1}}'::jsonb, E'\\x00ff',
             DATE '2026-03-01', TIMESTAMP '-infinity',
             TIMESTAMPTZ '2026-06-03 12:00:00.000000+00'),
            (4, '44444444-4444-4444-4444-444444444444', 'Delta Nulls', NULL, NULL, '-Infinity'::float8,
             NULL, NULL, NULL, NULL, NULL,
             TIMESTAMPTZ '2026-06-04 12:00:00.000000+00');

        SELECT setval('accounts_id_seq', 100, true);

        CREATE TABLE ts_edge_cases (
            id INT PRIMARY KEY,
            tz TIMESTAMPTZ,
            nt TIMESTAMP
        );
        INSERT INTO ts_edge_cases (id, tz, nt) VALUES
            (1, TIMESTAMPTZ '2026-12-21 04:05:06.789012+00', TIMESTAMP '2026-12-21 04:05:06.789012'),
            (2, TIMESTAMPTZ 'infinity', TIMESTAMP 'infinity'),
            (3, TIMESTAMPTZ '-infinity', TIMESTAMP '-infinity'),
            (4, NULL, NULL);

        CREATE TABLE orders (
            id         INT PRIMARY KEY,
            account_id BIGINT NOT NULL,
            amount     NUMERIC(10, 2) NOT NULL,
            created_at TIMESTAMPTZ NOT NULL
        );

        INSERT INTO orders (id, account_id, amount, created_at)
        SELECT g,
               ((g - 1) % 4) + 1,
               ((g % 50) + 1)::numeric(10, 2) + 0.25,
               TIMESTAMPTZ '2026-05-01 00:00:00+00' + (g || ' minutes')::interval
        FROM generate_series(1, 1250) AS g;

        CREATE VIEW v_active_accounts AS
        SELECT id, name, mrr, updated_at
        FROM accounts
        WHERE active = true;

        CREATE MATERIALIZED VIEW mv_account_summary AS
        SELECT COALESCE(active, false) AS is_active,
               COUNT(*)::bigint AS account_count,
               COALESCE(SUM(mrr), 0)::numeric(12, 2) AS total_mrr
        FROM accounts
        GROUP BY COALESCE(active, false);

        CREATE VIEW v_mid_stream_boom AS
        SELECT id, 'ok'::text AS status
        FROM orders
        ORDER BY id;

        GRANT SELECT ON ALL TABLES IN SCHEMA public TO {RO_USER};
        "#
    ))
    .await;
}

#[tokio::test]
async fn pgsync_encryption_at_rest_rich_types_multibatch_views_cross_db_join_and_mid_sync_rollback()
{
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    let (_dir, storage, project_id) = open_test_storage();
    let project2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Other Tenant".to_owned(),
                slug: Some("other-tenant".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .expect("create project 2");

    let key = EncryptionKey::from_bytes([0x5Au8; 32]);
    let coordinator = PgSyncCoordinator::new(storage.clone(), key.clone());

    // 1. Test connection + catalog discovery (tables, views, materialized views).
    let ro_dsn = SecretDsn::new(pg.ro_dsn());
    let debug_secret = format!("{ro_dsn:?}");
    let debug_key = format!("{key:?}");
    let debug_coord = format!("{coordinator:?}");
    assert!(!debug_secret.contains(RO_PASS));
    assert!(!debug_key.contains("5a"));
    assert!(!debug_coord.contains(RO_PASS));

    let meta = coordinator
        .test_connection(&ro_dsn)
        .await
        .expect("read-only test_connection should succeed");
    assert_eq!(meta.username, RO_USER);
    assert_eq!(meta.database_name, DB_NAME);
    assert_eq!(meta.ssl_mode, "disable");

    let discovered = coordinator
        .discover_tables(&ro_dsn, "public")
        .await
        .expect("discover_tables should succeed");
    let find_rel = |name: &str| {
        discovered
            .iter()
            .find(|t| t.name == name)
            .unwrap_or_else(|| panic!("expected relation '{name}' in pg_catalog discovery"))
    };
    assert_eq!(find_rel("accounts").relation_type, PgRelationType::Table);
    assert_eq!(find_rel("accounts").primary_key_columns(), vec!["id"]);
    assert_eq!(find_rel("orders").relation_type, PgRelationType::Table);
    assert_eq!(
        find_rel("v_active_accounts").relation_type,
        PgRelationType::View
    );
    assert_eq!(
        find_rel("mv_account_summary").relation_type,
        PgRelationType::MaterializedView
    );

    // 2. Create warehouse source & verify zero plaintext leakage on disk and in API responses.
    let create_req = CreateSourceRequest {
        name: "crm".to_owned(),
        dsn: SecretDsn::new(pg.ro_dsn()),
        schema_name: "public".to_owned(),
        tables: vec![
            TableSyncConfig::full("accounts"),
            TableSyncConfig::full("ts_edge_cases"),
            TableSyncConfig::full("orders"),
            TableSyncConfig::full("v_active_accounts"),
            TableSyncConfig::full("mv_account_summary"),
            TableSyncConfig::full("v_mid_stream_boom"),
        ],
        sync_interval_secs: 3600,
        enabled: true,
    };
    assert!(
        !format!("{create_req:?}").contains(RO_PASS),
        "CreateSourceRequest Debug must redact SecretDsn"
    );

    let source = coordinator
        .create_source(project_id, create_req)
        .await
        .expect("create_source");
    let source_json = serde_json::to_string(&source).unwrap();
    assert!(!source_json.contains(RO_PASS));
    assert_eq!(source.username, RO_USER);
    assert_eq!(source.host, "127.0.0.1");
    assert_eq!(source.port, pg.host_port);

    // Flush WAL and scan raw core.db (+ WAL if present) bytes for zero secret leakage.
    storage.checkpoint_truncate_and_analyze().unwrap();
    let core_bytes = std::fs::read(storage.core_db_path()).unwrap();
    assert!(
        !core_bytes
            .windows(RO_PASS.len())
            .any(|w| w == RO_PASS.as_bytes()),
        "raw core.db bytes must NEVER contain plaintext PostgreSQL password!"
    );

    // Cross-project AAD tamper test: copy Project 1's encrypted DSN blob into Project 2 directly.
    let stored_p1 = storage
        .get_warehouse_source(project_id, source.id)
        .unwrap()
        .unwrap();
    assert!(!format!("{stored_p1:?}").contains(RO_PASS));
    assert!(matches!(
        key.decrypt_dsn(project2.id, &stored_p1.dsn_encrypted),
        Err(PgSyncError::DecryptionFailed)
    ));
    let stolen_source = storage
        .create_warehouse_source(
            project2.id,
            &ratata_storage::CreateWarehouseSourceInput {
                name: "stolen".to_owned(),
                host: "127.0.0.1".to_owned(),
                port: pg.host_port,
                database_name: DB_NAME.to_owned(),
                username: RO_USER.to_owned(),
                ssl_mode: "disable".to_owned(),
                dsn_encrypted: stored_p1.dsn_encrypted.clone(),
                schema_name: "public".to_owned(),
                tables_config_json: "[]".to_owned(),
                sync_interval_secs: 0,
                enabled: false,
            },
            Utc::now(),
        )
        .unwrap();
    let tamper_err = coordinator
        .sync_source(project2.id, stolen_source.id)
        .await
        .unwrap_err();
    assert!(
        matches!(tamper_err, PgSyncError::DecryptionFailed),
        "cross-project ciphertext swap must fail decryption, got: {tamper_err:?}"
    );

    // 3. Run full sync across rich table, 1,250-row table, edge timestamps, view, matview, and boom view.
    let report = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("full sync should succeed");
    assert_eq!(report.status, "ok");
    assert_eq!(report.tables.len(), 6);
    assert!(!serde_json::to_string(&report).unwrap().contains(RO_PASS));

    let orders_res = report
        .tables
        .iter()
        .find(|t| t.pg_table == "orders")
        .unwrap();
    assert_eq!(orders_res.sqlite_table, "wh_crm_orders");
    assert_eq!(orders_res.rows_synced, 1250);
    assert_eq!(orders_res.total_rows, 1250);

    // Verify ZERO stray __staging tables exist after atomic swaps.
    let staging_count: i64 = storage
        .with_reader(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name LIKE '%__staging'",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(
        staging_count, 0,
        "all __staging tables must be swapped/removed"
    );

    // 4. Verify exact SQLite type conversions & queries on synced tables.
    storage
        .with_reader(|conn| {
            // Numeric SUM on accounts.mrr
            let total_mrr: f64 =
                conn.query_row("SELECT SUM(mrr) FROM wh_crm_accounts", [], |r| r.get(0))?;
            assert!((total_mrr - 350.5).abs() < 1e-6, "got {total_mrr}");

            // UUID, JSONB json_extract, BYTEA, bool, date, timestamp, timestamptz
            let (org_uid, tier, active, score, raw_bin, created_date, local_ts, updated_at): (
                String,
                String,
                i64,
                Option<f64>,
                Vec<u8>,
                String,
                String,
                String,
            ) = conn.query_row(
                "SELECT org_uid, json_extract(meta, '$.tier'), active, score, raw_bin,
                        created_date, local_ts, updated_at
                 FROM wh_crm_accounts WHERE id = 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                    ))
                },
            )?;
            assert_eq!(org_uid, "11111111-1111-1111-1111-111111111111");
            assert_eq!(tier, "pro");
            assert_eq!(active, 1);
            assert_eq!(score, Some(98.5));
            assert_eq!(raw_bin, vec![0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);
            assert_eq!(created_date, "2026-01-15");
            assert_eq!(local_ts, "2026-01-15T10:20:30.123456");
            assert_eq!(updated_at, "2026-06-01T12:00:00.123456Z");

            // Arrays queryable via SQLite json_each
            let mut tag_stmt = conn.prepare(
                "SELECT value FROM wh_crm_accounts, json_each(wh_crm_accounts.tags)
                 WHERE wh_crm_accounts.id = 1 ORDER BY value",
            )?;
            let tags: Vec<String> = tag_stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(tags, vec!["b2b".to_owned(), "enterprise".to_owned()]);

            // float8 NaN / Infinity / -Infinity mapped cleanly to SQLite NULL
            let non_finite_non_nulls: i64 = conn.query_row(
                "SELECT COUNT(*) FROM wh_crm_accounts WHERE id IN (2, 3, 4) AND score IS NOT NULL",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(non_finite_non_nulls, 0);

            // Timestamptz / Timestamp infinity edge values
            let mut ts_stmt =
                conn.prepare("SELECT id, tz, nt FROM wh_crm_ts_edge_cases ORDER BY id")?;
            let ts_rows: Vec<(i64, Option<String>, Option<String>)> = ts_stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(
                ts_rows,
                vec![
                    (
                        1,
                        Some("2026-12-21T04:05:06.789012Z".to_owned()),
                        Some("2026-12-21T04:05:06.789012".to_owned())
                    ),
                    (2, Some("infinity".to_owned()), Some("infinity".to_owned())),
                    (
                        3,
                        Some("-infinity".to_owned()),
                        Some("-infinity".to_owned())
                    ),
                    (4, None, None),
                ]
            );

            // Multi-batch orders (1,250 rows across 2 FETCH 1000 batches)
            let order_count: i64 =
                conn.query_row("SELECT COUNT(*) FROM wh_crm_orders", [], |r| r.get(0))?;
            assert_eq!(order_count, 1250);

            // PG View & Materialized View
            let active_view_cnt: i64 =
                conn.query_row("SELECT COUNT(*) FROM wh_crm_v_active_accounts", [], |r| {
                    r.get(0)
                })?;
            assert_eq!(active_view_cnt, 2);

            let matview_cnt: i64 = conn.query_row(
                "SELECT SUM(account_count) FROM wh_crm_mv_account_summary",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(matview_cnt, 4);

            Ok(())
        })
        .unwrap();

    // 5. Real SQLite cross-DB JOIN between `wh_crm_accounts` (core.db) and `events_v` (events.db)!
    let now = Utc::now();
    let mut p1 = PropertyMap::new();
    p1.insert("account_id".to_owned(), json!(1));
    p1.insert("amount".to_owned(), json!(49.99));
    let mut p2 = PropertyMap::new();
    p2.insert("account_id".to_owned(), json!(1));
    p2.insert("amount".to_owned(), json!(20.01));
    let mut p3 = PropertyMap::new();
    p3.insert("account_id".to_owned(), json!(2));
    p3.insert("amount".to_owned(), json!(15.00));

    let batch = IngestBatch {
        api_key: None,
        sent_at: Some(now.to_rfc3339()),
        batch: vec![
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase_completed".to_owned(),
                distinct_id: "user_acme_1".to_owned(),
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: p1,
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase_completed".to_owned(),
                distinct_id: "user_acme_2".to_owned(),
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: p2,
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase_completed".to_owned(),
                distinct_id: "user_beta_1".to_owned(),
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: p3,
                set: None,
                set_once: None,
            },
        ],
    };
    let ingest_res = storage.ingest_batch(project_id, &batch, now).unwrap();
    assert_eq!(ingest_res.accepted, 3);

    let joined: Vec<(String, f64, i64, f64)> = storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT a.name, a.mrr, COUNT(e.id) AS purchases,
                        SUM(CAST(json_extract(e.properties, '$.amount') AS REAL)) AS revenue
                 FROM events_v e
                 JOIN wh_crm_accounts a
                   ON CAST(json_extract(e.properties, '$.account_id') AS INTEGER) = a.id
                 WHERE e.project_id = ?1 AND e.event = 'purchase_completed'
                 GROUP BY a.id, a.name, a.mrr
                 ORDER BY a.id ASC",
            )?;
            let rows = stmt
                .query_map([project_id], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(joined.len(), 2);
    assert_eq!(joined[0].0, "Acme Corp");
    assert!((joined[0].1 - 250.5).abs() < 1e-6);
    assert_eq!(joined[0].2, 2);
    assert!((joined[0].3 - 70.0).abs() < 1e-6);
    assert_eq!(joined[1].0, "Beta Labs");
    assert!((joined[1].1 - 100.0).abs() < 1e-6);
    assert_eq!(joined[1].2, 1);
    assert!((joined[1].3 - 15.0).abs() < 1e-6);

    // 5b. Explicit M4 SQL Console compatibility proof: standalone SQLITE_OPEN_READ_ONLY connection
    //     with `PRAGMA trusted_schema = 0` + `configure_readonly_attached_conn` joining `events_v`
    //     and `wh_crm_accounts`!
    {
        let ro_conn = Connection::open_with_flags(
            storage.core_db_path(),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open standalone read-only core.db connection");
        ro_conn
            .execute_batch("PRAGMA trusted_schema = 0;")
            .expect("set trusted_schema = 0");
        let events_path = storage.events_db_path();
        configure_readonly_attached_conn(
            &ro_conn,
            &events_path,
            DEFAULT_READER_CORE_CACHE_KIB,
            DEFAULT_READER_EVENTS_CACHE_KIB,
            DEFAULT_BUSY_TIMEOUT_MS,
        )
        .expect("configure_readonly_attached_conn");

        let mut stmt = ro_conn
            .prepare(
                "SELECT a.name, a.mrr, COUNT(e.id) AS purchases,
                        SUM(CAST(json_extract(e.properties, '$.amount') AS REAL)) AS revenue
                 FROM events_v e
                 JOIN wh_crm_accounts a
                   ON CAST(json_extract(e.properties, '$.account_id') AS INTEGER) = a.id
                 WHERE e.project_id = ?1 AND e.event = 'purchase_completed'
                 GROUP BY a.id, a.name, a.mrr
                 ORDER BY a.id ASC",
            )
            .expect("prepare M4 cross-DB join");
        let m4_joined: Vec<(String, f64, i64, f64)> = stmt
            .query_map([project_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .expect("query M4 join")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect M4 join");
        assert_eq!(m4_joined, joined);

        // Read-only connection MUST reject writes against synced warehouse tables.
        assert!(
            ro_conn.execute("DELETE FROM wh_crm_accounts", []).is_err(),
            "M4 read-only connection must reject writes"
        );
    }

    // 6. Genuine mid-sync failure rollback proof:
    //    Batch 1 (rows 1..=1000) succeeds into __staging; Batch 2 (row 1051) fails in PG with 22012!
    pg.exec_admin(
        r#"
        CREATE OR REPLACE VIEW v_mid_stream_boom AS
        SELECT id,
               CASE WHEN id > 1050 THEN (1 / 0)::text ELSE 'ok' END AS status
        FROM orders
        ORDER BY id;
        "#,
    )
    .await;

    let boom_report = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("partial source sync returns report");
    assert_eq!(boom_report.status, "partial");

    let boom_tbl = boom_report
        .tables
        .iter()
        .find(|t| t.pg_table == "v_mid_stream_boom")
        .unwrap();
    assert_eq!(boom_tbl.status, "error");
    assert!(
        boom_tbl.error.as_deref().unwrap_or("").contains("22012"),
        "expected sanitized PG 22012 error, got: {:?}",
        boom_tbl.error
    );

    // Previous live table MUST remain 100% intact (1,250 rows) and __staging MUST be dropped!
    storage
        .with_reader(|conn| {
            let live_cnt: i64 = conn.query_row(
                "SELECT COUNT(*) FROM wh_crm_v_mid_stream_boom",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(
                live_cnt, 1250,
                "live table must remain 100% untouched after mid-sync failure"
            );

            let staging_exists: Option<String> = conn
                .query_row(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='wh_crm_v_mid_stream_boom__staging'",
                    [],
                    |r| r.get(0),
                )
                .optional()?;
            assert!(
                staging_exists.is_none(),
                "__staging table must be cleaned up on mid-sync error"
            );
            Ok(())
        })
        .unwrap();

    let saved_state = storage
        .get_warehouse_table_sync_state(source.id, "public", "v_mid_stream_boom")
        .unwrap()
        .unwrap();
    assert_eq!(saved_state.last_status.as_deref(), Some("error"));
    assert_eq!(
        saved_state.row_count, 1250,
        "preserved row_count of untouched live table"
    );
    assert!(saved_state
        .last_error
        .as_deref()
        .unwrap_or("")
        .contains("22012"));
}

#[tokio::test]
async fn pgsync_incremental_cursor_refresh_boundary_dedup_schema_evolution_and_pk_validation() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    let (_dir, storage, project_id) = open_test_storage();
    let coordinator =
        PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x33; 32]));

    // Source configuring:
    // - `accounts` incremental by `updated_at` (auto-discovered PK `id`)
    // - `orders` incremental by `id` (single PK integer cursor -> strict `>`)
    // - `v_active_accounts` incremental by `updated_at` with explicit view `primary_key: ["id"]`
    let source = coordinator
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "inc".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![
                    TableSyncConfig::incremental("accounts", "updated_at", vec![]),
                    TableSyncConfig::incremental("orders", "id", vec![]),
                    TableSyncConfig::incremental(
                        "v_active_accounts",
                        "updated_at",
                        vec!["id".to_owned()],
                    ),
                ],
                sync_interval_secs: 60,
                enabled: true,
            },
        )
        .await
        .expect("create incremental source");

    // 1. Initial bootstrap sync.
    let rep1 = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("initial incremental bootstrap");
    assert_eq!(rep1.status, "ok", "rep1 failed: {rep1:?}");

    let acc1 = rep1
        .tables
        .iter()
        .find(|t| t.pg_table == "accounts")
        .unwrap();
    assert_eq!(acc1.rows_synced, 4);
    assert_eq!(acc1.total_rows, 4);
    let prev_watermark = acc1
        .last_cursor_value
        .clone()
        .expect("initial bootstrap must record last_cursor_value");
    assert_eq!(prev_watermark, "2026-06-04T12:00:00.000000Z");

    let ord1 = rep1.tables.iter().find(|t| t.pg_table == "orders").unwrap();
    assert_eq!(ord1.rows_synced, 1250);
    assert_eq!(ord1.last_cursor_value.as_deref(), Some("1250"));

    // 2. Mutate PG:
    //    - Update existing account id=1 (mrr 250.50 -> 999.75, bump updated_at)
    //    - Insert 2 brand-new accounts (id=5, id=6) with newer updated_at
    //    - Insert 1 boundary account (id=7) with EXACT SAME updated_at as previous watermark!
    //    - Leave `orders` unchanged to verify strict `>` returns 0 delta rows!
    pg.exec_admin(
        r#"
        UPDATE accounts
        SET mrr = 999.75, updated_at = TIMESTAMPTZ '2026-06-05 09:30:00.000000+00'
        WHERE id = 1;

        INSERT INTO accounts (id, org_uid, name, mrr, active, score, tags, meta, raw_bin, created_date, local_ts, updated_at)
        VALUES
            (5, '55555555-5555-5555-5555-555555555555', 'Epsilon New', 500.00, true, 88.0,
             ARRAY['growth'], '{"tier":"pro"}'::jsonb, NULL, DATE '2026-06-05', NULL,
             TIMESTAMPTZ '2026-06-05 10:00:00.000000+00'),
            (6, '66666666-6666-6666-6666-666666666666', 'Zeta New', 750.25, true, 91.5,
             ARRAY['enterprise'], '{"tier":"enterprise"}'::jsonb, NULL, DATE '2026-06-06', NULL,
             TIMESTAMPTZ '2026-06-06 15:45:12.654321+00'),
            (7, '77777777-7777-7777-7777-777777777777', 'Boundary Same TS', 120.00, true, 75.0,
             ARRAY['edge'], '{"tier":"starter"}'::jsonb, NULL, DATE '2026-06-04', NULL,
             TIMESTAMPTZ '2026-06-04 12:00:00.000000+00');
        "#,
    )
    .await;

    let rep2 = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("incremental delta sync");
    assert_eq!(rep2.status, "ok");

    let acc2 = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "accounts")
        .unwrap();
    // Delta fetched id=4 (re-processed boundary row idempotently), id=7 (new boundary row),
    // id=1 (updated), id=5, id=6 -> 5 rows processed, 7 total unique rows!
    assert_eq!(acc2.rows_synced, 5);
    assert_eq!(acc2.total_rows, 7);
    assert_eq!(
        acc2.last_cursor_value.as_deref(),
        Some("2026-06-06T15:45:12.654321Z")
    );

    let ord2 = rep2.tables.iter().find(|t| t.pg_table == "orders").unwrap();
    assert_eq!(
        ord2.rows_synced, 0,
        "int PK cursor uses strict `>` so 0 delta rows fetched when unchanged"
    );
    assert_eq!(ord2.total_rows, 1250);
    assert_eq!(ord2.last_cursor_value.as_deref(), Some("1250"));

    storage
        .with_reader(|conn| {
            let (total, distinct): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), COUNT(DISTINCT id) FROM wh_inc_accounts",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(total, 7);
            assert_eq!(distinct, 7, "zero duplicate PK rows allowed");

            let updated_mrr: f64 =
                conn.query_row("SELECT mrr FROM wh_inc_accounts WHERE id = 1", [], |r| {
                    r.get(0)
                })?;
            assert!((updated_mrr - 999.75).abs() < 1e-6);

            let boundary_name: String =
                conn.query_row("SELECT name FROM wh_inc_accounts WHERE id = 7", [], |r| {
                    r.get(0)
                })?;
            assert_eq!(boundary_name, "Boundary Same TS");
            Ok(())
        })
        .unwrap();

    // 3. Schema Evolution Part A: ADD COLUMN in PG -> incremental preserves old rows & adds column!
    pg.exec_admin(
        r#"
        ALTER TABLE accounts ADD COLUMN region TEXT;
        UPDATE accounts
        SET region = 'eu-west', updated_at = TIMESTAMPTZ '2026-06-07 08:00:00.000000+00'
        WHERE id = 1;
        INSERT INTO accounts (id, org_uid, name, mrr, active, score, tags, meta, raw_bin, created_date, local_ts, updated_at, region)
        VALUES (8, '88888888-8888-8888-8888-888888888888', 'Eta Region', 300.00, true, 99.0,
                ARRAY['global'], '{"tier":"pro"}'::jsonb, NULL, DATE '2026-06-07', NULL,
                TIMESTAMPTZ '2026-06-07 09:00:00.000000+00', 'us-east');
        "#,
    )
    .await;

    let rep3 = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("incremental sync after ADD COLUMN");
    assert_eq!(rep3.status, "ok");
    let acc3 = rep3
        .tables
        .iter()
        .find(|t| t.pg_table == "accounts")
        .unwrap();
    assert_eq!(acc3.total_rows, 8);
    assert_eq!(
        acc3.last_cursor_value.as_deref(),
        Some("2026-06-07T09:00:00.000000Z")
    );

    storage
        .with_reader(|conn| {
            let r1: Option<String> =
                conn.query_row("SELECT region FROM wh_inc_accounts WHERE id = 1", [], |r| {
                    r.get(0)
                })?;
            let r2: Option<String> =
                conn.query_row("SELECT region FROM wh_inc_accounts WHERE id = 2", [], |r| {
                    r.get(0)
                })?;
            let r8: Option<String> =
                conn.query_row("SELECT region FROM wh_inc_accounts WHERE id = 8", [], |r| {
                    r.get(0)
                })?;
            assert_eq!(r1.as_deref(), Some("eu-west"));
            assert_eq!(
                r2, None,
                "untouched older row preserved with NULL for new col"
            );
            assert_eq!(r8.as_deref(), Some("us-east"));
            Ok(())
        })
        .unwrap();

    // 4. Schema Evolution Part B: DROP COLUMN in PG -> clean automatic fallback to full swap!
    pg.exec_admin("ALTER TABLE accounts DROP COLUMN region;")
        .await;

    let rep4 = coordinator
        .sync_source(project_id, source.id)
        .await
        .expect("incremental sync after DROP COLUMN should fall back cleanly to full swap");
    assert_eq!(rep4.status, "ok", "rep4 failed: {rep4:?}");
    let acc4 = rep4
        .tables
        .iter()
        .find(|t| t.pg_table == "accounts")
        .unwrap();
    assert_eq!(acc4.rows_synced, 8, "full swap rebuilt all 8 rows");
    assert_eq!(acc4.total_rows, 8);

    storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare("PRAGMA table_info(\"wh_inc_accounts\")")?;
            let col_names: Vec<String> = stmt
                .query_map([], |r| r.get(1))?
                .collect::<Result<Vec<_>, _>>()?;
            assert!(
                !col_names.iter().any(|c| c == "region"),
                "dropped column 'region' must no longer exist in wh_inc_accounts"
            );
            Ok(())
        })
        .unwrap();

    // 5. Incremental sync on a view with NO PG PK and NO configured primary_key fails cleanly.
    let bad_view_src = coordinator
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "nopk".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::incremental(
                    "v_active_accounts",
                    "updated_at",
                    vec![], // intentionally empty!
                )],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .expect("create source with unkeyed incremental view");

    let bad_rep = coordinator
        .sync_source(project_id, bad_view_src.id)
        .await
        .expect("sync returns table error report");
    assert_eq!(bad_rep.status, "error");
    assert_eq!(bad_rep.tables[0].status, "error");
    assert!(bad_rep.tables[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("primary key"));

    // Verify list_tables & sync_runs reflect accurate metadata.
    let tables = coordinator.list_tables(project_id).await.unwrap();
    assert!(tables
        .iter()
        .any(|t| t.sqlite_table == "wh_inc_accounts" && t.row_count == 8));
    let runs = coordinator
        .list_sync_runs(project_id, source.id, 20)
        .await
        .unwrap();
    assert!(runs.len() >= 12);
    assert!(runs.iter().all(|r| r.status == "succeeded"));
}

#[tokio::test]
async fn pgsync_readonly_tx_blocks_superuser_writes_and_enforces_statement_timeout() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    // 1. Write-attempt rejection proof using PRIVILEGED `pgadmin` superuser DSN!
    let before_count = pg.query_admin_i64("SELECT COUNT(*) FROM accounts").await;
    assert_eq!(before_count, 4);

    let admin_dsn = SecretDsn::new(pg.admin_dsn());
    let mut ro_client = PgReadOnlyClient::connect(&admin_dsn, PgClientConfig::default())
        .await
        .expect("connect with privileged creds");

    let write_err = ro_client
        .with_readonly_tx(|tx| {
            Box::pin(async move {
                tx.execute(
                    "INSERT INTO accounts (id, org_uid, name, mrr, active, updated_at)
                     VALUES (999, '99999999-9999-9999-9999-999999999999', 'Should Fail', 1.00, true, NOW())",
                    &[],
                )
                .await
            })
        })
        .await
        .expect_err("BEGIN READ ONLY MUST reject INSERT even for superuser!");

    assert_eq!(
        write_err.sqlstate(),
        Some("25006"),
        "expected SQLSTATE 25006 (read_only_sql_transaction), got: {write_err:?}"
    );
    assert!(
        !write_err.to_string().contains(ADMIN_PASS),
        "sanitized PG error must never leak password"
    );

    // Connection must still be clean/usable after rolled-back failed tx!
    ro_client
        .ping()
        .await
        .expect("client usable after rollback");
    ro_client.close().await;

    let after_count = pg.query_admin_i64("SELECT COUNT(*) FROM accounts").await;
    assert_eq!(
        after_count, before_count,
        "PostgreSQL row count must be completely unchanged"
    );

    // 2. statement_timeout cancellation proof (`SELECT pg_sleep(2)` under 150ms timeout).
    let short_cfg = PgClientConfig {
        connect_timeout: Duration::from_secs(5),
        statement_timeout: Duration::from_millis(150),
        lock_timeout: Duration::from_millis(150),
    };
    let mut timeout_client = PgReadOnlyClient::connect(&SecretDsn::new(pg.ro_dsn()), short_cfg)
        .await
        .expect("connect with short statement_timeout");

    let t0 = Instant::now();
    let timeout_err = timeout_client
        .with_readonly_tx(|tx| Box::pin(async move { tx.query("SELECT pg_sleep(2)", &[]).await }))
        .await
        .expect_err("pg_sleep(2) must be canceled by 150ms statement_timeout");
    let elapsed = t0.elapsed();

    assert_eq!(
        timeout_err.sqlstate(),
        Some("57014"),
        "expected SQLSTATE 57014 (query_canceled), got: {timeout_err:?}"
    );
    assert!(
        elapsed < Duration::from_millis(1500),
        "statement_timeout should cancel promptly, took {elapsed:?}"
    );
    timeout_client.close().await;
}

#[tokio::test]
async fn pgsync_concurrency_guard_due_sources_update_and_delete_cleanup() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    // Create a slow view (~700ms) so we deterministically overlap two sync_source calls!
    pg.exec_admin(&format!(
        r#"
        CREATE VIEW v_slow_sync AS
        SELECT id, pg_sleep(0.7)::text AS pause_result
        FROM accounts
        WHERE id = 1;
        GRANT SELECT ON v_slow_sync TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, project_id) = open_test_storage();
    let coordinator =
        PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x77; 32]));

    let source = coordinator
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "guard".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("v_slow_sync")],
                sync_interval_secs: 300,
                enabled: true,
            },
        )
        .await
        .expect("create source");

    // 1. Overlapping sync_source and delete_source MUST immediately fail with SyncInProgress!
    let coord_t1 = coordinator.clone();
    let sid = source.id;
    let task1 = tokio::spawn(async move { coord_t1.sync_source(project_id, sid).await });

    // Deterministically wait until Task 1 holds the lock and has created `__staging` before
    // hitting PostgreSQL `pg_sleep(0.7)`.
    wait_for_table_exists(&storage, "wh_guard_v_slow_sync__staging").await;

    let overlap_err = coordinator
        .sync_source(project_id, sid)
        .await
        .expect_err("overlapping sync_source must return SyncInProgress");
    assert!(
        matches!(overlap_err, PgSyncError::SyncInProgress { source_id } if source_id == sid),
        "expected SyncInProgress, got: {overlap_err:?}"
    );
    assert!(overlap_err.is_conflict());

    let del_during_sync_err = coordinator
        .delete_source(project_id, sid, true)
        .await
        .expect_err("delete_source during active sync must return SyncInProgress");
    assert!(matches!(
        del_during_sync_err,
        PgSyncError::SyncInProgress { source_id } if source_id == sid
    ));

    let rep1 = task1.await.unwrap().expect("task1 sync should complete");
    assert_eq!(rep1.status, "ok");
    assert_eq!(rep1.tables[0].rows_synced, 1);

    // 2. Update source (switch to fast `accounts` table + re-encrypt DSN with fresh nonce).
    let old_ct = storage
        .get_warehouse_source(project_id, sid)
        .unwrap()
        .unwrap()
        .dsn_encrypted;
    let updated = coordinator
        .update_source(
            project_id,
            sid,
            UpdateSourceRequest {
                dsn: Some(SecretDsn::new(pg.ro_dsn())),
                tables: Some(vec![TableSyncConfig::full("accounts")]),
                sync_interval_secs: Some(60),
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .expect("update_source");
    assert_eq!(updated.tables.len(), 1);
    assert_eq!(updated.tables[0].table, "accounts");
    assert_eq!(updated.tables[0].sync_mode, TableSyncMode::Full);

    let new_ct = storage
        .get_warehouse_source(project_id, sid)
        .unwrap()
        .unwrap()
        .dsn_encrypted;
    assert_ne!(
        old_ct, new_ct,
        "updating DSN must re-encrypt with fresh nonce"
    );

    // 3. sync_due_sources: not due right now, due after +120s.
    let not_due = coordinator.sync_due_sources(Utc::now()).await.unwrap();
    assert!(
        not_due.is_empty(),
        "source synced seconds ago is not due yet"
    );

    let due_now = Utc::now() + ChronoDuration::seconds(120);
    let due_results = coordinator.sync_due_sources(due_now).await.unwrap();
    assert_eq!(due_results.len(), 1);
    let due_rep = due_results[0].as_ref().expect("due sync succeeded");
    assert_eq!(due_rep.status, "ok");
    assert_eq!(due_rep.tables[0].sqlite_table, "wh_guard_accounts");

    // 4. delete_source(drop_tables = true) removes source, sync state, runs, and drops wh_* tables!
    //    Also create a stray __staging table to verify delete_source cleans it up too.
    storage
        .with_core_writer(|conn| {
            conn.execute("CREATE TABLE \"wh_guard_accounts__staging\" (id INT)", [])?;
            Ok(())
        })
        .unwrap();

    let deleted = coordinator
        .delete_source(project_id, sid, true)
        .await
        .expect("delete_source");
    assert!(deleted);
    assert!(coordinator
        .get_source(project_id, sid)
        .await
        .unwrap()
        .is_none());
    assert!(coordinator
        .list_sources(project_id)
        .await
        .unwrap()
        .is_empty());
    assert!(coordinator
        .list_tables(project_id)
        .await
        .unwrap()
        .is_empty());

    let leftover_tables: Vec<String> = storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'wh_guard_%'",
            )?;
            let names = stmt
                .query_map([], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(names)
        })
        .unwrap();
    assert!(
        leftover_tables.is_empty(),
        "expected all wh_guard_* live & staging tables dropped, found: {leftover_tables:?}"
    );
}

#[tokio::test]
async fn pgsync_tls_modes_adversarial_options_partitioned_special_idents_and_collisions() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    pg.exec_admin(&format!(
        r#"
        CREATE TABLE partitioned_logs (
            id         BIGINT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            msg        TEXT NOT NULL,
            PRIMARY KEY (id, created_at)
        ) PARTITION BY RANGE (created_at);

        CREATE TABLE partitioned_logs_2026_01 PARTITION OF partitioned_logs
            FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-02-01 00:00:00+00');
        CREATE TABLE partitioned_logs_2026_02 PARTITION OF partitioned_logs
            FOR VALUES FROM ('2026-02-01 00:00:00+00') TO ('2026-03-01 00:00:00+00');

        INSERT INTO partitioned_logs (id, created_at, msg) VALUES
            (1, TIMESTAMPTZ '2026-01-10 00:00:00+00', 'jan_event'),
            (2, TIMESTAMPTZ '2026-02-10 00:00:00+00', 'feb_event');

        CREATE TABLE empty_table (
            id   INT PRIMARY KEY,
            note TEXT
        );

        CREATE TABLE "User-Metrics" (
            "id"          INT PRIMARY KEY,
            "select"      TEXT NOT NULL,
            "weird""col"  INT NOT NULL
        );
        INSERT INTO "User-Metrics" ("id", "select", "weird""col")
        VALUES (10, 'quoted_ok', 77);

        CREATE TABLE ci_dup_cols (
            "Id" INT PRIMARY KEY,
            "id" TEXT
        );
        INSERT INTO ci_dup_cols ("Id", "id") VALUES (1, 'dup');

        GRANT SELECT ON ALL TABLES IN SCHEMA public TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, project_id) = open_test_storage();
    let project2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Second Tenant".to_owned(),
                slug: Some("second-tenant".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .unwrap();
    let coordinator =
        PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x88; 32]));

    // 1. sslmode=prefer cleanly negotiates via MakeRustlsConnect and falls back to plaintext on non-TLS Docker PG.
    let prefer_dsn = SecretDsn::new(format!(
        "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=prefer",
        pg.host_port
    ));
    let prefer_meta = coordinator
        .test_connection(&prefer_dsn)
        .await
        .expect("sslmode=prefer should fall back cleanly on non-TLS postgres");
    assert_eq!(prefer_meta.ssl_mode, "prefer");

    // 2. sslmode=require strictly refuses non-TLS server with sanitized error (zero password leak!).
    let require_dsn = SecretDsn::new(format!(
        "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=require",
        pg.host_port
    ));
    let req_err = coordinator
        .test_connection(&require_dsn)
        .await
        .expect_err("sslmode=require must fail against non-TLS server");
    assert!(
        !req_err.to_string().contains(RO_PASS),
        "TLS failure error leaked password: {req_err}"
    );

    // 3. Adversarial DSN options trying to disable read-only & statement_timeout MUST still be blocked!
    let adversarial_dsn = SecretDsn::new(format!(
        "postgres://{ADMIN_USER}:{ADMIN_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=disable&options=-c%20default_transaction_read_only=off%20-c%20statement_timeout=0",
        pg.host_port
    ));
    let short_cfg = PgClientConfig {
        connect_timeout: Duration::from_secs(5),
        statement_timeout: Duration::from_millis(150),
        lock_timeout: Duration::from_millis(150),
    };
    let mut adv_client = PgReadOnlyClient::connect(&adversarial_dsn, short_cfg)
        .await
        .expect("connect adversarial client");
    let write_err = adv_client
        .with_readonly_tx(|tx| {
            Box::pin(async move { tx.execute("DELETE FROM accounts WHERE id = 1", &[]).await })
        })
        .await
        .expect_err("BEGIN READ ONLY must override DSN default_transaction_read_only=off");
    assert_eq!(write_err.sqlstate(), Some("25006"));
    let timeout_err = adv_client
        .with_readonly_tx(|tx| Box::pin(async move { tx.query("SELECT pg_sleep(2)", &[]).await }))
        .await
        .expect_err("SET LOCAL statement_timeout must override DSN statement_timeout=0");
    assert_eq!(timeout_err.sqlstate(), Some("57014"));
    adv_client.close().await;

    // 4. Catalog discovery includes partitioned parent table (`partitioned_logs`) and excludes child partitions!
    let discovered = coordinator
        .discover_tables(&prefer_dsn, "public")
        .await
        .expect("discover_tables");
    assert!(discovered.iter().any(|t| t.name == "partitioned_logs"));
    assert!(
        !discovered
            .iter()
            .any(|t| t.name.starts_with("partitioned_logs_2026_")),
        "child partitions must not be duplicated in discovery"
    );

    // 5. SQL-injection metacharacters in user-configured identifiers MUST be rejected at create_source!
    let sqli_create_err = coordinator
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "edge_sqli".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("accounts; DROP TABLE accounts;--")],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .expect_err("SQLi payload in tables[].table must be rejected at create_source");
    assert!(
        matches!(sqli_create_err, PgSyncError::InvalidIdentifier(_)),
        "expected InvalidIdentifier, got: {sqli_create_err:?}"
    );
    assert!(sqli_create_err.is_invalid_input());

    // 5b. Sync partitioned table, empty 0-row table, special-char/SQL-keyword table (`User-Metrics`
    //     with discovered quoted columns `"select"` and `"weird""col"`), CI-duplicate table, and a
    //     syntactically valid nonexistent relation.
    let src1 = coordinator
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "edge".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![
                    TableSyncConfig::full("partitioned_logs"),
                    TableSyncConfig::full("empty_table"),
                    TableSyncConfig::full("User-Metrics"),
                    TableSyncConfig::full("ci_dup_cols"),
                    TableSyncConfig::full("missing_relation_xyz"),
                ],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .expect("create edge source");

    let rep = coordinator
        .sync_source(project_id, src1.id)
        .await
        .expect("sync edge source");
    assert_eq!(rep.status, "partial");

    let part_res = rep
        .tables
        .iter()
        .find(|t| t.pg_table == "partitioned_logs")
        .unwrap();
    assert_eq!(part_res.status, "ok");
    assert_eq!(part_res.total_rows, 2);

    let empty_res = rep
        .tables
        .iter()
        .find(|t| t.pg_table == "empty_table")
        .unwrap();
    assert_eq!(empty_res.status, "ok");
    assert_eq!(empty_res.total_rows, 0);

    let special_res = rep
        .tables
        .iter()
        .find(|t| t.pg_table == "User-Metrics")
        .unwrap();
    assert_eq!(special_res.status, "ok");
    assert_eq!(special_res.total_rows, 1);
    assert!(special_res
        .sqlite_table
        .starts_with("wh_edge_user_metrics__"));

    let dup_res = rep
        .tables
        .iter()
        .find(|t| t.pg_table == "ci_dup_cols")
        .unwrap();
    assert_eq!(dup_res.status, "error");
    assert!(dup_res
        .error
        .as_deref()
        .unwrap_or("")
        .contains("collide case-insensitively"));

    let missing_res = rep
        .tables
        .iter()
        .find(|t| t.pg_table == "missing_relation_xyz")
        .unwrap();
    assert_eq!(missing_res.status, "error");
    assert!(missing_res
        .error
        .as_deref()
        .unwrap_or("")
        .contains("not found in PostgreSQL pg_catalog"));

    // Verify special-identifier table contents in SQLite.
    let special_tbl = special_res.sqlite_table.clone();
    storage
        .with_reader(|conn| {
            let (sel_val, weird_val): (String, i64) = conn.query_row(
                &format!(
                    "SELECT \"select\", \"weird\"\"col\" FROM \"{special_tbl}\" WHERE \"id\" = 10"
                ),
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(sel_val, "quoted_ok");
            assert_eq!(weird_val, 77);
            Ok(())
        })
        .unwrap();

    // 6. Cross-project `wh_<source>_<table>` ownership protection:
    //    Project 2 creating source `"edge"` syncing `"partitioned_logs"` cannot clobber Project 1's table!
    let src2 = coordinator
        .create_source(
            project2.id,
            CreateSourceRequest {
                name: "edge".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("partitioned_logs")],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .expect("create project2 source with same name");
    let col_rep = coordinator
        .sync_source(project2.id, src2.id)
        .await
        .expect("collision reported cleanly");
    assert_eq!(col_rep.status, "error");
    assert!(col_rep.tables[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("collision"));
}

#[tokio::test]
async fn pgsync_readonly_escape_hardening_timeout_classification_and_uri_leak_defenses() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    let rw_user = "ratata_rw";
    let rw_pass = "rw_escape_pass_554433";
    pg.exec_admin(&format!(
        r#"
        CREATE ROLE {rw_user} LOGIN PASSWORD '{rw_pass}';
        GRANT CONNECT ON DATABASE {DB_NAME} TO {rw_user};
        GRANT USAGE ON SCHEMA public TO {rw_user};
        CREATE TABLE public.target_ro (id INT PRIMARY KEY, note TEXT NOT NULL);
        INSERT INTO public.target_ro VALUES (1, 'initial');
        CREATE SEQUENCE public.test_seq START 100;
        GRANT ALL ON TABLE public.target_ro TO {rw_user};
        GRANT ALL ON SEQUENCE public.test_seq TO {rw_user};
        "#
    ))
    .await;

    // 1. Test BOTH superuser (with hostile DSN options) AND non-superuser RW role against all
    //    transaction escape vectors:
    //    - SET LOCAL transaction_read_only = off -> PG SQLSTATE 25001
    //    - SET TRANSACTION READ WRITE -> PG SQLSTATE 25001
    //    - SELECT set_config('transaction_read_only', 'off', true) -> PG SQLSTATE 25001
    //    - SELECT nextval('public.test_seq') -> PG SQLSTATE 25006 (sequence untouched!)
    //    - ROLLBACK / COMMIT / ABORT / END / PREPARE (including comments) -> blocked cleanly!
    let dsns = [
        format!(
            "postgres://{ADMIN_USER}:{ADMIN_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=disable&options=-c%20default_transaction_read_only=off%20-c%20statement_timeout=0%20-c%20lock_timeout=0",
            pg.host_port
        ),
        format!(
            "postgres://{rw_user}:{rw_pass}@127.0.0.1:{}/{DB_NAME}?sslmode=disable",
            pg.host_port
        ),
    ];

    for raw_dsn in dsns {
        let mut client =
            PgReadOnlyClient::connect(&SecretDsn::new(raw_dsn), PgClientConfig::default())
                .await
                .expect("connect client");

        let e_set_local = client
            .with_readonly_tx(|tx| {
                Box::pin(async move {
                    tx.execute("SET LOCAL transaction_read_only = off", &[])
                        .await
                })
            })
            .await
            .expect_err("SET LOCAL transaction_read_only = off MUST fail after snapshot lock");
        assert_eq!(
            e_set_local.sqlstate(),
            Some("25001"),
            "expected 25001 for SET LOCAL, got: {e_set_local:?}"
        );

        let e_set_tx = client
            .with_readonly_tx(|tx| {
                Box::pin(async move { tx.execute("SET TRANSACTION READ WRITE", &[]).await })
            })
            .await
            .expect_err("SET TRANSACTION READ WRITE MUST fail after snapshot lock");
        assert_eq!(
            e_set_tx.sqlstate(),
            Some("25001"),
            "expected 25001 for SET TRANSACTION READ WRITE, got: {e_set_tx:?}"
        );

        let e_set_config = client
            .with_readonly_tx(|tx| {
                Box::pin(async move {
                    tx.query(
                        "SELECT set_config('transaction_read_only', 'off', true)",
                        &[],
                    )
                    .await
                })
            })
            .await
            .expect_err("set_config read_only=off MUST fail");
        assert_eq!(e_set_config.sqlstate(), Some("25001"));

        let e_nextval = client
            .with_readonly_tx(|tx| {
                Box::pin(async move { tx.query("SELECT nextval('public.test_seq')", &[]).await })
            })
            .await
            .expect_err("nextval MUST fail in read-only tx");
        assert_eq!(e_nextval.sqlstate(), Some("25006"));

        for escape_sql in [
            "ROLLBACK",
            "/* outer /* inner */ */ rollback;",
            "-- comment\nCOMMIT WORK",
            "--\rROLLBACK",
            "-- comment\rCOMMIT",
            "-- /*\rABORT",
            "--\rEND WORK",
            "--\rPREPARE TRANSACTION 'escaped_tx'",
            "\x0BROLLBACK",
            "\x0CROLLBACK",
            "ABORT",
            "END TRANSACTION",
            "PREPARE TRANSACTION 'escaped_tx'",
        ] {
            // Verify EVERY ReadOnlyTx method (`execute`, `query`, `query_opt`, `query_one`) blocks
            // transaction-termination escapes before touching PostgreSQL!
            for method_idx in 0..4u8 {
                let escape_owned = escape_sql.to_owned();
                let err = client
                    .with_readonly_tx(move |tx| {
                        Box::pin(async move {
                            match method_idx {
                                0 => {
                                    tx.execute(&escape_owned, &[]).await?;
                                }
                                1 => {
                                    tx.query(&escape_owned, &[]).await?;
                                }
                                2 => {
                                    tx.query_opt(&escape_owned, &[]).await?;
                                }
                                _ => {
                                    tx.query_one(&escape_owned, &[]).await?;
                                }
                            }
                            tx.execute("SET default_transaction_read_only = off", &[])
                                .await?;
                            tx.execute("INSERT INTO public.target_ro VALUES (999, 'pwned')", &[])
                                .await
                        })
                    })
                    .await
                    .expect_err("transaction-termination escape MUST be blocked");
                assert!(
                    matches!(err, PgSyncError::InvalidConfig(_)),
                    "expected InvalidConfig for method={method_idx} sql={escape_sql:?}, got: {err:?}"
                );
            }
        }

        // Verify client remains healthy after all blocked attempts.
        client.ping().await.expect("client still healthy");
        client.close().await;
    }

    // Confirm ZERO permanent mutation to `target_ro` or `test_seq`!
    assert_eq!(
        pg.query_admin_i64("SELECT COUNT(*) FROM public.target_ro")
            .await,
        1
    );
    let (seq_last, seq_called): (i64, bool) = {
        let (c, conn) = tokio_postgres::connect(&pg.admin_dsn(), NoTls)
            .await
            .unwrap();
        let h = tokio::spawn(async move {
            let _ = conn.await;
        });
        let row = c
            .query_one("SELECT last_value, is_called FROM public.test_seq", &[])
            .await
            .unwrap();
        let res = (row.get(0), row.get(1));
        drop(c);
        let _ = h.await;
        res
    };
    assert_eq!(seq_last, 100, "sequence last_value must remain untouched");
    assert!(!seq_called, "sequence is_called must remain false");

    // 2. Lock timeout (55P03) & statement timeout (57014) & connect timeout structured classification.
    {
        let (locker, lock_conn) = tokio_postgres::connect(&pg.admin_dsn(), NoTls)
            .await
            .unwrap();
        let lock_h = tokio::spawn(async move {
            let _ = lock_conn.await;
        });
        locker
            .batch_execute("BEGIN; LOCK TABLE public.target_ro IN ACCESS EXCLUSIVE MODE;")
            .await
            .unwrap();

        let mut short_client = PgReadOnlyClient::connect(
            &SecretDsn::new(pg.ro_dsn()),
            PgClientConfig {
                connect_timeout: Duration::from_secs(5),
                statement_timeout: Duration::from_millis(500),
                lock_timeout: Duration::from_millis(120),
            },
        )
        .await
        .unwrap();

        let lock_err = short_client
            .with_readonly_tx(|tx| {
                Box::pin(async move { tx.query("SELECT * FROM public.target_ro", &[]).await })
            })
            .await
            .expect_err("query under ACCESS EXCLUSIVE lock must hit lock_timeout");
        assert_eq!(lock_err.sqlstate(), Some("55P03"));
        assert!(lock_err.is_timeout());
        assert!(lock_err.is_upstream_error());

        let stmt_err = short_client
            .with_readonly_tx(|tx| {
                Box::pin(async move { tx.query("SELECT pg_sleep(2)", &[]).await })
            })
            .await
            .expect_err("pg_sleep must hit statement_timeout");
        assert_eq!(stmt_err.sqlstate(), Some("57014"));
        assert!(stmt_err.is_timeout());
        assert!(stmt_err.is_upstream_error());

        short_client.close().await;
        let _ = locker.batch_execute("ROLLBACK;").await;
        drop(locker);
        let _ = lock_h.await;
    }

    // Connect timeout against stalled TCP listener -> structured PgSyncError::Timeout.
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept_task = tokio::spawn(async move {
            let (_sock, _) = listener.accept().await.unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
        let stalled_dsn = SecretDsn::new(format!(
            "postgres://u:secret_stall@127.0.0.1:{}/appdb?sslmode=disable",
            addr.port()
        ));
        let started_stall = std::time::Instant::now();
        let err = PgReadOnlyClient::connect(
            &stalled_dsn,
            PgClientConfig {
                connect_timeout: Duration::from_millis(150),
                statement_timeout: Duration::from_secs(5),
                lock_timeout: Duration::from_secs(5),
            },
        )
        .await
        .expect_err("stalled TCP handshake must time out");
        assert!(
            started_stall.elapsed() < Duration::from_millis(1500),
            "connect_deadline should stay tight around connect_timeout, elapsed={:?}",
            started_stall.elapsed()
        );
        assert!(
            matches!(err, PgSyncError::Timeout { .. }),
            "expected PgSyncError::Timeout, got: {err:?}"
        );
        assert!(err.is_timeout());
        assert!(err.is_upstream_error());
        assert!(!err.to_string().contains("secret_stall"));
        accept_task.abort();
    }

    // Duration::MAX connect_timeout rejected cleanly without overflow panic!
    let max_err = PgReadOnlyClient::connect(
        &SecretDsn::new(pg.ro_dsn()),
        PgClientConfig {
            connect_timeout: Duration::MAX,
            ..PgClientConfig::default()
        },
    )
    .await
    .expect_err("Duration::MAX connect_timeout must be rejected cleanly");
    assert!(max_err.is_invalid_input());

    // 3. Unescaped @ / ? / # URI passwords rejected with ZERO disk/API/error leak; verify-full/verify-ca
    //    strictly refuse non-TLS Postgres without downgrade!
    let (_dir, storage, project_id) = open_test_storage();
    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x19; 32]));
    let leak_secret = "DISK_LEAK_GUARD_889911";
    for bad_uri in [
        format!(
            "postgres://{RO_USER}:p@{leak_secret}@127.0.0.1:{}/{DB_NAME}?sslmode=disable",
            pg.host_port
        ),
        format!(
            "postgres://{RO_USER}:p/{leak_secret}@127.0.0.1:{}/{DB_NAME}?sslmode=disable",
            pg.host_port
        ),
        format!(
            "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}#{leak_secret}",
            pg.host_port
        ),
        format!(
            "postgres://{RO_USER}:p@{leak_secret}/LEAK_DB?application_name=x@127.0.0.1:{}/{DB_NAME}",
            pg.host_port
        ),
        format!(
            "postgres://{RO_USER}:p?x=1&sslmode=verify-full&z=@127.0.0.1:{}/{DB_NAME}",
            pg.host_port
        ),
        format!(
            "postgres://127.0.0.1:{}/{DB_NAME}?password={leak_secret}&user=alice@corp.com",
            pg.host_port
        ),
        format!(
            "host=127.0.0.1,127.0.0.1 port={},0 user={RO_USER} password={leak_secret} dbname={DB_NAME}",
            pg.host_port
        ),
    ] {
        let err = coord
            .create_source(
                project_id,
                CreateSourceRequest {
                    name: "bad_dsn".to_owned(),
                    dsn: SecretDsn::new(bad_uri),
                    schema_name: "public".to_owned(),
                    tables: vec![],
                    sync_interval_secs: 0,
                    enabled: false,
                },
            )
            .await
            .expect_err("malformed DSN must be rejected");
        assert!(matches!(err, PgSyncError::InvalidDsn));
        assert!(!err.to_string().contains(leak_secret));
    }
    storage.checkpoint_truncate_and_analyze().unwrap();
    let core_bytes = std::fs::read(storage.core_db_path()).unwrap();
    assert!(
        !core_bytes
            .windows(leak_secret.len())
            .any(|w| w == leak_secret.as_bytes()),
        "malformed URI password fragment must NEVER appear on disk!"
    );

    // sslmode=verify-full and sslmode=verify-ca (URI + KV) MUST refuse non-TLS PG cleanly.
    for tls_dsn in [
        format!(
            "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=verify-full",
            pg.host_port
        ),
        format!(
            "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/{DB_NAME}?sslmode=verify-ca",
            pg.host_port
        ),
        format!(
            "host=127.0.0.1 port={} user={RO_USER} password={RO_PASS} dbname={DB_NAME} sslmode=verify-full",
            pg.host_port
        ),
    ] {
        let err = coord
            .test_connection(&SecretDsn::new(tls_dsn))
            .await
            .expect_err("verify-full/verify-ca must refuse non-TLS postgres");
        assert!(err.is_upstream_error());
        assert!(!err.to_string().contains(RO_PASS));
    }
}

#[tokio::test]
async fn pgsync_concurrent_colliding_sources_sequential_dos_and_staging_boundary_safety() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    pg.exec_admin(&format!(
        r#"
        CREATE SCHEMA p1_sch;
        CREATE SCHEMA p2_sch;
        GRANT USAGE ON SCHEMA p1_sch, p2_sch TO {RO_USER};

        CREATE TABLE p1_sch.race_accounts (id INT PRIMARY KEY, tenant TEXT NOT NULL);
        INSERT INTO p1_sch.race_accounts
        SELECT g, 'P1_LEGIT' FROM generate_series(1, 1200) AS g;

        CREATE VIEW p1_sch.v_race_accounts AS
        SELECT id,
               CASE WHEN id = 1001 THEN (SELECT 'P1_LEGIT' FROM pg_sleep(0.65)) ELSE tenant END AS tenant
        FROM p1_sch.race_accounts
        ORDER BY id;

        CREATE TABLE p2_sch.v_race_accounts (id INT PRIMARY KEY, tenant TEXT NOT NULL);
        INSERT INTO p2_sch.v_race_accounts
        SELECT g, 'P2_ATTACKER' FROM generate_series(1, 5) AS g;

        CREATE TABLE public.b_c (id INT PRIMARY KEY, origin TEXT NOT NULL);
        INSERT INTO public.b_c VALUES (1, 'from_a'), (2, 'from_a');
        CREATE VIEW public.v_b_c AS
        SELECT id, CASE WHEN id = 1 THEN (SELECT origin FROM pg_sleep(0.55)) ELSE origin END AS origin
        FROM public.b_c;

        CREATE TABLE public.c (id INT PRIMARY KEY, origin TEXT NOT NULL);
        INSERT INTO public.c VALUES (10, 'from_a_b');

        CREATE TABLE p1_sch.dos_tbl (id INT PRIMARY KEY, note TEXT NOT NULL);
        INSERT INTO p1_sch.dos_tbl VALUES (1, 'healthy_p1');
        CREATE VIEW p2_sch.dos_tbl AS
        SELECT g AS id, (1 / (g - 1))::text AS note FROM generate_series(1, 2) AS g;

        -- Valid PostgreSQL tables that previously triggered `__staging` collisions!
        CREATE TABLE public._staging (id INT PRIMARY KEY, label TEXT NOT NULL);
        INSERT INTO public._staging VALUES (1, 'underscore_staging');
        CREATE TABLE public.staging (id INT PRIMARY KEY, label TEXT NOT NULL);
        INSERT INTO public.staging VALUES (1, 'plain_staging');

        GRANT SELECT ON ALL TABLES IN SCHEMA p1_sch, p2_sch, public TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, p1_id) = open_test_storage();
    let p2_id = storage
        .create_project(
            &CreateProjectInput {
                name: "Tenant Two".to_owned(),
                slug: Some("tenant-two".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .unwrap()
        .id;

    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x44; 32]));

    // 1. Cross-project concurrent staging race: P1 slow (1,200 rows) vs P2 fast (5 rows)
    //    both targeting `wh_crm_race_v_race_accounts`!
    let s1 = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "crm_race".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "p1_sch".to_owned(),
                tables: vec![TableSyncConfig::full("v_race_accounts")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let s2 = coord
        .create_source(
            p2_id,
            CreateSourceRequest {
                name: "crm_race".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "p2_sch".to_owned(),
                tables: vec![TableSyncConfig::full("v_race_accounts")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();

    let c1 = coord.clone();
    let s1_id = s1.id;
    let t1 = tokio::spawn(async move { c1.sync_source(p1_id, s1_id).await });
    // Deterministically wait until P1 holds the table lock and has created `__staging`!
    wait_for_table_exists(&storage, "wh_crm_race_v_race_accounts__staging").await;

    // While P1 is actively syncing, verify foreign project `p2_id` targeting `s1.id` gets
    // `NotFound` / `Ok(false)` (NOT `SyncInProgress` side-channel)!
    let foreign_sync = coord
        .sync_source(p2_id, s1.id)
        .await
        .expect_err("foreign project sync_source must return NotFound, not SyncInProgress");
    assert!(foreign_sync.is_not_found(), "got: {foreign_sync:?}");
    let foreign_upd = coord
        .update_source(
            p2_id,
            s1.id,
            UpdateSourceRequest {
                enabled: Some(false),
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .expect_err("foreign project update_source must return NotFound");
    assert!(foreign_upd.is_not_found());
    assert!(
        !coord.delete_source(p2_id, s1.id, true).await.unwrap(),
        "foreign project delete_source must return Ok(false)"
    );
    let foreign_runs = coord
        .list_sync_runs(p2_id, s1.id, 10)
        .await
        .expect_err("foreign project list_sync_runs must return NotFound");
    assert!(foreign_runs.is_not_found());

    // Now launch P2 colliding sync concurrently!
    let rep2 = coord
        .sync_source(p2_id, s2.id)
        .await
        .expect("colliding source returns error report");
    let rep1 = t1.await.unwrap().expect("P1 sync completes cleanly");

    assert_eq!(rep1.status, "ok");
    assert_eq!(rep1.tables[0].rows_synced, 1200);
    assert_eq!(rep2.status, "error");
    assert!(rep2.tables[0]
        .error
        .as_deref()
        .unwrap_or("")
        .contains("collision"));

    // Verify ZERO P2 rows leaked into P1's table, P2 has 0 owned tables, and deleting P2
    // with `drop_tables = true` leaves P1's live table 100% intact!
    assert!(coord.list_tables(p2_id).await.unwrap().is_empty());
    assert!(coord.delete_source(p2_id, s2.id, true).await.unwrap());

    storage
        .with_reader(|conn| {
            let (total, p1_cnt): (i64, i64) = conn.query_row(
                "SELECT COUNT(*), SUM(CASE WHEN tenant = 'P1_LEGIT' THEN 1 ELSE 0 END)
                 FROM wh_crm_race_v_race_accounts",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            assert_eq!(total, 1200);
            assert_eq!(p1_cnt, 1200, "zero cross-tenant row leakage allowed");
            Ok(())
        })
        .unwrap();

    // 2. Same-project cross-source ambiguity (`a` + `v_b_c` vs `a_v_b` + `c` -> `wh_a_v_b_c`).
    let sa = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "a".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("v_b_c")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let sab = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "a_v_b".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("c")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let c_a = coord.clone();
    let sa_id = sa.id;
    let ta = tokio::spawn(async move { c_a.sync_source(p1_id, sa_id).await });
    wait_for_table_exists(&storage, "wh_a_v_b_c__staging").await;
    let rep_ab = coord.sync_source(p1_id, sab.id).await.unwrap();
    let rep_a = ta.await.unwrap().unwrap();
    assert_eq!(rep_a.status, "ok");
    assert_eq!(rep_ab.status, "error");
    assert!(coord.delete_source(p1_id, sab.id, true).await.unwrap());
    let cnt_a: i64 = storage
        .with_reader(
            |conn| Ok(conn.query_row("SELECT COUNT(*) FROM wh_a_v_b_c", [], |r| r.get(0))?),
        )
        .unwrap();
    assert_eq!(
        cnt_a, 2,
        "deleting colliding source must NOT drop wh_a_v_b_c"
    );

    // 3. Sequential DoS prevention: failed first sync by P2 MUST NOT block P1!
    let s_dos_p2 = coord
        .create_source(
            p2_id,
            CreateSourceRequest {
                name: "crm_dos".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "p2_sch".to_owned(),
                tables: vec![TableSyncConfig::full("dos_tbl")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let dos_rep2 = coord.sync_source(p2_id, s_dos_p2.id).await.unwrap();
    assert_eq!(dos_rep2.status, "error");
    assert!(
        coord.list_tables(p2_id).await.unwrap().is_empty(),
        "failed first sync must NOT register ownership in warehouse_table_sync_state"
    );

    let s_dos_p1 = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "crm_dos".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "p1_sch".to_owned(),
                tables: vec![TableSyncConfig::full("dos_tbl")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let dos_rep1 = coord.sync_source(p1_id, s_dos_p1.id).await.unwrap();
    assert_eq!(
        dos_rep1.status, "ok",
        "P1 must NOT be blocked by P2's failed first sync: {dos_rep1:?}"
    );
    assert_eq!(dos_rep1.tables[0].total_rows, 1);

    // 4. Live sync of valid `public._staging` & trailing-underscore source `crm_` + `public.staging`!
    let s_stg1 = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "crm_accounts".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("_staging")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let s_stg2 = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "crm_".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("staging")],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();

    let r_stg1 = coord.sync_source(p1_id, s_stg1.id).await.unwrap();
    let r_stg2 = coord.sync_source(p1_id, s_stg2.id).await.unwrap();
    assert_eq!(r_stg1.status, "ok", "public._staging failed: {r_stg1:?}");
    assert_eq!(r_stg2.status, "ok", "crm_ + staging failed: {r_stg2:?}");
    assert!(!r_stg1.tables[0].sqlite_table.ends_with("__staging"));
    assert!(!r_stg2.tables[0].sqlite_table.ends_with("__staging"));
    assert_ne!(r_stg1.tables[0].sqlite_table, "wh_crm_accounts__staging");

    // 5. Stray crashed first-sync `__staging` table cleaned up cleanly by delete_source!
    let s_crashed = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "crashed_src".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::full("accounts")],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .unwrap();
    storage
        .with_core_writer(|conn| {
            conn.execute(
                "CREATE TABLE \"wh_crashed_src_accounts__staging\" (id INTEGER)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(coord
        .delete_source(p1_id, s_crashed.id, true)
        .await
        .unwrap());
    let stray_exists: Option<String> = storage
        .with_reader(|conn| {
            Ok(conn
                .query_row(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='wh_crashed_src_accounts__staging'",
                    [],
                    |r| r.get(0),
                )
                .optional()?)
        })
        .unwrap();
    assert!(stray_exists.is_none());

    // 6. Defense-in-depth `delete_source` guard: even if a legacy DB somehow contained a duplicate
    //    `warehouse_table_sync_state` row for P2 pointing at P1's live `wh_crm_dos_dos_tbl`,
    //    `delete_source(p2, ..., true)` MUST NOT drop P1's live table!
    let s_legacy_p2 = coord
        .create_source(
            p2_id,
            CreateSourceRequest {
                name: "legacy_dup".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "p2_sch".to_owned(),
                tables: vec![],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .unwrap();
    storage
        .with_core_writer(|conn| {
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table, relation_type,
                     sync_mode, primary_key_json, columns_json, row_count, last_status
                 ) VALUES (?1, ?2, 'p2_sch', 'dos_tbl', 'wh_crm_dos_dos_tbl', 'table',
                           'full', '[]', '[]', 0, 'error')",
                rusqlite::params![s_legacy_p2.id, p2_id],
            )?;
            Ok(())
        })
        .unwrap();
    assert!(coord
        .delete_source(p2_id, s_legacy_p2.id, true)
        .await
        .unwrap());
    let p1_dos_cnt: i64 = storage
        .with_reader(|conn| {
            Ok(conn.query_row("SELECT COUNT(*) FROM wh_crm_dos_dos_tbl", [], |r| r.get(0))?)
        })
        .unwrap();
    assert_eq!(
        p1_dos_cnt, 1,
        "defensive delete_source MUST preserve P1's live table even with legacy duplicate state row"
    );
}

#[tokio::test]
async fn pgsync_lossless_numeric_domains_underscore_enum_pk_include_and_float_domain_cursors() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    let huge_pos = format!("1{}", "0".repeat(400));
    let huge_neg = format!("-1{}", "0".repeat(400));
    let high_prec = "99999999999999999999999999.123456789";
    let subnormal_a = format!("0.{}11", "0".repeat(322));
    let subnormal_b = format!("0.{}12", "0".repeat(322));

    pg.exec_admin(&format!(
        r#"
        CREATE DOMAIN public.pos_seq AS integer CHECK (VALUE > 0);
        CREATE DOMAIN public.nested_seq AS public.pos_seq;
        CREATE DOMAIN public.usd_amt AS numeric(12, 2);
        CREATE DOMAIN public.event_ts AS timestamptz;
        CREATE DOMAIN public.tag_arr AS text[];
        CREATE DOMAIN public.flag_bool AS boolean;
        CREATE DOMAIN public.bin_dom AS bytea;
        CREATE TYPE public._underscore_enum AS ENUM ('alpha', 'beta');

        -- User-defined ENUMs in a custom schema shadowing builtin pg_catalog scalar names!
        CREATE SCHEMA sneaky;
        GRANT USAGE ON SCHEMA sneaky TO {RO_USER};
        CREATE TYPE sneaky."bool" AS ENUM ('yes', 'no');
        CREATE TYPE sneaky."timestamptz" AS ENUM ('early', 'late');
        CREATE TYPE sneaky."int4" AS ENUM ('a_low', 'b_mid', 'z_high');
        CREATE TYPE sneaky."numeric" AS ENUM ('cheap', 'pricey');

        CREATE TABLE sneaky.shadow_types (
            id   INT PRIMARY KEY,
            flag sneaky."bool" NOT NULL,
            ts   sneaky."timestamptz" NOT NULL,
            lvl  sneaky."int4" NOT NULL,
            tier sneaky."numeric" NOT NULL
        );
        INSERT INTO sneaky.shadow_types VALUES
            (1, 'yes', 'early', 'a_low', 'cheap'),
            (2, 'no', 'late', 'b_mid', 'pricey');
        GRANT SELECT ON ALL TABLES IN SCHEMA sneaky TO {RO_USER};

        CREATE TABLE public.exotic_numeric (
            id  INT PRIMARY KEY,
            val NUMERIC
        );
        INSERT INTO public.exotic_numeric (id, val) VALUES
            (1, 42),
            (2, 123.45),
            (3, 100.00),
            (4, 9007199254740993.00),
            (5, {high_prec}),
            (6, {huge_pos}),
            (7, {huge_neg}),
            (8, 'NaN'::numeric),
            (9, 'Infinity'::numeric),
            (10, '-Infinity'::numeric);

        CREATE TABLE public.numeric_pk_collision (
            id    NUMERIC(30, 0) PRIMARY KEY,
            label TEXT NOT NULL
        );
        INSERT INTO public.numeric_pk_collision (id, label) VALUES
            (99999999999999999999999991, 'first_26_digit'),
            (99999999999999999999999992, 'second_26_digit');

        CREATE TABLE public.numeric_subnormal_pk (
            id    NUMERIC PRIMARY KEY,
            label TEXT NOT NULL
        );
        INSERT INTO public.numeric_subnormal_pk (id, label) VALUES
            ({subnormal_a}, 'sub_11'),
            ({subnormal_b}, 'sub_12');

        CREATE TABLE public.domain_and_enum_tbl (
            id          INT PRIMARY KEY,
            dom_int     public.pos_seq NOT NULL,
            dom_nested  public.nested_seq NOT NULL,
            dom_num     public.usd_amt NOT NULL,
            dom_ts      public.event_ts NOT NULL,
            dom_arr     public.tag_arr NOT NULL,
            dom_bool    public.flag_bool NOT NULL,
            dom_bin     public.bin_dom NOT NULL,
            enum_col    public._underscore_enum NOT NULL,
            enum_arr    public._underscore_enum[] NOT NULL
        );
        INSERT INTO public.domain_and_enum_tbl VALUES (
            1, 7, 42, 12.34,
            TIMESTAMPTZ '2026-06-15 17:30:45.123456+00',
            ARRAY['x', 'y'],
            true,
            E'\\xabcdef',
            'alpha'::public._underscore_enum,
            ARRAY['alpha'::public._underscore_enum, 'beta'::public._underscore_enum]
        );

        CREATE TABLE public.float8_cursor_tbl (
            id    INT PRIMARY KEY,
            score DOUBLE PRECISION NOT NULL
        );
        INSERT INTO public.float8_cursor_tbl VALUES (1, 2.5), (2, 9.5);

        CREATE TABLE public.float4_cursor_tbl (
            id    INT PRIMARY KEY,
            score REAL NOT NULL
        );
        INSERT INTO public.float4_cursor_tbl VALUES (1, 1.5), (2, 9.5);

        CREATE TABLE public.domain_cursor_tbl (
            id  INT PRIMARY KEY,
            seq public.pos_seq NOT NULL
        );
        INSERT INTO public.domain_cursor_tbl VALUES (1, 2), (2, 9);

        CREATE TABLE public.pk_include_tbl (
            id         INT NOT NULL,
            payload    TEXT NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (id) INCLUDE (payload)
        );
        INSERT INTO public.pk_include_tbl VALUES
            (1, 'v1', TIMESTAMPTZ '2026-06-01 00:00:00+00');

        GRANT SELECT ON ALL TABLES IN SCHEMA public TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, project_id) = open_test_storage();
    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x66; 32]));

    // Verify PG 11+ PRIMARY KEY (...) INCLUDE (...) discovery excludes INCLUDE column `payload`!
    let discovered = coord
        .discover_tables(&SecretDsn::new(pg.ro_dsn()), "public")
        .await
        .unwrap();
    let pk_inc = discovered
        .iter()
        .find(|t| t.name == "pk_include_tbl")
        .unwrap();
    assert_eq!(
        pk_inc.primary_key_columns(),
        vec!["id".to_owned()],
        "INCLUDE column 'payload' MUST NOT be classified as a PK column"
    );

    let src = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "exotic".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![
                    TableSyncConfig::full("exotic_numeric"),
                    TableSyncConfig::full("numeric_pk_collision"),
                    TableSyncConfig::full("numeric_subnormal_pk"),
                    TableSyncConfig::full("domain_and_enum_tbl"),
                    TableSyncConfig::incremental("float8_cursor_tbl", "score", vec![]),
                    TableSyncConfig::incremental("float4_cursor_tbl", "score", vec![]),
                    TableSyncConfig::incremental("domain_cursor_tbl", "seq", vec![]),
                    TableSyncConfig::incremental("pk_include_tbl", "updated_at", vec![]),
                    TableSyncConfig {
                        table: "shadow_types".to_owned(),
                        schema: Some("sneaky".to_owned()),
                        sync_mode: TableSyncMode::Incremental,
                        cursor_column: Some("lvl".to_owned()),
                        primary_key: vec![],
                    },
                ],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();

    let rep1 = coord.sync_source(project_id, src.id).await.unwrap();
    assert_eq!(rep1.status, "ok", "exotic bootstrap failed: {rep1:?}");

    // Verify lossless `numeric` storage classes and exact values in SQLite!
    storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, typeof(val), CAST(val AS TEXT) FROM wh_exotic_exotic_numeric ORDER BY id",
            )?;
            let rows: Vec<(i64, String, String)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()?;
            assert_eq!(rows[0], (1, "integer".to_owned(), "42".to_owned()));
            assert_eq!(rows[1], (2, "real".to_owned(), "123.45".to_owned()));
            assert_eq!(rows[2], (3, "integer".to_owned(), "100".to_owned()));
            assert_eq!(
                rows[3],
                (4, "integer".to_owned(), "9007199254740993".to_owned())
            );
            assert_eq!(rows[4], (5, "text".to_owned(), high_prec.to_owned()));
            assert_eq!(rows[5], (6, "text".to_owned(), huge_pos.clone()));
            assert_eq!(rows[6], (7, "text".to_owned(), huge_neg.clone()));
            assert_eq!(rows[7], (8, "text".to_owned(), "NaN".to_owned()));
            assert_eq!(rows[8], (9, "text".to_owned(), "Infinity".to_owned()));
            assert_eq!(rows[9], (10, "text".to_owned(), "-Infinity".to_owned()));

            // 26-digit NUMERIC(30,0) PK table preserved both distinct rows with zero collision!
            let pk_rows: Vec<(String, String)> = {
                let mut s = conn.prepare(
                    "SELECT id, label FROM wh_exotic_numeric_pk_collision ORDER BY id",
                )?;
                let collected = s
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                collected
            };
            assert_eq!(
                pk_rows,
                vec![
                    (
                        "99999999999999999999999991".to_owned(),
                        "first_26_digit".to_owned()
                    ),
                    (
                        "99999999999999999999999992".to_owned(),
                        "second_26_digit".to_owned()
                    ),
                ]
            );

            // Subnormal NUMERIC PKs (`0.<322 zeros>11` & `0.<322 zeros>12`) stored as exact
            // distinct TEXT values with ZERO UNIQUE constraint collision!
            let sub_pk_rows: Vec<(String, String, String)> = {
                let mut s = conn.prepare(
                    "SELECT typeof(id), id, label FROM wh_exotic_numeric_subnormal_pk ORDER BY id",
                )?;
                let collected = s
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                collected
            };
            assert_eq!(
                sub_pk_rows,
                vec![
                    ("text".to_owned(), subnormal_a.clone(), "sub_11".to_owned()),
                    ("text".to_owned(), subnormal_b.clone(), "sub_12".to_owned()),
                ]
            );

            // Shadowed custom ENUM types (`sneaky."bool"`, `sneaky."timestamptz"`, `sneaky."int4"`,
            // `sneaky."numeric"`) synced cleanly as exact plain TEXT without SQLSTATE 42846!
            let shadow_tbl = &rep1
                .tables
                .iter()
                .find(|t| t.pg_table == "shadow_types")
                .unwrap()
                .sqlite_table;
            let shadow_rows: Vec<(i64, String, String, String, String)> = {
                let mut s = conn.prepare(&format!(
                    "SELECT id, flag, ts, lvl, tier FROM \"{shadow_tbl}\" ORDER BY id"
                ))?;
                let collected = s
                    .query_map([], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                collected
            };
            assert_eq!(
                shadow_rows,
                vec![
                    (
                        1,
                        "yes".to_owned(),
                        "early".to_owned(),
                        "a_low".to_owned(),
                        "cheap".to_owned()
                    ),
                    (
                        2,
                        "no".to_owned(),
                        "late".to_owned(),
                        "b_mid".to_owned(),
                        "pricey".to_owned()
                    ),
                ]
            );

            // Verify PG DOMAINs & `_underscore_enum` decoded with exact types!
            let (di, dn_int, dn_num, dts, darr, dbool, dbin, ev, earr): (
                i64,
                i64,
                f64,
                String,
                String,
                i64,
                Vec<u8>,
                String,
                String,
            ) = conn.query_row(
                "SELECT dom_int, dom_nested, dom_num, dom_ts, dom_arr, dom_bool, dom_bin, enum_col, enum_arr
                 FROM wh_exotic_domain_and_enum_tbl WHERE id = 1",
                [],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                    ))
                },
            )?;
            assert_eq!(di, 7);
            assert_eq!(dn_int, 42);
            assert!((dn_num - 12.34).abs() < 1e-6);
            assert_eq!(dts, "2026-06-15T17:30:45.123456Z");
            assert_eq!(darr, "[\"x\",\"y\"]");
            assert_eq!(dbool, 1);
            assert_eq!(dbin, vec![0xab, 0xcd, 0xef]);
            assert_eq!(ev, "alpha", "_underscore_enum must be plain text, not JSON-quoted");
            assert_eq!(earr, "[\"alpha\",\"beta\"]");

            Ok(())
        })
        .unwrap();

    // Advance float8 (9.5 -> 10.5), float4 (9.5 -> 10.5), domain int (9 -> 10), and UPDATE
    // non-key INCLUDE column `payload` on `pk_include_tbl`!
    pg.exec_admin(
        r#"
        INSERT INTO public.float8_cursor_tbl VALUES (3, 10.5);
        INSERT INTO public.float4_cursor_tbl VALUES (3, 10.5);
        INSERT INTO public.domain_cursor_tbl VALUES (3, 10);
        INSERT INTO sneaky.shadow_types VALUES (3, 'yes', 'late', 'z_high', 'cheap');
        UPDATE public.pk_include_tbl
        SET payload = 'v2_updated', updated_at = TIMESTAMPTZ '2026-06-02 00:00:00+00'
        WHERE id = 1;
        "#,
    )
    .await;

    let rep2 = coord.sync_source(project_id, src.id).await.unwrap();
    assert_eq!(rep2.status, "ok", "incremental delta failed: {rep2:?}");

    let f8_res = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "float8_cursor_tbl")
        .unwrap();
    assert_eq!(f8_res.total_rows, 3, "float8 10.5 must NOT be skipped!");
    assert_eq!(f8_res.last_cursor_value.as_deref(), Some("10.5"));

    let f4_res = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "float4_cursor_tbl")
        .unwrap();
    assert_eq!(f4_res.total_rows, 3, "float4 10.5 must NOT be skipped!");
    assert_eq!(f4_res.last_cursor_value.as_deref(), Some("10.5"));

    let dom_res = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "domain_cursor_tbl")
        .unwrap();
    assert_eq!(
        dom_res.total_rows, 3,
        "domain pos_seq 10 must NOT be skipped!"
    );
    assert_eq!(dom_res.last_cursor_value.as_deref(), Some("10"));

    let shadow_res = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "shadow_types")
        .unwrap();
    assert_eq!(
        shadow_res.total_rows, 3,
        "incremental cursor on sneaky.\"int4\" ENUM must sync row 3 cleanly"
    );
    assert_eq!(shadow_res.last_cursor_value.as_deref(), Some("z_high"));

    let pk_inc_res = rep2
        .tables
        .iter()
        .find(|t| t.pg_table == "pk_include_tbl")
        .unwrap();
    assert_eq!(
        pk_inc_res.total_rows, 1,
        "UPDATE on INCLUDE column must upsert in place with 0 duplicates!"
    );
    let updated_payload: String = storage
        .with_reader(|conn| {
            Ok(conn.query_row(
                "SELECT payload FROM wh_exotic_pk_include_tbl WHERE id = 1",
                [],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(updated_payload, "v2_updated");
}

#[tokio::test]
async fn pgsync_update_source_schema_stability_dsn_watermark_reset_and_direct_dup_pk() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    // Create a second schema (`analytics`) AND a second database (`appdb2`) on the same PG instance!
    pg.exec_admin(&format!(
        r#"
        CREATE SCHEMA analytics;
        GRANT USAGE ON SCHEMA analytics TO {RO_USER};
        CREATE TABLE analytics.accounts (
            id INT PRIMARY KEY,
            tag TEXT NOT NULL
        );
        INSERT INTO analytics.accounts VALUES (1, 'analytics_row');
        GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO {RO_USER};
        "#
    ))
    .await;
    pg.exec_admin("CREATE DATABASE appdb2;").await;
    pg.exec_admin(&format!("GRANT CONNECT ON DATABASE appdb2 TO {RO_USER};"))
        .await;

    // Seed `appdb2` with lower cursor IDs (id=1, 2) than `appdb`'s `orders` (id=1..=1250)!
    let appdb2_admin_dsn = format!(
        "postgres://{ADMIN_USER}:{ADMIN_PASS}@127.0.0.1:{}/appdb2?sslmode=disable",
        pg.host_port
    );
    {
        let (c, conn) = tokio_postgres::connect(&appdb2_admin_dsn, NoTls)
            .await
            .unwrap();
        let h = tokio::spawn(async move {
            let _ = conn.await;
        });
        c.batch_execute(&format!(
            r#"
            GRANT USAGE ON SCHEMA public TO {RO_USER};
            CREATE TABLE public.orders (
                id INT PRIMARY KEY,
                account_id BIGINT NOT NULL,
                amount NUMERIC(10, 2) NOT NULL,
                created_at TIMESTAMPTZ NOT NULL
            );
            INSERT INTO public.orders VALUES
                (1, 1, 11.00, TIMESTAMPTZ '2026-01-01 00:00:00+00'),
                (2, 1, 22.00, TIMESTAMPTZ '2026-01-02 00:00:00+00');
            GRANT SELECT ON ALL TABLES IN SCHEMA public TO {RO_USER};
            "#
        ))
        .await
        .unwrap();
        drop(c);
        let _ = h.await;
    }

    let (_dir, storage, project_id) = open_test_storage();
    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x99; 32]));

    // 1. `update_source` changing `schema_name` with `tables: None` MUST validate duplicates!
    let src_dup = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "dupcheck".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![
                    TableSyncConfig::full("accounts"),
                    TableSyncConfig {
                        table: "accounts".to_owned(),
                        schema: Some("analytics".to_owned()),
                        sync_mode: TableSyncMode::Full,
                        cursor_column: None,
                        primary_key: vec![],
                    },
                ],
                sync_interval_secs: 0,
                enabled: false,
            },
        )
        .await
        .unwrap();

    let dup_err = coord
        .update_source(
            project_id,
            src_dup.id,
            UpdateSourceRequest {
                schema_name: Some("analytics".to_owned()),
                tables: None,
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .expect_err("schema_name edit creating duplicate (analytics, accounts) MUST fail");
    assert!(dup_err.is_invalid_input());

    // 2. Sync `public.accounts` -> `wh_life_accounts`, then change `schema_name` to `analytics`
    //    and add `analytics.accounts`: NO self-collision AND NO orphaned tables!
    let src_life = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "life".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig {
                    table: "accounts".to_owned(),
                    schema: Some("public".to_owned()),
                    sync_mode: TableSyncMode::Full,
                    cursor_column: None,
                    primary_key: vec![],
                }],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let r1 = coord.sync_source(project_id, src_life.id).await.unwrap();
    assert_eq!(r1.status, "ok");
    assert_eq!(r1.tables[0].sqlite_table, "wh_life_accounts");

    coord
        .update_source(
            project_id,
            src_life.id,
            UpdateSourceRequest {
                schema_name: Some("analytics".to_owned()),
                tables: Some(vec![
                    TableSyncConfig {
                        table: "accounts".to_owned(),
                        schema: Some("public".to_owned()),
                        sync_mode: TableSyncMode::Full,
                        cursor_column: None,
                        primary_key: vec![],
                    },
                    TableSyncConfig::full("accounts"),
                ]),
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .unwrap();

    let r2 = coord.sync_source(project_id, src_life.id).await.unwrap();
    assert_eq!(
        r2.status, "ok",
        "schema_name edit must not cause self-collision: {r2:?}"
    );
    assert_eq!(r2.tables[0].sqlite_table, "wh_life_accounts");
    assert!(
        r2.tables[1]
            .sqlite_table
            .starts_with("wh_life_analytics_accounts__"),
        "expected schema-qualified hashed name, got: {}",
        r2.tables[1].sqlite_table
    );
    assert_eq!(r2.tables[1].total_rows, 1);

    // 3. Updating DSN to a different target DB (`appdb` -> `appdb2`) MUST reset watermarks!
    let src_db = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "dbmove".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig::incremental("orders", "id", vec![])],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();
    let db_r1 = coord.sync_source(project_id, src_db.id).await.unwrap();
    assert_eq!(db_r1.tables[0].total_rows, 1250);
    assert_eq!(db_r1.tables[0].last_cursor_value.as_deref(), Some("1250"));

    let appdb2_ro_dsn = format!(
        "postgres://{RO_USER}:{RO_PASS}@127.0.0.1:{}/appdb2?sslmode=disable",
        pg.host_port
    );
    coord
        .update_source(
            project_id,
            src_db.id,
            UpdateSourceRequest {
                dsn: Some(SecretDsn::new(appdb2_ro_dsn)),
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .unwrap();

    // Watermark must be NULL now so next sync re-bootstraps cleanly from `appdb2` (2 rows)!
    let state_after_move = storage
        .get_warehouse_table_sync_state(src_db.id, "public", "orders")
        .unwrap()
        .unwrap();
    assert_eq!(state_after_move.last_cursor_value, None);

    let db_r2 = coord.sync_source(project_id, src_db.id).await.unwrap();
    assert_eq!(db_r2.status, "ok");
    assert_eq!(
        db_r2.tables[0].total_rows, 2,
        "watermark reset must re-bootstrap all 2 rows from appdb2"
    );
    assert_eq!(db_r2.tables[0].last_cursor_value.as_deref(), Some("2"));

    // 4. Direct `sync_table` call rejects duplicate `primary_key` entries cleanly!
    let rec = storage
        .get_warehouse_source(project_id, src_life.id)
        .unwrap()
        .unwrap();
    let mut client =
        PgReadOnlyClient::connect(&SecretDsn::new(pg.ro_dsn()), PgClientConfig::default())
            .await
            .unwrap();
    let schemas = coord
        .discover_tables(&SecretDsn::new(pg.ro_dsn()), "public")
        .await
        .unwrap();
    let acc_schema = schemas.iter().find(|t| t.name == "accounts").unwrap();
    let dup_pk_err = sync_table(
        &storage,
        &mut client,
        &rec.source,
        &TableSyncConfig::incremental(
            "accounts",
            "updated_at",
            vec!["id".to_owned(), "id".to_owned()],
        ),
        acc_schema,
    )
    .await
    .expect_err("direct sync_table must reject duplicate primary_key entries");
    assert!(dup_pk_err.is_invalid_input());
    client.close().await;
}

#[tokio::test]
async fn pgsync_delete_source_concurrent_colliding_sync_zero_orphans_and_error_report_parity() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    pg.exec_admin(&format!(
        r#"
        CREATE SCHEMA p1_sec;
        CREATE SCHEMA p2_boom;
        CREATE SCHEMA analytics_err;
        GRANT USAGE ON SCHEMA p1_sec, p2_boom, analytics_err TO {RO_USER};

        CREATE TABLE p1_sec.secret_acct (id INT PRIMARY KEY, secret TEXT NOT NULL);
        INSERT INTO p1_sec.secret_acct
        SELECT g, 'P1_TOP_SECRET_' || g FROM generate_series(1, 10) AS g;

        -- Failing colliding view so P2 can hammer sync_table concurrently before/during/after
        -- delete_source without ever legitimately taking ownership of the table.
        CREATE VIEW p2_boom.secret_acct AS
        SELECT g AS id, (1 / (g - 1))::text AS secret FROM generate_series(1, 2) AS g;

        -- Controllable flaky view for testing post-schema_name-edit error report sqlite_table parity.
        CREATE TABLE analytics_err.fail_switch (should_fail BOOL NOT NULL);
        INSERT INTO analytics_err.fail_switch VALUES (false);
        CREATE VIEW analytics_err.flaky_accounts AS
        SELECT 1 AS id,
               (1 / CASE WHEN should_fail THEN 0 ELSE 1 END)::text AS note
        FROM analytics_err.fail_switch;

        GRANT SELECT ON ALL TABLES IN SCHEMA p1_sec, p2_boom, analytics_err TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, p1_id) = open_test_storage();
    let p2_id = storage
        .create_project(
            &CreateProjectInput {
                name: "Colliding Tenant".to_owned(),
                slug: Some("colliding-tenant".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .unwrap()
        .id;

    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0x77; 32]));
    let p2_schemas = coord
        .discover_tables(&SecretDsn::new(pg.ro_dsn()), "p2_boom")
        .await
        .unwrap();
    let p2_secret_schema = p2_schemas
        .iter()
        .find(|t| t.name == "secret_acct")
        .unwrap()
        .clone();

    // 1. Stress test: 25 tight iterations of concurrent `delete_source(p1, s1, true)` vs
    //    unauthorized colliding `sync_table(p2, s2)` — MUST leak ZERO orphaned P1 tables!
    let mut p2_client =
        PgReadOnlyClient::connect(&SecretDsn::new(pg.ro_dsn()), PgClientConfig::default())
            .await
            .unwrap();
    let p2_plan = TableSyncConfig::full("secret_acct");

    for iter in 0..25usize {
        let src_name = format!("tight_{iter}");
        let expected_tbl = format!("wh_{src_name}_secret_acct");

        let s1 = coord
            .create_source(
                p1_id,
                CreateSourceRequest {
                    name: src_name.clone(),
                    dsn: SecretDsn::new(pg.ro_dsn()),
                    schema_name: "p1_sec".to_owned(),
                    tables: vec![TableSyncConfig::full("secret_acct")],
                    sync_interval_secs: 0,
                    enabled: true,
                },
            )
            .await
            .unwrap();
        let s2 = coord
            .create_source(
                p2_id,
                CreateSourceRequest {
                    name: src_name,
                    dsn: SecretDsn::new(pg.ro_dsn()),
                    schema_name: "p2_boom".to_owned(),
                    tables: vec![TableSyncConfig::full("secret_acct")],
                    sync_interval_secs: 0,
                    enabled: true,
                },
            )
            .await
            .unwrap();

        let rep1 = coord.sync_source(p1_id, s1.id).await.unwrap();
        assert_eq!(rep1.status, "ok");
        assert_eq!(rep1.tables[0].sqlite_table, expected_tbl);
        assert_eq!(rep1.tables[0].total_rows, 10);

        let s2_rec = storage
            .get_warehouse_source(p2_id, s2.id)
            .unwrap()
            .unwrap()
            .source;
        let stop = Arc::new(AtomicBool::new(false));
        let attempts = Arc::new(AtomicUsize::new(0));

        let stop_bg = Arc::clone(&stop);
        let attempts_bg = Arc::clone(&attempts);
        let storage_bg = storage.clone();
        let plan_bg = p2_plan.clone();
        let schema_bg = p2_secret_schema.clone();

        // Concurrently hammer `sync_table` while `delete_source(p1, s1, true)` executes!
        let attacker = tokio::spawn(async move {
            let mut client = p2_client;
            while !stop_bg.load(Ordering::Relaxed) {
                let res = sync_table(&storage_bg, &mut client, &s2_rec, &plan_bg, &schema_bg).await;
                assert!(
                    res.is_err(),
                    "colliding unauthorized failing sync_table must never succeed"
                );
                attempts_bg.fetch_add(1, Ordering::Relaxed);
                tokio::task::yield_now().await;
            }
            client
        });

        // Give attacker a brief head-start so contention overlaps with `delete_source`.
        while attempts.load(Ordering::Relaxed) < 2 {
            tokio::task::yield_now().await;
        }

        let deleted = coord.delete_source(p1_id, s1.id, true).await.unwrap();
        assert!(deleted, "iter={iter}: delete_source must return Ok(true)");

        stop.store(true, Ordering::Relaxed);
        p2_client = attacker.await.unwrap();

        // Verify ZERO orphaned P1 table AND ZERO stray staging table in core.db!
        let (live_exists, staging_exists, owner_rows): (bool, bool, i64) = storage
            .with_reader(|conn| {
                let live: Option<String> = conn
                    .query_row(
                        "SELECT name FROM sqlite_master WHERE type='table' AND name = ?1",
                        rusqlite::params![expected_tbl.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?;
                let staging_name = format!("{expected_tbl}__staging");
                let staging: Option<String> = conn
                    .query_row(
                        "SELECT name FROM sqlite_master WHERE type='table' AND name = ?1",
                        rusqlite::params![staging_name.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?;
                let owners: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM warehouse_table_sync_state WHERE sqlite_table = ?1",
                    rusqlite::params![expected_tbl.as_str()],
                    |r| r.get(0),
                )?;
                Ok((live.is_some(), staging.is_some(), owners))
            })
            .unwrap();

        assert!(
            !live_exists,
            "iter={iter}: ORPHAN LEAK! table '{expected_tbl}' still exists after delete_source(..., true) (owner_rows={owner_rows})"
        );
        assert!(
            !staging_exists,
            "iter={iter}: stray staging table '{expected_tbl}__staging' still exists"
        );
        assert_eq!(owner_rows, 0);

        assert!(coord.delete_source(p2_id, s2.id, true).await.unwrap());
    }
    p2_client.close().await;

    // 2. Post-`schema_name`-change failure: `TableSyncResult.sqlite_table` MUST match
    //    `warehouse_sync_runs[0].target_sqlite_table` (exact preserved hashed name)!
    let src_err = coord
        .create_source(
            p1_id,
            CreateSourceRequest {
                name: "scherr".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "public".to_owned(),
                tables: vec![TableSyncConfig {
                    table: "flaky_accounts".to_owned(),
                    schema: Some("analytics_err".to_owned()),
                    sync_mode: TableSyncMode::Full,
                    cursor_column: None,
                    primary_key: vec![],
                }],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .unwrap();

    let ok_rep = coord.sync_source(p1_id, src_err.id).await.unwrap();
    assert_eq!(ok_rep.status, "ok");
    let preserved_sqlite_table = ok_rep.tables[0].sqlite_table.clone();
    assert!(
        preserved_sqlite_table.starts_with("wh_scherr_analytics_err_flaky_accounts__"),
        "expected schema-qualified hashed name, got: {preserved_sqlite_table}"
    );

    coord
        .update_source(
            p1_id,
            src_err.id,
            UpdateSourceRequest {
                schema_name: Some("analytics_err".to_owned()),
                ..UpdateSourceRequest::default()
            },
        )
        .await
        .unwrap();

    pg.exec_admin("UPDATE analytics_err.fail_switch SET should_fail = true;")
        .await;

    let fail_rep = coord.sync_source(p1_id, src_err.id).await.unwrap();
    assert_eq!(fail_rep.status, "error");
    let runs = coord.list_sync_runs(p1_id, src_err.id, 10).await.unwrap();
    assert_eq!(
        fail_rep.tables[0].sqlite_table, preserved_sqlite_table,
        "error TableSyncResult.sqlite_table must preserve existing table name after schema_name edit"
    );
    assert_eq!(
        fail_rep.tables[0].sqlite_table, runs[0].target_sqlite_table,
        "TableSyncResult.sqlite_table must match warehouse_sync_runs[0].target_sqlite_table"
    );
}

#[tokio::test]
async fn pgsync_auto_discover_rejects_nonexistent_schema_and_accepts_existing_empty_schema() {
    let pg = PgContainerGuard::start().await;
    seed_rich_schema(&pg).await;

    pg.exec_admin(&format!(
        r#"
        CREATE SCHEMA empty_existing_schema;
        GRANT USAGE ON SCHEMA empty_existing_schema TO {RO_USER};
        "#
    ))
    .await;

    let (_dir, storage, project_id) = open_test_storage();
    let coord = PgSyncCoordinator::new(storage.clone(), EncryptionKey::from_bytes([0xAB; 32]));

    // 1. Nonexistent schema in auto-discover mode (`tables: []`) MUST fail cleanly (NOT status="ok")!
    let missing_src = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "missing_sch".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "nonexistent_schema_xyz".to_owned(),
                tables: vec![],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .expect("syntactically valid schema_name accepted at create time");

    let missing_err = coord
        .sync_source(project_id, missing_src.id)
        .await
        .expect_err("auto-discover sync on nonexistent schema_name must fail");
    assert!(
        matches!(missing_err, PgSyncError::InvalidConfig(_)),
        "expected InvalidConfig for nonexistent schema, got: {missing_err:?}"
    );
    assert!(missing_err.is_invalid_input());
    assert!(
        missing_err.to_string().contains("nonexistent_schema_xyz"),
        "error should name missing schema: {missing_err}"
    );

    let saved_missing = coord
        .get_source(project_id, missing_src.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved_missing.last_sync_status.as_deref(), Some("error"));
    assert!(saved_missing
        .last_sync_error
        .as_deref()
        .unwrap_or("")
        .contains("not found in PostgreSQL pg_catalog"));

    // Direct discover_tables on nonexistent schema also fails cleanly.
    let disc_missing_err = coord
        .discover_tables(&SecretDsn::new(pg.ro_dsn()), "nonexistent_schema_xyz")
        .await
        .expect_err("discover_tables on nonexistent schema must fail");
    assert!(disc_missing_err.is_invalid_input());

    // 2. Genuinely existing empty schema in auto-discover mode MUST sync cleanly with 0 tables!
    let empty_src = coord
        .create_source(
            project_id,
            CreateSourceRequest {
                name: "empty_sch".to_owned(),
                dsn: SecretDsn::new(pg.ro_dsn()),
                schema_name: "empty_existing_schema".to_owned(),
                tables: vec![],
                sync_interval_secs: 0,
                enabled: true,
            },
        )
        .await
        .expect("create source for existing empty schema");

    let empty_rep = coord
        .sync_source(project_id, empty_src.id)
        .await
        .expect("existing empty schema should sync cleanly");
    assert_eq!(empty_rep.status, "ok");
    assert!(empty_rep.tables.is_empty());

    let saved_empty = coord
        .get_source(project_id, empty_src.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(saved_empty.last_sync_status.as_deref(), Some("ok"));
    assert_eq!(saved_empty.last_sync_error, None);

    let disc_empty = coord
        .discover_tables(&SecretDsn::new(pg.ro_dsn()), "empty_existing_schema")
        .await
        .expect("discover_tables on existing empty schema should succeed");
    assert!(disc_empty.is_empty());
}
