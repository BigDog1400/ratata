//! Independent Pure-Rust Brute-Force `proptest` Reference Oracle #1:
//! Ingestion, Timestamp Clock-Skew + 5s Deadband, Intra-/Cross-Batch UUID Dedup,
//! Coalesced Batch Commits, Daily Rollups, Overview DAU/WAU/MAU, Acquisition, and Retention Pruning.
//!
//! ZERO production storage or analytics code is invoked inside `OracleIngestModel`.

use chrono::{DateTime, Duration, Utc};
use proptest::prelude::*;
use ratata_core::PropertyOperator;
use ratata_core::{
    resolve_event_timestamp_default, should_ignore_sent_at, IngestBatch, IngestEvent, PropertyMap,
};
use ratata_storage::{
    AcquisitionDimension, AcquisitionQuery, AnalyticsFilterScope, AnalyticsPropertyFilter,
    BreakdownType, CreateProjectInput, DateRange, OverviewQuery, Storage, StorageConfig,
    TimeInterval, TrendsMath, TrendsQuery,
};
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use tempfile::TempDir;
use uuid::Uuid;

const MILLIS_PER_DAY: i64 = 86_400_000;

#[derive(Debug, Clone)]
struct GenEventSpec {
    uuid_idx: usize,
    event_idx: usize,
    user_idx: usize,
    day_offset: i64, // 0..=40 days before now
    sec_offset: i64, // 0..=86_399
    skew_mode: u8,   // 0=none, 1=deadband(+3s), 2=big_skew(+2h), 3=ignore_sent_at(+2h), 4=offset
    utm_source_idx: usize,
    ref_idx: usize,
    path_idx: usize,
    mutate_props: bool,
}

const EVENT_NAMES: &[&str] = &["$pageview", "signup", "checkout", "click", "purchase"];
const UTM_SOURCES: &[&str] = &["", "google", "github", "newsletter"];
const REFERRERS: &[&str] = &["", "google.com", "github.com", "x.com"];
const PATHS: &[&str] = &["", "/", "/pricing", "/signup", "/docs"];

fn arb_event_spec() -> impl Strategy<Value = GenEventSpec> {
    (
        0usize..18, // Small UUID pool guarantees frequent intra- & cross-batch duplicate retries!
        0usize..EVENT_NAMES.len(),
        0usize..8,
        0i64..=35,
        0i64..86_000,
        0u8..5,
        0usize..UTM_SOURCES.len(),
        0usize..REFERRERS.len(),
        0usize..PATHS.len(),
        any::<bool>(),
    )
        .prop_map(
            |(
                uuid_idx,
                event_idx,
                user_idx,
                day_offset,
                sec_offset,
                skew_mode,
                utm_source_idx,
                ref_idx,
                path_idx,
                mutate_props,
            )| GenEventSpec {
                uuid_idx,
                event_idx,
                user_idx,
                day_offset,
                sec_offset,
                skew_mode,
                utm_source_idx,
                ref_idx,
                path_idx,
                mutate_props,
            },
        )
}

#[derive(Debug, Clone)]
struct OracleStoredEvent {
    uuid: Uuid,
    distinct_id: String,
    ts_ms: i64,
    amount: f64,
}

#[derive(Default)]
struct OracleIngestModel {
    seen_uuids: HashSet<Uuid>,
    known_users: HashSet<String>,
    raw_events: Vec<OracleStoredEvent>,
    // Permanent rollups (NEVER pruned!)
    daily_events: HashMap<(String, String), u64>,
    daily_persons: HashMap<i64, HashSet<String>>,
    daily_acq_source: HashMap<String, (u64, u64)>, // source_label -> (events, new_persons)
}

