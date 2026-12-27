//! MCP authentication context, project-scope isolation, and structured tool error mapping.

use ratata_core::ProjectId;
use ratata_storage::{ApiKeyType, SqlConsoleError, Storage, StorageError};
use rmcp::model::CallToolResult;
use rmcp::service::RequestContext;
use rmcp::RoleServer;
use serde_json::json;

/// Authenticated caller identity injected into HTTP request extensions by `ratata-server`'s
/// `/mcp` Bearer authentication middleware.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpAuthContext {
    pub key_id: i64,
    pub key_type: ApiKeyType,
    pub key_prefix: String,
    pub project_id: Option<ProjectId>,
}

/// Sanitized domain/auth/SQL/validation error returned to MCP callers as `isError: true`
/// structured tool output (`{ "error": ..., "code": ... }`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpToolError {
    pub code: &'static str,
    pub message: String,
}

impl McpToolError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }

    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self::new("invalid_input", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    pub fn sql_forbidden(message: impl Into<String>) -> Self {
        Self::new("sql_forbidden", message)
    }

    pub fn sql_timeout(message: impl Into<String>) -> Self {
        Self::new("sql_timeout", message)
    }

    pub fn sql_invalid(message: impl Into<String>) -> Self {
        Self::new("sql_invalid", message)
    }

    pub fn pool_busy(message: impl Into<String>) -> Self {
        Self::new("pool_busy", message)
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self::new("cancelled", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("internal_error", message)
    }

    /// Converts this error into an MCP `CallToolResult` with `isError: true` and structured
    /// `{ "error": ..., "code": ... }` JSON payload.
    pub fn into_call_tool_result(self) -> CallToolResult {
        CallToolResult::structured_error(json!({
            "error": self.message,
            "code": self.code,
        }))
    }
}

/// Extracts [`McpAuthContext`] injected into HTTP request extensions by the Streamable HTTP
/// transport middleware. Returns `None` in stdio mode (or when no HTTP auth extension is present).
pub fn extract_auth_context(ctx: &RequestContext<RoleServer>) -> Option<&McpAuthContext> {
    ctx.extensions
        .get::<http::request::Parts>()
        .and_then(|parts| parts.extensions.get::<McpAuthContext>())
}

/// Defense-in-depth fail-closed caller allowlist applied to `tools/list` and ALL 8 MCP tools
/// (including `get_server_health`).
///
/// - `None` (stdio mode) -> allowed.
/// - `ApiKeyType::Admin` -> allowed.
/// - `ApiKeyType::Mcp` with `project_id: Some(_)` -> allowed.
/// - `ApiKeyType::Mcp` with `project_id: None` -> rejected with `code: "forbidden"`.
/// - `ApiKeyType::Public` or any other key type -> rejected with `code: "forbidden"`.
pub fn check_caller_allowed(auth_ctx: Option<&McpAuthContext>) -> Result<(), McpToolError> {
    match auth_ctx {
        None => Ok(()),
        Some(auth) if auth.key_type == ApiKeyType::Admin => Ok(()),
        Some(auth) if auth.key_type == ApiKeyType::Mcp => {
            if auth.project_id.is_some() {
                Ok(())
            } else {
                Err(McpToolError::forbidden("MCP key is not bound to a project"))
            }
        }
        Some(auth) if auth.key_type == ApiKeyType::Public => Err(McpToolError::forbidden(
            "public API keys cannot access MCP tools",
        )),
        Some(_) => Err(McpToolError::forbidden(
            "API key type is not permitted for MCP access",
        )),
    }
}

/// Zero-I/O project-scope authorization guard for project-scoped MCP tools.
///
/// Invoked strictly BEFORE parameter parsing/validation (and before any storage I/O) so
/// cross-project requests from scoped `rat_mcp_*` keys ALWAYS return `code: "forbidden"`
/// instead of leaking validation errors (`invalid_input`) or existence checks (`not_found`).
///
/// Guarantees:
/// - Invokes [`check_caller_allowed`] first (rejecting `ApiKeyType::Public`, unbound
///   `ApiKeyType::Mcp { project_id: None }`, and any unrecognized key type).
/// - For bound `ApiKeyType::Mcp { project_id: Some(bound_pid) }`, rejects any explicit
///   `arg_pid == Some(requested_pid)` where `requested_pid != bound_pid` with
///   `code: "forbidden"` (`"MCP key is scoped to project {bound_pid}"`).
pub fn check_project_scope_allowed(
    auth_ctx: Option<&McpAuthContext>,
    arg_pid: Option<ProjectId>,
) -> Result<(), McpToolError> {
    check_caller_allowed(auth_ctx)?;

    if let Some(auth) = auth_ctx {
        if auth.key_type == ApiKeyType::Mcp {
            let Some(bound_pid) = auth.project_id else {
                return Err(McpToolError::forbidden("MCP key is not bound to a project"));
            };
            if let Some(requested_pid) = arg_pid {
                if requested_pid != bound_pid {
                    return Err(McpToolError::forbidden(format!(
                        "MCP key is scoped to project {bound_pid}"
                    )));
                }
            }
        }
    }

    Ok(())
}

/// Resolves and verifies the target `ProjectId` for project-scoped MCP tools.
///
/// Must be invoked inside `tokio::task::spawn_blocking` alongside the tool's storage query
/// so zero SQLite I/O runs on async Tokio worker threads.
///
/// Isolation guarantees:
/// - `ApiKeyType::Public` is ALWAYS rejected with `code: "forbidden"`.
/// - `ApiKeyType::Mcp` bound to `Some(bound_pid)`: if `arg_pid == Some(p)` with `p != bound_pid`,
///   immediately returns `code: "forbidden"` BEFORE querying whether project `p` exists
///   (preventing cross-tenant project existence probing).
/// - `ApiKeyType::Mcp` with `project_id == None`: fails closed with `code: "forbidden"`.
/// - `ApiKeyType::Admin`: uses `arg_pid.or(auth_ctx.project_id).or(default_project_id)`, falling
///   back to the sole project when `storage.list_projects()?.len() == 1`, otherwise `invalid_input`.
/// - Stdio (`auth_ctx.is_none()`): uses `arg_pid.or(default_project_id)`, falling back to the
///   sole project when `storage.list_projects()?.len() == 1`, otherwise `invalid_input`.
/// - Always verifies `storage.get_project(pid)?.is_some()` (`not_found` if absent).
pub fn resolve_project_id(
    storage: &Storage,
    auth_ctx: Option<&McpAuthContext>,
    default_project_id: Option<ProjectId>,
    arg_pid: Option<ProjectId>,
) -> Result<ProjectId, McpToolError> {
    check_project_scope_allowed(auth_ctx, arg_pid)?;

    let pid = match auth_ctx {
        Some(auth) if auth.key_type == ApiKeyType::Mcp => {
            let Some(bound_pid) = auth.project_id else {
                return Err(McpToolError::forbidden("MCP key is not bound to a project"));
            };
            bound_pid
        }
        Some(auth) if auth.key_type == ApiKeyType::Admin => resolve_unbounded_project_id(
            storage,
            arg_pid.or(auth.project_id).or(default_project_id),
        )?,
        Some(_) => {
            return Err(McpToolError::forbidden(
                "API key type is not permitted for MCP access",
            ));
        }
        None => resolve_unbounded_project_id(storage, arg_pid.or(default_project_id))?,
    };

    let exists = storage
        .get_project(pid)
        .map_err(map_storage_error)?
        .is_some();
    if !exists {
        return Err(McpToolError::not_found(format!("project {pid} not found")));
    }

    Ok(pid)
}

fn resolve_unbounded_project_id(
    storage: &Storage,
    candidate: Option<ProjectId>,
) -> Result<ProjectId, McpToolError> {
    if let Some(pid) = candidate {
        return Ok(pid);
    }
    let projects = storage.list_projects().map_err(map_storage_error)?;
    if projects.len() == 1 {
        return Ok(projects[0].id);
    }
    Err(McpToolError::invalid_input("project_id is required"))
}

/// Maps [`StorageError`] into a sanitized [`McpToolError`] without leaking filesystem paths,
/// SQLite internal details, or secrets.
pub fn map_storage_error(err: StorageError) -> McpToolError {
    match err {
        StorageError::NotFound(msg) => McpToolError::not_found(msg),
        StorageError::InvalidInput(msg) | StorageError::Conflict(msg) => {
            McpToolError::invalid_input(msg)
        }
        StorageError::Stats(stats_err) => McpToolError::invalid_input(stats_err.to_string()),
        StorageError::Sqlite(_)
        | StorageError::Io(_)
        | StorageError::Json(_)
        | StorageError::Codec(_)
        | StorageError::Internal(_) => {
            tracing::warn!(error = %err, "MCP storage operation failed");
            McpToolError::internal("storage query failed")
        }
    }
}

/// Maps [`SqlConsoleError`] into a sanitized [`McpToolError`] preserving security-relevant
/// error classifications (`sql_forbidden`, `sql_timeout`, `cancelled`, `sql_invalid`, `pool_busy`)
/// while never leaking internal file paths or secrets.
pub fn map_sql_console_error(err: SqlConsoleError, was_cancelled: bool) -> McpToolError {
    match err {
        SqlConsoleError::Forbidden(msg) => McpToolError::sql_forbidden(msg),
        SqlConsoleError::Timeout(msg) => {
            if was_cancelled || msg.to_ascii_lowercase().contains("cancel") {
                McpToolError::cancelled("SQL query cancelled")
            } else {
                McpToolError::sql_timeout(msg)
            }
        }
        SqlConsoleError::InvalidQuery(msg) => McpToolError::sql_invalid(msg),
        SqlConsoleError::PoolBusy(msg) => McpToolError::pool_busy(msg),
        SqlConsoleError::Storage(storage_err) => map_storage_error(storage_err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use ratata_storage::{CreateProjectInput, StorageConfig};
    use tempfile::TempDir;

    fn test_storage() -> (TempDir, Storage) {
        let dir = TempDir::new().expect("tempdir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
        (dir, storage)
    }

    #[test]
    fn public_key_is_always_forbidden() {
        let auth = McpAuthContext {
            key_id: 1,
            key_type: ApiKeyType::Public,
            key_prefix: "rat_pk_12345678".to_owned(),
            project_id: Some(1),
        };
        let err = check_caller_allowed(Some(&auth)).expect_err("public key must fail");
        assert_eq!(err.code, "forbidden");

        let (_dir, storage) = test_storage();
        let err = resolve_project_id(&storage, Some(&auth), Some(1), Some(1))
            .expect_err("public key must fail project resolution");
        assert_eq!(err.code, "forbidden");
    }

    #[test]
    fn mcp_key_enforces_strict_project_isolation_before_existence_check() {
        let (_dir, storage) = test_storage();
        let now = Utc::now();
        let p1 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Alpha".to_owned(),
                    slug: Some("alpha".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p1");
        let p2 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Beta".to_owned(),
                    slug: Some("beta".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p2");

        let scoped_mcp = McpAuthContext {
            key_id: 10,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_aaaaaaaa".to_owned(),
            project_id: Some(p1.id),
        };

        // Defaulting to bound project succeeds.
        assert_eq!(
            resolve_project_id(&storage, Some(&scoped_mcp), Some(p2.id), None).unwrap(),
            p1.id
        );
        // Explicit matching project succeeds.
        assert_eq!(
            resolve_project_id(&storage, Some(&scoped_mcp), None, Some(p1.id)).unwrap(),
            p1.id
        );
        // Cross-project request to existing project returns forbidden.
        let err = resolve_project_id(&storage, Some(&scoped_mcp), None, Some(p2.id))
            .expect_err("cross-project must be forbidden");
        assert_eq!(err.code, "forbidden");
        assert!(err.message.contains(&format!("project {}", p1.id)));

        // Cross-project request to NON-EXISTENT project STILL returns forbidden (no probing!).
        let err = resolve_project_id(&storage, Some(&scoped_mcp), None, Some(999_999))
            .expect_err("cross-project nonexistent must still be forbidden");
        assert_eq!(err.code, "forbidden");
        assert!(err.message.contains(&format!("project {}", p1.id)));

        // Unbound MCP key fails closed with forbidden.
        let unbound_mcp = McpAuthContext {
            key_id: 11,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_bbbbbbbb".to_owned(),
            project_id: None,
        };
        let err = resolve_project_id(&storage, Some(&unbound_mcp), Some(p1.id), Some(p1.id))
            .expect_err("unbound MCP key must fail closed");
        assert_eq!(err.code, "forbidden");
    }

    #[test]
    fn admin_and_stdio_project_resolution_single_vs_multi_project() {
        let (_dir, storage) = test_storage();
        let now = Utc::now();
        let p1 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Solo".to_owned(),
                    slug: Some("solo".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p1");

        let admin = McpAuthContext {
            key_id: 2,
            key_type: ApiKeyType::Admin,
            key_prefix: "rat_sk_12345678".to_owned(),
            project_id: None,
        };

        // Single project auto-resolves for both admin and stdio.
        assert_eq!(
            resolve_project_id(&storage, Some(&admin), None, None).unwrap(),
            p1.id
        );
        assert_eq!(
            resolve_project_id(&storage, None, None, None).unwrap(),
            p1.id
        );

        // Add second project: omitting project_id without default now requires explicit project_id.
        let p2 = storage
            .create_project(
                &CreateProjectInput {
                    name: "Second".to_owned(),
                    slug: Some("second".to_owned()),
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create p2");

        let err = resolve_project_id(&storage, Some(&admin), None, None)
            .expect_err("multi-project admin without arg/default must fail");
        assert_eq!(err.code, "invalid_input");

        let err = resolve_project_id(&storage, None, None, None)
            .expect_err("multi-project stdio without arg/default must fail");
        assert_eq!(err.code, "invalid_input");

        // Explicit arg or default resolves cleanly.
        assert_eq!(
            resolve_project_id(&storage, Some(&admin), None, Some(p2.id)).unwrap(),
            p2.id
        );
        assert_eq!(
            resolve_project_id(&storage, None, Some(p2.id), None).unwrap(),
            p2.id
        );

        // Unknown project returns not_found.
        let err = resolve_project_id(&storage, Some(&admin), None, Some(42_424))
            .expect_err("missing project must be not_found");
        assert_eq!(err.code, "not_found");
    }

    #[test]
    fn check_caller_allowed_fail_closed_allowlist() {
        // Stdio (`None`) is allowed.
        assert!(check_caller_allowed(None).is_ok());

        // Admin (with or without project_id) is allowed.
        let admin_global = McpAuthContext {
            key_id: 1,
            key_type: ApiKeyType::Admin,
            key_prefix: "rat_sk_global01".to_owned(),
            project_id: None,
        };
        let admin_scoped = McpAuthContext {
            key_id: 2,
            key_type: ApiKeyType::Admin,
            key_prefix: "rat_sk_scoped01".to_owned(),
            project_id: Some(1),
        };
        assert!(check_caller_allowed(Some(&admin_global)).is_ok());
        assert!(check_caller_allowed(Some(&admin_scoped)).is_ok());

        // Bound MCP key is allowed.
        let bound_mcp = McpAuthContext {
            key_id: 3,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_bound01".to_owned(),
            project_id: Some(1),
        };
        assert!(check_caller_allowed(Some(&bound_mcp)).is_ok());

        // Unbound MCP key MUST fail closed with forbidden.
        let unbound_mcp = McpAuthContext {
            key_id: 4,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_unbound".to_owned(),
            project_id: None,
        };
        let err =
            check_caller_allowed(Some(&unbound_mcp)).expect_err("unbound MCP key must fail closed");
        assert_eq!(err.code, "forbidden");
        assert_eq!(err.message, "MCP key is not bound to a project");

        // Public key (bound or unbound) MUST fail closed with forbidden.
        for pid in [None, Some(1)] {
            let public = McpAuthContext {
                key_id: 5,
                key_type: ApiKeyType::Public,
                key_prefix: "rat_pk_public01".to_owned(),
                project_id: pid,
            };
            let err =
                check_caller_allowed(Some(&public)).expect_err("public API key must be forbidden");
            assert_eq!(err.code, "forbidden");
            assert_eq!(err.message, "public API keys cannot access MCP tools");
        }
    }

    #[test]
    fn check_project_scope_allowed_enforces_bound_project_without_io() {
        let admin = McpAuthContext {
            key_id: 1,
            key_type: ApiKeyType::Admin,
            key_prefix: "rat_sk_admin001".to_owned(),
            project_id: None,
        };
        let bound_mcp = McpAuthContext {
            key_id: 2,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_bound07".to_owned(),
            project_id: Some(7),
        };
        let unbound_mcp = McpAuthContext {
            key_id: 3,
            key_type: ApiKeyType::Mcp,
            key_prefix: "rat_mcp_unbound".to_owned(),
            project_id: None,
        };
        let public = McpAuthContext {
            key_id: 4,
            key_type: ApiKeyType::Public,
            key_prefix: "rat_pk_public07".to_owned(),
            project_id: Some(7),
        };

        // Stdio & Admin pass scope check for any arg_pid (existence checked in resolve_project_id).
        for arg_pid in [None, Some(7), Some(8), Some(0), Some(-1)] {
            assert!(check_project_scope_allowed(None, arg_pid).is_ok());
            assert!(check_project_scope_allowed(Some(&admin), arg_pid).is_ok());
        }

        // Bound MCP key allows omitted or matching project_id.
        assert!(check_project_scope_allowed(Some(&bound_mcp), None).is_ok());
        assert!(check_project_scope_allowed(Some(&bound_mcp), Some(7)).is_ok());

        // Bound MCP key rejects every mismatched project_id (other project, 0, -1, nonexistent).
        for forbidden_pid in [8, 0, -1, 999_999] {
            let err = check_project_scope_allowed(Some(&bound_mcp), Some(forbidden_pid))
                .expect_err("cross-project arg_pid must fail");
            assert_eq!(err.code, "forbidden");
            assert_eq!(err.message, "MCP key is scoped to project 7");
        }

        // Unbound MCP key & Public key fail closed regardless of arg_pid.
        for arg_pid in [None, Some(7), Some(8)] {
            let err = check_project_scope_allowed(Some(&unbound_mcp), arg_pid)
                .expect_err("unbound MCP key must fail");
            assert_eq!(err.code, "forbidden");
            assert_eq!(err.message, "MCP key is not bound to a project");

            let err = check_project_scope_allowed(Some(&public), arg_pid)
                .expect_err("public key must fail");
            assert_eq!(err.code, "forbidden");
            assert_eq!(err.message, "public API keys cannot access MCP tools");
        }
    }
}
