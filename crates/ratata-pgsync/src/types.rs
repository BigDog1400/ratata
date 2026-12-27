//! Complete PostgreSQL-to-SQLite type mapping, SQL projection/cursor SQL generation,
//! and lossless row value extraction.

use crate::error::PgSyncError;
use crate::ident::{quote_pg_ident, quote_sqlite_ident};
use crate::models::PgColumnInfo;
use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use rusqlite::types::Value as SqliteValue;
use tokio_postgres::Row as PgRow;

/// Target SQLite column affinity for a discovered PostgreSQL type.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SqliteAffinity {
    Integer,
    Real,
    Numeric,
    Text,
    Blob,
}

impl SqliteAffinity {
    /// Descriptive SQLite type label exposed in discovery / API metadata.
    pub fn as_sql(self) -> &'static str {
        match self {
            Self::Integer => "INTEGER",
            Self::Real => "REAL",
            Self::Numeric => "NUMERIC",
            Self::Text => "TEXT",
            Self::Blob => "BLOB",
        }
    }

    /// Column type token emitted in SQLite `CREATE TABLE` / `ALTER TABLE ADD COLUMN` DDL.
    ///
    /// Uses empty declared type (`NONE`/`BLOB` affinity) for `Numeric` so SQLite preserves exact
    /// `INTEGER`, `REAL`, and lossless `TEXT` fallback values without ever coercing arbitrary-
    /// precision `TEXT` decimals (`10^400`, 30-digit PKs) into lossy `REAL` / `+Inf`.
    pub fn ddl_type(self) -> &'static str {
        match self {
            Self::Integer => "INTEGER",
            Self::Real => "REAL",
            Self::Numeric => "",
            Self::Text => "TEXT",
            Self::Blob => "BLOB",
        }
    }
}

/// Internal strategy used to project and decode a PostgreSQL column safely without OID errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PgColumnDecodeKind {
    Bool,
    Int2,
    Int4,
    Int8,
    Float4,
    Float8,
    NumericText,
    TimestamptzText,
    TimestampText,
    Bytea,
    ArrayJsonText,
    TextCast,
}

/// Maps a PostgreSQL base `pg_type.typname` and catalog-derived `is_array` flag to its
/// SQLite column affinity and decode strategy.
pub fn map_pg_type_with_array(
    pg_type_name: &str,
    is_array: bool,
) -> (SqliteAffinity, PgColumnDecodeKind) {
    if is_array {
        return (SqliteAffinity::Text, PgColumnDecodeKind::ArrayJsonText);
    }
    match pg_type_name {
        "bool" => (SqliteAffinity::Integer, PgColumnDecodeKind::Bool),
        "int2" => (SqliteAffinity::Integer, PgColumnDecodeKind::Int2),
        "int4" => (SqliteAffinity::Integer, PgColumnDecodeKind::Int4),
        "int8" => (SqliteAffinity::Integer, PgColumnDecodeKind::Int8),
        "float4" => (SqliteAffinity::Real, PgColumnDecodeKind::Float4),
        "float8" => (SqliteAffinity::Real, PgColumnDecodeKind::Float8),
        "numeric" => (SqliteAffinity::Numeric, PgColumnDecodeKind::NumericText),
        "timestamptz" => (SqliteAffinity::Text, PgColumnDecodeKind::TimestamptzText),
        "timestamp" => (SqliteAffinity::Text, PgColumnDecodeKind::TimestampText),
        "bytea" => (SqliteAffinity::Blob, PgColumnDecodeKind::Bytea),
        "uuid" | "json" | "jsonb" | "date" | "time" | "timetz" | "interval" => {
            (SqliteAffinity::Text, PgColumnDecodeKind::TextCast)
        }
        _ => (SqliteAffinity::Text, PgColumnDecodeKind::TextCast),
    }
}

/// Maps a discovered [`PgColumnInfo`] (using its catalog-derived `is_array` flag) to its
/// SQLite column affinity and decode strategy.
pub fn map_pg_column(col: &PgColumnInfo) -> (SqliteAffinity, PgColumnDecodeKind) {
    map_pg_type_with_array(&col.pg_type_name, col.is_array)
}

/// Maps a PostgreSQL `pg_type.typname` to its SQLite column affinity and decode strategy
/// using a leading-underscore heuristic when catalog `is_array` metadata is unavailable.
///
/// Prefer [`map_pg_type_with_array`] or [`map_pg_column`] when catalog metadata is available so
/// custom `_`-prefixed enums are never misclassified as arrays.
pub fn map_pg_type(pg_type_name: &str) -> (SqliteAffinity, PgColumnDecodeKind) {
    map_pg_type_with_array(pg_type_name, pg_type_name.starts_with('_'))
}

