//! Independent Pure-Rust Brute-Force `proptest` Reference Oracle #4:
//! Cohort Retention (`Day` / `Week` / `Month` × `FirstTime` / `Recurring` × `Fixed` / `Rolling`)
//! with Pre-`from` History Exclusion, AND Dynamic/Static Cohorts (`PersonProperty`,
//! `PerformedEvent`, `DidNotPerformEvent`, `InCohort`, `And`/`Or`) Before & After Person Merges.
//!
//! ZERO production analytics or cohort evaluation code is invoked inside the oracle.

use chrono::{DateTime, Datelike, Duration, NaiveDate, Utc};
use proptest::prelude::*;
use ratata_core::{
    IngestBatch, IngestEvent, PersonId, PropertyFilter, PropertyFilterType, PropertyMap,
    PropertyOperator,
};
use ratata_storage::{
    CohortDefinition, CohortLogic, CohortRule, CountOp, CreateCohortInput, CreateProjectInput,
    DateRange, RetentionQuery, RetentionType, RetentionWindowType, Storage, StorageConfig,
    TimeInterval,
};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use tempfile::TempDir;
use uuid::Uuid;

const MILLIS_PER_DAY: i64 = 86_400_000;
const RET_EVENTS: &[&str] = &["signup", "active", "purchase"];
const PLANS: &[&str] = &["free", "pro"];

#[derive(Debug, Clone)]
struct GenRetEvent {
    user_idx: usize,
    ev_idx: usize,
    day_offset: i64, // -10..=35 relative to `from_day` (negative tests FirstTime pre-from exclusion!)
    hour_offset: i64,
    plan_idx: usize,
}

fn arb_ret_event() -> impl Strategy<Value = GenRetEvent> {
    (
        0usize..14,
        0usize..RET_EVENTS.len(),
        -8i64..=32,
        0i64..24,
        0usize..PLANS.len(),
    )
        .prop_map(
            |(user_idx, ev_idx, day_offset, hour_offset, plan_idx)| GenRetEvent {
                user_idx,
                ev_idx,
                day_offset,
                hour_offset,
                plan_idx,
            },
        )
}

fn oracle_bucket(period: TimeInterval, ts_ms: i64) -> i64 {
    let dt = DateTime::from_timestamp_millis(ts_ms).unwrap();
    let d = dt.date_naive();
    match period {
        TimeInterval::Day => ts_ms.div_euclid(MILLIS_PER_DAY),
        TimeInterval::Week => {
            let mon = d - Duration::days(i64::from(d.weekday().num_days_from_monday()));
            let epoch_mon = NaiveDate::from_ymd_opt(1970, 1, 5).unwrap();
            (mon - epoch_mon).num_days().div_euclid(7)
        }
        TimeInterval::Month => i64::from(d.year()) * 12 + i64::from(d.month() - 1),
    }
}