impl OracleIngestModel {
    fn ingest_batch(&mut self, batch: &IngestBatch, now: DateTime<Utc>) -> (usize, usize) {
        let mut accepted = 0usize;
        let mut deduplicated = 0usize;

        for ev in &batch.batch {
            let uuid = ev.uuid.expect("generator always sets UUID");
            if !self.seen_uuids.insert(uuid) {
                deduplicated += 1;
                continue;
            }
            accepted += 1;

            let sent_at_str = ev.sent_at.as_deref().or(batch.sent_at.as_deref());
            let ignore = should_ignore_sent_at(&ev.properties);
            let resolved = resolve_event_timestamp_default(
                ev.timestamp.as_deref(),
                ev.offset,
                sent_at_str,
                ignore,
                now,
            );
            let ts_ms = resolved.ts_ms;
            let day_str = resolved.timestamp.format("%Y-%m-%d").to_string();
            let day_epoch = ts_ms.div_euclid(MILLIS_PER_DAY);
            let is_new = self.known_users.insert(ev.distinct_id.clone());

            let amount = ev
                .properties
                .get("amount")
                .and_then(|v| v.as_f64())
                .unwrap_or(0.0);
            self.raw_events.push(OracleStoredEvent {
                uuid,
                distinct_id: ev.distinct_id.clone(),
                ts_ms,
                amount,
            });
            *self
                .daily_events
                .entry((day_str.clone(), ev.event.clone()))
                .or_insert(0) += 1;
            self.daily_persons
                .entry(day_epoch)
                .or_default()
                .insert(ev.distinct_id.clone());

            let src = ev
                .properties
                .get("utm_source")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let label = if src.is_empty() {
                "(none)".to_owned()
            } else {
                src.to_owned()
            };
            let acq = self.daily_acq_source.entry(label).or_insert((0, 0));
            acq.0 += 1;
            if is_new {
                acq.1 += 1;
            }
        }

        (accepted, deduplicated)
    }

    fn prune_raw(&mut self, cutoff_ms: i64) -> usize {
        let before = self.raw_events.len();
        self.raw_events.retain(|e| e.ts_ms >= cutoff_ms);
        before - self.raw_events.len()
    }
}