/// Formats a UTC `DateTime<Utc>` identically to our PG `timestamptz` projection (RFC 3339 with micros UTC).
pub fn format_timestamptz(dt: DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(SecondsFormat::Micros, true)
}

/// Formats a `NaiveDateTime` identically to our PG `timestamp` projection (`%Y-%m-%dT%H:%M:%S%.6f`).
pub fn format_naive_timestamp(ndt: NaiveDateTime) -> String {
    ndt.format("%Y-%m-%dT%H:%M:%S%.6f").to_string()
}

/// Builds the safe PostgreSQL `SELECT` expression for a single discovered column.
///
/// Casts primitive binary-decoded types to their builtin base PostgreSQL types so PG `DOMAIN`
/// columns always transmit base type OIDs to `tokio-postgres`. Special handling for `timestamptz`
/// and `timestamp` preserves exact UTC RFC 3339 / ISO-8601 microsecond formatting while cleanly
/// handling `'infinity'` / `'-infinity'` and out-of-4-digit-year edge values.
pub fn pg_select_expr(col: &PgColumnInfo) -> Result<String, PgSyncError> {
    let q = quote_pg_ident(&col.name)?;
    let (_, kind) = map_pg_column(col);
    let expr = match kind {
        PgColumnDecodeKind::Bool => format!("{q}::bool"),
        PgColumnDecodeKind::Int2 => format!("{q}::int2"),
        PgColumnDecodeKind::Int4 => format!("{q}::int4"),
        PgColumnDecodeKind::Int8 => format!("{q}::int8"),
        PgColumnDecodeKind::Float4 => format!("{q}::float4"),
        PgColumnDecodeKind::Float8 => format!("{q}::float8"),
        PgColumnDecodeKind::Bytea => format!("{q}::bytea"),
        PgColumnDecodeKind::NumericText | PgColumnDecodeKind::TextCast => format!("{q}::text"),
        PgColumnDecodeKind::ArrayJsonText => format!("to_json({q})::text"),
        PgColumnDecodeKind::TimestamptzText => format!(
            "CASE \
                WHEN {q} IS NULL THEN NULL \
                WHEN {q}::timestamptz IN ('infinity'::timestamptz, '-infinity'::timestamptz) \
                  OR {q}::timestamptz < '0001-01-01 00:00:00+00'::timestamptz \
                  OR {q}::timestamptz >= '10000-01-01 00:00:00+00'::timestamptz \
                THEN {q}::timestamptz::text \
                ELSE to_char({q}::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') \
             END"
        ),
        PgColumnDecodeKind::TimestampText => format!(
            "CASE \
                WHEN {q} IS NULL THEN NULL \
                WHEN {q}::timestamp IN ('infinity'::timestamp, '-infinity'::timestamp) \
                  OR {q}::timestamp < '0001-01-01 00:00:00'::timestamp \
                  OR {q}::timestamp >= '10000-01-01 00:00:00'::timestamp \
                THEN {q}::timestamp::text \
                ELSE to_char({q}::timestamp, 'YYYY-MM-DD\"T\"HH24:MI:SS.US') \
             END"
        ),
    };
    Ok(expr)
}

/// Builds the lossless text projection expression for tracking an incremental cursor watermark.
pub fn pg_cursor_watermark_expr(cursor_col: &PgColumnInfo) -> Result<String, PgSyncError> {
    let (_, kind) = map_pg_column(cursor_col);
    match kind {
        PgColumnDecodeKind::TimestamptzText | PgColumnDecodeKind::TimestampText => {
            pg_select_expr(cursor_col)
        }
        _ => {
            let q = quote_pg_ident(&cursor_col.name)?;
            Ok(format!("{q}::text"))
        }
    }
}

fn cursor_uses_text_fallback(cursor_col: &PgColumnInfo) -> bool {
    cursor_col.is_array
        || !matches!(
            cursor_col.pg_type_name.as_str(),
            "timestamptz"
                | "timestamp"
                | "int2"
                | "int4"
                | "int8"
                | "float4"
                | "float8"
                | "numeric"
                | "date"
        )
}

/// Builds the parameterized PostgreSQL `WHERE` predicate for an incremental delta scan (`$1` = watermark `&str`).
pub fn pg_incremental_where_clause(
    cursor_col: &PgColumnInfo,
    pk_cols: &[String],
) -> Result<String, PgSyncError> {
    let q = quote_pg_ident(&cursor_col.name)?;
    if cursor_col.is_array {
        return Ok(format!("{q}::text >= $1::text"));
    }
    let is_single_pk_cursor = pk_cols.len() == 1 && pk_cols[0] == cursor_col.name;
    let clause = match cursor_col.pg_type_name.as_str() {
        "timestamptz" => format!("{q} >= CAST($1::text AS timestamptz)"),
        "timestamp" => format!("{q} >= CAST($1::text AS timestamp)"),
        "int2" | "int4" | "int8" => {
            let op = if is_single_pk_cursor { ">" } else { ">=" };
            format!("{q} {op} CAST($1::text AS bigint)")
        }
        "float4" => format!("{q} >= CAST($1::text AS real)"),
        "float8" => format!("{q} >= CAST($1::text AS double precision)"),
        "numeric" => format!("{q} >= CAST($1::text AS numeric)"),
        "date" => format!("{q} >= CAST($1::text AS date)"),
        _ => format!("{q}::text >= $1::text"),
    };
    Ok(clause)
}