fn oracle_bucket_label(period: TimeInterval, b: i64) -> String {
    match period {
        TimeInterval::Day => DateTime::from_timestamp_millis(b * MILLIS_PER_DAY)
            .unwrap()
            .format("%Y-%m-%d")
            .to_string(),
        TimeInterval::Week => {
            let epoch_mon = NaiveDate::from_ymd_opt(1970, 1, 5).unwrap();
            (epoch_mon + Duration::days(b * 7))
                .format("%Y-%m-%d")
                .to_string()
        }
        TimeInterval::Month => {
            let y = b.div_euclid(12);
            let m = b.rem_euclid(12) + 1;
            format!("{y:04}-{m:02}")
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn oracle_retention(
    events: &[(usize, String, i64)],
    target_ev: &str,
    return_ev: &str,
    from_ms: i64,
    to_ms: i64,
    period: TimeInterval,
    periods_count: usize,
    ret_type: RetentionType,
    win_type: RetentionWindowType,
) -> Vec<(String, u64, Vec<u64>)> {
    let start_b = oracle_bucket(period, from_ms);
    let end_b = oracle_bucket(period, to_ms);
    let cohort_buckets: Vec<i64> = (start_b..=end_b).collect();

    // Prior history strictly before from_ms
    let prior: HashSet<usize> = events
        .iter()
        .filter(|(_, ev, ts)| ev == target_ev && *ts < from_ms)
        .map(|(u, _, _)| *u)
        .collect();

    // Map cohort bucket -> (user -> min_anchor_ts_ms)
    let mut cohorts: HashMap<i64, HashMap<usize, i64>> = HashMap::new();
    match ret_type {
        RetentionType::FirstTime => {
            let mut first: HashMap<usize, i64> = HashMap::new();
            for &(u, ref ev, ts) in events {
                if ev == target_ev && ts >= from_ms && ts <= to_ms && !prior.contains(&u) {
                    first
                        .entry(u)
                        .and_modify(|m| *m = (*m).min(ts))
                        .or_insert(ts);
                }
            }
            for (u, min_ts) in first {
                let b = oracle_bucket(period, min_ts);
                cohorts.entry(b).or_default().insert(u, min_ts);
            }
        }
        RetentionType::Recurring => {
            for &(u, ref ev, ts) in events {
                if ev == target_ev && ts >= from_ms && ts <= to_ms {
                    let b = oracle_bucket(period, ts);
                    cohorts
                        .entry(b)
                        .or_default()
                        .entry(u)
                        .and_modify(|m| *m = (*m).min(ts))
                        .or_insert(ts);
                }
            }
        }
    }

    // Returning events per user:
    // - Fixed retention only inspects up to `last_cohort_bucket + periods_count - 1`.
    // - Rolling retention is standard unbounded on-or-after (any ts >= from_ms), independent of range.to_ms!
    let max_ret_b = end_b + (periods_count as i64 - 1);
    let mut returns: HashMap<usize, Vec<(i64, i64)>> = HashMap::new();
    for &(u, ref ev, ts) in events {
        if ev == return_ev && ts >= from_ms {
            let rb = oracle_bucket(period, ts);
            if win_type == RetentionWindowType::Rolling || rb <= max_ret_b {
                returns.entry(u).or_default().push((rb, ts));
            }
        }
    }

    let mut out = Vec::new();
    for &c in &cohort_buckets {
        let members = cohorts.get(&c);
        let size = members.map_or(0, HashMap::len) as u64;
        let mut counts = vec![0u64; periods_count];
        counts[0] = size;

        if let Some(mmap) = members {
            for (&u, &anchor_ts) in mmap {
                let Some(ret_list) = returns.get(&u) else {
                    continue;
                };
                for (k, count_slot) in counts.iter_mut().enumerate().take(periods_count).skip(1) {
                    let target_b = c + k as i64;
                    let retained = match win_type {
                        RetentionWindowType::Fixed => ret_list
                            .iter()
                            .any(|&(rb, rts)| rb == target_b && rts >= anchor_ts),
                        RetentionWindowType::Rolling => ret_list
                            .iter()
                            .any(|&(rb, rts)| rb >= target_b && rts >= anchor_ts),
                    };
                    if retained {
                        *count_slot += 1;
                    }
                }
            }
        }
        out.push((oracle_bucket_label(period, c), size, counts));
    }
    out
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn retention_and_cohorts_match_independent_brute_force_oracle(
        gen_events in prop::collection::vec(arb_ret_event(), 30..=110),
        period_idx in 0u8..3,
        ret_type_flag in any::<bool>(),
        same_return_ev in any::<bool>(),
        periods_count in 2usize..=7,
        logic_and in any::<bool>(),
        do_merge in any::<bool>(),
    ) {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let from_dt = DateTime::parse_from_rfc3339("2026-11-10T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let to_dt = from_dt + Duration::days(18);
        let now = from_dt + Duration::days(35);

        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Retention & Cohorts Oracle".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: Some(90),
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        let mut oracle_events: Vec<(usize, String, i64)> = Vec::new();
        let mut user_plan: HashMap<usize, String> = HashMap::new();
        let mut batch_events = Vec::new();

        for (seq, g) in gen_events.iter().enumerate() {
            let ts = from_dt + Duration::days(g.day_offset) + Duration::hours(g.hour_offset);
            let ev_name = RET_EVENTS[g.ev_idx].to_owned();
            let plan = PLANS[g.plan_idx].to_owned();
            let mut set = PropertyMap::new();
            set.insert("plan".into(), json!(plan.clone()));
            user_plan.insert(g.user_idx, plan);
            oracle_events.push((g.user_idx, ev_name.clone(), ts.timestamp_millis()));

            batch_events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: ev_name,
                distinct_id: format!("u_{}", g.user_idx),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq as u64),
                properties: PropertyMap::new(),
                set: Some(set),
                set_once: None,
            });
        }

        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: batch_events,
                },
                now,
            )
            .unwrap();

        let period = match period_idx {
            0 => TimeInterval::Day,
            1 => TimeInterval::Week,
            _ => TimeInterval::Month,
        };
        let ret_type = if ret_type_flag {
            RetentionType::FirstTime
        } else {
            RetentionType::Recurring
        };
        let target_ev = "signup";
        let return_ev = if same_return_ev { "signup" } else { "active" };
        let range = DateRange::new(from_dt.timestamp_millis(), to_dt.timestamp_millis()).unwrap();

        // 1. Compare BOTH Fixed and Rolling retention matrices cell-by-cell against brute-force oracle!
        let actual_fixed = storage
            .query_retention(
                proj.id,
                &RetentionQuery {
                    target_event: target_ev.to_owned(),
                    returning_event: Some(return_ev.to_owned()),
                    range,
                    period,
                    periods_count,
                    retention_type: ret_type,
                    window_type: RetentionWindowType::Fixed,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        let actual_rolling = storage
            .query_retention(
                proj.id,
                &RetentionQuery {
                    target_event: target_ev.to_owned(),
                    returning_event: Some(return_ev.to_owned()),
                    range,
                    period,
                    periods_count,
                    retention_type: ret_type,
                    window_type: RetentionWindowType::Rolling,
                    filters: vec![],
                },
                now,
            )
            .unwrap();

        let exp_fixed = oracle_retention(
            &oracle_events,
            target_ev,
            return_ev,
            range.from_ms,
            range.to_ms,
            period,
            periods_count,
            ret_type,
            RetentionWindowType::Fixed,
        );
        let exp_rolling = oracle_retention(
            &oracle_events,
            target_ev,
            return_ev,
            range.from_ms,
            range.to_ms,
            period,
            periods_count,
            ret_type,
            RetentionWindowType::Rolling,
        );

        prop_assert_eq!(actual_fixed.cohorts.len(), exp_fixed.len());
        prop_assert_eq!(actual_rolling.cohorts.len(), exp_rolling.len());

        for i in 0..exp_fixed.len() {
            let af = &actual_fixed.cohorts[i];
            let ar = &actual_rolling.cohorts[i];
            prop_assert_eq!(&af.date, &exp_fixed[i].0);
            prop_assert_eq!(af.size, exp_fixed[i].1);
            prop_assert_eq!(&af.counts, &exp_fixed[i].2);
            prop_assert_eq!(af.counts[0], af.size);

            prop_assert_eq!(&ar.date, &exp_rolling[i].0);
            prop_assert_eq!(ar.size, exp_rolling[i].1);
            prop_assert_eq!(&ar.counts, &exp_rolling[i].2);
            prop_assert_eq!(ar.counts[0], ar.size);

            // Rolling monotonicity AND rolling >= fixed at every cell!
            for k in 0..periods_count {
                prop_assert!(ar.counts[k] >= af.counts[k]);
                if k + 1 < periods_count {
                    prop_assert!(ar.counts[k] >= ar.counts[k + 1]);
                }
                let exp_pct = if af.size == 0 {
                    0.0
                } else {
                    (af.counts[k] as f64 / af.size as f64) * 100.0
                };
                prop_assert!((af.percentages[k] - exp_pct).abs() < 1e-9);
            }
        }

        // 1b. Horizon-independence law for Rolling retention: Cohort 0's rolling counts MUST be
        //     identical even when shrinking `range.to_ms` to the end of Cohort 0's single bucket!
        let single_bucket_to_ms = ratata_storage::bucket_end_ms(
            period,
            ratata_storage::bucket_for_ts(period, range.from_ms),
        )
        .min(range.to_ms);
        let narrow_rolling = storage
            .query_retention(
                proj.id,
                &RetentionQuery {
                    target_event: target_ev.to_owned(),
                    returning_event: Some(return_ev.to_owned()),
                    range: DateRange::new(range.from_ms, single_bucket_to_ms).unwrap(),
                    period,
                    periods_count,
                    retention_type: ret_type,
                    window_type: RetentionWindowType::Rolling,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        prop_assert_eq!(narrow_rolling.cohorts[0].size, actual_rolling.cohorts[0].size);
        prop_assert_eq!(&narrow_rolling.cohorts[0].counts, &actual_rolling.cohorts[0].counts);

        // 2. Dynamic & Static Cohorts exact set equality (and post-merge membership preservation!)
        let user_to_pid: BTreeMap<usize, PersonId> = storage
            .with_reader(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT distinct_id, person_id FROM person_distinct_ids WHERE project_id = ?1",
                )?;
                let mut map = BTreeMap::new();
                let mut rows = stmt.query([proj.id])?;
                while let Some(r) = rows.next()? {
                    let did: String = r.get(0)?;
                    let pid: PersonId = r.get(1)?;
                    if let Some(idx_s) = did.strip_prefix("u_") {
                        if let Ok(u) = idx_s.parse::<usize>() {
                            map.insert(u, pid);
                        }
                    }
                }
                Ok(map)
            })
            .unwrap();

        // Static cohort of even users who exist
        let static_users: Vec<usize> = user_to_pid.keys().copied().filter(|u| u % 2 == 0).collect();
        let static_pids: Vec<PersonId> = static_users.iter().map(|u| user_to_pid[u]).collect();
        let static_cohort = storage
            .create_cohort(
                proj.id,
                &CreateCohortInput {
                    name: "Even Static".to_owned(),
                    description: None,
                    is_static: true,
                    definition: CohortDefinition::default(),
                    static_person_ids: static_pids.clone(),
                },
                now,
            )
            .unwrap();
        let mut exp_static_set: HashSet<PersonId> = static_pids.into_iter().collect();
        let act_static: HashSet<PersonId> = storage
            .list_cohort_member_ids(proj.id, static_cohort.id)
            .unwrap()
            .into_iter()
            .collect();
        prop_assert_eq!(&act_static, &exp_static_set);
        prop_assert_eq!(static_cohort.member_count as usize, exp_static_set.len());

        // Dynamic cohort combining PersonProperty("plan" == "pro"), PerformedEvent("active" >= 1 in 30d),
        // DidNotPerformEvent("purchase" in 30d), and InCohort(static_cohort)
        let window_start_ms = now.timestamp_millis() - 30 * MILLIS_PER_DAY;
        let now_ms = now.timestamp_millis();

        let rule1_users: HashSet<usize> = user_to_pid
            .keys()
            .copied()
            .filter(|u| user_plan.get(u).is_some_and(|p| p == "pro"))
            .collect();
        let rule2_users: HashSet<usize> = oracle_events
            .iter()
            .filter(|(_, ev, ts)| ev == "active" && *ts >= window_start_ms && *ts <= now_ms)
            .map(|(u, _, _)| *u)
            .collect();
        let buyers_30d: HashSet<usize> = oracle_events
            .iter()
            .filter(|(_, ev, ts)| ev == "purchase" && *ts >= window_start_ms && *ts <= now_ms)
            .map(|(u, _, _)| *u)
            .collect();
        let rule3_users: HashSet<usize> = user_to_pid
            .keys()
            .copied()
            .filter(|u| !buyers_30d.contains(u))
            .collect();
        let rule4_users: HashSet<usize> = static_users.iter().copied().collect();

        let exp_dyn_users: HashSet<usize> = if logic_and {
            user_to_pid
                .keys()
                .copied()
                .filter(|u| {
                    rule1_users.contains(u)
                        && rule2_users.contains(u)
                        && rule3_users.contains(u)
                        && rule4_users.contains(u)
                })
                .collect()
        } else {
            user_to_pid
                .keys()
                .copied()
                .filter(|u| {
                    rule1_users.contains(u)
                        || rule2_users.contains(u)
                        || rule3_users.contains(u)
                        || rule4_users.contains(u)
                })
                .collect()
        };
        let exp_dyn_pids: HashSet<PersonId> =
            exp_dyn_users.iter().map(|u| user_to_pid[u]).collect();

        let dyn_cohort = storage
            .create_cohort(
                proj.id,
                &CreateCohortInput {
                    name: "Dynamic Combined".to_owned(),
                    description: None,
                    is_static: false,
                    definition: CohortDefinition {
                        logic: if logic_and {
                            CohortLogic::And
                        } else {
                            CohortLogic::Or
                        },
                        rules: vec![
                            CohortRule::PersonProperty {
                                filter: PropertyFilter {
                                    key: "plan".to_owned(),
                                    value: Some(json!("pro")),
                                    operator: PropertyOperator::Exact,
                                    filter_type: PropertyFilterType::Person,
                                    negation: false,
                                    group_type_index: None,
                                },
                            },
                            CohortRule::PerformedEvent {
                                event: "active".to_owned(),
                                count_op: CountOp::Gte,
                                count: 1,
                                window_days: 30,
                                filters: vec![],
                            },
                            CohortRule::DidNotPerformEvent {
                                event: "purchase".to_owned(),
                                window_days: 30,
                                filters: vec![],
                            },
                            CohortRule::InCohort {
                                cohort_id: static_cohort.id,
                                negated: false,
                            },
                        ],
                    },
                    static_person_ids: vec![],
                },
                now,
            )
            .unwrap();

        let act_dyn_pids: HashSet<PersonId> = storage
            .list_cohort_member_ids(proj.id, dyn_cohort.id)
            .unwrap()
            .into_iter()
            .collect();
        prop_assert_eq!(act_dyn_pids, exp_dyn_pids);
        prop_assert_eq!(dyn_cohort.member_count as usize, exp_dyn_users.len());

        // 3. Optional person merge: static cohort membership & member_count collapse cleanly!
        if do_merge {
            if let (Some(&p0), Some(&p2)) = (user_to_pid.get(&0), user_to_pid.get(&2)) {
                let mut id_props = PropertyMap::new();
                id_props.insert("$anon_distinct_id".into(), json!("u_2"));
                storage
                    .ingest_batch(
                        proj.id,
                        &IngestBatch {
                            api_key: None,
                            sent_at: None,
                            batch: vec![IngestEvent {
                                uuid: Some(Uuid::now_v7()),
                                event: "$identify".to_owned(),
                                distinct_id: "u_0".to_owned(),
                                timestamp: Some(now.to_rfc3339()),
                                offset: None,
                                sent_at: None,
                                seq: Some(9999),
                                properties: id_props,
                                set: None,
                                set_once: None,
                            }],
                        },
                        now,
                    )
                    .unwrap();

                exp_static_set.remove(&p2);
                exp_static_set.insert(p0);
                let post_merge_members: HashSet<PersonId> = storage
                    .list_cohort_member_ids(proj.id, static_cohort.id)
                    .unwrap()
                    .into_iter()
                    .collect();
                let post_merge_rec = storage.get_cohort(proj.id, static_cohort.id).unwrap().unwrap();
                prop_assert_eq!(&post_merge_members, &exp_static_set);
                prop_assert_eq!(post_merge_rec.member_count as usize, exp_static_set.len());
            }
        }
    }
}
