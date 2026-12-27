//! Identity resolution rules: PostHog-compatible illegal `distinct_id` blocklist,
//! pure person-merge policy, `$set`/`$set_once` updates, and `$initial_*` property mappings.

use crate::models::{PersonId, PropertyMap};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const COOKIELESS_SENTINEL_VALUE: &str = "$posthog_cookieless";
pub const RATATA_COOKIELESS_SENTINEL: &str = "$ratata_cookieless";
pub const MAX_DISTINCT_ID_CHARS: usize = 400;

/// Case-insensitive illegal `distinct_id` tokens (also rejected when wrapped in `'...'` or `"..."`).
const ILLEGAL_CASE_INSENSITIVE: &[&str] = &[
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

/// Case-sensitive illegal `distinct_id` tokens (also rejected when wrapped in `'...'` or `"..."`).
const ILLEGAL_CASE_SENSITIVE: &[&str] = &[
    "[object Object]",
    "NaN",
    "None",
    "none",
    "null",
    "0",
    "undefined",
    COOKIELESS_SENTINEL_VALUE,
    RATATA_COOKIELESS_SENTINEL,
];

/// Mapping from event properties to write-once `$initial_*` person properties.
pub const INITIAL_PROPERTY_MAPPINGS: &[(&str, &str)] = &[
    // 18 PERSON_PROPERTIES_ADAPTED_FROM_EVENT (PostHog flag_matching_utils.rs)
    ("$app_build", "$initial_app_build"),
    ("$app_name", "$initial_app_name"),
    ("$app_namespace", "$initial_app_namespace"),
    ("$app_version", "$initial_app_version"),
    ("$browser", "$initial_browser"),
    ("$browser_version", "$initial_browser_version"),
    ("$device_type", "$initial_device_type"),
    ("$current_url", "$initial_current_url"),
    ("$pathname", "$initial_pathname"),
    ("$os", "$initial_os"),
    ("$os_version", "$initial_os_version"),
    ("$referring_domain", "$initial_referring_domain"),
    ("$referrer", "$initial_referrer"),
    ("$screen_height", "$initial_screen_height"),
    ("$screen_width", "$initial_screen_width"),
    ("$viewport_height", "$initial_viewport_height"),
    ("$viewport_width", "$initial_viewport_width"),
    ("$raw_user_agent", "$initial_raw_user_agent"),
    // 26 CAMPAIGN_PROPERTIES (UTM + click IDs)
    ("utm_source", "$initial_utm_source"),
    ("utm_medium", "$initial_utm_medium"),
    ("utm_campaign", "$initial_utm_campaign"),
    ("utm_content", "$initial_utm_content"),
    ("utm_term", "$initial_utm_term"),
    ("gclid", "$initial_gclid"),
    ("gad_source", "$initial_gad_source"),
    ("gclsrc", "$initial_gclsrc"),
    ("dclid", "$initial_dclid"),
    ("gbraid", "$initial_gbraid"),
    ("wbraid", "$initial_wbraid"),
    ("fbclid", "$initial_fbclid"),
    ("msclkid", "$initial_msclkid"),
    ("twclid", "$initial_twclid"),
    ("li_fat_id", "$initial_li_fat_id"),
    ("mc_cid", "$initial_mc_cid"),
    ("igshid", "$initial_igshid"),
    ("ttclid", "$initial_ttclid"),
    ("rdt_cid", "$initial_rdt_cid"),
    ("epik", "$initial_epik"),
    ("qclid", "$initial_qclid"),
    ("sccid", "$initial_sccid"),
    ("oppref", "$initial_oppref"),
    ("bfcid", "$initial_bfcid"),
    ("irclid", "$initial_irclid"),
    ("_kx", "$initial__kx"),
];

fn strip_one_matching_quote_pair(s: &str) -> &str {
    let bytes = s.as_bytes();
    if bytes.len() >= 2
        && ((bytes[0] == b'\'' && bytes[bytes.len() - 1] == b'\'')
            || (bytes[0] == b'"' && bytes[bytes.len() - 1] == b'"'))
    {
        &s[1..s.len() - 1]
    } else {
        s
    }
}

/// Returns `true` if `id` is empty/whitespace or matches the PostHog illegal `distinct_id` blocklist.
pub fn is_distinct_id_illegal(id: &str) -> bool {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return true;
    }
    let stripped = strip_one_matching_quote_pair(trimmed).trim();
    if stripped.is_empty() {
        return true;
    }
    if ILLEGAL_CASE_INSENSITIVE
        .iter()
        .any(|bad| stripped.eq_ignore_ascii_case(bad))
    {
        return true;
    }
    ILLEGAL_CASE_SENSITIVE.contains(&stripped)
}

