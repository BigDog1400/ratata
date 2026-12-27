//! Identifier validation, safe quoting, collision-free `wh_<source>_<table>` naming,
//! and SQLite case-insensitive duplicate column detection.

use crate::error::PgSyncError;
use crate::models::PgColumnInfo;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// Maximum length of a live SQLite warehouse table name (`wh_<source>_<table>`).
///
/// Leaving room for the 9-byte `"__staging"` suffix keeps staging names `<= 105` bytes,
/// strictly within `ratata-storage`'s 112-byte warehouse table safety limit.
pub const MAX_SQLITE_TABLE_NAME_LEN: usize = 96;

/// Staging table suffix appended during atomic full-sync swaps.
pub const STAGING_TABLE_SUFFIX: &str = "__staging";

/// Maximum accepted length for a discovered external PostgreSQL identifier.
pub const MAX_PG_IDENT_LEN: usize = 256;

/// Maximum accepted length for a user-configured external PostgreSQL identifier
/// (`NAMEDATALEN - 1` = 63 bytes).
pub const MAX_CONFIG_PG_IDENT_LEN: usize = 63;

/// Length of the deterministic hex collision-avoidance hash suffix (`__<10 hex chars>`).
const COLLISION_HASH_HEX_LEN: usize = 10;

/// Validates that a warehouse source name strictly matches `^[a-z][a-z0-9_]{0,31}$`.
pub fn validate_source_name(name: &str) -> Result<(), PgSyncError> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return Err(PgSyncError::InvalidIdentifier(
            "source name must be 1..=32 ASCII characters matching ^[a-z][a-z0-9_]{0,31}$"
                .to_owned(),
        ));
    }
    if !bytes[0].is_ascii_lowercase()
        || !bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_')
    {
        return Err(PgSyncError::InvalidIdentifier(
            "source name must match ^[a-z][a-z0-9_]{0,31}$".to_owned(),
        ));
    }
    Ok(())
}

/// Strictly validates a user-configured PostgreSQL identifier (`schema_name`,
/// `tables[].schema`, `tables[].table`, `tables[].cursor_column`, `tables[].primary_key`).
///
/// Enforces the strict ASCII allowlist `^[A-Za-z_][A-Za-z0-9_-]{0,62}$` and explicitly rejects
/// the SQL line-comment token `"--"` anywhere in the identifier.
pub fn validate_config_pg_ident(ident: &str, kind: &str) -> Result<(), PgSyncError> {
    let bytes = ident.as_bytes();
    if bytes.is_empty() {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier must not be empty"
        )));
    }
    if bytes.len() > MAX_CONFIG_PG_IDENT_LEN {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier exceeds maximum length of {MAX_CONFIG_PG_IDENT_LEN} bytes"
        )));
    }
    let first_ok = bytes[0].is_ascii_alphabetic() || bytes[0] == b'_';
    let rest_ok = bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-');
    if !first_ok || !rest_ok {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier must match ^[A-Za-z_][A-Za-z0-9_-]{{0,62}}$"
        )));
    }
    if ident.contains("--") {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier must not contain '--'"
        )));
    }
    Ok(())
}

/// Validates a discovered PostgreSQL identifier (schema, table, or column name) for quoting.
///
/// Rejects empty strings, embedded NUL bytes (`\0`), and overly long identifiers while preserving
/// defense-in-depth double-quoting for unusual identifiers discovered from `pg_catalog`.
pub fn validate_pg_ident(ident: &str, kind: &str) -> Result<(), PgSyncError> {
    if ident.is_empty() {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier must not be empty"
        )));
    }
    if ident.len() > MAX_PG_IDENT_LEN {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier exceeds maximum length of {MAX_PG_IDENT_LEN} bytes"
        )));
    }
    if ident.as_bytes().contains(&0) {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "{kind} identifier must not contain NUL bytes"
        )));
    }
    Ok(())
}

/// Safely double-quotes a PostgreSQL identifier after rejecting empty strings and NUL bytes.
pub fn quote_pg_ident(ident: &str) -> Result<String, PgSyncError> {
    validate_pg_ident(ident, "postgres")?;
    Ok(format!("\"{}\"", ident.replace('"', "\"\"")))
}

