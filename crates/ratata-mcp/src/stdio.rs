//! Stdio and generic async I/O transports for `ratata-server mcp-stdio` and deterministic tests.

use crate::server::RatataMcpServer;
use rmcp::service::QuitReason;
use rmcp::ServiceExt;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncWrite};

/// Error returned by [`run_stdio`] or [`serve_io`].
#[derive(Debug, Error)]
pub enum McpStdioError {
    #[error("MCP stdio initialization failed: {0}")]
    Initialize(String),

    #[error("MCP stdio service task join error: {0}")]
    Join(#[from] tokio::task::JoinError),
}

/// Runs [`RatataMcpServer`] over process `stdin`/`stdout` via `rmcp::transport::io::stdio_pipes()`.
///
/// On Linux when stdin/stdout are FIFOs, `stdio_pipes()` uses non-blocking pipe handles so
/// shutdown does not leak a blocked stdin thread; on other platforms or non-FIFO streams it
/// falls back transparently to Tokio's standard handles.
///
/// Callers MUST direct all tracing/logging exclusively to `stderr` so `stdout` carries ONLY
/// newline-delimited JSON-RPC 2.0 frames.
pub async fn run_stdio(server: RatataMcpServer) -> Result<QuitReason, McpStdioError> {
    let (read, write) = rmcp::transport::io::stdio_pipes();
    serve_io(server, read, write).await
}

/// Serves [`RatataMcpServer`] over an arbitrary async `(read, write)` stream pair using
/// newline-delimited JSON-RPC 2.0 framing.
pub async fn serve_io<R, W>(
    server: RatataMcpServer,
    read: R,
    write: W,
) -> Result<QuitReason, McpStdioError>
where
    R: AsyncRead + Send + Unpin + 'static,
    W: AsyncWrite + Send + Unpin + 'static,
{
    let running = server
        .serve((read, write))
        .await
        .map_err(|err| McpStdioError::Initialize(err.to_string()))?;
    let reason = running.waiting().await?;
    Ok(reason)
}
