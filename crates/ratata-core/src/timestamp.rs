//! PostHog-compatible clock-skew timestamp resolution with a 5-second transit-delay
//! deadband (`PostHog/posthog#98250` fix) and deterministic event ordering keys.

use crate::models::PropertyMap;
use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use uuid::Uuid;

/// 5-second transit-delay deadband fixing PostHog #98250 ordered-funnel inversions.
pub const DEFAULT_TRANSIT_DEADBAND_MS: i64 = 5_000;
/// Default 5-minute future clamp cutoff.
pub const DEFAULT_FUTURE_CLAMP_CUTOFF_MS: i64 = 5 * 60 * 1_000;
/// Maximum PostHog-compatible 23-hour future cutoff preset.
pub const POSTHOG_FUTURE_CUTOFF_MS: i64 = 23 * 3_600 * 1_000;
pub const DEFAULT_MIN_YEAR: i32 = 1970;
pub const DEFAULT_MAX_YEAR: i32 = 9999;

/// Configuration parameters for event timestamp resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimestampConfig {
    pub transit_deadband_ms: i64,
    pub future_clamp_cutoff_ms: i64,
    pub min_year: i32,
    pub max_year: i32,
}

impl Default for TimestampConfig {
    fn default() -> Self {
        Self {
            transit_deadband_ms: DEFAULT_TRANSIT_DEADBAND_MS,
            future_clamp_cutoff_ms: DEFAULT_FUTURE_CLAMP_CUTOFF_MS,
            min_year: DEFAULT_MIN_YEAR,
            max_year: DEFAULT_MAX_YEAR,
        }
    }
}

impl TimestampConfig {
    /// Returns a copy with a custom future clamp cutoff in milliseconds.
    pub fn with_future_clamp_ms(mut self, cutoff_ms: i64) -> Self {
        self.future_clamp_cutoff_ms = cutoff_ms;
        self
    }

    /// PostHog-compatible preset (23-hour future cutoff with 5-second transit-delay deadband).
    pub fn posthog_compat() -> Self {
        Self {
            transit_deadband_ms: DEFAULT_TRANSIT_DEADBAND_MS,
            future_clamp_cutoff_ms: POSTHOG_FUTURE_CUTOFF_MS,
            min_year: DEFAULT_MIN_YEAR,
            max_year: DEFAULT_MAX_YEAR,
        }
    }
}

/// Which precedence branch determined the resolved event timestamp.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimestampSource {
    Offset,
    SentAtSkew,
    ClientTimestamp,
    Now,
}

/// Result of resolving an event's timestamp with full skew/clamp diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedTimestamp {
    pub timestamp: DateTime<Utc>,
    pub ts_ms: i64,
    pub source: TimestampSource,
    /// Measured `(sent_at - now)` in ms when `sent_at` and `timestamp` were present and `!ignore_sent_at`.
    pub clock_skew_ms: Option<i64>,
    /// True iff `|clock_skew_ms| > transit_deadband_ms` and skew subtraction was applied.
    pub skew_applied: bool,
    pub clamped_future: bool,
    pub clamped_bounds: bool,
}

/// Total-order tie-breaker key for chronological event ordering in funnels and timelines.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct EventOrderKey {
    pub ts_ms: i64,
    pub seq: u64,
    pub uuid: Uuid,
}

/// Deterministic total ordering over `(ts_ms, seq, uuid)`.
pub fn compare_event_order(a: &EventOrderKey, b: &EventOrderKey) -> Ordering {
    a.cmp(b)
}

/// Returns `true` when event properties request skipping `sent_at` clock-skew adjustment.
pub fn should_ignore_sent_at(properties: &PropertyMap) -> bool {
    match properties.get("$ignore_sent_at") {
        Some(serde_json::Value::Bool(b)) => *b,
        Some(serde_json::Value::String(s)) => s.eq_ignore_ascii_case("true"),
        Some(serde_json::Value::Number(n)) => n.as_i64() == Some(1),
        _ => false,
    }
}

