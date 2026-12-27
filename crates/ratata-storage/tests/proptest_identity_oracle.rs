//! Independent Pure-Rust Brute-Force `proptest` Reference Oracle #2:
//! Identity Resolution, `$identify`, `$create_alias`, Illegal Distinct IDs,
//! Identified+Identified Refusal, Hijack Refusal, Intra-Batch & Historical Merge Rewrites,
//! `$set`/`$set_once`/`$initial_*`/`$os` Aliasing, `hash_key_overrides`, Merge-Day DAU Dedup,
//! and B2B Groups (`0..=4` cap across `>5` attempted group types).
//!
//! ZERO production storage code is invoked inside `OracleIdentityModel`.

use chrono::{DateTime, Duration, Utc};
use proptest::prelude::*;
use ratata_core::{
    apply_person_property_updates, evaluate_person_merge, extract_initial_properties,
    is_distinct_id_unmergeable, merge_person_properties, populate_os_aliases, ExistingPersonRef,
    FlagCondition, FlagFilters, IngestBatch, IngestEvent, MergeDecision, PropertyMap,
};
use ratata_storage::{
    CreateFlagInput, CreateProjectInput, DateRange, GroupsExplorerQuery, OverviewQuery,
    PersonsExplorerQuery, Storage, StorageConfig,
};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use tempfile::TempDir;
use uuid::Uuid;

const REGULAR_IDS: &[&str] = &[
    "anon_1", "anon_2", "anon_3", "anon_4", "user_a", "user_b", "user_c",
];
const ILLEGAL_IDS: &[&str] = &["anonymous", "null", "'false'", "   "];
const GROUP_TYPES: &[&str] = &[
    "company",
    "workspace",
    "team",
    "org",
    "account",
    "region",
    "division",
]; // 7 types (> 5 cap!)

#[derive(Debug, Clone)]
enum GenOp {
    Capture {
        did_idx: usize,
        use_illegal: bool,
        set_plan: Option<u8>,
        set_once_tier: Option<u8>,
        os_idx: Option<u8>,
        use_os_name: bool,
        utm_idx: Option<u8>,
        group_type_idx: Option<usize>,
        group_key_idx: usize,
    },
    Identify {
        primary_idx: usize,
        primary_illegal: bool,
        anon_idx: Option<usize>,
        anon_illegal: bool,
        set_plan: Option<u8>,
    },
    CreateAlias {
        primary_idx: usize,
        alias_idx: Option<usize>,
        alias_illegal: bool,
    },
    GroupIdentify {
        group_type_idx: usize,
        group_key_idx: usize,
        plan_idx: u8,
    },
}

fn arb_op() -> impl Strategy<Value = GenOp> {
    prop_oneof![
        5 => (
            0usize..REGULAR_IDS.len(),
            prop::bool::weighted(0.1),
            prop::option::of(0u8..3),
            prop::option::of(0u8..3),
            prop::option::of(0u8..3),
            any::<bool>(),
            prop::option::of(0u8..3),
            prop::option::of(0usize..GROUP_TYPES.len()),
            0usize..4,
        ).prop_map(|(did_idx, use_illegal, set_plan, set_once_tier, os_idx, use_os_name, utm_idx, group_type_idx, group_key_idx)| {
            GenOp::Capture {
                did_idx, use_illegal, set_plan, set_once_tier, os_idx, use_os_name, utm_idx, group_type_idx, group_key_idx
            }
        }),
        3 => (
            0usize..REGULAR_IDS.len(),
            prop::bool::weighted(0.15),
            prop::option::of(0usize..REGULAR_IDS.len()),
            prop::bool::weighted(0.15),
            prop::option::of(0u8..3),
        ).prop_map(|(primary_idx, primary_illegal, anon_idx, anon_illegal, set_plan)| {
            GenOp::Identify { primary_idx, primary_illegal, anon_idx, anon_illegal, set_plan }
        }),
        2 => (
            0usize..REGULAR_IDS.len(),
            prop::option::of(0usize..REGULAR_IDS.len()),
            prop::bool::weighted(0.15),
        ).prop_map(|(primary_idx, alias_idx, alias_illegal)| {
            GenOp::CreateAlias { primary_idx, alias_idx, alias_illegal }
        }),
        2 => (
            0usize..GROUP_TYPES.len(),
            0usize..4,
            0u8..3,
        ).prop_map(|(group_type_idx, group_key_idx, plan_idx)| {
            GenOp::GroupIdentify { group_type_idx, group_key_idx, plan_idx }
        }),
    ]
}