/// Builds the full `DECLARE ratata_cur NO SCROLL CURSOR FOR SELECT ...` statement.
///
/// When `cursor_col` is `Some(_)`, appends an extra lossless cursor watermark text column at index
/// `columns.len()` and orders rows in the exact same total order used by [`pg_incremental_where_clause`]
/// (`ASC NULLS LAST`, casting to `::text` on the fallback text-comparison branch) so the last
/// non-NULL watermark seen in the stream is guaranteed to be the exact maximum.
pub fn build_pg_cursor_declare_sql(
    pg_schema: &str,
    pg_table: &str,
    columns: &[PgColumnInfo],
    cursor_col: Option<&PgColumnInfo>,
    pk_cols: &[String],
    watermark_bound: bool,
) -> Result<String, PgSyncError> {
    let q_schema = quote_pg_ident(pg_schema)?;
    let q_table = quote_pg_ident(pg_table)?;

    let mut projections = Vec::with_capacity(columns.len() + usize::from(cursor_col.is_some()));
    for col in columns {
        projections.push(pg_select_expr(col)?);
    }
    if let Some(cc) = cursor_col {
        let wm_expr = pg_cursor_watermark_expr(cc)?;
        projections.push(format!("({wm_expr}) AS \"__ratata_cursor_watermark\""));
    }

    let mut sql = format!(
        "DECLARE ratata_cur NO SCROLL CURSOR FOR SELECT {} FROM {q_schema}.{q_table}",
        projections.join(", ")
    );

    if let Some(cc) = cursor_col {
        if watermark_bound {
            let where_clause = pg_incremental_where_clause(cc, pk_cols)?;
            sql.push_str(" WHERE ");
            sql.push_str(&where_clause);
        }
        let q_cursor = quote_pg_ident(&cc.name)?;
        if cursor_uses_text_fallback(cc) {
            sql.push_str(&format!(
                " ORDER BY {q_schema}.{q_table}.{q_cursor}::text ASC NULLS LAST"
            ));
        } else {
            sql.push_str(&format!(
                " ORDER BY {q_schema}.{q_table}.{q_cursor} ASC NULLS LAST"
            ));
        }
    }

    Ok(sql)
}

/// Builds a SQLite `CREATE TABLE "<table_name>" (...)` statement for a warehouse target or staging table.
pub fn build_sqlite_create_table_sql(
    sqlite_table: &str,
    columns: &[PgColumnInfo],
    pk_cols: &[String],
) -> Result<String, PgSyncError> {
    let q_table = quote_sqlite_ident(sqlite_table)?;
    let mut defs = Vec::with_capacity(columns.len() + 1);
    for col in columns {
        let q_col = quote_sqlite_ident(&col.name)?;
        let (affinity, _) = map_pg_column(col);
        let ddl = affinity.ddl_type();
        if ddl.is_empty() {
            defs.push(q_col);
        } else {
            defs.push(format!("{q_col} {ddl}"));
        }
    }
    if !pk_cols.is_empty() {
        let quoted_pks: Vec<String> = pk_cols
            .iter()
            .map(|c| quote_sqlite_ident(c))
            .collect::<Result<_, _>>()?;
        defs.push(format!("PRIMARY KEY ({})", quoted_pks.join(", ")));
    }
    Ok(format!("CREATE TABLE {q_table} ({})", defs.join(", ")))
}

/// Builds a SQLite `INSERT INTO "<table_name>" (...) VALUES (?1, ?2, ...)` statement for staging inserts.
pub fn build_sqlite_insert_sql(
    sqlite_table: &str,
    columns: &[PgColumnInfo],
) -> Result<String, PgSyncError> {
    let q_table = quote_sqlite_ident(sqlite_table)?;
    let quoted_cols: Vec<String> = columns
        .iter()
        .map(|c| quote_sqlite_ident(&c.name))
        .collect::<Result<_, _>>()?;
    let placeholders: Vec<String> = (1..=columns.len()).map(|i| format!("?{i}")).collect();
    Ok(format!(
        "INSERT INTO {q_table} ({}) VALUES ({})",
        quoted_cols.join(", "),
        placeholders.join(", ")
    ))
}

