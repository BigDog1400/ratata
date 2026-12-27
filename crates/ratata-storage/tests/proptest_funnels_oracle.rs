//! Independent Pure-Rust Brute-Force `proptest` Reference Oracle #3:
//! Multi-Step Funnels (`Ordered`, `Strict`, `Unordered`), Exact `EventOrderKey(ts_ms, seq, uuid)`
//! Tie-Breaking on Identical `ts_ms`, Repeated Step Event Names, Optional Property Filters &
//! Breakdowns, Conversion Window, R-7 `avg`/`median`/`p90` Time-to-Convert, Monotonicity,
//! and Mode Dominance (`Strict <= Ordered <= Unordered`).
//!
//! ZERO production analytics code is invoked inside the brute-force oracle.

use chrono::{DateTime, Duration, Utc};
use proptest::prelude::*;
use ratata_core::{EventOrderKey, IngestBatch, IngestEvent, PropertyMap, PropertyOperator};
use ratata_storage::{
    AnalyticsFilterScope, AnalyticsPropertyFilter, BreakdownType, CreateProjectInput, DateRange,
    FunnelOrderType, FunnelQuery, FunnelStepSpec, Storage, StorageConfig,
};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use tempfile::TempDir;
use uuid::Uuid;

const STEP_EVENTS: &[&str] = &["ev_a", "ev_b", "ev_c", "ev_d", "noise"];
const TIERS: &[&str] = &["free", "pro"];
const CHANNELS: &[&str] = &["web", "mobile"];

#[derive(Debug, Clone)]
struct GenFunnelEvent {
    user_idx: usize,
    ev_idx: usize,
    ts_offset_secs: i64, // deliberately small range so identical ts_ms ties occur frequently!
    seq: u64,
    tier_idx: usize,
    channel_idx: usize,
}

fn arb_funnel_event() -> impl Strategy<Value = GenFunnelEvent> {
    (
        0usize..10,
        0usize..STEP_EVENTS.len(),
        0i64..=12, // tight timestamp domain forces frequent exact-ms ties!
        0u64..100,
        0usize..TIERS.len(),
        0usize..CHANNELS.len(),
    )
        .prop_map(
            |(user_idx, ev_idx, ts_offset_secs, seq, tier_idx, channel_idx)| GenFunnelEvent {
                user_idx,
                ev_idx,
                ts_offset_secs,
                seq,
                tier_idx,
                channel_idx,
            },
        )
}

#[derive(Debug, Clone)]
struct OracleEv {
    order: EventOrderKey,
    event: String,
    tier: String,
    channel: String,
}

fn oracle_r7(sorted: &[f64], p: f64) -> Option<f64> {
    let n = sorted.len();
    if n == 0 {
        return None;
    }
    if n == 1 {
        return Some(sorted[0]);
    }
    let pos = p * ((n - 1) as f64);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    Some(sorted[lo] + (pos - lo as f64) * (sorted[hi] - sorted[lo]))
}

fn matches_step(ev: &OracleEv, step_event: &str, filter_pro: bool) -> bool {
    ev.event == step_event && (!filter_pro || ev.tier == "pro")
}

/// Pure brute-force recursive search: finds ALL valid ordered chains ending at `end_idx` for depth `j`.
fn brute_force_ordered_chains(
    evs: &[OracleEv],
    steps: &[(String, bool)],
    window_ms: i64,
    j: usize,
    end_idx: usize,
    current_chain: &mut Vec<usize>,
    out_chains: &mut Vec<Vec<usize>>,
) {
    if !matches_step(&evs[end_idx], &steps[j].0, steps[j].1) {
        return;
    }
    if j == 0 {
        let mut chain = current_chain.clone();
        chain.push(end_idx);
        chain.reverse();
        if evs[*chain.last().unwrap()].order.ts_ms - evs[chain[0]].order.ts_ms <= window_ms {
            out_chains.push(chain);
        }
        return;
    }
    current_chain.push(end_idx);
    for prev in 0..end_idx {
        if evs[end_idx].order.ts_ms - evs[prev].order.ts_ms <= window_ms {
            brute_force_ordered_chains(
                evs,
                steps,
                window_ms,
                j - 1,
                prev,
                current_chain,
                out_chains,
            );
        }
    }
    current_chain.pop();
}