#[derive(Debug, Clone)]
struct OraclePerson {
    is_identified: bool,
    distinct_ids: BTreeSet<String>,
    properties: PropertyMap,
    created_at_ms: i64,
    hash_override: Option<String>,
}

#[derive(Default)]
struct OracleIdentityModel {
    next_id: i64,
    persons: HashMap<i64, OraclePerson>,
    did_to_pid: HashMap<String, i64>,
    events: Vec<(Uuid, i64)>, // (uuid, current canonical oracle person id)
    group_type_order: HashMap<String, u8>,
    groups: HashMap<(u8, String), PropertyMap>,
    warnings: usize,
}

impl OracleIdentityModel {
    fn alloc_pid(&mut self) -> i64 {
        self.next_id += 1;
        self.next_id
    }

    fn lookup(&self, did: &str) -> Option<ExistingPersonRef> {
        let &pid = self.did_to_pid.get(did)?;
        let p = self.persons.get(&pid)?;
        Some(ExistingPersonRef {
            person_id: pid,
            is_identified: p.is_identified,
        })
    }

    fn apply_event(&mut self, ev: &IngestEvent, ts_ms: i64) -> bool {
        if ev.distinct_id.trim().is_empty() {
            self.warnings += 1;
            return false;
        }
        let uuid = ev.uuid.unwrap();
        let mut props = ev.properties.clone();
        populate_os_aliases(&mut props);

        let mut eff_set = props
            .get("$set")
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        if let Some(ref top) = ev.set {
            for (k, v) in top {
                eff_set.insert(k.clone(), v.clone());
            }
        }
        let eff_set = (!eff_set.is_empty()).then_some(eff_set);

        let mut eff_set_once = extract_initial_properties(&props);
        if let Some(nested) = props.get("$set_once").and_then(|v| v.as_object()) {
            for (k, v) in nested {
                eff_set_once.insert(k.clone(), v.clone());
            }
        }
        if let Some(ref top) = ev.set_once {
            for (k, v) in top {
                eff_set_once.insert(k.clone(), v.clone());
            }
        }
        let eff_set_once = (!eff_set_once.is_empty()).then_some(eff_set_once);

        let pid = if ev.event == "$identify" {
            if let Some(anon) = props.get("$anon_distinct_id").and_then(|v| v.as_str()) {
                self.run_merge(
                    &ev.distinct_id,
                    anon,
                    ts_ms,
                    eff_set.as_ref(),
                    eff_set_once.as_ref(),
                )
            } else if is_distinct_id_unmergeable(&ev.distinct_id) {
                self.warnings += 1;
                self.resolve_regular(
                    &ev.distinct_id,
                    false,
                    ts_ms,
                    eff_set.as_ref(),
                    eff_set_once.as_ref(),
                )
            } else {
                self.resolve_regular(
                    &ev.distinct_id,
                    true,
                    ts_ms,
                    eff_set.as_ref(),
                    eff_set_once.as_ref(),
                )
            }
        } else if ev.event == "$create_alias" {
            if let Some(alias) = props.get("alias").and_then(|v| v.as_str()) {
                self.run_merge(
                    &ev.distinct_id,
                    alias,
                    ts_ms,
                    eff_set.as_ref(),
                    eff_set_once.as_ref(),
                )
            } else {
                self.warnings += 1;
                self.resolve_regular(
                    &ev.distinct_id,
                    false,
                    ts_ms,
                    eff_set.as_ref(),
                    eff_set_once.as_ref(),
                )
            }
        } else {
            self.resolve_regular(
                &ev.distinct_id,
                false,
                ts_ms,
                eff_set.as_ref(),
                eff_set_once.as_ref(),
            )
        };

        self.events.push((uuid, pid));

        // Groups
        if ev.event == "$groupidentify" {
            if let (Some(gt), Some(gk)) = (
                props.get("$group_type").and_then(|v| v.as_str()),
                props.get("$group_key").and_then(|v| v.as_str()),
            ) {
                if let Some(gti) = self.resolve_group_type(gt) {
                    let gset = props.get("$group_set").and_then(|v| v.as_object());
                    let gset_once = props.get("$group_set_once").and_then(|v| v.as_object());
                    let entry = self.groups.entry((gti, gk.to_owned())).or_default();
                    apply_person_property_updates(entry, gset, gset_once);
                }
            }
        }
        if let Some(gobj) = props.get("$groups").and_then(|v| v.as_object()) {
            for (gt, gk_val) in gobj {
                if let Some(gk) = gk_val.as_str() {
                    if let Some(gti) = self.resolve_group_type(gt) {
                        self.groups.entry((gti, gk.to_owned())).or_default();
                    }
                }
            }
        }
        true
    }

