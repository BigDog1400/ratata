mod common;

use common::{bootstrap_project_and_keys, TestServer};
use ratata_pgsync::PgClientConfig;
use reqwest::header;
use serde_json::{json, Value};
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::net::TcpListener;
use tokio_postgres::NoTls;
use uuid::Uuid;

const PG_ADMIN_USER: &str = "pgadmin";
const PG_ADMIN_PASS: &str = "admin_pg_pass_999";
const PG_DB_NAME: &str = "appdb";
const PG_RO_USER: &str = "ratata_ro";
const PG_RO_PASS: &str = "ro_ultra_secret_pw_999";

/// RAII Docker container guard for `postgres:16-alpine` using a unique container name
/// (`ratata-server-it-<uuid>`), ephemeral loopback port (`-p 127.0.0.1::5432`), and guaranteed
/// `docker rm -f -v` cleanup even on panic.
struct PgContainerGuard {
    name: String,
    host_port: u16,
}

impl PgContainerGuard {
    async fn start() -> Self {
        let name = format!("ratata-server-it-{}", Uuid::new_v4().simple());
        let output = Command::new("docker")
            .args([
                "run",
                "-d",
                "--name",
                &name,
                "-p",
                "127.0.0.1::5432",
                "-e",
                &format!("POSTGRES_USER={PG_ADMIN_USER}"),
                "-e",
                &format!("POSTGRES_PASSWORD={PG_ADMIN_PASS}"),
                "-e",
                &format!("POSTGRES_DB={PG_DB_NAME}"),
                "postgres:16-alpine",
            ])
            .output()
            .expect("spawn docker run postgres:16-alpine");
        assert!(
            output.status.success(),
            "docker run failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let mut guard = Self { name, host_port: 0 };

        let port_out = Command::new("docker")
            .args(["port", &guard.name, "5432/tcp"])
            .output()
            .expect("docker port");
        assert!(
            port_out.status.success(),
            "docker port failed: {}",
            String::from_utf8_lossy(&port_out.stderr)
        );
        let port_str = String::from_utf8_lossy(&port_out.stdout);
        guard.host_port = port_str
            .lines()
            .next()
            .and_then(|line| line.trim().rsplit(':').next())
            .and_then(|p| p.parse().ok())
            .unwrap_or_else(|| panic!("failed to parse docker port output: {port_str}"));

        guard.wait_ready().await;
        guard
    }

    fn admin_dsn(&self) -> String {
        format!(
            "postgres://{PG_ADMIN_USER}:{PG_ADMIN_PASS}@127.0.0.1:{}/{PG_DB_NAME}?sslmode=disable",
            self.host_port
        )
    }

    fn ro_dsn(&self) -> String {
        format!(
            "postgres://{PG_RO_USER}:{PG_RO_PASS}@127.0.0.1:{}/{PG_DB_NAME}?sslmode=disable",
            self.host_port
        )
    }

    async fn wait_ready(&self) {
        let deadline = Instant::now() + Duration::from_secs(25);
        let dsn = self.admin_dsn();
        loop {
            if let Ok((client, conn)) = tokio_postgres::connect(&dsn, NoTls).await {
                let conn_task = tokio::spawn(async move {
                    let _ = conn.await;
                });
                if client.simple_query("SELECT 1").await.is_ok() {
                    drop(client);
                    let _ = conn_task.await;
                    return;
                }
                drop(client);
                let _ = conn_task.await;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for postgres:16-alpine container {}",
                self.name
            );
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    async fn seed_schema(&self) {
        let (client, conn) = tokio_postgres::connect(&self.admin_dsn(), NoTls)
            .await
            .expect("connect to postgres as admin");
        let conn_task = tokio::spawn(async move {
            let _ = conn.await;
        });

        client
            .batch_execute(&format!(
                "
                CREATE TABLE crm_accounts (
                    id          BIGINT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    plan        TEXT NOT NULL,
                    mrr         NUMERIC(12, 2) NOT NULL,
                    active      BOOLEAN NOT NULL,
                    updated_at  TIMESTAMPTZ NOT NULL
                );
                INSERT INTO crm_accounts (id, name, plan, mrr, active, updated_at) VALUES
                    (1, 'Acme Corp',    'enterprise', 1200.50, true,  '2026-12-01T10:00:00Z'),
                    (2, 'Beta Studio',  'pro',         299.00, true,  '2026-12-02T10:00:00Z'),
                    (3, 'Gamma Labs',   'free',          0.00, false, '2026-12-03T10:00:00Z');

                CREATE VIEW v_active_accounts AS
                SELECT id, name, plan, mrr FROM crm_accounts WHERE active = true;

                CREATE ROLE {PG_RO_USER} LOGIN PASSWORD '{PG_RO_PASS}';
                GRANT CONNECT ON DATABASE {PG_DB_NAME} TO {PG_RO_USER};
                GRANT USAGE ON SCHEMA public TO {PG_RO_USER};
                GRANT SELECT ON ALL TABLES IN SCHEMA public TO {PG_RO_USER};

                CREATE SCHEMA empty_existing_schema;
                GRANT USAGE ON SCHEMA empty_existing_schema TO {PG_RO_USER};
                "
            ))
            .await
            .expect("seed postgres schema");

        drop(client);
        let _ = conn_task.await;
    }
}

impl Drop for PgContainerGuard {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.name])
            .output();
    }
}

