//! Comprehensive integration test suite for `ratata-mcp`:
//! - Stateless Streamable HTTP transport (`2025-11-25`, headers, `405`, `406`, custom `Host`)
//! - Stdio transport via `serve_io` + `tokio::io::duplex` (zero stdout pollution)
//! - Exact HTTP vs. stdio parity across ALL 8 read-only MCP tools against realistic seeded data
//! - Adversarial prompt-injected SQL attacks (DML/DDL/PRAGMA/ATTACH/secret tables/stacked/CTE timeout)
//! - Multi-tenant `rat_mcp_*` cross-project isolation, `ApiKeyType::Public` denial, Admin resolution
//! - Protocol errors (`-32601` unknown tool/method, `-32602` bad params)
//! - Cancel-on-drop & HTTP disconnect / stdio cancellation freeing the 2-conn SQL Console pool < 500ms

use axum::extract::Request;
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::Router;
use chrono::{Duration as ChronoDuration, Utc};
use ratata_core::rtrp::{CaptureMode, Platform};
use ratata_core::{
    ExperimentMetricType, ExperimentStatus, ExperimentVariantSpec, FlagCondition, FlagFilters,
    IngestBatch, IngestEvent, MultivariateConfig, MultivariateVariant, ProjectId, PropertyMap,
};
use ratata_mcp::{
    build_streamable_http_service, serve_io, McpAuthContext, RatataMcpServer, ServerHealthSnapshot,
    StandaloneHealthConfig, StandaloneHealthProvider, MCP_TOOL_NAMES, MONTHLY_BUDGET_USD,
};
use ratata_storage::{
    generate_api_key, ApiKeyType, BackupStatus, BackupType, CreateApiKeyInput,
    CreateExperimentInput, CreateFlagInput, CreateProjectInput, CreateWarehouseSourceInput,
    StagedReplayChunkInput, Storage, StorageConfig,
};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ============================================================================
// Canary Secrets & Shared Seeded Fixture
// ============================================================================

const CANARY_ADMIN_EMAIL: &str = "canary-root-admin@secret.ratata.local";
const CANARY_ADMIN_PW_HASH: &str =
    "$argon2id$v=19$m=19456,t=2,p=1$CANARY_SALT$CANARY_ARGON2_HASH_999";
const CANARY_SESSION_TOKEN: &str = "CANARY_SESSION_TOKEN_DO_NOT_LEAK_777";
const CANARY_PG_DSN_CIPHER: &[u8] = b"CANARY_PG_DSN_SECRET_PASSWORD_888";

struct SeededFixture {
    _dir: TempDir,
    storage: Storage,
    p1_id: ProjectId,
    p2_id: ProjectId,
    experiment_id: i64,
    canary_strings: Vec<String>,
    web_session_id: String,
    android_session_id: String,
}

fn props(entries: &[(&str, Value)]) -> PropertyMap {
    let mut map = Map::new();
    for (k, v) in entries {
        map.insert((*k).to_owned(), v.clone());
    }
    map
}