    fn resolve_group_type(&mut self, gt: &str) -> Option<u8> {
        if let Some(&idx) = self.group_type_order.get(gt) {
            return Some(idx);
        }
        let next = (0u8..5).find(|i| !self.group_type_order.values().any(|v| v == i));
        match next {
            Some(idx) => {
                self.group_type_order.insert(gt.to_owned(), idx);
                Some(idx)
            }
            None => {
                self.warnings += 1;
                None
            }
        }
    }

    fn resolve_regular(
        &mut self,
        did: &str,
        mark_identified: bool,
        ts_ms: i64,
        set: Option<&PropertyMap>,
        set_once: Option<&PropertyMap>,
    ) -> i64 {
        if let Some(&pid) = self.did_to_pid.get(did) {
            let p = self.persons.get_mut(&pid).unwrap();
            apply_person_property_updates(&mut p.properties, set, set_once);
            if mark_identified {
                p.is_identified = true;
            }
            pid
        } else {
            let pid = self.alloc_pid();
            let mut props = PropertyMap::new();
            apply_person_property_updates(&mut props, set, set_once);
            let mut dids = BTreeSet::new();
            dids.insert(did.to_owned());
            self.persons.insert(
                pid,
                OraclePerson {
                    is_identified: mark_identified,
                    distinct_ids: dids,
                    properties: props,
                    created_at_ms: ts_ms,
                    hash_override: None,
                },
            );
            self.did_to_pid.insert(did.to_owned(), pid);
            pid
        }
    }

