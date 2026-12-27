//! Product Analytics Trends (`GET/POST /api/admin/projects/{pid}/analytics/trends`).
//!
//! Fast paths:
//! 1. `Total` with no breakdown/filters -> `daily_event_rollups` (`< 2 ms`, works past 90d!).
//! 2. `UniqueUsers`/`Dau` with `event == None`, `interval == Day`, no breakdown/filters -> `daily_person_rollups` (`< 10 ms`).
//! 3. `UniqueUsers`/`Dau` with `event == Some(e)` and no event-property filters -> covering scan of `idx_events_proj_type_ts`.
//! 4. Numeric math (`Sum`/`Avg`/`Min`/`Max`/`P50`/`P90`/`P99`), `UniqueGroups`, breakdowns, and filters ->
//!    range-seek `idx_events_proj_type_ts`, decompressing `props_zstd` ONLY when an event property is referenced!

use crate::analytics::{
    bitmap_blob_count_ones, bucket_for_ts, bucket_label, enumerate_buckets, percentile_r7,
    AnalyticsPropertyFilter, BreakdownLookup, BreakdownType, DateRange, PrecomputedFilterPlan,
    TimeInterval,
};
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{PersonMergeResolver, Storage};
use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use ratata_core::{GroupId, GroupTypeIndex, PersonId, ProjectId};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Aggregation math supported by Trends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrendsMath {
    #[default]
    Total,
    #[serde(alias = "dau")]
    UniqueUsers,
    UniqueGroups,
    Sum,
    Avg,
    Min,
    Max,
    P50,
    P90,
    P99,
}

impl TrendsMath {
    fn needs_math_property(self) -> bool {
        matches!(
            self,
            Self::Sum | Self::Avg | Self::Min | Self::Max | Self::P50 | Self::P90 | Self::P99
        )
    }
}

/// Query parameters for `query_trends`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrendsQuery {
    /// Target event name (`None` or `Some("*")` aggregates all project events).
    pub event: Option<String>,
    pub range: DateRange,
    #[serde(default)]
    pub interval: TimeInterval,
    #[serde(default)]
    pub math: TrendsMath,
    pub math_group_type_index: Option<GroupTypeIndex>,
    pub math_property: Option<String>,
    pub breakdown: Option<String>,
    #[serde(default)]
    pub breakdown_type: BreakdownType,
    pub breakdown_group_type_index: Option<GroupTypeIndex>,
    pub breakdown_limit: Option<usize>,
    #[serde(default)]
    pub filters: Vec<AnalyticsPropertyFilter>,
}

/// Single time series in a Trends response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrendSeries {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub breakdown_value: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    pub data: Vec<f64>,
    pub total: f64,
}

/// Trends query response payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TrendsResponse {
    pub event: Option<String>,
    pub interval: TimeInterval,
    pub math: TrendsMath,
    pub labels: Vec<String>,
    pub series: Vec<TrendSeries>,
}

enum BucketAcc {
    Count(u64),
    UniqueActors(HashSet<i64>),
    Values(Vec<f64>),
}

impl BucketAcc {
    fn new_for(math: TrendsMath) -> Self {
        match math {
            TrendsMath::Total => Self::Count(0),
            TrendsMath::UniqueUsers | TrendsMath::UniqueGroups => {
                Self::UniqueActors(HashSet::new())
            }
            TrendsMath::Sum
            | TrendsMath::Avg
            | TrendsMath::Min
            | TrendsMath::Max
            | TrendsMath::P50
            | TrendsMath::P90
            | TrendsMath::P99 => Self::Values(Vec::new()),
        }
    }