/// Normalizes a trailing short timezone offset (`+HH` or `-HH` at end of string) to `+HH:00`/`-HH:00`
/// using strictly ASCII byte inspection so multi-byte UTF-8 inputs can never panic.
fn normalize_short_tz_suffix(trimmed: &str) -> Option<String> {
    let bytes = trimmed.as_bytes();
    if bytes.len() < 13 {
        return None;
    }
    let sign_pos = bytes.len() - 3;
    let sign = bytes[sign_pos];
    let d1 = bytes[sign_pos + 1];
    let d2 = bytes[sign_pos + 2];
    if (sign == b'+' || sign == b'-') && d1.is_ascii_digit() && d2.is_ascii_digit() {
        // Ensure we are after a time separator (not a YYYY-MM-DD date suffix like `-05`)
        if trimmed[..sign_pos].contains(':') {
            let mut normalized = String::with_capacity(trimmed.len() + 3);
            normalized.push_str(trimmed);
            normalized.push_str(":00");
            return Some(normalized);
        }
    }
    None
}

/// Parses numeric Unix epoch strings (seconds or milliseconds, integer or fractional).
fn parse_numeric_epoch(trimmed: &str) -> Option<DateTime<Utc>> {
    if trimmed.is_empty() || !trimmed.is_ascii() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let mut dot_pos: Option<usize> = None;
    for (idx, &b) in bytes.iter().enumerate() {
        if b == b'.' {
            if dot_pos.is_some() {
                return None;
            }
            dot_pos = Some(idx);
        } else if !b.is_ascii_digit() {
            return None;
        }
    }

    let int_part = match dot_pos {
        Some(p) => &trimmed[..p],
        None => trimmed,
    };
    let frac_part = match dot_pos {
        Some(p) => &trimmed[p + 1..],
        None => "",
    };

    if int_part.is_empty() || (dot_pos.is_some() && frac_part.is_empty()) {
        return None;
    }

    // Require >= 9 integer digits so small arbitrary integers like "42" are not misread as 1970-01-01.
    if int_part.len() >= 11 {
        // Treat as epoch milliseconds (e.g. 1766289600000).
        let millis: i64 = int_part.parse().ok()?;
        let base = DateTime::from_timestamp_millis(millis)?;
        if frac_part.is_empty() {
            return Some(base);
        }
        // Optional sub-millisecond fraction -> nanoseconds (up to 6 digits).
        let mut sub_nanos: u32 = 0;
        let mut scale: u32 = 100_000;
        for &b in frac_part.as_bytes().iter().take(6) {
            sub_nanos += u32::from(b - b'0') * scale;
            scale /= 10;
        }
        base.checked_add_signed(TimeDelta::nanoseconds(i64::from(sub_nanos)))
    } else if int_part.len() >= 9 {
        // Treat as epoch seconds (9..=10 digits, e.g. 1766289600 or 1766289600.123).
        let secs: i64 = int_part.parse().ok()?;
        let mut nanos: u32 = 0;
        let mut scale: u32 = 100_000_000;
        for &b in frac_part.as_bytes().iter().take(9) {
            nanos += u32::from(b - b'0') * scale;
            scale /= 10;
        }
        DateTime::from_timestamp(secs, nanos)
    } else {
        None
    }
}

