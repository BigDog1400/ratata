//! Property-based tests (`proptest`) for deterministic SHA-1 feature flag evaluation,
//! uniformity, ReDoS bounds, DAG cycle detection, and operator complement/semver laws.

use chrono::Utc;
use proptest::prelude::*;
use ratata_core::flags::{
    evaluate_all_flags, flag_hash, is_in_rollout, match_property_filter, select_variant,
    FlagEvalContext,
};
use ratata_core::models::{
    FeatureFlag, FlagCondition, FlagFilters, MultivariateVariant, PropertyFilter,
    PropertyFilterType, PropertyMap, PropertyOperator,
};
use ratata_core::stats::check_srm;
use serde_json::json;

proptest! {
    #[test]
    fn prop_flag_hash_deterministic_bounded_and_rollout_monotone(
        flag_key in "[a-z0-9_-]{1,24}",
        actor in "[a-zA-Z0-9_-]{1,32}",
        p1 in 0.0f64..=100.0f64,
        p2 in 0.0f64..=100.0f64,
    ) {
        let h1 = flag_hash(&flag_key, &actor, "");
        let h2 = flag_hash(&flag_key, &actor, "");
        prop_assert_eq!(h1, h2);
        prop_assert!((0.0..=1.0).contains(&h1));

        prop_assert!(!is_in_rollout(0.0, || h1));
        prop_assert!(is_in_rollout(100.0, || h1));

        let (lo, hi) = if p1 <= p2 { (p1, p2) } else { (p2, p1) };
        if is_in_rollout(lo, || h1) {
            prop_assert!(is_in_rollout(hi, || h1));
        }
    }

    #[test]
    fn prop_redos_and_arbitrary_regex_never_panic(
        pattern in ".*",
        haystack in "[a-z!]{0,64}",
    ) {
        let mut props = PropertyMap::new();
        props.insert("s".into(), json!(haystack));
        let now = Utc::now();

        let f_re = PropertyFilter {
            key: "s".into(),
            value: Some(json!(pattern.clone())),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        let f_nre = PropertyFilter {
            operator: PropertyOperator::NotRegex,
            ..f_re.clone()
        };
        let _ = match_property_filter(&f_re, &props, now);
        let _ = match_property_filter(&f_nre, &props, now);
    }

    #[test]
    fn prop_random_flag_dependency_graphs_terminate_without_overflow(
        n in 2usize..=10usize,
        edges in prop::collection::vec((0usize..10usize, 0usize..10usize, any::<bool>(), any::<bool>()), 1..=20),
    ) {
        let mut flags: Vec<FeatureFlag> = (0..n)
            .map(|i| FeatureFlag {
                id: i as i64 + 1,
                project_id: 1,
                key: format!("flag_{i}"),
                name: None,
                active: true,
                deleted: false,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    super_groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            })
            .collect();

        for (src, dst, use_super, negation) in edges {
            let s = src % n;
            let d = dst % n;
            let filter = PropertyFilter {
                key: format!("flag_{d}"),
                value: Some(json!(true)),
                operator: PropertyOperator::FlagEvaluatesTo,
                filter_type: PropertyFilterType::Flag,
                negation,
                group_type_index: None,
            };
            if use_super {
                flags[s].filters.super_groups[0].properties.push(filter);
            } else {
                flags[s].filters.groups[0].properties.push(filter);
            }
        }
        // Drop empty super_groups so non-super flags still exercise groups
        for f in &mut flags {
            if f.filters.super_groups[0].properties.is_empty() {
                f.filters.super_groups.clear();
            }
        }

        let ctx = FlagEvalContext {
            distinct_id: "user_cycle_test".into(),
            now: Utc::now(),
            ..Default::default()
        };
        let batch = evaluate_all_flags(&flags, &ctx, None);
        prop_assert_eq!(batch.results.len(), n);
    }

    #[test]
    fn prop_operator_complement_and_semver_ordering_laws(
        actual in prop::option::of("[a-zA-Z0-9._-]{0,16}"),
        target in "[a-zA-Z0-9._-]{1,12}",
        maj_a in 0u64..20, min_a in 0u64..20, pat_a in 0u64..20,
        maj_b in 0u64..20, min_b in 0u64..20, pat_b in 0u64..20,
        build_a in "[a-z0-9]{1,6}",
        build_b in "[a-z0-9]{1,6}",
        big_int in 9_007_199_254_740_992_i64..(i64::MAX - 2),
    ) {
        let now = Utc::now();
        let mut props = PropertyMap::new();
        if let Some(a) = actual {
            props.insert("k".into(), json!(a));
        }

        let mk = |op: PropertyOperator| PropertyFilter {
            key: "k".into(),
            value: Some(json!(target.clone())),
            operator: op,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };

        prop_assert_eq!(
            match_property_filter(&mk(PropertyOperator::Exact), &props, now),
            !match_property_filter(&mk(PropertyOperator::IsNot), &props, now)
        );
        prop_assert_eq!(
            match_property_filter(&mk(PropertyOperator::Icontains), &props, now),
            !match_property_filter(&mk(PropertyOperator::NotIcontains), &props, now)
        );
        prop_assert_eq!(
            match_property_filter(&mk(PropertyOperator::IsSet), &props, now),
            !match_property_filter(&mk(PropertyOperator::IsNotSet), &props, now)
        );

        // Semver antisymmetry & SemVer 2.0.0 §10 build-metadata invariance
        let va = format!("v{maj_a}.{min_a}.{pat_a}+{build_a}");
        let va_alt = format!("{maj_a}.{min_a}.{pat_a}+{build_b}");
        let vb = format!("{maj_b}.{min_b}.{pat_b}+{build_b}");
        let mut pa = PropertyMap::new();
        pa.insert("v".into(), json!(va.clone()));
        let mut pb = PropertyMap::new();
        pb.insert("v".into(), json!(vb.clone()));

        let eq_meta = match_property_filter(
            &PropertyFilter {
                key: "v".into(),
                value: Some(json!(va_alt.clone())),
                operator: PropertyOperator::SemverEq,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            },
            &pa,
            now,
        );
        prop_assert!(eq_meta);

        let lt_meta = match_property_filter(
            &PropertyFilter {
                key: "v".into(),
                value: Some(json!(va_alt)),
                operator: PropertyOperator::SemverLt,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            },
            &pa,
            now,
        );
        prop_assert!(!lt_meta);

        let lt_ab = match_property_filter(
            &PropertyFilter {
                key: "v".into(),
                value: Some(json!(vb.clone())),
                operator: PropertyOperator::SemverLt,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            },
            &pa,
            now,
        );
        let gt_ba = match_property_filter(
            &PropertyFilter {
                key: "v".into(),
                value: Some(json!(va)),
                operator: PropertyOperator::SemverGt,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            },
            &pb,
            now,
        );
        prop_assert_eq!(lt_ab, gt_ba);

        // 64-bit integers above 2^53 MUST NOT collide under Exact
        let mut pint = PropertyMap::new();
        pint.insert("id".into(), json!(big_int));
        let f_next = PropertyFilter {
            key: "id".into(),
            value: Some(json!(big_int + 1)),
            operator: PropertyOperator::Exact,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        prop_assert!(!match_property_filter(&f_next, &pint, now));
    }
}

#[test]
fn multivariate_bucketing_passes_srm_uniformity_oracle() {
    let variants = vec![
        MultivariateVariant {
            key: "v0".into(),
            name: None,
            rollout_percentage: 25.0,
        },
        MultivariateVariant {
            key: "v1".into(),
            name: None,
            rollout_percentage: 25.0,
        },
        MultivariateVariant {
            key: "v2".into(),
            name: None,
            rollout_percentage: 25.0,
        },
        MultivariateVariant {
            key: "v3".into(),
            name: None,
            rollout_percentage: 25.0,
        },
    ];
    let mut counts = [0u64; 4];
    for i in 0..10_000u64 {
        let h = flag_hash("uniformity-flag", &format!("user_{i}"), "variant");
        match select_variant(h, &variants) {
            Some("v0") => counts[0] += 1,
            Some("v1") => counts[1] += 1,
            Some("v2") => counts[2] += 1,
            Some("v3") => counts[3] += 1,
            other => panic!("unexpected variant {other:?}"),
        }
    }
    let srm = check_srm(&counts, &[0.25, 0.25, 0.25, 0.25], 0.001);
    assert!(
        !srm.srm_detected,
        "SRM failed on 10k SHA-1 buckets: {srm:?}"
    );
    assert!(srm.p_value > 0.001);
}

fn gen_debruijn_b2_14(suffix_b: usize) -> String {
    fn db(t: usize, p: usize, n: usize, a: &mut [u8], seq: &mut Vec<u8>) {
        if t > n {
            if n.is_multiple_of(p) {
                seq.extend_from_slice(&a[1..=p]);
            }
        } else {
            a[t] = a[t - p];
            db(t + 1, p, n, a, seq);
            for j in (a[t - p] + 1)..2 {
                a[t] = j;
                db(t + 1, t, n, a, seq);
            }
        }
    }
    let n = 14;
    let mut a = vec![0u8; 2 * n + 1];
    let mut seq = Vec::with_capacity(1 << n);
    db(1, 1, n, &mut a, &mut seq);
    let body_len = ratata_core::flags::MAX_REGEX_HAYSTACK_LEN - suffix_b - 1;
    let mut out = String::with_capacity(ratata_core::flags::MAX_REGEX_HAYSTACK_LEN);
    for &bit in seq.iter().take(body_len) {
        out.push(if bit == 0 { 'a' } else { 'b' });
    }
    for _ in 0..suffix_b {
        out.push('b');
    }
    out.push('Z');
    out
}

#[allow(clippy::too_many_arguments)]
fn gen_xorshift_str(
    prefix_ch: char,
    prefix_len: usize,
    ch0: char,
    ch1: char,
    pct0: u64,
    target_bytes: usize,
    suffix_ch: char,
    suffix_count: usize,
    tail: char,
) -> String {
    let mut s = String::with_capacity(target_bytes);
    for _ in 0..prefix_len {
        s.push(prefix_ch);
    }
    let suffix_bytes = suffix_count * suffix_ch.len_utf8() + tail.len_utf8();
    let body_budget = target_bytes.saturating_sub(s.len() + suffix_bytes);
    let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
    let mut body_bytes = 0usize;
    while body_bytes < body_budget {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let ch = if state % 100 < pct0 { ch0 } else { ch1 };
        if body_bytes + ch.len_utf8() > body_budget {
            break;
        }
        s.push(ch);
        body_bytes += ch.len_utf8();
    }
    for _ in 0..suffix_count {
        s.push(suffix_ch);
    }
    s.push(tail);
    s
}

#[test]
fn pathological_redos_patterns_terminate_safely() {
    use std::time::Instant;

    let now = Utc::now();
    let mk_props = |s: String| {
        let mut m = PropertyMap::new();
        m.insert("s".into(), json!(s));
        m
    };

    let props_over = mk_props(format!("{}!", "a".repeat(20_000)));
    let props_1k_a = mk_props(format!("{}!", "a".repeat(1_023)));
    let props_1k_ab = mk_props(format!("{}{}", "a".repeat(80), "ab".repeat(472)));
    let props_16k_a = mk_props(format!("{}!", "a".repeat(16_383)));
    let props_16k_ab = mk_props(format!("{}cZ", "ab".repeat(8_191)));

    let db16k_str = gen_debruijn_b2_14(260);
    let props_db16k = mk_props(db16k_str.clone());
    let props_quit_16k = mk_props(format!("☃{}", &db16k_str[..16_381]));
    let props_1k_ks80 = mk_props(gen_xorshift_str('k', 0, 'k', 's', 80, 1_024, 's', 65, 'Z'));
    let props_1k_ab80 = mk_props(gen_xorshift_str('a', 0, 'a', 'b', 80, 1_024, 'b', 65, 'Z'));
    let props_1k_utf8_2b = mk_props(gen_xorshift_str('a', 90, 'a', 'é', 50, 1_023, 'é', 40, 'Z'));
    let props_1k_utf8_gr = mk_props(gen_xorshift_str('a', 90, 'a', 'α', 50, 1_023, 'α', 40, 'Z'));
    let props_16k_utf8_2b = mk_props(gen_xorshift_str(
        'a', 0, 'a', 'é', 50, 16_384, 'é', 260, 'Z',
    ));
    let props_16k_ks50 = mk_props(gen_xorshift_str(
        'k', 0, 'k', 's', 50, 16_384, 's', 260, 'Z',
    ));
    let props_casei_br = mk_props(format!("{}{}", "é".repeat(256), "É".repeat(256)));
    let props_class_seq = mk_props(format!("{}{}.", "a".repeat(90), "é".repeat(466)));

    let oversized_only_patterns = vec!["(a+)+$".to_owned(), r"^([a-zA-Z]+)*$".to_owned()];

    let disallowed_patterns = vec![
        r"^((?=a)a+)+X$".to_owned(),
        "(a{1000}){1000}".to_owned(),
        format!("{}X", "(?=a+)".repeat(50)),
        format!("{}X", "(?<=a+)".repeat(10)),
        r"(?<=a+)(a+)+X$".to_owned(),
        format!("{}X", "(?=.*a)".repeat(10)),
        r"(?<=.*a)X".to_owned(),
        r"(?<=a+|b+)X".to_owned(),
        r"(?<!ba+)X".to_owned(),
        r"(?=a)(?:a{1,50}){1,50}X".to_owned(),
        r"(?=a)a{1,1000}a{1,1000}X".to_owned(),
        r"(?=a)(a+){1,500}X".to_owned(),
        r"(?=a)(a{1,100}){1,20}X".to_owned(),
        r"(?=a)(a{1,40}){1,40}Z".to_owned(),
        format!("(?=a){}X", "(?:a+)".repeat(650)),
        format!("(?=a){}X", "(?:a|b)+".repeat(500)),
        r"^(a|a\K)+[ab]*a[ab]{400}Z".to_owned(),
        format!(r"^(a|a\K)+[ab]*a{}Z", "[ab]".repeat(400)),
        r"(a+)(a+)\1[ab]*a[ab]{200}Z".to_owned(),
        r"(a|\R)+[ab]*a[ab]{400}Z".to_owned(),
        r"(a|a\Z)+[ab]*a[ab]{400}Z".to_owned(),
        r"a{8000}X".to_owned(),
        r"a{1,3000}X".to_owned(),
        r"(a{1,50}){1,50}Z".to_owned(),
        r"[ab]*a[ab]{2500}Z".to_owned(),
        format!("{}a{{1500}}X", "a?".repeat(1_500)),
        format!("{}X", "a?a".repeat(1_300)),
        r"(?=(?:a{1,1000}){0})X".to_owned(),
        "(?i:\\w)".repeat(500),
    ];

    for pat in &oversized_only_patterns {
        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            let f = PropertyFilter {
                key: "s".into(),
                value: Some(json!(pat)),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            let start = Instant::now();
            let matched = match_property_filter(&f, &props_over, now);
            let elapsed = start.elapsed();
            assert!(
                elapsed.as_millis() < 50,
                "pathological pattern {pat:?} ({op:?}) took {elapsed:?}"
            );
            assert!(
                !matched,
                "oversized haystack pattern {pat:?} must return false for {op:?}"
            );
        }
    }

    for props in [
        &props_over,
        &props_1k_a,
        &props_1k_ab,
        &props_16k_a,
        &props_16k_ab,
    ] {
        for pat in &disallowed_patterns {
            for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
                let f = PropertyFilter {
                    key: "s".into(),
                    value: Some(json!(pat)),
                    operator: op,
                    filter_type: PropertyFilterType::Person,
                    negation: false,
                    group_type_index: None,
                };
                let start = Instant::now();
                let matched = match_property_filter(&f, props, now);
                let elapsed = start.elapsed();
                assert!(
                    elapsed.as_millis() < 50,
                    "pathological pattern {pat:?} ({op:?}) took {elapsed:?}"
                );
                assert!(
                    !matched,
                    "disallowed ReDoS pattern {pat:?} must fail closed for {op:?}"
                );
            }
        }
    }

    // Iter 4 & Iter 5 targeted De Bruijn, Unicode/case-fold delegate, Quit-bypass & VM bombs
    let targeted_attacks: Vec<(&str, &str, &PropertyMap)> = vec![
        (
            "CX1",
            r"(?!X)(?i:[ks]*k[ks]{0,32}[ks]{0,24}Z)",
            &props_1k_ks80,
        ),
        (
            "CX2",
            "(?!X)(?i:[ks\u{03c3}]*k[ks\u{03c3}]{0,32}[ks\u{03c3}]{0,24}Z)",
            &props_1k_ks80,
        ),
        (
            "CX3",
            r"(?=k)(?i:[ks]*k[ks]{0,32}[ks]{0,25}Z)",
            &props_1k_ks80,
        ),
        ("CX4", r"(?!X)[ab]*a[ab]{0,32}[ab]{0,24}Z", &props_1k_ab80),
        ("CX5", r"([ab]{0,125})+a([ab]{0,124})+Z", &props_db16k),
        ("CX6_C12", r"[ab]*a[ab]{1,128}[ab]{1,123}Z", &props_db16k),
        ("CX7", r"[ab]*a[ab]{128}[ab]{123}Z", &props_db16k),
        ("CX8", r"(?i:[ks]*k[ks]{1,60}[ks]{1,60}Z)", &props_16k_ks50),
        (
            "C1",
            "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{1,24}Z",
            &props_1k_utf8_2b,
        ),
        (
            "C2",
            "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{25}Z",
            &props_1k_utf8_2b,
        ),
        (
            "C3",
            "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{03ff}]*a[a-z\u{00c0}-\u{03ff}]{19}Z",
            &props_1k_utf8_2b,
        ),
        (
            "C4",
            r"^(a+?)(a+?)\1[ab\p{Greek}]*a[ab\p{Greek}]{13}Z",
            &props_1k_utf8_gr,
        ),
        (
            "C5",
            "(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{24}Z",
            &props_1k_utf8_2b,
        ),
        ("C7", r"[ab]*a([ab]{1,16}){1,15}Z", &props_db16k),
        ("C8", r"[ab]*a([ab]{0,16}){1,15}Z", &props_db16k),
        ("C9", r"[ab]*a([ab]{1,125}){1,2}Z", &props_db16k),
        (
            "C10",
            "[\u{0000}-\u{07ff}]*a([\u{0000}-\u{07ff}]{1,16}){1,15}Z",
            &props_16k_utf8_2b,
        ),
        ("C11", r"[ab]*a[ab]{125}[ab]{125}Z", &props_db16k),
        (
            "C13",
            r"[ab]*a[ab]{63}[ab]{63}[ab]{63}[ab]{62}Z",
            &props_db16k,
        ),
        ("C14", r"[ab]*a[ab]{128}Z", &props_db16k),
        ("E3_R2", r"\b[ab]*a[ab]{1,128}[ab]{1,123}Z", &props_quit_16k),
        ("NEW3_CaseiBR", r"(?i)^(.+?)(.+?)\1\1\1\1Z", &props_casei_br),
        (
            "NEW4_ClassSeq",
            r"^(a+?)(a+?)\1(é)?(é)?(é)?(é)?\w+Z",
            &props_class_seq,
        ),
        (
            "NEW5_AtomicRep",
            r"^(a+?)(a+?)\1(?>(\w+)(?=.))Z",
            &props_class_seq,
        ),
        (
            "NEW6a_VarLB",
            r"(?<=(?i:[ks]{0,16}k[ks]{0,16}))Z",
            &props_1k_ks80,
        ),
        (
            "NEW6b_HardVarLB",
            r"(?<=\b(?i:[ks]{0,16}k[ks]{0,16}))Z",
            &props_1k_ks80,
        ),
        (
            "BEX1_BX2",
            r"(?(1)x|)((?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))",
            &props_1k_ks80,
        ),
        (
            "BX1_BEX9",
            r"(?(1)x|)([ab]*a[ab]{0,32}[ab]{0,24}Z)",
            &props_1k_ab80,
        ),
        (
            "BX12",
            "(?(1)x|)((?i:[ks\u{03c3}]*k[ks\u{03c3}]{0,32}[ks\u{03c3}]{0,24}Z))",
            &props_1k_ks80,
        ),
        (
            "BX14",
            r"(?(<g>)x|)(?<g>(?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))",
            &props_1k_ks80,
        ),
        (
            "BEX_C1",
            "(?(1)W|)((?i:[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{1,24}Z))",
            &props_1k_ab80,
        ),
        ("1x_casei_pAny", r"(?i:\p{Any})", &props_1k_a),
        ("1x_casei_range_all", r"(?i:[\x00-\u{10ffff}])", &props_1k_a),
        (
            "FCAP_tuned_10",
            r"^(a+?)(a+?)\1([ab]*a[ab]{1,10})([ab]*a[ab]{1,10})Z",
            &props_1k_ab80,
        ),
    ];

    for (id, pat, props) in targeted_attacks {
        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            let f = PropertyFilter {
                key: "s".into(),
                value: Some(json!(pat)),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            let start = Instant::now();
            let matched = match_property_filter(&f, props, now);
            let elapsed = start.elapsed();
            assert!(
                elapsed.as_millis() < 50,
                "targeted attack {id} ({op:?}) took {elapsed:?} (>= 50ms)"
            );
            assert!(!matched, "targeted attack {id} must fail closed for {op:?}");
        }
    }

    // Dynamic Pre-HIR compile bombs (linear, fancy hard-delegate, 6x lookbehind,
    // interior-gap bridge merging, nested-bracket re-unfolding, BackwardsDelegate multi-parse, and missing property)
    let props_missing = PropertyMap::new();
    let props_1_a = mk_props("a".to_owned());
    let props_1k_only_a = mk_props("a".repeat(1_024));
    let push_chunked_range = |out: &mut String, start: u32, end: u32| {
        let mut cur = start;
        while cur <= end {
            let hi = cur.saturating_add(4_096).min(end);
            out.push(char::from_u32(cur).expect("valid start char"));
            out.push('-');
            out.push(char::from_u32(hi).expect("valid end char"));
            cur = hi + 1;
        }
    };
    let all4 = {
        let mut s = String::new();
        s.push('\u{2D2D}');
        push_chunked_range(&mut s, 0x2D2E, 0xA63F);
        s.push('\u{ABBF}');
        push_chunked_range(&mut s, 0xABC0, 0xD7FF);
        push_chunked_range(&mut s, 0xE000, 0xFB04);
        s.push('\u{FB05}');
        s.push('\u{118DF}');
        push_chunked_range(&mut s, 0x118E0, 0x16E3F);
        s.push('\u{16E7F}');
        push_chunked_range(&mut s, 0x16E80, 0x1E8FF);
        s
    };
    let fancy_gaps = {
        let mut s = String::new();
        s.push('\u{2D2D}');
        push_chunked_range(&mut s, 0x2D2E, 0xA63F);
        s.push('\u{ABBF}');
        push_chunked_range(&mut s, 0xABC0, 0xD7FF);
        push_chunked_range(&mut s, 0xE000, 0xFB04);
        s.push('\u{FB05}');
        s.push('\u{16E7F}');
        push_chunked_range(&mut s, 0x16E80, 0x18E81);
        s
    };
    let f_han = {
        let mut s = String::new();
        s.push('\u{2D2D}');
        push_chunked_range(&mut s, 0x2D2E, 0x4E00);
        s.push_str(r"\p{Han}");
        push_chunked_range(&mut s, 0xA000, 0xA640);
        s.push('\u{ABBF}');
        push_chunked_range(&mut s, 0xABC0, 0xD7FF);
        push_chunked_range(&mut s, 0xE000, 0xFB04);
        s.push('\u{FB05}');
        s.push('\u{118DF}');
        push_chunked_range(&mut s, 0x118E0, 0x158E3);
        s
    };
    let cls8 = {
        let mut s = String::new();
        for (lo, hi) in [
            (0x0041u32, 0x103bu32),
            (0x103d, 0x2037),
            (0x2d2d, 0x3d27),
            (0x9646, 0xa640),
            (0xabbf, 0xbbb9),
            (0xeb0b, 0xfb05),
            (0x118df, 0x128d9),
            (0x15e46, 0x16e40),
        ] {
            s.push(char::from_u32(lo).expect("valid lo"));
            s.push('-');
            s.push(char::from_u32(hi).expect("valid hi"));
        }
        s
    };
    let lin_all4_nest3 = format!("(?i:[a[a[a[{all4}]]]])");
    let fancy_lb_cap_gaps_nest1 = format!("(?<=((?i:[a[{fancy_gaps}]])?))");
    let d17 = format!("(?<=((?i:[{cls8}]){{1,8}}))(?<=([a-z\u{00c0}-\u{024f}]{{1,20}}))Z");
    let dynamic_compile_bombs: Vec<(&str, String, &PropertyMap)> = vec![
        ("A1", format!("(?i:[{}])", r"\pL".repeat(340)), &props_1k_a),
        (
            "A1b_missing",
            format!("(?i:[{}])", r"\pL".repeat(340)),
            &props_missing,
        ),
        (
            "H_F1",
            format!("(?<=\\b((?i:[{}--\\w])?))", r"[\w]".repeat(122)),
            &props_1k_a,
        ),
        (
            "H_F1_missing",
            format!("(?<=\\b((?i:[{}--\\w])?))", r"[\w]".repeat(122)),
            &props_missing,
        ),
        (
            "H_L1",
            format!("(?i:[{}])", r"[\w]".repeat(255)),
            &props_1k_a,
        ),
        (
            "H_L2",
            format!("(?i:[{}--\\w])", r"[\w]".repeat(254)),
            &props_1k_a,
        ),
        (
            "LIN_D_symdiff_55_missing",
            format!("(?i:[{}\\x21])", r"\D~~".repeat(55)),
            &props_missing,
        ),
        (
            "E4_cancel_any_48",
            (0u8..48)
                .map(|i| format!("(?i:[\\p{{Any}}--\\p{{Any}}\\x{:02x}])", 0x21 + i))
                .collect(),
            &props_1k_a,
        ),
        (
            "FCOMP3",
            format!("(?!X)(?i:[{}\\p{{Any}}])(?!Y)", r"\p{Any}~~".repeat(53)),
            &props_1k_a,
        ),
        // Iter 7 Reviewer 2 & Challenger 1 vectors
        ("LIN_ALL4_NEST3_1B", lin_all4_nest3.clone(), &props_1_a),
        ("LIN_ALL4_NEST3_NONE", lin_all4_nest3, &props_missing),
        ("LIN_ALL4_FLAT_1B", format!("(?i:[{all4}])"), &props_1_a),
        (
            "FANCY_LB_CAP_GAPS_NEST1_1B",
            fancy_lb_cap_gaps_nest1.clone(),
            &props_1_a,
        ),
        (
            "FANCY_LB_CAP_GAPS_NEST1_NONE",
            fancy_lb_cap_gaps_nest1,
            &props_missing,
        ),
        (
            "FANCY_LB_CAP_GAPS_FLAT_1B",
            format!("(?<=((?i:[{fancy_gaps}])?))"),
            &props_1_a,
        ),
        (
            "FANCY_LB_CAP_HAN_GAPS_1B",
            format!("(?<=((?i:[{f_han}])?))"),
            &props_1_a,
        ),
        (
            "FANCY_ALT_FALLTHROUGH_1B",
            format!("(?!X)(?:(?i:[a[{fancy_gaps}]])|b)"),
            &props_1_a,
        ),
        (
            "D30_a12",
            format!("(?<=((?i:[{cls8}])a{{0,12}}))Z"),
            &props_1k_only_a,
        ),
        (
            "D30_a8",
            format!("(?<=((?i:[{cls8}])a{{0,8}}))Z"),
            &props_1k_only_a,
        ),
        ("D17_1B", d17.clone(), &props_1_a),
        ("D17_None", d17, &props_missing),
        (
            "D13_rep8_1B",
            format!("(?<=((?i:[{cls8}]){{1,8}}))Z"),
            &props_1_a,
        ),
    ];
    let limit_ms: u128 = if cfg!(debug_assertions) { 50 } else { 10 };
    for (id, pat, props) in dynamic_compile_bombs {
        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            let f = PropertyFilter {
                key: "s".into(),
                value: Some(json!(pat)),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            let start = Instant::now();
            let matched = match_property_filter(&f, props, now);
            let elapsed = start.elapsed();
            assert!(
                elapsed.as_millis() < limit_ms,
                "compile bomb {id} ({op:?}) took {elapsed:?} (>= {limit_ms}ms)"
            );
            assert!(!matched, "compile bomb {id} must fail closed for {op:?}");
        }
    }
}

fn arb_linear_atom() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("a".to_owned()),
        Just("b".to_owned()),
        Just("мир".to_owned()),
        Just("☃".to_owned()),
        Just(r"\w".to_owned()),
        Just(r"\d".to_owned()),
        Just(r"\p{L}".to_owned()),
        Just("[a-z]".to_owned()),
        Just("(?i:ab)".to_owned()),
        Just("(?s:.)".to_owned()),
        Just(".".to_owned()),
        Just(r"\b".to_owned()),
        Just(r"\B".to_owned()),
    ]
}

