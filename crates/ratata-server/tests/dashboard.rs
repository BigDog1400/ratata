mod common;

use common::{bootstrap_project_and_keys, TestServer};
use reqwest::header;
use serde_json::{json, Value};

#[tokio::test]
async fn project_library_is_persistent_and_requires_admin_auth() {
    let server = TestServer::start().await;
    let env = bootstrap_project_and_keys(&server).await;
    let url = server.url(&format!(
        "/api/admin/projects/{}/report-library",
        env.project_id
    ));
    let save = json!({
        "action": "save_board",
        "board": {"id": "one", "name": "Onboarding", "color": "violet", "items": []}
    });
    let anonymous = server.client.get(&url).send().await.unwrap();
    assert_eq!(anonymous.status(), 401);
    for key in [&env.public_key, &env.mcp_key] {
        let response = server
            .client
            .patch(&url)
            .bearer_auth(key)
            .json(&save)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
    }
    let patch = |body: Value| {
        server
            .client
            .patch(&url)
            .header(header::COOKIE, &env.cookie)
            .json(&body)
    };
    let created = patch(save)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let library: Value = created.json().await.unwrap();
    assert_eq!(library["boards"][0]["name"], "Onboarding");
    assert_eq!(library["reports"], json!([]));

    let report = json!({
        "id": "r1", "title": "Week one", "kind": "retention",
        "settings": {
            "targetEvent": "signup", "returningEvent": "opened", "period": "week",
            "periodsCount": "7", "retentionType": "first_time", "windowType": "fixed",
            "filters": [], "dateRange": {
                "preset": "-30d", "from": "2026-12-03", "to": "",
                "customStartDate": "2026-12-03", "customEndDate": "2027-01-01"
            }
        }
    });
    let saved = patch(json!({"action": "save_report", "report": report, "boardIds": ["one"]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let library: Value = saved.json().await.unwrap();
    assert_eq!(library["boards"][0]["items"][0]["reportId"], "r1");
    assert_eq!(library["reports"][0]["settings"], report["settings"]);
    assert!(library["reports"][0]["updatedAt"].is_string());

    // A separate client with no session cookie reads the same persisted library.
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let response = client
        .get(&url)
        .bearer_auth(&env.admin_key)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap(), library);

    let invalid = patch(json!({"action": "save_board", "board": {
        "id":"two", "name": "onboarding", "color": "blue", "items":[]
    }}))
    .send()
    .await
    .unwrap();
    assert_eq!(invalid.status(), 409);
    let invalid = patch(json!({"action": "save_report", "boardIds": [],
        "report": {"id": "bad", "title":"Invalid", "kind":"funnel", "settings":{}}
    }))
    .send()
    .await
    .unwrap();
    assert_eq!(invalid.status(), 400);
    let unknown = server
        .client
        .get(server.url("/api/admin/projects/999999/report-library"))
        .bearer_auth(&env.admin_key)
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);

    let removed = patch(json!({"action": "delete_board", "id": "one"}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(removed["boards"], json!([]));
    assert_eq!(removed["reports"], library["reports"]);
    server.shutdown().await;
}