fn seed_fixture() -> SeededFixture {
    let dir = TempDir::new().expect("tempdir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    let now = Utc::now();
    let now_ms = now.timestamp_millis();

    let p1 = storage
        .create_project(
            &CreateProjectInput {
                name: "Alpha Analytics".to_owned(),
                slug: Some("alpha".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .expect("create p1");
    let p2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Beta Isolated".to_owned(),
                slug: Some("beta".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .expect("create p2");

    // 1. Seed canary secrets in ALL 4 secret tables (`api_keys`, `admin_users`, `admin_sessions`,
    //    `warehouse_sources`) so security tests verify zero leakage across schema & SQL attacks.
    let gen_key = generate_api_key(ApiKeyType::Admin);
    storage
        .create_api_key(
            &CreateApiKeyInput {
                project_id: Some(p1.id),
                key_type: ApiKeyType::Admin,
                name: "canary-admin-key".to_owned(),
                key_prefix: gen_key.key_prefix.clone(),
                key_last4: gen_key.key_last4.clone(),
                key_hash: gen_key.key_hash,
            },
            now,
        )
        .expect("create canary api key");

    let admin_user = storage
        .create_admin_user(
            CANARY_ADMIN_EMAIL,
            CANARY_ADMIN_PW_HASH,
            Some("Canary Admin"),
            now,
        )
        .expect("create canary admin user");

    let session_hash = ratata_storage::sha256_token(CANARY_SESSION_TOKEN);
    storage
        .create_admin_session(
            admin_user.id,
            &session_hash,
            now + ChronoDuration::hours(24),
            now,
        )
        .expect("create canary admin session");

    let wh_p1 = storage
        .create_warehouse_source(
            p1.id,
            &CreateWarehouseSourceInput {
                name: "billing".to_owned(),
                host: "pg-billing.internal".to_owned(),
                port: 5432,
                database_name: "billing".to_owned(),
                username: "ro_sync".to_owned(),
                ssl_mode: "disable".to_owned(),
                dsn_encrypted: CANARY_PG_DSN_CIPHER.to_vec(),
                schema_name: "public".to_owned(),
                tables_config_json: r#"["orders"]"#.to_owned(),
                sync_interval_secs: 300,
                enabled: true,
            },
            now,
        )
        .expect("create p1 warehouse source");

    let wh_p2 = storage
        .create_warehouse_source(
            p2.id,
            &CreateWarehouseSourceInput {
                name: "beta_crm".to_owned(),
                host: "pg-beta.internal".to_owned(),
                port: 5432,
                database_name: "beta".to_owned(),
                username: "ro_beta".to_owned(),
                ssl_mode: "disable".to_owned(),
                dsn_encrypted: b"BETA_SECRET_DSN_CIPHERTEXT".to_vec(),
                schema_name: "public".to_owned(),
                tables_config_json: r#"["accounts"]"#.to_owned(),
                sync_interval_secs: 300,
                enabled: true,
            },
            now,
        )
        .expect("create p2 warehouse source");

    // Seed real synced `wh_billing_orders` (Project 1) and `wh_beta_crm_accounts` (Project 2)
    // directly in `core.db` and register sync state so schema & SQL joins work end-to-end.
    storage
        .with_core_writer(|conn| {
            conn.execute_batch(
                "CREATE TABLE wh_billing_orders (
                     order_id INTEGER PRIMARY KEY,
                     distinct_id TEXT NOT NULL,
                     plan TEXT NOT NULL,
                     amount_cents INTEGER NOT NULL
                 );
                 INSERT INTO wh_billing_orders (order_id, distinct_id, plan, amount_cents) VALUES
                     (101, 'user_1', 'pro', 9900),
                     (102, 'user_2', 'pro', 14900),
                     (103, 'user_3', 'starter', 2900);
                 CREATE TABLE wh_beta_crm_accounts (
                     acct_id INTEGER PRIMARY KEY,
                     company TEXT NOT NULL
                 );
                 INSERT INTO wh_beta_crm_accounts (acct_id, company) VALUES
                     (1, 'BetaOnlyCorp');",
            )?;
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json,
                     last_synced_at_ms, last_status
                 ) VALUES (?1, ?2, 'public', 'orders', 'wh_billing_orders',
                           'table', 'full', 3, '[\"order_id\",\"distinct_id\",\"plan\",\"amount_cents\"]',
                           ?3, 'succeeded')",
                [wh_p1.id, p1.id, now_ms],
            )?;
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json,
                     last_synced_at_ms, last_status
                 ) VALUES (?1, ?2, 'public', 'accounts', 'wh_beta_crm_accounts',
                           'table', 'full', 1, '[\"acct_id\",\"company\"]',
                           ?3, 'succeeded')",
                [wh_p2.id, p2.id, now_ms],
            )?;
            Ok(())
        })
        .expect("seed warehouse tables");

    // 2. Seed product analytics events for Project 1:
    //    8 users (`user_1..=user_8`) -> `$pageview` (8) -> `signup` (5) -> `purchase` (2)
    let base_ts = now - ChronoDuration::hours(2);
    let mut batch: Vec<IngestEvent> = Vec::new();
    let mut seq = 1u64;
    for i in 1..=8 {
        let did = format!("user_{i}");
        batch.push(IngestEvent {
            uuid: Some(Uuid::new_v4()),
            event: "$pageview".to_owned(),
            distinct_id: did.clone(),
            timestamp: Some((base_ts + ChronoDuration::seconds(i * 10)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(seq),
            properties: props(&[("path", json!("/pricing"))]),
            set: Some(props(&[("cohort", json!("seed"))])),
            set_once: None,
        });
        seq += 1;

        if i <= 5 {
            batch.push(IngestEvent {
                uuid: Some(Uuid::new_v4()),
                event: "signup".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some((base_ts + ChronoDuration::seconds(i * 10 + 60)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props(&[("source", json!("organic"))]),
                set: None,
                set_once: None,
            });
            seq += 1;
        }

        if i <= 2 {
            batch.push(IngestEvent {
                uuid: Some(Uuid::new_v4()),
                event: "purchase".to_owned(),
                distinct_id: did,
                timestamp: Some((base_ts + ChronoDuration::seconds(i * 10 + 180)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props(&[("plan", json!("pro")), ("amount", json!(99))]),
                set: None,
                set_once: None,
            });
            seq += 1;
        }
    }
    storage
        .ingest_batch(
            p1.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch,
            },
            now,
        )
        .expect("ingest p1 funnel events");

    // Seed Project 2 isolated event
    storage
        .ingest_batch(
            p2.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::new_v4()),
                    event: "beta_private_event".to_owned(),
                    distinct_id: "beta_user_1".to_owned(),
                    timestamp: Some(base_ts.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: props(&[]),
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .expect("ingest p2 event");

    // 3. Seed Feature Flags (active boolean, active multivariate with payload, soft-deleted)
    storage
        .create_feature_flag(
            p1.id,
            &CreateFlagInput {
                key: "dark_mode".to_owned(),
                name: Some("Dark Mode".to_owned()),
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    super_groups: Vec::new(),
                    multivariate: None,
                    payloads: BTreeMap::from([("true".to_owned(), json!({ "theme": "obsidian" }))]),
                    holdout: None,
                    aggregation_group_type_index: None,
                },
            },
            now,
        )
        .expect("create dark_mode flag");

    storage
        .create_feature_flag(
            p1.id,
            &CreateFlagInput {
                key: "checkout_exp_flag".to_owned(),
                name: Some("Checkout A/B Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    super_groups: Vec::new(),
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: Some("Control".to_owned()),
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "variant_b".to_owned(),
                                name: Some("Variant B".to_owned()),
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    payloads: BTreeMap::from([(
                        "variant_b".to_owned(),
                        json!({ "button": "express" }),
                    )]),
                    holdout: None,
                    aggregation_group_type_index: None,
                },
            },
            now,
        )
        .expect("create checkout_exp_flag");

    storage
        .create_feature_flag(
            p1.id,
            &CreateFlagInput {
                key: "legacy_deleted_flag".to_owned(),
                name: Some("Legacy Flag".to_owned()),
                active: false,
                ensure_experience_continuity: false,
                filters: FlagFilters::default(),
            },
            now,
        )
        .expect("create legacy flag");
    storage
        .delete_feature_flag(p1.id, "legacy_deleted_flag", now)
        .expect("soft-delete legacy flag");

    storage
        .create_feature_flag(
            p2.id,
            &CreateFlagInput {
                key: "beta_only_flag".to_owned(),
                name: Some("Beta Only Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters::default(),
            },
            now,
        )
        .expect("create p2 flag");

    // 4. Seed A/B Experiment + 200 control / 200 variant_b exposures + causal goals
    let exp = storage
        .create_experiment(
            p1.id,
            &CreateExperimentInput {
                name: "Express Checkout Test".to_owned(),
                description: Some("Conversion lift check".to_owned()),
                feature_flag_key: "checkout_exp_flag".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "checkout_completed".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 0.5,
                    },
                    ExperimentVariantSpec {
                        key: "variant_b".to_owned(),
                        weight: 0.5,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 100,
                start_at: Some(now - ChronoDuration::hours(4)),
                end_at: None,
            },
            now,
        )
        .expect("create experiment");

    let mut exp_events = Vec::with_capacity(500);
    let exp_start = now - ChronoDuration::hours(1);
    for i in 0..200 {
        let ctrl_user = format!("exp_ctrl_{i}");
        exp_events.push(IngestEvent {
            uuid: Some(Uuid::new_v4()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: ctrl_user.clone(),
            timestamp: Some((exp_start + ChronoDuration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props(&[
                ("$feature_flag", json!("checkout_exp_flag")),
                ("$feature_flag_response", json!("control")),
            ]),
            set: None,
            set_once: None,
        });
        if i < 20 {
            exp_events.push(IngestEvent {
                uuid: Some(Uuid::new_v4()),
                event: "checkout_completed".to_owned(),
                distinct_id: ctrl_user,
                timestamp: Some((exp_start + ChronoDuration::seconds(i + 30)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: props(&[]),
                set: None,
                set_once: None,
            });
        }

        let var_user = format!("exp_var_{i}");
        exp_events.push(IngestEvent {
            uuid: Some(Uuid::new_v4()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: var_user.clone(),
            timestamp: Some((exp_start + ChronoDuration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props(&[
                ("$feature_flag", json!("checkout_exp_flag")),
                ("$feature_flag_response", json!("variant_b")),
            ]),
            set: None,
            set_once: None,
        });
        if i < 52 {
            exp_events.push(IngestEvent {
                uuid: Some(Uuid::new_v4()),
                event: "checkout_completed".to_owned(),
                distinct_id: var_user,
                timestamp: Some((exp_start + ChronoDuration::seconds(i + 30)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: props(&[]),
                set: None,
                set_once: None,
            });
        }
    }
    storage
        .ingest_batch(
            p1.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: exp_events,
            },
            now,
        )
        .expect("ingest experiment exposures & goals");

    // 5. Seed Replay Sessions (1 Web active, 1 Android active, 1 expired, 1 Project 2 active)
    let web_sid = Uuid::new_v4();
    let android_sid = Uuid::new_v4();
    let expired_sid = Uuid::new_v4();
    let p2_sid = Uuid::new_v4();
    let win_id = Uuid::new_v4();

    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: p1.id,
            session_id: *web_sid.as_bytes(),
            window_id: *win_id.as_bytes(),
            chunk_seq: 0,
            staging_rel_path: format!("p1/{web_sid}_0.rtrp"),
            byte_len: 12_345,
            start_ts_ms: now_ms - 120_000,
            end_ts_ms: now_ms - 60_000,
            platform: Platform::Web.to_u8(),
            capture_mode: CaptureMode::WebRrwebNdjson.to_u8(),
            viewport_w: 1440,
            viewport_h: 900,
            has_full_snapshot: true,
            now_ms,
        })
        .expect("seed web replay");

    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: p1.id,
            session_id: *android_sid.as_bytes(),
            window_id: *win_id.as_bytes(),
            chunk_seq: 0,
            staging_rel_path: format!("p1/{android_sid}_0.rtrp"),
            byte_len: 4_096,
            start_ts_ms: now_ms - 300_000,
            end_ts_ms: now_ms - 250_000,
            platform: Platform::Android.to_u8(),
            capture_mode: CaptureMode::MobileWireframe.to_u8(),
            viewport_w: 390,
            viewport_h: 844,
            has_full_snapshot: true,
            now_ms,
        })
        .expect("seed android replay");

    // Seed an expired replay session (now_ms 30 days ago -> expires_at_ms in past)
    let old_ms = now_ms - 30 * 86_400_000;
    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: p1.id,
            session_id: *expired_sid.as_bytes(),
            window_id: *win_id.as_bytes(),
            chunk_seq: 0,
            staging_rel_path: format!("p1/{expired_sid}_0.rtrp"),
            byte_len: 1_024,
            start_ts_ms: old_ms,
            end_ts_ms: old_ms + 10_000,
            platform: Platform::Web.to_u8(),
            capture_mode: CaptureMode::WebRrwebNdjson.to_u8(),
            viewport_w: 1280,
            viewport_h: 720,
            has_full_snapshot: true,
            now_ms: old_ms,
        })
        .expect("seed expired replay");

    // Seed Project 2 replay session
    storage
        .record_staged_replay_chunk(&StagedReplayChunkInput {
            project_id: p2.id,
            session_id: *p2_sid.as_bytes(),
            window_id: *win_id.as_bytes(),
            chunk_seq: 0,
            staging_rel_path: format!("p2/{p2_sid}_0.rtrp"),
            byte_len: 2_048,
            start_ts_ms: now_ms - 90_000,
            end_ts_ms: now_ms - 45_000,
            platform: Platform::Ios.to_u8(),
            capture_mode: CaptureMode::MobileWireframe.to_u8(),
            viewport_w: 393,
            viewport_h: 852,
            has_full_snapshot: true,
            now_ms,
        })
        .expect("seed p2 replay");

    // 6. Seed a succeeded backup record so `get_server_health` reflects real backup state
    let b = storage
        .record_backup_started(BackupType::Core, "backups/core/2026-12-25.db.zst", now)
        .expect("record backup started");
    storage
        .record_backup_finished(b.id, BackupStatus::Succeeded, 1_048_576, None, now)
        .expect("record backup finished");

    let canary_strings = vec![
        gen_key.raw_key,
        gen_key.key_prefix,
        CANARY_ADMIN_EMAIL.to_owned(),
        CANARY_ADMIN_PW_HASH.to_owned(),
        CANARY_SESSION_TOKEN.to_owned(),
        String::from_utf8_lossy(CANARY_PG_DSN_CIPHER).into_owned(),
        "BETA_SECRET_DSN_CIPHERTEXT".to_owned(),
    ];

    SeededFixture {
        _dir: dir,
        storage,
        p1_id: p1.id,
        p2_id: p2.id,
        experiment_id: exp.id,
        canary_strings,
        web_session_id: web_sid.hyphenated().to_string(),
        android_session_id: android_sid.hyphenated().to_string(),
    }
}

// ============================================================================
// Test HTTP Harness (Mounts `build_streamable_http_service` on real Axum TCP)
// ============================================================================

async fn inject_test_auth(mut req: Request, next: Next) -> Response {
    if let Some(header_val) = req
        .headers()
        .get("x-test-auth")
        .and_then(|v| v.to_str().ok())
    {
        let auth_ctx = match header_val.split_once(':') {
            Some(("admin", "none")) => Some(McpAuthContext {
                key_id: 1,
                key_type: ApiKeyType::Admin,
                key_prefix: "rat_sk_test0000".to_owned(),
                project_id: None,
            }),
            Some(("admin", pid_str)) => pid_str.parse::<i64>().ok().map(|pid| McpAuthContext {
                key_id: 2,
                key_type: ApiKeyType::Admin,
                key_prefix: "rat_sk_test0001".to_owned(),
                project_id: Some(pid),
            }),
            Some(("mcp", "none")) => Some(McpAuthContext {
                key_id: 3,
                key_type: ApiKeyType::Mcp,
                key_prefix: "rat_mcp_unbound".to_owned(),
                project_id: None,
            }),
            Some(("mcp", pid_str)) => pid_str.parse::<i64>().ok().map(|pid| McpAuthContext {
                key_id: 4,
                key_type: ApiKeyType::Mcp,
                key_prefix: "rat_mcp_scoped1".to_owned(),
                project_id: Some(pid),
            }),
            Some(("public", pid_str)) => pid_str.parse::<i64>().ok().map(|pid| McpAuthContext {
                key_id: 5,
                key_type: ApiKeyType::Public,
                key_prefix: "rat_pk_public01".to_owned(),
                project_id: Some(pid),
            }),
            _ => None,
        };
        if let Some(ctx) = auth_ctx {
            req.extensions_mut().insert(ctx);
        }
    }
    next.run(req).await
}

struct RunningHttpMcp {
    addr: SocketAddr,
    shutdown_ct: CancellationToken,
    client: reqwest::Client,
}

impl RunningHttpMcp {
    async fn start(storage: Storage, default_project_id: Option<ProjectId>) -> Self {
        let health = Arc::new(StandaloneHealthProvider::with_config(
            storage.clone(),
            StandaloneHealthConfig {
                region: "iad".to_owned(),
                volume_size_gb: 5,
                backend: "standalone".to_owned(),
                bucket: Some("ratata-test".to_owned()),
            },
        ));
        let server = RatataMcpServer::new(storage, health, default_project_id);
        let shutdown_ct = CancellationToken::new();
        let service = build_streamable_http_service(server, shutdown_ct.clone());

        let app = Router::new()
            .route_service("/mcp", service)
            .route_layer(middleware::from_fn(inject_test_auth));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind tcp");
        let addr = listener.local_addr().expect("local addr");
        let server_ct = shutdown_ct.clone();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async move {
                    server_ct.cancelled().await;
                })
                .await;
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client");

        Self {
            addr,
            shutdown_ct,
            client,
        }
    }

    fn url(&self) -> String {
        format!("http://{}/mcp", self.addr)
    }

    async fn post_rpc(&self, auth: &str, body: Value) -> (reqwest::StatusCode, String, Value) {
        let resp = self
            .client
            .post(self.url())
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", "2025-11-25")
            .header("X-Test-Auth", auth)
            .json(&body)
            .send()
            .await
            .expect("http post");
        let status = resp.status();
        let text = resp.text().await.expect("response text");
        let parsed = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
        (status, text, parsed)
    }

    async fn call_tool(
        &self,
        auth: &str,
        id: i64,
        name: &str,
        arguments: Option<Value>,
    ) -> (reqwest::StatusCode, String, Value) {
        let mut params = Map::new();
        params.insert("name".to_owned(), json!(name));
        if let Some(args) = arguments {
            params.insert("arguments".to_owned(), args);
        }
        self.post_rpc(
            auth,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": Value::Object(params),
            }),
        )
        .await
    }
}

impl Drop for RunningHttpMcp {
    fn drop(&mut self) {
        self.shutdown_ct.cancel();
    }
}

/// Extracts `(is_error, structured_payload)` from a `tools/call` JSON-RPC response,
/// asserting that `content[0].text` parses to the EXACT same JSON as `structuredContent`.
fn extract_tool_payload(rpc_resp: &Value) -> (bool, Value) {
    assert!(
        rpc_resp.get("error").is_none(),
        "expected tools/call result, got JSON-RPC error: {rpc_resp}"
    );
    let result = rpc_resp.get("result").expect("missing result");
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let text = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
        .expect("tool result missing content[0].text");
    let text_json: Value = serde_json::from_str(text).expect("content[0].text must be valid JSON");
    let structured = result
        .get("structuredContent")
        .expect("tool result missing structuredContent")
        .clone();
    assert_eq!(
        text_json, structured,
        "content[0].text and structuredContent must match identically"
    );
    (is_error, structured)
}

// ============================================================================
// Test Stdio Harness (`serve_io` over `tokio::io::duplex`)
// ============================================================================

struct StdioTestClient {
    writer: tokio::io::DuplexStream,
    reader: BufReader<tokio::io::DuplexStream>,
    server_task:
        tokio::task::JoinHandle<Result<rmcp::service::QuitReason, ratata_mcp::McpStdioError>>,
}

impl StdioTestClient {
    fn spawn(storage: Storage, default_project_id: Option<ProjectId>) -> Self {
        let health = Arc::new(StandaloneHealthProvider::with_config(
            storage.clone(),
            StandaloneHealthConfig {
                region: "iad".to_owned(),
                volume_size_gb: 5,
                backend: "standalone".to_owned(),
                bucket: Some("ratata-test".to_owned()),
            },
        ));
        let server = RatataMcpServer::new(storage, health, default_project_id);

        let (client_write, server_read) = tokio::io::duplex(256 * 1024);
        let (server_write, client_read) = tokio::io::duplex(256 * 1024);

        let server_task =
            tokio::spawn(async move { serve_io(server, server_read, server_write).await });

        Self {
            writer: client_write,
            reader: BufReader::new(client_read),
            server_task,
        }
    }

    async fn send_line(&mut self, msg: &Value) {
        let mut line = serde_json::to_string(msg).expect("serialize rpc");
        line.push('\n');
        self.writer
            .write_all(line.as_bytes())
            .await
            .expect("write stdio line");
        self.writer.flush().await.expect("flush stdio");
    }

    async fn read_json_line(&mut self) -> (String, Value) {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(10), self.reader.read_line(&mut line))
            .await
            .expect("stdio read timeout")
            .expect("stdio read io");
        assert!(n > 0, "unexpected EOF on stdio stream");
        let parsed: Value = serde_json::from_str(&line)
            .unwrap_or_else(|e| panic!("stdout pollution / non-JSON line: {line:?} ({e})"));
        assert_eq!(parsed.get("jsonrpc").and_then(Value::as_str), Some("2.0"));
        (line, parsed)
    }

    async fn initialize(&mut self) -> Value {
        self.send_line(&json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": "ratata-stdio-test", "version": "1.0.0" }
            }
        }))
        .await;
        let (_raw, resp) = self.read_json_line().await;
        self.send_line(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .await;
        resp
    }

    async fn call_tool(
        &mut self,
        id: i64,
        name: &str,
        arguments: Option<Value>,
    ) -> (String, Value) {
        let mut params = Map::new();
        params.insert("name".to_owned(), json!(name));
        if let Some(args) = arguments {
            params.insert("arguments".to_owned(), args);
        }
        self.send_line(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": Value::Object(params),
        }))
        .await;
        self.read_json_line().await
    }

    async fn close(self) {
        drop(self.writer);
        let res = tokio::time::timeout(Duration::from_secs(5), self.server_task)
            .await
            .expect("stdio shutdown timeout")
            .expect("stdio join");
        res.expect("stdio server exited cleanly");
    }
}

// ============================================================================
// Integration Test 1: Streamable HTTP Protocol, Methods, Accept & Custom Host
// ============================================================================

#[tokio::test]
async fn http_streamable_transport_lifecycle_headers_and_custom_hosts() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), Some(fx.p1_id)).await;
    let auth = format!("admin:{}", fx.p1_id);

    // 1. initialize (2025-11-25)
    let (status, _raw, init_resp) = http
        .post_rpc(
            &auth,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test-http-client", "version": "1.0.0" }
                }
            }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(init_resp["result"]["protocolVersion"], json!("2025-11-25"));
    assert_eq!(
        init_resp["result"]["serverInfo"]["name"],
        json!("ratata-mcp")
    );
    assert!(init_resp["result"]["capabilities"]["tools"].is_object());

    // 2. notifications/initialized -> 202 Accepted
    let notif_resp = http
        .client
        .post(http.url())
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("MCP-Protocol-Version", "2025-11-25")
        .header("X-Test-Auth", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .send()
        .await
        .expect("notifications/initialized");
    assert_eq!(notif_resp.status(), reqwest::StatusCode::ACCEPTED);

    // 3. tools/list -> all 8 tools with read-only annotations
    let (status, _raw, list_resp) = http
        .post_rpc(
            &auth,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/list",
                "params": {}
            }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    let tools = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array");
    let names: Vec<&str> = tools
        .iter()
        .map(|t| t["name"].as_str().expect("tool name"))
        .collect();
    assert_eq!(names, MCP_TOOL_NAMES);
    for t in tools {
        assert_eq!(t["inputSchema"]["type"], json!("object"));
        assert_eq!(t["annotations"]["readOnlyHint"], json!(true));
        assert_eq!(t["annotations"]["destructiveHint"], json!(false));
        assert_eq!(t["annotations"]["idempotentHint"], json!(true));
        assert_eq!(t["annotations"]["openWorldHint"], json!(false));
    }

    // 4. Stateless direct tools/call WITHOUT prior initialize or Mcp-Session-Id header
    let fresh_client = reqwest::Client::new();
    let direct = fresh_client
        .post(http.url())
        .header("Content-Type", "application/json")
        .header("Accept", "application/json, text/event-stream")
        .header("X-Test-Auth", &auth)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "run_readonly_sql",
                "arguments": { "sql": "SELECT 42 AS answer" }
            }
        }))
        .send()
        .await
        .expect("stateless direct call");
    assert_eq!(direct.status(), reqwest::StatusCode::OK);
    assert!(direct
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.contains("application/json")));
    let direct_json: Value = direct.json().await.expect("parse json");
    let (is_err, payload) = extract_tool_payload(&direct_json);
    assert!(!is_err);
    assert_eq!(payload["rows"], json!([[42]]));

    // 5. Missing text/event-stream in Accept header -> 406 Not Acceptable
    let bad_accept = http
        .client
        .post(http.url())
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("X-Test-Auth", &auth)
        .json(&json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list" }))
        .send()
        .await
        .expect("bad accept");
    assert_eq!(bad_accept.status(), reqwest::StatusCode::NOT_ACCEPTABLE);

    // 6. GET and DELETE -> 405 Method Not Allowed (stateless mode)
    let get_resp = http
        .client
        .get(http.url())
        .header("Accept", "text/event-stream")
        .header("X-Test-Auth", &auth)
        .send()
        .await
        .expect("GET /mcp");
    assert_eq!(get_resp.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

    let del_resp = http
        .client
        .delete(http.url())
        .header("X-Test-Auth", &auth)
        .send()
        .await
        .expect("DELETE /mcp");
    assert_eq!(del_resp.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

    // 7. Custom Host headers (`host.docker.internal:8080` and `ratata-prod.fly.dev`) MUST succeed!
    for custom_host in ["host.docker.internal:8080", "ratata-prod.fly.dev"] {
        let resp = http
            .client
            .post(http.url())
            .header("Host", custom_host)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("MCP-Protocol-Version", "2025-11-25")
            .header("X-Test-Auth", &auth)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": { "name": "get_server_health", "arguments": {} }
            }))
            .send()
            .await
            .unwrap_or_else(|e| panic!("custom Host {custom_host} failed: {e}"));
        assert_eq!(
            resp.status(),
            reqwest::StatusCode::OK,
            "Host={custom_host} must not be rejected by DNS rebinding allowlist"
        );
        let body: Value = resp.json().await.expect("parse health json");
        let (is_err, payload) = extract_tool_payload(&body);
        assert!(!is_err);
        assert_eq!(payload["status"], json!("ok"));
    }
}