/// Zero-panic parser accepting RFC 3339, ISO 8601 (with or without TZ, space or `T`),
/// RFC 2822, date-only `YYYY-MM-DD`, and numeric Unix epoch seconds/milliseconds.
pub fn parse_timestamp_str(input: &str) -> Option<DateTime<Utc>> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }

    let normalized_storage = normalize_short_tz_suffix(trimmed);
    let candidate = normalized_storage.as_deref().unwrap_or(trimmed);

    if let Ok(dt) = DateTime::parse_from_rfc3339(candidate) {
        return Some(dt.with_timezone(&Utc));
    }

    for fmt in ["%Y-%m-%d %H:%M:%S%.f%#z", "%Y-%m-%dT%H:%M:%S%.f%#z"] {
        if let Ok(dt) = DateTime::parse_from_str(candidate, fmt) {
            return Some(dt.with_timezone(&Utc));
        }
    }

    if let Ok(dt) = DateTime::parse_from_rfc2822(candidate) {
        return Some(dt.with_timezone(&Utc));
    }

    for fmt in [
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(candidate, fmt) {
            return Some(DateTime::from_naive_utc_and_offset(naive, Utc));
        }
    }

    if let Ok(date) = NaiveDate::parse_from_str(candidate, "%Y-%m-%d") {
        if let Some(naive) = date.and_hms_opt(0, 0, 0) {
            return Some(DateTime::from_naive_utc_and_offset(naive, Utc));
        }
    }

    parse_numeric_epoch(trimmed)
}

/// Resolves an event's timestamp according to the 4-tier precedence hierarchy,
/// 5-second transit-delay deadband (`#98250`), future clamp, and year bounds.
pub fn resolve_event_timestamp(
    timestamp: Option<&str>,
    offset_ms: Option<i64>,
    sent_at: Option<DateTime<Utc>>,
    ignore_sent_at: bool,
    now: DateTime<Utc>,
    config: &TimestampConfig,
) -> ResolvedTimestamp {
    let mut clock_skew_ms: Option<i64> = None;
    let mut skew_applied = false;

    let (mut parsed_ts, source) = if let Some(resolved) = offset_ms
        .and_then(TimeDelta::try_milliseconds)
        .and_then(|delta| now.checked_sub_signed(delta))
    {
        (resolved, TimestampSource::Offset)
    } else if let Some(client_ts) = timestamp.and_then(parse_timestamp_str) {
        if let (Some(sent), false) = (sent_at, ignore_sent_at) {
            let skew = sent.signed_duration_since(now);
            let skew_ms = skew.num_milliseconds();
            clock_skew_ms = Some(skew_ms);
            let deadband = config.transit_deadband_ms.max(0) as u64;
            if skew_ms.unsigned_abs() <= deadband {
                (client_ts, TimestampSource::ClientTimestamp)
            } else if let Some(adjusted) = client_ts.checked_sub_signed(skew) {
                skew_applied = true;
                (adjusted, TimestampSource::SentAtSkew)
            } else {
                (client_ts, TimestampSource::ClientTimestamp)
            }
        } else {
            (client_ts, TimestampSource::ClientTimestamp)
        }
    } else {
        (now, TimestampSource::Now)
    };

    let mut clamped_future = false;
    if config.future_clamp_cutoff_ms >= 0 {
        if let Some(max_allowed) = TimeDelta::try_milliseconds(config.future_clamp_cutoff_ms)
            .and_then(|d| now.checked_add_signed(d))
        {
            if parsed_ts > max_allowed {
                parsed_ts = now;
                clamped_future = true;
            }
        }
    }

    let mut clamped_bounds = false;
    let year = parsed_ts.year();
    if year < config.min_year || year > config.max_year {
        parsed_ts = DateTime::UNIX_EPOCH;
        clamped_bounds = true;
    }

    ResolvedTimestamp {
        timestamp: parsed_ts,
        ts_ms: parsed_ts.timestamp_millis(),
        source,
        clock_skew_ms,
        skew_applied,
        clamped_future,
        clamped_bounds,
    }
}

