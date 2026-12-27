//! Property-based tests (`proptest`) for identity blocklists, merge policies, and `$initial_*` rules.

use chrono::DateTime;
use proptest::prelude::*;
use ratata_core::identity::{
    apply_person_property_updates, evaluate_person_merge, is_distinct_id_illegal,
    is_distinct_id_unmergeable, merge_person_properties, populate_missing_initial_properties,
    ExistingPersonRef, MergeDecision, MAX_DISTINCT_ID_CHARS,
};
use ratata_core::models::PropertyMap;
use serde_json::json;

const CASE_INSENSITIVE_ILLEGALS: &[&str] = &[
    "anonymous",
    "guest",
    "distinctid",
    "distinct_id",
    "id",
    "not_authenticated",
    "email",
    "undefined",
    "true",
    "false",
];

const CASE_SENSITIVE_ILLEGALS: &[&str] = &[
    "[object Object]",
    "NaN",
    "None",
    "none",
    "null",
    "0",
    "undefined",
    "$posthog_cookieless",
    "$ratata_cookieless",
];

fn random_case(base: &str, mask: u64) -> String {
    base.chars()
        .enumerate()
        .map(|(i, c)| {
            if ((mask >> (i % 64)) & 1) == 1 {
                c.to_ascii_uppercase()
            } else {
                c.to_ascii_lowercase()
            }
        })
        .collect()
}

