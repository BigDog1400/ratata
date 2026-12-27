//! Shared flexible UTC timestamp & bounded analytics date-range parsing helpers.
//!
//! Reusable by `ratata-server`, `ratata-mcp`, and `ratata-storage` consumers with identical
//! `[1970-01-01, 9998-12-31]` bounds and `<= 3,660`-day span validation.

use crate::analytics::DateRange;
use crate::error::StorageError;
use chrono::{DateTime, Duration as ChronoDuration, NaiveDate, TimeZone, Utc};
use ratata_core::parse_timestamp_str;
use serde::{Deserialize, Serialize};

/// Minimum valid UTC timestamp (`1970-01-01T00:00:00.000Z`).
pub const MIN_VALID_TS_MS: i64 = 0;
/// Maximum valid UTC timestamp (`9998-12-31T23:59:59.999Z`), avoiding ISO-week year overflow at `9999-12-31`.
pub const MAX_VALID_TS_MS: i64 = 253_370_764_799_999;
/// Maximum allowed analytics date-range span (`3,660` days ≈ 10 years, bounding bucket allocation).
pub const MAX_ANALYTICS_RANGE_DAYS: i64 = 3_660;
/// Maximum allowed analytics date-range span in milliseconds (`3,660 * 86_400_000`).
pub const MAX_ANALYTICS_RANGE_MS: i64 = MAX_ANALYTICS_RANGE_DAYS * 86_400_000;

/// Flexible timestamp value accepted in JSON analytics/MCP requests (RFC 3339, `YYYY-MM-DD`,
/// relative `-7d`/`-24h`/`-30m`, or integer epoch milliseconds).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FlexibleTimestamp {
    Millis(i64),
    Text(String),
}

/// Borrowed view used when normalizing `Option<&str>` query params alongside JSON values.
#[derive(Debug, Clone, Copy)]
pub enum FlexibleTimestampRef<'a> {
    Owned(&'a FlexibleTimestamp),
    Text(&'a str),
}

impl FlexibleTimestamp {
    pub fn from_str_ref(s: &str) -> FlexibleTimestampRef<'_> {
        FlexibleTimestampRef::Text(s)
    }

    pub fn as_ref(&self) -> FlexibleTimestampRef<'_> {
        FlexibleTimestampRef::Owned(self)
    }
}

/// Validates that a UTC epoch-millisecond timestamp lies within `[MIN_VALID_TS_MS, MAX_VALID_TS_MS]`.
pub fn validate_timestamp_ms(ts_ms: i64) -> Result<i64, StorageError> {
    if !(MIN_VALID_TS_MS..=MAX_VALID_TS_MS).contains(&ts_ms) {
        return Err(StorageError::InvalidInput(format!(
            "timestamp {ts_ms} is outside valid UTC range [1970-01-01, 9998-12-31]"
        )));
    }
    Ok(ts_ms)
}

/// Parses a flexible UTC timestamp string into epoch milliseconds within
/// `[MIN_VALID_TS_MS, MAX_VALID_TS_MS]`:
/// - Date-only `YYYY-MM-DD` (start of UTC day `00:00:00.000Z` if `!is_end`, else `23:59:59.999Z`)
/// - Relative offsets `-Nd` / `-Nh` / `-Nm` (strictly ASCII digits, checked arithmetic)
/// - Plain integer milliseconds (`>= 10^11` or `0`; 10-digit seconds handled via `parse_timestamp_str`)
/// - RFC 3339 / ISO 8601 / RFC 2822 via `ratata_core::parse_timestamp_str`
pub fn parse_flexible_timestamp_ms(
    raw: &str,
    is_end: bool,
    now: DateTime<Utc>,
) -> Result<i64, StorageError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StorageError::InvalidInput(
            "timestamp parameter must not be empty".to_owned(),
        ));
    }

    // 1. Date-only YYYY-MM-DD -> full-day inclusive bounds
    if trimmed.len() == 10 && trimmed.as_bytes()[4] == b'-' && trimmed.as_bytes()[7] == b'-' {
        if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
            let naive_dt = if is_end {
                date.and_hms_milli_opt(23, 59, 59, 999)
                    .expect("valid end-of-day time")
            } else {
                date.and_hms_milli_opt(0, 0, 0, 0)
                    .expect("valid start-of-day time")
            };
            return validate_timestamp_ms(Utc.from_utc_datetime(&naive_dt).timestamp_millis());
        }
    }

    // 2. Relative shorthand (-7d, -24h, -30m)
    if let Some(rest) = trimmed.strip_prefix('-') {
        if rest.is_ascii() && rest.len() >= 2 {
            let (num_str, unit) = rest.split_at(rest.len() - 1);
            if matches!(unit, "d" | "D" | "h" | "H" | "m" | "M") {
                if num_str.is_empty() || !num_str.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(StorageError::InvalidInput(format!(
                        "invalid relative timestamp '{trimmed}'"
                    )));
                }
                let amount = num_str.parse::<i64>().map_err(|_| {
                    StorageError::InvalidInput(format!(
                        "relative timestamp out of range: '{trimmed}'"
                    ))
                })?;
                let delta = match unit {
                    "d" | "D" => ChronoDuration::try_days(amount),
                    "h" | "H" => ChronoDuration::try_hours(amount),
                    "m" | "M" => ChronoDuration::try_minutes(amount),
                    _ => None,
                }
                .ok_or_else(|| {
                    StorageError::InvalidInput(format!(
                        "relative timestamp out of range: '{trimmed}'"
                    ))
                })?;
                let resolved = now.checked_sub_signed(delta).ok_or_else(|| {
                    StorageError::InvalidInput(format!(
                        "relative timestamp out of range: '{trimmed}'"
                    ))
                })?;
                return validate_timestamp_ms(resolved.timestamp_millis());
            }
        }
    }

    // 3. Plain integer epoch ms
    if let Ok(val) = trimmed.parse::<i64>() {
        if val.unsigned_abs() >= 100_000_000_000 || val == 0 {
            return validate_timestamp_ms(val);
        }
    }

    // 4. General RFC 3339 / ISO 8601 / epoch parser
    let dt = parse_timestamp_str(trimmed)
        .ok_or_else(|| StorageError::InvalidInput(format!("invalid timestamp '{trimmed}'")))?;
    validate_timestamp_ms(dt.timestamp_millis())
}