/// Returns `true` if `id` cannot participate in a `$identify` / `$create_alias` merge.
pub fn is_distinct_id_unmergeable(id: &str) -> bool {
    is_distinct_id_illegal(id) || id.contains('\0') || id.chars().count() > MAX_DISTINCT_ID_CHARS
}

/// Reference to an existing person looked up by `distinct_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExistingPersonRef {
    pub person_id: PersonId,
    pub is_identified: bool,
}

/// Pure policy decision for `$identify` / `$create_alias` person merging.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum MergeDecision {
    CreateNew {
        primary_distinct_id: String,
        secondary_distinct_id: Option<String>,
        is_identified: bool,
    },
    AttachDistinctId {
        target_person_id: PersonId,
        new_distinct_id: String,
        mark_identified: bool,
    },
    AlreadySamePerson {
        person_id: PersonId,
        mark_identified: bool,
    },
    MergeIntoPrimary {
        primary_person_id: PersonId,
        secondary_person_id: PersonId,
        mark_identified: bool,
    },
    RefuseAlreadyIdentified {
        primary_person_id: Option<PersonId>,
        secondary_person_id: PersonId,
        warning: String,
    },
    RejectIllegalDistinctId {
        offending_distinct_id: String,
        warning: String,
    },
}

/// Evaluates whether two distinct IDs should create, attach, merge, or refuse merging.
///
/// Key invariant: an already-identified secondary person (`secondary.is_identified == true`)
/// MUST NEVER be merged into another person OR have a brand-new `primary_distinct_id` attached
/// to it (preventing identity hijack on shared devices without `reset()`).
pub fn evaluate_person_merge(
    primary_distinct_id: &str,
    secondary_distinct_id: &str,
    primary_person: Option<ExistingPersonRef>,
    secondary_person: Option<ExistingPersonRef>,
) -> MergeDecision {
    if is_distinct_id_unmergeable(primary_distinct_id) {
        return MergeDecision::RejectIllegalDistinctId {
            offending_distinct_id: primary_distinct_id.to_owned(),
            warning: format!("Rejected illegal distinct_id '{primary_distinct_id}'"),
        };
    }
    if is_distinct_id_unmergeable(secondary_distinct_id) {
        return MergeDecision::RejectIllegalDistinctId {
            offending_distinct_id: secondary_distinct_id.to_owned(),
            warning: format!("Rejected illegal distinct_id '{secondary_distinct_id}'"),
        };
    }

    if primary_distinct_id == secondary_distinct_id {
        return match primary_person.or(secondary_person) {
            Some(p) => MergeDecision::AlreadySamePerson {
                person_id: p.person_id,
                mark_identified: !p.is_identified,
            },
            None => MergeDecision::CreateNew {
                primary_distinct_id: primary_distinct_id.to_owned(),
                secondary_distinct_id: None,
                is_identified: true,
            },
        };
    }

    match (primary_person, secondary_person) {
        (None, None) => MergeDecision::CreateNew {
            primary_distinct_id: primary_distinct_id.to_owned(),
            secondary_distinct_id: Some(secondary_distinct_id.to_owned()),
            is_identified: true,
        },
        (Some(p), None) => MergeDecision::AttachDistinctId {
            target_person_id: p.person_id,
            new_distinct_id: secondary_distinct_id.to_owned(),
            mark_identified: true,
        },
        (None, Some(s)) => {
            if s.is_identified {
                MergeDecision::RefuseAlreadyIdentified {
                    primary_person_id: None,
                    secondary_person_id: s.person_id,
                    warning: "Refused to attach distinct_id to an already identified user"
                        .to_owned(),
                }
            } else {
                MergeDecision::AttachDistinctId {
                    target_person_id: s.person_id,
                    new_distinct_id: primary_distinct_id.to_owned(),
                    mark_identified: true,
                }
            }
        }
        (Some(p), Some(s)) if p.person_id == s.person_id => MergeDecision::AlreadySamePerson {
            person_id: p.person_id,
            mark_identified: !p.is_identified,
        },
        (Some(p), Some(s)) => {
            if s.is_identified {
                MergeDecision::RefuseAlreadyIdentified {
                    primary_person_id: Some(p.person_id),
                    secondary_person_id: s.person_id,
                    warning: "Refused to merge an already identified user".to_owned(),
                }
            } else {
                MergeDecision::MergeIntoPrimary {
                    primary_person_id: p.person_id,
                    secondary_person_id: s.person_id,
                    mark_identified: true,
                }
            }
        }
    }
}

/// Returns the corresponding `$initial_*` person property key if `key` is mapped.
pub fn initial_property_key(key: &str) -> Option<&'static str> {
    INITIAL_PROPERTY_MAPPINGS
        .iter()
        .find_map(|&(src, dst)| if src == key { Some(dst) } else { None })
}

