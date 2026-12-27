mod common;

use common::{bootstrap_project_and_keys, extract_session_cookie_header, TestServer};
use ratata_server::ServerConfig;
use reqwest::header;
use serde_json::{json, Value};
use tempfile::TempDir;

#[tokio::test]
async fn healthz_and_auth_status_unauthenticated_and_minimal() {
    let srv = TestServer::start().await;

    let res = srv
        .client
        .get(srv.url("/healthz"))
        .send()
        .await
        .expect("GET /healthz");
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        res.headers()
            .get("x-frame-options")
            .and_then(|v| v.to_str().ok()),
        Some("DENY")
    );
    let body: Value = res.json().await.expect("healthz json");
    assert_eq!(body, json!({ "status": "ok" }));
    assert_eq!(body.as_object().unwrap().len(), 1);

    let status_res = srv
        .client
        .get(srv.url("/api/auth/status"))
        .send()
        .await
        .expect("GET /api/auth/status");
    assert_eq!(status_res.status(), 200);
    let status_json: Value = status_res.json().await.expect("status json");
    assert_eq!(status_json, json!({ "setup_required": true }));

    srv.shutdown().await;
}

#[tokio::test]
async fn full_auth_lifecycle_cookies_tampering_forwarded_https_and_logout() {
    let srv = TestServer::start().await;

    // 1. Validation rejections on /api/auth/setup
    let bad_email = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({ "email": "not-an-email", "password": "valid-password-123" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_email.status(), 400);

    let short_pw = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({ "email": "admin@example.com", "password": "short" }))
        .send()
        .await
        .unwrap();
    assert_eq!(short_pw.status(), 400);

    // 2. Valid setup -> 201 + signed HttpOnly SameSite=Lax cookie
    let setup = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({
            "email": "Owner@Example.com",
            "password": "correct-horse-battery-staple",
            "name": "Owner"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(setup.status(), 201);
    let set_cookie = setup
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .expect("Set-Cookie header")
        .to_owned();
    assert!(set_cookie.contains("HttpOnly"), "{set_cookie}");
    assert!(set_cookie.contains("SameSite=Lax"), "{set_cookie}");
    assert!(set_cookie.contains("Path=/"), "{set_cookie}");
    assert!(set_cookie.contains("Max-Age=604800"), "{set_cookie}");
    assert!(!set_cookie.contains("Secure"), "{set_cookie}");
    let cookie = extract_session_cookie_header(setup.headers()).unwrap();
    let setup_body: Value = setup.json().await.unwrap();
    assert_eq!(setup_body["user"]["email"], "owner@example.com");
    assert_eq!(setup_body["user"]["role"], "admin");

    // 3. Status now reflects setup completed, and second /setup returns 403
    let status: Value = srv
        .client
        .get(srv.url("/api/auth/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status, json!({ "setup_required": false }));

    let second_setup = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({
            "email": "attacker@example.com",
            "password": "attacker-password-123"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(second_setup.status(), 403);

    // 4. /api/auth/me works with valid cookie
    let me = srv
        .client
        .get(srv.url("/api/auth/me"))
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(me.status(), 200);
    let me_json: Value = me.json().await.unwrap();
    assert_eq!(me_json["authenticated"], true);
    assert_eq!(me_json["auth_type"], "session");
    assert_eq!(me_json["user"]["email"], "owner@example.com");

    // 5. Tampered cookie HMAC rejected with 401
    let mut tampered = cookie.clone();
    let last = tampered.pop().unwrap();
    tampered.push(if last == 'a' { 'b' } else { 'a' });
    let tampered_me = srv
        .client
        .get(srv.url("/api/auth/me"))
        .header(header::COOKIE, &tampered)
        .send()
        .await
        .unwrap();
    assert_eq!(tampered_me.status(), 401);

    // 6. Login failures (wrong password + unknown email)
    let bad_pw = srv
        .client
        .post(srv.url("/api/auth/login"))
        .json(&json!({
            "email": "owner@example.com",
            "password": "wrong-password-123"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pw.status(), 401);

    let unknown_email = srv
        .client
        .post(srv.url("/api/auth/login"))
        .json(&json!({
            "email": "nobody@example.com",
            "password": "any-password-123"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown_email.status(), 401);

    // 7. Login with X-Forwarded-Proto: https sets `; Secure`
    let https_login = srv
        .client
        .post(srv.url("/api/auth/login"))
        .header("X-Forwarded-Proto", "https")
        .json(&json!({
            "email": "OWNER@example.com",
            "password": "correct-horse-battery-staple"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(https_login.status(), 200);
    let https_set_cookie = https_login
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(https_set_cookie.contains("Secure"), "{https_set_cookie}");
    let login_cookie = extract_session_cookie_header(https_login.headers()).unwrap();

    // 8. Logout invalidates session immediately in SQLite and clears cookie
    let logout = srv
        .client
        .post(srv.url("/api/auth/logout"))
        .header(header::COOKIE, &login_cookie)
        .header("X-Forwarded-Proto", "https")
        .send()
        .await
        .unwrap();
    assert_eq!(logout.status(), 200);
    let clear_hdr = logout
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(clear_hdr.contains("Max-Age=0"), "{clear_hdr}");
    assert!(clear_hdr.contains("Secure"), "{clear_hdr}");
    let logout_json: Value = logout.json().await.unwrap();
    assert_eq!(logout_json, json!({ "ok": true }));

    // Next request with logged-out cookie MUST return 401
    let after_logout = srv
        .client
        .get(srv.url("/api/auth/me"))
        .header(header::COOKIE, &login_cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(after_logout.status(), 401);

    srv.shutdown().await;
}

#[tokio::test]
async fn concurrent_setup_race_allows_strictly_one_admin() {
    let srv = TestServer::start().await;
    let mut handles = Vec::new();
    for i in 0..8 {
        let client = srv.client.clone();
        let url = srv.url("/api/auth/setup");
        handles.push(tokio::spawn(async move {
            let resp = client
                .post(url)
                .json(&json!({
                    "email": format!("racer{i}@example.com"),
                    "password": "race-password-12345"
                }))
                .send()
                .await
                .unwrap();
            resp.status().as_u16()
        }));
    }

    let mut statuses = Vec::new();
    for h in handles {
        statuses.push(h.await.unwrap());
    }
    let created = statuses.iter().filter(|&&s| s == 201).count();
    let forbidden = statuses.iter().filter(|&&s| s == 403).count();
    assert_eq!(created, 1, "expected exactly 1 winner, got {statuses:?}");
    assert_eq!(forbidden, 7, "expected 7 losers with 403, got {statuses:?}");

    srv.shutdown().await;
}

#[tokio::test]
async fn env_bootstrap_is_idempotent_across_restarts() {
    let tmp = TempDir::new().unwrap();
    let make_cfg = |dir: &std::path::Path| {
        let mut cfg = ServerConfig::new(dir);
        cfg.admin_email = Some("boot@ratata.test".to_owned());
        cfg.admin_password = Some("bootstrap-secret-999".to_owned());
        cfg.encryption_key =
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210".to_owned());
        cfg.enable_background_tasks = false;
        cfg
    };

    let cfg1 = make_cfg(tmp.path());
    let srv1 = TestServer::start_in_dir(tmp, cfg1).await;

    let status: Value = srv1
        .client
        .get(srv1.url("/api/auth/status"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(status["setup_required"], false);

    let login1 = srv1
        .client
        .post(srv1.url("/api/auth/login"))
        .json(&json!({
            "email": "boot@ratata.test",
            "password": "bootstrap-secret-999"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(login1.status(), 200);

    // Shutdown and restart on the SAME data_dir with same env bootstrap vars (idempotent)
    let tmp = srv1.shutdown().await;
    let cfg2 = make_cfg(tmp.path());
    let srv2 = TestServer::start_in_dir(tmp, cfg2).await;

    let login2 = srv2
        .client
        .post(srv2.url("/api/auth/login"))
        .json(&json!({
            "email": "boot@ratata.test",
            "password": "bootstrap-secret-999"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(login2.status(), 200);

    // /setup still forbidden
    let setup_again = srv2
        .client
        .post(srv2.url("/api/auth/setup"))
        .json(&json!({
            "email": "other@ratata.test",
            "password": "other-password-123"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(setup_again.status(), 403);

    srv2.shutdown().await;
}

#[tokio::test]
async fn strict_key_separation_all_4_transports_and_instant_revocation() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    assert!(env.public_key.starts_with("rat_pk_"));
    assert!(env.admin_key.starts_with("rat_sk_"));
    assert!(env.mcp_key.starts_with("rat_mcp_"));

    // GET /keys NEVER exposes plaintext key or key_hash
    let list_keys: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{}/keys", env.project_id)))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let keys_arr = list_keys["keys"].as_array().unwrap();
    assert_eq!(keys_arr.len(), 3);
    let keys_str = serde_json::to_string(&list_keys).unwrap();
    assert!(!keys_str.contains(&env.public_key));
    assert!(!keys_str.contains(&env.admin_key));
    assert!(!keys_str.contains(&env.mcp_key));
    assert!(!keys_str.contains("key_hash"));

    // 1. Public `rat_pk_*` works via ALL 4 transports on /api/v1/capture
    // Transport 1: X-Ratata-Api-Key
    let r1 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({ "event": "t1", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 202);

    // Transport 2: Authorization: Bearer
    let r2 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.public_key))
        .json(&json!({ "event": "t2", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 202);

    // Transport 3: Query string ?api_key=
    let r3 = srv
        .client
        .post(srv.url(&format!("/api/v1/capture?api_key={}", env.public_key)))
        .json(&json!({ "event": "t3", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r3.status(), 202);

    // Transport 4: JSON body "api_key"
    let r4 = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .json(&json!({ "api_key": env.public_key, "event": "t4", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(r4.status(), 202);

    // 2. `rat_sk_*` and `rat_mcp_*` are FORBIDDEN (403) across ALL 4 transports on /api/v1/*
    for bad_key in [&env.admin_key, &env.mcp_key] {
        // Header X-Ratata-Api-Key
        let c1 = srv
            .client
            .post(srv.url("/api/v1/capture"))
            .header("X-Ratata-Api-Key", bad_key)
            .json(&json!({ "event": "x", "distinct_id": "u1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(c1.status(), 403);

        // Header Authorization: Bearer
        let c2 = srv
            .client
            .post(srv.url("/api/v1/batch"))
            .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
            .json(&json!({ "batch": [] }))
            .send()
            .await
            .unwrap();
        assert_eq!(c2.status(), 403);

        // Query ?api_key=
        let c3 = srv
            .client
            .post(srv.url(&format!("/api/v1/flags/evaluate?api_key={bad_key}")))
            .json(&json!({ "distinct_id": "u1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(c3.status(), 403);

        // Body "api_key"
        let c4 = srv
            .client
            .post(srv.url("/api/v1/flags/evaluate"))
            .json(&json!({ "api_key": bad_key, "distinct_id": "u1" }))
            .send()
            .await
            .unwrap();
        assert_eq!(c4.status(), 403);
    }

    // 3. `rat_pk_*` and `rat_mcp_*` are FORBIDDEN (403) on /api/admin/* AND /api/auth/me
    //    via Authorization: Bearer AND via X-Ratata-Api-Key — EVEN WITH a valid session cookie!
    for endpoint in ["/api/admin/projects", "/api/auth/me"] {
        for bad_key in [&env.public_key, &env.mcp_key] {
            let b1 = srv
                .client
                .get(srv.url(endpoint))
                .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
                .header(header::COOKIE, &env.cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(
                b1.status(),
                403,
                "Bearer {bad_key} on {endpoint} must return 403 even with valid cookie"
            );

            let b2 = srv
                .client
                .get(srv.url(endpoint))
                .header("X-Ratata-Api-Key", bad_key)
                .header(header::COOKIE, &env.cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(
                b2.status(),
                403,
                "X-Ratata-Api-Key {bad_key} on {endpoint} must return 403 even with valid cookie"
            );
        }
    }

    // 4. Unauthenticated / unknown keys -> 401
    assert_eq!(
        srv.client
            .get(srv.url("/api/admin/projects"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        srv.client
            .get(srv.url("/api/auth/me"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/capture"))
            .json(&json!({ "event": "no_key", "distinct_id": "u1" }))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/capture"))
            .header(
                "X-Ratata-Api-Key",
                "rat_pk_0000000000000000000000000000000000000000000000000000000000000000"
            )
            .json(&json!({ "event": "bad_key", "distinct_id": "u1" }))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );

    // 5. Admin secret key works on /api/auth/me and /api/admin/projects (and warms KeyCache!)
    let sk_me: Value = srv
        .client
        .get(srv.url("/api/auth/me"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sk_me["authenticated"], true);
    assert_eq!(sk_me["auth_type"], "api_key");

    // 6. Instant revocation: DELETE public key & admin key -> VERY NEXT request returns 401!
    let del_pk = srv
        .client
        .delete(srv.url(&format!(
            "/api/admin/projects/{}/keys/{}",
            env.project_id, env.public_key_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(del_pk.status(), 200);

    let after_revoke_pk = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({ "event": "after_revoke", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(after_revoke_pk.status(), 401);

    let del_sk = srv
        .client
        .delete(srv.url(&format!(
            "/api/admin/projects/{}/keys/{}",
            env.project_id, env.admin_key_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(del_sk.status(), 200);

    let after_revoke_sk = srv
        .client
        .get(srv.url("/api/admin/projects"))
        .header(header::AUTHORIZATION, format!("Bearer {}", env.admin_key))
        .send()
        .await
        .unwrap();
    assert_eq!(after_revoke_sk.status(), 401);

    srv.shutdown().await;
}

#[tokio::test]
async fn cors_cookie_secure_utf8_query_and_background_tasks_shutdown() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.cookie_secure = true;
        cfg.cors_origins = vec!["https://dashboard.ratata.example".to_owned()];
        cfg.enable_background_tasks = true;
        cfg.retention_interval = std::time::Duration::from_secs(3600);
        cfg.pgsync_interval = std::time::Duration::from_secs(3600);
    })
    .await;

    // 1. cookie_secure=true sets `; Secure` even without X-Forwarded-Proto
    let setup = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({
            "email": "secure@ratata.test",
            "password": "secure-cookie-password-123"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(setup.status(), 201);
    let set_cookie = setup
        .headers()
        .get(header::SET_COOKIE)
        .unwrap()
        .to_str()
        .unwrap()
        .to_owned();
    assert!(set_cookie.contains("Secure"), "{set_cookie}");
    let cookie = extract_session_cookie_header(setup.headers()).unwrap();

    // 2. Public CORS preflight allows arbitrary browser origin + X-Ratata-Api-Key
    let pub_opt = srv
        .client
        .request(reqwest::Method::OPTIONS, srv.url("/api/v1/capture"))
        .header(header::ORIGIN, "https://customer-site.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .header(
            header::ACCESS_CONTROL_REQUEST_HEADERS,
            "x-ratata-api-key, content-type, content-encoding",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(pub_opt.status(), 200);
    assert_eq!(
        pub_opt
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );

    // 3. Admin CORS preflight allows configured origin with credentials, rejects evil origin
    let admin_opt_ok = srv
        .client
        .request(reqwest::Method::OPTIONS, srv.url("/api/admin/projects"))
        .header(header::ORIGIN, "https://dashboard.ratata.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
        .send()
        .await
        .unwrap();
    assert_eq!(admin_opt_ok.status(), 200);
    assert_eq!(
        admin_opt_ok
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("https://dashboard.ratata.example")
    );
    assert_eq!(
        admin_opt_ok
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
            .and_then(|v| v.to_str().ok()),
        Some("true")
    );

    let admin_opt_evil = srv
        .client
        .request(reqwest::Method::OPTIONS, srv.url("/api/admin/projects"))
        .header(header::ORIGIN, "https://evil.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
        .send()
        .await
        .unwrap();
    assert!(admin_opt_evil
        .headers()
        .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        .is_none());

    // 4. Create project & verify multi-byte UTF-8 malformed `?from=-7é` returns clean 400 (no panic!)
    let proj: Value = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, &cookie)
        .json(&json!({ "name": "UTF8 Guard Project" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pid = proj["id"].as_i64().unwrap();

    let utf8_bad = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/analytics/overview?from=-7%C3%A9"
        )))
        .header(header::COOKIE, &cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(utf8_bad.status(), 400);

    // 5. Clean shutdown stops background tasks cleanly without hanging
    srv.shutdown().await;
}

#[tokio::test]
async fn pre_deserialization_auth_precedence_duplicate_headers_and_list_keys_json_400() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. Unauthenticated `{}` returns 401 Unauthorized (NOT 400 Bad Request) across all /api/v1/*
    for endpoint in ["/api/v1/capture", "/api/v1/batch", "/api/v1/flags/evaluate"] {
        let resp = srv
            .client
            .post(srv.url(endpoint))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            401,
            "unauth empty object on {endpoint} must return 401 before schema validation"
        );
    }

    // 2. Wrong-scope key in JSON body (even with missing required fields) returns 403 Forbidden!
    for endpoint in ["/api/v1/capture", "/api/v1/batch", "/api/v1/flags/evaluate"] {
        for bad_key in [&env.admin_key, &env.mcp_key] {
            let resp = srv
                .client
                .post(srv.url(endpoint))
                .json(&json!({ "api_key": bad_key }))
                .send()
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                403,
                "wrong-scope body key on {endpoint} must return 403 before schema validation"
            );
        }
    }

    // 3. Dual-credential smuggling: valid header `rat_pk_*` + body `rat_sk_*` -> 403 Forbidden!
    let smuggle = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({
            "api_key": env.admin_key,
            "event": "smuggle",
            "distinct_id": "u1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(smuggle.status(), 403);

    // 4. Duplicate `X-Ratata-Api-Key` or duplicate `Authorization` headers -> 401 Unauthorized!
    let mut dup_x = header::HeaderMap::new();
    dup_x.append(
        header::HeaderName::from_static("x-ratata-api-key"),
        header::HeaderValue::from_str(&env.public_key).unwrap(),
    );
    dup_x.append(
        header::HeaderName::from_static("x-ratata-api-key"),
        header::HeaderValue::from_str(&env.public_key).unwrap(),
    );
    let dup_x_resp = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .headers(dup_x)
        .json(&json!({ "event": "dup", "distinct_id": "u1" }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_x_resp.status(), 401);

    let mut dup_auth = header::HeaderMap::new();
    dup_auth.append(
        header::AUTHORIZATION,
        header::HeaderValue::from_str(&format!("Bearer {}", env.public_key)).unwrap(),
    );
    dup_auth.append(
        header::AUTHORIZATION,
        header::HeaderValue::from_str(&format!("Bearer {}", env.public_key)).unwrap(),
    );
    let dup_auth_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .headers(dup_auth)
        .json(&json!({ "batch": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(dup_auth_resp.status(), 401);

    // 5. Invalid header key + compressed zip-bomb fails immediately with 401 (Phase A pre-body!)
    let bad_hdr_bomb = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header(
            "X-Ratata-Api-Key",
            "rat_pk_invalid00000000000000000000000000000000000000000000000000",
        )
        .header(header::CONTENT_ENCODING, "zstd")
        .header(header::CONTENT_TYPE, "application/json")
        .body(b"corrupt-or-bomb-never-read".to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(bad_hdr_bomb.status(), 401);

    // 6. Unauthenticated >4,096-event batch returns 401 (never deserializes Vec<IngestEvent>)
    let huge_unauth: Vec<Value> = (0..4_097)
        .map(|i| json!({ "event": "e", "distinct_id": format!("u{i}") }))
        .collect();
    let unauth_huge_resp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .json(&json!({ "batch": huge_unauth }))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_huge_resp.status(), 401);

    // 7. GET /api/admin/projects/{pid}/keys?include_revoked=notabool -> structured JSON 400!
    let bad_keys_q = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{}/keys?include_revoked=notabool",
            env.project_id
        )))
        .header(header::COOKIE, &env.cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_keys_q.status(), 400);
    let ct = bad_keys_q
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(
        ct.starts_with("application/json"),
        "expected JSON 400 on invalid list_keys query, got Content-Type: {ct}"
    );
    let err_json: Value = bad_keys_q.json().await.unwrap();
    assert_eq!(err_json["code"], "bad_request");
    assert!(err_json["error"].is_string());

    // 8. Secret DTO Debug formatting strictly redacts passwords & raw API keys.
    let setup_dto = ratata_server::routes::auth::SetupRequest {
        email: "a@b.com".to_owned(),
        password: "ultra_secret_setup_pw".to_owned(),
        name: None,
    };
    assert!(!format!("{setup_dto:?}").contains("ultra_secret_setup_pw"));
    let login_dto = ratata_server::routes::auth::LoginRequest {
        email: "a@b.com".to_owned(),
        password: "ultra_secret_login_pw".to_owned(),
    };
    assert!(!format!("{login_dto:?}").contains("ultra_secret_login_pw"));
    let key_dto = ratata_server::routes::projects::CreatedApiKeyResponse {
        id: 1,
        project_id: Some(1),
        key_type: ratata_storage::ApiKeyType::Public,
        name: "k".to_owned(),
        key_prefix: "rat_pk_12345678".to_owned(),
        key_last4: "9999".to_owned(),
        key: "rat_pk_secret_plaintext_token_never_log".to_owned(),
        created_at: chrono::Utc::now(),
    };
    assert!(!format!("{key_dto:?}").contains("rat_pk_secret_plaintext_token_never_log"));

    srv.shutdown().await;
}

#[tokio::test]
async fn nested_admin_router_preserves_404_on_unmatched_non_admin_paths() {
    let srv = TestServer::start_with_config(|cfg| {
        cfg.cors_origins = vec!["https://dashboard.ratata.example".to_owned()];
    })
    .await;
    let env = bootstrap_project_and_keys(&srv).await;

    // 1. Non-API/non-MCP SPA routes serve embedded `index.html` (`200 OK`, NEVER `401`) with
    //    `text/html; charset=utf-8`, `Cache-Control: no-cache`, `nosniff`, `DENY`, and ZERO `ACAO` leak.
    for path in ["/", "/nonexistent", "/favicon.ico"] {
        let resp = srv
            .client
            .get(srv.url(path))
            .header(header::ORIGIN, "https://random-origin.example")
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            200,
            "unauthenticated GET {path} must serve embedded SPA index.html (not 401)"
        );
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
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
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "SPA fallback {path} must not leak ACAO header"
        );
    }

    // Unmatched `/api/*` non-admin paths MUST return strict JSON `404 Not Found` (NEVER `200` SPA
    // HTML and NEVER `401`), with `nosniff` + `DENY` and ZERO `ACAO` leak.
    for api_miss_path in ["/api/admin2", "/api/v1/nonexistent"] {
        let resp = srv
            .client
            .get(srv.url(api_miss_path))
            .header(header::ORIGIN, "https://random-origin.example")
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            404,
            "unmatched {api_miss_path} must return 404 (not 200 or 401)"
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
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "unmatched API path {api_miss_path} must not leak ACAO header"
        );
        let body: Value = resp.json().await.expect("404 JSON body");
        assert_eq!(body["code"], "not_found");
    }

    // 2. Unknown `/api/admin`, trailing-slash `/api/admin/`, and `/api/admin/*` paths remain
    //    strictly protected by `require_admin_auth`:
    //    - Unauthenticated -> 401 Unauthorized
    //    - Wrong-scope `rat_pk_*` & `rat_mcp_*` -> 403 Forbidden
    //    - Valid admin cookie -> 404 Not Found
    for admin_miss in ["/api/admin", "/api/admin/", "/api/admin/nonexistent"] {
        for method in [
            reqwest::Method::GET,
            reqwest::Method::POST,
            reqwest::Method::DELETE,
        ] {
            let unauth = srv
                .client
                .request(method.clone(), srv.url(admin_miss))
                .send()
                .await
                .unwrap();
            assert_eq!(
                unauth.status(),
                401,
                "unauth {method} {admin_miss} must return 401"
            );

            for bad_key in [&env.public_key, &env.mcp_key] {
                let wrong_scope = srv
                    .client
                    .request(method.clone(), srv.url(admin_miss))
                    .header(header::AUTHORIZATION, format!("Bearer {bad_key}"))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(
                    wrong_scope.status(),
                    403,
                    "wrong-scope key on {method} {admin_miss} must return 403"
                );
            }

            let authed = srv
                .client
                .request(method.clone(), srv.url(admin_miss))
                .header(header::COOKIE, &env.cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(
                authed.status(),
                404,
                "valid admin {method} {admin_miss} must return 404"
            );
        }
    }

    // 3. CORS preflights on nested `/api/v1/*`, `/api/admin/*`, `/api/admin/`, and `/api/auth/*` continue working!
    let opt_v1 = srv
        .client
        .request(reqwest::Method::OPTIONS, srv.url("/api/v1/capture"))
        .header(header::ORIGIN, "https://any-site.example")
        .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
        .send()
        .await
        .unwrap();
    assert_eq!(opt_v1.status(), 200);
    assert_eq!(
        opt_v1
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .and_then(|v| v.to_str().ok()),
        Some("*")
    );

    for admin_path in [
        "/api/admin",
        "/api/admin/",
        "/api/admin/projects",
        "/api/auth/login",
    ] {
        let opt = srv
            .client
            .request(reqwest::Method::OPTIONS, srv.url(admin_path))
            .header(header::ORIGIN, "https://dashboard.ratata.example")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(opt.status(), 200, "OPTIONS {admin_path}");
        assert_eq!(
            opt.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .and_then(|v| v.to_str().ok()),
            Some("https://dashboard.ratata.example")
        );
        assert_eq!(
            opt.headers()
                .get(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
                .and_then(|v| v.to_str().ok()),
            Some("true")
        );

        let opt_evil = srv
            .client
            .request(reqwest::Method::OPTIONS, srv.url(admin_path))
            .header(header::ORIGIN, "https://evil.example")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .send()
            .await
            .unwrap();
        assert!(
            opt_evil
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "disallowed origin on OPTIONS {admin_path} must omit ACAO"
        );
    }

    srv.shutdown().await;
}