/// Safely double-quotes a SQLite identifier after rejecting empty strings and NUL bytes.
pub fn quote_sqlite_ident(ident: &str) -> Result<String, PgSyncError> {
    validate_pg_ident(ident, "sqlite")?;
    Ok(format!("\"{}\"", ident.replace('"', "\"\"")))
}

/// Checks whether `name` is a valid live or staging SQLite warehouse table name.
pub fn is_safe_sqlite_warehouse_table(name: &str) -> bool {
    name.starts_with("wh_")
        && name.len() <= MAX_SQLITE_TABLE_NAME_LEN + STAGING_TABLE_SUFFIX.len()
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// Deterministically derives the live SQLite table name `wh_<sanitized_source>_<sanitized_table>`.
///
/// Invariants:
/// - Always starts with `wh_<source_name>_`.
/// - Strictly lowercase ASCII `[a-z0-9_]`.
/// - Maximum length `<= 96` characters (`MAX_SQLITE_TABLE_NAME_LEN`).
/// - Never ends with `"__staging"`.
/// - Clean canonical tables (`[a-z0-9_]+`, no `"__"`, matching `default_schema`, total length `<= 96`)
///   produce the exact human-friendly `wh_<source>_<table>` name (e.g., `wh_crm_accounts`).
/// - Any table requiring case folding, punctuation replacement, schema disambiguation, double-underscore
///   disambiguation (including tables literally named `*__staging`), or length truncation receives a
///   deterministic `__<10-hex>` SHA-256 suffix over `(source_name, pg_schema, pg_table)`, ensuring
///   canonical tables, normalized/truncated tables, and `__staging` tables are pairwise disjoint.
pub fn make_sqlite_table_name(
    source_name: &str,
    default_schema: &str,
    pg_schema: &str,
    pg_table: &str,
) -> Result<String, PgSyncError> {
    validate_source_name(source_name)?;
    validate_pg_ident(default_schema, "schema")?;
    validate_pg_ident(pg_schema, "schema")?;
    validate_pg_ident(pg_table, "table")?;

    let prefix = format!("wh_{source_name}_");
    let same_schema = pg_schema == default_schema;
    let is_canonical_table = pg_table
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        && !pg_table.contains("__");

    if same_schema
        && is_canonical_table
        && !source_name.ends_with('_')
        && !pg_table.starts_with('_')
        && prefix.len() + pg_table.len() <= MAX_SQLITE_TABLE_NAME_LEN
    {
        let candidate = format!("{prefix}{pg_table}");
        if !candidate.ends_with(STAGING_TABLE_SUFFIX) {
            debug_assert!(candidate.len() <= MAX_SQLITE_TABLE_NAME_LEN);
            debug_assert!(is_safe_sqlite_warehouse_table(&candidate));
            debug_assert!(!candidate.ends_with(STAGING_TABLE_SUFFIX));
            return Ok(candidate);
        }
    }

    make_hashed_sqlite_table_name(source_name, pg_schema, pg_table, !same_schema)
}

/// Always computes the schema-qualified deterministic hashed SQLite table name
/// (`wh_<source>_<schema>_<table>__<10-hex>`), used to avoid self-collision when a source
/// changes its default `schema_name` after already syncing another schema's table.
pub(crate) fn make_schema_qualified_sqlite_table_name(
    source_name: &str,
    pg_schema: &str,
    pg_table: &str,
) -> Result<String, PgSyncError> {
    validate_source_name(source_name)?;
    validate_pg_ident(pg_schema, "schema")?;
    validate_pg_ident(pg_table, "table")?;
    make_hashed_sqlite_table_name(source_name, pg_schema, pg_table, true)
}

fn make_hashed_sqlite_table_name(
    source_name: &str,
    pg_schema: &str,
    pg_table: &str,
    include_schema_in_body: bool,
) -> Result<String, PgSyncError> {
    let prefix = format!("wh_{source_name}_");

    // Non-canonical / alternate-schema / truncated / boundary-underscore name:
    // sanitize to lowercase [a-z0-9_], collapse "__" -> "_", and append deterministic `__<10-hex>`.
    let mut sanitized_raw = String::new();
    if include_schema_in_body {
        sanitized_raw.push_str(&sanitize_ascii_segment(pg_schema));
        sanitized_raw.push('_');
    }
    sanitized_raw.push_str(&sanitize_ascii_segment(pg_table));
    let sanitized_collapsed = collapse_double_underscores(&sanitized_raw);
    let sanitized_trimmed = sanitized_collapsed.trim_matches('_');

    let mut hasher = Sha256::new();
    hasher.update(b"ratata:wh_table:v1:");
    hasher.update(source_name.as_bytes());
    hasher.update([0u8]);
    hasher.update(pg_schema.as_bytes());
    hasher.update([0u8]);
    hasher.update(pg_table.as_bytes());
    let digest = hasher.finalize();
    let hash_hex = hex::encode(digest);
    let short_hash = &hash_hex[..COLLISION_HASH_HEX_LEN];

    let suffix = format!("__{short_hash}");
    let max_body_len = MAX_SQLITE_TABLE_NAME_LEN - prefix.len() - suffix.len();
    let truncated_body = if sanitized_trimmed.len() > max_body_len {
        sanitized_trimmed[..max_body_len].trim_end_matches('_')
    } else {
        sanitized_trimmed
    };

    let body = if truncated_body.is_empty() {
        "tbl"
    } else {
        truncated_body
    };

    let candidate = format!("{prefix}{body}{suffix}");
    debug_assert!(candidate.len() <= MAX_SQLITE_TABLE_NAME_LEN);
    debug_assert!(is_safe_sqlite_warehouse_table(&candidate));
    debug_assert!(!candidate.ends_with(STAGING_TABLE_SUFFIX));

    Ok(candidate)
}

/// Returns the atomic staging table name for a validated live `sqlite_table`.
pub fn make_staging_table_name(sqlite_table: &str) -> Result<String, PgSyncError> {
    if !is_safe_sqlite_warehouse_table(sqlite_table)
        || sqlite_table.len() > MAX_SQLITE_TABLE_NAME_LEN
        || sqlite_table.ends_with(STAGING_TABLE_SUFFIX)
    {
        return Err(PgSyncError::InvalidIdentifier(format!(
            "invalid live warehouse SQLite table name '{sqlite_table}'"
        )));
    }
    Ok(format!("{sqlite_table}{STAGING_TABLE_SUFFIX}"))
}

/// Validates all discovered PG column names and rejects ASCII case-insensitive duplicates
/// (which PostgreSQL allows when double-quoted, e.g. `"Id"` and `"id"`, but SQLite rejects).
pub fn validate_columns_no_ci_duplicates(
    table_name: &str,
    columns: &[PgColumnInfo],
) -> Result<(), PgSyncError> {
    if columns.is_empty() {
        return Err(PgSyncError::InvalidConfig(format!(
            "relation '{table_name}' has no syncable columns"
        )));
    }
    let mut seen: HashMap<String, &str> = HashMap::with_capacity(columns.len());
    for col in columns {
        validate_pg_ident(&col.name, "column")?;
        let folded = col.name.to_ascii_lowercase();
        if let Some(&first) = seen.get(&folded) {
            return Err(PgSyncError::DuplicateColumnName {
                table: table_name.to_owned(),
                first: first.to_owned(),
                second: col.name.clone(),
            });
        }
        seen.insert(folded, col.name.as_str());
    }
    Ok(())
}

fn sanitize_ascii_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else {
            out.push('_');
        }
    }
    out
}

