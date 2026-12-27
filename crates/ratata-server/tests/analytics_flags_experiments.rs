mod common;

use chrono::{Duration, Utc};
use common::{bootstrap_project_and_keys, TestServer};
use reqwest::header;
use serde_json::{json, Value};

#[tokio::test]
async fn analytics_cohorts_and_explorer_end_to_end_http() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;
    let pid = env.project_id;
    let auth = format!("Bearer {}", env.admin_key);

    let now = Utc::now();
    let d0 = (now - Duration::days(3))
        .format("%Y-%m-%dT10:00:00Z")
        .to_string();
    let d0_step2 = (now - Duration::days(3))
        .format("%Y-%m-%dT10:05:00Z")
        .to_string();
    let d0_step3 = (now - Duration::days(3))
        .format("%Y-%m-%dT10:15:00Z")
        .to_string();
    let d1 = (now - Duration::days(2))
        .format("%Y-%m-%dT11:00:00Z")
        .to_string();
    let d2 = (now - Duration::days(1))
        .format("%Y-%m-%dT12:00:00Z")
        .to_string();
    let from_str = (now - Duration::days(5)).format("%Y-%m-%d").to_string();
    let to_str = now.format("%Y-%m-%d").to_string();

    // Ingest multi-day events for 3 users + B2B group + UTM acquisition
    let batch = json!({
        "batch": [
            {
                "event": "$groupidentify",
                "distinct_id": "alice",
                "timestamp": d0,
                "properties": {
                    "$group_type": "company",
                    "$group_key": "acme",
                    "$group_set": { "name": "Acme", "tier": "enterprise" }
                }
            },
            {
                "event": "$pageview",
                "distinct_id": "alice",
                "timestamp": d0,
                "properties": {
                    "$pathname": "/landing",
                    "$referring_domain": "google.com",
                    "utm_source": "google",
                    "utm_medium": "cpc",
                    "utm_campaign": "launch",
                    "$groups": { "company": "acme" },
                    "$set": { "plan": "pro" }
                }
            },
            {
                "event": "signup_completed",
                "distinct_id": "alice",
                "timestamp": d0_step2,
                "properties": { "plan": "pro", "$groups": { "company": "acme" } }
            },
            {
                "event": "purchase_completed",
                "distinct_id": "alice",
                "timestamp": d0_step3,
                "properties": { "amount": 99.0, "$groups": { "company": "acme" } }
            },
            {
                "event": "$pageview",
                "distinct_id": "alice",
                "timestamp": d1,
                "properties": { "$pathname": "/dashboard" }
            },
            {
                "event": "$pageview",
                "distinct_id": "bob",
                "timestamp": d0,
                "properties": {
                    "$pathname": "/landing",
                    "utm_source": "newsletter",
                    "$set": { "plan": "free" }
                }
            },
            {
                "event": "signup_completed",
                "distinct_id": "bob",
                "timestamp": d0_step2,
                "properties": { "plan": "free" }
            },
            {
                "event": "$pageview",
                "distinct_id": "carol",
                "timestamp": d2,
                "properties": {
                    "$pathname": "/pricing",
                    "utm_source": "google",
                    "$set": { "plan": "pro" }
                }
            }
        ]
    });

    let ing = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ing.status(), 202);
    let ing_json: Value = ing.json().await.unwrap();
    assert_eq!(ing_json["accepted"], 8);

    // 1. Overview
    let overview: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/analytics/overview?from={from_str}&to={to_str}"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["total_events"], 8);
    assert_eq!(overview["total_persons"], 3);
    assert_eq!(overview["total_groups"], 1);
    assert!(overview["wau"].as_u64().unwrap() >= 3);
    assert!(overview["mau"].as_u64().unwrap() >= 3);

    // 2. GET /analytics/trends AND POST /analytics/trends return matching totals
    let trends_get: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/analytics/trends?event=$pageview&from={from_str}&to={to_str}&interval=day&math=total"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trends_get["series"][0]["total"], 4.0);

    let trends_post: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/analytics/trends")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "event": "$pageview",
            "from": from_str,
            "to": to_str,
            "interval": "day",
            "math": "total"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trends_get, trends_post);

    // 3. Acquisition
    let acq: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/analytics/acquisition?from={from_str}&to={to_str}"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sources = acq["utm_sources"].as_array().unwrap();
    assert!(sources.iter().any(|r| r["value"] == "google"));
    assert!(sources.iter().any(|r| r["value"] == "newsletter"));

    // 4. Funnels: BOTH /analytics/funnels AND alias /funnels return identical responses!
    let funnel_body = json!({
        "steps": [
            { "event": "$pageview" },
            { "event": "signup_completed" },
            { "event": "purchase_completed" }
        ],
        "from": from_str,
        "to": to_str,
        "order_type": "ordered",
        "window_seconds": 86400
    });
    let f1: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/analytics/funnels")))
        .header(header::AUTHORIZATION, &auth)
        .json(&funnel_body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let f2: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/funnels")))
        .header(header::AUTHORIZATION, &auth)
        .json(&funnel_body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(f1, f2);
    assert_eq!(f1["steps"][0]["count"], 3);
    assert_eq!(f1["steps"][1]["count"], 2);
    assert_eq!(f1["steps"][2]["count"], 1);

    // 5. Retention: BOTH /analytics/retention AND alias /retention return identical responses!
    let ret_body = json!({
        "target_event": "$pageview",
        "returning_event": "$pageview",
        "from": from_str,
        "to": to_str,
        "period": "day",
        "periods_count": 5,
        "retention_type": "first_time",
        "window_type": "fixed"
    });
    let r1: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/analytics/retention")))
        .header(header::AUTHORIZATION, &auth)
        .json(&ret_body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let r2: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/retention")))
        .header(header::AUTHORIZATION, &auth)
        .json(&ret_body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r1, r2);
    let cohorts_mat = r1["cohorts"].as_array().unwrap();
    assert!(cohorts_mat
        .iter()
        .any(|c| c["size"] == 2 && c["counts"][1] == 1));

    // 6. Cohorts CRUD + /recompute
    let cohort_create = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/cohorts")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "Pro Users",
            "is_static": false,
            "definition": {
                "logic": "and",
                "rules": [
                    {
                        "type": "person_property",
                        "filter": { "key": "plan", "operator": "exact", "value": "pro" }
                    }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cohort_create.status(), 201);
    let cohort_json: Value = cohort_create.json().await.unwrap();
    let cid = cohort_json["id"].as_i64().unwrap();
    assert_eq!(cohort_json["member_count"], 2); // alice + carol

    let cohorts_list: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/cohorts")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cohorts_list["cohorts"].as_array().unwrap().len(), 1);

    let recompute: Value = srv
        .client
        .post(srv.url(&format!(
            "/api/admin/projects/{pid}/cohorts/{cid}/recompute"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(recompute["cohort_id"], cid);
    assert_eq!(recompute["member_count"], 2);

    // 7. Explorer: Events cursor pagination, Persons + Person Detail, Groups
    let mut seen_event_uuids = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut url = srv.url(&format!("/api/admin/projects/{pid}/events?limit=3"));
        if let Some(ref c) = cursor {
            url.push_str(&format!("&cursor={c}"));
        }
        let page: Value = srv
            .client
            .get(&url)
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        for ev in page["items"].as_array().unwrap() {
            seen_event_uuids.push(ev["uuid"].as_str().unwrap().to_owned());
        }
        if page["has_more"] == false {
            break;
        }
        cursor = page["next_cursor"].as_str().map(ToOwned::to_owned);
        assert!(cursor.is_some());
    }
    assert_eq!(seen_event_uuids.len(), 8);
    let unique_count = seen_event_uuids
        .iter()
        .collect::<std::collections::HashSet<_>>()
        .len();
    assert_eq!(
        unique_count, 8,
        "cursor pagination must not duplicate events"
    );

    let persons_page: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/persons?search=alice")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let alice_id = persons_page["items"][0]["id"].as_i64().unwrap();

    let alice_detail: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/persons/{alice_id}")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(alice_detail["person"]["id"], alice_id);
    assert!(alice_detail["cohorts"]
        .as_array()
        .unwrap()
        .contains(&json!(cid)));
    assert_eq!(alice_detail["recent_events"].as_array().unwrap().len(), 5);

    let groups_page: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/groups")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(groups_page["items"].as_array().unwrap().len(), 1);
    assert_eq!(groups_page["items"][0]["group_key"], "acme");

    // Delete cohort
    let del_cohort = srv
        .client
        .delete(srv.url(&format!("/api/admin/projects/{pid}/cohorts/{cid}")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_cohort.status(), 200);

    // 8. Non-existent project `{pid}` -> 404 Not Found across endpoints!
    for path in [
        "/api/admin/projects/999999/keys",
        "/api/admin/projects/999999/analytics/overview",
        "/api/admin/projects/999999/analytics/trends",
        "/api/admin/projects/999999/analytics/acquisition",
        "/api/admin/projects/999999/cohorts",
        "/api/admin/projects/999999/events",
        "/api/admin/projects/999999/persons",
        "/api/admin/projects/999999/groups",
        "/api/admin/projects/999999/flags",
        "/api/admin/projects/999999/experiments",
        "/api/admin/projects/999999/warehouse/sources",
        "/api/admin/projects/999999/warehouse/tables",
    ] {
        let resp = srv
            .client
            .get(srv.url(path))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            404,
            "expected 404 for unknown project on {path}"
        );
    }

    srv.shutdown().await;
}

#[tokio::test]
async fn feature_flags_and_ab_experiments_conversion_and_continuous_end_to_end_http() {
    let srv = TestServer::start().await;
    let env = bootstrap_project_and_keys(&srv).await;
    let pid = env.project_id;
    let auth = format!("Bearer {}", env.admin_key);

    // 1. Create boolean flag with targeting + payload
    let f_bool = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/flags")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "key": "pro-beta",
            "name": "Pro Beta",
            "active": true,
            "filters": {
                "groups": [
                    {
                        "properties": [
                            { "key": "plan", "operator": "exact", "value": "pro", "type": "person" }
                        ],
                        "rollout_percentage": 100.0
                    }
                ],
                "payloads": { "true": { "theme": "gold" } }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(f_bool.status(), 201);

    // Duplicate key -> 409 Conflict
    let f_dup = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/flags")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({ "key": "pro-beta", "active": true }))
        .send()
        .await
        .unwrap();
    assert_eq!(f_dup.status(), 409);

    // 2. Create multivariate flag with experience continuity
    let f_multi = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/flags")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "key": "checkout-exp",
            "name": "Checkout Experiment Flag",
            "active": true,
            "ensure_experience_continuity": true,
            "filters": {
                "groups": [{ "properties": [], "rollout_percentage": 100.0 }],
                "multivariate": {
                    "variants": [
                        { "key": "control", "rollout_percentage": 50.0 },
                        { "key": "variant_a", "rollout_percentage": 50.0 }
                    ]
                },
                "payloads": {
                    "control": { "cta": "Buy Now" },
                    "variant_a": { "cta": "Instant Checkout" }
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(f_multi.status(), 201);

    // 3. Create group-bucketed flag (group_type_index = 0 -> "company")
    let group_init = srv
        .client
        .post(srv.url("/api/v1/capture"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({
            "event": "$groupidentify",
            "distinct_id": "g_seed",
            "properties": {
                "$group_type": "company",
                "$group_key": "enterprise_co",
                "$group_set": { "seats": 50 }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(group_init.status(), 202);

    let f_grp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/flags")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "key": "b2b-sso",
            "active": true,
            "filters": {
                "aggregation_group_type_index": 0,
                "groups": [
                    {
                        "properties": [
                            { "key": "seats", "operator": "gte", "value": 20, "type": "group", "group_type_index": 0 }
                        ],
                        "rollout_percentage": 100.0
                    }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(f_grp.status(), 201);

    // 4. Evaluate flags via POST /api/v1/flags/evaluate (targeting, payloads, group bucketing, continuity)
    let anon_eval: Value = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({
            "distinct_id": "anon_cont_1",
            "person_properties": { "plan": "pro" },
            "groups": { "company": "enterprise_co" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anon_eval["flags"]["pro-beta"], true);
    assert_eq!(
        anon_eval["payloads"]["pro-beta"],
        json!({ "theme": "gold" })
    );
    assert_eq!(anon_eval["flags"]["b2b-sso"], true);
    let anon_variant = anon_eval["flags"]["checkout-exp"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(anon_variant == "control" || anon_variant == "variant_a");

    // In-flight continuity with anon_distinct_id MUST preserve exact variant!
    let identified_eval: Value = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({
            "distinct_id": "real_user_9999",
            "anon_distinct_id": "anon_cont_1",
            "only_evaluate_flags": ["checkout-exp"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(identified_eval["flags"]["checkout-exp"], anon_variant);

    // 5. PATCH flag (kill switch + clear name to null) & GET/DELETE/recreate
    let patched: Value = srv
        .client
        .patch(srv.url(&format!("/api/admin/projects/{pid}/flags/pro-beta")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({ "active": false, "name": null }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patched["active"], false);
    assert!(patched["name"].is_null());

    let get_flag: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/flags/pro-beta")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(get_flag["active"], false);

    let del_flag = srv
        .client
        .delete(srv.url(&format!("/api/admin/projects/{pid}/flags/pro-beta")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_flag.status(), 200);
    assert_eq!(
        srv.client
            .get(srv.url(&format!("/api/admin/projects/{pid}/flags/pro-beta")))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    // 6. A/B Experiments: Conversion AND Continuous
    let exp_conv_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/experiments")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "Checkout Conversion Test",
            "feature_flag_key": "checkout-exp",
            "metric_type": "conversion",
            "goal_event": "purchase_completed",
            "control_variant": "control",
            "status": "running",
            "alpha": 0.05,
            "min_sample_size": 20
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(exp_conv_resp.status(), 201);
    let exp_conv: Value = exp_conv_resp.json().await.unwrap();
    let conv_eid = exp_conv["id"].as_i64().unwrap();
    assert_eq!(exp_conv["variants"].as_array().unwrap().len(), 2); // auto-derived from flag!

    let exp_cont_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid}/experiments")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({
            "name": "Checkout Revenue Test",
            "feature_flag_key": "checkout-exp",
            "metric_type": "continuous",
            "goal_event": "purchase_completed",
            "goal_property": "revenue",
            "control_variant": "control",
            "variants": [
                { "key": "control", "weight": 50.0 },
                { "key": "variant_a", "weight": 50.0 }
            ],
            "status": "running",
            "alpha": 0.05,
            "min_sample_size": 20
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(exp_cont_resp.status(), 201);
    let exp_cont: Value = exp_cont_resp.json().await.unwrap();
    let cont_eid = exp_cont["id"].as_i64().unwrap();

    // Ingest 60 exposed users (30 control with 20% conv / $10 avg, 30 variant_a with 70% conv / $45 avg)
    let base_ts = Utc::now() + Duration::seconds(1);
    let mut events = Vec::new();
    for i in 0..30 {
        let did = format!("exp_ctrl_{i}");
        events.push(json!({
            "event": "$feature_flag_called",
            "distinct_id": did,
            "timestamp": base_ts.to_rfc3339(),
            "properties": {
                "$feature_flag": "checkout-exp",
                "$feature_flag_response": "control"
            }
        }));
        if i < 6 {
            events.push(json!({
                "event": "purchase_completed",
                "distinct_id": did,
                "timestamp": (base_ts + Duration::seconds(5)).to_rfc3339(),
                "properties": { "revenue": 10.0 + (i as f64) }
            }));
        }
    }
    for i in 0..30 {
        let did = format!("exp_var_{i}");
        events.push(json!({
            "event": "$feature_flag_called",
            "distinct_id": did,
            "timestamp": base_ts.to_rfc3339(),
            "properties": {
                "$feature_flag": "checkout-exp",
                "$feature_flag_response": "variant_a"
            }
        }));
        if i < 21 {
            events.push(json!({
                "event": "purchase_completed",
                "distinct_id": did,
                "timestamp": (base_ts + Duration::seconds(5)).to_rfc3339(),
                "properties": { "revenue": 45.0 + (i as f64) }
            }));
        }
    }
    let seed_exp = srv
        .client
        .post(srv.url("/api/v1/batch"))
        .header("X-Ratata-Api-Key", &env.public_key)
        .json(&json!({ "batch": events }))
        .send()
        .await
        .unwrap();
    assert_eq!(seed_exp.status(), 202);

    // Fetch Conversion results
    let conv_res: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/experiments/{conv_eid}/results"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(conv_res["total_exposures"], 60);
    assert_eq!(conv_res["srm"]["srm_detected"], false);
    let var_a = conv_res["variants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["key"] == "variant_a")
        .unwrap();
    assert_eq!(var_a["exposures"], 30);
    assert_eq!(var_a["conversions"], 21);
    assert_eq!(var_a["status"], "significant_positive");
    assert!(var_a["bayesian_prob_beat_control"].as_f64().unwrap() > 0.99);
    assert!(var_a["confidence_interval"]["lower"].as_f64().unwrap() > 0.0);

    // Fetch Continuous results (both default sum_per_user and avg_per_user)
    let cont_res: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/experiments/{cont_eid}/results"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cont_res["total_exposures"], 60);
    assert_eq!(cont_res["srm"]["srm_detected"], false);
    let cont_var = cont_res["variants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["key"] == "variant_a")
        .unwrap();
    assert_eq!(cont_var["count"], 30);
    assert_eq!(cont_var["status"], "significant_positive");
    assert!(cont_var["t_statistic"].as_f64().unwrap() > 3.0);
    assert!(cont_var["confidence_interval"]["lower"].as_f64().unwrap() > 0.0);

    let cont_avg_res: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid}/experiments/{cont_eid}/results?aggregation=avg_per_user"
        )))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cont_avg_res["srm"]["srm_detected"], false);

    // PATCH, GET, LIST & DELETE experiments
    let patch_exp: Value = srv
        .client
        .patch(srv.url(&format!("/api/admin/projects/{pid}/experiments/{conv_eid}")))
        .header(header::AUTHORIZATION, &auth)
        .json(&json!({ "status": "completed", "description": "Winner shipped" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(patch_exp["status"], "completed");
    assert_eq!(patch_exp["description"], "Winner shipped");

    let list_exps: Value = srv
        .client
        .get(srv.url(&format!("/api/admin/projects/{pid}/experiments")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_exps["experiments"].as_array().unwrap().len(), 2);

    let del_exp = srv
        .client
        .delete(srv.url(&format!("/api/admin/projects/{pid}/experiments/{conv_eid}")))
        .header(header::AUTHORIZATION, &auth)
        .send()
        .await
        .unwrap();
    assert_eq!(del_exp.status(), 200);
    assert_eq!(
        srv.client
            .get(srv.url(&format!("/api/admin/projects/{pid}/experiments/{conv_eid}")))
            .header(header::AUTHORIZATION, &auth)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    srv.shutdown().await;
}

#[tokio::test]
async fn cross_project_multi_tenant_isolation_and_input_boundary_guards_http() {
    let srv = TestServer::start().await;
    let env1 = bootstrap_project_and_keys(&srv).await;
    let pid1 = env1.project_id;
    let cookie = &env1.cookie;

    // Create a second project (`pid2`) + its own public key (`pk2`).
    let proj2: Value = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, cookie)
        .json(&json!({ "name": "Tenant Two", "slug": "tenant-two" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pid2 = proj2["id"].as_i64().unwrap();
    assert_ne!(pid1, pid2);

    let pk2_json: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid2}/keys")))
        .header(header::COOKIE, cookie)
        .json(&json!({ "name": "Tenant 2 PK", "key_type": "public" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let pk2 = pk2_json["key"].as_str().unwrap().to_owned();

    // Seed resources inside project 1: event/person, cohort, feature flag, experiment, warehouse source.
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/capture"))
            .header("X-Ratata-Api-Key", &env1.public_key)
            .json(&json!({
                "event": "tenant1_ev",
                "distinct_id": "t1_person",
                "$set": { "tier": "vip" }
            }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );

    let p1_list: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid1}/persons?search=t1_person"
        )))
        .header(header::COOKIE, cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let person1_id = p1_list["items"][0]["id"].as_i64().unwrap();

    let cohort1: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid1}/cohorts")))
        .header(header::COOKIE, cookie)
        .json(&json!({
            "name": "VIP Cohort",
            "is_static": false,
            "definition": {
                "logic": "and",
                "rules": [{ "type": "person_property", "filter": { "key": "tier", "operator": "exact", "value": "vip" } }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let cid1 = cohort1["id"].as_i64().unwrap();

    let flag1 = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid1}/flags")))
        .header(header::COOKIE, cookie)
        .json(&json!({
            "key": "t1-secret-flag",
            "active": true,
            "filters": {
                "groups": [{ "properties": [], "rollout_percentage": 100.0 }],
                "multivariate": {
                    "variants": [
                        { "key": "control", "rollout_percentage": 50.0 },
                        { "key": "treatment", "rollout_percentage": 50.0 }
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(flag1.status(), 201);

    let exp1: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid1}/experiments")))
        .header(header::COOKIE, cookie)
        .json(&json!({
            "name": "Tenant 1 Exp",
            "feature_flag_key": "t1-secret-flag",
            "metric_type": "conversion",
            "goal_event": "tenant1_ev",
            "control_variant": "control",
            "status": "running",
            "min_sample_size": 10
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let eid1 = exp1["id"].as_i64().unwrap();

    let src1: Value = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid1}/warehouse/sources")))
        .header(header::COOKIE, cookie)
        .json(&json!({
            "name": "t1_pg",
            "dsn": "postgres://ro:pw@127.0.0.1:5432/db?sslmode=disable",
            "schema_name": "public",
            "tables": [{ "table": "customers", "sync_mode": "full" }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid1 = src1["id"].as_i64().unwrap();

    // Cross-tenant isolation: accessing/mutating ANY pid1 resource via pid2 MUST return 404!
    assert_eq!(
        srv.client
            .delete(srv.url(&format!(
                "/api/admin/projects/{pid2}/keys/{}",
                env1.public_key_id
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!("/api/admin/projects/{pid2}/persons/{person1_id}")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!("/api/admin/projects/{pid2}/flags/t1-secret-flag")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .patch(srv.url(&format!("/api/admin/projects/{pid2}/flags/t1-secret-flag")))
            .header(header::COOKIE, cookie)
            .json(&json!({ "active": false }))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .delete(srv.url(&format!("/api/admin/projects/{pid2}/flags/t1-secret-flag")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!("/api/admin/projects/{pid2}/experiments/{eid1}")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .patch(srv.url(&format!("/api/admin/projects/{pid2}/experiments/{eid1}")))
            .header(header::COOKIE, cookie)
            .json(&json!({ "status": "completed" }))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .delete(srv.url(&format!("/api/admin/projects/{pid2}/experiments/{eid1}")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!(
                "/api/admin/projects/{pid2}/experiments/{eid1}/results"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .delete(srv.url(&format!("/api/admin/projects/{pid2}/cohorts/{cid1}")))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .post(srv.url(&format!(
                "/api/admin/projects/{pid2}/cohorts/{cid1}/recompute"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!(
                "/api/admin/projects/{pid2}/warehouse/sources/{sid1}"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .patch(srv.url(&format!(
                "/api/admin/projects/{pid2}/warehouse/sources/{sid1}"
            )))
            .header(header::COOKIE, cookie)
            .json(&json!({ "enabled": false }))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .delete(srv.url(&format!(
                "/api/admin/projects/{pid2}/warehouse/sources/{sid1}"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .post(srv.url(&format!(
                "/api/admin/projects/{pid2}/warehouse/sources/{sid1}/sync"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        srv.client
            .get(srv.url(&format!(
                "/api/admin/projects/{pid2}/warehouse/sources/{sid1}/runs"
            )))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );

    // Public flag evaluation with pk2 MUST NOT see pid1's flags, and pid2 events has 0 items!
    let eval_p2: Value = srv
        .client
        .post(srv.url("/api/v1/flags/evaluate"))
        .header("X-Ratata-Api-Key", &pk2)
        .json(&json!({ "distinct_id": "t1_person" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(eval_p2["flags"].as_object().unwrap().is_empty());

    let p2_events: Value = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid2}/events?person_id={person1_id}"
        )))
        .header(header::COOKIE, cookie)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(p2_events["items"].as_array().unwrap().is_empty());

    // Confirm pid1's key & flag remain completely intact after cross-tenant attempts!
    assert_eq!(
        srv.client
            .post(srv.url("/api/v1/capture"))
            .header("X-Ratata-Api-Key", &env1.public_key)
            .json(&json!({ "event": "still_alive", "distinct_id": "t1_person" }))
            .send()
            .await
            .unwrap()
            .status(),
        202
    );

    // --- Relative date overflow & unbounded DateRange span guards (ALL -> 400, ZERO 500s!) ---
    for bad_query in [
        "from=-100000000d",
        "from=-2400000000h",
        "from=-144000000000m",
        "from=-+7d",
        "from=0001-01-01&to=9999-12-31",
        "from_ms=0&to_ms=9223372036854775807",
    ] {
        for path in [
            format!("/api/admin/projects/{pid1}/analytics/overview?{bad_query}"),
            format!("/api/admin/projects/{pid1}/analytics/trends?{bad_query}"),
            format!("/api/admin/projects/{pid1}/analytics/acquisition?{bad_query}"),
        ] {
            let r = srv
                .client
                .get(srv.url(&path))
                .header(header::COOKIE, cookie)
                .send()
                .await
                .unwrap();
            assert_eq!(
                r.status(),
                400,
                "GET {path} must return 400 (never 500/OOM)"
            );
        }
    }

    // Explorer & experiment results relative overflow & out-of-range checks -> 400
    for path in [
        format!("/api/admin/projects/{pid1}/events?from=-144000000000m"),
        format!("/api/admin/projects/{pid1}/events?from_ms=0&to_ms=9223372036854775807"),
        format!("/api/admin/projects/{pid1}/experiments/{eid1}/results?start_at=-100000000d"),
    ] {
        let r = srv
            .client
            .get(srv.url(&path))
            .header(header::COOKIE, cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 400, "GET {path} must return 400");
    }

    // POST analytics endpoints (trends, funnels, retention) reject unbounded from_ms..i64::MAX -> 400
    assert_eq!(
        srv.client
            .post(srv.url(&format!("/api/admin/projects/{pid1}/analytics/retention")))
            .header(header::COOKIE, cookie)
            .json(&json!({
                "target_event": "tenant1_ev",
                "from_ms": 0,
                "to_ms": i64::MAX
            }))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );
    assert_eq!(
        srv.client
            .post(srv.url(&format!("/api/admin/projects/{pid1}/analytics/funnels")))
            .header(header::COOKIE, cookie)
            .json(&json!({
                "steps": [{ "event": "tenant1_ev" }, { "event": "still_alive" }],
                "from": "0001-01-01",
                "to": "9999-12-31"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        400
    );

    // --- Experiment min_sample_size > i64::MAX validation -> 400 across POST/PATCH/results ---
    let bad_create_exp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{pid1}/experiments")))
        .header(header::COOKIE, cookie)
        .json(&json!({
            "name": "Overflow Min Sample",
            "feature_flag_key": "t1-secret-flag",
            "metric_type": "conversion",
            "goal_event": "tenant1_ev",
            "min_sample_size": u64::MAX
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_create_exp.status(), 400);

    let bad_patch_exp = srv
        .client
        .patch(srv.url(&format!("/api/admin/projects/{pid1}/experiments/{eid1}")))
        .header(header::COOKIE, cookie)
        .json(&json!({ "min_sample_size": u64::MAX }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_patch_exp.status(), 400);

    let bad_results_exp = srv
        .client
        .get(srv.url(&format!(
            "/api/admin/projects/{pid1}/experiments/{eid1}/results?min_sample_size=18446744073709551615"
        )))
        .header(header::COOKIE, cookie)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_results_exp.status(), 400);

    srv.shutdown().await;
}
