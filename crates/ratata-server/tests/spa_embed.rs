mod common;

use common::TestServer;
use ratata_server::routes::spa::{embedded_asset_paths, mime_for_path};
use reqwest::{header, Client, Method};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn extract_asset_hrefs_and_srcs(html: &str) -> Vec<String> {
    let mut urls = Vec::new();
    for marker in ["src=\"/assets/", "href=\"/assets/"] {
        let mut cursor = html;
        while let Some(pos) = cursor.find(marker) {
            let start = pos + marker.len() - "/assets/".len();
            let rest = &cursor[start..];
            if let Some(end) = rest.find('"') {
                urls.push(rest[..end].to_owned());
                cursor = &rest[end + 1..];
            } else {
                break;
            }
        }
    }
    urls
}

fn assert_security_headers(headers: &header::HeaderMap, context: &str) {
    assert_eq!(
        headers
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff"),
        "missing nosniff header on {context}"
    );
    assert_eq!(
        headers.get("x-frame-options").and_then(|v| v.to_str().ok()),
        Some("DENY"),
        "missing DENY header on {context}"
    );
}

async fn raw_http_request(base_url: &str, raw_path: &str) -> (u16, String) {
    let addr = base_url
        .strip_prefix("http://")
        .expect("http test server url");
    let mut stream = TcpStream::connect(addr).await.expect("connect raw tcp");
    let req = format!("GET {raw_path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes()).await.expect("write raw");
    let mut buf = Vec::new();
    stream.read_to_end(&mut buf).await.expect("read raw");
    let resp = String::from_utf8_lossy(&buf).into_owned();
    let status = resp
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("parse HTTP status line");
    (status, resp)
}

#[tokio::test]
async fn spa_serves_index_head_etag_304_and_all_embedded_assets() {
    let srv = TestServer::start().await;
    let raw_client = Client::builder()
        .no_proxy()
        .no_gzip()
        .no_brotli()
        .build()
        .expect("raw client");

    // 1. GET /
    let root_resp = raw_client
        .get(srv.url("/"))
        .header(header::ORIGIN, "https://untrusted.example")
        .send()
        .await
        .unwrap();
    assert_eq!(root_resp.status(), 200);
    assert_eq!(
        root_resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/html; charset=utf-8")
    );
    assert_eq!(
        root_resp
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-cache")
    );
    assert_security_headers(root_resp.headers(), "GET /");
    assert!(
        root_resp
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none(),
        "GET / must never emit ACAO"
    );
    let root_etag = root_resp
        .headers()
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .expect("ETag on GET /")
        .to_owned();
    assert!(
        root_etag.starts_with("W/\"") && root_etag.ends_with('"'),
        "expected weak ETag, got {root_etag}"
    );
    let index_bytes = root_resp.bytes().await.unwrap();
    let index_html = String::from_utf8(index_bytes.to_vec()).expect("UTF-8 index.html");
    assert!(index_html.contains("<div id=\"root\"></div>"));

    // 2. If-None-Match -> 304 Not Modified (weak ETag, strong ETag, comma-separated list, and `*`)
    let strong_etag = root_etag.strip_prefix("W/").unwrap().to_owned();
    for inm in [
        root_etag.as_str(),
        strong_etag.as_str(),
        &format!("W/\"deadbeef\", {root_etag}"),
        "*",
    ] {
        let not_mod = raw_client
            .get(srv.url("/"))
            .header(header::IF_NONE_MATCH, inm)
            .send()
            .await
            .unwrap();
        assert_eq!(
            not_mod.status(),
            304,
            "If-None-Match: {inm} must return 304 Not Modified"
        );
        assert_eq!(
            not_mod
                .headers()
                .get(header::ETAG)
                .and_then(|v| v.to_str().ok()),
            Some(root_etag.as_str())
        );
        assert_eq!(
            not_mod
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );
        assert_security_headers(not_mod.headers(), "304 /");
        assert!(not_mod.bytes().await.unwrap().is_empty());
    }

    // 3. HEAD / (both plain and with Accept-Encoding: gzip) -> 200, metadata intact, 0-byte body!
    for accept_enc in [None, Some("gzip"), Some("br, gzip")] {
        let mut req = raw_client.head(srv.url("/"));
        if let Some(enc) = accept_enc {
            req = req.header(header::ACCEPT_ENCODING, enc);
        }
        let head_resp = req.send().await.unwrap();
        assert_eq!(head_resp.status(), 200);
        assert_eq!(
            head_resp
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            head_resp
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache")
        );
        assert_eq!(
            head_resp
                .headers()
                .get(header::ETAG)
                .and_then(|v| v.to_str().ok()),
            Some(root_etag.as_str())
        );
        assert_security_headers(head_resp.headers(), "HEAD /");
        assert!(
            head_resp.bytes().await.unwrap().is_empty(),
            "HEAD / body must be 0 bytes (accept-encoding={accept_enc:?})"
        );
    }

    // HEAD / with matching If-None-Match -> 304 Not Modified, empty body.
    let head_304 = raw_client
        .head(srv.url("/"))
        .header(header::IF_NONE_MATCH, &root_etag)
        .send()
        .await
        .unwrap();
    assert_eq!(head_304.status(), 304);
    assert!(head_304.bytes().await.unwrap().is_empty());

    // GET / with Accept-Encoding: gzip -> compressed response (`content-encoding: gzip`).
    let gz_root = raw_client
        .get(srv.url("/"))
        .header(header::ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .unwrap();
    assert_eq!(gz_root.status(), 200);
    assert_eq!(
        gz_root
            .headers()
            .get(header::CONTENT_ENCODING)
            .and_then(|v| v.to_str().ok()),
        Some("gzip")
    );

    // 4. Parse every `/assets/*` script/stylesheet from index.html and verify GET, HEAD, and 304!
    let referenced = extract_asset_hrefs_and_srcs(&index_html);
    assert!(
        referenced.len() >= 2,
        "expected JS & CSS asset references in index.html, found {referenced:?}"
    );
    for asset_path in &referenced {
        let expected_mime = mime_for_path(asset_path);
        let resp = raw_client.get(srv.url(asset_path)).send().await.unwrap();
        assert_eq!(resp.status(), 200, "GET {asset_path}");
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(expected_mime),
            "MIME on {asset_path}"
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable"),
            "Cache-Control on {asset_path}"
        );
        assert_security_headers(resp.headers(), asset_path);
        assert!(resp
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none());
        let asset_etag = resp
            .headers()
            .get(header::ETAG)
            .and_then(|v| v.to_str().ok())
            .expect("ETag on asset")
            .to_owned();
        let body = resp.bytes().await.unwrap();
        assert!(!body.is_empty(), "empty body for {asset_path}");

        // HEAD with Accept-Encoding: gzip -> 200, headers intact, 0-byte body!
        let head = raw_client
            .head(srv.url(asset_path))
            .header(header::ACCEPT_ENCODING, "gzip")
            .send()
            .await
            .unwrap();
        assert_eq!(head.status(), 200, "HEAD {asset_path}");
        assert_eq!(
            head.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(expected_mime)
        );
        assert_eq!(
            head.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );
        assert_eq!(
            head.headers()
                .get(header::ETAG)
                .and_then(|v| v.to_str().ok()),
            Some(asset_etag.as_str())
        );
        assert!(head.bytes().await.unwrap().is_empty());

        // Conditional GET -> 304 Not Modified!
        let cond = raw_client
            .get(srv.url(asset_path))
            .header(header::IF_NONE_MATCH, &asset_etag)
            .send()
            .await
            .unwrap();
        assert_eq!(cond.status(), 304, "304 on {asset_path}");
        assert_eq!(
            cond.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );
        assert!(cond.bytes().await.unwrap().is_empty());
    }

    // 5. Verify ALL embedded `/assets/*` files match `apps/dashboard/dist/assets` and are served cleanly with accurate MIME types.
    let mut all_assets: Vec<String> = embedded_asset_paths()
        .into_iter()
        .filter(|p| p.starts_with("assets/"))
        .collect();
    all_assets.sort();
    let dist_assets_dir =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/dashboard/dist/assets");
    let mut disk_assets: Vec<String> = std::fs::read_dir(&dist_assets_dir)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", dist_assets_dir.display()))
        .map(|entry| {
            let entry = entry.unwrap();
            format!("assets/{}", entry.file_name().to_string_lossy())
        })
        .collect();
    disk_assets.sort();
    assert!(!disk_assets.is_empty(), "expected non-empty dist/assets");
    assert_eq!(
        all_assets, disk_assets,
        "embedded assets must match apps/dashboard/dist/assets exactly"
    );
    for rel in &all_assets {
        let url = srv.url(&format!("/{rel}"));
        let resp = raw_client.get(&url).send().await.unwrap();
        assert_eq!(resp.status(), 200, "GET /{rel}");
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some(mime_for_path(rel)),
            "MIME mismatch on /{rel}"
        );
        assert_eq!(
            resp.headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("public, max-age=31536000, immutable")
        );
        assert!(!resp.bytes().await.unwrap().is_empty());
    }

    srv.shutdown().await;
}

