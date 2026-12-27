#![allow(dead_code)]

pub mod s3_mock;

use ratata_core::ProjectId;
use ratata_server::{serve_on_listener, AppState, ServerConfig};
use reqwest::{header, Client};
use serde_json::{json, Value};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

pub struct TestServer {
    pub tmp: Option<TempDir>,
    pub base_url: String,
    pub state: AppState,
    pub client: Client,
    shutdown_tx: Option<oneshot::Sender<()>>,
    task: Option<JoinHandle<anyhow::Result<()>>>,
}

impl TestServer {
    pub async fn start() -> Self {
        let tmp = TempDir::new().expect("create temp dir");
        let mut cfg = ServerConfig::new(tmp.path());
        cfg.encryption_key =
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned());
        cfg.enable_background_tasks = false;
        Self::start_in_dir(tmp, cfg).await
    }

    pub async fn start_with_config(mut configure: impl FnMut(&mut ServerConfig)) -> Self {
        let tmp = TempDir::new().expect("create temp dir");
        let mut cfg = ServerConfig::new(tmp.path());
        cfg.encryption_key =
            Some("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_owned());
        cfg.enable_background_tasks = false;
        configure(&mut cfg);
        Self::start_in_dir(tmp, cfg).await
    }

    pub async fn start_in_dir(tmp: TempDir, cfg: ServerConfig) -> Self {
        let state = AppState::init(cfg).await.expect("init AppState");
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        let addr = listener.local_addr().expect("local addr");
        let base_url = format!("http://{addr}");

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let state_for_task = state.clone();
        let task = tokio::spawn(async move {
            serve_on_listener(listener, state_for_task, async {
                let _ = shutdown_rx.await;
            })
            .await
        });

        let client = Client::builder()
            .no_proxy()
            .build()
            .expect("build reqwest client");

        Self {
            tmp: Some(tmp),
            base_url,
            state,
            client,
            shutdown_tx: Some(shutdown_tx),
            task: Some(task),
        }
    }

    pub fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    pub async fn shutdown(mut self) -> TempDir {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.task.take() {
            handle
                .await
                .expect("server task join")
                .expect("server exited cleanly");
        }
        self.tmp.take().expect("temp dir present")
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.task.take() {
            handle.abort();
        }
    }
}

/// Extracts `ratata_session=<value>` pair from a response's `Set-Cookie` headers.
pub fn extract_session_cookie_header(headers: &header::HeaderMap) -> Option<String> {
    for val in headers.get_all(header::SET_COOKIE) {
        if let Ok(s) = val.to_str() {
            if let Some(first) = s.split(';').next() {
                if first.trim().starts_with("ratata_session=") {
                    return Some(first.trim().to_owned());
                }
            }
        }
    }
    None
}

pub struct BootstrappedEnv {
    pub cookie: String,
    pub project_id: ProjectId,
    pub public_key: String,
    pub public_key_id: i64,
    pub admin_key: String,
    pub admin_key_id: i64,
    pub mcp_key: String,
    pub mcp_key_id: i64,
}

/// Sets up initial admin, creates project, and issues `public`, `admin` (via `"secret"` alias), and `mcp` keys.
pub async fn bootstrap_project_and_keys(srv: &TestServer) -> BootstrappedEnv {
    let setup_resp = srv
        .client
        .post(srv.url("/api/auth/setup"))
        .json(&json!({
            "email": "admin@ratata.test",
            "password": "super-strong-password-123",
            "name": "Test Admin"
        }))
        .send()
        .await
        .expect("setup request");
    assert_eq!(setup_resp.status(), 201);
    let cookie = extract_session_cookie_header(setup_resp.headers()).expect("session cookie");

    let proj_resp = srv
        .client
        .post(srv.url("/api/admin/projects"))
        .header(header::COOKIE, &cookie)
        .json(&json!({
            "name": "Acme Analytics",
            "slug": "acme-analytics",
            "retention_days": 90,
            "replay_ttl_days": 7
        }))
        .send()
        .await
        .expect("create project");
    assert_eq!(proj_resp.status(), 201);
    let proj_json: Value = proj_resp.json().await.expect("project json");
    let project_id = proj_json["id"].as_i64().expect("project id");

    let pk_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{project_id}/keys")))
        .header(header::COOKIE, &cookie)
        .json(&json!({ "name": "Web Public Key", "key_type": "public" }))
        .send()
        .await
        .expect("create public key");
    assert_eq!(pk_resp.status(), 201);
    let pk_json: Value = pk_resp.json().await.expect("pk json");
    let public_key = pk_json["key"].as_str().expect("pk string").to_owned();
    let public_key_id = pk_json["id"].as_i64().expect("pk id");

    let sk_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{project_id}/keys")))
        .header(header::COOKIE, &cookie)
        .json(&json!({ "name": "CI Admin Key", "type": "secret" }))
        .send()
        .await
        .expect("create admin key");
    assert_eq!(sk_resp.status(), 201);
    let sk_json: Value = sk_resp.json().await.expect("sk json");
    let admin_key = sk_json["key"].as_str().expect("sk string").to_owned();
    let admin_key_id = sk_json["id"].as_i64().expect("sk id");

    let mcp_resp = srv
        .client
        .post(srv.url(&format!("/api/admin/projects/{project_id}/keys")))
        .header(header::COOKIE, &cookie)
        .json(&json!({ "name": "Agent MCP Key", "type": "mcp" }))
        .send()
        .await
        .expect("create mcp key");
    assert_eq!(mcp_resp.status(), 201);
    let mcp_json: Value = mcp_resp.json().await.expect("mcp json");
    let mcp_key = mcp_json["key"].as_str().expect("mcp string").to_owned();
    let mcp_key_id = mcp_json["id"].as_i64().expect("mcp id");

    BootstrappedEnv {
        cookie,
        project_id,
        public_key,
        public_key_id,
        admin_key,
        admin_key_id,
        mcp_key,
        mcp_key_id,
    }
}