/// Builds a SQLite idempotent `INSERT ... ON CONFLICT(...) DO UPDATE SET ...` (or `DO NOTHING`) statement.
pub fn build_sqlite_upsert_sql(
    sqlite_table: &str,
    columns: &[PgColumnInfo],
    pk_cols: &[String],
) -> Result<String, PgSyncError> {
    if pk_cols.is_empty() {
        return Err(PgSyncError::InvalidConfig(
            "incremental UPSERT requires at least one primary key column".to_owned(),
        ));
    }
    let base_insert = build_sqlite_insert_sql(sqlite_table, columns)?;
    let quoted_pks: Vec<String> = pk_cols
        .iter()
        .map(|c| quote_sqlite_ident(c))
        .collect::<Result<_, _>>()?;

    let mut set_clauses = Vec::new();
    for col in columns {
        if !pk_cols.iter().any(|pk| pk == &col.name) {
            let q_col = quote_sqlite_ident(&col.name)?;
            set_clauses.push(format!("{q_col} = excluded.{q_col}"));
        }
    }

    if set_clauses.is_empty() {
        Ok(format!(
            "{base_insert} ON CONFLICT({}) DO NOTHING",
            quoted_pks.join(", ")
        ))
    } else {
        Ok(format!(
            "{base_insert} ON CONFLICT({}) DO UPDATE SET {}",
            quoted_pks.join(", "),
            set_clauses.join(", ")
        ))
    }
}

/// Losslessly coerces a PostgreSQL `numeric` text string into a SQLite value without ever
/// emitting `NaN`/`Infinity` or silently truncating high-precision decimals or integers.
///
/// Strategy:
/// 1. Non-finite (`NaN`, `Infinity`, `-Infinity`) -> `SqliteValue::Text(trimmed)`.
/// 2. Exact integer with optional trailing `.000...` fitting in `i64` (including `"-0.00"` -> `0`
///    and `"9007199254740993.00"` -> `9007199254740993`) -> `SqliteValue::Integer(i)`.
/// 3. Decimal with `<= 15` significant decimal digits parsing to a finite, normal (non-subnormal)
///    `f64` for non-zero inputs (normalizing `-0.0` to `0.0`) -> `SqliteValue::Real(f)`.
/// 4. High-precision (>15 significant digits), huge (`10^400`), subnormal (`0 < |x| < f64::MIN_POSITIVE`),
///    or underflowing values -> `SqliteValue::Text(trimmed)` (stored intact in SQLite `NONE`-affinity columns).
pub fn coerce_numeric_to_sqlite(raw: &str) -> SqliteValue {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return SqliteValue::Text(String::new());
    }
    if trimmed.eq_ignore_ascii_case("nan")
        || trimmed.eq_ignore_ascii_case("infinity")
        || trimmed.eq_ignore_ascii_case("-infinity")
        || trimmed.eq_ignore_ascii_case("+infinity")
        || trimmed.eq_ignore_ascii_case("inf")
        || trimmed.eq_ignore_ascii_case("-inf")
        || trimmed.eq_ignore_ascii_case("+inf")
    {
        return SqliteValue::Text(trimmed.to_owned());
    }

    let (mantissa, exp_opt) = match trimmed.find(['e', 'E']) {
        Some(pos) => (&trimmed[..pos], Some(&trimmed[pos + 1..])),
        None => (trimmed, None),
    };

    if let Some(exp) = exp_opt {
        let exp_digits = exp.strip_prefix(['+', '-']).unwrap_or(exp);
        if exp_digits.is_empty() || !exp_digits.bytes().all(|b| b.is_ascii_digit()) {
            return SqliteValue::Text(trimmed.to_owned());
        }
    }

    let (neg, unsigned) = if let Some(rest) = mantissa.strip_prefix('-') {
        (true, rest)
    } else if let Some(rest) = mantissa.strip_prefix('+') {
        (false, rest)
    } else {
        (false, mantissa)
    };

    let (int_part, frac_part) = match unsigned.split_once('.') {
        Some((i, f)) => {
            if f.contains('.') {
                return SqliteValue::Text(trimmed.to_owned());
            }
            (i, f)
        }
        None => (unsigned, ""),
    };

    if (int_part.is_empty() && frac_part.is_empty())
        || !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return SqliteValue::Text(trimmed.to_owned());
    }

    // Exact integer with optional trailing `.000...` (and no exponent) -> exact `i64`.
    if exp_opt.is_none() && frac_part.bytes().all(|b| b == b'0') {
        let stripped_int = int_part.trim_start_matches('0');
        if stripped_int.is_empty() {
            return SqliteValue::Integer(0);
        }
        let parsed_i64 = if neg {
            format!("-{stripped_int}").parse::<i64>()
        } else {
            stripped_int.parse::<i64>()
        };
        if let Ok(int_val) = parsed_i64 {
            return SqliteValue::Integer(int_val);
        }
    }

    // Lossless `f64` check: count significant decimal digits (strip sign, decimal point,
    // leading zeros, and trailing fractional zeros).
    let trimmed_frac = frac_part.trim_end_matches('0');
    let int_no_leading = int_part.trim_start_matches('0');
    let (sig_digits, has_nonzero) = if !int_no_leading.is_empty() {
        (int_no_leading.len() + trimmed_frac.len(), true)
    } else {
        let frac_no_leading = trimmed_frac.trim_start_matches('0');
        (frac_no_leading.len(), !frac_no_leading.is_empty())
    };

    if sig_digits <= 15 {
        if let Ok(float_val) = trimmed.parse::<f64>() {
            if float_val.is_finite() && (!has_nonzero || float_val.is_normal()) {
                let normalized = if float_val == 0.0 { 0.0 } else { float_val };
                return SqliteValue::Real(normalized);
            }
        }
    }

    SqliteValue::Text(trimmed.to_owned())
}