#[tokio::test]
async fn warehouse_pgsync_full_http_lifecycle_and_error_mapping() {
    let pg = PgContainerGuard::start().await;
    pg.seed_schema().await;

    let srv = TestServer::start_with_config(|cfg| {
        cfg.pg_client = PgClientConfig {
            connect_timeout: Duration::from_secs(5),
            statement_timeout: Duration::from_secs(10),
            lock_timeout: Duration::from_secs(3),
        };
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;
    let pid = env.project_id;
    let auth = format!("Bearer {}", env.admin_key);

    // 1. Invalid DSN -> 400 Bad Request, zero password leaked in error body!
    let bad_secret = "never_leak_invalid_dsn_pw_888";
    let bad_dsn_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "bad_src",
            "dsn": format!("not-a-valid-dsn://{bad_secret}@??")
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_dsn_resp.status(), 400);
    let bad_dsn_text = bad_dsn_resp.text().await.unwrap();
    assert!(
        !bad_dsn_text.contains(bad_secret),
        "invalid DSN error leaked password: {bad_dsn_text}"
    );

    // 1b. SQL-injection metacharacters in POST /warehouse/sources MUST return HTTP 400 Bad Request
    //     across `name`, `schema_name`, `tables[].schema`, `tables[].table`, `tables[].cursor_column`,
    //     and `tables[].primary_key`!
    let sqli_payloads = [
        "public; DROP TABLE users;--",
        "accounts' OR '1'='1",
        "weird\"ident",
        "back\\slash",
        "foo--bar",
        "foo/*comment*/",
        "foo*/bar",
        "has space",
        "has\nnewline",
        "1leading_digit",
    ];
    for (idx, payload) in sqli_payloads.iter().enumerate() {
        let cases = [
            (
                "name",
                json!({
                    "name": payload,
                    "dsn": pg.ro_dsn(),
                    "schema_name": "public",
                    "tables": []
                }),
            ),
            (
                "schema_name",
                json!({
                    "name": format!("sqli_sch_{idx}"),
                    "dsn": pg.ro_dsn(),
                    "schema_name": payload,
                    "tables": []
                }),
            ),
            (
                "tables[].schema",
                json!({
                    "name": format!("sqli_tsch_{idx}"),
                    "dsn": pg.ro_dsn(),
                    "schema_name": "public",
                    "tables": [{ "table": "crm_accounts", "schema": payload }]
                }),
            ),
            (
                "tables[].table",
                json!({
                    "name": format!("sqli_tbl_{idx}"),
                    "dsn": pg.ro_dsn(),
                    "schema_name": "public",
                    "tables": [{ "table": payload }]
                }),
            ),
            (
                "tables[].cursor_column",
                json!({
                    "name": format!("sqli_cur_{idx}"),
                    "dsn": pg.ro_dsn(),
                    "schema_name": "public",
                    "tables": [{
                        "table": "crm_accounts",
                        "sync_mode": "incremental",
                        "cursor_column": payload,
                        "primary_key": ["id"]
                    }]
                }),
            ),
            (
                "tables[].primary_key",
                json!({
                    "name": format!("sqli_pk_{idx}"),
                    "dsn": pg.ro_dsn(),
                    "schema_name": "public",
                    "tables": [{
                        "table": "crm_accounts",
                        "sync_mode": "incremental",
                        "cursor_column": "updated_at",
                        "primary_key": [payload]
                    }]
                }),
            ),
        ];

        for (field, body) in cases {
            let resp = srv
                .client
                .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
                .header(header::AUTHORIZATION, &auth)
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap();
            assert_eq!(
                status, 400,
                "POST /warehouse/sources must return 400 for SQLi payload {payload:?} in {field}, got {status}: {text}"
            );
            assert!(
                !text.contains(PG_RO_PASS),
                "400 response leaked password: {text}"
            );
        }
    }

    // 2. Missing source (numeric and non-integer `:sid`) -> JSON 404 Not Found across all routes
    assert_eq!(
        srv.client
            .get(srv.url(&format!(
                "/api/admin/projects/{pid}/warehouse/sources/99999"
            )))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .post(srv.url(&format!(
                "/api/admin/projects/{pid}/warehouse/sources/99999/sync"
            )))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    let non_int_sid = "nonexistent_src_999";
    for (label, resp) in [
        (
            "GET non-int sid",
            srv.client
                .get(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{non_int_sid}"
                )))
                .header(header::AUTHORIZATION, &auth)
                .send()
                .await
                .unwrap(),
        ),
        (
            "PATCH non-int sid",
            srv.client
                .patch(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{non_int_sid}"
                )))
                .header(header::AUTHORIZATION, &auth)
                .json(&json!({ "enabled": false }))
                .send()
                .await
                .unwrap(),
        ),
        (
            "DELETE non-int sid",
            srv.client
                .delete(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{non_int_sid}"
                )))
                .header(header::AUTHORIZATION, &auth)
                .send()
                .await
                .unwrap(),
        ),
        (
            "POST sync non-int sid",
            srv.client
                .post(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{non_int_sid}/sync"
                )))
                .header(header::AUTHORIZATION, &auth)
                .send()
                .await
                .unwrap(),
        ),
        (
            "GET runs non-int sid",
            srv.client
                .get(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{non_int_sid}/runs"
                )))
                .header(header::AUTHORIZATION, &auth)
                .send()
                .await
                .unwrap(),
        ),
    ] {
        assert_eq!(resp.status(), 404, "{label} must return 404");
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["code"], "not_found", "{label} JSON code");
    }

    // 2b. Bare empty `tables: []`, omitted `tables`, and `auto_discover: true` + explicit tables -> 400 invalid_warehouse_input
    for (label, body) in [
        (
            "bare tables: []",
            json!({
                "name": "bare_empty_tables",
                "dsn": pg.ro_dsn(),
                "schema_name": "public",
                "tables": []
            }),
        ),
        (
            "omitted tables",
            json!({
                "name": "omitted_tables",
                "dsn": pg.ro_dsn(),
                "schema_name": "public"
            }),
        ),
        (
            "auto_discover + explicit tables",
            json!({
                "name": "conflict_autodiscover",
                "dsn": pg.ro_dsn(),
                "schema_name": "public",
                "auto_discover": true,
                "tables": [{ "table": "crm_accounts", "sync_mode": "full" }]
            }),
        ),
    ] {
        let resp = srv
            .client
            .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
            .header(header::AUTHORIZATION, &auth)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "{label} must return 400");
        let err_json: Value = resp.json().await.unwrap();
        assert_eq!(err_json["code"], "invalid_warehouse_input", "{label} code");
    }
    let zero_persisted: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        zero_persisted["sources"].as_array().unwrap().is_empty(),
        "zero invalid warehouse sources may be persisted"
    );

    // 3. Create valid warehouse source -> 201 Created, zero DSN/password in JSON response!
    let create_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "crm",
            "dsn": pg.ro_dsn(),
            "schema_name": "public",
            "tables": [
                {
                    "table": "crm_accounts",
                    "sync_mode": "incremental",
                    "cursor_column": "updated_at",
                    "primary_key": ["id"]
                },
                {
                    "table": "v_active_accounts",
                    "sync_mode": "full"
                }
            ],
            "sync_interval_secs": 3600,
            "enabled": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), 201);
    let create_raw = create_resp.text().await.unwrap();
    assert!(
        !create_raw.contains(PG_RO_PASS),
        "POST response leaked password!"
    );
    assert!(!create_raw.contains("dsn_encrypted"));
    let created: Value = serde_json::from_str(&create_raw).unwrap();
    let sid = created["id"].as_i64().unwrap();
    assert_eq!(created["name"], "crm");
    assert_eq!(created["username"], PG_RO_USER);
    assert_eq!(created["database_name"], PG_DB_NAME);
    assert_eq!(created["port"], pg.host_port);

    // 4. GET /warehouse/sources and GET /warehouse/sources/{sid}
    let list_raw = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!list_raw.contains(PG_RO_PASS));
    let list_json: Value = serde_json::from_str(&list_raw).unwrap();
    assert_eq!(list_json["sources"].as_array().unwrap().len(), 1);

    let get_one: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{sid}"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(get_one["id"], sid);

    // 5. PATCH /warehouse/sources/{sid}
    let patched: Value = srv
        .client
        .patch(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{sid}"
        )))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({ "sync_interval_secs": 1800 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["sync_interval_secs"], 1800);

    for (label, body) in [
        ("PATCH bare tables: []", json!({ "tables": [] })),
        (
            "PATCH auto_discover + explicit tables",
            json!({ "auto_discover": true, "tables": [{ "table": "crm_accounts", "sync_mode": "full" }] }),
        ),
    ] {
        let resp = srv
            .client
            .patch(srv.url(&format!(
                "/api/admin/projects/{pid}/warehouse/sources/{sid}"
            )))
            .header(header::AUTHORIZATION, &auth)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 400, "{label} must return 400");
        let err_json: Value = resp.json().await.unwrap();
        assert_eq!(err_json["code"], "invalid_warehouse_input", "{label} code");
    }

    // 5b. SQL-injection metacharacters in PATCH /warehouse/sources/{sid} MUST return HTTP 400
    //     across `schema_name`, `tables[].schema`, `tables[].table`, `tables[].cursor_column`,
    //     and `tables[].primary_key`!
    for payload in [
        "public; DROP TABLE crm_accounts;--",
        "accounts' OR '1'='1",
        "bad\"ident",
        "bad\\slash",
        "foo--bar",
        "foo/*bar*/",
        "has space",
        "has\nnewline",
        "1digit",
    ] {
        let patch_cases = [
            ("schema_name", json!({ "schema_name": payload })),
            (
                "tables[].schema",
                json!({ "tables": [{ "table": "crm_accounts", "schema": payload }] }),
            ),
            (
                "tables[].table",
                json!({ "tables": [{ "table": payload }] }),
            ),
            (
                "tables[].cursor_column",
                json!({
                    "tables": [{
                        "table": "crm_accounts",
                        "sync_mode": "incremental",
                        "cursor_column": payload,
                        "primary_key": ["id"]
                    }]
                }),
            ),
            (
                "tables[].primary_key",
                json!({
                    "tables": [{
                        "table": "crm_accounts",
                        "sync_mode": "incremental",
                        "cursor_column": "updated_at",
                        "primary_key": [payload]
                    }]
                }),
            ),
        ];

        for (field, body) in patch_cases {
            let resp = srv
                .client
                .patch(srv.url(&format!(
                    "/api/admin/projects/{pid}/warehouse/sources/{sid}"
                )))
                .header(header::AUTHORIZATION, &auth)
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap();
            assert_eq!(
                status, 400,
                "PATCH /warehouse/sources/{{sid}} must return 400 for SQLi payload {payload:?} in {field}, got {status}: {text}"
            );
        }
    }

    // 6. POST /warehouse/sources/{sid}/sync -> 200 OK syncing real PG table & view!
    let sync_resp = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{sid}/sync"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(sync_resp.status(), 200);
    let sync_json: Value = sync_resp.json().await.unwrap();
    assert_eq!(sync_json["status"], "ok");
    let synced_tables = sync_json["tables"].as_array().unwrap();
    assert_eq!(synced_tables.len(), 2);
    let accounts_tbl = synced_tables
        .iter()
        .find(|t| t["pg_table"] == "crm_accounts")
        .unwrap();
    assert_eq!(accounts_tbl["rows_synced"], 3);
    assert_eq!(accounts_tbl["total_rows"], 3);
    assert_eq!(accounts_tbl["sqlite_table"], "wh_crm_crm_accounts");

    let view_tbl = synced_tables
        .iter()
        .find(|t| t["pg_table"] == "v_active_accounts")
        .unwrap();
    assert_eq!(view_tbl["rows_synced"], 2);
    assert_eq!(view_tbl["relation_type"], "view");

    // 7. GET /warehouse/sources/{sid}/runs -> audit trail recorded
    let runs_json: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{sid}/runs?limit=10"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(runs_json["runs"].as_array().unwrap().len(), 2);

    // 8. GET /warehouse/tables -> lists synced wh_* tables with metadata
    let tables_json: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/warehouse/tables")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tables_arr = tables_json["tables"].as_array().unwrap();
    assert_eq!(tables_arr.len(), 2);
    assert!(tables_arr
        .iter()
        .any(|t| t["sqlite_table"] == "wh_crm_crm_accounts" && t["row_count"] == 3));
    assert!(tables_arr
        .iter()
        .any(|t| t["sqlite_table"] == "wh_crm_v_active_accounts" && t["row_count"] == 2));

    // 9. DELETE /warehouse/sources/{sid}?drop_tables=true -> 200 OK & cleans up wh_* tables
    let del_resp = srv
        .client
        .delete(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{sid}?drop_tables=true"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_resp.status(), 200);
    assert_eq!(
        srv.client
            .get(srv.url(&format!(
                "/api/admin/projects/{pid}/warehouse/sources/{sid}"
            )))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    let tables_after: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/warehouse/tables")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(tables_after["tables"].as_array().unwrap().is_empty());

    // 9b. Auto-discover sync (`tables: []` + `auto_discover: true`) on nonexistent schema MUST fail
    //     (HTTP 400, NOT 200 ok), while genuinely existing empty schema MUST succeed cleanly
    //     (HTTP 200 {"status":"ok","tables":[]})!
    let missing_sch_src: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "missing_sch_http",
            "dsn": pg.ro_dsn(),
            "schema_name": "nonexistent_schema_http",
            "tables": [],
            "auto_discover": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let missing_sid = missing_sch_src["id"].as_i64().unwrap();
    let missing_sync = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{missing_sid}/sync"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_sync.status(), 400);
    let missing_sync_body = missing_sync.text().await.unwrap();
    assert!(
        missing_sync_body.contains("nonexistent_schema_http"),
        "expected descriptive missing-schema error, got: {missing_sync_body}"
    );
    assert!(!missing_sync_body.contains(PG_RO_PASS));

    let empty_sch_src: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "empty_sch_http",
            "dsn": pg.ro_dsn(),
            "schema_name": "empty_existing_schema",
            "tables": [],
            "auto_discover": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let empty_sid = empty_sch_src["id"].as_i64().unwrap();
    let empty_sync = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{empty_sid}/sync"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(empty_sync.status(), 200);
    let empty_sync_json: Value = empty_sync.json().await.unwrap();
    assert_eq!(empty_sync_json["status"], "ok");
    assert!(empty_sync_json["tables"].as_array().unwrap().is_empty());

    // 10. Unreachable upstream PG -> 502 Bad Gateway (or 504 Timeout), ZERO password leaked!
    //     Bind an ephemeral port and immediately drop the listener to guarantee connection refused.
    let closed_port = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        listener.local_addr().unwrap().port()
    };
    let unreachable_pw = "unreachable_upstream_secret_pw_777";
    let unreach_src: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/warehouse/sources")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "dead_pg",
            "dsn": format!("postgres://deaduser:{unreachable_pw}@127.0.0.1:{closed_port}/appdb?sslmode=disable"),
            "schema_name": "public",
            "tables": [{ "table": "crm_accounts", "sync_mode": "full" }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let dead_sid = unreach_src["id"].as_i64().unwrap();

    let dead_sync = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{pid}/warehouse/sources/{dead_sid}/sync"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    let dead_status = dead_sync.status().as_u16();
    let dead_body = dead_sync.text().await.unwrap();
    assert!(
        dead_status == 502 || dead_status == 504,
        "expected 502 or 504 on unreachable PG, got {dead_status}: {dead_body}"
    );
    assert!(
        !dead_body.contains(unreachable_pw),
        "upstream error response leaked password: {dead_body}"
    );

    srv.shutdown().await;
    drop(pg);
}
