//! Cohort Retention (`POST /api/admin/projects/{pid}/analytics/retention` + alias `/retention`).
//!
//! Supports:
//! - UTC calendar buckets: `Day`, `Week` (Monday-start ISO), `Month`
//! - `FirstTime` (strictly excluding actors with prior `target_event` at `ts_ms < from_ms`) & `Recurring`
//! - `Fixed` (exact bucket `c + k`) & `Rolling` (on-or-after `>= c + k`, guaranteed monotonic)

use crate::analytics::{
    bucket_end_ms, bucket_for_ts, bucket_label, enumerate_buckets, AnalyticsPropertyFilter,
    DateRange, DenseSlotMap, PrecomputedFilterPlan, TimeInterval,
};
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{PersonMergeResolver, Storage};
use chrono::{DateTime, Utc};
use ratata_core::{GroupId, PersonId, ProjectId};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

const DEFAULT_PERIODS_COUNT: usize = 8;
const MAX_PERIODS_COUNT: usize = 60;

/// Cohort membership semantics for retention queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetentionType {
    #[default]
    FirstTime,
    Recurring,
}

/// Return-window semantics for retention matrices.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetentionWindowType {
    #[default]
    Fixed,
    Rolling,
}

/// Request payload for `query_retention`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetentionQuery {
    pub target_event: String,
    #[serde(default)]
    pub returning_event: Option<String>,
    pub range: DateRange,
    #[serde(default)]
    pub period: TimeInterval,
    #[serde(default = "default_periods_count")]
    pub periods_count: usize,
    #[serde(default)]
    pub retention_type: RetentionType,
    #[serde(default)]
    pub window_type: RetentionWindowType,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

fn default_periods_count() -> usize {
    DEFAULT_PERIODS_COUNT
}

/// Single cohort row in the retention heatmap matrix.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RetentionCohortRow {
    pub date: String,
    pub size: u64,
    pub counts: Vec<u64>,
    pub percentages: Vec<f64>,
}

/// Full cohort retention response payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RetentionResponse {
    pub target_event: String,
    pub returning_event: String,
    pub period: TimeInterval,
    pub retention_type: RetentionType,
    pub window_type: RetentionWindowType,
    pub cohorts: Vec<RetentionCohortRow>,
}

