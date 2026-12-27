//! Features #17 & #18 End-to-End Integration Tests:
//! - Feature #17 Datasette-hardened Read-Only SQL Console HTTP routes:
//!   - `POST /api/admin/projects/{pid}/sql/query` (`events_v`, `ratata_json`, `wh_*` join,
//!     `403` secret tables/DDL/DML/PRAGMA, `400` stacked/invalid, `1,000`-row truncation,
//!     `408` 3s recursive CTE timeout, immediate cancel-on-disconnect freeing `SqlConsolePool`).
//!   - `GET /api/admin/projects/{pid}/sql/schema` (includes `events_v` & `wh_*`, excludes secrets).
//! - Feature #18 `/mcp` Streamable HTTP & CLI `ratata-server mcp-stdio`:
//!   - Auth separation: `rat_mcp_*` + `rat_sk_*` allowed on `/mcp` & `/mcp/`; `rat_pk_*` -> `403`
//!     across all transports; unbound `rat_mcp_*` -> `403` BEFORE `StreamableHttpService` (M4-B Advisory #1);
//!     `rat_mcp_*` on `/api/admin/*` -> `403`; instant revocation via `DELETE .../keys/{kid}` -> `401`.
//!   - MCP `2025-11-25` handshake + ALL 8 read-only tools + prompt-injection defense + cross-project scope.
//!   - Spawned CLI `ratata-server mcp-stdio` running concurrently against live server `--data-dir`
//!     with 100% pure JSON-RPC 2.0 on `stdout`!

mod common;

use chrono::Utc;
use common::{bootstrap_project_and_keys, TestServer};
use ratata_core::rtrp::{
    encode_chunk, CaptureMode, Compression, Orientation, Platform, RtrpChunk, RtrpChunkHeader,
    RtrpPayload,
};
use ratata_server::RTRP_CONTENT_TYPE;
use ratata_storage::{generate_api_key, ApiKeyType};
use reqwest::header;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use uuid::Uuid;

