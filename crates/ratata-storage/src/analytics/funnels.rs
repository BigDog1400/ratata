//! Multi-Step Funnels (`POST /api/admin/projects/{pid}/analytics/funnels` + alias `/funnels`).
//!
//! Implements:
//! - `Ordered`: DP-optimal latest-start state machine (handles repeated starts & overlapping chains).
//! - `Strict`: Two-pass zero-intervening-events engine (`idx_events_proj_type_ts` + `idx_events_proj_person_ts`).
//! - `Unordered`: Sliding-window distinct-step coverage with exact Kuhn augmenting-path bipartite matching
//!   when events can match multiple steps.
//! - Exact `EventOrderKey(ts_ms, seq, uuid)` tie-breaking whenever an actor has `>= 2` events with equal `ts_ms`.
//! - Optional B2B group aggregation, breakdowns, and R-7 `avg`/`median`/`p90` time-to-convert.

use crate::analytics::{
    percentile_r7, AnalyticsPropertyFilter, BreakdownLookup, BreakdownType, DateRange,
    PersonBitset, PrecomputedFilterPlan,
};
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{collect_person_id_family, PersonMergeResolver, Storage};
use chrono::{DateTime, Utc};
use ratata_core::{EventOrderKey, GroupId, GroupTypeIndex, PersonId, ProjectId, PropertyMap};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const DEFAULT_FUNNEL_WINDOW_SECONDS: u64 = 1_209_600; // 14 days
const MAX_FUNNEL_STEPS: usize = 16;

/// Step-ordering constraint for multi-step funnels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FunnelOrderType {
    #[default]
    Ordered,
    Strict,
    Unordered,
}

/// Single step specification in a [`FunnelQuery`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FunnelStepSpec {
    pub event: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

/// Request payload for `query_funnel`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelQuery {
    pub steps: Vec<FunnelStepSpec>,
    pub range: DateRange,
    #[serde(default)]
    pub order_type: FunnelOrderType,
    #[serde(default = "default_window_seconds")]
    pub window_seconds: u64,
    pub breakdown: Option<String>,
    #[serde(default)]
    pub breakdown_type: BreakdownType,
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    pub breakdown_limit: Option<usize>,
    pub aggregation_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

fn default_window_seconds() -> u64 {
    DEFAULT_FUNNEL_WINDOW_SECONDS
}

/// Single step conversion & timing result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FunnelStepResult {
    pub step_index: usize,
    pub event: String,
    pub name: String,
    pub count: u64,
    pub conversion_rate_from_start: f64,
    pub conversion_rate_from_previous: f64,
    #[serde(default)]
    pub conversion_rate: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_time_to_convert_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub median_time_to_convert_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p90_time_to_convert_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avg_time_to_convert_seconds: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub median_time_to_convert_seconds: Option<f64>,
}

/// Per-breakdown-value funnel result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FunnelBreakdownResult {
    pub breakdown_value: String,
    pub steps: Vec<FunnelStepResult>,
}

/// Full multi-step funnel response payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FunnelResponse {
    pub order_type: FunnelOrderType,
    pub window_seconds: u64,
    pub steps: Vec<FunnelStepResult>,
    #[serde(default)]
    pub breakdowns: Vec<FunnelBreakdownResult>,
}

#[derive(Debug, Clone)]
struct CandidateEvent {
    rowid: i64,
    ts_ms: i64,
    seq: u64,
    uuid: Uuid,
    step_mask: u32,
    breakdown: Option<String>,
}

#[derive(Debug, Clone, Copy)]
struct StepChain {
    t0_ms: i64,
    prev_ts_ms: i64,
    last_ts_ms: i64,
}

impl StepChain {
    fn start(ts_ms: i64) -> Self {
        Self {
            t0_ms: ts_ms,
            prev_ts_ms: ts_ms,
            last_ts_ms: ts_ms,
        }
    }

    fn extend(&self, next_ts_ms: i64) -> Self {
        Self {
            t0_ms: self.t0_ms,
            prev_ts_ms: self.last_ts_ms,
            last_ts_ms: next_ts_ms,
        }
    }

    fn last_delta_ms(&self) -> f64 {
        self.last_ts_ms.saturating_sub(self.prev_ts_ms).max(0) as f64
    }
}

struct ActorFunnelOutcome {
    breakdown: Option<String>,
    /// Length `k_steps`; `Some(delta_ms)` iff actor reached step `j` (`delta_ms` is `0.0` for `j == 0`).
    reached_deltas: Vec<Option<f64>>,
}

struct StrictS0State {
    min_order: EventOrderKey,
    max_ts_ms: i64,
    breakdown: Option<String>,
}