fn arb_linear_term() -> impl Strategy<Value = String> {
    (
        arb_linear_atom(),
        prop_oneof![
            Just("".to_owned()),
            Just("?".to_owned()),
            Just("*".to_owned()),
            Just("+".to_owned()),
            Just("{1,3}".to_owned()),
            Just("{0,2}".to_owned()),
        ],
    )
        .prop_map(|(atom, quant)| {
            // Do not attach quantifiers directly to zero-width assertions
            if atom == r"\b" || atom == r"\B" {
                atom
            } else {
                format!("(?:{atom}){quant}")
            }
        })
}

fn arb_linear_pattern() -> impl Strategy<Value = String> {
    (
        prop_oneof![
            Just("".to_owned()),
            Just("^".to_owned()),
            Just("(?m)^".to_owned()),
        ],
        prop::collection::vec(arb_linear_term(), 1..=4),
        prop::option::of(prop::collection::vec(arb_linear_term(), 1..=2)),
        prop_oneof![
            Just("".to_owned()),
            Just("$".to_owned()),
            Just("(?m)$".to_owned()),
        ],
    )
        .prop_map(|(prefix, branch1, opt_branch2, suffix)| {
            let body = match opt_branch2 {
                Some(branch2) => format!("(?:{}|{})", branch1.concat(), branch2.concat()),
                None => branch1.concat(),
            };
            format!("{prefix}{body}{suffix}")
        })
}