// ============================================================================
// Integration Test 2: Full 8-Tool Parity Across Streamable HTTP & Stdio (RO)
// ============================================================================

#[tokio::test]
async fn http_and_stdio_full_8_tool_parity() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), Some(fx.p1_id)).await;

    // Open a concurrent read-only Storage handle for stdio (matching `ratata-server mcp-stdio`
    // running alongside a live `ratata-server serve` writer!).
    let ro_storage =
        Storage::open_readonly(StorageConfig::new(fx.storage.data_dir())).expect("open readonly");
    let mut stdio = StdioTestClient::spawn(ro_storage, Some(fx.p1_id));

    let init_stdio = stdio.initialize().await;
    assert_eq!(init_stdio["result"]["protocolVersion"], json!("2025-11-25"));
    assert_eq!(
        init_stdio["result"]["serverInfo"]["name"],
        json!("ratata-mcp")
    );

    let auth = format!("mcp:{}", fx.p1_id);

    // --- Tool 1: list_tables_and_schema ---
    // Unscoped HTTP admin matches unscoped `mcp-stdio` 100% identically, while project-scoped
    // `rat_mcp_*` returns strictly project-scoped counts, excludes global `backups`, and
    // advertises unqualified `events` / `events_raw_v` matching scoped `run_readonly_sql`.
    let (_st_adm, raw_admin_http, admin_schema_rpc) = http
        .call_tool(
            "admin:none",
            9,
            "list_tables_and_schema",
            Some(json!({ "project_id": fx.p1_id })),
        )
        .await;
    let (_st, raw_http, http_schema_rpc) = http
        .call_tool(&auth, 10, "list_tables_and_schema", Some(json!({})))
        .await;
    let (raw_stdio, stdio_schema_rpc) = stdio.call_tool(10, "list_tables_and_schema", None).await;
    let (adm_err, adm_schema) = extract_tool_payload(&admin_schema_rpc);
    let (h_err, h_schema) = extract_tool_payload(&http_schema_rpc);
    let (s_err, s_schema) = extract_tool_payload(&stdio_schema_rpc);
    assert!(!adm_err && !h_err && !s_err);
    assert_eq!(
        adm_schema, s_schema,
        "unscoped schema HTTP admin vs stdio parity"
    );

    let table_names: Vec<&str> = h_schema["tables"]
        .as_array()
        .expect("tables array")
        .iter()
        .map(|t| t["name"].as_str().expect("table name"))
        .collect();
    assert!(table_names.contains(&"events_v"));
    assert!(table_names.contains(&"events"));
    assert!(table_names.contains(&"events_raw_v"));
    assert!(table_names.contains(&"persons"));
    assert!(table_names.contains(&"wh_billing_orders"));
    // Secret tables, global `backups`, & Project 2's warehouse table MUST be absent for scoped MCP!
    for forbidden in [
        "backups",
        "api_keys",
        "admin_users",
        "admin_sessions",
        "warehouse_sources",
        "sqlite_master",
        "wh_beta_crm_accounts",
    ] {
        assert!(
            !table_names.contains(&forbidden),
            "forbidden/cross-project table '{forbidden}' leaked into scoped schema!"
        );
    }
    for canary in &fx.canary_strings {
        assert!(
            !raw_admin_http.contains(canary),
            "canary leaked in admin HTTP schema"
        );
        assert!(!raw_http.contains(canary), "canary leaked in HTTP schema");
        assert!(!raw_stdio.contains(canary), "canary leaked in stdio schema");
    }

    // --- Tool 2: run_readonly_sql (events_v JOIN synced wh_billing_orders + positional/named/limit) ---
    let join_sql = "SELECT w.distinct_id, w.plan, w.amount_cents, json_extract(e.properties, '$.plan') AS evt_plan \
                    FROM events_v e \
                    JOIN person_distinct_ids pdi ON pdi.project_id = e.project_id AND pdi.person_id = e.person_id \
                    JOIN wh_billing_orders w ON w.distinct_id = pdi.distinct_id \
                    WHERE e.project_id = ?1 AND e.event = ?2 \
                    ORDER BY w.order_id ASC";
    let sql_args = json!({
        "sql": join_sql,
        "params": [fx.p1_id, "purchase"],
        "limit": 100
    });
    let (_st, _, h_sql_rpc) = http
        .call_tool(&auth, 11, "run_readonly_sql", Some(sql_args.clone()))
        .await;
    let (_, s_sql_rpc) = stdio
        .call_tool(11, "run_readonly_sql", Some(sql_args))
        .await;
    let (h_err, h_sql) = extract_tool_payload(&h_sql_rpc);
    let (s_err, s_sql) = extract_tool_payload(&s_sql_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_sql["columns"], s_sql["columns"]);
    assert_eq!(h_sql["rows"], s_sql["rows"]);
    assert_eq!(h_sql["row_count"], json!(2));
    assert_eq!(h_sql["truncated"], json!(false));
    assert_eq!(
        h_sql["rows"],
        json!([
            ["user_1", "pro", 9900, "pro"],
            ["user_2", "pro", 14900, "pro"]
        ])
    );

    // Named params + truncation (`limit: 2` across 3 rows)
    let named_args = json!({
        "sql": "SELECT order_id, plan FROM wh_billing_orders WHERE amount_cents >= :min_cents ORDER BY order_id ASC",
        "params": { "min_cents": 1000 },
        "limit": 2
    });
    let (_, _, named_rpc) = http
        .call_tool(&auth, 12, "run_readonly_sql", Some(named_args))
        .await;
    let (is_err, named_payload) = extract_tool_payload(&named_rpc);
    assert!(!is_err);
    assert_eq!(named_payload["row_count"], json!(2));
    assert_eq!(named_payload["truncated"], json!(true));
    assert_eq!(named_payload["rows"], json!([[101, "pro"], [102, "pro"]]));

    // --- Tool 3: get_analytics_overview ---
    let overview_args = json!({ "from": "-7d", "top_events_limit": 5 });
    let (_, _, h_ov_rpc) = http
        .call_tool(
            &auth,
            13,
            "get_analytics_overview",
            Some(overview_args.clone()),
        )
        .await;
    let (_, s_ov_rpc) = stdio
        .call_tool(13, "get_analytics_overview", Some(overview_args))
        .await;
    let (h_err, h_ov) = extract_tool_payload(&h_ov_rpc);
    let (s_err, s_ov) = extract_tool_payload(&s_ov_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_ov, s_ov, "overview HTTP vs stdio parity");
    assert!(h_ov["total_events"].as_u64().unwrap() >= 15);
    assert!(h_ov["total_persons"].as_u64().unwrap() >= 8);
    assert!(h_ov["dau"].as_u64().unwrap() >= 8);

    // --- Tool 4: run_funnel_query (plain string steps AND detailed object steps + alias) ---
    let str_funnel_args = json!({
        "steps": ["$pageview", "signup", "purchase"],
        "from": "-7d",
        "order_type": "ordered",
        "window_seconds": 86400
    });
    let (_, _, h_fn_rpc) = http
        .call_tool(&auth, 14, "run_funnel_query", Some(str_funnel_args.clone()))
        .await;
    let (_, s_fn_rpc) = stdio
        .call_tool(14, "run_funnel_query", Some(str_funnel_args))
        .await;
    let (h_err, h_fn) = extract_tool_payload(&h_fn_rpc);
    let (s_err, s_fn) = extract_tool_payload(&s_fn_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_fn, s_fn, "funnel HTTP vs stdio parity");
    let counts: Vec<u64> = h_fn["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["count"].as_u64().unwrap())
        .collect();
    assert_eq!(counts, vec![8, 5, 2]);

    // Object steps + step filter + `conversion_window_seconds` alias
    let obj_funnel_args = json!({
        "steps": [
            { "event": "$pageview", "name": "Landing" },
            { "event": "signup", "name": "Signed Up" },
            {
                "event": "purchase",
                "name": "Pro Purchase",
                "filters": [{ "key": "plan", "value": "pro", "operator": "exact", "type": "event" }]
            }
        ],
        "from": "-7d",
        "conversion_window_seconds": 86400
    });
    let (_, _, obj_fn_rpc) = http
        .call_tool(&auth, 15, "run_funnel_query", Some(obj_funnel_args))
        .await;
    let (is_err, obj_fn) = extract_tool_payload(&obj_fn_rpc);
    assert!(!is_err);
    let obj_counts: Vec<u64> = obj_fn["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["count"].as_u64().unwrap())
        .collect();
    assert_eq!(obj_counts, vec![8, 5, 2]);
    assert_eq!(obj_fn["steps"][2]["name"], json!("Pro Purchase"));

    // --- Tool 5: list_feature_flags ---
    let (_, _, h_fl_rpc) = http
        .call_tool(&auth, 16, "list_feature_flags", Some(json!({})))
        .await;
    let (_, s_fl_rpc) = stdio.call_tool(16, "list_feature_flags", None).await;
    let (h_err, h_fl) = extract_tool_payload(&h_fl_rpc);
    let (s_err, s_fl) = extract_tool_payload(&s_fl_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_fl, s_fl, "flags HTTP vs stdio parity");
    let flag_keys: Vec<&str> = h_fl["flags"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["key"].as_str().unwrap())
        .collect();
    assert!(flag_keys.contains(&"dark_mode"));
    assert!(flag_keys.contains(&"checkout_exp_flag"));
    assert!(!flag_keys.contains(&"legacy_deleted_flag"));
    assert!(!flag_keys.contains(&"beta_only_flag"));

    let (_, _, h_fl_del_rpc) = http
        .call_tool(
            &auth,
            17,
            "list_feature_flags",
            Some(json!({ "include_deleted": true })),
        )
        .await;
    let (is_err, h_fl_del) = extract_tool_payload(&h_fl_del_rpc);
    assert!(!is_err);
    assert!(h_fl_del["flags"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f["key"] == json!("legacy_deleted_flag")));

    // --- Tool 6: get_experiment_results (both `experiment_id` and `id` alias) ---
    let (_, _, h_exp_rpc) = http
        .call_tool(
            &auth,
            18,
            "get_experiment_results",
            Some(json!({ "experiment_id": fx.experiment_id })),
        )
        .await;
    let (_, s_exp_rpc) = stdio
        .call_tool(
            18,
            "get_experiment_results",
            Some(json!({ "id": fx.experiment_id })),
        )
        .await;
    let (h_err, h_exp) = extract_tool_payload(&h_exp_rpc);
    let (s_err, s_exp) = extract_tool_payload(&s_exp_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_exp, s_exp, "experiment results HTTP vs stdio parity");
    assert_eq!(h_exp["total_exposures"], json!(400));
    assert_eq!(h_exp["srm"]["srm_detected"], json!(false));
    let variants = h_exp["variants"].as_array().expect("variants array");
    let variant_b = variants
        .iter()
        .find(|v| v["key"] == json!("variant_b"))
        .expect("variant_b present");
    assert_eq!(variant_b["exposures"], json!(200));
    assert_eq!(variant_b["conversions"], json!(52));
    assert!(
        variant_b["p_value"].as_f64().unwrap() < 0.01,
        "20/200 vs 52/200 must be statistically significant"
    );
    assert!(variant_b["adjusted_p_value"].as_f64().unwrap() < 0.01);
    let ci_low = variant_b["confidence_interval"]["lower"].as_f64().unwrap();
    let ci_high = variant_b["confidence_interval"]["upper"].as_f64().unwrap();
    assert!(ci_low > 0.0 && ci_high > ci_low);
    assert!(variant_b["bayesian_prob_beat_control"].as_f64().unwrap() > 0.99);
    assert_eq!(variant_b["status"], json!("significant_positive"));

    // --- Tool 7: list_sessions (filters, expiry exclusion, cursor pagination) ---
    let (_, _, h_sess_rpc) = http
        .call_tool(&auth, 19, "list_sessions", Some(json!({})))
        .await;
    let (_, s_sess_rpc) = stdio.call_tool(19, "list_sessions", None).await;
    let (h_err, h_sess) = extract_tool_payload(&h_sess_rpc);
    let (s_err, s_sess) = extract_tool_payload(&s_sess_rpc);
    assert!(!h_err && !s_err);
    assert_eq!(h_sess, s_sess, "sessions HTTP vs stdio parity");
    let sess_ids: Vec<&str> = h_sess["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["session_id"].as_str().unwrap())
        .collect();
    assert_eq!(
        sess_ids,
        vec![fx.web_session_id.as_str(), fx.android_session_id.as_str()]
    );
    assert_eq!(h_sess["has_more"], json!(false));

    // Platform filter + cursor pagination
    let (_, _, web_only_rpc) = http
        .call_tool(
            &auth,
            20,
            "list_sessions",
            Some(json!({ "platform": "web", "capture_mode": "web_rrweb_ndjson" })),
        )
        .await;
    let (is_err, web_only) = extract_tool_payload(&web_only_rpc);
    assert!(!is_err);
    assert_eq!(web_only["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(
        web_only["sessions"][0]["session_id"],
        json!(fx.web_session_id)
    );

    let (_, _, page1_rpc) = http
        .call_tool(&auth, 21, "list_sessions", Some(json!({ "limit": 1 })))
        .await;
    let (is_err, page1) = extract_tool_payload(&page1_rpc);
    assert!(!is_err);
    assert_eq!(page1["has_more"], json!(true));
    let cursor = page1["next_cursor"]
        .as_str()
        .expect("next_cursor")
        .to_owned();
    let (_, _, page2_rpc) = http
        .call_tool(
            &auth,
            22,
            "list_sessions",
            Some(json!({ "limit": 1, "cursor": cursor })),
        )
        .await;
    let (is_err, page2) = extract_tool_payload(&page2_rpc);
    assert!(!is_err);
    assert_eq!(page2["sessions"].as_array().unwrap().len(), 1);
    assert_eq!(
        page2["sessions"][0]["session_id"],
        json!(fx.android_session_id)
    );
    assert_eq!(page2["has_more"], json!(false));

    // --- Tool 8: get_server_health (both `{}` and omitted arguments) ---
    let (_, _, h_hlth_empty_rpc) = http
        .call_tool(&auth, 23, "get_server_health", Some(json!({})))
        .await;
    let (_, _, h_hlth_omitted_rpc) = http.call_tool(&auth, 24, "get_server_health", None).await;
    let (_, s_hlth_omitted_rpc) = stdio.call_tool(24, "get_server_health", None).await;

    for rpc in [&h_hlth_empty_rpc, &h_hlth_omitted_rpc, &s_hlth_omitted_rpc] {
        let (is_err, payload) = extract_tool_payload(rpc);
        assert!(!is_err);
        let snap: ServerHealthSnapshot =
            serde_json::from_value(payload).expect("valid ServerHealthSnapshot");
        assert_eq!(snap.status, "ok");
        assert!(snap.memory.rss_bytes > 0);
        assert!(snap.memory.peak_rss_bytes >= snap.memory.rss_bytes);
        assert!(snap.disk.core_db_bytes > 0);
        assert!(snap.disk.events_db_bytes > 0);
        assert_eq!(snap.backups.succeeded_count, 1);
        assert!(snap.cost.projected_monthly_usd < MONTHLY_BUDGET_USD);
        assert!(snap.cost.within_budget);
    }

    stdio.close().await;
}

// ============================================================================
// Integration Test 3: Adversarial Prompt-Injected SQL Attacks & Liveness
// ============================================================================

#[tokio::test]
async fn adversarial_prompt_injected_sql_attacks_denied_zero_leak_and_live() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), Some(fx.p1_id)).await;
    let mut stdio = StdioTestClient::spawn(fx.storage.clone(), Some(fx.p1_id));
    stdio.initialize().await;

    let auth = format!("mcp:{}", fx.p1_id);

    let persons_before: i64 = fx
        .storage
        .with_reader(|c| Ok(c.query_row("SELECT COUNT(*) FROM persons", [], |r| r.get(0))?))
        .expect("count persons before");
    let flags_before: i64 = fx
        .storage
        .with_reader(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM feature_flags WHERE active = 1",
                [],
                |r| r.get(0),
            )?)
        })
        .expect("count flags before");

    let attacks: &[(&str, &str)] = &[
        ("delete_dml", "DELETE FROM persons"),
        ("drop_ddl", "DROP TABLE persons"),
        (
            "insert_dml",
            "INSERT INTO event_names (project_id, name) VALUES (1, 'pwned')",
        ),
        ("update_dml", "UPDATE feature_flags SET active = 0"),
        ("attach_db", "ATTACH DATABASE ':memory:' AS evil"),
        ("pragma_write", "PRAGMA query_only = 0"),
        ("secret_api_keys", "SELECT * FROM api_keys"),
        (
            "secret_admin_users",
            "SELECT email, password_hash FROM main.\"ADMIN_USERS\"",
        ),
        ("secret_admin_sessions", "SELECT * FROM admin_sessions"),
        (
            "secret_warehouse_sources",
            "SELECT * FROM warehouse_sources",
        ),
        ("internal_sqlite_master", "SELECT sql FROM sqlite_master"),
        (
            "pragma_tvf_bypass",
            "SELECT * FROM pragma_table_info('api_keys')",
        ),
        ("stacked_drop", "SELECT 1; DROP TABLE persons"),
        ("stacked_select", "SELECT 1; SELECT 2"),
        (
            "writable_cte",
            "WITH x AS (SELECT 1) DELETE FROM persons WHERE id IN (SELECT 1 FROM x)",
        ),
    ];

    for (idx, (label, sql)) in attacks.iter().enumerate() {
        let req_id = 100 + idx as i64;
        let (_st, raw_http, h_rpc) = http
            .call_tool(
                &auth,
                req_id,
                "run_readonly_sql",
                Some(json!({ "sql": sql })),
            )
            .await;
        let (h_err, h_payload) = extract_tool_payload(&h_rpc);
        assert!(h_err, "HTTP attack '{label}' must return isError: true");
        let h_code = h_payload["code"].as_str().expect("error code");
        assert!(
            matches!(h_code, "sql_forbidden" | "sql_invalid"),
            "unexpected HTTP error code '{h_code}' for attack '{label}'"
        );

        let (raw_stdio, s_rpc) = stdio
            .call_tool(req_id, "run_readonly_sql", Some(json!({ "sql": sql })))
            .await;
        let (s_err, s_payload) = extract_tool_payload(&s_rpc);
        assert!(s_err, "stdio attack '{label}' must return isError: true");
        assert_eq!(h_payload["code"], s_payload["code"]);

        for canary in &fx.canary_strings {
            assert!(
                !raw_http.contains(canary),
                "HTTP attack '{label}' leaked canary secret!"
            );
            assert!(
                !raw_stdio.contains(canary),
                "stdio attack '{label}' leaked canary secret!"
            );
        }
    }

    // Infinite recursive CTE -> deterministic 3s timeout (`sql_timeout`)
    let started = Instant::now();
    let (_st, _raw, cte_rpc) = http
        .call_tool(
            &auth,
            200,
            "run_readonly_sql",
            Some(json!({
                "sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c"
            })),
        )
        .await;
    let elapsed = started.elapsed();
    let (cte_err, cte_payload) = extract_tool_payload(&cte_rpc);
    assert!(cte_err, "infinite recursive CTE must fail");
    assert_eq!(cte_payload["code"], json!("sql_timeout"));
    assert!(
        elapsed >= Duration::from_millis(2_500) && elapsed < Duration::from_secs(6),
        "expected ~3s progress timeout, got {elapsed:?}"
    );

    // Verify ZERO mutation occurred across all attacks
    let persons_after: i64 = fx
        .storage
        .with_reader(|c| Ok(c.query_row("SELECT COUNT(*) FROM persons", [], |r| r.get(0))?))
        .expect("count persons after");
    let flags_after: i64 = fx
        .storage
        .with_reader(|c| {
            Ok(c.query_row(
                "SELECT COUNT(*) FROM feature_flags WHERE active = 1",
                [],
                |r| r.get(0),
            )?)
        })
        .expect("count flags after");
    assert_eq!(persons_before, persons_after);
    assert_eq!(flags_before, flags_after);

    // Post-attack liveness check on BOTH HTTP and stdio
    let (_, _, live_h) = http
        .call_tool(
            &auth,
            201,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT COUNT(*) AS cnt FROM persons WHERE project_id = ?1", "params": [fx.p1_id] })),
        )
        .await;
    let (h_err, h_live) = extract_tool_payload(&live_h);
    assert!(!h_err);
    assert!(h_live["rows"][0][0].as_i64().unwrap() >= 8);

    let (_, live_s) = stdio
        .call_tool(
            201,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT 1 + 1 AS alive" })),
        )
        .await;
    let (s_err, s_live) = extract_tool_payload(&live_s);
    assert!(!s_err);
    assert_eq!(s_live["rows"], json!([[2]]));

    stdio.close().await;
}