fn build_ingest_batch(
    specs: &[GenEventSpec],
    uuid_pool: &[Uuid],
    now: DateTime<Utc>,
) -> IngestBatch {
    let mut batch_events = Vec::with_capacity(specs.len());
    for (idx, s) in specs.iter().enumerate() {
        let base_ts = now - Duration::days(s.day_offset) - Duration::seconds(s.sec_offset);
        let mut props = PropertyMap::new();
        if !UTM_SOURCES[s.utm_source_idx].is_empty() {
            props.insert("utm_source".into(), json!(UTM_SOURCES[s.utm_source_idx]));
        }
        if !REFERRERS[s.ref_idx].is_empty() {
            props.insert("$referring_domain".into(), json!(REFERRERS[s.ref_idx]));
        }
        if !PATHS[s.path_idx].is_empty() {
            props.insert("$pathname".into(), json!(PATHS[s.path_idx]));
        }
        props.insert("amount".into(), json!((s.user_idx + 1) as f64 * 10.0));
        if s.mutate_props {
            props.insert("retry_marker".into(), json!(idx));
        }

        let (timestamp, offset, sent_at) = match s.skew_mode {
            0 => (Some(base_ts.to_rfc3339()), None, None),
            1 => (
                // Within 5s deadband: +3s fast clock -> deadband ignores skew!
                Some(base_ts.to_rfc3339()),
                None,
                Some((now + Duration::seconds(3)).to_rfc3339()),
            ),
            2 => (
                // Beyond 5s deadband: +2h fast clock -> shifts back by 2h!
                Some((base_ts + Duration::hours(2)).to_rfc3339()),
                None,
                Some((now + Duration::hours(2)).to_rfc3339()),
            ),
            3 => {
                // $ignore_sent_at=true disables +2h skew adjustment
                props.insert("$ignore_sent_at".into(), json!(true));
                (
                    Some(base_ts.to_rfc3339()),
                    None,
                    Some((now + Duration::hours(2)).to_rfc3339()),
                )
            }
            _ => (
                Some(base_ts.to_rfc3339()),
                Some(s.day_offset * MILLIS_PER_DAY + s.sec_offset * 1000),
                None,
            ),
        };

        batch_events.push(IngestEvent {
            uuid: Some(uuid_pool[s.uuid_idx]),
            event: EVENT_NAMES[s.event_idx].to_owned(),
            distinct_id: format!("user_{}", s.user_idx),
            timestamp,
            offset,
            sent_at,
            seq: Some(idx as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }

    IngestBatch {
        api_key: None,
        sent_at: None,
        batch: batch_events,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn storage_matches_independent_ingest_rollup_and_prune_oracle(
        batches_specs in prop::collection::vec(prop::collection::vec(arb_event_spec(), 1..=16), 2..=5),
        use_coalesced in any::<bool>(),
        retention_days in 5i64..=25,
    ) {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-21T15:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Ingest Oracle".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: Some(retention_days),
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        let uuid_pool: Vec<Uuid> = (0..18).map(|_| Uuid::now_v7()).collect();
        let built_batches: Vec<IngestBatch> = batches_specs
            .iter()
            .map(|specs| build_ingest_batch(specs, &uuid_pool, now))
            .collect();

        let mut oracle = OracleIngestModel::default();
        let mut expected_counts = Vec::new();
        for b in &built_batches {
            expected_counts.push(oracle.ingest_batch(b, now));
        }

        let actual_responses = if use_coalesced {
            let pairs: Vec<(i64, &IngestBatch)> =
                built_batches.iter().map(|b| (proj.id, b)).collect();
            storage.ingest_batches_coalesced(&pairs, now).unwrap()
        } else {
            built_batches
                .iter()
                .map(|b| storage.ingest_batch(proj.id, b, now).unwrap())
                .collect()
        };

        // 1. Exact per-batch accepted & deduplicated counts
        prop_assert_eq!(actual_responses.len(), expected_counts.len());
        for (resp, (exp_acc, exp_dedup)) in actual_responses.iter().zip(expected_counts.iter()) {
            prop_assert_eq!(resp.accepted, *exp_acc);
            prop_assert_eq!(resp.deduplicated, *exp_dedup);
        }

        // 2. Zero duplicate UUIDs in events.db and exact event count
        let (db_ev_cnt, db_distinct_uuids): (i64, i64) = storage
            .with_reader(|conn| {
                let c: (i64, i64) = conn.query_row(
                    "SELECT COUNT(*), COUNT(DISTINCT uuid) FROM events_db.events WHERE project_id = ?1",
                    [proj.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )?;
                Ok(c)
            })
            .unwrap();
        prop_assert_eq!(db_ev_cnt as usize, oracle.raw_events.len());
        prop_assert_eq!(db_distinct_uuids, db_ev_cnt);

        // 3. Exact Overview match (total_events, total_persons, DAU/WAU/MAU, dau_series, top_events)
        let from_dt = now - Duration::days(45);
        let range = DateRange::new(from_dt.timestamp_millis(), now.timestamp_millis()).unwrap();
        let overview = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range,
                    top_events_limit: Some(20),
                },
            )
            .unwrap();

        prop_assert_eq!(overview.total_events as usize, oracle.raw_events.len());
        prop_assert_eq!(overview.total_persons as usize, oracle.known_users.len());

        let to_epoch = range.to_day_epoch();
        let exp_dau = oracle.daily_persons.get(&to_epoch).map_or(0, HashSet::len) as u64;
        let exp_wau: HashSet<&String> = ((to_epoch - 6)..=to_epoch)
            .filter_map(|ep| oracle.daily_persons.get(&ep))
            .flatten()
            .collect();
        let exp_mau: HashSet<&String> = ((to_epoch - 29)..=to_epoch)
            .filter_map(|ep| oracle.daily_persons.get(&ep))
            .flatten()
            .collect();
        prop_assert_eq!(overview.dau, exp_dau);
        prop_assert_eq!(overview.wau, exp_wau.len() as u64);
        prop_assert_eq!(overview.mau, exp_mau.len() as u64);

        let mut exp_event_totals: BTreeMap<String, u64> = BTreeMap::new();
        for ((_, ev_name), &cnt) in &oracle.daily_events {
            *exp_event_totals.entry(ev_name.clone()).or_insert(0) += cnt;
        }
        let act_event_totals: BTreeMap<String, u64> = overview
            .top_events
            .iter()
            .map(|r| (r.event.clone(), r.count))
            .collect();
        prop_assert_eq!(act_event_totals, exp_event_totals);

        // 4. Exact Acquisition utm_source match
        let acq = storage
            .query_acquisition(
                proj.id,
                &AcquisitionQuery {
                    range,
                    dimension: AcquisitionDimension::UtmSource,
                    limit: Some(50),
                },
            )
            .unwrap();
        let act_sources: BTreeMap<String, (u64, u64)> = acq
            .utm_sources
            .iter()
            .map(|r| (r.value.clone(), (r.events, r.new_persons)))
            .collect();
        let exp_sources: BTreeMap<String, (u64, u64)> = oracle
            .daily_acq_source
            .iter()
            .map(|(k, &v)| (k.clone(), v))
            .collect();
        prop_assert_eq!(act_sources, exp_sources);

        // 4b. Wildcard `query_trends(event: None, ...)` over an EARLIER historical sub-range
        //     Catches stale `event_names.first_seen_ms` when newer events arrive before older offline events!
        let hist_from = (now - Duration::days(36)).timestamp_millis();
        let hist_to = (now - Duration::days(12)).timestamp_millis();
        let hist_range = DateRange::new(hist_from, hist_to).unwrap();
        let hist_events: Vec<&OracleStoredEvent> = oracle
            .raw_events
            .iter()
            .filter(|e| e.ts_ms >= hist_from && e.ts_ms <= hist_to)
            .collect();

        // Wildcard Sum over historical sub-range
        let trends_sum = storage
            .query_trends(
                proj.id,
                &TrendsQuery {
                    event: None,
                    range: hist_range,
                    interval: TimeInterval::Day,
                    math: TrendsMath::Sum,
                    math_group_type_index: None,
                    math_property: Some("amount".to_owned()),
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        let exp_hist_sum: f64 = hist_events.iter().map(|e| e.amount).sum();
        prop_assert!((trends_sum.series[0].total - exp_hist_sum).abs() < 1e-9);

        // Wildcard filtered Total (bypasses rollup fast path, exercises event_names first_seen_ms/last_seen_ms pruning!)
        let trends_filtered = storage
            .query_trends(
                proj.id,
                &TrendsQuery {
                    event: None,
                    range: hist_range,
                    interval: TimeInterval::Day,
                    math: TrendsMath::Total,
                    math_group_type_index: None,
                    math_property: None,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![AnalyticsPropertyFilter {
                        key: "amount".to_owned(),
                        value: Some(json!(30.0)),
                        operator: PropertyOperator::Gte,
                        scope: AnalyticsFilterScope::Event,
                        negation: false,
                        group_type_index: None,
                    }],
                },
                now,
            )
            .unwrap();
        let exp_filtered_cnt = hist_events.iter().filter(|e| e.amount >= 30.0).count() as f64;
        prop_assert_eq!(trends_filtered.series[0].total, exp_filtered_cnt);

        // Wildcard UniqueUsers with Week interval (bypasses daily_person_rollups fast path!)
        let trends_week_uniques = storage
            .query_trends(
                proj.id,
                &TrendsQuery {
                    event: None,
                    range: hist_range,
                    interval: TimeInterval::Week,
                    math: TrendsMath::UniqueUsers,
                    math_group_type_index: None,
                    math_property: None,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        let mut exp_by_week: HashMap<i64, HashSet<&str>> = HashMap::new();
        for e in &hist_events {
            let wb = ratata_storage::bucket_for_ts(TimeInterval::Week, e.ts_ms);
            exp_by_week
                .entry(wb)
                .or_default()
                .insert(e.distinct_id.as_str());
        }
        let exp_week_sum: f64 = exp_by_week.values().map(|s| s.len() as f64).sum();
        prop_assert_eq!(trends_week_uniques.series[0].total, exp_week_sum);

        // 5. Retention Pruning removes exact ts_ms < cutoff from raw events & event_dedup while keeping rollups intact!
        let cutoff_ms = now.timestamp_millis() - retention_days * MILLIS_PER_DAY;
        let exp_pruned = oracle.prune_raw(cutoff_ms);
        let prune_stats = storage.prune_expired_events(now, 5).unwrap();
        prop_assert_eq!(prune_stats.events_deleted as usize, exp_pruned);
        prop_assert_eq!(prune_stats.dedup_deleted as usize, exp_pruned);

        let remaining_uuids: HashSet<Uuid> = storage
            .with_reader(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT uuid FROM events_db.events WHERE project_id = ?1",
                )?;
                let rows = stmt
                    .query_map([proj.id], |r| {
                        let b: Vec<u8> = r.get(0)?;
                        Ok(Uuid::from_slice(&b).unwrap())
                    })?
                    .collect::<Result<HashSet<_>, _>>()?;
                Ok(rows)
            })
            .unwrap();
        let exp_remaining: HashSet<Uuid> = oracle.raw_events.iter().map(|e| e.uuid).collect();
        prop_assert_eq!(remaining_uuids, exp_remaining);

        // Overview MUST remain 100% identical after pruning raw events!
        let overview_post_prune = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range,
                    top_events_limit: Some(20),
                },
            )
            .unwrap();
        prop_assert_eq!(overview_post_prune, overview);
    }
}
