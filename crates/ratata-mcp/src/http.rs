//! Stateless Streamable HTTP transport builder for mounting `/mcp` on Axum.

use crate::server::RatataMcpServer;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Builds a stateless MCP Streamable HTTP Tower service (`NeverSessionManager`, JSON responses,
/// no host allowlist restriction, clean cancellation on shutdown).
///
/// Designed for `ratata-server` to mount behind its Bearer authentication middleware (`rat_mcp_*`
/// / `rat_sk_*`) at `/mcp`:
/// - `legacy_session_mode(false)`: zero in-memory session table growth on 256 MB RAM; `GET` and
///   `DELETE` return `405 Method Not Allowed` (`Allow: POST`) per MCP `2025-11-25` stateless spec.
/// - `json_response(true)`: returns direct `application/json` responses for request/response RPCs.
/// - `disable_allowed_hosts()`: permits Fly.io `*.fly.dev`, Docker `host.docker.internal`, and
///   custom reverse-proxy `Host` headers (authentication middleware already guards `/mcp`).
/// - `sse_keep_alive(None)`: disables background keepalive timers.
pub fn build_streamable_http_service(
    server: RatataMcpServer,
    shutdown_ct: CancellationToken,
) -> StreamableHttpService<RatataMcpServer, NeverSessionManager> {
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .disable_allowed_hosts()
        .with_sse_keep_alive(None)
        .with_cancellation_token(shutdown_ct);

    StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(NeverSessionManager::default()),
        config,
    )
}
