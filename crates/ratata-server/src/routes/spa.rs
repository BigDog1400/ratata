//! Embedded React + TanStack SPA static file handler (`rust-embed 8.14.0`).
//!
//! Serves the compiled `apps/dashboard/dist` bundle directly from the single `ratata-server`
//! binary with:
//! - Strict `/api` and `/mcp` namespace isolation (JSON `404`, never `index.html`).
//! - Method restriction (`GET`/`HEAD` only; all other methods return `405 Method Not Allowed` with
//!   `Allow: GET, HEAD`).
//! - Path traversal and percent-encoded separator rejection (`404`).
//! - Immutable long-lived caching for hashed `/assets/*` bundles (`Cache-Control: public,
//!   max-age=31536000, immutable`), short caching for root-level static files, and `no-cache` for
//!   `index.html` SPA fallback routes.
//! - Weak SHA-256 `ETag` generation with RFC 9110 §13.1.2 `If-None-Match` (`304 Not Modified`).

use crate::error::ApiError;
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use rust_embed::{EmbeddedFile, RustEmbed};
use std::borrow::Cow;

const CACHE_CONTROL_IMMUTABLE: &str = "public, max-age=31536000, immutable";
const CACHE_CONTROL_STATIC: &str = "public, max-age=3600";
const CACHE_CONTROL_NO_CACHE: &str = "no-cache";

#[derive(RustEmbed)]
#[folder = "../../apps/dashboard/dist"]
struct DashboardAssets;

/// Root Axum fallback serving the embedded dashboard SPA and hashed `/assets/*` files.
pub async fn spa_fallback(method: Method, uri: Uri, headers: HeaderMap) -> Response {
    let path = uri.path();
    let rel = path.trim_start_matches('/');

    // 1. API / MCP Namespace Guard (FIRST, before method check — never return index.html!).
    if is_reserved_namespace(path, rel) {
        return ApiError::not_found("not found").into_response();
    }

    // 2. Method Check (`GET` and `HEAD` only).
    if method != Method::GET && method != Method::HEAD {
        return method_not_allowed_response();
    }

    // 3. Path Traversal / Malformed Path Guard.
    if is_malformed_or_traversal_path(path) {
        return ApiError::not_found("not found").into_response();
    }

    let is_head = method == Method::HEAD;

    // 4. Asset / exact file / SPA fallback dispatch.
    if rel == "assets" || rel.starts_with("assets/") {
        return match DashboardAssets::get(rel) {
            Some(file) => serve_embedded_file(
                file,
                mime_for_path(rel),
                CACHE_CONTROL_IMMUTABLE,
                &headers,
                is_head,
            ),
            None => ApiError::not_found("asset not found").into_response(),
        };
    }

    if !rel.is_empty() && rel != "index.html" {
        if let Some(file) = DashboardAssets::get(rel) {
            return serve_embedded_file(
                file,
                mime_for_path(rel),
                CACHE_CONTROL_STATIC,
                &headers,
                is_head,
            );
        }
    }

    match DashboardAssets::get("index.html") {
        Some(file) => serve_embedded_file(
            file,
            "text/html; charset=utf-8",
            CACHE_CONTROL_NO_CACHE,
            &headers,
            is_head,
        ),
        None => ApiError::internal("embedded dashboard index.html is missing").into_response(),
    }
}

/// Returns all embedded asset paths (useful for diagnostics and tests).
pub fn embedded_asset_paths() -> Vec<String> {
    DashboardAssets::iter().map(|p| p.into_owned()).collect()
}