fn arb_mixed_utf8_haystack() -> impl Strategy<Value = String> {
    prop::collection::vec(
        prop_oneof![
            Just("a"),
            Just("b"),
            Just("A"),
            Just("0"),
            Just("_"),
            Just("!"),
            Just(" "),
            Just("\n"),
            Just("\r\n"),
            Just("мир"),
            Just("é"),
            Just("α"),
            Just("日本語"),
            Just("☃"),
            Just("🚀"),
        ],
        0..=20,
    )
    .prop_map(|parts| parts.concat())
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    /// Differential oracle comparing our 3-layer bounded linear regex engine against
    /// `regex_automata::nfa::thompson::pikevm::PikeVM::is_match` across arbitrary generated
    /// linear regexes and mixed ASCII / multi-byte UTF-8 haystacks.
    #[test]
    fn prop_linear_regex_matches_pikevm_oracle(
        pattern in arb_linear_pattern(),
        haystack in arb_mixed_utf8_haystack(),
    ) {
        use regex_automata::nfa::thompson::pikevm::PikeVM;
        use std::time::Instant;

        let Ok(vm) = PikeVM::new(&pattern) else {
            return Ok(());
        };
        let mut cache = vm.create_cache();
        let expected = vm.is_match(&mut cache, &haystack);

        let now = Utc::now();
        let mut props = PropertyMap::new();
        props.insert("s".into(), json!(haystack));

        let f_re = PropertyFilter {
            key: "s".into(),
            value: Some(json!(pattern.clone())),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        let f_nre = PropertyFilter {
            operator: PropertyOperator::NotRegex,
            ..f_re.clone()
        };

        let start = Instant::now();
        let got_re = match_property_filter(&f_re, &props, now);
        let got_nre = match_property_filter(&f_nre, &props, now);
        let elapsed = start.elapsed();

        prop_assert!(
            elapsed.as_millis() < 50,
            "linear pattern {pattern:?} took {elapsed:?}"
        );
        prop_assert!(
            !(got_re && got_nre),
            "Regex and NotRegex must never both return true for {pattern:?}"
        );
        // Whenever our bounded engine did not fail closed `(false, false)`, it MUST agree 100%
        // with the PikeVM reference oracle.
        if got_re || got_nre {
            prop_assert_eq!(got_re, expected, "Regex disagreed with PikeVM for pat={:?}", pattern);
            prop_assert_eq!(got_nre, !expected, "NotRegex disagreed with PikeVM for pat={:?}", pattern);
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// Structured adversarial regex generator verifying that arbitrary combinations of
    /// lookarounds, backrefs, modifiers, word boundaries, Unicode classes, and chained/nested
    /// quantifiers ALWAYS finish `< 50 ms` on De Bruijn + UTF-8 worst-case haystacks and
    /// never return `(true, true)`.
    #[test]
    fn prop_adversarial_constructed_regexes_respect_50ms_budget(
        prefix in prop_oneof![
            Just(""),
            Just("^"),
            Just("(?!X)"),
            Just("(?=a)"),
            Just("(?<=a)"),
            Just(r"^(a+?)(a+?)\1"),
            Just("(?(1)W|)"),
        ],
        modifier in prop_oneof![Just(""), Just("(?i)"), Just("(?-i)")],
        wb in prop_oneof![Just(""), Just(r"\b")],
        cls in prop_oneof![
            Just("[ab]"),
            Just("[ks]"),
            Just("[a-z\u{00c0}-\u{024f}]"),
            Just(r"[ab\p{Greek}]"),
            Just(r"\w"),
            Just(r"\p{L}"),
        ],
        unbounded in prop_oneof![Just("*"), Just("+")],
        anchor_ch in prop_oneof![Just("a"), Just("k")],
        lo1 in 0usize..=4usize,
        hi1 in 1usize..=128usize,
        second_q in prop::option::of((0usize..=4usize, 1usize..=128usize)),
        nested in any::<bool>(),
    ) {
        use std::time::Instant;

        let hi1 = hi1.max(lo1);
        let q1 = format!("{cls}{{{lo1},{hi1}}}");
        let tail = match second_q {
            Some((lo2, hi2)) => {
                let hi2 = hi2.max(lo2);
                if nested {
                    format!("({q1}){{{lo2},{hi2}}}Z")
                } else {
                    format!("{q1}{cls}{{{lo2},{hi2}}}Z")
                }
            }
            None => format!("{q1}Z"),
        };
        let pattern = format!("{prefix}{modifier}{wb}{cls}{unbounded}{anchor_ch}{tail}");

        let hay = if prefix.contains("(?") || prefix.contains("\\1") {
            gen_xorshift_str('a', 90, 'a', 'é', 50, 1_023, 'é', 40, 'Z')
        } else {
            format!("☃{}", &gen_debruijn_b2_14(260)[..16_381])
        };

        let now = Utc::now();
        let mut props = PropertyMap::new();
        props.insert("s".into(), json!(hay));

        let f_re = PropertyFilter {
            key: "s".into(),
            value: Some(json!(pattern.clone())),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        let f_nre = PropertyFilter {
            operator: PropertyOperator::NotRegex,
            ..f_re.clone()
        };

        let t0 = Instant::now();
        let r = match_property_filter(&f_re, &props, now);
        let e1 = t0.elapsed();
        let t1 = Instant::now();
        let nr = match_property_filter(&f_nre, &props, now);
        let e2 = t1.elapsed();

        prop_assert!(e1.as_millis() < 50, "adversarial Regex {pattern:?} took {e1:?}");
        prop_assert!(e2.as_millis() < 50, "adversarial NotRegex {pattern:?} took {e2:?}");
        prop_assert!(!(r && nr), "adversarial pattern {pattern:?} returned (true, true)");
    }

    /// Differential oracle for safe fancy patterns on short ASCII/UTF-8 haystacks (`<= 48 B`),
    /// asserting 100% agreement with `fancy_regex::Regex` whenever our bounded engine does not
    /// fail closed, and `< 50 ms` execution always.
    #[test]
    fn prop_fancy_regex_differential_oracle_on_short_haystacks(
        pattern in prop_oneof![
            Just(r"^(?!admin).*$".to_owned()),
            Just(r"(?<=v)\d+".to_owned()),
            Just(r"(?<=a{1,5})b".to_owned()),
            Just(r"(?<!a)b".to_owned()),
            Just(r"a(?=b)".to_owned()),
            Just(r"a(?!b)".to_owned()),
            Just(r"^(\w+)-\1$".to_owned()),
            Just(r"(?i)^(\w+)-\1$".to_owned()),
            Just(r"\b(\w+)\s+\1\b".to_owned()),
            Just(r"^(?!foo|bar)[a-z0-9_]{1,12}$".to_owned()),
            Just(r"(?<=мир)\d{1,3}".to_owned()),
        ],
        haystack in prop_oneof![
            Just("alice".to_owned()),
            Just("admin_1".to_owned()),
            Just("v42".to_owned()),
            Just("xxxv99".to_owned()),
            Just("aaab".to_owned()),
            Just("cb".to_owned()),
            Just("ab".to_owned()),
            Just("ac".to_owned()),
            Just("foo-foo".to_owned()),
            Just("foo-bar".to_owned()),
            Just("мир-мир".to_owned()),
            Just("Привет-ПРИВЕТ".to_owned()),
            Just("is is".to_owned()),
            Just("мир123".to_owned()),
            "[a-z0-9_ -]{0,24}",
        ],
    ) {
        use std::time::Instant;

        let oracle = fancy_regex::RegexBuilder::new(&pattern)
            .backtrack_limit(10_000)
            .build()
            .expect("oracle compile");
        let Ok(expected) = oracle.is_match(&haystack) else {
            return Ok(());
        };

        let now = Utc::now();
        let mut props = PropertyMap::new();
        props.insert("s".into(), json!(haystack));

        let f_re = PropertyFilter {
            key: "s".into(),
            value: Some(json!(pattern.clone())),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        let f_nre = PropertyFilter {
            operator: PropertyOperator::NotRegex,
            ..f_re.clone()
        };

        let t0 = Instant::now();
        let r = match_property_filter(&f_re, &props, now);
        let nr = match_property_filter(&f_nre, &props, now);
        let elapsed = t0.elapsed();

        prop_assert!(elapsed.as_millis() < 50, "fancy pattern {pattern:?} took {elapsed:?}");
        prop_assert!(!(r && nr));
        prop_assert_eq!(r, expected, "Regex mismatch vs fancy-regex oracle for {:?}", pattern);
        prop_assert_eq!(nr, !expected, "NotRegex mismatch vs fancy-regex oracle for {:?}", pattern);
    }
}

proptest! {
    #[test]
    fn prop_valid_lookarounds_and_oversized_haystacks_behave_safely(
        prefix in "[a-z]{0,12}",
        digits in "[0-9]{1,8}",
        is_admin in any::<bool>(),
        extra_bytes in 1usize..=512usize,
    ) {
        let now = Utc::now();
        let subject = if is_admin {
            format!("admin_{prefix}")
        } else {
            format!("usr_{prefix}")
        };
        let mut props = PropertyMap::new();
        props.insert("user".into(), json!(subject));
        props.insert("ver".into(), json!(format!("{prefix}v{digits}")));
        props.insert("huge".into(), json!("a".repeat(ratata_core::flags::MAX_FANCY_HAYSTACK_LEN + extra_bytes)));

        let f_not_admin = PropertyFilter {
            key: "user".into(),
            value: Some(json!(r"^(?!admin).*$")),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        prop_assert_eq!(match_property_filter(&f_not_admin, &props, now), !is_admin);

        let f_ver = PropertyFilter {
            key: "ver".into(),
            value: Some(json!(r"(?<=v)\d+")),
            operator: PropertyOperator::Regex,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        prop_assert!(match_property_filter(&f_ver, &props, now));

        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            let f_huge = PropertyFilter {
                key: "huge".into(),
                value: Some(json!(r"^(?!admin).*$")),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            prop_assert!(!match_property_filter(&f_huge, &props, now));
        }
    }
}