    fn run_merge(
        &mut self,
        primary_did: &str,
        secondary_did: &str,
        ts_ms: i64,
        set: Option<&PropertyMap>,
        set_once: Option<&PropertyMap>,
    ) -> i64 {
        let p_ref = self.lookup(primary_did);
        let s_ref = self.lookup(secondary_did);

        match evaluate_person_merge(primary_did, secondary_did, p_ref, s_ref) {
            MergeDecision::CreateNew {
                primary_distinct_id,
                secondary_distinct_id,
                is_identified,
            } => {
                let pid = self.alloc_pid();
                let mut props = PropertyMap::new();
                apply_person_property_updates(&mut props, set, set_once);
                let mut dids = BTreeSet::new();
                dids.insert(primary_distinct_id.clone());
                self.did_to_pid.insert(primary_distinct_id, pid);
                let hash_override = secondary_distinct_id.clone();
                if let Some(sec) = secondary_distinct_id {
                    dids.insert(sec.clone());
                    self.did_to_pid.insert(sec, pid);
                }
                self.persons.insert(
                    pid,
                    OraclePerson {
                        is_identified,
                        distinct_ids: dids,
                        properties: props,
                        created_at_ms: ts_ms,
                        hash_override,
                    },
                );
                pid
            }
            MergeDecision::AttachDistinctId {
                target_person_id,
                new_distinct_id,
                mark_identified,
            } => {
                self.did_to_pid
                    .insert(new_distinct_id.clone(), target_person_id);
                let p = self.persons.get_mut(&target_person_id).unwrap();
                p.distinct_ids.insert(new_distinct_id);
                if mark_identified {
                    p.is_identified = true;
                }
                apply_person_property_updates(&mut p.properties, set, set_once);
                if p.hash_override.is_none() {
                    p.hash_override = Some(secondary_did.to_owned());
                }
                target_person_id
            }
            MergeDecision::AlreadySamePerson {
                person_id,
                mark_identified,
            } => {
                let p = self.persons.get_mut(&person_id).unwrap();
                if mark_identified {
                    p.is_identified = true;
                }
                apply_person_property_updates(&mut p.properties, set, set_once);
                person_id
            }
            MergeDecision::MergeIntoPrimary {
                primary_person_id,
                secondary_person_id,
                mark_identified,
            } => {
                let sec = self.persons.remove(&secondary_person_id).unwrap();
                let pri = self.persons.get_mut(&primary_person_id).unwrap();
                let p_dt = DateTime::from_timestamp_millis(pri.created_at_ms).unwrap();
                let s_dt = DateTime::from_timestamp_millis(sec.created_at_ms).unwrap();
                pri.properties = merge_person_properties(
                    &pri.properties,
                    p_dt,
                    &sec.properties,
                    s_dt,
                    set,
                    set_once,
                );
                pri.created_at_ms = pri.created_at_ms.min(sec.created_at_ms);
                if mark_identified {
                    pri.is_identified = true;
                }
                if pri.hash_override.is_none() {
                    pri.hash_override =
                        sec.hash_override.or_else(|| Some(secondary_did.to_owned()));
                }
                for did in sec.distinct_ids {
                    pri.distinct_ids.insert(did.clone());
                    self.did_to_pid.insert(did, primary_person_id);
                }
                for (_, ev_pid) in &mut self.events {
                    if *ev_pid == secondary_person_id {
                        *ev_pid = primary_person_id;
                    }
                }
                primary_person_id
            }
            MergeDecision::RefuseAlreadyIdentified {
                primary_person_id, ..
            } => {
                self.warnings += 1;
                if let Some(pid) = primary_person_id {
                    let p = self.persons.get_mut(&pid).unwrap();
                    p.is_identified = true;
                    apply_person_property_updates(&mut p.properties, set, set_once);
                    pid
                } else {
                    self.resolve_regular(primary_did, true, ts_ms, set, set_once)
                }
            }
            MergeDecision::RejectIllegalDistinctId { .. } => {
                self.warnings += 1;
                self.resolve_regular(primary_did, false, ts_ms, set, set_once)
            }
        }
    }
}

fn pick_did(idx: usize, illegal: bool) -> String {
    if illegal {
        ILLEGAL_IDS[idx % ILLEGAL_IDS.len()].to_owned()
    } else {
        REGULAR_IDS[idx % REGULAR_IDS.len()].to_owned()
    }
}

