//! Property-based tests (`proptest`) for clock-skew timestamp resolution and ordering keys.

use chrono::{DateTime, Datelike, TimeDelta, Utc};
use proptest::prelude::*;
use ratata_core::timestamp::{
    compare_event_order, parse_timestamp_str, resolve_event_timestamp, EventOrderKey,
    TimestampConfig, TimestampSource, DEFAULT_TRANSIT_DEADBAND_MS,
};
use std::cmp::Ordering;
use uuid::Uuid;

fn anchor_now() -> DateTime<Utc> {
    DateTime::from_timestamp(1_766_289_600, 0).expect("valid fixed now")
}

proptest! {
    #[test]
    fn prop_arbitrary_utf8_and_extreme_offsets_never_panic_and_stay_bounded(
        ts_input in ".*",
        offset_ms in prop::option::of(any::<i64>()),
        sent_offset_secs in prop::option::of(-100_000_000_000i64..100_000_000_000i64),
        ignore_sent_at in any::<bool>(),
    ) {
        let now = anchor_now();
        let cfg = TimestampConfig::default();
        let sent_at = sent_offset_secs.and_then(|s| DateTime::from_timestamp(s, 0));

        let _ = parse_timestamp_str(&ts_input);
        let res = resolve_event_timestamp(
            Some(&ts_input),
            offset_ms,
            sent_at,
            ignore_sent_at,
            now,
            &cfg,
        );

        let year = res.timestamp.year();
        prop_assert!((cfg.min_year..=cfg.max_year).contains(&year));
        prop_assert!(res.ts_ms >= 0);
        let max_allowed = now + TimeDelta::milliseconds(cfg.future_clamp_cutoff_ms);
        prop_assert!(res.timestamp <= max_allowed);
    }

    #[test]
    fn prop_5s_transit_delay_deadband_preserves_funnel_order(
        delta_before_now_ms in 10_000i64..3_600_000i64,
        gap_ms in 1i64..60_000i64,
        transit_delay_ms in 0i64..=DEFAULT_TRANSIT_DEADBAND_MS,
    ) {
        let now = anchor_now();
        let cfg = TimestampConfig::default();
        let t2 = now - TimeDelta::milliseconds(delta_before_now_ms);
        let t1 = t2 - TimeDelta::milliseconds(gap_ms);

        // Batch 1 delayed by transit_delay_ms <= 5,000ms; Batch 2 zero delay.
        let sent1 = now - TimeDelta::milliseconds(transit_delay_ms);
        let sent2 = now;

        let r1 = resolve_event_timestamp(Some(&t1.to_rfc3339()), None, Some(sent1), false, now, &cfg);
        let r2 = resolve_event_timestamp(Some(&t2.to_rfc3339()), None, Some(sent2), false, now, &cfg);

        prop_assert!(!r1.skew_applied);
        prop_assert!(!r2.skew_applied);
        prop_assert_eq!(r1.source, TimestampSource::ClientTimestamp);
        prop_assert!(r1.ts_ms < r2.ts_ms);
    }

    #[test]
    fn prop_constant_clock_skew_recovered_and_order_preserved(
        skew_sign in prop::bool::ANY,
        skew_mag_ms in 5_001i64..=86_400_000i64,
        age2_ms in 1_000i64..3_600_000i64,
        gap_ms in 0i64..60_000i64,
    ) {
        let now = anchor_now();
        let cfg = TimestampConfig::default();
        let skew_ms = if skew_sign { skew_mag_ms } else { -skew_mag_ms };
        let skew = TimeDelta::milliseconds(skew_ms);

        // True event times <= now; client clock is shifted by `skew`.
        let true_t2 = now - TimeDelta::milliseconds(age2_ms);
        let true_t1 = true_t2 - TimeDelta::milliseconds(gap_ms);
        let client_t1 = true_t1 + skew;
        let client_t2 = true_t2 + skew;
        let client_sent = now + skew;

        let r1 = resolve_event_timestamp(Some(&client_t1.to_rfc3339()), None, Some(client_sent), false, now, &cfg);
        let r2 = resolve_event_timestamp(Some(&client_t2.to_rfc3339()), None, Some(client_sent), false, now, &cfg);

        prop_assert!(r1.skew_applied);
        prop_assert!(r2.skew_applied);
        prop_assert_eq!(r1.source, TimestampSource::SentAtSkew);
        prop_assert_eq!(r1.ts_ms, true_t1.timestamp_millis());
        prop_assert_eq!(r2.ts_ms, true_t2.timestamp_millis());
        prop_assert!(r1.ts_ms <= r2.ts_ms);
    }

    #[test]
    fn prop_ignore_sent_at_invariance(
        age_ms in 1_000i64..1_000_000i64,
        sent_shift_a in -86_400_000i64..86_400_000i64,
        sent_shift_b in -86_400_000i64..86_400_000i64,
    ) {
        let now = anchor_now();
        let cfg = TimestampConfig::default();
        let ts_str = (now - TimeDelta::milliseconds(age_ms)).to_rfc3339();
        let sent_a = now + TimeDelta::milliseconds(sent_shift_a);
        let sent_b = now + TimeDelta::milliseconds(sent_shift_b);

        let ra = resolve_event_timestamp(Some(&ts_str), None, Some(sent_a), true, now, &cfg);
        let rb = resolve_event_timestamp(Some(&ts_str), None, Some(sent_b), true, now, &cfg);

        prop_assert_eq!(ra, rb);
        prop_assert!(!ra.skew_applied);
    }

    #[test]
    fn prop_event_order_key_total_order_axioms(
        ts_a in any::<i64>(), seq_a in any::<u64>(), uuid_a in any::<u128>(),
        ts_b in any::<i64>(), seq_b in any::<u64>(), uuid_b in any::<u128>(),
        ts_c in any::<i64>(), seq_c in any::<u64>(), uuid_c in any::<u128>(),
    ) {
        let a = EventOrderKey { ts_ms: ts_a, seq: seq_a, uuid: Uuid::from_u128(uuid_a) };
        let b = EventOrderKey { ts_ms: ts_b, seq: seq_b, uuid: Uuid::from_u128(uuid_b) };
        let c = EventOrderKey { ts_ms: ts_c, seq: seq_c, uuid: Uuid::from_u128(uuid_c) };

        // Reflexivity
        prop_assert_eq!(compare_event_order(&a, &a), Ordering::Equal);
        // Antisymmetry
        prop_assert_eq!(compare_event_order(&a, &b), compare_event_order(&b, &a).reverse());
        // Transitivity
        if compare_event_order(&a, &b) != Ordering::Greater
            && compare_event_order(&b, &c) != Ordering::Greater
        {
            prop_assert!(compare_event_order(&a, &c) != Ordering::Greater);
        }
    }
}