/// Applies `$set_once` (only when absent) followed by `$set` (always overwrites and wins collisions).
/// Returns `true` if `existing` changed.
pub fn apply_person_property_updates(
    existing: &mut PropertyMap,
    set: Option<&PropertyMap>,
    set_once: Option<&PropertyMap>,
) -> bool {
    let mut changed = false;

    if let Some(once_map) = set_once {
        for (k, v) in once_map {
            if !existing.contains_key(k) {
                existing.insert(k.clone(), v.clone());
                changed = true;
            }
        }
    }

    if let Some(set_map) = set {
        for (k, v) in set_map {
            if existing.get(k) != Some(v) {
                existing.insert(k.clone(), v.clone());
                changed = true;
            }
        }
    }

    changed
}

/// Merges `secondary_props` into `primary_props`:
/// - On regular properties, `primary_props` wins conflicts.
/// - On `$initial_*` write-once properties present in both, the person with the earlier `created_at` wins.
/// - Finally applies optional `$set_once` and `$set` updates from the triggering event.
pub fn merge_person_properties(
    primary_props: &PropertyMap,
    primary_created_at: DateTime<Utc>,
    secondary_props: &PropertyMap,
    secondary_created_at: DateTime<Utc>,
    set: Option<&PropertyMap>,
    set_once: Option<&PropertyMap>,
) -> PropertyMap {
    let mut merged = secondary_props.clone();
    let secondary_is_older = secondary_created_at < primary_created_at;

    for (k, v) in primary_props {
        if k.starts_with("$initial_") && secondary_is_older && merged.contains_key(k) {
            continue;
        }
        merged.insert(k.clone(), v.clone());
    }

    apply_person_property_updates(&mut merged, set, set_once);
    merged
}

/// Extracts non-null mapped event properties as `$set_once` `$initial_*` entries
/// (including mirroring `$os_name` to `$initial_os` when `$os` is absent).
pub fn extract_initial_properties(event_props: &PropertyMap) -> PropertyMap {
    let mut out = PropertyMap::new();
    for &(src, dst) in INITIAL_PROPERTY_MAPPINGS {
        if let Some(val) = event_props.get(src) {
            if !val.is_null() {
                out.insert(dst.to_owned(), val.clone());
            }
        }
    }
    if !out.contains_key("$initial_os") {
        if let Some(val) = event_props.get("$os_name") {
            if !val.is_null() {
                out.insert("$initial_os".to_owned(), val.clone());
            }
        }
    }
    out
}