impl Storage {
    /// Executes a multi-step funnel query (`ordered`, `strict`, or `unordered`).
    pub fn query_funnel(
        &self,
        project_id: ProjectId,
        query: &FunnelQuery,
        now: DateTime<Utc>,
    ) -> Result<FunnelResponse, StorageError> {
        let k = query.steps.len();
        if !(2..=MAX_FUNNEL_STEPS).contains(&k) {
            return Err(StorageError::InvalidInput(format!(
                "funnel requires between 2 and {MAX_FUNNEL_STEPS} steps, got {k}"
            )));
        }
        for (idx, step) in query.steps.iter().enumerate() {
            if step.event.trim().is_empty() {
                return Err(StorageError::InvalidInput(format!(
                    "funnel step {idx} event name must not be empty"
                )));
            }
        }
        if let Some(gti) = query.aggregation_group_type_index {
            if gti >= 5 {
                return Err(StorageError::InvalidInput(
                    "aggregation_group_type_index must be in 0..=4".to_owned(),
                ));
            }
        }

        let window_ms =
            i64::try_from(query.window_seconds.saturating_mul(1_000)).unwrap_or(i64::MAX);
        let breakdown_key = query
            .breakdown
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let breakdown_limit = query.breakdown_limit.unwrap_or(25).clamp(1, 100);

        self.with_cross_db_reader_snapshot(|conn| {
            // Resolve event_name_ids for every step
            let mut step_eids: Vec<Option<i64>> = Vec::with_capacity(k);
            let mut eid_to_steps: HashMap<i64, Vec<usize>> = HashMap::new();
            for (idx, step) in query.steps.iter().enumerate() {
                let eid: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                        params![project_id, step.event.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?;
                step_eids.push(eid);
                if let Some(id) = eid {
                    eid_to_steps.entry(id).or_default().push(idx);
                }
            }

            // If step 0 does not exist at all in Ordered/Strict, nobody can enter the funnel.
            if matches!(
                query.order_type,
                FunnelOrderType::Ordered | FunnelOrderType::Strict
            ) && step_eids[0].is_none()
            {
                return Ok(empty_funnel_response(query));
            }

            let global_plan = PrecomputedFilterPlan::build(conn, project_id, &query.filters, now)?;
            let mut step_plans: Vec<PrecomputedFilterPlan> = Vec::with_capacity(k);
            for step in &query.steps {
                step_plans.push(PrecomputedFilterPlan::build(
                    conn,
                    project_id,
                    &step.filters,
                    now,
                )?);
            }

            let breakdown_lookup = match breakdown_key {
                Some(bk) => Some(BreakdownLookup::build(
                    conn,
                    project_id,
                    bk,
                    query.breakdown_type,
                    query.breakdown_group_type_index,
                )?),
                None => None,
            };

            let any_props_needed = global_plan.needs_props()
                || step_plans.iter().any(PrecomputedFilterPlan::needs_props)
                || breakdown_lookup
                    .as_ref()
                    .is_some_and(BreakdownLookup::needs_props);
            let any_groups_needed = query.aggregation_group_type_index.is_some()
                || global_plan.needs_groups()
                || step_plans.iter().any(PrecomputedFilterPlan::needs_groups)
                || breakdown_lookup
                    .as_ref()
                    .is_some_and(BreakdownLookup::needs_groups);

            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            let use_ordered_compact_fast_path = query.order_type == FunnelOrderType::Ordered
                && query.aggregation_group_type_index.is_none()
                && breakdown_lookup.is_none()
                && !any_props_needed
                && !any_groups_needed
                && global_plan.allowed_persons.is_none()
                && step_plans.iter().all(|p| p.allowed_persons.is_none());

            if use_ordered_compact_fast_path {
                if let Some(resp) = run_ordered_compact_fast_path(
                    conn,
                    project_id,
                    query,
                    &step_eids,
                    window_ms,
                    &mut merge_resolver,
                )? {
                    return Ok(resp);
                }
            }

            let outcomes = match query.order_type {
                FunnelOrderType::Ordered | FunnelOrderType::Unordered => run_ordered_or_unordered(
                    conn,
                    project_id,
                    query,
                    &eid_to_steps,
                    &global_plan,
                    &step_plans,
                    breakdown_lookup.as_ref(),
                    any_props_needed,
                    any_groups_needed,
                    window_ms,
                    now,
                    &mut merge_resolver,
                )?,
                FunnelOrderType::Strict => run_strict_two_pass(
                    conn,
                    project_id,
                    query,
                    &step_eids,
                    &eid_to_steps,
                    &global_plan,
                    &step_plans,
                    breakdown_lookup.as_ref(),
                    any_props_needed,
                    any_groups_needed,
                    window_ms,
                    now,
                    &mut merge_resolver,
                )?,
            };

            let overall_steps = aggregate_step_results(&query.steps, &outcomes);
            let breakdowns = if breakdown_key.is_some() {
                let mut grouped: HashMap<String, Vec<&ActorFunnelOutcome>> = HashMap::new();
                for o in &outcomes {
                    if o.reached_deltas[0].is_some() {
                        let bval = o.breakdown.clone().unwrap_or_else(|| "(none)".to_owned());
                        grouped.entry(bval).or_default().push(o);
                    }
                }
                let mut rows: Vec<FunnelBreakdownResult> = grouped
                    .into_iter()
                    .map(|(bval, refs)| FunnelBreakdownResult {
                        breakdown_value: bval,
                        steps: aggregate_step_results_refs(&query.steps, &refs),
                    })
                    .collect();
                rows.sort_by(|a, b| {
                    b.steps[0]
                        .count
                        .cmp(&a.steps[0].count)
                        .then_with(|| a.breakdown_value.cmp(&b.breakdown_value))
                });
                rows.truncate(breakdown_limit);
                rows
            } else {
                Vec::new()
            };

            Ok(FunnelResponse {
                order_type: query.order_type,
                window_seconds: query.window_seconds,
                steps: overall_steps,
                breakdowns,
            })
        })
    }
}

#[allow(clippy::too_many_arguments)]
fn run_ordered_or_unordered(
    conn: &Connection,
    project_id: ProjectId,
    query: &FunnelQuery,
    eid_to_steps: &HashMap<i64, Vec<usize>>,
    global_plan: &PrecomputedFilterPlan,
    step_plans: &[PrecomputedFilterPlan],
    breakdown_lookup: Option<&BreakdownLookup>,
    any_props_needed: bool,
    any_groups_needed: bool,
    window_ms: i64,
    now: DateTime<Utc>,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<Vec<ActorFunnelOutcome>, StorageError> {
    let k = query.steps.len();
    let mut codec = PropsCodec::new()?;
    let mut by_actor: HashMap<i64, Vec<CandidateEvent>> = HashMap::new();

    for (&eid, step_indices) in eid_to_steps {
        let step_needs_props = global_plan.needs_props()
            || step_indices.iter().any(|&s| step_plans[s].needs_props())
            || breakdown_lookup.is_some_and(|bl| bl.needs_props());

        if !any_props_needed && !any_groups_needed {
            // Pure covering-index scan via idx_events_proj_type_ts!
            let mask: u32 = step_indices.iter().fold(0u32, |m, &s| m | (1u32 << s));
            let mut stmt = conn.prepare_cached(
                "SELECT id, ts_ms, person_id
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let rowid: i64 = r.get(0)?;
                let ts_ms: i64 = r.get(1)?;
                let raw_person_id: PersonId = r.get(2)?;
                let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                if !global_plan.matches_actor_and_groups(person_id, &[None; 5]) {
                    continue;
                }
                let mut eff_mask = 0u32;
                for &s in step_indices {
                    if step_plans[s].matches_actor_and_groups(person_id, &[None; 5]) {
                        eff_mask |= 1u32 << s;
                    }
                }
                if eff_mask == 0 {
                    continue;
                }
                let breakdown = breakdown_lookup.map(|bl| bl.resolve(person_id, &[None; 5], None));
                by_actor.entry(person_id).or_default().push(CandidateEvent {
                    rowid,
                    ts_ms,
                    seq: 0,
                    uuid: Uuid::nil(),
                    step_mask: eff_mask & mask,
                    breakdown,
                });
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT id, ts_ms, person_id, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let rowid: i64 = r.get(0)?;
                let ts_ms: i64 = r.get(1)?;
                let raw_person_id: PersonId = r.get(2)?;
                let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                let group_ids: [Option<GroupId>; 5] =
                    [r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?];
                let actor_id = match query.aggregation_group_type_index {
                    Some(gti) => match group_ids[usize::from(gti)] {
                        Some(gid) => gid,
                        None => continue,
                    },
                    None => person_id,
                };
                if !global_plan.matches_actor_and_groups(person_id, &group_ids) {
                    continue;
                }

                let mut pre_mask = 0u32;
                for &s in step_indices {
                    if step_plans[s].matches_actor_and_groups(person_id, &group_ids) {
                        pre_mask |= 1u32 << s;
                    }
                }
                if pre_mask == 0 {
                    continue;
                }

                let props_opt: Option<PropertyMap> = if step_needs_props {
                    let blob: Vec<u8> = r.get(8)?;
                    let Ok(p) = codec.decompress_to_map(&blob) else {
                        continue;
                    };
                    if !global_plan.matches_event_props(&p, now) {
                        continue;
                    }
                    Some(p)
                } else {
                    None
                };

                let mut eff_mask = 0u32;
                for &s in step_indices {
                    if (pre_mask & (1u32 << s)) == 0 {
                        continue;
                    }
                    let ok = match props_opt.as_ref() {
                        Some(p) => step_plans[s].matches_event_props(p, now),
                        None => true,
                    };
                    if ok {
                        eff_mask |= 1u32 << s;
                    }
                }
                if eff_mask == 0 {
                    continue;
                }

                let breakdown = breakdown_lookup
                    .map(|bl| bl.resolve(person_id, &group_ids, props_opt.as_ref()));
                by_actor.entry(actor_id).or_default().push(CandidateEvent {
                    rowid,
                    ts_ms,
                    seq: 0,
                    uuid: Uuid::nil(),
                    step_mask: eff_mask,
                    breakdown,
                });
            }
        }
    }

    let mut outcomes = Vec::with_capacity(by_actor.len());
    for (_, mut events) in by_actor {
        sort_with_exact_tie_break(conn, &mut events)?;
        let outcome = match query.order_type {
            FunnelOrderType::Ordered => evaluate_ordered_actor(&events, k, window_ms),
            FunnelOrderType::Unordered => evaluate_unordered_actor(&events, k, window_ms),
            FunnelOrderType::Strict => unreachable!(),
        };
        if outcome.reached_deltas[0].is_some() {
            outcomes.push(outcome);
        }
    }

    Ok(outcomes)
}

#[allow(clippy::too_many_arguments)]
fn run_strict_two_pass(
    conn: &Connection,
    project_id: ProjectId,
    query: &FunnelQuery,
    step_eids: &[Option<i64>],
    eid_to_steps: &HashMap<i64, Vec<usize>>,
    global_plan: &PrecomputedFilterPlan,
    step_plans: &[PrecomputedFilterPlan],
    breakdown_lookup: Option<&BreakdownLookup>,
    any_props_needed: bool,
    any_groups_needed: bool,
    window_ms: i64,
    now: DateTime<Utc>,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<Vec<ActorFunnelOutcome>, StorageError> {
    let k = query.steps.len();
    let Some(s0_eid) = step_eids[0] else {
        return Ok(Vec::new());
    };
    let mut codec = PropsCodec::new()?;

    // Pass 1a: Discover all actors matching step 0 along with [min_order, max_ts] and earliest breakdown.
    let mut s0_actors: HashMap<i64, StrictS0State> = HashMap::new();
    {
        let s0_needs_props = global_plan.needs_props()
            || step_plans[0].needs_props()
            || breakdown_lookup.is_some_and(|bl| bl.needs_props());

        if !s0_needs_props && !any_groups_needed {
            // Covering index branch: actor_id == person_id and breakdown (if any) is Person/Cohort
            // (constant across all S0 events of the same person), so no main-table fetch is needed.
            let mut stmt = conn.prepare_cached(
                "SELECT ts_ms, person_id
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                s0_eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let ts_ms: i64 = r.get(0)?;
                let raw_pid: PersonId = r.get(1)?;
                let person_id = merge_resolver.resolve(conn, raw_pid)?;
                if !global_plan.matches_actor_and_groups(person_id, &[None; 5])
                    || !step_plans[0].matches_actor_and_groups(person_id, &[None; 5])
                {
                    continue;
                }
                let order = EventOrderKey {
                    ts_ms,
                    seq: 0,
                    uuid: Uuid::nil(),
                };
                let b = breakdown_lookup.map(|bl| bl.resolve(person_id, &[None; 5], None));
                s0_actors
                    .entry(person_id)
                    .and_modify(|st| {
                        if order < st.min_order {
                            st.min_order = order;
                            st.breakdown = b.clone();
                        }
                        st.max_ts_ms = st.max_ts_ms.max(ts_ms);
                    })
                    .or_insert(StrictS0State {
                        min_order: order,
                        max_ts_ms: ts_ms,
                        breakdown: b,
                    });
            }
        } else {
            // Main-table branch: also read seq & uuid so same-ms S0 ties resolve by exact EventOrderKey!
            let mut stmt = conn.prepare_cached(
                "SELECT ts_ms, seq, uuid, person_id, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                s0_eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let ts_ms: i64 = r.get(0)?;
                let seq_i64: i64 = r.get(1)?;
                let uuid_blob: Vec<u8> = r.get(2)?;
                let raw_pid: PersonId = r.get(3)?;
                let person_id = merge_resolver.resolve(conn, raw_pid)?;
                let group_ids: [Option<GroupId>; 5] =
                    [r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?];
                let actor_id = match query.aggregation_group_type_index {
                    Some(gti) => match group_ids[usize::from(gti)] {
                        Some(gid) => gid,
                        None => continue,
                    },
                    None => person_id,
                };
                if !global_plan.matches_actor_and_groups(person_id, &group_ids)
                    || !step_plans[0].matches_actor_and_groups(person_id, &group_ids)
                {
                    continue;
                }
                let props_opt = if s0_needs_props {
                    let blob: Vec<u8> = r.get(9)?;
                    let Ok(p) = codec.decompress_to_map(&blob) else {
                        continue;
                    };
                    if !global_plan.matches_event_props(&p, now)
                        || !step_plans[0].matches_event_props(&p, now)
                    {
                        continue;
                    }
                    Some(p)
                } else {
                    None
                };
                let order = EventOrderKey {
                    ts_ms,
                    seq: seq_i64.max(0) as u64,
                    uuid: Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil()),
                };
                let b = breakdown_lookup
                    .map(|bl| bl.resolve(person_id, &group_ids, props_opt.as_ref()));
                s0_actors
                    .entry(actor_id)
                    .and_modify(|st| {
                        if order < st.min_order {
                            st.min_order = order;
                            st.breakdown = b.clone();
                        }
                        st.max_ts_ms = st.max_ts_ms.max(ts_ms);
                    })
                    .or_insert(StrictS0State {
                        min_order: order,
                        max_ts_ms: ts_ms,
                        breakdown: b,
                    });
            }
        }
    }

    if s0_actors.is_empty() {
        return Ok(Vec::new());
    }

    // Pass 1b: Identify actors in S0 who ALSO fired S1 (anyone missing S1 stops at step 0!).
    let mut s0_and_s1: HashSet<i64> = HashSet::new();
    if let Some(s1_eid) = step_eids[1] {
        if let Some(agg_gti) = query.aggregation_group_type_index {
            let gti = usize::from(agg_gti);
            let mut stmt = conn.prepare_cached(
                "SELECT group_id_0, group_id_1, group_id_2, group_id_3, group_id_4
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                s1_eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let gids: [Option<GroupId>; 5] =
                    [r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?];
                if let Some(gid) = gids[gti] {
                    if s0_actors.contains_key(&gid) {
                        s0_and_s1.insert(gid);
                    }
                }
            }
        } else {
            let mut stmt = conn.prepare_cached(
                "SELECT person_id
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2
                   AND ts_ms >= ?3 AND ts_ms <= ?4",
            )?;
            let mut rows = stmt.query(params![
                project_id,
                s1_eid,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let raw_pid: PersonId = r.get(0)?;
                let pid = merge_resolver.resolve(conn, raw_pid)?;
                if s0_actors.contains_key(&pid) {
                    s0_and_s1.insert(pid);
                }
            }
        }
    }

    let mut outcomes = Vec::with_capacity(s0_actors.len());

    // Actors in S0 \ S1 trivially reach step 0 only!
    for (&actor_id, st) in &s0_actors {
        if !s0_and_s1.contains(&actor_id) {
            let mut deltas = vec![None; k];
            deltas[0] = Some(0.0);
            outcomes.push(ActorFunnelOutcome {
                breakdown: st.breakdown.clone(),
                reached_deltas: deltas,
            });
        }
    }

    if s0_and_s1.is_empty() {
        return Ok(outcomes);
    }

    // Pass 2: Stream complete timeline ONLY for actors in S0 ∩ S1.
    match query.aggregation_group_type_index {
        None => {
            // Uses idx_events_proj_person_ts per candidate actor!
            let mut timeline_stmt = conn.prepare_cached(
            "SELECT id, event_name_id, ts_ms, seq, uuid, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
             FROM events_db.events
             WHERE project_id = ?1 AND person_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;

            for &person_id in &s0_and_s1 {
                let st = &s0_actors[&person_id];
                let min_s0_ts = st.min_order.ts_ms;
                let max_s0_ts = st.max_ts_ms;
                let upper_ts = query.range.to_ms.min(max_s0_ts.saturating_add(window_ms));
                let mut timeline: Vec<CandidateEvent> = Vec::new();

                let query_pids = collect_person_id_family(
                    conn,
                    project_id,
                    person_id,
                    None,
                    merge_resolver.has_merges(),
                )?;
                for query_pid in query_pids {
                    let mut rows =
                        timeline_stmt.query(params![project_id, query_pid, min_s0_ts, upper_ts])?;
                    while let Some(r) = rows.next()? {
                        let rowid: i64 = r.get(0)?;
                        let eid: i64 = r.get(1)?;
                        let ts_ms: i64 = r.get(2)?;
                        let seq_i64: i64 = r.get(3)?;
                        let uuid_blob: Vec<u8> = r.get(4)?;
                        let group_ids: [Option<GroupId>; 5] =
                            [r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?];

                        let mut step_mask = 0u32;
                        let mut breakdown = None;

                        if let Some(step_indices) = eid_to_steps.get(&eid) {
                            if global_plan.matches_actor_and_groups(person_id, &group_ids) {
                                let props_opt = if any_props_needed {
                                    let blob: Vec<u8> = r.get(10)?;
                                    codec.decompress_to_map(&blob).ok()
                                } else {
                                    None
                                };
                                let global_props_ok = match props_opt.as_ref() {
                                    Some(p) => global_plan.matches_event_props(p, now),
                                    None => !global_plan.needs_props(),
                                };
                                if global_props_ok {
                                    for &s in step_indices {
                                        if !step_plans[s]
                                            .matches_actor_and_groups(person_id, &group_ids)
                                        {
                                            continue;
                                        }
                                        let step_props_ok = match props_opt.as_ref() {
                                            Some(p) => step_plans[s].matches_event_props(p, now),
                                            None => !step_plans[s].needs_props(),
                                        };
                                        if step_props_ok {
                                            step_mask |= 1u32 << s;
                                        }
                                    }
                                    if (step_mask & 1) != 0 {
                                        breakdown = breakdown_lookup.map(|bl| {
                                            bl.resolve(person_id, &group_ids, props_opt.as_ref())
                                        });
                                    }
                                }
                            }
                        }

                        timeline.push(CandidateEvent {
                            rowid,
                            ts_ms,
                            seq: seq_i64.max(0) as u64,
                            uuid: Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil()),
                            step_mask,
                            breakdown,
                        });
                    }
                }

                timeline.sort_by_key(|e| EventOrderKey {
                    ts_ms: e.ts_ms,
                    seq: e.seq,
                    uuid: e.uuid,
                });
                let outcome = evaluate_strict_actor(&timeline, k, window_ms);
                if outcome.reached_deltas[0].is_some() {
                    outcomes.push(outcome);
                }
            }
        }
        Some(agg_gti) => {
            // Group-aggregated strict funnel: stream all project events across event_names via idx_events_proj_type_ts
            let gti = usize::from(agg_gti);
            let global_min_s0 = s0_and_s1
                .iter()
                .map(|a| s0_actors[a].min_order.ts_ms)
                .min()
                .unwrap_or(query.range.from_ms);
            let all_eids: Vec<i64> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT id FROM event_names WHERE project_id = ?1 AND last_seen_ms >= ?2",
                )?;
                let ids = stmt
                    .query_map(params![project_id, global_min_s0], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };

            let mut timelines: HashMap<i64, Vec<CandidateEvent>> = HashMap::new();
            let mut ev_stmt = conn.prepare_cached(
            "SELECT id, person_id, ts_ms, seq, uuid, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;

            for eid in all_eids {
                let mut rows =
                    ev_stmt.query(params![project_id, eid, global_min_s0, query.range.to_ms])?;
                while let Some(r) = rows.next()? {
                    let group_ids: [Option<GroupId>; 5] =
                        [r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?];
                    let Some(gid) = group_ids[gti] else {
                        continue;
                    };
                    if !s0_and_s1.contains(&gid) {
                        continue;
                    }
                    let rowid: i64 = r.get(0)?;
                    let raw_person_id: PersonId = r.get(1)?;
                    let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                    let ts_ms: i64 = r.get(2)?;
                    let seq_i64: i64 = r.get(3)?;
                    let uuid_blob: Vec<u8> = r.get(4)?;

                    let mut step_mask = 0u32;
                    let mut breakdown = None;
                    if let Some(step_indices) = eid_to_steps.get(&eid) {
                        if global_plan.matches_actor_and_groups(person_id, &group_ids) {
                            let props_opt = if any_props_needed {
                                let blob: Vec<u8> = r.get(10)?;
                                codec.decompress_to_map(&blob).ok()
                            } else {
                                None
                            };
                            let global_props_ok = match props_opt.as_ref() {
                                Some(p) => global_plan.matches_event_props(p, now),
                                None => !global_plan.needs_props(),
                            };
                            if global_props_ok {
                                for &s in step_indices {
                                    if !step_plans[s]
                                        .matches_actor_and_groups(person_id, &group_ids)
                                    {
                                        continue;
                                    }
                                    let step_props_ok = match props_opt.as_ref() {
                                        Some(p) => step_plans[s].matches_event_props(p, now),
                                        None => !step_plans[s].needs_props(),
                                    };
                                    if step_props_ok {
                                        step_mask |= 1u32 << s;
                                    }
                                }
                                if (step_mask & 1) != 0 {
                                    breakdown = breakdown_lookup.map(|bl| {
                                        bl.resolve(person_id, &group_ids, props_opt.as_ref())
                                    });
                                }
                            }
                        }
                    }

                    timelines.entry(gid).or_default().push(CandidateEvent {
                        rowid,
                        ts_ms,
                        seq: seq_i64.max(0) as u64,
                        uuid: Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil()),
                        step_mask,
                        breakdown,
                    });
                }
            }

            for (_, mut timeline) in timelines {
                timeline.sort_by_key(|e| EventOrderKey {
                    ts_ms: e.ts_ms,
                    seq: e.seq,
                    uuid: e.uuid,
                });
                let outcome = evaluate_strict_actor(&timeline, k, window_ms);
                if outcome.reached_deltas[0].is_some() {
                    outcomes.push(outcome);
                }
            }
        }
    }

    Ok(outcomes)
}

/// Sorts an actor's candidate events strictly by `EventOrderKey(ts_ms, seq, uuid)`,
/// doing O(1) `rowid` PK lookup ONLY for pairs that share an identical `ts_ms`.
fn sort_with_exact_tie_break(
    conn: &Connection,
    events: &mut [CandidateEvent],
) -> Result<(), StorageError> {
    if events.len() <= 1 {
        return Ok(());
    }
    events.sort_by_key(|e| (e.ts_ms, e.rowid));

    // Identify indices participating in any identical-ts_ms run
    let mut has_ties = false;
    let mut tie_indices = Vec::new();
    let mut i = 0usize;
    while i < events.len() {
        let mut j = i + 1;
        while j < events.len() && events[j].ts_ms == events[i].ts_ms {
            j += 1;
        }
        if j - i > 1 {
            has_ties = true;
            for idx in i..j {
                tie_indices.push(idx);
            }
        }
        i = j;
    }

    if has_ties {
        let mut stmt =
            conn.prepare_cached("SELECT seq, uuid FROM events_db.events WHERE id = ?1")?;
        for idx in tie_indices {
            let (seq_i64, uuid_blob): (i64, Vec<u8>) =
                stmt.query_row([events[idx].rowid], |r| Ok((r.get(0)?, r.get(1)?)))?;
            events[idx].seq = seq_i64.max(0) as u64;
            events[idx].uuid = Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil());
        }
        events.sort_by_key(|e| EventOrderKey {
            ts_ms: e.ts_ms,
            seq: e.seq,
            uuid: e.uuid,
        });
    }

    Ok(())
}

/// DP-optimal latest-start ordered funnel evaluator for one actor's sorted candidate events.
fn evaluate_ordered_actor(
    events: &[CandidateEvent],
    k: usize,
    window_ms: i64,
) -> ActorFunnelOutcome {
    let mut best: Vec<Option<StepChain>> = vec![None; k];
    let mut completed: Vec<Option<f64>> = vec![None; k];
    let mut breakdown: Option<String> = None;

    for ev in events {
        // Iterate in reverse so one event advances at most ONE step!
        for j in (1..k).rev() {
            if (ev.step_mask & (1u32 << j)) != 0 {
                if let Some(ref prev) = best[j - 1] {
                    if ev.ts_ms.saturating_sub(prev.t0_ms) <= window_ms {
                        let cand = prev.extend(ev.ts_ms);
                        if best[j].as_ref().is_none_or(|cur| cand.t0_ms > cur.t0_ms) {
                            best[j] = Some(cand);
                        }
                        if completed[j].is_none() {
                            completed[j] = Some(cand.last_delta_ms());
                        }
                    }
                }
            }
        }

        if (ev.step_mask & 1) != 0 {
            best[0] = Some(StepChain::start(ev.ts_ms));
            if completed[0].is_none() {
                completed[0] = Some(0.0);
                breakdown = ev.breakdown.clone();
            }
        }
    }

    ActorFunnelOutcome {
        breakdown,
        reached_deltas: completed,
    }
}

/// Zero-intervening-events strict funnel evaluator over one actor's complete sorted timeline.
fn evaluate_strict_actor(
    timeline: &[CandidateEvent],
    k: usize,
    window_ms: i64,
) -> ActorFunnelOutcome {
    let mut best: Vec<Option<StepChain>> = vec![None; k];
    let mut completed: Vec<Option<f64>> = vec![None; k];
    let mut breakdown: Option<String> = None;

    for ev in timeline {
        let mut next_best: Vec<Option<StepChain>> = vec![None; k];

        if ev.step_mask != 0 {
            for j in (1..k).rev() {
                if (ev.step_mask & (1u32 << j)) != 0 {
                    if let Some(ref prev) = best[j - 1] {
                        if ev.ts_ms.saturating_sub(prev.t0_ms) <= window_ms {
                            let cand = prev.extend(ev.ts_ms);
                            if completed[j].is_none() {
                                completed[j] = Some(cand.last_delta_ms());
                            }
                            next_best[j] = Some(cand);
                        }
                    }
                }
            }
            if (ev.step_mask & 1) != 0 {
                next_best[0] = Some(StepChain::start(ev.ts_ms));
                if completed[0].is_none() {
                    completed[0] = Some(0.0);
                    breakdown = ev.breakdown.clone();
                }
            }
        }

        best = next_best;
    }

    ActorFunnelOutcome {
        breakdown,
        reached_deltas: completed,
    }
}

/// Sliding-window unordered funnel evaluator with exact bipartite distinct-step coverage.
fn evaluate_unordered_actor(
    events: &[CandidateEvent],
    k: usize,
    window_ms: i64,
) -> ActorFunnelOutcome {
    let mut completed: Vec<Option<f64>> = vec![None; k];
    let mut breakdown: Option<String> = None;
    let mut left = 0usize;
    let mut mask_counts: HashMap<u32, usize> = HashMap::new();

    for right in 0..events.len() {
        let ev = &events[right];
        if ev.step_mask == 0 {
            continue;
        }
        if breakdown.is_none() {
            breakdown = ev.breakdown.clone();
        }
        *mask_counts.entry(ev.step_mask).or_insert(0) += 1;

        while left < right && ev.ts_ms.saturating_sub(events[left].ts_ms) > window_ms {
            let old_mask = events[left].step_mask;
            if let Some(cnt) = mask_counts.get_mut(&old_mask) {
                *cnt -= 1;
                if *cnt == 0 {
                    mask_counts.remove(&old_mask);
                }
            }
            left += 1;
        }

        let matched = max_distinct_steps_matched(&mask_counts, k);
        let span_ms = ev.ts_ms.saturating_sub(events[left].ts_ms).max(0) as f64;
        for (depth_idx, slot) in completed.iter_mut().enumerate().take(matched) {
            if slot.is_none() {
                *slot = Some(if depth_idx == 0 { 0.0 } else { span_ms });
            }
        }
    }

    ActorFunnelOutcome {
        breakdown,
        reached_deltas: completed,
    }
}

/// Computes the exact maximum number of distinct steps (`0..k`) that can be covered
/// by events in the current sliding window (1 event -> at most 1 step).
fn max_distinct_steps_matched(mask_counts: &HashMap<u32, usize>, k: usize) -> usize {
    // Fast path: if every mask in the window has popcount == 1 (distinct step definitions),
    // each distinct singleton mask matches a distinct step directly.
    let mut all_singletons = true;
    let mut union_mask = 0u32;
    for &mask in mask_counts.keys() {
        union_mask |= mask;
        if mask.count_ones() != 1 {
            all_singletons = false;
        }
    }
    if all_singletons {
        return union_mask.count_ones() as usize;
    }

    // General exact bipartite matching (Kuhn's augmenting-path algorithm).
    // At most `k` copies of any identical mask can ever participate in a matching of size <= k!
    let mut right_masks: Vec<u32> = Vec::new();
    for (&mask, &count) in mask_counts {
        for _ in 0..count.min(k) {
            right_masks.push(mask);
        }
    }

    let n_right = right_masks.len();
    let mut match_right: Vec<Option<usize>> = vec![None; n_right];
    let mut matched = 0usize;

    for step in 0..k {
        if (union_mask & (1u32 << step)) == 0 {
            continue;
        }
        let mut visited = vec![false; n_right];
        if kuhn_dfs(step, &right_masks, &mut visited, &mut match_right) {
            matched += 1;
            if matched == k {
                break;
            }
        }
    }

    matched
}

fn kuhn_dfs(
    step: usize,
    right_masks: &[u32],
    visited: &mut [bool],
    match_right: &mut [Option<usize>],
) -> bool {
    let bit = 1u32 << step;
    for (r_idx, &mask) in right_masks.iter().enumerate() {
        if (mask & bit) != 0 && !visited[r_idx] {
            visited[r_idx] = true;
            if match_right[r_idx].is_none()
                || kuhn_dfs(
                    match_right[r_idx].expect("checked Some"),
                    right_masks,
                    visited,
                    match_right,
                )
            {
                match_right[r_idx] = Some(step);
                return true;
            }
        }
    }
    false
}

fn empty_funnel_response(query: &FunnelQuery) -> FunnelResponse {
    let steps = query
        .steps
        .iter()
        .enumerate()
        .map(|(idx, s)| FunnelStepResult {
            step_index: idx,
            event: s.event.clone(),
            name: s.name.clone().unwrap_or_else(|| s.event.clone()),
            count: 0,
            conversion_rate_from_start: 0.0,
            conversion_rate_from_previous: 0.0,
            conversion_rate: 0.0,
            avg_time_to_convert_ms: None,
            median_time_to_convert_ms: None,
            p90_time_to_convert_ms: None,
            avg_time_to_convert_seconds: None,
            median_time_to_convert_seconds: None,
        })
        .collect();
    FunnelResponse {
        order_type: query.order_type,
        window_seconds: query.window_seconds,
        steps,
        breakdowns: Vec::new(),
    }
}

const MAX_PACKED_ROWID: i64 = (1i64 << 48) - 1;

/// 24-byte `Copy` event entry for the unfiltered person-aggregated `Ordered` funnel fast path.
#[derive(Clone, Copy)]
struct CompactFunnelEvent {
    person_id: i64,
    ts_ms: i64,
    /// Upper 48 bits = SQLite `events.id` rowid; lower 16 bits = `step_mask` (`k <= 16`).
    packed_rowid_mask: u64,
}

impl CompactFunnelEvent {
    #[inline]
    fn pack(person_id: i64, ts_ms: i64, rowid: i64, step_mask: u16) -> Option<Self> {
        if !(0..=MAX_PACKED_ROWID).contains(&rowid) {
            return None;
        }
        Some(Self {
            person_id,
            ts_ms,
            packed_rowid_mask: ((rowid as u64) << 16) | u64::from(step_mask),
        })
    }

