use chrono::Utc;
use ratata_storage::{
    CreateProjectInput, ReportLibraryChange, Storage, StorageConfig, StorageError,
    CORE_DASHBOARD_VERSION,
};
use serde_json::{json, Value};
use tempfile::TempDir;

fn project(store: &Storage, name: &str) -> i64 {
    store
        .create_project(
            &CreateProjectInput {
                name: name.into(),
                slug: None,
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            Utc::now(),
        )
        .unwrap()
        .id
}

fn open(dir: &TempDir) -> Storage {
    Storage::open(StorageConfig::new(dir.path())).unwrap()
}

fn change(store: &Storage, pid: i64, body: Value) -> Result<Value, StorageError> {
    let change: ReportLibraryChange = serde_json::from_value(body).unwrap();
    Ok(serde_json::to_value(store.change_report_library(pid, change)?).unwrap())
}

fn range() -> Value {
    json!({"preset":"-7d", "from":"2026-10-01", "to":"", "customStartDate":"2026-10-01", "customEndDate":"2026-10-07"})
}

fn insight(id: &str) -> Value {
    json!({
        "id":id, "kind":"insights", "title":"Sales",
        "updatedAt":"2026-10-07T12:00:00.000Z",
        "settings":{
            "dateRange":range(), "interval":"day", "chartMode":"area",
            "metrics":[{"id":"a", "event":"purchase", "math":"sum", "mathProperty":"price", "groupIndex":"0"}],
            "filters":[], "breakdown":"country", "breakdownType":"event", "cumulative":true
        }
    })
}

fn board(id: &str, name: &str) -> Value {
    json!({"id":id, "name":name, "color":"teal", "items":[]})
}

#[test]
fn upgrades_existing_projects_and_reopens_the_library_after_restart() {
    let dir = TempDir::new().unwrap();
    let store = open(&dir);
    let pid = project(&store, "P1");
    // Simulate the previous schema with existing projects and all earlier migrations.
    store
        .with_core_writer(|conn| {
            conn.execute_batch(
                "DROP TABLE dashboard_board_items;
                            DROP TABLE dashboard_boards;
                            DROP TABLE dashboard_reports;",
            )?;
            conn.execute(
                "DELETE FROM schema_migrations WHERE version=?1",
                [CORE_DASHBOARD_VERSION],
            )?;
            Ok(())
        })
        .unwrap();
    drop(store);
    let store = open(&dir);
    assert!(store.report_library(pid).unwrap().boards.is_empty());
    change(&store, pid, json!({
        "action":"save_report", "report":insight("r"), "boardIds":["b"], "newBoard":board("b","Sales")
    })).unwrap();
    let mut layout = board("b", "Transactions");
    layout["dateRange"] = range();
    layout["items"] = json!([{"reportId":"r", "wide":true}]);
    let expected = change(&store, pid, json!({"action":"save_board","board":layout})).unwrap();
    drop(store);
    let reopened = open(&dir);
    assert_eq!(
        serde_json::to_value(reopened.report_library(pid).unwrap()).unwrap(),
        expected
    );
    assert_eq!(expected["boards"][0], layout);
    assert_eq!(expected["reports"][0]["settings"], insight("r")["settings"]);
    reopened
        .with_core_writer(|conn| {
            let count: i64 = conn.query_row(
                "SELECT count(*) FROM schema_migrations WHERE version=?1",
                [CORE_DASHBOARD_VERSION],
                |r| r.get(0),
            )?;
            assert_eq!(count, 1);
            conn.execute("DELETE FROM projects WHERE id=?1", [pid])?;
            Ok(())
        })
        .unwrap();
    let deleted = reopened.report_library(pid).unwrap();
    assert!(deleted.reports.is_empty() && deleted.boards.is_empty());
}

#[test]
fn imported_definitions_are_merged_once_without_overwriting_edits_or_positions() {
    let dir = TempDir::new().unwrap();
    let db = open(&dir);
    let pid = project(&db, "P1");
    change(
        &db,
        pid,
        json!({"action":"save_board", "board":board("other","Sales")}),
    )
    .unwrap();
    let mut dashboard = board("b", "Sales");
    dashboard["items"] = json!([{"reportId":"r2","wide":true},{"reportId":"r1"}]);
    let import = json!({"action":"import","library":{
        "boards":[dashboard], "reports":[insight("r1"), insight("r2")]
    }});
    let first = change(&db, pid, import.clone()).unwrap();
    assert_eq!(first["boards"][0]["name"], "Sales (2)");
    assert_eq!(first["reports"][0], insight("r1"));
    let mut edited = insight("r2");
    edited["title"] = json!("Revenue");
    let after = change(
        &db,
        pid,
        json!({"action":"save_report","report":edited, "boardIds":["other","b"]}),
    )
    .unwrap();
    assert_eq!(after["boards"][0]["items"], first["boards"][0]["items"]);
    assert_eq!(after["boards"][1]["items"][0]["reportId"], "r2");
    assert_eq!(change(&db, pid, import).unwrap(), after);
    let unpinned = change(
        &db,
        pid,
        json!({"action":"save_report","report":edited,"boardIds":["b"]}),
    )
    .unwrap();
    assert_eq!(unpinned["boards"][1]["items"], json!([]));
    assert_eq!(unpinned["reports"].as_array().unwrap().len(), 2);
    let removed = change(&db, pid, json!({"action":"delete_report","id":"r2"})).unwrap();
    assert_eq!(removed["boards"][0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(removed["boards"][0]["items"][0]["reportId"], "r1");
}

#[test]
fn invalid_links_roll_back_all_changes_and_cannot_cross_projects() {
    let dir = TempDir::new().unwrap();
    let db = open(&dir);
    let a = project(&db, "P1");
    let b = project(&db, "P2");
    change(&db,a,json!({"action":"save_report","report":insight("r"), "newBoard":board("one","Sales"), "boardIds":["one"]})).unwrap();
    let failed = change(
        &db,
        b,
        json!({
            "action":"save_report","report":insight("r"), "newBoard":board("two","Other"),
            "boardIds":["two","one"]
        }),
    );
    assert!(matches!(failed, Err(StorageError::NotFound(_))));
    let mut bad_board = board("one", "Sales");
    bad_board["items"] = json!([{"reportId":"r"}]);
    let failed = change(&db, b, json!({"action":"save_board","board":bad_board}));
    assert!(matches!(failed, Err(StorageError::NotFound(_))));
    let empty = db.report_library(b).unwrap();
    assert!(empty.boards.is_empty() && empty.reports.is_empty());
    change(&db,b,json!({"action":"save_report","report":insight("r"), "newBoard":board("one","Sales"), "boardIds":["one"]})).unwrap();
    change(&db, b, json!({"action":"delete_report","id":"r"})).unwrap();
    assert_eq!(db.report_library(a).unwrap().boards[0].items.len(), 1);
    assert!(db.report_library(b).unwrap().boards[0].items.is_empty());
}