impl Storage {
    /// Computes a UTC calendar cohort retention matrix using covering scans on `idx_events_proj_type_ts`.
    pub fn query_retention(
        &self,
        project_id: ProjectId,
        query: &RetentionQuery,
        now: DateTime<Utc>,
    ) -> Result<RetentionResponse, StorageError> {
        let target_event = query.target_event.trim();
        if target_event.is_empty() {
            return Err(StorageError::InvalidInput(
                "target_event must not be empty".to_owned(),
            ));
        }
        let returning_event = query
            .returning_event
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(target_event);

        let periods_count = query.periods_count.clamp(1, MAX_PERIODS_COUNT);
        let cohort_buckets =
            enumerate_buckets(query.period, query.range.from_ms, query.range.to_ms);

        let empty_response = || RetentionResponse {
            target_event: target_event.to_owned(),
            returning_event: returning_event.to_owned(),
            period: query.period,
            retention_type: query.retention_type,
            window_type: query.window_type,
            cohorts: cohort_buckets
                .iter()
                .map(|&b| RetentionCohortRow {
                    date: bucket_label(query.period, b),
                    size: 0,
                    counts: vec![0; periods_count],
                    percentages: vec![0.0; periods_count],
                })
                .collect(),
        };

        if cohort_buckets.is_empty() {
            return Ok(empty_response());
        }

        self.with_cross_db_reader_snapshot(|conn| {
            let target_eid: Option<i64> = conn
                .query_row(
                    "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                    params![project_id, target_event],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(target_eid) = target_eid else {
                return Ok(empty_response());
            };

            let return_eid: Option<i64> = if returning_event == target_event {
                Some(target_eid)
            } else {
                conn.query_row(
                    "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                    params![project_id, returning_event],
                    |r| r.get(0),
                )
                .optional()?
            };

            let filter_plan =
                PrecomputedFilterPlan::build(conn, project_id, &query.filters, now)?;
            let needs_props = filter_plan.needs_props();
            let needs_groups = filter_plan.needs_groups();
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            let b0 = cohort_buckets[0];
            let n_cohorts = cohort_buckets.len();

            // Fast Path A: FirstTime retention without event-property or group filters.
            // Reads cohort anchors directly from `core.db.person_event_first_seen` via covering
            // index `idx_pefs_proj_ename_ts` (eliminating the full historical `< from_ms` events scan!)
            // and tracks returning periods in compact `DenseSlotMap` + `Vec<u64>` state.
            if query.retention_type == RetentionType::FirstTime && !needs_props && !needs_groups {
                let mut slots = DenseSlotMap::default();
                let mut cohort_idx: Vec<u32> = Vec::new();
                let mut min_pop_b = i64::MAX;
                let mut max_pop_b = i64::MIN;

                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT person_id, first_ts_ms
                         FROM person_event_first_seen INDEXED BY idx_pefs_proj_ename_ts
                         WHERE event_name_id = ?1 AND project_id = ?2
                           AND first_ts_ms >= ?3 AND first_ts_ms <= ?4",
                    )?;
                    let mut rows = stmt.query(params![
                        target_eid,
                        project_id,
                        query.range.from_ms,
                        query.range.to_ms
                    ])?;
                    while let Some(r) = rows.next()? {
                        let raw_pid: PersonId = r.get(0)?;
                        let first_ts_ms: i64 = r.get(1)?;
                        let pid = merge_resolver.resolve(conn, raw_pid)?;
                        if !filter_plan.matches_actor_and_groups(pid, &[None; 5]) {
                            continue;
                        }
                        let c = bucket_for_ts(query.period, first_ts_ms);
                        if c < b0 {
                            continue;
                        }
                        let ci = (c - b0) as usize;
                        if ci >= n_cohorts {
                            continue;
                        }
                        if let Some(existing_slot) = slots.get(pid) {
                            let ci_u32 = ci as u32;
                            if ci_u32 < cohort_idx[existing_slot] {
                                cohort_idx[existing_slot] = ci_u32;
                            }
                        } else {
                            let slot = cohort_idx.len() as u32;
                            slots.insert(pid, slot);
                            cohort_idx.push(ci as u32);
                        }
                        min_pop_b = min_pop_b.min(c);
                        max_pop_b = max_pop_b.max(c);
                    }
                }

                let mut ret_state: Vec<u64> = vec![0u64; cohort_idx.len()];
                if !cohort_idx.is_empty() && periods_count > 1 {
                    if let Some(ret_eid) = return_eid {
                        let ret_start_ms = bucket_end_ms(query.period, min_pop_b)
                            .saturating_add(1)
                            .max(query.range.from_ms);
                        let max_obs_end_ms = match query.window_type {
                            RetentionWindowType::Fixed => bucket_end_ms(
                                query.period,
                                max_pop_b.saturating_add(periods_count as i64 - 1),
                            ),
                            RetentionWindowType::Rolling => i64::MAX,
                        };
                        if ret_start_ms <= max_obs_end_ms {
                            let mut stmt = conn.prepare_cached(
                                "SELECT ts_ms, person_id
                                 FROM events_db.events
                                 WHERE project_id = ?1 AND event_name_id = ?2
                                   AND ts_ms >= ?3 AND ts_ms <= ?4",
                            )?;
                            let mut rows = stmt.query(params![
                                project_id,
                                ret_eid,
                                ret_start_ms,
                                max_obs_end_ms
                            ])?;
                            while let Some(r) = rows.next()? {
                                let ts_ms: i64 = r.get(0)?;
                                let raw_pid: PersonId = r.get(1)?;
                                let pid = merge_resolver.resolve(conn, raw_pid)?;
                                let Some(slot) = slots.get(pid) else {
                                    continue;
                                };
                                let b = bucket_for_ts(query.period, ts_ms);
                                let c = b0 + i64::from(cohort_idx[slot]);
                                if b <= c {
                                    continue;
                                }
                                let diff = b - c;
                                match query.window_type {
                                    RetentionWindowType::Fixed => {
                                        if diff < periods_count as i64 {
                                            ret_state[slot] |= 1u64 << (diff as u32);
                                        }
                                    }
                                    RetentionWindowType::Rolling => {
                                        let k = diff.min((periods_count - 1) as i64) as u64;
                                        if k > ret_state[slot] {
                                            ret_state[slot] = k;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let mut counts_by_cohort = vec![vec![0u64; periods_count]; n_cohorts];
                for (slot, &ci_u32) in cohort_idx.iter().enumerate() {
                    let ci = ci_u32 as usize;
                    counts_by_cohort[ci][0] += 1;
                    let st = ret_state[slot];
                    if st != 0 {
                        match query.window_type {
                            RetentionWindowType::Fixed => {
                                let mut m = st;
                                while m != 0 {
                                    let k = m.trailing_zeros() as usize;
                                    counts_by_cohort[ci][k] += 1;
                                    m &= m - 1;
                                }
                            }
                            RetentionWindowType::Rolling => {
                                for count_slot in &mut counts_by_cohort[ci][1..=(st as usize)] {
                                    *count_slot += 1;
                                }
                            }
                        }
                    }
                }

                return Ok(build_retention_response(
                    target_event,
                    returning_event,
                    query,
                    &cohort_buckets,
                    counts_by_cohort,
                ));
            }

            // Fast Path B: Recurring retention without event-property or group filters when cohorts
            // fit in a 64-bit mask (and for Fixed, cohort + period horizon fits in 128 bits).
            if query.retention_type == RetentionType::Recurring
                && !needs_props
                && !needs_groups
                && n_cohorts <= 64
                && (query.window_type == RetentionWindowType::Rolling
                    || n_cohorts + periods_count <= 128)
            {
                let mut slots = DenseSlotMap::default();
                let mut cohort_masks: Vec<u64> = Vec::new();
                let mut min_pop_b = i64::MAX;
                let mut max_pop_b = i64::MIN;

                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT ts_ms, person_id
                         FROM events_db.events
                         WHERE project_id = ?1 AND event_name_id = ?2
                           AND ts_ms >= ?3 AND ts_ms <= ?4",
                    )?;
                    let mut rows = stmt.query(params![
                        project_id,
                        target_eid,
                        query.range.from_ms,
                        query.range.to_ms
                    ])?;
                    while let Some(r) = rows.next()? {
                        let ts_ms: i64 = r.get(0)?;
                        if ts_ms > query.range.to_ms {
                            continue;
                        }
                        let raw_pid: PersonId = r.get(1)?;
                        let pid = merge_resolver.resolve(conn, raw_pid)?;
                        if !filter_plan.matches_actor_and_groups(pid, &[None; 5]) {
                            continue;
                        }
                        let b = bucket_for_ts(query.period, ts_ms);
                        if b < b0 {
                            continue;
                        }
                        let ci = (b - b0) as usize;
                        if ci >= n_cohorts {
                            continue;
                        }
                        let slot = match slots.get(pid) {
                            Some(s) => s,
                            None => {
                                let s = cohort_masks.len();
                                slots.insert(pid, s as u32);
                                cohort_masks.push(0u64);
                                s
                            }
                        };
                        cohort_masks[slot] |= 1u64 << (ci as u32);
                        min_pop_b = min_pop_b.min(b);
                        max_pop_b = max_pop_b.max(b);
                    }
                }

                let mut counts_by_cohort = vec![vec![0u64; periods_count]; n_cohorts];
                match query.window_type {
                    RetentionWindowType::Fixed => {
                        let mut ret_masks: Vec<u128> = vec![0u128; cohort_masks.len()];
                        if !cohort_masks.is_empty() && periods_count > 1 {
                            if let Some(ret_eid) = return_eid {
                                let ret_start_ms = bucket_end_ms(query.period, min_pop_b)
                                    .saturating_add(1)
                                    .max(query.range.from_ms);
                                let max_obs_end_ms = bucket_end_ms(
                                    query.period,
                                    max_pop_b.saturating_add(periods_count as i64 - 1),
                                );
                                if ret_start_ms <= max_obs_end_ms {
                                    let max_off = n_cohorts + periods_count - 1;
                                    let mut stmt = conn.prepare_cached(
                                        "SELECT ts_ms, person_id
                                         FROM events_db.events
                                         WHERE project_id = ?1 AND event_name_id = ?2
                                           AND ts_ms >= ?3 AND ts_ms <= ?4",
                                    )?;
                                    let mut rows = stmt.query(params![
                                        project_id,
                                        ret_eid,
                                        ret_start_ms,
                                        max_obs_end_ms
                                    ])?;
                                    while let Some(r) = rows.next()? {
                                        let ts_ms: i64 = r.get(0)?;
                                        let raw_pid: PersonId = r.get(1)?;
                                        let pid = merge_resolver.resolve(conn, raw_pid)?;
                                        let Some(slot) = slots.get(pid) else {
                                            continue;
                                        };
                                        let b = bucket_for_ts(query.period, ts_ms);
                                        if b <= b0 {
                                            continue;
                                        }
                                        let off = (b - b0) as usize;
                                        if off < max_off {
                                            ret_masks[slot] |= 1u128 << (off as u32);
                                        }
                                    }
                                }
                            }
                        }

                        let period_window_mask: u128 =
                            ((1u128 << (periods_count as u32)) - 1) & !1u128;
                        for (slot, &cm_init) in cohort_masks.iter().enumerate() {
                            let mut cm = cm_init;
                            let rm = ret_masks[slot];
                            while cm != 0 {
                                let ci = cm.trailing_zeros() as usize;
                                counts_by_cohort[ci][0] += 1;
                                let mut m = (rm >> (ci as u32)) & period_window_mask;
                                while m != 0 {
                                    let k = m.trailing_zeros() as usize;
                                    counts_by_cohort[ci][k] += 1;
                                    m &= m - 1;
                                }
                                cm &= cm - 1;
                            }
                        }
                    }
                    RetentionWindowType::Rolling => {
                        let mut max_ret_bucket: Vec<i64> = vec![i64::MIN; cohort_masks.len()];
                        if !cohort_masks.is_empty() && periods_count > 1 {
                            if let Some(ret_eid) = return_eid {
                                let ret_start_ms = bucket_end_ms(query.period, min_pop_b)
                                    .saturating_add(1)
                                    .max(query.range.from_ms);
                                let mut stmt = conn.prepare_cached(
                                    "SELECT ts_ms, person_id
                                     FROM events_db.events
                                     WHERE project_id = ?1 AND event_name_id = ?2
                                       AND ts_ms >= ?3 AND ts_ms <= ?4",
                                )?;
                                let mut rows = stmt.query(params![
                                    project_id,
                                    ret_eid,
                                    ret_start_ms,
                                    i64::MAX
                                ])?;
                                while let Some(r) = rows.next()? {
                                    let ts_ms: i64 = r.get(0)?;
                                    let raw_pid: PersonId = r.get(1)?;
                                    let pid = merge_resolver.resolve(conn, raw_pid)?;
                                    let Some(slot) = slots.get(pid) else {
                                        continue;
                                    };
                                    let b = bucket_for_ts(query.period, ts_ms);
                                    if b > max_ret_bucket[slot] {
                                        max_ret_bucket[slot] = b;
                                    }
                                }
                            }
                        }

                        for (slot, &cm_init) in cohort_masks.iter().enumerate() {
                            let mut cm = cm_init;
                            let max_b = max_ret_bucket[slot];
                            while cm != 0 {
                                let ci = cm.trailing_zeros() as usize;
                                counts_by_cohort[ci][0] += 1;
                                let c = b0 + ci as i64;
                                if max_b > c {
                                    let max_k =
                                        (max_b - c).min((periods_count - 1) as i64) as usize;
                                    for count_slot in &mut counts_by_cohort[ci][1..=max_k] {
                                        *count_slot += 1;
                                    }
                                }
                                cm &= cm - 1;
                            }
                        }
                    }
                }

                return Ok(build_retention_response(
                    target_event,
                    returning_event,
                    query,
                    &cohort_buckets,
                    counts_by_cohort,
                ));
            }

            let mut codec = PropsCodec::new()?;

            // General fallback path for property/group-filtered or wide Recurring queries.
            // Step 1: For FirstTime retention, collect actors with ANY prior matching target_event at ts_ms < from_ms!
            let mut prior_actors: HashSet<PersonId> = HashSet::new();
            if query.retention_type == RetentionType::FirstTime {
                if !needs_props && !needs_groups {
                    let mut stmt = conn.prepare_cached(
                        "SELECT person_id
                         FROM events_db.events
                         WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms < ?3",
                    )?;
                    let mut rows = stmt.query(params![project_id, target_eid, query.range.from_ms])?;
                    while let Some(r) = rows.next()? {
                        let raw_pid: PersonId = r.get(0)?;
                        let pid = merge_resolver.resolve(conn, raw_pid)?;
                        if filter_plan.matches_actor_and_groups(pid, &[None; 5]) {
                            prior_actors.insert(pid);
                        }
                    }
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT person_id, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                         FROM events_db.events
                         WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms < ?3",
                    )?;
                    let mut rows = stmt.query(params![project_id, target_eid, query.range.from_ms])?;
                    while let Some(r) = rows.next()? {
                        let raw_pid: PersonId = r.get(0)?;
                        let pid = merge_resolver.resolve(conn, raw_pid)?;
                        let gids: [Option<GroupId>; 5] =
                            [r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?];
                        if !filter_plan.matches_actor_and_groups(pid, &gids) {
                            continue;
                        }
                        if needs_props {
                            let blob: Vec<u8> = r.get(6)?;
                            let Ok(props) = codec.decompress_to_map(&blob) else {
                                continue;
                            };
                            if !filter_plan.matches_event_props(&props, now) {
                                continue;
                            }
                        }
                        prior_actors.insert(pid);
                    }
                }
            }

            // Step 2: Assign actors to cohort anchor buckets from target_event in [from_ms, to_ms].
            let mut cohort_members: HashMap<i64, HashMap<PersonId, i64>> = HashMap::new();
            let mut first_time_anchors: HashMap<PersonId, (i64, i64)> = HashMap::new();

            if !needs_props && !needs_groups {
                let mut stmt = conn.prepare_cached(
                    "SELECT ts_ms, person_id
                     FROM events_db.events
                     WHERE project_id = ?1 AND event_name_id = ?2
                       AND ts_ms >= ?3 AND ts_ms <= ?4",
                )?;
                let mut rows = stmt.query(params![
                    project_id,
                    target_eid,
                    query.range.from_ms,
                    query.range.to_ms
                ])?;
                while let Some(r) = rows.next()? {
                    let ts_ms: i64 = r.get(0)?;
                    let raw_pid: PersonId = r.get(1)?;
                    let pid = merge_resolver.resolve(conn, raw_pid)?;
                    if !filter_plan.matches_actor_and_groups(pid, &[None; 5]) {
                        continue;
                    }
                    let b = bucket_for_ts(query.period, ts_ms);
                    match query.retention_type {
                        RetentionType::FirstTime => {
                            if prior_actors.contains(&pid) {
                                continue;
                            }
                            first_time_anchors
                                .entry(pid)
                                .and_modify(|(cur_b, cur_ts)| {
                                    if ts_ms < *cur_ts {
                                        *cur_b = b;
                                        *cur_ts = ts_ms;
                                    }
                                })
                                .or_insert((b, ts_ms));
                        }
                        RetentionType::Recurring => {
                            cohort_members
                                .entry(b)
                                .or_default()
                                .entry(pid)
                                .and_modify(|cur_ts| *cur_ts = (*cur_ts).min(ts_ms))
                                .or_insert(ts_ms);
                        }
                    }
                }
            } else {
                let mut stmt = conn.prepare_cached(
                    "SELECT ts_ms, person_id, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                     FROM events_db.events
                     WHERE project_id = ?1 AND event_name_id = ?2
                       AND ts_ms >= ?3 AND ts_ms <= ?4",
                )?;
                let mut rows = stmt.query(params![
                    project_id,
                    target_eid,
                    query.range.from_ms,
                    query.range.to_ms
                ])?;
                while let Some(r) = rows.next()? {
                    let ts_ms: i64 = r.get(0)?;
                    let raw_pid: PersonId = r.get(1)?;
                    let pid = merge_resolver.resolve(conn, raw_pid)?;
                    let gids: [Option<GroupId>; 5] =
                        [r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?];
                    if !filter_plan.matches_actor_and_groups(pid, &gids) {
                        continue;
                    }
                    if needs_props {
                        let blob: Vec<u8> = r.get(7)?;
                        let Ok(props) = codec.decompress_to_map(&blob) else {
                            continue;
                        };
                        if !filter_plan.matches_event_props(&props, now) {
                            continue;
                        }
                    }
                    let b = bucket_for_ts(query.period, ts_ms);
                    match query.retention_type {
                        RetentionType::FirstTime => {
                            if prior_actors.contains(&pid) {
                                continue;
                            }
                            first_time_anchors
                                .entry(pid)
                                .and_modify(|(cur_b, cur_ts)| {
                                    if ts_ms < *cur_ts {
                                        *cur_b = b;
                                        *cur_ts = ts_ms;
                                    }
                                })
                                .or_insert((b, ts_ms));
                        }
                        RetentionType::Recurring => {
                            cohort_members
                                .entry(b)
                                .or_default()
                                .entry(pid)
                                .and_modify(|cur_ts| *cur_ts = (*cur_ts).min(ts_ms))
                                .or_insert(ts_ms);
                        }
                    }
                }
            }

            if query.retention_type == RetentionType::FirstTime {
                for (pid, (b, min_ts)) in first_time_anchors {
                    cohort_members.entry(b).or_default().insert(pid, min_ts);
                }
            }

            let all_cohort_actors: HashSet<PersonId> = cohort_members
                .values()
                .flat_map(|m| m.keys().copied())
                .collect();

            // Step 3: Scan returning_event ONLY tracking cohort actors.
            // - Fixed retention caps observation tightly at `last_cohort_bucket + periods_count - 1`.
            // - Rolling (unbounded / on-or-after) retention scans all returning events with
            //   `ts_ms >= from_ms` so every cohort row is strictly independent of `range.to_ms`!
            let mut returns_by_actor: HashMap<PersonId, BTreeMap<i64, i64>> = HashMap::new();
            if !all_cohort_actors.is_empty() {
                if let Some(ret_eid) = return_eid {
                    let max_obs_end_ms = match query.window_type {
                        RetentionWindowType::Fixed => {
                            let last_cohort_bucket = *cohort_buckets.last().expect("non-empty");
                            bucket_end_ms(
                                query.period,
                                last_cohort_bucket.saturating_add(periods_count as i64 - 1),
                            )
                        }
                        RetentionWindowType::Rolling => i64::MAX,
                    };

                    if !needs_props && !needs_groups {
                        let mut stmt = conn.prepare_cached(
                            "SELECT ts_ms, person_id
                             FROM events_db.events
                             WHERE project_id = ?1 AND event_name_id = ?2
                               AND ts_ms >= ?3 AND ts_ms <= ?4",
                        )?;
                        let mut rows = stmt.query(params![
                            project_id,
                            ret_eid,
                            query.range.from_ms,
                            max_obs_end_ms
                        ])?;
                        while let Some(r) = rows.next()? {
                            let ts_ms: i64 = r.get(0)?;
                            let raw_pid: PersonId = r.get(1)?;
                            let pid = merge_resolver.resolve(conn, raw_pid)?;
                            if !all_cohort_actors.contains(&pid) {
                                continue;
                            }
                            let b = bucket_for_ts(query.period, ts_ms);
                            returns_by_actor
                                .entry(pid)
                                .or_default()
                                .entry(b)
                                .and_modify(|m| *m = (*m).max(ts_ms))
                                .or_insert(ts_ms);
                        }
                    } else {
                        let mut stmt = conn.prepare_cached(
                            "SELECT ts_ms, person_id, group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                             FROM events_db.events
                             WHERE project_id = ?1 AND event_name_id = ?2
                               AND ts_ms >= ?3 AND ts_ms <= ?4",
                        )?;
                        let mut rows = stmt.query(params![
                            project_id,
                            ret_eid,
                            query.range.from_ms,
                            max_obs_end_ms
                        ])?;
                        while let Some(r) = rows.next()? {
                            let ts_ms: i64 = r.get(0)?;
                            let raw_pid: PersonId = r.get(1)?;
                            let pid = merge_resolver.resolve(conn, raw_pid)?;
                            if !all_cohort_actors.contains(&pid) {
                                continue;
                            }
                            let gids: [Option<GroupId>; 5] =
                                [r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?];
                            if !filter_plan.matches_actor_and_groups(pid, &gids) {
                                continue;
                            }
                            if needs_props {
                                let blob: Vec<u8> = r.get(7)?;
                                let Ok(props) = codec.decompress_to_map(&blob) else {
                                    continue;
                                };
                                if !filter_plan.matches_event_props(&props, now) {
                                    continue;
                                }
                            }
                            let b = bucket_for_ts(query.period, ts_ms);
                            returns_by_actor
                                .entry(pid)
                                .or_default()
                                .entry(b)
                                .and_modify(|m| *m = (*m).max(ts_ms))
                                .or_insert(ts_ms);
                        }
                    }
                }
            }

            // Step 4: Assemble exact retention matrix.
            let mut cohorts = Vec::with_capacity(cohort_buckets.len());
            for &c in &cohort_buckets {
                let members = cohort_members.get(&c);
                let size = members.map_or(0, HashMap::len) as u64;
                let mut counts = vec![0u64; periods_count];
                counts[0] = size;

                if let Some(members_map) = members {
                    for (&pid, &anchor_ts_ms) in members_map {
                        let Some(ret_map) = returns_by_actor.get(&pid) else {
                            continue;
                        };
                        match query.window_type {
                            RetentionWindowType::Fixed => {
                                for (k, count_slot) in counts.iter_mut().enumerate().skip(1) {
                                    let target_bucket = c.saturating_add(k as i64);
                                    if ret_map
                                        .get(&target_bucket)
                                        .is_some_and(|&max_ts| max_ts >= anchor_ts_ms)
                                    {
                                        *count_slot += 1;
                                    }
                                }
                            }
                            RetentionWindowType::Rolling => {
                                let max_valid_bucket = ret_map
                                    .iter()
                                    .rev()
                                    .find(|&(&b, &max_ts)| b > c && max_ts >= anchor_ts_ms)
                                    .map(|(&b, _)| b);
                                if let Some(max_b) = max_valid_bucket {
                                    let max_k = ((max_b - c)
                                        .min((periods_count - 1) as i64))
                                        as usize;
                                    for count_slot in counts.iter_mut().take(max_k + 1).skip(1) {
                                        *count_slot += 1;
                                    }
                                }
                            }
                        }
                    }
                }

                let percentages: Vec<f64> = counts
                    .iter()
                    .map(|&cnt| {
                        if size == 0 {
                            0.0
                        } else {
                            (cnt as f64 / size as f64) * 100.0
                        }
                    })
                    .collect();

                cohorts.push(RetentionCohortRow {
                    date: bucket_label(query.period, c),
                    size,
                    counts,
                    percentages,
                });
            }

            Ok(RetentionResponse {
                target_event: target_event.to_owned(),
                returning_event: returning_event.to_owned(),
                period: query.period,
                retention_type: query.retention_type,
                window_type: query.window_type,
                cohorts,
            })
        })
    }
}

fn build_retention_response(
    target_event: &str,
    returning_event: &str,
    query: &RetentionQuery,
    cohort_buckets: &[i64],
    counts_by_cohort: Vec<Vec<u64>>,
) -> RetentionResponse {
    let cohorts = cohort_buckets
        .iter()
        .zip(counts_by_cohort)
        .map(|(&c, counts)| {
            let size = counts[0];
            let percentages: Vec<f64> = counts
                .iter()
                .map(|&cnt| {
                    if size == 0 {
                        0.0
                    } else {
                        (cnt as f64 / size as f64) * 100.0
                    }
                })
                .collect();
            RetentionCohortRow {
                date: bucket_label(query.period, c),
                size,
                counts,
                percentages,
            }
        })
        .collect();

    RetentionResponse {
        target_event: target_event.to_owned(),
        returning_event: returning_event.to_owned(),
        period: query.period,
        retention_type: query.retention_type,
        window_type: query.window_type,
        cohorts,
    }
}