/// Pure-Rust MIME mapper for embedded dashboard static files.
pub fn mime_for_path(path: &str) -> &'static str {
    let filename = path.rsplit('/').next().unwrap_or(path);
    let ext = match filename.rsplit_once('.') {
        Some((_, ext)) => ext,
        None => return "application/octet-stream",
    };

    if ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm") {
        "text/html; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("js") || ext.eq_ignore_ascii_case("mjs") {
        "application/javascript; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("css") {
        "text/css; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("svg") {
        "image/svg+xml"
    } else if ext.eq_ignore_ascii_case("png") {
        "image/png"
    } else if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        "image/jpeg"
    } else if ext.eq_ignore_ascii_case("webp") {
        "image/webp"
    } else if ext.eq_ignore_ascii_case("ico") {
        "image/x-icon"
    } else if ext.eq_ignore_ascii_case("json") || ext.eq_ignore_ascii_case("map") {
        "application/json; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("wasm") {
        "application/wasm"
    } else if ext.eq_ignore_ascii_case("woff") {
        "font/woff"
    } else if ext.eq_ignore_ascii_case("woff2") {
        "font/woff2"
    } else if ext.eq_ignore_ascii_case("txt") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

fn is_reserved_namespace(path: &str, rel: &str) -> bool {
    path == "/api"
        || path.starts_with("/api/")
        || path == "/mcp"
        || path.starts_with("/mcp/")
        || rel == "api"
        || rel.starts_with("api/")
        || rel == "mcp"
        || rel.starts_with("mcp/")
}

fn is_malformed_or_traversal_path(path: &str) -> bool {
    if path.contains('\0') || path.contains('\\') {
        return true;
    }
    if path.split('/').any(|seg| seg == ".." || seg == ".") {
        return true;
    }
    let lower = path.to_ascii_lowercase();
    lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00")
}

fn method_not_allowed_response() -> Response {
    Response::builder()
        .status(StatusCode::METHOD_NOT_ALLOWED)
        .header(header::ALLOW, HeaderValue::from_static("GET, HEAD"))
        .header(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        )
        .body(Body::from(
            r#"{"error":"method not allowed","code":"method_not_allowed"}"#,
        ))
        .expect("valid 405 JSON response")
}

fn serve_embedded_file(
    file: EmbeddedFile,
    content_type: &'static str,
    cache_control: &'static str,
    req_headers: &HeaderMap,
    is_head: bool,
) -> Response {
    let sha_hex = hex::encode(file.metadata.sha256_hash());
    let opaque_quoted = format!("\"{sha_hex}\"");
    let weak_etag = format!("W/{opaque_quoted}");

    if if_none_match_matches(req_headers, &opaque_quoted) {
        let mut resp = Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(
                header::CACHE_CONTROL,
                HeaderValue::from_static(cache_control),
            )
            .body(Body::empty())
            .expect("valid 304 response");
        if let Ok(etag_val) = HeaderValue::from_str(&weak_etag) {
            resp.headers_mut().insert(header::ETAG, etag_val);
        }
        return resp;
    }

    let content_len = file.data.len();
    let body = if is_head {
        Body::empty()
    } else {
        match file.data {
            Cow::Borrowed(slice) => Body::from(Bytes::from_static(slice)),
            Cow::Owned(vec) => Body::from(vec),
        }
    };

    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, HeaderValue::from_static(content_type))
        .header(
            header::CACHE_CONTROL,
            HeaderValue::from_static(cache_control),
        )
        .body(body)
        .expect("valid 200 SPA response");

    if let Ok(etag_val) = HeaderValue::from_str(&weak_etag) {
        resp.headers_mut().insert(header::ETAG, etag_val);
    }
    if let Ok(len_val) = HeaderValue::from_str(&content_len.to_string()) {
        resp.headers_mut().insert(header::CONTENT_LENGTH, len_val);
    }
    resp
}

/// Evaluates `If-None-Match` using RFC 9110 §13.1.2 weak comparison.
fn if_none_match_matches(headers: &HeaderMap, expected_opaque_quoted: &str) -> bool {
    for raw_val in headers.get_all(header::IF_NONE_MATCH) {
        let Ok(header_str) = raw_val.to_str() else {
            continue;
        };
        if header_str.trim() == "*" {
            return true;
        }
        for candidate in split_etag_list(header_str) {
            let trimmed = candidate.trim();
            if trimmed == "*" {
                return true;
            }
            let normalized = trimmed.strip_prefix("W/").unwrap_or(trimmed);
            if normalized == expected_opaque_quoted {
                return true;
            }
        }
    }
    false
}