#[tokio::test]
async fn spa_deep_routes_missing_assets_traversal_methods_api_mcp_and_healthz() {
    let srv = TestServer::start().await;

    let root_bytes = srv
        .client
        .get(srv.url("/"))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();

    // 1. Deep SPA client routes -> 200 text/html; charset=utf-8, no-cache, byte-identical to GET /
    for route in [
        "/index.html",
        "/overview",
        "/acquisition",
        "/funnels",
        "/retention",
        "/experiments",
        "/flags",
        "/explorer",
        "/replays",
        "/replays/0193a8f2-1234-7000-8000-000000000001",
        "/sql",
        "/health",
        "/settings",
    ] {
        let resp = srv.client.get(srv.url(route)).send().await.unwrap();
        assert_eq!(resp.status(), 200, "GET {route}");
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
        assert_security_headers(resp.headers(), route);
        assert!(resp
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none());
        let bytes = resp.bytes().await.unwrap();
        assert_eq!(
            bytes, root_bytes,
            "SPA route {route} must be byte-identical to GET /"
        );
    }

    // 2. Missing `/assets/*` -> strict JSON 404 (NEVER index.html!)
    for missing_asset in [
        "/assets/nonexistent.js",
        "/assets/missing.css",
        "/assets/",
        "/assets",
    ] {
        let resp = srv.client.get(srv.url(missing_asset)).send().await.unwrap();
        assert_eq!(resp.status(), 404, "missing asset {missing_asset}");
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        assert_security_headers(resp.headers(), missing_asset);
        let body: Value = resp.json().await.expect("JSON 404 body");
        assert_eq!(body["code"], "not_found");
    }

    // 3. Path traversal & encoded separator attempts over raw TCP -> 404 (NEVER 200/index.html!)
    for traversal in [
        "/assets/../index.html",
        "/assets/%2e%2e/index.html",
        "/assets/%2E%2E/index.html",
        "/assets/foo%5cbar.js",
        "/%2e%2e/etc/passwd",
        "/assets/foo%00.js",
        "/./overview",
    ] {
        let (status, raw_resp) = raw_http_request(&srv.base_url, traversal).await;
        assert_eq!(
            status, 404,
            "traversal path {traversal} must return 404, got response:\n{raw_resp}"
        );
        assert!(
            !raw_resp.contains("<div id=\"root\">"),
            "traversal path {traversal} must never return index.html"
        );
    }

    // 4. Non-GET/HEAD methods on SPA & asset paths -> 405 Method Not Allowed with Allow: GET, HEAD
    for (method, path) in [
        (Method::POST, "/"),
        (Method::PUT, "/funnels"),
        (Method::PATCH, "/sql"),
        (Method::DELETE, "/replays/abc"),
        (Method::POST, "/assets/foo.js"),
        (Method::OPTIONS, "/"),
    ] {
        let resp = srv
            .client
            .request(method.clone(), srv.url(path))
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            405,
            "{method} {path} must return 405 Method Not Allowed"
        );
        assert_eq!(
            resp.headers()
                .get(header::ALLOW)
                .and_then(|v| v.to_str().ok()),
            Some("GET, HEAD"),
            "{method} {path} must include Allow: GET, HEAD"
        );
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        assert_security_headers(resp.headers(), &format!("{method} {path}"));
        let body: Value = resp.json().await.expect("405 JSON body");
        assert_eq!(body["code"], "method_not_allowed");
    }

    // 5. API & MCP namespace 404 guards (GET & POST) -> strict JSON 404, NEVER index.html, no ACAO leak!
    for (method, path) in [
        (Method::GET, "/api"),
        (Method::GET, "/api/"),
        (Method::GET, "/api/nonexistent"),
        (Method::GET, "/api/admin2"),
        (Method::GET, "/api/v1"),
        (Method::GET, "/api/v1/"),
        (Method::GET, "/api/v1/nonexistent"),
        (Method::GET, "/api/auth"),
        (Method::GET, "/api/auth/"),
        (Method::GET, "/api/auth/nonexistent"),
        (Method::GET, "/mcp/nonexistent"),
        (Method::POST, "/api/nonexistent"),
        (Method::POST, "/mcp/nonexistent"),
    ] {
        let resp = srv
            .client
            .request(method.clone(), srv.url(path))
            .header(header::ORIGIN, "https://external-attacker.example")
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            404,
            "{method} {path} must return 404 Not Found"
        );
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        assert_security_headers(resp.headers(), &format!("{method} {path}"));
        assert!(
            resp.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .is_none(),
            "{method} {path} must not leak ACAO when RATATA_CORS_ORIGIN is unset"
        );
        let body: Value = resp.json().await.expect("404 JSON body");
        assert_eq!(body["error"], "not found");
        assert_eq!(body["code"], "not_found");
    }

    // 6. Unauthenticated GET /healthz -> 200 OK, strictly {"status":"ok"} (1 JSON key).
    let health = srv.client.get(srv.url("/healthz")).send().await.unwrap();
    assert_eq!(health.status(), 200);
    assert_security_headers(health.headers(), "GET /healthz");
    let health_json: Value = health.json().await.expect("healthz JSON");
    let obj = health_json.as_object().expect("healthz JSON object");
    assert_eq!(obj.len(), 1);
    assert_eq!(obj.get("status").and_then(Value::as_str), Some("ok"));

    srv.shutdown().await;
}