/// Independent brute-force ordered funnel evaluation for one actor.
fn oracle_eval_ordered(
    evs: &[OracleEv],
    steps: &[(String, bool)],
    window_ms: i64,
) -> (Vec<Option<f64>>, Option<String>) {
    let k = steps.len();
    // Filter to events matching >= 1 step (unrelated events ignored in Ordered mode)
    let cand: Vec<OracleEv> = evs
        .iter()
        .filter(|e| steps.iter().any(|(name, fp)| matches_step(e, name, *fp)))
        .cloned()
        .collect();

    let mut deltas = vec![None; k];
    let mut breakdown = None;
    for (idx, ev) in cand.iter().enumerate() {
        if matches_step(ev, &steps[0].0, steps[0].1) {
            deltas[0] = Some(0.0);
            breakdown = Some(ev.channel.clone());
            let _ = idx;
            break;
        }
    }

    for j in 1..k {
        for end_idx in 0..cand.len() {
            let mut chains = Vec::new();
            let mut buf = Vec::new();
            brute_force_ordered_chains(&cand, steps, window_ms, j, end_idx, &mut buf, &mut chains);
            if !chains.is_empty() {
                // Canonical chain ending at earliest `end_idx`: pick maximum t0_ms (and earliest intermediate for ties)
                let best_chain = chains
                    .into_iter()
                    .max_by(|a, b| {
                        let t0_a = cand[a[0]].order.ts_ms;
                        let t0_b = cand[b[0]].order.ts_ms;
                        t0_a.cmp(&t0_b).then_with(|| b[j - 1].cmp(&a[j - 1]))
                    })
                    .unwrap();
                let delta = (cand[best_chain[j]].order.ts_ms - cand[best_chain[j - 1]].order.ts_ms)
                    .max(0) as f64;
                deltas[j] = Some(delta);
                break;
            }
        }
    }

    (deltas, breakdown)
}

/// Independent brute-force strict funnel evaluation (contiguous slices of full timeline!).
fn oracle_eval_strict(
    evs: &[OracleEv],
    steps: &[(String, bool)],
    window_ms: i64,
) -> (Vec<Option<f64>>, Option<String>) {
    let k = steps.len();
    let mut deltas = vec![None; k];
    let mut breakdown = None;

    for end_idx in 0..evs.len() {
        for j in 0..k {
            if deltas[j].is_some() || end_idx < j {
                continue;
            }
            let start_idx = end_idx - j;
            if evs[end_idx].order.ts_ms - evs[start_idx].order.ts_ms > window_ms {
                continue;
            }
            let ok = (0..=j).all(|offset| {
                matches_step(&evs[start_idx + offset], &steps[offset].0, steps[offset].1)
            });
            if ok {
                if j == 0 {
                    deltas[0] = Some(0.0);
                    breakdown = Some(evs[end_idx].channel.clone());
                } else {
                    deltas[j] = Some(
                        (evs[end_idx].order.ts_ms - evs[end_idx - 1].order.ts_ms).max(0) as f64,
                    );
                }
            }
        }
    }

    (deltas, breakdown)
}

/// Brute-force backtracking check: can a subset of `window` events be assigned 1-to-1 to `target` distinct steps?
fn brute_force_can_cover(
    masks: &[u32],
    k: usize,
    step_idx: usize,
    used_events: &mut [bool],
    matched_so_far: usize,
    best_found: &mut usize,
) {
    if matched_so_far > *best_found {
        *best_found = matched_so_far;
    }
    if step_idx == k || matched_so_far + (k - step_idx) <= *best_found {
        return;
    }
    // Option A: match `step_idx` with an unused event
    for (ei, &m) in masks.iter().enumerate() {
        if !used_events[ei] && (m & (1u32 << step_idx)) != 0 {
            used_events[ei] = true;
            brute_force_can_cover(
                masks,
                k,
                step_idx + 1,
                used_events,
                matched_so_far + 1,
                best_found,
            );
            used_events[ei] = false;
        }
    }
    // Option B: skip `step_idx`
    brute_force_can_cover(
        masks,
        k,
        step_idx + 1,
        used_events,
        matched_so_far,
        best_found,
    );
}