/// Splits a comma-separated `If-None-Match` header value while respecting double-quoted opaque tags.
fn split_etag_list(input: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut in_quotes = false;
    let mut start = 0usize;
    for (idx, ch) in input.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            ',' if !in_quotes => {
                parts.push(&input[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    if start <= input.len() {
        parts.push(&input[start..]);
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_mapper_covers_all_dashboard_extensions() {
        assert_eq!(mime_for_path("index.html"), "text/html; charset=utf-8");
        assert_eq!(
            mime_for_path("assets/index-ABC.js"),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_for_path("assets/chunk.mjs"),
            "application/javascript; charset=utf-8"
        );
        assert_eq!(
            mime_for_path("assets/index-XYZ.css"),
            "text/css; charset=utf-8"
        );
        assert_eq!(mime_for_path("logo.svg"), "image/svg+xml");
        assert_eq!(mime_for_path("icon.png"), "image/png");
        assert_eq!(mime_for_path("photo.jpg"), "image/jpeg");
        assert_eq!(mime_for_path("photo.JPEG"), "image/jpeg");
        assert_eq!(mime_for_path("img.webp"), "image/webp");
        assert_eq!(mime_for_path("favicon.ico"), "image/x-icon");
        assert_eq!(
            mime_for_path("manifest.json"),
            "application/json; charset=utf-8"
        );
        assert_eq!(mime_for_path("engine.wasm"), "application/wasm");
        assert_eq!(mime_for_path("font.woff"), "font/woff");
        assert_eq!(mime_for_path("font.woff2"), "font/woff2");
        assert_eq!(mime_for_path("robots.txt"), "text/plain; charset=utf-8");
        assert_eq!(
            mime_for_path("assets/app.js.map"),
            "application/json; charset=utf-8"
        );
        assert_eq!(mime_for_path("README"), "application/octet-stream");
        assert_eq!(mime_for_path("file.bin"), "application/octet-stream");
    }

    #[test]
    fn etag_weak_comparison_follows_rfc_9110() {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_static("W/\"aaa\", \"bbb\", W/\"deadbeef\""),
        );
        assert!(if_none_match_matches(&headers, "\"deadbeef\""));
        assert!(if_none_match_matches(&headers, "\"bbb\""));
        assert!(!if_none_match_matches(&headers, "\"ccc\""));

        let mut star = HeaderMap::new();
        star.insert(header::IF_NONE_MATCH, HeaderValue::from_static("*"));
        assert!(if_none_match_matches(&star, "\"anything\""));
    }

    #[test]
    fn traversal_guard_rejects_encoded_and_raw_segments() {
        for bad in [
            "/assets/../index.html",
            "/assets/./index.js",
            "/assets/%2e%2e/index.html",
            "/assets/%2E%2E/index.html",
            "/assets/foo%5cbar.js",
            "/assets/foo%5Cbar.js",
            "/assets/foo%2fbar.js",
            "/%2e%2e/etc/passwd",
            "/assets/foo%00.js",
            "/assets/foo\\bar.js",
            "/assets/foo\0bar.js",
        ] {
            assert!(
                is_malformed_or_traversal_path(bad),
                "expected traversal guard to reject '{bad}'"
            );
        }

        for good in [
            "/",
            "/overview",
            "/replays/0193a8f2-1234-7000-8000-000000000001",
            "/assets/index-DGx9JVvB.js",
            "/assets/_sessionId-1A-wGz_c.css",
        ] {
            assert!(
                !is_malformed_or_traversal_path(good),
                "expected traversal guard to allow '{good}'"
            );
        }
    }

    #[test]
    fn embedded_assets_contain_index_and_hashed_assets() {
        let paths = embedded_asset_paths();
        assert!(
            paths.iter().any(|p| p == "index.html"),
            "index.html must be embedded"
        );
        let asset_count = paths.iter().filter(|p| p.starts_with("assets/")).count();
        assert!(
            asset_count >= 18,
            "expected >= 18 embedded assets/* files, got {asset_count}"
        );
    }
}