proptest! {
    #[test]
    fn prop_blocklist_case_quote_and_superset_laws(
        idx in 0usize..CASE_INSENSITIVE_ILLEGALS.len(),
        cs_idx in 0usize..CASE_SENSITIVE_ILLEGALS.len(),
        case_mask in any::<u64>(),
        quote_mode in 0u8..3u8,
        outer_ws_len in 0usize..4usize,
        inner_ws_len in 0usize..4usize,
        any_str in ".*",
        valid_suffix in "[a-zA-Z0-9_-]{4,32}",
        ws_len in 0usize..8usize,
    ) {
        let outer = " ".repeat(outer_ws_len);
        let inner = " ".repeat(inner_ws_len);
        let varied = random_case(CASE_INSENSITIVE_ILLEGALS[idx], case_mask);
        let wrapped = match quote_mode {
            1 => format!("{outer}'{inner}{varied}{inner}'{outer}"),
            2 => format!("{outer}\"{inner}{varied}{inner}\"{outer}"),
            _ => format!("{outer}{varied}{outer}"),
        };
        prop_assert!(is_distinct_id_illegal(&wrapped));
        prop_assert!(is_distinct_id_unmergeable(&wrapped));

        let cs_tok = CASE_SENSITIVE_ILLEGALS[cs_idx];
        let cs_wrapped = match quote_mode {
            1 => format!("{outer}'{inner}{cs_tok}{inner}'{outer}"),
            2 => format!("{outer}\"{inner}{cs_tok}{inner}\"{outer}"),
            _ => format!("{outer}{cs_tok}{outer}"),
        };
        prop_assert!(is_distinct_id_illegal(&cs_wrapped));
        prop_assert!(is_distinct_id_unmergeable(&cs_wrapped));

        // Whitespace-only always rejected
        let ws = " ".repeat(ws_len);
        prop_assert!(is_distinct_id_illegal(&ws));

        // Superset invariant: illegal => unmergeable
        if is_distinct_id_illegal(&any_str) {
            prop_assert!(is_distinct_id_unmergeable(&any_str));
        }

        // Valid user_<alnum> is accepted; NUL and > MAX_DISTINCT_ID_CHARS are unmergeable
        let valid_id = format!("user_{valid_suffix}");
        let nul_id = format!("{valid_id}\0tail");
        let overlong_id = "x".repeat(MAX_DISTINCT_ID_CHARS + 1);
        prop_assert!(!is_distinct_id_illegal(&valid_id));
        prop_assert!(!is_distinct_id_unmergeable(&valid_id));
        prop_assert!(is_distinct_id_unmergeable(&nul_id));
        prop_assert!(is_distinct_id_unmergeable(&overlong_id));
    }

    #[test]
    fn prop_merge_policy_never_merges_two_already_identified_persons(
        p_id in 1i64..10_000i64,
        s_id in 1i64..10_000i64,
        p_identified in any::<bool>(),
        s_identified in any::<bool>(),
        u1 in "[a-z0-9]{4,16}",
        u2 in "[a-z0-9]{4,16}",
    ) {
        let primary = format!("user_{u1}");
        let secondary = format!("anon_{u2}");
        prop_assume!(primary != secondary);

        let p_ref = ExistingPersonRef { person_id: p_id, is_identified: p_identified };
        let s_ref = ExistingPersonRef { person_id: s_id, is_identified: s_identified };
        let decision = evaluate_person_merge(&primary, &secondary, Some(p_ref), Some(s_ref));

        if p_id == s_id {
            let is_same = matches!(decision, MergeDecision::AlreadySamePerson { person_id, .. } if person_id == p_id);
            prop_assert!(is_same, "expected AlreadySamePerson({p_id}), got {decision:?}");
        } else if s_identified {
            let is_refused = matches!(
                decision,
                MergeDecision::RefuseAlreadyIdentified { primary_person_id, secondary_person_id, .. }
                if primary_person_id == Some(p_id) && secondary_person_id == s_id
            );
            prop_assert!(is_refused, "expected RefuseAlreadyIdentified, got {decision:?}");
        } else {
            prop_assert_eq!(
                decision,
                MergeDecision::MergeIntoPrimary {
                    primary_person_id: p_id,
                    secondary_person_id: s_id,
                    mark_identified: true,
                }
            );
        }

        // (None, Some(s_ref)): NEVER attach brand-new primary onto an already-identified secondary!
        let attach_decision = evaluate_person_merge(&primary, &secondary, None, Some(s_ref));
        if s_identified {
            let is_refused = matches!(
                attach_decision,
                MergeDecision::RefuseAlreadyIdentified { primary_person_id: None, secondary_person_id, .. }
                if secondary_person_id == s_id
            );
            prop_assert!(is_refused, "expected RefuseAlreadyIdentified(None, {s_id}), got {attach_decision:?}");
        } else {
            prop_assert_eq!(
                attach_decision,
                MergeDecision::AttachDistinctId {
                    target_person_id: s_id,
                    new_distinct_id: primary.clone(),
                    mark_identified: true,
                }
            );
        }

        // Any illegal ID (including whitespace-padded) always rejected
        for bad in ["anonymous", "  null  ", " 'null' ", "' anonymous '"] {
            let rej = evaluate_person_merge(bad, &secondary, Some(p_ref), Some(s_ref));
            let is_rejected = matches!(rej, MergeDecision::RejectIllegalDistinctId { .. });
            prop_assert!(is_rejected, "expected RejectIllegalDistinctId for {bad:?}, got {rej:?}");
        }
    }

    #[test]
    fn prop_property_updates_and_initial_merge_laws(
        v1 in "[a-z]{1,12}",
        v2 in "[a-z]{1,12}",
        v3 in "[a-z]{1,12}",
        primary_ts in 1_700_000_000i64..1_800_000_000i64,
        secondary_ts in 1_700_000_000i64..1_800_000_000i64,
    ) {
        // $set_once earliest-wins; $set latest-wins and beats $set_once on same event
        let mut props = PropertyMap::new();
        let mut once1 = PropertyMap::new();
        once1.insert("first_seen".into(), json!(v1.clone()));
        once1.insert("collide".into(), json!(v1.clone()));
        let mut set1 = PropertyMap::new();
        set1.insert("collide".into(), json!(v2.clone()));

        apply_person_property_updates(&mut props, Some(&set1), Some(&once1));
        prop_assert_eq!(props.get("first_seen"), Some(&json!(v1.clone())));
        prop_assert_eq!(props.get("collide"), Some(&json!(v2.clone())));

        let mut once2 = PropertyMap::new();
        once2.insert("first_seen".into(), json!(v3.clone()));
        apply_person_property_updates(&mut props, None, Some(&once2));
        prop_assert_eq!(props.get("first_seen"), Some(&json!(v1.clone())));

        // merge_person_properties: primary wins regular keys, earlier created_at wins $initial_*
        let mut p_props = PropertyMap::new();
        p_props.insert("plan".into(), json!(v1.clone()));
        p_props.insert("$initial_browser".into(), json!(v1.clone()));

        let mut s_props = PropertyMap::new();
        s_props.insert("plan".into(), json!(v2.clone()));
        s_props.insert("$initial_browser".into(), json!(v2.clone()));

        let p_dt = DateTime::from_timestamp(primary_ts, 0).unwrap();
        let s_dt = DateTime::from_timestamp(secondary_ts, 0).unwrap();
        let merged = merge_person_properties(&p_props, p_dt, &s_props, s_dt, None, None);

        prop_assert_eq!(merged.get("plan"), Some(&json!(v1.clone())));
        if secondary_ts < primary_ts {
            prop_assert_eq!(merged.get("$initial_browser"), Some(&json!(v2.clone())));
        } else {
            prop_assert_eq!(merged.get("$initial_browser"), Some(&json!(v1.clone())));
        }

        // populate_missing_initial_properties is idempotent, never overwrites existing $initial_*,
        // and mirrors $os_name -> $initial_os when $os is absent
        let mut event_props = PropertyMap::new();
        event_props.insert("$browser".into(), json!(v2.clone()));
        event_props.insert("$os_name".into(), json!(v2.clone()));
        event_props.insert("utm_source".into(), json!(v3.clone()));
        event_props.insert("$initial_browser".into(), json!(v1.clone()));

        populate_missing_initial_properties(&mut event_props);
        let after_first = event_props.clone();
        populate_missing_initial_properties(&mut event_props);
        prop_assert_eq!(event_props.clone(), after_first);
        prop_assert_eq!(event_props.get("$initial_browser"), Some(&json!(v1)));
        prop_assert_eq!(event_props.get("$initial_os"), Some(&json!(v2)));
        prop_assert_eq!(event_props.get("$initial_utm_source"), Some(&json!(v3)));
    }
}