/// Coerces a PostgreSQL `float4` / `float8` into a SQLite `Real` if finite, else `Null`.
pub fn coerce_float_to_sqlite(val: Option<f64>) -> SqliteValue {
    match val {
        Some(v) if v.is_finite() => SqliteValue::Real(if v == 0.0 { 0.0 } else { v }),
        _ => SqliteValue::Null,
    }
}

/// Coerces a PostgreSQL `bool` into a SQLite `Integer(0 | 1)` or `Null`.
pub fn coerce_bool_to_sqlite(val: Option<bool>) -> SqliteValue {
    match val {
        Some(true) => SqliteValue::Integer(1),
        Some(false) => SqliteValue::Integer(0),
        None => SqliteValue::Null,
    }
}

/// Extracts all projected column values (and optional cursor watermark text) from a `tokio_postgres::Row`.
pub fn extract_pg_row(
    row: &PgRow,
    columns: &[PgColumnInfo],
    has_cursor_watermark_col: bool,
) -> Result<(Vec<SqliteValue>, Option<String>), PgSyncError> {
    let mut values = Vec::with_capacity(columns.len());
    for (idx, col) in columns.iter().enumerate() {
        let (_, kind) = map_pg_column(col);
        let val = match kind {
            PgColumnDecodeKind::Bool => {
                let v: Option<bool> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding bool column '{}'", col.name))
                })?;
                coerce_bool_to_sqlite(v)
            }
            PgColumnDecodeKind::Int2 => {
                let v: Option<i16> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding int2 column '{}'", col.name))
                })?;
                v.map(|n| SqliteValue::Integer(i64::from(n)))
                    .unwrap_or(SqliteValue::Null)
            }
            PgColumnDecodeKind::Int4 => {
                let v: Option<i32> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding int4 column '{}'", col.name))
                })?;
                v.map(|n| SqliteValue::Integer(i64::from(n)))
                    .unwrap_or(SqliteValue::Null)
            }
            PgColumnDecodeKind::Int8 => {
                let v: Option<i64> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding int8 column '{}'", col.name))
                })?;
                v.map(SqliteValue::Integer).unwrap_or(SqliteValue::Null)
            }
            PgColumnDecodeKind::Float4 => {
                let v: Option<f32> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding float4 column '{}'", col.name))
                })?;
                coerce_float_to_sqlite(v.map(f64::from))
            }
            PgColumnDecodeKind::Float8 => {
                let v: Option<f64> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding float8 column '{}'", col.name))
                })?;
                coerce_float_to_sqlite(v)
            }
            PgColumnDecodeKind::NumericText => {
                let v: Option<String> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding numeric column '{}'", col.name))
                })?;
                v.map(|s| coerce_numeric_to_sqlite(&s))
                    .unwrap_or(SqliteValue::Null)
            }
            PgColumnDecodeKind::Bytea => {
                let v: Option<Vec<u8>> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding bytea column '{}'", col.name))
                })?;
                v.map(SqliteValue::Blob).unwrap_or(SqliteValue::Null)
            }
            PgColumnDecodeKind::TimestamptzText
            | PgColumnDecodeKind::TimestampText
            | PgColumnDecodeKind::ArrayJsonText
            | PgColumnDecodeKind::TextCast => {
                let v: Option<String> = row.try_get(idx).map_err(|_| {
                    PgSyncError::Internal(format!("failed decoding text column '{}'", col.name))
                })?;
                v.map(SqliteValue::Text).unwrap_or(SqliteValue::Null)
            }
        };
        values.push(val);
    }

    let cursor_watermark = if has_cursor_watermark_col {
        row.try_get::<_, Option<String>>(columns.len())
            .map_err(|_| {
                PgSyncError::Internal("failed decoding cursor watermark column".to_owned())
            })?
    } else {
        None
    };

    Ok((values, cursor_watermark))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use proptest::prelude::*;

    fn col(name: &str, pg_type_name: &str, pk: bool) -> PgColumnInfo {
        let is_array = pg_type_name.starts_with('_');
        let (aff, _) = map_pg_type_with_array(pg_type_name, is_array);
        PgColumnInfo {
            name: name.to_owned(),
            pg_type_name: pg_type_name.to_owned(),
            pg_formatted_type: pg_type_name.to_owned(),
            sqlite_type: aff.as_sql().to_owned(),
            is_nullable: !pk,
            is_primary_key: pk,
            pk_ordinal: if pk { Some(1) } else { None },
            is_array,
        }
    }

    #[test]
    fn type_mapping_covers_all_pg_types_and_underscore_enums() {
        assert_eq!(map_pg_type("bool").0, SqliteAffinity::Integer);
        assert_eq!(map_pg_type("int2").0, SqliteAffinity::Integer);
        assert_eq!(map_pg_type("int4").0, SqliteAffinity::Integer);
        assert_eq!(map_pg_type("int8").0, SqliteAffinity::Integer);
        assert_eq!(map_pg_type("float4").0, SqliteAffinity::Real);
        assert_eq!(map_pg_type("float8").0, SqliteAffinity::Real);
        assert_eq!(map_pg_type("numeric").0, SqliteAffinity::Numeric);
        assert_eq!(SqliteAffinity::Numeric.as_sql(), "NUMERIC");
        assert_eq!(SqliteAffinity::Numeric.ddl_type(), "");
        assert_eq!(map_pg_type("uuid").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("json").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("jsonb").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("timestamptz").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("timestamp").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("date").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("time").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("timetz").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("interval").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("bytea").0, SqliteAffinity::Blob);
        assert_eq!(
            map_pg_type_with_array("_text", true),
            (SqliteAffinity::Text, PgColumnDecodeKind::ArrayJsonText)
        );
        assert_eq!(
            map_pg_type_with_array("_int4", true),
            (SqliteAffinity::Text, PgColumnDecodeKind::ArrayJsonText)
        );
        // Custom `_`-prefixed ENUM with `is_array = false` MUST map to plain TextCast, NOT ArrayJsonText!
        assert_eq!(
            map_pg_type_with_array("_underscore_enum", false),
            (SqliteAffinity::Text, PgColumnDecodeKind::TextCast)
        );
        assert_eq!(map_pg_type("custom_enum").0, SqliteAffinity::Text);
        assert_eq!(map_pg_type("inet").0, SqliteAffinity::Text);

        // Numeric column DDL uses NONE (empty) affinity so SQLite never coerces TEXT -> +Inf!
        let ddl = build_sqlite_create_table_sql(
            "wh_crm_accounts",
            &[col("id", "int8", true), col("mrr", "numeric", false)],
            &["id".to_owned()],
        )
        .unwrap();
        assert_eq!(
            ddl,
            "CREATE TABLE \"wh_crm_accounts\" (\"id\" INTEGER, \"mrr\", PRIMARY KEY (\"id\"))"
        );
    }

    #[test]
    fn numeric_float_bool_and_timestamp_coercions_handle_edge_values() {
        assert_eq!(coerce_numeric_to_sqlite("42"), SqliteValue::Integer(42));
        assert_eq!(coerce_numeric_to_sqlite("-99"), SqliteValue::Integer(-99));
        assert_eq!(
            coerce_numeric_to_sqlite("100.00"),
            SqliteValue::Integer(100)
        );
        assert_eq!(coerce_numeric_to_sqlite("-0.0"), SqliteValue::Integer(0));
        assert_eq!(coerce_numeric_to_sqlite("-0.00"), SqliteValue::Integer(0));
        assert_eq!(
            coerce_numeric_to_sqlite("9007199254740993.00"),
            SqliteValue::Integer(9_007_199_254_740_993)
        );
        assert_eq!(
            coerce_numeric_to_sqlite("-9223372036854775808.000"),
            SqliteValue::Integer(i64::MIN)
        );
        assert_eq!(
            coerce_numeric_to_sqlite("9223372036854775807.0"),
            SqliteValue::Integer(i64::MAX)
        );
        assert_eq!(
            coerce_numeric_to_sqlite("1234.50"),
            SqliteValue::Real(1234.5)
        );
        assert_eq!(coerce_numeric_to_sqlite("-0.0e5"), SqliteValue::Real(0.0));
        assert_eq!(
            coerce_numeric_to_sqlite("NaN"),
            SqliteValue::Text("NaN".to_owned())
        );
        assert_eq!(
            coerce_numeric_to_sqlite("Infinity"),
            SqliteValue::Text("Infinity".to_owned())
        );
        assert_eq!(
            coerce_numeric_to_sqlite("-Infinity"),
            SqliteValue::Text("-Infinity".to_owned())
        );
        let huge = format!("1{}", "0".repeat(400));
        assert_eq!(coerce_numeric_to_sqlite(&huge), SqliteValue::Text(huge));
        let neg_huge = format!("-1{}", "0".repeat(400));
        assert_eq!(
            coerce_numeric_to_sqlite(&neg_huge),
            SqliteValue::Text(neg_huge)
        );
        let high_prec = "99999999999999999999999999.123456789";
        assert_eq!(
            coerce_numeric_to_sqlite(high_prec),
            SqliteValue::Text(high_prec.to_owned())
        );
        let pk_26_a = "99999999999999999999999991";
        let pk_26_b = "99999999999999999999999992";
        assert_eq!(
            coerce_numeric_to_sqlite(pk_26_a),
            SqliteValue::Text(pk_26_a.to_owned())
        );
        assert_eq!(
            coerce_numeric_to_sqlite(pk_26_b),
            SqliteValue::Text(pk_26_b.to_owned())
        );
        assert_ne!(
            coerce_numeric_to_sqlite(pk_26_a),
            coerce_numeric_to_sqlite(pk_26_b)
        );
        let underflow = format!("0.{}1", "0".repeat(400));
        assert_eq!(
            coerce_numeric_to_sqlite(&underflow),
            SqliteValue::Text(underflow)
        );

        // Subnormal IEEE-754 decimals (`0 < |x| < f64::MIN_POSITIVE`) MUST be preserved
        // losslessly as distinct `SqliteValue::Text` values (never collapsed to lossy subnormals)!
        let sub_a = format!("0.{}11", "0".repeat(322));
        let sub_b = format!("0.{}12", "0".repeat(322));
        assert_eq!(
            coerce_numeric_to_sqlite(&sub_a),
            SqliteValue::Text(sub_a.clone())
        );
        assert_eq!(
            coerce_numeric_to_sqlite(&sub_b),
            SqliteValue::Text(sub_b.clone())
        );
        assert_ne!(
            coerce_numeric_to_sqlite(&sub_a),
            coerce_numeric_to_sqlite(&sub_b)
        );
        for sub_sci in [
            "1.1e-323",
            "1.2e-323",
            "-1.1e-323",
            "1.23456789012345e-321",
            "1.23456789012346e-321",
        ] {
            assert_eq!(
                coerce_numeric_to_sqlite(sub_sci),
                SqliteValue::Text(sub_sci.to_owned()),
                "subnormal {sub_sci} must stay Text"
            );
        }
        assert_ne!(
            coerce_numeric_to_sqlite("1.23456789012345e-321"),
            coerce_numeric_to_sqlite("1.23456789012346e-321")
        );

        assert_eq!(coerce_float_to_sqlite(Some(3.5)), SqliteValue::Real(3.5));
        assert_eq!(coerce_float_to_sqlite(Some(f64::NAN)), SqliteValue::Null);
        assert_eq!(
            coerce_float_to_sqlite(Some(f64::INFINITY)),
            SqliteValue::Null
        );
        assert_eq!(
            coerce_float_to_sqlite(Some(f64::NEG_INFINITY)),
            SqliteValue::Null
        );
        assert_eq!(coerce_float_to_sqlite(None), SqliteValue::Null);

        assert_eq!(coerce_bool_to_sqlite(Some(true)), SqliteValue::Integer(1));
        assert_eq!(coerce_bool_to_sqlite(Some(false)), SqliteValue::Integer(0));
        assert_eq!(coerce_bool_to_sqlite(None), SqliteValue::Null);

        let dt = Utc.with_ymd_and_hms(2026, 12, 21, 4, 5, 6).unwrap();
        assert_eq!(format_timestamptz(dt), "2026-12-21T04:05:06.000000Z");
        assert_eq!(
            format_naive_timestamp(dt.naive_utc()),
            "2026-12-21T04:05:06.000000"
        );
    }

    #[test]
    fn incremental_where_order_parity_and_upsert_sql_generation() {
        let ts_col = col("updated_at", "timestamptz", false);
        let naive_col = col("modified_at", "timestamp", false);
        let id_col = col("id", "int8", true);
        let seq_col = col("seq_num", "int4", false);
        let f4_col = col("score_f4", "float4", false);
        let f8_col = col("score_f8", "float8", false);
        let num_col = col("version", "numeric", false);
        let date_col = col("day", "date", false);
        let text_col = col("cursor_tok", "text", false);

        assert_eq!(
            pg_incremental_where_clause(&ts_col, &["id".to_owned()]).unwrap(),
            "\"updated_at\" >= CAST($1::text AS timestamptz)"
        );
        assert_eq!(
            pg_incremental_where_clause(&naive_col, &["id".to_owned()]).unwrap(),
            "\"modified_at\" >= CAST($1::text AS timestamp)"
        );
        // Single PK cursor on int8 uses strict `>`
        assert_eq!(
            pg_incremental_where_clause(&id_col, &["id".to_owned()]).unwrap(),
            "\"id\" > CAST($1::text AS bigint)"
        );
        // Composite PK or non-PK int cursor uses `>=`
        assert_eq!(
            pg_incremental_where_clause(&id_col, &["tenant_id".to_owned(), "id".to_owned()])
                .unwrap(),
            "\"id\" >= CAST($1::text AS bigint)"
        );
        assert_eq!(
            pg_incremental_where_clause(&seq_col, &["id".to_owned()]).unwrap(),
            "\"seq_num\" >= CAST($1::text AS bigint)"
        );
        assert_eq!(
            pg_incremental_where_clause(&f4_col, &["id".to_owned()]).unwrap(),
            "\"score_f4\" >= CAST($1::text AS real)"
        );
        assert_eq!(
            pg_incremental_where_clause(&f8_col, &["id".to_owned()]).unwrap(),
            "\"score_f8\" >= CAST($1::text AS double precision)"
        );
        assert_eq!(
            pg_incremental_where_clause(&num_col, &["id".to_owned()]).unwrap(),
            "\"version\" >= CAST($1::text AS numeric)"
        );
        assert_eq!(
            pg_incremental_where_clause(&date_col, &["id".to_owned()]).unwrap(),
            "\"day\" >= CAST($1::text AS date)"
        );
        assert_eq!(
            pg_incremental_where_clause(&text_col, &["id".to_owned()]).unwrap(),
            "\"cursor_tok\"::text >= $1::text"
        );

        // ORDER BY parity: native types use native order; text fallback uses ::text order!
        let f8_declare = build_pg_cursor_declare_sql(
            "public",
            "scores",
            &[id_col.clone(), f8_col.clone()],
            Some(&f8_col),
            &["id".to_owned()],
            true,
        )
        .unwrap();
        assert!(f8_declare.contains("\"score_f8\" >= CAST($1::text AS double precision)"));
        assert!(f8_declare.ends_with("ORDER BY \"public\".\"scores\".\"score_f8\" ASC NULLS LAST"));

        let text_declare = build_pg_cursor_declare_sql(
            "public",
            "tokens",
            &[id_col.clone(), text_col.clone()],
            Some(&text_col),
            &["id".to_owned()],
            true,
        )
        .unwrap();
        assert!(text_declare.contains("\"cursor_tok\"::text >= $1::text"));
        assert!(text_declare
            .ends_with("ORDER BY \"public\".\"tokens\".\"cursor_tok\"::text ASC NULLS LAST"));

        let cols = vec![col("id", "int8", true), col("name", "text", false)];
        let upsert = build_sqlite_upsert_sql("wh_crm_accounts", &cols, &["id".to_owned()]).unwrap();
        assert_eq!(
            upsert,
            "INSERT INTO \"wh_crm_accounts\" (\"id\", \"name\") VALUES (?1, ?2) ON CONFLICT(\"id\") DO UPDATE SET \"name\" = excluded.\"name\""
        );

        let pk_only = vec![col("org_id", "int8", true), col("user_id", "int8", true)];
        let do_nothing = build_sqlite_upsert_sql(
            "wh_crm_members",
            &pk_only,
            &["org_id".to_owned(), "user_id".to_owned()],
        )
        .unwrap();
        assert_eq!(
            do_nothing,
            "INSERT INTO \"wh_crm_members\" (\"org_id\", \"user_id\") VALUES (?1, ?2) ON CONFLICT(\"org_id\", \"user_id\") DO NOTHING"
        );
    }

    proptest! {
        #[test]
        fn prop_numeric_coercion_never_produces_non_finite_real(raw in "\\PC{0,64}") {
            let val = coerce_numeric_to_sqlite(&raw);
            if let SqliteValue::Real(f) = val {
                prop_assert!(f.is_finite());
            }
        }

        #[test]
        fn prop_numeric_exact_i64_with_trailing_zeros_roundtrips(
            n in any::<i64>(),
            zeros in 0usize..6,
        ) {
            let s = if zeros == 0 {
                n.to_string()
            } else {
                format!("{n}.{}", "0".repeat(zeros))
            };
            prop_assert_eq!(coerce_numeric_to_sqlite(&s), SqliteValue::Integer(n));
        }

        #[test]
        fn prop_float_coercion_never_produces_non_finite_real(v in any::<f64>()) {
            let val = coerce_float_to_sqlite(Some(v));
            match val {
                SqliteValue::Real(f) => prop_assert!(f.is_finite()),
                SqliteValue::Null => prop_assert!(!v.is_finite()),
                other => prop_assert!(false, "unexpected sqlite value: {other:?}"),
            }
        }
    }
}