    fn finalize(self, math: TrendsMath) -> f64 {
        match (self, math) {
            (Self::Count(c), _) => c as f64,
            (Self::UniqueActors(set), _) => set.len() as f64,
            (Self::Values(mut vals), m) => {
                if vals.is_empty() {
                    return 0.0;
                }
                match m {
                    TrendsMath::Sum => vals.iter().sum(),
                    TrendsMath::Avg => vals.iter().sum::<f64>() / (vals.len() as f64),
                    TrendsMath::Min => vals.iter().copied().fold(f64::INFINITY, f64::min),
                    TrendsMath::Max => vals.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                    TrendsMath::P50 => {
                        vals.sort_by(f64::total_cmp);
                        percentile_r7(&vals, 0.50).unwrap_or(0.0)
                    }
                    TrendsMath::P90 => {
                        vals.sort_by(f64::total_cmp);
                        percentile_r7(&vals, 0.90).unwrap_or(0.0)
                    }
                    TrendsMath::P99 => {
                        vals.sort_by(f64::total_cmp);
                        percentile_r7(&vals, 0.99).unwrap_or(0.0)
                    }
                    _ => 0.0,
                }
            }
        }
    }
}

impl Storage {
    /// Executes a Product Analytics Trends query with rollup & covering-index fast paths.
    pub fn query_trends(
        &self,
        project_id: ProjectId,
        query: &TrendsQuery,
        now: DateTime<Utc>,
    ) -> Result<TrendsResponse, StorageError> {
        if query.math.needs_math_property()
            && query
                .math_property
                .as_deref()
                .map(str::trim)
                .is_none_or(str::is_empty)
        {
            return Err(StorageError::InvalidInput(
                "math_property is required for sum/avg/min/max/percentile trends".to_owned(),
            ));
        }
        if let Some(gti) = query.math_group_type_index {
            if gti >= 5 {
                return Err(StorageError::InvalidInput(
                    "math_group_type_index must be in 0..=4".to_owned(),
                ));
            }
        }

        let target_event = query
            .event
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "*");
        let buckets = enumerate_buckets(query.interval, query.range.from_ms, query.range.to_ms);
        let labels: Vec<String> = buckets
            .iter()
            .map(|&b| bucket_label(query.interval, b))
            .collect();
        let bucket_to_pos: HashMap<i64, usize> = buckets
            .iter()
            .enumerate()
            .map(|(idx, &b)| (b, idx))
            .collect();
        let n_buckets = buckets.len();
        let breakdown_limit = query.breakdown_limit.unwrap_or(25).clamp(1, 100);
        let breakdown_key = query
            .breakdown
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let has_breakdown = breakdown_key.is_some();
        let has_filters = !query.filters.is_empty();