fn collapse_double_underscores(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_underscore = false;
    for b in input.bytes() {
        if b == b'_' {
            if !prev_underscore {
                out.push('_');
            }
            prev_underscore = true;
        } else {
            out.push(b as char);
            prev_underscore = false;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn source_name_validation_enforces_strict_allowlist() {
        assert!(validate_source_name("crm").is_ok());
        assert!(validate_source_name("a").is_ok());
        assert!(validate_source_name("prod_pg_2").is_ok());
        assert!(validate_source_name(&"a".repeat(32)).is_ok());

        assert!(validate_source_name("").is_err());
        assert!(validate_source_name(&"a".repeat(33)).is_err());
        assert!(validate_source_name("1abc").is_err());
        assert!(validate_source_name("_abc").is_err());
        assert!(validate_source_name("Prod").is_err());
        assert!(validate_source_name("prod-db").is_err());
        assert!(validate_source_name("prod;drop").is_err());
        assert!(validate_source_name("prod\0db").is_err());
    }

    #[test]
    fn config_pg_ident_validation_enforces_strict_allowlist_and_rejects_sqli() {
        for valid in [
            "public",
            "analytics_v2",
            "User-Metrics",
            "_internal",
            "_staging",
            "A",
            "_",
            "a-b-c_123",
            &"a".repeat(MAX_CONFIG_PG_IDENT_LEN),
        ] {
            assert!(
                validate_config_pg_ident(valid, "table").is_ok(),
                "expected valid config PG identifier: {valid:?}"
            );
        }

        let too_long = "a".repeat(MAX_CONFIG_PG_IDENT_LEN + 1);
        for invalid in [
            "",
            too_long.as_str(),
            "1accounts",
            "0_table",
            "-leading_hyphen",
            "accounts--comment",
            "foo--",
            "a---b",
            "accounts; DROP TABLE accounts;--",
            "public;SELECT 1",
            "accounts' OR '1'='1",
            "weird\"col",
            "back\\slash",
            "foo/*comment*/",
            "foo*/bar",
            "foo bar",
            "foo\tbar",
            "foo\nbar",
            "foo\rbar",
            "foo\x01bar",
            "foo\x1fbar",
            "foo\x7fbar",
            "foo\0bar",
            "foo$bar",
            "foo(bar)",
            "public.accounts",
            "café",
        ] {
            let err = validate_config_pg_ident(invalid, "table")
                .expect_err(&format!("expected rejection for {invalid:?}"));
            assert!(
                matches!(err, PgSyncError::InvalidIdentifier(_)),
                "expected InvalidIdentifier for {invalid:?}, got {err:?}"
            );
            assert!(err.is_invalid_input());
        }
    }

    #[test]
    fn quote_ident_escapes_double_quotes_and_rejects_nul_or_empty() {
        assert_eq!(quote_pg_ident("accounts").unwrap(), "\"accounts\"");
        assert_eq!(
            quote_pg_ident("bad\"name; DROP TABLE users;--").unwrap(),
            "\"bad\"\"name; DROP TABLE users;--\""
        );
        assert!(quote_pg_ident("").is_err());
        assert!(quote_pg_ident("abc\0def").is_err());
        assert!(quote_sqlite_ident("").is_err());
        assert!(quote_sqlite_ident("a\0b").is_err());
    }

    #[test]
    fn sqlite_table_naming_is_intuitive_bounded_and_collision_free() {
        assert_eq!(
            make_sqlite_table_name("crm", "public", "public", "accounts").unwrap(),
            "wh_crm_accounts"
        );
        assert_eq!(
            make_staging_table_name("wh_crm_accounts").unwrap(),
            "wh_crm_accounts__staging"
        );

        // Case/punctuation collisions produce distinct deterministic names != canonical name.
        let clean = make_sqlite_table_name("crm", "public", "public", "user_events").unwrap();
        let hyphen = make_sqlite_table_name("crm", "public", "public", "user-events").unwrap();
        let upper = make_sqlite_table_name("crm", "public", "public", "User_Events").unwrap();
        let staging_named =
            make_sqlite_table_name("crm", "public", "public", "accounts__staging").unwrap();
        let alt_schema = make_sqlite_table_name("crm", "public", "analytics", "accounts").unwrap();

        assert_eq!(clean, "wh_crm_user_events");
        assert_ne!(clean, hyphen);
        assert_ne!(clean, upper);
        assert_ne!(hyphen, upper);
        assert!(!staging_named.ends_with("__staging"));
        assert_ne!(
            staging_named,
            make_staging_table_name("wh_crm_accounts").unwrap()
        );
        assert_ne!(alt_schema, "wh_crm_accounts");

        // Boundary underscore + `_staging` / `staging` cases must NEVER produce a `*__staging` live name!
        for (src, tbl) in [
            ("crm", "_staging"),
            ("crm_", "staging"),
            ("crm_accounts", "_staging"),
            ("crm_accounts_", "staging"),
            ("crm_orders_", "staging"),
        ] {
            let derived = make_sqlite_table_name(src, "public", "public", tbl).unwrap();
            assert!(
                !derived.ends_with(STAGING_TABLE_SUFFIX),
                "({src}, {tbl}) unexpectedly ended with __staging: {derived}"
            );
            assert!(derived.len() <= MAX_SQLITE_TABLE_NAME_LEN);
            assert!(is_safe_sqlite_warehouse_table(&derived));
            let staging = make_staging_table_name(&derived).unwrap();
            assert!(is_safe_sqlite_warehouse_table(&staging));
        }
        assert_ne!(
            make_sqlite_table_name("crm_orders_", "public", "public", "staging").unwrap(),
            make_staging_table_name("wh_crm_orders").unwrap()
        );
        assert_ne!(
            make_sqlite_table_name("crm_accounts", "public", "public", "_staging").unwrap(),
            make_staging_table_name("wh_crm_accounts").unwrap()
        );

        // Long table names truncate cleanly <= 96 chars with deterministic hash.
        let long_a = format!("{}_a", "very_long_table_name".repeat(8));
        let long_b = format!("{}_b", "very_long_table_name".repeat(8));
        let name_a = make_sqlite_table_name(
            "prod_warehouse_source_1234567890",
            "public",
            "public",
            &long_a,
        )
        .unwrap();
        let name_b = make_sqlite_table_name(
            "prod_warehouse_source_1234567890",
            "public",
            "public",
            &long_b,
        )
        .unwrap();
        assert!(name_a.len() <= MAX_SQLITE_TABLE_NAME_LEN);
        assert!(name_b.len() <= MAX_SQLITE_TABLE_NAME_LEN);
        assert_ne!(name_a, name_b);
        assert!(make_staging_table_name(&name_a).unwrap().len() <= 105);
    }

    #[test]
    fn duplicate_case_insensitive_columns_are_rejected() {
        let cols = vec![
            PgColumnInfo {
                name: "Id".to_owned(),
                pg_type_name: "int8".to_owned(),
                pg_formatted_type: "bigint".to_owned(),
                sqlite_type: "INTEGER".to_owned(),
                is_nullable: false,
                is_primary_key: true,
                pk_ordinal: Some(1),
                is_array: false,
            },
            PgColumnInfo {
                name: "id".to_owned(),
                pg_type_name: "text".to_owned(),
                pg_formatted_type: "text".to_owned(),
                sqlite_type: "TEXT".to_owned(),
                is_nullable: true,
                is_primary_key: false,
                pk_ordinal: None,
                is_array: false,
            },
        ];
        let err = validate_columns_no_ci_duplicates("mixed_case", &cols).unwrap_err();
        assert!(matches!(err, PgSyncError::DuplicateColumnName { .. }));
    }

    proptest! {
        #[test]
        fn prop_sqlite_table_name_invariants(
            src in prop_oneof![
                "[a-z][a-z0-9_]{0,31}",
                "[a-z][a-z0-9_]{0,30}_",
            ],
            t1 in prop_oneof![
                "[^\0]{1,64}",
                Just("_staging".to_owned()),
                Just("staging".to_owned()),
                Just("__staging".to_owned()),
            ],
            t2 in prop_oneof![
                "[^\0]{1,64}",
                Just("_staging".to_owned()),
                Just("staging".to_owned()),
            ],
        ) {
            let n1 = make_sqlite_table_name(&src, "public", "public", &t1).unwrap();
            let n2 = make_sqlite_table_name(&src, "public", "public", &t2).unwrap();

            let expected_prefix = format!("wh_{src}_");
            prop_assert!(n1.starts_with(&expected_prefix));
            prop_assert!(n1.len() <= MAX_SQLITE_TABLE_NAME_LEN);
            prop_assert!(!n1.ends_with(STAGING_TABLE_SUFFIX));
            prop_assert!(is_safe_sqlite_warehouse_table(&n1));

            let staging1 = make_staging_table_name(&n1).unwrap();
            prop_assert!(is_safe_sqlite_warehouse_table(&staging1));
            prop_assert_ne!(&staging1, &n2);

            if t1 != t2 {
                prop_assert_ne!(&n1, &n2);
            } else {
                prop_assert_eq!(&n1, &n2);
            }
        }
    }
}