fn op_to_event(op: &GenOp, ts: DateTime<Utc>, seq: u64) -> IngestEvent {
    let plans = ["free", "pro", "enterprise"];
    let tiers = ["t1", "t2", "t3"];
    let oses = ["macOS", "Android", "iOS"];
    let utms = ["google", "github", "email"];

    match op {
        GenOp::Capture {
            did_idx,
            use_illegal,
            set_plan,
            set_once_tier,
            os_idx,
            use_os_name,
            utm_idx,
            group_type_idx,
            group_key_idx,
        } => {
            let mut props = PropertyMap::new();
            if let Some(oi) = os_idx {
                let key = if *use_os_name { "$os_name" } else { "$os" };
                props.insert(key.into(), json!(oses[(*oi as usize) % oses.len()]));
            }
            if let Some(ui) = utm_idx {
                props.insert(
                    "utm_source".into(),
                    json!(utms[(*ui as usize) % utms.len()]),
                );
            }
            if let Some(gti) = group_type_idx {
                let mut gm = PropertyMap::new();
                gm.insert(
                    GROUP_TYPES[*gti].to_owned(),
                    json!(format!("g_{group_key_idx}")),
                );
                props.insert("$groups".into(), serde_json::Value::Object(gm));
            }
            let set = set_plan.map(|pi| {
                let mut m = PropertyMap::new();
                m.insert("plan".into(), json!(plans[(pi as usize) % plans.len()]));
                m
            });
            let set_once = set_once_tier.map(|ti| {
                let mut m = PropertyMap::new();
                m.insert("tier".into(), json!(tiers[(ti as usize) % tiers.len()]));
                m
            });
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$pageview".to_owned(),
                distinct_id: pick_did(*did_idx, *use_illegal),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props,
                set,
                set_once,
            }
        }
        GenOp::Identify {
            primary_idx,
            primary_illegal,
            anon_idx,
            anon_illegal,
            set_plan,
        } => {
            let mut props = PropertyMap::new();
            if let Some(ai) = anon_idx {
                props.insert(
                    "$anon_distinct_id".into(),
                    json!(pick_did(*ai, *anon_illegal)),
                );
            }
            // Test nested properties["$set"] on $identify too!
            if let Some(pi) = set_plan {
                let mut m = PropertyMap::new();
                m.insert("plan".into(), json!(plans[(*pi as usize) % plans.len()]));
                props.insert("$set".into(), serde_json::Value::Object(m));
            }
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$identify".to_owned(),
                distinct_id: pick_did(*primary_idx, *primary_illegal),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props,
                set: None,
                set_once: None,
            }
        }
        GenOp::CreateAlias {
            primary_idx,
            alias_idx,
            alias_illegal,
        } => {
            let mut props = PropertyMap::new();
            if let Some(ai) = alias_idx {
                props.insert("alias".into(), json!(pick_did(*ai, *alias_illegal)));
            }
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$create_alias".to_owned(),
                distinct_id: pick_did(*primary_idx, false),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props,
                set: None,
                set_once: None,
            }
        }
        GenOp::GroupIdentify {
            group_type_idx,
            group_key_idx,
            plan_idx,
        } => {
            let mut props = PropertyMap::new();
            props.insert("$group_type".into(), json!(GROUP_TYPES[*group_type_idx]));
            props.insert("$group_key".into(), json!(format!("g_{group_key_idx}")));
            let mut gset = PropertyMap::new();
            gset.insert("plan".into(), json!(plans[(plan_idx % 3) as usize]));
            props.insert("$group_set".into(), serde_json::Value::Object(gset));
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$groupidentify".to_owned(),
                distinct_id: "anon_1".to_owned(),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props,
                set: None,
                set_once: None,
            }
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    #[test]
    fn storage_matches_independent_identity_and_groups_oracle(
        batches_ops in prop::collection::vec(prop::collection::vec(arb_op(), 1..=10), 1..=4),
    ) {
        let dir = TempDir::new().unwrap();
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Identity Oracle".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        // Create one continuity flag so hash_key_overrides migration is exercised on every merge!
        storage
            .create_feature_flag(
                proj.id,
                &CreateFlagInput {
                    key: "continuity_flag".to_owned(),
                    name: None,
                    active: true,
                    ensure_experience_continuity: true,
                    filters: FlagFilters {
                        groups: vec![FlagCondition {
                            properties: vec![],
                            rollout_percentage: Some(50.0),
                            variant: None,
                            aggregation_group_type_index: None,
                        }],
                        ..Default::default()
                    },
                },
                now,
            )
            .unwrap();

        let mut oracle = OracleIdentityModel::default();
        let mut total_actual_warnings = 0usize;
        let mut seq = 0u64;

        for ops in &batches_ops {
            let mut batch_events = Vec::with_capacity(ops.len());
            let mut expected_accepted = 0usize;
            for op in ops {
                let ts = now - Duration::seconds(10_000 - (seq as i64) * 10);
                let ev = op_to_event(op, ts, seq);
                if oracle.apply_event(&ev, ts.timestamp_millis()) {
                    expected_accepted += 1;
                }
                batch_events.push(ev);
                seq += 1;
            }
            let resp = storage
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
            prop_assert_eq!(resp.accepted, expected_accepted);
            total_actual_warnings += resp.warnings.len();
        }

        // 1. Exact warning count parity
        prop_assert_eq!(total_actual_warnings, oracle.warnings);

        // 2. Exact person equivalence classes, is_identified, and merged properties!
        let actual_persons = storage
            .list_persons(
                proj.id,
                &PersonsExplorerQuery {
                    limit: Some(500),
                    ..Default::default()
                },
            )
            .unwrap()
            .items;
        prop_assert_eq!(actual_persons.len(), oracle.persons.len());

        // Map canonical distinct_id sets -> (is_identified, properties, db_person_id)
        let mut actual_by_dids: BTreeMap<BTreeSet<String>, (bool, PropertyMap, i64)> =
            BTreeMap::new();
        for p in &actual_persons {
            let set: BTreeSet<String> = p.distinct_ids.iter().cloned().collect();
            actual_by_dids.insert(set, (p.is_identified, p.properties.clone(), p.id));
        }

        let mut oracle_to_db_pid: HashMap<i64, i64> = HashMap::new();
        for (&opid, operson) in &oracle.persons {
            let entry = actual_by_dids.get(&operson.distinct_ids);
            prop_assert!(
                entry.is_some(),
                "Missing person equivalence class {:?} in DB; actual: {:?}",
                operson.distinct_ids,
                actual_by_dids.keys().collect::<Vec<_>>()
            );
            let (act_ident, act_props, db_pid) = entry.unwrap();
            prop_assert_eq!(*act_ident, operson.is_identified);
            prop_assert_eq!(act_props, &operson.properties);
            oracle_to_db_pid.insert(opid, *db_pid);

            // Verify hash_key_overrides migrated / seeded on surviving person!
            let db_override: Option<String> = storage
                .with_reader(|conn| {
                    let v = conn.query_row(
                        "SELECT hash_key FROM hash_key_overrides
                         WHERE project_id = ?1 AND person_id = ?2 AND feature_flag_key = 'continuity_flag'",
                        rusqlite::params![proj.id, *db_pid],
                        |r| r.get(0),
                    );
                    Ok(v.ok())
                })
                .unwrap();
            prop_assert_eq!(db_override, operson.hash_override.clone());
        }

        // 3. ALL historical & intra-batch events in events.db point to the exact canonical post-merge person_id!
        let db_event_owners: HashMap<Uuid, i64> = storage
            .with_reader(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT uuid, person_id FROM events_db.events WHERE project_id = ?1",
                )?;
                let map = stmt
                    .query_map([proj.id], |r| {
                        let b: Vec<u8> = r.get(0)?;
                        Ok((Uuid::from_slice(&b).unwrap(), r.get::<_, i64>(1)?))
                    })?
                    .collect::<Result<HashMap<_, _>, _>>()?;
                Ok(map)
            })
            .unwrap();
        prop_assert_eq!(db_event_owners.len(), oracle.events.len());
        for &(uuid, opid) in &oracle.events {
            let expected_db_pid = oracle_to_db_pid[&opid];
            prop_assert_eq!(db_event_owners.get(&uuid).copied(), Some(expected_db_pid));
        }

        // 4. Merge-day DAU has ZERO double counting (equals surviving persons with >=1 event!)
        let overview = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range: DateRange::new(
                        (now - Duration::days(1)).timestamp_millis(),
                        now.timestamp_millis(),
                    )
                    .unwrap(),
                    top_events_limit: Some(10),
                },
            )
            .unwrap();
        let active_oracle_persons: HashSet<i64> = oracle.events.iter().map(|&(_, p)| p).collect();
        prop_assert_eq!(overview.dau as usize, active_oracle_persons.len());

        // 5. Strictly <= 5 B2B group types (0..=4) and exact group properties match!
        let db_groups = storage
            .list_groups(
                proj.id,
                &GroupsExplorerQuery {
                    limit: Some(500),
                    ..Default::default()
                },
            )
            .unwrap()
            .items;
        let used_indices: HashSet<u8> = db_groups.iter().map(|g| g.group_type_index).collect();
        prop_assert!(used_indices.len() <= 5);
        for &idx in &used_indices {
            prop_assert!(idx <= 4);
        }
        let act_groups: BTreeMap<(u8, String), PropertyMap> = db_groups
            .into_iter()
            .map(|g| ((g.group_type_index, g.group_key), g.properties))
            .collect();
        let exp_groups: BTreeMap<(u8, String), PropertyMap> = oracle
            .groups
            .into_iter()
            .collect();
        prop_assert_eq!(act_groups, exp_groups);
    }
}