        // Fast Path 1: Total count with no breakdown & no filters -> core.db-only daily_event_rollups (< 2 ms)
        if query.math == TrendsMath::Total && !has_breakdown && !has_filters {
            return self.with_reader_snapshot(|conn| {
                let from_day = query.range.from_day_str();
                let to_day = query.range.to_day_str();
                let mut counts = vec![0u64; n_buckets];

                if let Some(ev_name) = target_event {
                    let eid: Option<i64> = conn
                        .query_row(
                            "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                            params![project_id, ev_name],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if let Some(eid) = eid {
                        let mut stmt = conn.prepare_cached(
                            "SELECT day, event_count
                             FROM daily_event_rollups
                             WHERE project_id = ?1 AND event_name_id = ?2
                               AND day BETWEEN ?3 AND ?4",
                        )?;
                        let mut rows = stmt.query(params![
                            project_id,
                            eid,
                            from_day.as_str(),
                            to_day.as_str()
                        ])?;
                        while let Some(r) = rows.next()? {
                            let day: String = r.get(0)?;
                            let cnt = r.get::<_, i64>(1)?.max(0) as u64;
                            if let Some(b) = day_str_to_bucket(query.interval, &day) {
                                if let Some(&pos) = bucket_to_pos.get(&b) {
                                    counts[pos] += cnt;
                                }
                            }
                        }
                    }
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT day, SUM(event_count)
                         FROM daily_event_rollups
                         WHERE project_id = ?1 AND day BETWEEN ?2 AND ?3
                         GROUP BY day",
                    )?;
                    let mut rows =
                        stmt.query(params![project_id, from_day.as_str(), to_day.as_str()])?;
                    while let Some(r) = rows.next()? {
                        let day: String = r.get(0)?;
                        let cnt = r.get::<_, i64>(1)?.max(0) as u64;
                        if let Some(b) = day_str_to_bucket(query.interval, &day) {
                            if let Some(&pos) = bucket_to_pos.get(&b) {
                                counts[pos] += cnt;
                            }
                        }
                    }
                }

                let data: Vec<f64> = counts.into_iter().map(|c| c as f64).collect();
                let total: f64 = data.iter().sum();
                let series_labels = labels.clone();
                Ok(TrendsResponse {
                    event: target_event.map(ToOwned::to_owned),
                    interval: query.interval,
                    math: query.math,
                    labels,
                    series: vec![TrendSeries {
                        breakdown_value: None,
                        labels: series_labels,
                        data,
                        total,
                    }],
                })
            });
        }

        // Fast Path 2: UniqueUsers across all events, interval == Day, no breakdown & no filters -> core.db-only daily_person_rollups
        if query.math == TrendsMath::UniqueUsers
            && target_event.is_none()
            && query.interval == TimeInterval::Day
            && !has_breakdown
            && !has_filters
        {
            return self.with_reader_snapshot(|conn| {
                let from_ep = query.range.from_day_epoch();
                let to_ep = query.range.to_day_epoch();
                let mut counts = vec![0u64; n_buckets];
                let dirty_days: HashSet<i64> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT day_epoch
                         FROM daily_person_bitmap_dirty
                         WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                    )?;
                    let rows = stmt
                        .query_map(params![project_id, from_ep, to_ep], |r| r.get(0))?
                        .collect::<Result<HashSet<i64>, _>>()?;
                    rows
                };

                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT day_epoch, bitmap
                         FROM daily_person_bitmaps
                         WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                    )?;
                    let mut rows = stmt.query(params![project_id, from_ep, to_ep])?;
                    while let Some(r) = rows.next()? {
                        let ep: i64 = r.get(0)?;
                        if dirty_days.contains(&ep) {
                            continue;
                        }
                        if let Some(&pos) = bucket_to_pos.get(&ep) {
                            let blob = r.get_ref(1)?.as_bytes().map_err(|e| {
                                rusqlite::Error::FromSqlConversionFailure(
                                    1,
                                    rusqlite::types::Type::Blob,
                                    Box::new(e),
                                )
                            })?;
                            counts[pos] += bitmap_blob_count_ones(blob);
                        }
                    }
                }

                if !dirty_days.is_empty() {
                    let mut stmt = conn.prepare_cached(
                        "SELECT COUNT(*)
                         FROM daily_person_rollups NOT INDEXED
                         WHERE project_id = ?1 AND day_epoch = ?2",
                    )?;
                    for ep in dirty_days {
                        if let Some(&pos) = bucket_to_pos.get(&ep) {
                            let cnt: i64 = stmt.query_row(params![project_id, ep], |r| r.get(0))?;
                            counts[pos] = cnt.max(0) as u64;
                        }
                    }
                }
                let data: Vec<f64> = counts.into_iter().map(|c| c as f64).collect();
                let total: f64 = data.iter().sum();
                let series_labels = labels.clone();
                Ok(TrendsResponse {
                    event: None,
                    interval: query.interval,
                    math: query.math,
                    labels,
                    series: vec![TrendSeries {
                        breakdown_value: None,
                        labels: series_labels,
                        data,
                        total,
                    }],
                })
            });
        }

        self.with_cross_db_reader_snapshot(|conn| {
            // Resolve target event_name_id(s) via event_names so every scan uses idx_events_proj_type_ts (ZERO full table scan!)
            let event_name_ids: Vec<i64> = if let Some(ev_name) = target_event {
                match conn
                    .query_row(
                        "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                        params![project_id, ev_name],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()?
                {
                    Some(id) => vec![id],
                    None => Vec::new(),
                }
            } else {
                let mut stmt = conn.prepare_cached(
                    "SELECT id FROM event_names
                     WHERE project_id = ?1 AND last_seen_ms >= ?2 AND first_seen_ms <= ?3",
                )?;
                let ids = stmt
                    .query_map(
                        params![project_id, query.range.from_ms, query.range.to_ms],
                        |r| r.get(0),
                    )?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };

            if event_name_ids.is_empty() || n_buckets == 0 {
                let empty_series = if has_breakdown {
                    Vec::new()
                } else {
                    vec![TrendSeries {
                        breakdown_value: None,
                        labels: labels.clone(),
                        data: vec![0.0; n_buckets],
                        total: 0.0,
                    }]
                };
                return Ok(TrendsResponse {
                    event: target_event.map(ToOwned::to_owned),
                    interval: query.interval,
                    math: query.math,
                    labels,
                    series: empty_series,
                });
            }

            let filter_plan =
                PrecomputedFilterPlan::build(conn, project_id, &query.filters, now)?;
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

            let needs_props = filter_plan.needs_props()
                || query.math.needs_math_property()
                || breakdown_lookup
                    .as_ref()
                    .is_some_and(BreakdownLookup::needs_props);
            let needs_groups = filter_plan.needs_groups()
                || query.math == TrendsMath::UniqueGroups
                || breakdown_lookup
                    .as_ref()
                    .is_some_and(BreakdownLookup::needs_groups);

            let math_prop_key = query.math_property.as_deref().map(str::trim);
            let math_gti = usize::from(query.math_group_type_index.unwrap_or(0));

            let mut acc_by_breakdown: HashMap<Option<String>, Vec<BucketAcc>> = HashMap::new();
            if !has_breakdown {
                acc_by_breakdown.insert(
                    None,
                    (0..n_buckets).map(|_| BucketAcc::new_for(query.math)).collect(),
                );
            }

            let mut codec = PropsCodec::new()?;
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            for eid in event_name_ids {
                if !needs_props && !needs_groups {
                    // Pure covering-index scan via idx_events_proj_type_ts (zero main-table fetch, zero Zstd!)
                    let mut stmt = conn.prepare_cached(
                        "SELECT ts_ms, person_id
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
                        let ts_ms: i64 = r.get(0)?;
                        let raw_person_id: PersonId = r.get(1)?;
                        let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                        if !filter_plan.matches_actor_and_groups(person_id, &[None; 5]) {
                            continue;
                        }
                        let b = bucket_for_ts(query.interval, ts_ms);
                        let Some(&pos) = bucket_to_pos.get(&b) else {
                            continue;
                        };
                        let bkey = breakdown_lookup
                            .as_ref()
                            .map(|bl| bl.resolve(person_id, &[None; 5], None));
                        let buckets_vec = acc_by_breakdown.entry(bkey).or_insert_with(|| {
                            (0..n_buckets).map(|_| BucketAcc::new_for(query.math)).collect()
                        });
                        match &mut buckets_vec[pos] {
                            BucketAcc::Count(c) => *c += 1,
                            BucketAcc::UniqueActors(set) => {
                                set.insert(person_id);
                            }
                            BucketAcc::Values(_) => {}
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
                        eid,
                        query.range.from_ms,
                        query.range.to_ms
                    ])?;
                    while let Some(r) = rows.next()? {
                        let ts_ms: i64 = r.get(0)?;
                        let raw_person_id: PersonId = r.get(1)?;
                        let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                        let group_ids: [Option<GroupId>; 5] =
                            [r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?];
                        if !filter_plan.matches_actor_and_groups(person_id, &group_ids) {
                            continue;
                        }
                        let b = bucket_for_ts(query.interval, ts_ms);
                        let Some(&pos) = bucket_to_pos.get(&b) else {
                            continue;
                        };

                        let props_opt = if needs_props {
                            let blob: Vec<u8> = r.get(7)?;
                            let Ok(props) = codec.decompress_to_map(&blob) else {
                                continue;
                            };
                            if !filter_plan.matches_event_props(&props, now) {
                                continue;
                            }
                            Some(props)
                        } else {
                            None
                        };

                        let math_val_opt = if query.math.needs_math_property() {
                            let Some(val) = math_prop_key
                                .and_then(|pk| props_opt.as_ref().and_then(|p| p.get(pk)))
                                .and_then(extract_finite_f64)
                            else {
                                continue;
                            };
                            Some(val)
                        } else {
                            None
                        };

                        let group_actor = if query.math == TrendsMath::UniqueGroups {
                            let Some(gid) = group_ids[math_gti] else {
                                continue;
                            };
                            Some(gid)
                        } else {
                            None
                        };

                        let bkey = breakdown_lookup
                            .as_ref()
                            .map(|bl| bl.resolve(person_id, &group_ids, props_opt.as_ref()));
                        let buckets_vec = acc_by_breakdown.entry(bkey).or_insert_with(|| {
                            (0..n_buckets).map(|_| BucketAcc::new_for(query.math)).collect()
                        });

                        match &mut buckets_vec[pos] {
                            BucketAcc::Count(c) => *c += 1,
                            BucketAcc::UniqueActors(set) => {
                                if let Some(gid) = group_actor {
                                    set.insert(gid);
                                } else {
                                    set.insert(person_id);
                                }
                            }
                            BucketAcc::Values(vals) => {
                                if let Some(v) = math_val_opt {
                                    vals.push(v);
                                }
                            }
                        }
                    }
                }
            }

            let mut series: Vec<TrendSeries> = acc_by_breakdown
                .into_iter()
                .map(|(breakdown_value, accs)| {
                    finalize_series(query.math, breakdown_value, accs, &labels)
                })
                .collect();

            if has_breakdown {
                series.sort_by(|a, b| {
                    b.total
                        .total_cmp(&a.total)
                        .then_with(|| a.breakdown_value.cmp(&b.breakdown_value))
                });
                series.truncate(breakdown_limit);
            }

            Ok(TrendsResponse {
                event: target_event.map(ToOwned::to_owned),
                interval: query.interval,
                math: query.math,
                labels,
                series,
            })
        })
    }
}