/// Populates missing `$initial_*` keys in-place without overwriting any existing `$initial_*` key
/// (including mirroring `$os_name` to `$initial_os` when `$os` is absent, matching
/// [`extract_initial_properties`]).
pub fn populate_missing_initial_properties(props: &mut PropertyMap) {
    let mut to_insert: Vec<(&'static str, serde_json::Value)> = Vec::new();
    let mut will_have_initial_os = props.contains_key("$initial_os");
    for &(src, dst) in INITIAL_PROPERTY_MAPPINGS {
        if !props.contains_key(dst) {
            if let Some(val) = props.get(src) {
                if !val.is_null() {
                    if dst == "$initial_os" {
                        will_have_initial_os = true;
                    }
                    to_insert.push((dst, val.clone()));
                }
            }
        }
    }
    if !will_have_initial_os {
        if let Some(val) = props.get("$os_name") {
            if !val.is_null() {
                to_insert.push(("$initial_os", val.clone()));
            }
        }
    }
    for (dst, val) in to_insert {
        props.insert(dst.to_owned(), val);
    }
}

/// Mirrors `$os` <-> `$os_name` if exactly one is present (Web vs Mobile SDK normalization).
pub fn populate_os_aliases(props: &mut PropertyMap) {
    let has_os = props.get("$os").is_some_and(|v| !v.is_null());
    let has_os_name = props.get("$os_name").is_some_and(|v| !v.is_null());
    if has_os && !has_os_name {
        if let Some(v) = props.get("$os").cloned() {
            props.insert("$os_name".to_owned(), v);
        }
    } else if has_os_name && !has_os {
        if let Some(v) = props.get("$os_name").cloned() {
            props.insert("$os".to_owned(), v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn blocklist_matches_case_rules_and_quotes() {
        assert!(is_distinct_id_illegal(""));
        assert!(is_distinct_id_illegal("   "));
        assert!(is_distinct_id_illegal("Anonymous"));
        assert!(is_distinct_id_illegal("'ANONYMOUS'"));
        assert!(is_distinct_id_illegal("\"false\""));
        assert!(is_distinct_id_illegal("NaN"));
        assert!(!is_distinct_id_illegal("nan"));
        assert!(is_distinct_id_illegal("null"));
        assert!(!is_distinct_id_illegal("NULL"));
        assert!(is_distinct_id_illegal("[object Object]"));
        assert!(is_distinct_id_illegal("$posthog_cookieless"));
        assert!(is_distinct_id_illegal("$ratata_cookieless"));
        assert!(is_distinct_id_illegal("  null  "));
        assert!(is_distinct_id_unmergeable("  null  "));
        assert!(is_distinct_id_illegal("  anonymous  "));
        assert!(is_distinct_id_unmergeable("  anonymous  "));
        assert!(is_distinct_id_illegal(" 'null' "));
        assert!(is_distinct_id_unmergeable(" 'null' "));
        assert!(is_distinct_id_illegal("' null '"));
        assert!(is_distinct_id_unmergeable("' null '"));
        assert!(is_distinct_id_illegal(" \"  ANONYMOUS  \" "));
        assert!(is_distinct_id_illegal("   '   '   "));
        assert!(!is_distinct_id_illegal("user_12345"));

        assert!(is_distinct_id_unmergeable("user\0bad"));
        assert!(is_distinct_id_unmergeable(&"a".repeat(401)));
        assert!(!is_distinct_id_unmergeable(&"a".repeat(400)));
    }

    #[test]
    fn refuses_merging_or_attaching_to_already_identified_secondary_person() {
        let p1 = ExistingPersonRef {
            person_id: 1,
            is_identified: true,
        };
        let p2 = ExistingPersonRef {
            person_id: 2,
            is_identified: true,
        };
        let decision = evaluate_person_merge("user_a", "user_b", Some(p1), Some(p2));
        assert!(matches!(
            decision,
            MergeDecision::RefuseAlreadyIdentified {
                primary_person_id: Some(1),
                secondary_person_id: 2,
                ..
            }
        ));

        // Hijack prevention: (None, Some(s)) where s.is_identified == true MUST refuse!
        let hijack = evaluate_person_merge("brand_new_id", "victim_identified", None, Some(p2));
        assert!(matches!(
            hijack,
            MergeDecision::RefuseAlreadyIdentified {
                primary_person_id: None,
                secondary_person_id: 2,
                ..
            }
        ));

        // Normal first-time identify: (None, Some(anon)) attaches cleanly and marks identified
        let anon = ExistingPersonRef {
            person_id: 3,
            is_identified: false,
        };
        let attach = evaluate_person_merge("brand_new_id", "anon_3", None, Some(anon));
        assert_eq!(
            attach,
            MergeDecision::AttachDistinctId {
                target_person_id: 3,
                new_distinct_id: "brand_new_id".to_owned(),
                mark_identified: true,
            }
        );

        let ok = evaluate_person_merge("user_a", "anon_3", Some(p1), Some(anon));
        assert_eq!(
            ok,
            MergeDecision::MergeIntoPrimary {
                primary_person_id: 1,
                secondary_person_id: 3,
                mark_identified: true,
            }
        );
    }

    #[test]
    fn populate_missing_initial_mirrors_os_name_when_os_absent() {
        let mut mobile = PropertyMap::new();
        mobile.insert("$os_name".into(), json!("Android"));
        populate_missing_initial_properties(&mut mobile);
        assert_eq!(mobile.get("$initial_os"), Some(&json!("Android")));

        // `$os` takes precedence over `$os_name` and existing `$initial_os` is never overwritten
        let mut both = PropertyMap::new();
        both.insert("$os".into(), json!("iOS"));
        both.insert("$os_name".into(), json!("Android"));
        populate_missing_initial_properties(&mut both);
        assert_eq!(both.get("$initial_os"), Some(&json!("iOS")));

        let mut existing = PropertyMap::new();
        existing.insert("$initial_os".into(), json!("macOS"));
        existing.insert("$os_name".into(), json!("Linux"));
        populate_missing_initial_properties(&mut existing);
        assert_eq!(existing.get("$initial_os"), Some(&json!("macOS")));
    }

    #[test]
    fn merge_respects_initial_earliest_and_set_precedence() {
        let t1 = DateTime::from_timestamp(1_700_000_000, 0).unwrap();
        let t2 = DateTime::from_timestamp(1_700_001_000, 0).unwrap();

        let mut primary = PropertyMap::new();
        primary.insert("plan".into(), json!("pro"));
        primary.insert("$initial_utm_source".into(), json!("later_source"));

        let mut secondary = PropertyMap::new();
        secondary.insert("plan".into(), json!("free"));
        secondary.insert("$initial_utm_source".into(), json!("first_source"));

        let merged = merge_person_properties(&primary, t2, &secondary, t1, None, None);
        assert_eq!(merged.get("plan"), Some(&json!("pro")));
        assert_eq!(
            merged.get("$initial_utm_source"),
            Some(&json!("first_source"))
        );
    }
}