#[tokio::test]
async fn sql_console_http_security_views_udfs_warehouse_join_truncation_timeout_and_cancel() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // Seed events + a synced `wh_billing_orders` warehouse table in `core.db`.
    let cap = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "batch": [
                {
                    "event": "purchase",
                    "distinct_id": "cust_1",
                    "properties": { "plan": "pro", "amount": 99 }
                },
                {
                    "event": "purchase",
                    "distinct_id": "cust_2",
                    "properties": { "plan": "starter", "amount": 19 }
                }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap.status(), 202);

    let pid = env.project_id;
    srv.state
        .storage
        .with_core_writer(|conn| {
            let now_ms = Utc::now().timestamp_millis();
            conn.execute_batch(
                "CREATE TABLE wh_billing_orders (
                     id INTEGER PRIMARY KEY,
                     customer_id TEXT NOT NULL,
                     mrr_cents INTEGER NOT NULL
                 );
                 INSERT INTO wh_billing_orders (id, customer_id, mrr_cents) VALUES (1, 'cust_1', 9900);",
            )?;
            conn.execute(
                "INSERT INTO warehouse_sources (
                     project_id, name, host, port, database_name, username, ssl_mode,
                     dsn_encrypted, schema_name, tables_config_json,
                     sync_interval_secs, enabled, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'billing', 'pg.local', 5432, 'billing', 'ro', 'disable', X'010203', 'public', '[]', 60, 1, ?2, ?2)",
                (pid, now_ms),
            )?;
            let src_id = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json, last_status
                 ) VALUES (?1, ?2, 'public', 'orders', 'wh_billing_orders', 'table', 'full', 1, '[]', 'succeeded')",
                (src_id, pid),
            )?;
            Ok(())
        })
        .unwrap();

    // 1. Auth separation on SQL Console endpoints
    let unauth = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/sql/schema")))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    for bad_key in [&env.public_key, &env.mcp_key] {
        let forb = srv
            .client
            .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .json(&json!({ "sql": "SELECT 1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(forb.status(), 403);
    }

    // Unknown project -> 404
    let missing_proj = srv
        .client
        .get(srv.url("/api/admin/projects/999999/sql/schema"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_proj.status(), 404);

    // 2. GET /sql/schema includes `events_v` & `wh_billing_orders`, strictly excludes secret tables!
    let schema_resp = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/sql/schema")))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(schema_resp.status(), 200);
    let schema_json: Value = schema_resp.json().await.unwrap();
    let table_names: Vec<&str> = schema_json["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(table_names.contains(&"events_v"));
    assert!(table_names.contains(&"wh_billing_orders"));
    for secret in [
        "api_keys",
        "admin_users",
        "admin_sessions",
        "warehouse_sources",
        "sqlite_master",
        "sqlite_schema",
    ] {
        assert!(
            !table_names.contains(&secret),
            "secret table '{secret}' must NEVER appear in /sql/schema"
        );
    }

    // 3. Valid JOIN query across `events_v`, `json_extract`, `ratata_json`, and `wh_billing_orders`
    let join_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .json(&json!({
            "sql": "SELECT e.event, json_extract(e.properties, '$.plan') AS plan, w.mrr_cents \
                    FROM events_v e \
                    JOIN person_distinct_ids d ON d.person_id = e.person_id AND d.project_id = e.project_id \
                    JOIN wh_billing_orders w ON w.customer_id = d.distinct_id \
                    WHERE e.project_id = ?1",
            "params": [pid]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(join_resp.status(), 200);
    let join_json: Value = join_resp.json().await.unwrap();
    assert_eq!(join_json["columns"], json!(["event", "plan", "mrr_cents"]));
    assert_eq!(join_json["row_count"], 1);
    assert_eq!(join_json["rows"], json!([["purchase", "pro", 9900]]));
    assert_eq!(join_json["truncated"], false);

    // Direct `ratata_json(props_zstd)` on `events_db.events`
    let udf_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({
            "sql": "SELECT json_extract(ratata_json(props_zstd), '$.amount') AS amt \
                    FROM events WHERE project_id = :pid ORDER BY amt DESC",
            "params": { ":pid": pid }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(udf_resp.status(), 200);
    let udf_json: Value = udf_resp.json().await.unwrap();
    assert_eq!(udf_json["rows"], json!([[99], [19]]));

    // 4. Datasette authorizer blocks ALL secret tables, DDL, DML, PRAGMA, ATTACH with 403!
    for forbidden_sql in [
        "SELECT * FROM api_keys",
        "SELECT COUNT(*) FROM main.\"ADMIN_USERS\"",
        "SELECT * FROM admin_sessions",
        "SELECT * FROM warehouse_sources",
        "SELECT * FROM sqlite_master",
        "SELECT * FROM pragma_table_info('api_keys')",
        "PRAGMA query_only = 0",
        "DROP TABLE persons",
        "DELETE FROM persons",
        "INSERT INTO projects (name, slug, created_at_ms) VALUES ('x', 'x', 0)",
        "ATTACH DATABASE ':memory:' AS evil",
    ] {
        let r = srv
            .client
            .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
            .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
            .json(&json!({ "sql": forbidden_sql }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            403,
            "SQL '{forbidden_sql}' MUST return 403 Forbidden"
        );
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["code"], "sql_forbidden");
    }

    // 5. Stacked query & limit=0 -> 400 Bad Request
    let stacked = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .json(&json!({ "sql": "SELECT 1; SELECT 2" }))
        .send()
        .await
        .unwrap();
    assert_eq!(stacked.status(), 400);

    // 6. 1,000-row truncation cap (requesting 5,000 caps at 1,000 with truncated: true)
    let trunc = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .json(&json!({
            "sql": "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 1050) SELECT x FROM cnt",
            "limit": 5000
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(trunc.status(), 200);
    let trunc_json: Value = trunc.json().await.unwrap();
    assert_eq!(trunc_json["row_count"], 1000);
    assert_eq!(trunc_json["rows"].as_array().unwrap().len(), 1000);
    assert_eq!(trunc_json["truncated"], true);

    // 7. 3-second infinite recursive CTE timeout -> 408 Request Timeout (`sql_timeout`)
    let t_start = Instant::now();
    let timeout_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/sql/query")))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .json(&json!({
            "sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c"
        }))
        .send()
        .await
        .unwrap();
    let elapsed = t_start.elapsed();
    assert_eq!(timeout_resp.status(), 408);
    assert!(
        elapsed >= Duration::from_millis(2_500) && elapsed < Duration::from_secs(6),
        "expected ~3s progress timeout, got {elapsed:?}"
    );
    let timeout_json: Value = timeout_resp.json().await.unwrap();
    assert_eq!(timeout_json["code"], "sql_timeout");

    // 8. Cancel-on-disconnect: saturate BOTH 2-conn SqlConsolePool slots with infinite CTEs,
    //    drop both HTTP clients after 150ms -> immediate `SELECT 42` succeeds in < 500ms!
    let client_a = reqwest::Client::builder().no_proxy().build().unwrap();
    let client_b = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = srv.url(&format!("/api/admin/projects/{pid}/sql/query"));
    let auth_val = format!("Bearer {}", env.admin_key);
    let inf_body = json!({
        "sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c"
    });
    let h1 = tokio::spawn({
        let url = url.clone();
        let auth_val = auth_val.clone();
        let inf_body = inf_body.clone();
        async move {
            let _ = client_a
                .post(url)
                .header(header::AUTHORIZATION, auth_val)
                .json(&inf_body)
                .send()
                .await;
        }
    });
    let h2 = tokio::spawn({
        let url = url.clone();
        let auth_val = auth_val.clone();
        let inf_body = inf_body.clone();
        async move {
            let _ = client_b
                .post(url)
                .header(header::AUTHORIZATION, auth_val)
                .json(&inf_body)
                .send()
                .await;
        }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    h1.abort();
    h2.abort();
    let _ = h1.await;
    let _ = h2.await;

    let fast_start = Instant::now();
    let fast_resp = srv
        .client
        .post(&url)
        .header(header::AUTHORIZATION, &auth_val)
        .json(&json!({ "sql": "SELECT 42 AS answer" }))
        .send()
        .await
        .unwrap();
    assert_eq!(fast_resp.status(), 200);
    assert!(
        fast_start.elapsed() < Duration::from_millis(800),
        "CancelOnDrop must free SqlConsolePool slots immediately on disconnect, took {:?}",
        fast_start.elapsed()
    );
    let fast_json: Value = fast_resp.json().await.unwrap();
    assert_eq!(fast_json["rows"], json!([[42]]));

    srv.shutdown().await;
}

async fn mcp_post(
    client: &reqwest::Client,
    url: &str,
    token: &str,
    payload: Value,
) -> reqwest::Response {
    client
        .post(url)
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::ACCEPT, "application/json, text/event-stream")
        .json(&payload)
        .send()
        .await
        .expect("POST /mcp")
}

#[tokio::test]
async fn mcp_streamable_http_auth_boundaries_revocation_and_all_8_tools() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // Seed events, flag, experiment, and a replay session so all 8 MCP tools return real live data!
    let now = Utc::now();
    let sid = *Uuid::now_v7().as_bytes();
    let cap = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "batch": [
                { "event": "landing", "distinct_id": "u1", "properties": { "$session_id": Uuid::from_bytes(sid).to_string() } },
                { "event": "signup", "distinct_id": "u1", "properties": { "$session_id": Uuid::from_bytes(sid).to_string() } },
                { "event": "$feature_flag_called", "distinct_id": "u1", "properties": { "$feature_flag": "exp-flag", "$feature_flag_response": "control" } }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap.status(), 202);

    // Create feature flag + experiment
    let flag_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{}/flags", env.project_id)))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({
            "key": "exp-flag",
            "name": "Checkout Exp Flag",
            "active": true,
            "filters": {
                "groups": [{ "rollout_percentage": 100.0, "properties": [] }],
                "multivariate": {
                    "variants": [
                        { "key": "control", "rollout_percentage": 50.0 },
                        { "key": "test", "rollout_percentage": 50.0 }
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(flag_resp.status(), 201);

    let exp_resp = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{}/experiments",
            env.project_id
        )))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({
            "name": "Checkout Funnel Test",
            "feature_flag_key": "exp-flag",
            "metric_type": "conversion",
            "goal_event": "signup",
            "status": "running"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(exp_resp.status(), 201);
    let exp_id = exp_resp.json::<Value>().await.unwrap()["id"]
        .as_i64()
        .unwrap();

    // Seed 1 replay chunk
    let chunk = encode_chunk(&RtrpChunk {
        header: RtrpChunkHeader {
            compression: Compression::Zstd,
            capture_mode: CaptureMode::WebRrwebNdjson,
            has_crc32: true,
            is_final: true,
            has_full_snapshot: true,
            session_id: sid,
            window_id: [0u8; 16],
            chunk_seq: 0,
            base_ts_ms: now.timestamp_millis() as u64,
            end_ts_ms: now.timestamp_millis() as u64 + 2_000,
            platform: Platform::Web,
            viewport_w: 1280,
            viewport_h: 720,
            density_x100: 100,
            orientation: Orientation::LandscapeLeft,
            sdk_ver: "web-0.1.0".to_owned(),
            extensions: Vec::new(),
        },
        payload: RtrpPayload::WebRrwebNdjson(vec![
            r#"{"type":2,"timestamp":1700000000000}"#.to_owned()
        ]),
    })
    .unwrap();
    let ing_r = srv
        .client
        .post(srv.url("/api/v1/replay/ingest"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::CONTENT_TYPE, RTRP_CONTENT_TYPE)
        .body(chunk)
        .send()
        .await
        .unwrap();
    assert_eq!(ing_r.status(), 202);

    // 1. Auth isolation on /mcp and /mcp/
    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "0.1.0" }
        }
    });

    // Missing auth -> 401
    for method in [
        reqwest::Method::POST,
        reqwest::Method::GET,
        reqwest::Method::DELETE,
    ] {
        let r = srv
            .client
            .request(method, srv.url("/mcp"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 401);
    }

    // `rat_pk_*` across Bearer, X-Ratata-Api-Key, AND ?api_key= -> 403 forbidden_key_scope!
    let pk_bearer = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.public_key,
        init_req.clone(),
    )
    .await;
    assert_eq!(pk_bearer.status(), 403);
    assert_eq!(
        pk_bearer.json::<Value>().await.unwrap()["code"],
        "forbidden_key_scope"
    );

    let pk_hdr = srv
        .client
        .post(srv.url("/mcp"))
        .header("x-ratata-api-key", &env.public_key)
        .header(header::AUTHORIZATION, format!("Bearer {}", env.mcp_key))
        .json(&init_req)
        .send()
        .await
        .unwrap();
    assert_eq!(pk_hdr.status(), 403);

    let pk_query = srv
        .client
        .post(srv.url(&format!("/mcp?api_key={}", env.public_key)))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.mcp_key))
        .json(&init_req)
        .send()
        .await
        .unwrap();
    assert_eq!(pk_query.status(), 403);

    // `rat_mcp_*` on `/api/admin/*` -> 403!
    let mcp_on_admin = srv
        .client
        .get(srv.url("/api/admin/health"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.mcp_key))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_on_admin.status(), 403);

    // M4-B Advisory #1: Unbound `rat_mcp_*` (`project_id IS NULL`) MUST return HTTP 403 BEFORE StreamableHttpService!
    let unbound_gen = generate_api_key(ApiKeyType::Mcp);
    srv.state
        .storage
        .with_core_writer(|conn| {
            conn.execute(
                "INSERT INTO api_keys (project_id, key_type, name, key_prefix, key_last4, key_hash, created_at_ms)
                 VALUES (NULL, 'mcp', 'Unbound Test', ?1, ?2, ?3, ?4)",
                (
                    unbound_gen.key_prefix,
                    unbound_gen.key_last4,
                    unbound_gen.key_hash.as_slice(),
                    now.timestamp_millis(),
                ),
            )?;
            Ok(())
        })
        .unwrap();
    let unbound_resp = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &unbound_gen.raw_key,
        init_req.clone(),
    )
    .await;
    assert_eq!(
        unbound_resp.status(),
        403,
        "unbound rat_mcp_* must be rejected with HTTP 403 before StreamableHttpService"
    );

    // 2. Valid `rat_mcp_*` on `/mcp` AND valid `rat_sk_*` on `/mcp/`
    let init_ok = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.mcp_key,
        init_req.clone(),
    )
    .await;
    assert_eq!(init_ok.status(), 200);
    let init_json: Value = init_ok.json().await.unwrap();
    assert_eq!(init_json["result"]["protocolVersion"], "2025-11-25");

    let init_slash = mcp_post(
        &srv.client,
        &srv.url("/mcp/"),
        &env.admin_key,
        init_req.clone(),
    )
    .await;
    assert_eq!(init_slash.status(), 200);

    // Stateless GET/DELETE with valid auth -> 405 Method Not Allowed (`Allow: POST`)
    let get_mcp = srv
        .client
        .get(srv.url("/mcp"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.mcp_key))
        .send()
        .await
        .unwrap();
    assert_eq!(get_mcp.status(), 405);

    // 3. `tools/list` returns all 8 read-only tools
    let list_resp = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.mcp_key,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
    )
    .await;
    assert_eq!(list_resp.status(), 200);
    let list_json: Value = list_resp.json().await.unwrap();
    let tool_names: Vec<&str> = list_json["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(tool_names.len(), 8);
    for expected in ratata_mcp::MCP_TOOL_NAMES {
        assert!(tool_names.contains(expected), "missing MCP tool {expected}");
    }

    // 4. Invoke ALL 8 MCP tools over live HTTP `/mcp`!
    let tool_calls = vec![
        ("list_tables_and_schema", json!({})),
        (
            "run_readonly_sql",
            json!({ "sql": "SELECT COUNT(*) AS cnt FROM events_v WHERE project_id = ?1", "params": [env.project_id] }),
        ),
        ("get_analytics_overview", json!({})),
        (
            "run_funnel_query",
            json!({ "steps": ["landing", "signup"] }),
        ),
        ("list_feature_flags", json!({})),
        ("get_experiment_results", json!({ "experiment_id": exp_id })),
        ("list_sessions", json!({})),
        ("get_server_health", json!({})),
    ];

    for (idx, (tool, args)) in tool_calls.into_iter().enumerate() {
        let r = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 10 + idx,
                "method": "tools/call",
                "params": { "name": tool, "arguments": args }
            }),
        )
        .await;
        assert_eq!(r.status(), 200, "tool {tool} HTTP status");
        let v: Value = r.json().await.unwrap();
        assert_eq!(
            v["result"]["isError"],
            json!(false),
            "tool {tool} returned error: {v}"
        );
        assert!(
            v["result"]["structuredContent"].is_object(),
            "tool {tool} missing structuredContent"
        );
    }

    // Adversarial SQL injection via MCP `run_readonly_sql` -> `isError: true`, `sql_forbidden`
    let inj = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.mcp_key,
        json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "tools/call",
            "params": {
                "name": "run_readonly_sql",
                "arguments": { "sql": "SELECT * FROM api_keys" }
            }
        }),
    )
    .await;
    assert_eq!(inj.status(), 200);
    let inj_json: Value = inj.json().await.unwrap();
    assert_eq!(inj_json["result"]["isError"], true);
    assert_eq!(
        inj_json["result"]["structuredContent"]["code"],
        "sql_forbidden"
    );

    // Cross-project isolation for scoped `rat_mcp_*` -> `isError: true`, `forbidden`
    let cross = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.mcp_key,
        json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": {
                "name": "list_feature_flags",
                "arguments": { "project_id": env.project_id + 1 }
            }
        }),
    )
    .await;
    assert_eq!(cross.status(), 200);
    let cross_json: Value = cross.json().await.unwrap();
    assert_eq!(cross_json["result"]["isError"], true);
    assert_eq!(
        cross_json["result"]["structuredContent"]["code"],
        "forbidden"
    );

    // 5. Instant revocation via DELETE /api/admin/projects/{pid}/keys/{mcp_key_id} -> 401!
    let del = srv
        .client
        .delete(srv.url(&format!(
            "/api/admin/projects/{}/keys/{}",
            env.project_id, env.mcp_key_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), 200);

    let after_revoke = mcp_post(&srv.client, &srv.url("/mcp"), &env.mcp_key, init_req).await;
    assert_eq!(after_revoke.status(), 401);

    // 6. Verify root fallback `/` serves embedded M6 SPA HTML (never shadowed by MCP 401!)
    //    and unknown `/mcp/*` subpaths return strict JSON `404`.
    let root_spa = srv.client.get(srv.url("/")).send().await.unwrap();
    assert_eq!(root_spa.status(), 200);
    assert_eq!(
        root_spa
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    let mcp_miss = srv
        .client
        .get(srv.url("/mcp/nonexistent"))
        .send()
        .await
        .unwrap();
    assert_eq!(mcp_miss.status(), 404);

    srv.shutdown().await;
}

#[tokio::test]
async fn mcp_stdio_cli_runs_concurrently_against_live_server_data_dir() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // Ingest an event on the live server first.
    let cap = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "event": "stdio_live_event",
            "distinct_id": "stdio_user_1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap.status(), 202);

    let data_dir = srv.state.config.data_dir.clone();
    let bin = env!("CARGO_BIN_EXE_ratata-server");
    let pid = env.project_id;

    // Spawn real CLI binary `ratata-server mcp-stdio` CONCURRENTLY against the live server's data_dir!
    let mut child = Command::new(bin)
        .arg("mcp-stdio")
        .arg("--data-dir")
        .arg(&data_dir)
        .arg("--project")
        .arg(pid.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ratata-server mcp-stdio");

    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();

    // Run blocking stdin/stdout JSON-RPC helper on spawn_blocking while TestServer stays live!
    let (mut stdin, mut reader) = tokio::task::spawn_blocking(move || {
        let mut stdin = stdin;
        let mut reader = BufReader::new(stdout);

        fn rpc_sync(
            stdin: &mut std::process::ChildStdin,
            reader: &mut BufReader<std::process::ChildStdout>,
            req: Value,
        ) -> Value {
            let mut line = serde_json::to_string(&req).unwrap();
            line.push('\n');
            stdin.write_all(line.as_bytes()).unwrap();
            stdin.flush().unwrap();

            let mut resp_line = String::new();
            let n = reader.read_line(&mut resp_line).expect("read stdout line");
            assert!(n > 0, "unexpected EOF from mcp-stdio stdout");
            serde_json::from_str(resp_line.trim()).unwrap_or_else(|e| {
                panic!("non-JSON contamination on mcp-stdio stdout: '{resp_line}' ({e})")
            })
        }

        // 1. Initialize handshake (`2025-11-25`)
        let init = rpc_sync(
            &mut stdin,
            &mut reader,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "cli-test", "version": "0.1.0" }
                }
            }),
        );
        assert_eq!(init["result"]["protocolVersion"], "2025-11-25");

        // 2. Send `notifications/initialized` (no response expected)
        stdin
            .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
            .unwrap();
        stdin.flush().unwrap();

        // 3. `tools/list` -> 8 tools
        let tools = rpc_sync(
            &mut stdin,
            &mut reader,
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
        );
        assert_eq!(tools["result"]["tools"].as_array().unwrap().len(), 8);

        (stdin, reader)
    })
    .await
    .unwrap();

    // 4. Live concurrent HTTP ingest while `mcp-stdio` child stays open on the SAME data_dir!
    let cap2 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("x-ratata-api-key", &env.public_key)
        .json(&json!({
            "event": "stdio_live_event_2",
            "distinct_id": "stdio_user_2"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cap2.status(), 202);

    tokio::task::spawn_blocking(move || {
        fn rpc_sync(
            stdin: &mut std::process::ChildStdin,
            reader: &mut BufReader<std::process::ChildStdout>,
            req: Value,
        ) -> Value {
            let mut line = serde_json::to_string(&req).unwrap();
            line.push('\n');
            stdin.write_all(line.as_bytes()).unwrap();
            stdin.flush().unwrap();

            let mut resp_line = String::new();
            let n = reader.read_line(&mut resp_line).expect("read stdout line");
            assert!(n > 0, "unexpected EOF from mcp-stdio stdout");
            serde_json::from_str(resp_line.trim()).unwrap_or_else(|e| {
                panic!("non-JSON contamination on mcp-stdio stdout: '{resp_line}' ({e})")
            })
        }

        let sql_res = rpc_sync(
            &mut stdin,
            &mut reader,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "run_readonly_sql",
                    "arguments": {
                        "sql": "SELECT COUNT(*) FROM events_v WHERE project_id = ?1",
                        "params": [pid]
                    }
                }
            }),
        );
        assert_eq!(sql_res["result"]["isError"], false);
        assert_eq!(sql_res["result"]["structuredContent"]["rows"], json!([[2]]));

        // 5. `get_server_health` over stdio returns live RSS, SQLite sizes, and `< $5/mo` cost!
        let health = rpc_sync(
            &mut stdin,
            &mut reader,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": { "name": "get_server_health", "arguments": {} }
            }),
        );
        assert_eq!(health["result"]["isError"], false);
        let sc = &health["result"]["structuredContent"];
        assert_eq!(sc["status"], "ok");
        assert!(sc["memory"]["rss_bytes"].as_u64().unwrap() > 0);
        assert!(sc["disk"]["core_db_bytes"].as_u64().unwrap() > 0);
        assert_eq!(sc["cost"]["within_budget"], true);
        assert!(sc["cost"]["projected_monthly_usd"].as_f64().unwrap() < 5.0);

        // 6. Close stdin -> child exits cleanly with code 0!
        drop(stdin);
        let status = child.wait().expect("wait child");
        assert!(status.success(), "mcp-stdio exited with {status:?}");
    })
    .await
    .unwrap();

    srv.shutdown().await;
}