fn finalize_series(
    math: TrendsMath,
    breakdown_value: Option<String>,
    accs: Vec<BucketAcc>,
    labels: &[String],
) -> TrendSeries {
    let mut overall_values: Vec<f64> = Vec::new();
    let mut data: Vec<f64> = Vec::with_capacity(accs.len());

    for acc in accs {
        match acc {
            BucketAcc::Count(c) => data.push(c as f64),
            BucketAcc::UniqueActors(set) => data.push(set.len() as f64),
            BucketAcc::Values(vals) => {
                overall_values.extend_from_slice(&vals);
                data.push(BucketAcc::Values(vals).finalize(math));
            }
        }
    }

    let total = match math {
        TrendsMath::Total | TrendsMath::UniqueUsers | TrendsMath::UniqueGroups => data.iter().sum(),
        TrendsMath::Sum
        | TrendsMath::Avg
        | TrendsMath::Min
        | TrendsMath::Max
        | TrendsMath::P50
        | TrendsMath::P90
        | TrendsMath::P99 => BucketAcc::Values(overall_values).finalize(math),
    };

    TrendSeries {
        breakdown_value,
        labels: labels.to_vec(),
        data,
        total,
    }
}

fn day_str_to_bucket(interval: TimeInterval, day: &str) -> Option<i64> {
    let date = NaiveDate::parse_from_str(day, "%Y-%m-%d").ok()?;
    let dt = Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0)?);
    Some(bucket_for_ts(interval, dt.timestamp_millis()))
}

fn extract_finite_f64(v: &Value) -> Option<f64> {
    let f = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    f.is_finite().then_some(f)
}