/// Independent brute-force unordered funnel evaluation over all valid sliding windows.
fn oracle_eval_unordered(
    evs: &[OracleEv],
    steps: &[(String, bool)],
    window_ms: i64,
) -> (Vec<Option<f64>>, Option<String>) {
    let k = steps.len();
    let cand: Vec<(OracleEv, u32)> = evs
        .iter()
        .filter_map(|e| {
            let mut m = 0u32;
            for (s, (name, fp)) in steps.iter().enumerate() {
                if matches_step(e, name, *fp) {
                    m |= 1u32 << s;
                }
            }
            (m != 0).then(|| (e.clone(), m))
        })
        .collect();

    let mut deltas = vec![None; k];
    let breakdown = cand.first().map(|(e, _)| e.channel.clone());

    let mut left = 0usize;
    for right in 0..cand.len() {
        while left < right && cand[right].0.order.ts_ms - cand[left].0.order.ts_ms > window_ms {
            left += 1;
        }
        let masks: Vec<u32> = cand[left..=right].iter().map(|(_, m)| *m).collect();
        let mut used = vec![false; masks.len()];
        let mut max_matched = 0usize;
        brute_force_can_cover(&masks, k, 0, &mut used, 0, &mut max_matched);
        let span_ms = (cand[right].0.order.ts_ms - cand[left].0.order.ts_ms).max(0) as f64;
        for (d, slot) in deltas.iter_mut().enumerate().take(max_matched) {
            if slot.is_none() {
                *slot = Some(if d == 0 { 0.0 } else { span_ms });
            }
        }
    }

    (deltas, breakdown)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn funnel_engine_matches_independent_brute_force_oracle(
        events_gen in prop::collection::vec(arb_funnel_event(), 15..=70),
        step_indices in prop::collection::vec(0usize..4, 2..=4),
        filter_step0_pro in any::<bool>(),
        mode_idx in 0u8..3,
        window_secs in 1u64..=10,
        use_breakdown in any::<bool>(),
    ) {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let base_ts = DateTime::parse_from_rfc3339("2026-12-21T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let now = base_ts + Duration::hours(1);

        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Funnel Oracle".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        let mut oracle_by_user: HashMap<usize, Vec<OracleEv>> = HashMap::new();
        let mut batch_events = Vec::with_capacity(events_gen.len());

        for g in &events_gen {
            let uuid = Uuid::now_v7();
            let ts = base_ts + Duration::seconds(g.ts_offset_secs);
            let event_name = STEP_EVENTS[g.ev_idx].to_owned();
            let tier = TIERS[g.tier_idx].to_owned();
            let channel = CHANNELS[g.channel_idx].to_owned();

            let mut props = PropertyMap::new();
            props.insert("tier".into(), json!(tier.clone()));
            props.insert("channel".into(), json!(channel.clone()));

            oracle_by_user.entry(g.user_idx).or_default().push(OracleEv {
                order: EventOrderKey {
                    ts_ms: ts.timestamp_millis(),
                    seq: g.seq,
                    uuid,
                },
                event: event_name.clone(),
                tier,
                channel,
            });

            batch_events.push(IngestEvent {
                uuid: Some(uuid),
                event: event_name,
                distinct_id: format!("u_{}", g.user_idx),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(g.seq),
                properties: props,
                set: None,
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

        for evs in oracle_by_user.values_mut() {
            evs.sort_by_key(|e| e.order);
        }

        let order_type = match mode_idx {
            0 => FunnelOrderType::Ordered,
            1 => FunnelOrderType::Strict,
            _ => FunnelOrderType::Unordered,
        };
        let steps_meta: Vec<(String, bool)> = step_indices
            .iter()
            .enumerate()
            .map(|(i, &si)| (STEP_EVENTS[si].to_owned(), i == 0 && filter_step0_pro))
            .collect();

        let step_specs: Vec<FunnelStepSpec> = steps_meta
            .iter()
            .map(|(ev_name, fp)| FunnelStepSpec {
                event: ev_name.clone(),
                name: None,
                filters: if *fp {
                    vec![AnalyticsPropertyFilter {
                        key: "tier".to_owned(),
                        value: Some(json!("pro")),
                        operator: PropertyOperator::Exact,
                        scope: AnalyticsFilterScope::Event,
                        negation: false,
                        group_type_index: None,
                    }]
                } else {
                    vec![]
                },
            })
            .collect();

        let range = DateRange::new(
            base_ts.timestamp_millis(),
            (base_ts + Duration::seconds(20)).timestamp_millis(),
        )
        .unwrap();

        let query = FunnelQuery {
            steps: step_specs.clone(),
            range,
            order_type,
            window_seconds: window_secs,
            breakdown: use_breakdown.then(|| "channel".to_owned()),
            breakdown_type: BreakdownType::Event,
            breakdown_group_type_index: None,
            breakdown_limit: Some(10),
            aggregation_group_type_index: None,
            filters: vec![],
        };

        let actual = storage.query_funnel(proj.id, &query, now).unwrap();
        let window_ms = (window_secs * 1_000) as i64;
        let k = step_specs.len();

        // Run independent brute-force oracle
        let mut exp_counts = vec![0u64; k];
        let mut exp_deltas: Vec<Vec<f64>> = vec![Vec::new(); k];
        let mut exp_breakdowns: BTreeMap<String, Vec<u64>> = BTreeMap::new();

        for evs in oracle_by_user.values() {
            let (deltas, bd) = match order_type {
                FunnelOrderType::Ordered => oracle_eval_ordered(evs, &steps_meta, window_ms),
                FunnelOrderType::Strict => oracle_eval_strict(evs, &steps_meta, window_ms),
                FunnelOrderType::Unordered => oracle_eval_unordered(evs, &steps_meta, window_ms),
            };
            if deltas[0].is_some() {
                let b_entry = bd.map(|b| exp_breakdowns.entry(b).or_insert_with(|| vec![0u64; k]));
                if let Some(bc) = b_entry {
                    for j in 0..k {
                        if deltas[j].is_some() {
                            bc[j] += 1;
                        }
                    }
                }
                for j in 0..k {
                    if let Some(d) = deltas[j] {
                        exp_counts[j] += 1;
                        if j >= 1 {
                            exp_deltas[j].push(d);
                        }
                    }
                }
            }
        }

        // 1. 100% exact step counts AND R-7 avg/median/p90 time-to-convert!
        prop_assert_eq!(actual.steps.len(), k);
        for j in 0..k {
            prop_assert_eq!(
                actual.steps[j].count,
                exp_counts[j],
                "mode={:?} step={} mismatch",
                order_type,
                j
            );
            if j >= 1 {
                // Monotonicity law: count[j-1] >= count[j]
                prop_assert!(actual.steps[j - 1].count >= actual.steps[j].count);

                if exp_deltas[j].is_empty() {
                    prop_assert!(actual.steps[j].avg_time_to_convert_ms.is_none());
                    prop_assert!(actual.steps[j].median_time_to_convert_ms.is_none());
                    prop_assert!(actual.steps[j].p90_time_to_convert_ms.is_none());
                } else {
                    let mut sorted = exp_deltas[j].clone();
                    sorted.sort_by(f64::total_cmp);
                    let exp_avg = sorted.iter().sum::<f64>() / (sorted.len() as f64);
                    let exp_med = oracle_r7(&sorted, 0.50).unwrap();
                    let exp_p90 = oracle_r7(&sorted, 0.90).unwrap();

                    prop_assert!(
                        (actual.steps[j].avg_time_to_convert_ms.unwrap() - exp_avg).abs() < 1e-9
                    );
                    prop_assert!(
                        (actual.steps[j].median_time_to_convert_ms.unwrap() - exp_med).abs()
                            < 1e-9
                    );
                    prop_assert!(
                        (actual.steps[j].p90_time_to_convert_ms.unwrap() - exp_p90).abs() < 1e-9
                    );
                }
            }
        }

        // 2. Breakdown step counts match oracle identically
        if use_breakdown {
            let act_bd: BTreeMap<String, Vec<u64>> = actual
                .breakdowns
                .iter()
                .map(|b| {
                    (
                        b.breakdown_value.clone(),
                        b.steps.iter().map(|s| s.count).collect(),
                    )
                })
                .collect();
            prop_assert_eq!(act_bd, exp_breakdowns);
        }

        // 3. Mode dominance law for distinct steps: Strict <= Ordered <= Unordered!
        let distinct_steps: std::collections::HashSet<&str> =
            steps_meta.iter().map(|(s, _)| s.as_str()).collect();
        if distinct_steps.len() == k {
            let mut q_strict = query.clone();
            q_strict.order_type = FunnelOrderType::Strict;
            let mut q_ordered = query.clone();
            q_ordered.order_type = FunnelOrderType::Ordered;
            let mut q_unordered = query;
            q_unordered.order_type = FunnelOrderType::Unordered;

            let r_strict = storage.query_funnel(proj.id, &q_strict, now).unwrap();
            let r_ordered = storage.query_funnel(proj.id, &q_ordered, now).unwrap();
            let r_unordered = storage.query_funnel(proj.id, &q_unordered, now).unwrap();

            for j in 0..k {
                prop_assert!(r_strict.steps[j].count <= r_ordered.steps[j].count);
                prop_assert!(r_ordered.steps[j].count <= r_unordered.steps[j].count);
            }
        }
    }
}