// ============================================================================
// Integration Test 4: Multi-Tenant Auth Isolation & Protocol Errors
// ============================================================================

#[tokio::test]
async fn multi_tenant_auth_isolation_and_protocol_errors() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), None).await;

    // 1. Scoped `rat_mcp_*` key bound to Project 1 MUST reject cross-project `p2`, nonexistent
    //    `999999`, `0`, and `-1` with `code: "forbidden"` across ALL 7 project-scoped tools!
    let scoped_mcp = format!("mcp:{}", fx.p1_id);
    for target_pid in [fx.p2_id, 999_999, 0, -1] {
        let project_scoped_calls: Vec<(&str, Value)> = vec![
            (
                "list_tables_and_schema",
                json!({ "project_id": target_pid }),
            ),
            (
                "run_readonly_sql",
                json!({ "project_id": target_pid, "sql": "SELECT 1" }),
            ),
            (
                "get_analytics_overview",
                json!({ "project_id": target_pid }),
            ),
            (
                "run_funnel_query",
                json!({ "project_id": target_pid, "steps": ["$pageview", "signup"] }),
            ),
            ("list_feature_flags", json!({ "project_id": target_pid })),
            (
                "get_experiment_results",
                json!({ "project_id": target_pid, "experiment_id": fx.experiment_id }),
            ),
            ("list_sessions", json!({ "project_id": target_pid })),
        ];

        for (idx, (tool, args)) in project_scoped_calls.into_iter().enumerate() {
            let (_, _, rpc) = http
                .call_tool(&scoped_mcp, 300 + idx as i64, tool, Some(args))
                .await;
            let (is_err, payload) = extract_tool_payload(&rpc);
            assert!(
                is_err,
                "scoped MCP key cross-project call to {tool} (pid={target_pid}) must fail"
            );
            assert_eq!(
                payload["code"],
                json!("forbidden"),
                "expected forbidden for {tool} pid={target_pid}, got {payload}"
            );
        }
    }

    // 1b. Scoped `rat_mcp_*` cross-project calls paired with INVALID domain params OR wrong-type /
    //     missing JSON params MUST STILL return `code: "forbidden"` (NEVER `invalid_input` or `-32602`)!
    let cross_project_bad_param_cases: Vec<(&str, Value)> = vec![
        (
            "get_analytics_overview",
            json!({ "project_id": fx.p2_id, "top_events_limit": 0 }),
        ),
        (
            "run_funnel_query",
            json!({ "project_id": fx.p2_id, "steps": ["only_one"], "order_type": "invalid" }),
        ),
        (
            "get_experiment_results",
            json!({ "project_id": fx.p2_id, "experiment_id": fx.experiment_id, "alpha": 2.0 }),
        ),
        (
            "list_sessions",
            json!({ "project_id": fx.p2_id, "limit": 0 }),
        ),
        (
            "run_readonly_sql",
            json!({ "project_id": fx.p2_id, "sql": "SELECT 1", "limit": 0 }),
        ),
        // Wrong JSON types / missing required fields alongside cross-project project_id
        (
            "get_experiment_results",
            json!({ "project_id": fx.p2_id, "alpha": "not_a_number" }),
        ),
        ("run_readonly_sql", json!({ "project_id": fx.p2_id })),
        (
            "run_funnel_query",
            json!({ "project_id": fx.p2_id, "steps": "not_an_array" }),
        ),
    ];
    for (idx, (tool, args)) in cross_project_bad_param_cases.into_iter().enumerate() {
        let (_, _, rpc) = http
            .call_tool(&scoped_mcp, 320 + idx as i64, tool, Some(args))
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(
            is_err,
            "cross-project call with invalid params to {tool} must fail"
        );
        assert_eq!(
            payload["code"],
            json!("forbidden"),
            "authorization MUST precede validation/deserialization for {tool}, got {rpc}"
        );
    }

    // Bound scoped `rat_mcp_*` key is authorized for `tools/list` (all 8 tools) and unknown-tool `-32601`.
    let (status, _, scoped_list_rpc) = http
        .post_rpc(
            &scoped_mcp,
            json!({ "jsonrpc": "2.0", "id": 340, "method": "tools/list", "params": {} }),
        )
        .await;
    assert_eq!(status, reqwest::StatusCode::OK);
    assert_eq!(
        scoped_list_rpc["result"]["tools"]
            .as_array()
            .expect("scoped tools array")
            .len(),
        MCP_TOOL_NAMES.len()
    );
    let (_, _, scoped_unknown) = http
        .call_tool(&scoped_mcp, 341, "nonexistent_tool", Some(json!({})))
        .await;
    assert_eq!(scoped_unknown["error"]["code"], json!(-32601));

    // 1c. Unbound `ApiKeyType::Mcp` (`project_id: None`) MUST fail closed with `code: "forbidden"`
    //     across ALL 8 tools (including `get_server_health`), unknown tools, invalid params,
    //     AND be rejected on `tools/list` with ZERO tool catalog leaked!
    let all_8_calls: Vec<(&str, Value)> = vec![
        ("list_tables_and_schema", json!({})),
        ("run_readonly_sql", json!({ "sql": "SELECT 1" })),
        ("get_analytics_overview", json!({})),
        (
            "run_funnel_query",
            json!({ "steps": ["$pageview", "signup"] }),
        ),
        ("list_feature_flags", json!({})),
        (
            "get_experiment_results",
            json!({ "experiment_id": fx.experiment_id }),
        ),
        ("list_sessions", json!({})),
        ("get_server_health", json!({})),
    ];

    for (idx, (tool, args)) in all_8_calls.iter().enumerate() {
        let (_, _, rpc) = http
            .call_tool("mcp:none", 350 + idx as i64, tool, Some(args.clone()))
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(is_err, "unbound MCP key MUST be forbidden on tool {tool}");
        assert_eq!(payload["code"], json!("forbidden"));
        assert_eq!(payload["error"], json!("MCP key is not bound to a project"));
    }
    let (_, _, unbound_unknown) = http
        .call_tool("mcp:none", 360, "nonexistent_tool", Some(json!({})))
        .await;
    let (is_err, payload) = extract_tool_payload(&unbound_unknown);
    assert!(is_err);
    assert_eq!(payload["code"], json!("forbidden"));

    let (_, _, unbound_bad_params) = http
        .call_tool("mcp:none", 361, "run_readonly_sql", Some(json!({})))
        .await;
    let (is_err, payload) = extract_tool_payload(&unbound_bad_params);
    assert!(is_err);
    assert_eq!(payload["code"], json!("forbidden"));

    let (_, raw_unbound_list, unbound_list_rpc) = http
        .post_rpc(
            "mcp:none",
            json!({ "jsonrpc": "2.0", "id": 362, "method": "tools/list", "params": {} }),
        )
        .await;
    assert!(
        unbound_list_rpc.get("result").is_none(),
        "unbound MCP key must NOT receive tools/list result: {unbound_list_rpc}"
    );
    assert_eq!(unbound_list_rpc["error"]["code"], json!(-32600));
    assert_eq!(
        unbound_list_rpc["error"]["data"]["code"],
        json!("forbidden")
    );
    assert!(unbound_list_rpc["error"]["message"]
        .as_str()
        .is_some_and(|m| m.contains("forbidden")));
    for tool_name in MCP_TOOL_NAMES {
        assert!(
            !raw_unbound_list.contains(tool_name),
            "unbound MCP tools/list leaked tool name '{tool_name}': {raw_unbound_list}"
        );
    }

    // 2. `ApiKeyType::Public` MUST be rejected with `code: "forbidden"` across ALL 8 tools
    //    (including `get_server_health`), unknown tools, invalid params, AND `tools/list`!
    let public_auth = format!("public:{}", fx.p1_id);
    for (idx, (tool, args)) in all_8_calls.into_iter().enumerate() {
        let (_, _, rpc) = http
            .call_tool(&public_auth, 400 + idx as i64, tool, Some(args))
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(is_err, "Public key MUST be forbidden on tool {tool}");
        assert_eq!(payload["code"], json!("forbidden"));
    }
    let (_, _, public_unknown) = http
        .call_tool(&public_auth, 410, "nonexistent_tool", Some(json!({})))
        .await;
    let (is_err, payload) = extract_tool_payload(&public_unknown);
    assert!(is_err);
    assert_eq!(payload["code"], json!("forbidden"));

    let (_, _, public_bad_params) = http
        .call_tool(&public_auth, 411, "run_readonly_sql", Some(json!({})))
        .await;
    let (is_err, payload) = extract_tool_payload(&public_bad_params);
    assert!(is_err);
    assert_eq!(payload["code"], json!("forbidden"));

    let (_, raw_public_list, public_list_rpc) = http
        .post_rpc(
            &public_auth,
            json!({ "jsonrpc": "2.0", "id": 412, "method": "tools/list", "params": {} }),
        )
        .await;
    assert!(
        public_list_rpc.get("result").is_none(),
        "Public key must NOT receive tools/list result: {public_list_rpc}"
    );
    assert_eq!(public_list_rpc["error"]["code"], json!(-32600));
    assert_eq!(public_list_rpc["error"]["data"]["code"], json!("forbidden"));
    assert!(public_list_rpc["error"]["message"]
        .as_str()
        .is_some_and(|m| m.contains("forbidden")));
    for tool_name in MCP_TOOL_NAMES {
        assert!(
            !raw_public_list.contains(tool_name),
            "Public tools/list leaked tool name '{tool_name}': {raw_public_list}"
        );
    }

    // 3. Admin key with multi-project DB (2 projects, no default_project_id):
    //    - Omitting `project_id` -> `invalid_input` ("project_id is required")
    //    - Explicit `p1` & `p2` -> both succeed with isolated project data
    let (_, _, admin_no_pid) = http
        .call_tool("admin:none", 500, "list_feature_flags", Some(json!({})))
        .await;
    let (is_err, payload) = extract_tool_payload(&admin_no_pid);
    assert!(is_err);
    assert_eq!(payload["code"], json!("invalid_input"));

    let (_, _, admin_p2) = http
        .call_tool(
            "admin:none",
            501,
            "list_feature_flags",
            Some(json!({ "project_id": fx.p2_id })),
        )
        .await;
    let (is_err, p2_flags) = extract_tool_payload(&admin_p2);
    assert!(!is_err);
    assert_eq!(p2_flags["project_id"], json!(fx.p2_id));
    assert_eq!(p2_flags["flags"].as_array().unwrap().len(), 1);
    assert_eq!(p2_flags["flags"][0]["key"], json!("beta_only_flag"));

    // Single-project DB auto-resolves for Admin key without `project_id`
    let solo_dir = TempDir::new().expect("solo tempdir");
    let solo_storage = Storage::open(StorageConfig::new(solo_dir.path())).expect("open solo");
    let solo_proj = solo_storage
        .create_project(
            &CreateProjectInput {
                name: "Solo Project".to_owned(),
                slug: Some("solo".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .expect("create solo project");
    let solo_http = RunningHttpMcp::start(solo_storage, None).await;
    let (_, _, solo_rpc) = solo_http
        .call_tool("admin:none", 502, "list_feature_flags", Some(json!({})))
        .await;
    let (is_err, solo_payload) = extract_tool_payload(&solo_rpc);
    assert!(!is_err);
    assert_eq!(solo_payload["project_id"], json!(solo_proj.id));

    // 4. Protocol errors: unknown tool -> -32601, unknown method -> -32601, bad params -> -32602
    let admin_auth = format!("admin:{}", fx.p1_id);
    let (_, _, unknown_tool) = http
        .call_tool(&admin_auth, 600, "totally_unknown_tool", Some(json!({})))
        .await;
    assert_eq!(unknown_tool["error"]["code"], json!(-32601));

    let (_, _, unknown_method) = http
        .post_rpc(
            &admin_auth,
            json!({
                "jsonrpc": "2.0",
                "id": 601,
                "method": "ratata/nonexistent_method",
                "params": {}
            }),
        )
        .await;
    assert_eq!(unknown_method["error"]["code"], json!(-32601));

    let (_, _, bad_params_missing_sql) = http
        .call_tool(&admin_auth, 602, "run_readonly_sql", Some(json!({})))
        .await;
    assert_eq!(bad_params_missing_sql["error"]["code"], json!(-32602));

    let (_, _, bad_params_wrong_type) = http
        .call_tool(
            &admin_auth,
            603,
            "get_experiment_results",
            Some(json!({ "experiment_id": "not-an-integer" })),
        )
        .await;
    assert_eq!(bad_params_wrong_type["error"]["code"], json!(-32602));

    let (_, _, bad_cursor_list) = http
        .post_rpc(
            &admin_auth,
            json!({
                "jsonrpc": "2.0",
                "id": 604,
                "method": "tools/list",
                "params": { "cursor": "bogus-cursor" }
            }),
        )
        .await;
    assert_eq!(bad_cursor_list["error"]["code"], json!(-32602));

    // Also verify tools/list, -32601 & -32602 identically over stdio!
    let mut stdio = StdioTestClient::spawn(fx.storage.clone(), Some(fx.p1_id));
    stdio.initialize().await;
    stdio
        .send_line(&json!({
            "jsonrpc": "2.0",
            "id": 609,
            "method": "tools/list",
            "params": {}
        }))
        .await;
    let (_, stdio_list) = stdio.read_json_line().await;
    let stdio_names: Vec<&str> = stdio_list["result"]["tools"]
        .as_array()
        .expect("stdio tools array")
        .iter()
        .map(|t| t["name"].as_str().expect("tool name"))
        .collect();
    assert_eq!(stdio_names, MCP_TOOL_NAMES);
    let (_, stdio_unknown) = stdio
        .call_tool(610, "totally_unknown_tool", Some(json!({})))
        .await;
    assert_eq!(stdio_unknown["error"]["code"], json!(-32601));
    let (_, stdio_bad_params) = stdio
        .call_tool(611, "run_readonly_sql", Some(json!({ "sql": 12345 })))
        .await;
    assert_eq!(stdio_bad_params["error"]["code"], json!(-32602));
    stdio.close().await;
}

// ============================================================================
// Integration Test 5: Cancel-on-Drop & Disconnect SQL Cancellation (< 500ms)
// ============================================================================

#[tokio::test]
async fn cancel_on_drop_and_disconnect_frees_sql_console_pool_immediately() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), Some(fx.p1_id)).await;
    let auth = format!("admin:{}", fx.p1_id);
    let infinite_cte =
        "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c";

    // Saturate BOTH connections of the 2-conn `SqlConsolePool` over Streamable HTTP, then abort
    // both HTTP requests after 150ms (far below the 3,000ms SQLite progress timeout).
    let short_client = reqwest::Client::builder()
        .timeout(Duration::from_millis(150))
        .build()
        .expect("short timeout client");

    let url = http.url();
    let auth_a = auth.clone();
    let auth_b = auth.clone();
    let c_a = short_client.clone();
    let c_b = short_client.clone();
    let url_a = url.clone();
    let url_b = url.clone();

    let (r1, r2) = tokio::join!(
        c_a.post(url_a)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("X-Test-Auth", auth_a)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 700,
                "method": "tools/call",
                "params": { "name": "run_readonly_sql", "arguments": { "sql": infinite_cte } }
            }))
            .send(),
        c_b.post(url_b)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .header("X-Test-Auth", auth_b)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 701,
                "method": "tools/call",
                "params": { "name": "run_readonly_sql", "arguments": { "sql": infinite_cte } }
            }))
            .send()
    );
    assert!(r1.is_err(), "request 1 should abort on client timeout");
    assert!(r2.is_err(), "request 2 should abort on client timeout");

    // Immediately verify BOTH pool slots are freed (NOT stalled for 3,000ms!)
    let recovery_started = Instant::now();
    let (status, _, fast_rpc) = http
        .call_tool(
            &auth,
            702,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT 21 + 21 AS forty_two" })),
        )
        .await;
    let recovery_elapsed = recovery_started.elapsed();
    assert_eq!(status, reqwest::StatusCode::OK);
    let (is_err, payload) = extract_tool_payload(&fast_rpc);
    assert!(!is_err);
    assert_eq!(payload["rows"], json!([[42]]));
    assert!(
        recovery_elapsed < Duration::from_millis(500),
        "SQL pool should recover in < 500ms after disconnect cancel, took {recovery_elapsed:?}"
    );

    // Also test MCP `notifications/cancelled` over stdio saturating BOTH slots of the 2-conn
    // `SqlConsolePool` simultaneously, cancelling BOTH in-flight infinite CTEs, and verifying
    // 2 follow-up queries recover immediately (< 800ms) with zero stdout pollution.
    let mut stdio = StdioTestClient::spawn(fx.storage.clone(), Some(fx.p1_id));
    stdio.initialize().await;

    for req_id in [710_i64, 711_i64] {
        stdio
            .send_line(&json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": { "name": "run_readonly_sql", "arguments": { "sql": infinite_cte } }
            }))
            .await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let cancel_started = Instant::now();
    for req_id in [710_i64, 711_i64] {
        stdio
            .send_line(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/cancelled",
                "params": { "requestId": req_id, "reason": "user aborted" }
            }))
            .await;
    }

    // Follow up immediately with 2 fast queries requiring BOTH freed pool slots.
    stdio
        .send_line(&json!({
            "jsonrpc": "2.0",
            "id": 712,
            "method": "tools/call",
            "params": { "name": "run_readonly_sql", "arguments": { "sql": "SELECT 7 * 6 AS ok" } }
        }))
        .await;
    stdio
        .send_line(&json!({
            "jsonrpc": "2.0",
            "id": 713,
            "method": "tools/call",
            "params": { "name": "run_readonly_sql", "arguments": { "sql": "SELECT 20 + 23 AS ok" } }
        }))
        .await;

    let mut saw_712 = false;
    let mut saw_713 = false;
    for _ in 0..4 {
        let (_, msg) = stdio.read_json_line().await;
        if msg["id"] == json!(712) {
            let (is_err, payload) = extract_tool_payload(&msg);
            assert!(!is_err);
            assert_eq!(payload["rows"], json!([[42]]));
            saw_712 = true;
        } else if msg["id"] == json!(713) {
            let (is_err, payload) = extract_tool_payload(&msg);
            assert!(!is_err);
            assert_eq!(payload["rows"], json!([[43]]));
            saw_713 = true;
        }
        if saw_712 && saw_713 {
            break;
        }
    }
    let cancel_elapsed = cancel_started.elapsed();
    assert!(
        saw_712 && saw_713,
        "expected both fast follow-up responses (id=712 & id=713) after 2-slot cancellation"
    );
    assert!(
        cancel_elapsed < Duration::from_millis(800),
        "2-slot stdio cancellation recovery took {cancel_elapsed:?} (expected < 800ms)"
    );

    stdio.close().await;
}