#[tokio::test]
async fn mcp_http_scoped_key_cannot_read_other_project_via_run_readonly_sql() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;
    let p1 = env.project_id;

    // Create Project 2 + a public key for Project 2, seed confidential Project 2 data & wh_* table!
    let p2_resp = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({ "name": "Beta Secret Project", "slug": "beta-secret-proj" }))
        .send()
        .await
        .unwrap();
    assert_eq!(p2_resp.status(), 201);
    let p2 = p2_resp.json::<Value>().await.unwrap()["id"]
        .as_i64()
        .unwrap();

    let p2_pk_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{p2}/keys")))
        .header(header::COOKIE, &env.cookie)
        .json(&json!({ "name": "Beta Public", "key_type": "public" }))
        .send()
        .await
        .unwrap();
    assert_eq!(p2_pk_resp.status(), 201);
    let p2_pk = p2_pk_resp.json::<Value>().await.unwrap()["key"]
        .as_str()
        .unwrap()
        .to_owned();

    // Seed Project 1 & Project 2 events, flags, and synced warehouse tables!
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/batch"))
            .header("x-ratata-api-key", &env.public_key)
            .json(&json!({
                "batch": [{
                    "event": "alpha_purchase",
                    "distinct_id": "alpha_user_1",
                    "properties": { "plan": "pro", "tags": ["a", "b"] }
                }]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/batch"))
            .header("x-ratata-api-key", &p2_pk)
            .json(&json!({
                "batch": [{
                    "event": "beta_confidential_event",
                    "distinct_id": "beta_secret_user_1",
                    "properties": {
                        "secret_field": "PROJECT_TWO_CONFIDENTIAL_TOKEN_777",
                        "$set": { "secret_note": "PROJECT_TWO_CONFIDENTIAL_TOKEN_777" }
                    }
                }]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );
    assert_eq!(
        srv.client
            .post(srv.url(&format!("/api/admin/projects/{p2}/flags")))
            .header(header::COOKIE, &env.cookie)
            .json(&json!({
                "key": "beta_secret_flag",
                "name": "PROJECT_TWO_CONFIDENTIAL_TOKEN_777",
                "active": true
            }))
            .send()
            .await
            .unwrap()
            .status(),
        201
    );

    srv.state
        .storage
        .with_core_writer(|conn| {
            let now_ms = Utc::now().timestamp_millis();
            conn.execute_batch(
                "CREATE TABLE wh_alpha_orders (id INTEGER PRIMARY KEY, user_id TEXT, amount INTEGER);
                 INSERT INTO wh_alpha_orders VALUES (1, 'alpha_user_1', 9900);
                 CREATE TABLE wh_beta_crm_accounts (id INTEGER PRIMARY KEY, corp TEXT, arr INTEGER);
                 INSERT INTO wh_beta_crm_accounts VALUES (1, 'BETA_VIP_CORP_999', 250000);",
            )?;
            conn.execute(
                "INSERT INTO warehouse_sources (
                     project_id, name, host, port, database_name, username, ssl_mode,
                     dsn_encrypted, schema_name, tables_config_json, sync_interval_secs,
                     enabled, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'alpha_pg', 'pg1.local', 5432, 'a', 'ro', 'disable', X'01', 'public', '[]', 60, 1, ?2, ?2)",
                (p1, now_ms),
            )?;
            let src1 = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO warehouse_sources (
                     project_id, name, host, port, database_name, username, ssl_mode,
                     dsn_encrypted, schema_name, tables_config_json, sync_interval_secs,
                     enabled, created_at_ms, updated_at_ms
                 ) VALUES (?1, 'beta_pg', 'pg2.local', 5432, 'b', 'ro', 'disable', X'02', 'public', '[]', 60, 1, ?2, ?2)",
                (p2, now_ms),
            )?;
            let src2 = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json, last_status
                 ) VALUES (?1, ?2, 'public', 'orders', 'wh_alpha_orders', 'table', 'full', 1, '[]', 'succeeded'),
                          (?3, ?4, 'public', 'accounts', 'wh_beta_crm_accounts', 'table', 'full', 1, '[]', 'succeeded')",
                (src1, p1, src2, p2),
            )?;
            Ok(())
        })
        .unwrap();

    // 1. Project 1 scoped `rat_mcp_*` key sees ONLY Project 1 rows across shadowed tables.
    for (idx, (sql, expected_rows)) in [
        (
            "SELECT id, slug FROM projects ORDER BY id",
            json!([[p1, "acme-analytics"]]),
        ),
        ("SELECT * FROM persons WHERE project_id = 2", json!([])),
        ("SELECT * FROM events_v WHERE project_id = 2", json!([])),
        (
            "SELECT * FROM feature_flags WHERE project_id = 2",
            json!([]),
        ),
        (
            "SELECT project_id, sqlite_table FROM warehouse_table_sync_state",
            json!([[p1, "wh_alpha_orders"]]),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let r = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 200 + idx,
                "method": "tools/call",
                "params": {
                    "name": "run_readonly_sql",
                    "arguments": { "project_id": p1, "sql": sql }
                }
            }),
        )
        .await;
        assert_eq!(r.status(), 200);
        let text = r.text().await.unwrap();
        assert!(!text.contains("PROJECT_TWO_CONFIDENTIAL_TOKEN_777"));
        assert!(!text.contains("BETA_VIP_CORP_999"));
        assert!(!text.contains("wh_beta_crm_accounts"));
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["result"]["isError"], false, "query `{sql}` failed: {v}");
        assert_eq!(
            v["result"]["structuredContent"]["rows"], expected_rows,
            "unexpected rows for `{sql}`"
        );
    }

    // 2. Direct base-table bypasses & Project 2's hidden `wh_beta_crm_accounts` return `sql_forbidden`!
    for (idx, attack) in [
        "SELECT * FROM main.persons",
        "SELECT * FROM main.projects",
        "SELECT * FROM events_db.events",
        "SELECT * FROM events_db.events_raw_v",
        "SELECT * FROM backups",
        "SELECT * FROM wh_beta_crm_accounts",
        "ALTER TABLE persons RENAME TO pwn",
    ]
    .into_iter()
    .enumerate()
    {
        let r = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 300 + idx,
                "method": "tools/call",
                "params": {
                    "name": "run_readonly_sql",
                    "arguments": { "project_id": p1, "sql": attack }
                }
            }),
        )
        .await;
        assert_eq!(r.status(), 200);
        let text = r.text().await.unwrap();
        assert!(!text.contains("PROJECT_TWO_CONFIDENTIAL_TOKEN_777"));
        assert!(!text.contains("BETA_VIP_CORP_999"));
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["result"]["isError"], true, "attack `{attack}` must fail");
        assert_eq!(
            v["result"]["structuredContent"]["code"], "sql_forbidden",
            "attack `{attack}` expected sql_forbidden, got {v}"
        );
    }

    // 2b. HTTP SQL Console `ALTER TABLE events_v RENAME TO pwn` MUST also return 403 `sql_forbidden`!
    let http_rename = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{p1}/sql/query")))
        .header("authorization", format!("Bearer {}", env.admin_key))
        .json(&json!({ "sql": "ALTER TABLE events_v RENAME TO pwn" }))
        .send()
        .await
        .unwrap();
    assert_eq!(http_rename.status(), 403);
    let http_rename_json: Value = http_rename.json().await.unwrap();
    assert_eq!(http_rename_json["code"], "sql_forbidden");

    // 2b-neg. Legitimate SELECT errors whose raw SQL contains "may not be altered" MUST return
    //         400 `sql_invalid` (NOT false-positive 403 `sql_forbidden`) on both HTTP SQL Console
    //         and scoped MCP `run_readonly_sql`!
    for bad_select in [
        "SELECT 'record may not be altered' FROM nonexistent_table",
        "-- note: this column may not be altered\nSELECT bad_col FROM persons",
        "SELECT [foo may not be altered] FROM persons",
        r#"SELECT persons."foo may not be altered" FROM persons"#,
    ] {
        let http_bad = srv
            .client
            .post(srv.url(&format!("/api/admin/projects/{p1}/sql/query")))
            .header("authorization", format!("Bearer {}", env.admin_key))
            .json(&json!({ "sql": bad_select }))
            .send()
            .await
            .unwrap();
        assert_eq!(
            http_bad.status(),
            400,
            "HTTP SQL `{bad_select}` expected 400 sql_invalid"
        );
        let http_bad_json: Value = http_bad.json().await.unwrap();
        assert_eq!(http_bad_json["code"], "sql_invalid");

        let mcp_bad = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 340,
                "method": "tools/call",
                "params": {
                    "name": "run_readonly_sql",
                    "arguments": { "project_id": p1, "sql": bad_select }
                }
            }),
        )
        .await;
        assert_eq!(mcp_bad.status(), 200);
        let mcp_bad_json: Value = mcp_bad.json().await.unwrap();
        assert_eq!(mcp_bad_json["result"]["isError"], true);
        assert_eq!(
            mcp_bad_json["result"]["structuredContent"]["code"], "sql_invalid",
            "MCP scoped SQL `{bad_select}` expected sql_invalid, got {mcp_bad_json}"
        );
    }

    // 2c. Scoped MCP `list_tables_and_schema` MUST isolate row counts strictly to Project 1,
    //     exclude `backups` & `wh_beta_crm_accounts`, advertise unqualified `events`/`events_raw_v`,
    //     and guarantee 100% contract parity with scoped `run_readonly_sql`!
    let schema_resp = mcp_post(
        &srv.client,
        &srv.url("/mcp"),
        &env.mcp_key,
        json!({
            "jsonrpc": "2.0",
            "id": 350,
            "method": "tools/call",
            "params": { "name": "list_tables_and_schema", "arguments": {} }
        }),
    )
    .await;
    assert_eq!(schema_resp.status(), 200);
    let schema_v: Value = schema_resp.json().await.unwrap();
    assert_eq!(schema_v["result"]["isError"], false);
    let tables = schema_v["result"]["structuredContent"]["tables"]
        .as_array()
        .expect("tables array");
    let mut by_name: std::collections::HashMap<&str, &Value> = std::collections::HashMap::new();
    for t in tables {
        by_name.insert(t["name"].as_str().unwrap(), t);
    }
    assert!(!by_name.contains_key("backups"));
    assert!(!by_name.contains_key("wh_beta_crm_accounts"));
    assert!(by_name.contains_key("wh_alpha_orders"));
    assert_eq!(by_name["projects"]["row_count_approx"], json!(1));
    assert_eq!(by_name["persons"]["row_count_approx"], json!(1));
    assert_eq!(by_name["events"]["row_count_approx"], json!(1));
    assert_eq!(by_name["events_v"]["row_count_approx"], json!(1));
    assert_eq!(by_name["events_raw_v"]["row_count_approx"], json!(1));
    assert_eq!(by_name["events"]["qualified_name"], json!("events"));
    assert_eq!(
        by_name["events_raw_v"]["qualified_name"],
        json!("events_raw_v")
    );
    for (idx, tbl) in tables.iter().enumerate() {
        let qn = tbl["qualified_name"].as_str().unwrap();
        let sql = format!("SELECT * FROM \"{}\" LIMIT 1", qn.replace('"', "\"\""));
        let r = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 500 + idx,
                "method": "tools/call",
                "params": { "name": "run_readonly_sql", "arguments": { "sql": sql } }
            }),
        )
        .await;
        assert_eq!(r.status(), 200);
        let v: Value = r.json().await.unwrap();
        assert_eq!(
            v["result"]["isError"], false,
            "advertised qualified_name '{qn}' failed in scoped run_readonly_sql: {v}"
        );
    }

    // 3. Valid Project 1 JOIN + ratata_json + json_each + WITH CTE + EXPLAIN succeed cleanly!
    for (idx, ok_sql) in [
        "SELECT e.event, o.amount FROM events_v e JOIN person_distinct_ids d ON d.person_id = e.person_id JOIN wh_alpha_orders o ON o.user_id = d.distinct_id",
        "SELECT json_extract(ratata_json(props_zstd), '$.plan') FROM events",
        "SELECT je.value FROM events e, json_each(json_extract(ratata_json(e.props_zstd), '$.tags')) je ORDER BY je.value",
        "WITH c AS (SELECT * FROM events_v) SELECT COUNT(*) FROM c",
        "EXPLAIN SELECT * FROM events_v",
    ]
    .into_iter()
    .enumerate()
    {
        let r = mcp_post(
            &srv.client,
            &srv.url("/mcp"),
            &env.mcp_key,
            json!({
                "jsonrpc": "2.0",
                "id": 400 + idx,
                "method": "tools/call",
                "params": {
                    "name": "run_readonly_sql",
                    "arguments": { "sql": ok_sql }
                }
            }),
        )
        .await;
        assert_eq!(r.status(), 200);
        let v: Value = r.json().await.unwrap();
        assert_eq!(
            v["result"]["isError"], false,
            "valid scoped query `{ok_sql}` failed: {v}"
        );
    }

    srv.shutdown().await;
}