/// Validates `[from_ms, to_ms]` lies within valid UTC bounds and does not exceed `3,660` days.
pub fn validate_analytics_date_range(from_ms: i64, to_ms: i64) -> Result<DateRange, StorageError> {
    let from_ms = validate_timestamp_ms(from_ms)?;
    let to_ms = validate_timestamp_ms(to_ms)?;
    let dr = DateRange::new(from_ms, to_ms)?;
    let span_ms = dr.to_ms - dr.from_ms;
    if span_ms > MAX_ANALYTICS_RANGE_MS {
        return Err(StorageError::InvalidInput(format!(
            "analytics date range exceeds maximum allowed span of {MAX_ANALYTICS_RANGE_DAYS} days"
        )));
    }
    Ok(dr)
}

/// Resolves an analytics [`DateRange`] from optional nested `range`, flexible `from`/`to`,
/// or `from_ms`/`to_ms`, defaulting to `DateRange::last_30_days(now)`, enforcing valid UTC
/// bounds `[1970-01-01, 9998-12-31]` and maximum span `<= 3,660` days.
pub fn resolve_date_range(
    range: Option<DateRange>,
    from: Option<FlexibleTimestampRef<'_>>,
    to: Option<FlexibleTimestampRef<'_>>,
    from_ms: Option<i64>,
    to_ms: Option<i64>,
    now: DateTime<Utc>,
) -> Result<DateRange, StorageError> {
    if let Some(r) = range {
        return validate_analytics_date_range(r.from_ms, r.to_ms);
    }

    let parsed_from = match from_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match from {
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Millis(ms))) => {
                Some(validate_timestamp_ms(*ms)?)
            }
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Text(s)))
                if !s.trim().is_empty() =>
            {
                Some(parse_flexible_timestamp_ms(s, false, now)?)
            }
            Some(FlexibleTimestampRef::Text(s)) if !s.trim().is_empty() => {
                Some(parse_flexible_timestamp_ms(s, false, now)?)
            }
            _ => None,
        },
    };

    let parsed_to = match to_ms {
        Some(ms) => Some(validate_timestamp_ms(ms)?),
        None => match to {
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Millis(ms))) => {
                Some(validate_timestamp_ms(*ms)?)
            }
            Some(FlexibleTimestampRef::Owned(FlexibleTimestamp::Text(s)))
                if !s.trim().is_empty() =>
            {
                Some(parse_flexible_timestamp_ms(s, true, now)?)
            }
            Some(FlexibleTimestampRef::Text(s)) if !s.trim().is_empty() => {
                Some(parse_flexible_timestamp_ms(s, true, now)?)
            }
            _ => None,
        },
    };

    let default_range = DateRange::last_30_days(now);
    let final_from = parsed_from.unwrap_or(default_range.from_ms);
    let final_to = parsed_to.unwrap_or(default_range.to_ms);
    validate_analytics_date_range(final_from, final_to)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dates_relative_offsets_rfc3339_and_millis() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        let d_start = parse_flexible_timestamp_ms("2026-12-20", false, now).unwrap();
        let d_end = parse_flexible_timestamp_ms("2026-12-20", true, now).unwrap();
        assert_eq!(d_end - d_start, 86_399_999);

        let rel_7d = parse_flexible_timestamp_ms("-7d", false, now).unwrap();
        assert_eq!(rel_7d, (now - ChronoDuration::days(7)).timestamp_millis());

        let rel_24h = parse_flexible_timestamp_ms("-24h", false, now).unwrap();
        assert_eq!(
            rel_24h,
            (now - ChronoDuration::hours(24)).timestamp_millis()
        );

        let rfc = parse_flexible_timestamp_ms("2026-12-25T00:00:00Z", false, now).unwrap();
        assert_eq!(rfc, now.timestamp_millis() - 12 * 3_600_000);

        let ms = parse_flexible_timestamp_ms("1735000000000", false, now).unwrap();
        assert_eq!(ms, 1_735_000_000_000);
    }

    #[test]
    fn rejects_invalid_and_oversized_ranges() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(parse_flexible_timestamp_ms("", false, now).is_err());
        assert!(parse_flexible_timestamp_ms("-999999999d", false, now).is_err());
        assert!(resolve_date_range(
            None,
            Some(FlexibleTimestamp::from_str_ref("2000-01-01")),
            Some(FlexibleTimestamp::from_str_ref("2026-01-01")),
            None,
            None,
            now
        )
        .is_err());

        let ok = resolve_date_range(
            None,
            Some(FlexibleTimestamp::from_str_ref("-7d")),
            Some(FlexibleTimestamp::from_str_ref("2026-12-25")),
            None,
            None,
            now,
        )
        .unwrap();
        assert!(ok.from_ms < ok.to_ms);
    }
}