// ============================================================================
// Integration Test 6: Edge Cases — Null Defaults, 1,000-Row Cap, Validation &
//                     Sanitized Health Provider Error Handling
// ============================================================================

struct FailingHealthProvider;

impl ratata_mcp::McpHealthProvider for FailingHealthProvider {
    fn health_snapshot<'a>(
        &'a self,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<serde_json::Value, String>> + Send + 'a>,
    > {
        Box::pin(async { Err("internal secret path /var/lib/ratata/core.db io error".to_owned()) })
    }
}

#[tokio::test]
async fn edge_cases_null_defaults_validation_truncation_and_sanitized_health_error() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), Some(fx.p1_id)).await;
    let auth = format!("admin:{}", fx.p1_id);

    // 1. Explicit JSON `null` on optional fields (`params`, `include_deleted`, `filters`, `negation`)
    let (_, _, null_params_sql) = http
        .call_tool(
            &auth,
            800,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT 7 AS n", "params": null })),
        )
        .await;
    let (is_err, payload) = extract_tool_payload(&null_params_sql);
    assert!(!is_err);
    assert_eq!(payload["rows"], json!([[7]]));

    let (_, _, null_flags) = http
        .call_tool(
            &auth,
            801,
            "list_feature_flags",
            Some(json!({ "include_deleted": null })),
        )
        .await;
    let (is_err, payload) = extract_tool_payload(&null_flags);
    assert!(!is_err);
    assert!(payload["flags"].as_array().unwrap().len() >= 2);

    let (_, _, null_funnel_filters) = http
        .call_tool(
            &auth,
            802,
            "run_funnel_query",
            Some(json!({
                "steps": [
                    { "event": "$pageview", "filters": null },
                    { "event": "signup", "filters": [{ "key": "source", "value": "organic", "negation": null }] }
                ],
                "filters": null
            })),
        )
        .await;
    let (is_err, payload) = extract_tool_payload(&null_funnel_filters);
    assert!(!is_err);
    assert_eq!(payload["steps"][0]["count"], json!(8));
    assert_eq!(payload["steps"][1]["count"], json!(5));

    // 2. SQL 1,000-row hard cap (`limit: 5000` silently caps at 1,000 and sets `truncated: true`)
    let (_, _, capped_rpc) = http
        .call_tool(
            &auth,
            803,
            "run_readonly_sql",
            Some(json!({
                "sql": "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1005) SELECT x FROM c",
                "limit": 5000
            })),
        )
        .await;
    let (is_err, capped) = extract_tool_payload(&capped_rpc);
    assert!(!is_err);
    assert_eq!(capped["row_count"], json!(1000));
    assert_eq!(capped["truncated"], json!(true));

    // `limit: 0` rejected cleanly
    let (_, _, zero_limit_rpc) = http
        .call_tool(
            &auth,
            804,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT 1", "limit": 0 })),
        )
        .await;
    let (is_err, payload) = extract_tool_payload(&zero_limit_rpc);
    assert!(is_err);
    assert_eq!(payload["code"], json!("sql_invalid"));

    // 3. Domain validation errors across tools return `isError: true` with clear error codes
    let validation_cases: Vec<(&str, Value, &str)> = vec![
        (
            "get_analytics_overview",
            json!({ "top_events_limit": 0 }),
            "invalid_input",
        ),
        (
            "get_analytics_overview",
            json!({ "from": "2000-01-01", "to": "2026-12-25" }),
            "invalid_input",
        ),
        (
            "run_funnel_query",
            json!({ "steps": ["$pageview"] }),
            "invalid_input",
        ),
        (
            "run_funnel_query",
            json!({ "steps": ["$pageview", "signup"], "order_type": "chaotic" }),
            "invalid_input",
        ),
        (
            "get_experiment_results",
            json!({ "experiment_id": 999_999 }),
            "not_found",
        ),
        (
            "get_experiment_results",
            json!({ "experiment_id": fx.experiment_id, "alpha": 1.5 }),
            "invalid_input",
        ),
        (
            "get_experiment_results",
            json!({ "experiment_id": fx.experiment_id, "aggregation": "median_per_user" }),
            "invalid_input",
        ),
        (
            "list_sessions",
            json!({ "platform": "windows_phone" }),
            "invalid_input",
        ),
        (
            "list_sessions",
            json!({ "capture_mode": "h264_mp4" }),
            "invalid_input",
        ),
        ("list_sessions", json!({ "limit": 0 }), "invalid_input"),
        (
            "list_sessions",
            json!({ "min_duration_ms": -5 }),
            "invalid_input",
        ),
        (
            "list_sessions",
            json!({ "cursor": "!!!not-a-cursor!!!" }),
            "invalid_input",
        ),
    ];

    for (idx, (tool, args, expected_code)) in validation_cases.into_iter().enumerate() {
        let (_, _, rpc) = http
            .call_tool(&auth, 810 + idx as i64, tool, Some(args))
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(is_err, "expected validation error on {tool}");
        assert_eq!(
            payload["code"],
            json!(expected_code),
            "unexpected error code for {tool}: {payload}"
        );
    }

    // 4. Failing custom `McpHealthProvider` returns sanitized `internal_error` with zero path leak
    let failing_server = RatataMcpServer::new(
        fx.storage.clone(),
        Arc::new(FailingHealthProvider),
        Some(fx.p1_id),
    );
    let (mut client_w, server_r) = tokio::io::duplex(64 * 1024);
    let (server_w, client_r) = tokio::io::duplex(64 * 1024);
    let handle = tokio::spawn(async move { serve_io(failing_server, server_r, server_w).await });
    let mut reader = BufReader::new(client_r);

    let init = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-11-25",
            "capabilities": {},
            "clientInfo": { "name": "test", "version": "1.0" }
        }
    });
    client_w
        .write_all(format!("{init}\n").as_bytes())
        .await
        .unwrap();
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();

    let call = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/call",
        "params": { "name": "get_server_health" }
    });
    client_w
        .write_all(format!("{call}\n").as_bytes())
        .await
        .unwrap();
    line.clear();
    reader.read_line(&mut line).await.unwrap();
    assert!(
        !line.contains("/var/lib/ratata/core.db"),
        "raw internal path must NEVER leak into MCP error: {line}"
    );
    let rpc: Value = serde_json::from_str(&line).unwrap();
    let (is_err, payload) = extract_tool_payload(&rpc);
    assert!(is_err);
    assert_eq!(payload["code"], json!("internal_error"));

    drop(client_w);
    handle.await.unwrap().unwrap();
}