/// Convenience wrapper parsing `sent_at_str` and applying [`TimestampConfig::default`].
pub fn resolve_event_timestamp_default(
    timestamp: Option<&str>,
    offset_ms: Option<i64>,
    sent_at_str: Option<&str>,
    ignore_sent_at: bool,
    now: DateTime<Utc>,
) -> ResolvedTimestamp {
    let sent_at = sent_at_str.and_then(parse_timestamp_str);
    resolve_event_timestamp(
        timestamp,
        offset_ms,
        sent_at,
        ignore_sent_at,
        now,
        &TimestampConfig::default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(s: &str) -> DateTime<Utc> {
        parse_timestamp_str(s).expect("valid test timestamp")
    }

    #[test]
    fn parses_various_formats_and_never_panics_on_multibyte_utf8() {
        assert_eq!(
            parse_timestamp_str("2026-12-21T04:00:00.123Z"),
            Some(utc("2026-12-21T04:00:00.123Z"))
        );
        assert_eq!(
            parse_timestamp_str("2026-12-21 04:00:00+0000"),
            Some(utc("2026-12-21T04:00:00Z"))
        );
        assert_eq!(
            parse_timestamp_str("2026-12-21T06:00:00+02"),
            Some(utc("2026-12-21T04:00:00Z"))
        );
        assert_eq!(
            parse_timestamp_str("2026-12-21"),
            Some(utc("2026-12-21T00:00:00Z"))
        );
        assert_eq!(
            parse_timestamp_str("1766289600000").map(|d| d.timestamp_millis()),
            Some(1_766_289_600_000)
        );
        assert_eq!(
            parse_timestamp_str("1766289600.250").map(|d| d.timestamp_millis()),
            Some(1_766_289_600_250)
        );
        // PostHog multi-byte UTF-8 crash regression test
        assert_eq!(parse_timestamp_str("2023-01-01T00:00:00+0🦀"), None);
    }

    #[test]
    fn transit_deadband_preserves_funnel_order() {
        let now = utc("2026-12-21T04:00:00Z");
        // Batch 1 delayed 3s in transit (sent_at = now - 3s); Batch 2 zero delay.
        let r1 = resolve_event_timestamp_default(
            Some("2026-12-21T03:59:55Z"),
            None,
            Some("2026-12-21T03:59:57Z"),
            false,
            now,
        );
        let r2 = resolve_event_timestamp_default(
            Some("2026-12-21T03:59:56Z"),
            None,
            Some("2026-12-21T04:00:00Z"),
            false,
            now,
        );
        assert!(!r1.skew_applied);
        assert!(!r2.skew_applied);
        assert!(r1.ts_ms < r2.ts_ms);
    }

    #[test]
    fn large_clock_skew_is_corrected_and_offset_overflow_is_ignored() {
        let now = utc("2026-12-21T04:00:00Z");
        // Client clock is +1 hour fast (3,600,000 ms > 5,000 ms deadband).
        let r = resolve_event_timestamp_default(
            Some("2026-12-21T04:59:50Z"),
            None,
            Some("2026-12-21T05:00:00Z"),
            false,
            now,
        );
        assert!(r.skew_applied);
        assert_eq!(r.source, TimestampSource::SentAtSkew);
        assert_eq!(r.timestamp, utc("2026-12-21T03:59:50Z"));

        // Overflow offset falls through cleanly instead of panicking.
        let overflow = resolve_event_timestamp_default(
            Some("2026-12-21T03:59:00Z"),
            Some(i64::MIN),
            None,
            false,
            now,
        );
        assert_eq!(overflow.source, TimestampSource::ClientTimestamp);
        assert_eq!(overflow.timestamp, utc("2026-12-21T03:59:00Z"));
    }

    #[test]
    fn future_and_year_bounds_are_clamped() {
        let now = utc("2026-12-21T04:00:00Z");
        let future =
            resolve_event_timestamp_default(Some("2026-12-21T04:10:00Z"), None, None, false, now);
        assert!(future.clamped_future);
        assert_eq!(future.timestamp, now);

        let ancient =
            resolve_event_timestamp_default(Some("1965-05-01T00:00:00Z"), None, None, false, now);
        assert!(ancient.clamped_bounds);
        assert_eq!(ancient.timestamp, DateTime::UNIX_EPOCH);
    }
}