    #[inline]
    fn rowid(self) -> i64 {
        (self.packed_rowid_mask >> 16) as i64
    }

    #[inline]
    fn step_mask(self) -> u16 {
        (self.packed_rowid_mask & 0xFFFF) as u16
    }
}

/// Allocation-frugal fast path for unfiltered, no-breakdown, person-aggregated `Ordered` funnels.
///
/// Uses progressive `PersonBitset` + `min_prev_ts` pruning across deduplicated step passes,
/// stores candidate rows in a single flat 24-byte `Vec<CompactFunnelEvent>`, resolves adjacent
/// equal-`ts_ms` ties on demand via `events.id` PK lookups, evaluates each actor with zero-alloc
/// stack DP, and drops `all_events` before in-place R-7 delta sorting.
///
/// Returns `Ok(None)` only if a SQLite `rowid` falls outside `0..=MAX_PACKED_ROWID`, allowing the
/// caller to fall back cleanly to `run_ordered_or_unordered`.
fn run_ordered_compact_fast_path(
    conn: &Connection,
    project_id: ProjectId,
    query: &FunnelQuery,
    step_eids: &[Option<i64>],
    window_ms: i64,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<Option<FunnelResponse>, StorageError> {
    let k = query.steps.len();
    let reachable_k = step_eids.iter().position(Option::is_none).unwrap_or(k);
    if reachable_k == 0 {
        return Ok(Some(empty_funnel_response(query)));
    }

    // Fast shortcut when step 1 does not exist at all: only step 0 can have nonzero count.
    if reachable_k == 1 {
        let eid_0 = step_eids[0].expect("step 0 is Some when reachable_k >= 1");
        let mut eligible = PersonBitset::default();
        let mut stmt = conn.prepare_cached(
            "SELECT person_id
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;
        let mut rows = stmt.query(params![
            project_id,
            eid_0,
            query.range.from_ms,
            query.range.to_ms
        ])?;
        while let Some(r) = rows.next()? {
            let raw_pid: PersonId = r.get(0)?;
            let pid = merge_resolver.resolve(conn, raw_pid)?;
            eligible.insert(pid);
        }
        let mut counts = [0u64; MAX_FUNNEL_STEPS];
        counts[0] = eligible.len();
        let mut deltas: Vec<Vec<f64>> = vec![Vec::new(); k];
        let steps =
            build_step_results_from_counts_and_deltas(&query.steps, &counts[..k], &mut deltas);
        return Ok(Some(FunnelResponse {
            order_type: query.order_type,
            window_seconds: query.window_seconds,
            steps,
            breakdowns: Vec::new(),
        }));
    }

    // Deduplicate step event_name_ids in order of first occurrence so repeated step names
    // (e.g. `[A, A]`, `[A, B, A]`) emit strictly one event entry per DB row with combined step_mask.
    let mut unique_passes: Vec<(i64, u16)> = Vec::with_capacity(reachable_k);
    for (s, eid_opt) in step_eids.iter().enumerate().take(reachable_k) {
        let eid = eid_opt.expect("all steps before reachable_k are Some");
        let bit = 1u16 << (s as u32);
        if let Some(entry) = unique_passes.iter_mut().find(|(e, _)| *e == eid) {
            entry.1 |= bit;
        } else {
            unique_passes.push((eid, bit));
        }
    }

    let mut all_events: Vec<CompactFunnelEvent> = Vec::new();
    let mut eligible = PersonBitset::default();
    let mut min_prev_ts = i64::MAX;

    {
        let mut stmt = conn.prepare_cached(
            "SELECT id, ts_ms, person_id
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;

        // Pass 0 (always covers step 0)
        let (eid_0, mask_0) = unique_passes[0];
        {
            let mut rows = stmt.query(params![
                project_id,
                eid_0,
                query.range.from_ms,
                query.range.to_ms
            ])?;
            while let Some(r) = rows.next()? {
                let rowid: i64 = r.get(0)?;
                let ts_ms: i64 = r.get(1)?;
                let raw_pid: PersonId = r.get(2)?;
                let pid = merge_resolver.resolve(conn, raw_pid)?;
                let Some(ev) = CompactFunnelEvent::pack(pid, ts_ms, rowid, mask_0) else {
                    return Ok(None);
                };
                eligible.insert(pid);
                min_prev_ts = min_prev_ts.min(ts_ms);
                all_events.push(ev);
            }
        }

        if eligible.is_empty() {
            return Ok(Some(empty_funnel_response(query)));
        }

        // Subsequent passes i >= 1 with progressive actor-bitset & min_prev_ts pruning.
        for &(eid, mask) in unique_passes.iter().skip(1) {
            if min_prev_ts > query.range.to_ms {
                break;
            }
            let mut next_eligible = PersonBitset::default();
            let mut next_min_ts = i64::MAX;
            let mut rows = stmt.query(params![project_id, eid, min_prev_ts, query.range.to_ms])?;
            while let Some(r) = rows.next()? {
                let raw_pid: PersonId = r.get(2)?;
                let pid = merge_resolver.resolve(conn, raw_pid)?;
                if !eligible.contains(pid) {
                    continue;
                }
                let rowid: i64 = r.get(0)?;
                let ts_ms: i64 = r.get(1)?;
                let Some(ev) = CompactFunnelEvent::pack(pid, ts_ms, rowid, mask) else {
                    return Ok(None);
                };
                next_eligible.insert(pid);
                next_min_ts = next_min_ts.min(ts_ms);
                all_events.push(ev);
            }
            eligible = next_eligible;
            min_prev_ts = next_min_ts;
            if eligible.is_empty() {
                break;
            }
        }
    }

    drop(eligible);

    // Single flat sort groups all candidate events by actor in ascending (ts_ms, rowid) order.
    all_events.sort_unstable_by_key(|e| (e.person_id, e.ts_ms, e.rowid()));

    let mut counts = [0u64; MAX_FUNNEL_STEPS];
    let mut deltas: Vec<Vec<f64>> = vec![Vec::new(); k];
    let mut tie_buf: Vec<(u64, Uuid, CompactFunnelEvent)> = Vec::new();

    let total_len = all_events.len();
    let mut start = 0usize;
    while start < total_len {
        let pid = all_events[start].person_id;
        let mut end = start + 1;
        while end < total_len && all_events[end].person_id == pid {
            end += 1;
        }

        let slice = &mut all_events[start..end];
        if slice.len() > 1 && slice.windows(2).any(|w| w[0].ts_ms == w[1].ts_ms) {
            resolve_compact_equal_ts_ties(conn, slice, &mut tie_buf)?;
        }

        evaluate_ordered_compact(slice, k, window_ms, &mut counts, &mut deltas);
        start = end;
    }

    // Free flat event buffer BEFORE sorting per-step conversion deltas to minimize peak RSS!
    drop(all_events);

    let steps = build_step_results_from_counts_and_deltas(&query.steps, &counts[..k], &mut deltas);
    Ok(Some(FunnelResponse {
        order_type: query.order_type,
        window_seconds: query.window_seconds,
        steps,
        breakdowns: Vec::new(),
    }))
}

fn resolve_compact_equal_ts_ties(
    conn: &Connection,
    slice: &mut [CompactFunnelEvent],
    tie_buf: &mut Vec<(u64, Uuid, CompactFunnelEvent)>,
) -> Result<(), StorageError> {
    let mut stmt = conn.prepare_cached("SELECT seq, uuid FROM events_db.events WHERE id = ?1")?;
    let mut i = 0usize;
    while i < slice.len() {
        let mut j = i + 1;
        while j < slice.len() && slice[j].ts_ms == slice[i].ts_ms {
            j += 1;
        }
        if j - i > 1 {
            tie_buf.clear();
            for &ev in &slice[i..j] {
                let (seq_i64, uuid_blob): (i64, Vec<u8>) =
                    stmt.query_row([ev.rowid()], |r| Ok((r.get(0)?, r.get(1)?)))?;
                let seq = seq_i64.max(0) as u64;
                let uuid = Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil());
                tie_buf.push((seq, uuid, ev));
            }
            tie_buf.sort_unstable_by_key(|&(seq, uuid, _)| (seq, uuid));
            for (dst, &(_, _, ev)) in slice[i..j].iter_mut().zip(tie_buf.iter()) {
                *dst = ev;
            }
        }
        i = j;
    }
    Ok(())
}

/// Zero-allocation stack DP ordered funnel evaluator for one actor's sorted compact events.
fn evaluate_ordered_compact(
    events: &[CompactFunnelEvent],
    k: usize,
    window_ms: i64,
    counts: &mut [u64; MAX_FUNNEL_STEPS],
    deltas: &mut [Vec<f64>],
) {
    let mut best = [StepChain::start(0); MAX_FUNNEL_STEPS];
    let mut has_best: u32 = 0;
    let mut completed_mask: u32 = 0;
    let mut completed_deltas = [0.0f64; MAX_FUNNEL_STEPS];

    for &ev in events {
        let mask = u32::from(ev.step_mask());
        // Reverse loop guarantees a single event advances at most ONE step (critical for [A, A]).
        for j in (1..k).rev() {
            let bit_j = 1u32 << j;
            let bit_prev = 1u32 << (j - 1);
            if (mask & bit_j) != 0 && (has_best & bit_prev) != 0 {
                let prev = best[j - 1];
                if ev.ts_ms.saturating_sub(prev.t0_ms) <= window_ms {
                    let cand = prev.extend(ev.ts_ms);
                    if (has_best & bit_j) == 0 || cand.t0_ms > best[j].t0_ms {
                        best[j] = cand;
                        has_best |= bit_j;
                    }
                    if (completed_mask & bit_j) == 0 {
                        completed_mask |= bit_j;
                        completed_deltas[j] = cand.last_delta_ms();
                    }
                }
            }
        }

        if (mask & 1) != 0 {
            best[0] = StepChain::start(ev.ts_ms);
            has_best |= 1;
            completed_mask |= 1;
        }
    }

    if (completed_mask & 1) != 0 {
        counts[0] += 1;
        let mut m = completed_mask & !1u32;
        while m != 0 {
            let j = m.trailing_zeros() as usize;
            counts[j] += 1;
            deltas[j].push(completed_deltas[j]);
            m &= m - 1;
        }
    }
}

fn aggregate_step_results(
    specs: &[FunnelStepSpec],
    outcomes: &[ActorFunnelOutcome],
) -> Vec<FunnelStepResult> {
    let refs: Vec<&ActorFunnelOutcome> = outcomes.iter().collect();
    aggregate_step_results_refs(specs, &refs)
}

fn aggregate_step_results_refs(
    specs: &[FunnelStepSpec],
    outcomes: &[&ActorFunnelOutcome],
) -> Vec<FunnelStepResult> {
    let k = specs.len();
    let mut counts = vec![0u64; k];
    let mut deltas: Vec<Vec<f64>> = vec![Vec::new(); k];

    for o in outcomes {
        for j in 0..k {
            if let Some(d) = o.reached_deltas[j] {
                counts[j] += 1;
                if j >= 1 {
                    deltas[j].push(d);
                }
            }
        }
    }

    build_step_results_from_counts_and_deltas(specs, &counts, &mut deltas)
}

fn build_step_results_from_counts_and_deltas(
    specs: &[FunnelStepSpec],
    counts: &[u64],
    deltas: &mut [Vec<f64>],
) -> Vec<FunnelStepResult> {
    let k = specs.len();
    let start_count = counts[0];
    let mut out = Vec::with_capacity(k);
    for (j, spec) in specs.iter().enumerate() {
        let count = counts[j];
        let rate_start = if start_count == 0 {
            0.0
        } else {
            (count as f64 / start_count as f64) * 100.0
        };
        let rate_prev = if j == 0 {
            if count == 0 {
                0.0
            } else {
                100.0
            }
        } else if counts[j - 1] == 0 {
            0.0
        } else {
            (count as f64 / counts[j - 1] as f64) * 100.0
        };

        let (avg, median, p90) = if j == 0 || deltas[j].is_empty() {
            (None, None, None)
        } else {
            let sorted = &mut deltas[j];
            sorted.sort_by(f64::total_cmp);
            let avg_v = sorted.iter().sum::<f64>() / (sorted.len() as f64);
            let med_v = percentile_r7(sorted, 0.50);
            let p90_v = percentile_r7(sorted, 0.90);
            (Some(avg_v), med_v, p90_v)
        };

        out.push(FunnelStepResult {
            step_index: j,
            event: spec.event.clone(),
            name: spec.name.clone().unwrap_or_else(|| spec.event.clone()),
            count,
            conversion_rate_from_start: rate_start,
            conversion_rate_from_previous: rate_prev,
            conversion_rate: rate_start,
            avg_time_to_convert_ms: avg,
            median_time_to_convert_ms: median,
            p90_time_to_convert_ms: p90,
            avg_time_to_convert_seconds: avg.map(|ms| ms / 1000.0),
            median_time_to_convert_seconds: median.map(|ms| ms / 1000.0),
        });
    }
    out
}