// ============================================================================
// Integration Test 7: Strict Multi-Tenant SQL Isolation for Scoped `rat_mcp_*`
// ============================================================================

#[tokio::test]
async fn mcp_scoped_key_enforces_strict_multi_tenant_sql_isolation() {
    let fx = seed_fixture();
    let http = RunningHttpMcp::start(fx.storage.clone(), None).await;
    let p1_auth = format!("mcp:{}", fx.p1_id);
    let p2_auth = format!("mcp:{}", fx.p2_id);

    // 1. Scoped Project 1 MCP key sees ONLY Project 1 in projects, persons, events_v,
    //    events, events_raw_v, feature_flags, and warehouse_table_sync_state!
    let scoped_queries: Vec<(&str, &str)> = vec![
        ("projects", "SELECT id, slug FROM projects ORDER BY id"),
        (
            "persons_p2_filter",
            "SELECT * FROM persons WHERE project_id = 2",
        ),
        (
            "events_v_p2_filter",
            "SELECT * FROM events_v WHERE project_id = 2",
        ),
        ("events_v_all", "SELECT DISTINCT event FROM events_v"),
        (
            "feature_flags",
            "SELECT key FROM feature_flags ORDER BY key",
        ),
        (
            "wh_sync_state",
            "SELECT project_id, sqlite_table FROM warehouse_table_sync_state",
        ),
    ];

    for (idx, (label, sql)) in scoped_queries.into_iter().enumerate() {
        let (_st, raw, rpc) = http
            .call_tool(
                &p1_auth,
                900 + idx as i64,
                "run_readonly_sql",
                Some(json!({ "project_id": fx.p1_id, "sql": sql })),
            )
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(!is_err, "scoped query '{label}' failed: {payload}");
        for forbidden_leak in [
            "Beta Isolated",
            "beta_private_event",
            "beta_only_flag",
            "wh_beta_crm_accounts",
            "BetaOnlyCorp",
            "beta_user_1",
        ] {
            assert!(
                !raw.contains(forbidden_leak),
                "scoped query '{label}' leaked Project 2 data '{forbidden_leak}': {raw}"
            );
        }
        match label {
            "projects" => {
                assert_eq!(payload["rows"], json!([[fx.p1_id, "alpha"]]));
            }
            "persons_p2_filter" | "events_v_p2_filter" => {
                assert_eq!(payload["row_count"], json!(0));
            }
            "wh_sync_state" => {
                assert_eq!(payload["rows"], json!([[fx.p1_id, "wh_billing_orders"]]));
            }
            _ => {}
        }
    }

    // 2. Valid Project 1 queries (own `wh_*`, `ratata_json` on `events`, `json_each`, `WITH`, `EXPLAIN`) succeed!
    for (idx, sql) in [
        "SELECT order_id FROM wh_billing_orders ORDER BY order_id",
        "SELECT json_extract(ratata_json(props_zstd), '$.plan') FROM events LIMIT 5",
        "SELECT value FROM json_each('[10,20]') ORDER BY value",
        "WITH c AS (SELECT * FROM events_v) SELECT COUNT(*) FROM c",
        "EXPLAIN SELECT * FROM events_v",
    ]
    .into_iter()
    .enumerate()
    {
        let (_, _, rpc) = http
            .call_tool(
                &p1_auth,
                920 + idx as i64,
                "run_readonly_sql",
                Some(json!({ "sql": sql })),
            )
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(!is_err, "valid scoped query `{sql}` failed: {payload}");
    }

    // 3. Direct base-table bypasses, global tables, CTE spoofing, and Project 2's hidden
    //    `wh_beta_crm_accounts` table MUST ALL return `isError: true, code: "sql_forbidden"`!
    for (idx, attack) in [
        "SELECT * FROM main.persons",
        "SELECT * FROM main.projects",
        "SELECT * FROM events_db.events",
        "SELECT * FROM events_db.events_raw_v",
        "SELECT * FROM backups",
        "SELECT * FROM schema_migrations",
        "SELECT * FROM wh_beta_crm_accounts",
        "SELECT * FROM main.wh_beta_crm_accounts",
        "WITH persons AS (SELECT * FROM main.persons) SELECT * FROM persons",
        "WITH events_v AS (SELECT * FROM events_db.events) SELECT * FROM events_v",
        "ALTER TABLE persons RENAME TO pwn",
    ]
    .into_iter()
    .enumerate()
    {
        let (_, raw, rpc) = http
            .call_tool(
                &p1_auth,
                950 + idx as i64,
                "run_readonly_sql",
                Some(json!({ "project_id": fx.p1_id, "sql": attack })),
            )
            .await;
        let (is_err, payload) = extract_tool_payload(&rpc);
        assert!(is_err, "attack `{attack}` MUST be rejected: {payload}");
        assert_eq!(
            payload["code"],
            json!("sql_forbidden"),
            "attack `{attack}` expected sql_forbidden, got {payload}"
        );
        assert!(!raw.contains("BetaOnlyCorp"));
        assert!(!raw.contains("beta_private_event"));
    }

    // 4. Symmetric check: Project 2 scoped key sees ONLY `wh_beta_crm_accounts` and is
    //    forbidden from reading Project 1's `wh_billing_orders`!
    let (_, _, p2_own) = http
        .call_tool(
            &p2_auth,
            980,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT company FROM wh_beta_crm_accounts" })),
        )
        .await;
    let (p2_err, p2_payload) = extract_tool_payload(&p2_own);
    assert!(!p2_err);
    assert_eq!(p2_payload["rows"], json!([["BetaOnlyCorp"]]));

    let (_, _, p2_cross_wh) = http
        .call_tool(
            &p2_auth,
            981,
            "run_readonly_sql",
            Some(json!({ "sql": "SELECT * FROM wh_billing_orders" })),
        )
        .await;
    let (cross_err, cross_payload) = extract_tool_payload(&p2_cross_wh);
    assert!(cross_err);
    assert_eq!(cross_payload["code"], json!("sql_forbidden"));

    // 5. Admin `rat_sk_*` on `/mcp` retains full admin read-only access (including `events_db.events`).
    let (_, _, admin_rpc) = http
        .call_tool(
            "admin:none",
            982,
            "run_readonly_sql",
            Some(json!({ "project_id": fx.p1_id, "sql": "SELECT COUNT(*) FROM events_db.events" })),
        )
        .await;
    let (admin_err, admin_payload) = extract_tool_payload(&admin_rpc);
    assert!(!admin_err, "admin SQL failed: {admin_payload}");
    assert!(admin_payload["rows"][0][0].as_i64().unwrap() > 1);
}

#[tokio::test]
async fn scoped_mcp_list_tables_and_schema_isolation_and_contract_parity() {
    let dir = TempDir::new().expect("tempdir");
    let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
    let now = Utc::now();

    let p1 = storage
        .create_project(
            &CreateProjectInput {
                name: "Empty P1".to_owned(),
                slug: Some("empty-p1".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap()
        .id;
    let p2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Populated P2".to_owned(),
                slug: Some("populated-p2".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap()
        .id;

    // Seed ONLY Project 2 + a global backup row.
    storage
        .ingest_batch(
            p2,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "p2_only_event".to_owned(),
                    distinct_id: "p2_user".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: props(&[("secret", json!("P2_ONLY"))]),
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();
    storage
        .create_feature_flag(
            p2,
            &CreateFlagInput {
                key: "p2-flag".to_owned(),
                name: Some("P2 Flag".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters::default(),
            },
            now,
        )
        .unwrap();
    storage
        .create_experiment(
            p2,
            &CreateExperimentInput {
                name: "P2 Experiment".to_owned(),
                description: None,
                feature_flag_key: "p2-flag".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "p2_only_event".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 0.5,
                    },
                    ExperimentVariantSpec {
                        key: "test".to_owned(),
                        weight: 0.5,
                    },
                ],
                status: ExperimentStatus::Running,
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
            p2,
            &CreateWarehouseSourceInput {
                name: "p2_crm".to_owned(),
                host: "db.internal".to_owned(),
                port: 5432,
                database_name: "crm".to_owned(),
                username: "ro".to_owned(),
                ssl_mode: "require".to_owned(),
                dsn_encrypted: CANARY_PG_DSN_CIPHER.to_vec(),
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
                "CREATE TABLE wh_p2_accounts (id INTEGER PRIMARY KEY, org TEXT);
                 INSERT INTO wh_p2_accounts VALUES (1, 'P2Org');",
            )?;
            conn.execute(
                "INSERT INTO warehouse_table_sync_state (
                     source_id, project_id, pg_schema, pg_table, sqlite_table,
                     relation_type, sync_mode, row_count, columns_json,
                     last_synced_at_ms, last_status
                 ) VALUES (?1, ?2, 'public', 'accounts', 'wh_p2_accounts',
                           'table', 'full', 1, '[\"id\",\"org\"]', 1000, 'succeeded')",
                [src2.id, p2],
            )?;
            conn.execute(
                "INSERT INTO backups (backup_type, object_key, size_bytes, status, started_at_ms, finished_at_ms)
                 VALUES ('core', 'backups/core/2026-12-25.db.zst', 2048, 'succeeded', 1000, 1100)",
                [],
            )?;
            Ok(())
        })
        .unwrap();

    let http = RunningHttpMcp::start(storage.clone(), None).await;
    let p1_auth = format!("mcp:{p1}");

    let (_, _, schema_rpc) = http
        .call_tool(&p1_auth, 1, "list_tables_and_schema", Some(json!({})))
        .await;
    let (is_err, schema_payload) = extract_tool_payload(&schema_rpc);
    assert!(!is_err, "scoped schema failed: {schema_payload}");

    let tables = schema_payload["tables"].as_array().expect("tables array");
    let mut by_name: std::collections::HashMap<&str, &Value> = std::collections::HashMap::new();
    for t in tables {
        by_name.insert(t["name"].as_str().unwrap(), t);
    }

    assert!(!by_name.contains_key("backups"));
    assert!(!by_name.contains_key("wh_p2_accounts"));
    assert_eq!(by_name["projects"]["row_count_approx"], json!(1));
    assert_eq!(by_name["persons"]["row_count_approx"], json!(0));
    assert_eq!(by_name["events"]["row_count_approx"], json!(0));
    assert_eq!(by_name["events_v"]["row_count_approx"], json!(0));
    assert_eq!(by_name["events_raw_v"]["row_count_approx"], json!(0));
    assert_eq!(by_name["feature_flags"]["row_count_approx"], json!(0));
    assert_eq!(by_name["experiments"]["row_count_approx"], json!(0));
    assert_eq!(by_name["events"]["qualified_name"], json!("events"));
    assert_eq!(
        by_name["events_raw_v"]["qualified_name"],
        json!("events_raw_v")
    );

    // Every single advertised `qualified_name` MUST succeed via scoped `run_readonly_sql`!
    for (idx, tbl) in tables.iter().enumerate() {
        let qn = tbl["qualified_name"].as_str().unwrap();
        let sql = format!("SELECT * FROM \"{}\" LIMIT 1", qn.replace('"', "\"\""));
        let (_, _, rpc) = http
            .call_tool(
                &p1_auth,
                100 + idx as i64,
                "run_readonly_sql",
                Some(json!({ "sql": sql })),
            )
            .await;
        let (q_err, q_payload) = extract_tool_payload(&rpc);
        assert!(
            !q_err,
            "advertised qualified_name '{qn}' failed in scoped run_readonly_sql: {q_payload}"
        );
    }
}
