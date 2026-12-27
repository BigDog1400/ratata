//! Event ingestion, idempotent UUID deduplication, identity resolution & merges,
//! B2B groups (`0..=4`), atomic daily rollups, and fast bulk-seeding helpers.

use crate::analytics::{
    apply_person_rollup_inserts_with_bitmaps, migrate_person_rollup_bitmaps_for_merge,
};
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::Storage;
use chrono::{DateTime, Utc};
use ratata_core::{
    apply_person_property_updates, evaluate_person_merge, extract_initial_properties,
    is_distinct_id_unmergeable, merge_person_properties, populate_os_aliases,
    resolve_event_timestamp_default, should_ignore_sent_at, ExistingPersonRef, GroupId,
    GroupTypeIndex, IngestBatch, IngestResponse, MergeDecision, PersonId, ProjectId, PropertyMap,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::de::{self, DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

const MAX_EVENT_NAME_CHARS: usize = 256;
const MAX_DISTINCT_ID_CHARS: usize = 400;
const MAX_ACQ_DIM_CHARS: usize = 256;
const MILLIS_PER_DAY: i64 = 86_400_000;

/// Acquisition rollup dimensions extracted from an event or passed directly during bulk seeding.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct AcquisitionDimensions {
    pub utm_source: String,
    pub utm_medium: String,
    pub utm_campaign: String,
    pub referring_domain: String,
    pub landing_path: String,
}

/// Pre-compressed event row for M2-D `benches/` parallel bulk seeding (`12M` rows).
#[derive(Debug, Clone)]
pub struct PrecompressedEventRow {
    pub project_id: ProjectId,
    pub uuid: [u8; 16],
    pub event_name_id: i64,
    pub person_id: PersonId,
    pub ts_ms: i64,
    pub seq: i64,
    pub group_ids: [Option<GroupId>; 5],
    pub props_zstd: Vec<u8>,
    pub acquisition: Option<AcquisitionDimensions>,
    pub is_new_person: bool,
}

/// Bulk-seed input row for `persons` + `person_distinct_ids`.
#[derive(Debug, Clone)]
pub struct SeedPersonRow {
    pub uuid: [u8; 16],
    pub is_identified: bool,
    pub distinct_ids: Vec<String>,
    pub properties_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Bulk-seed input row for `groups`.
#[derive(Debug, Clone)]
pub struct SeedGroupRow {
    pub group_key: String,
    pub properties_json: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

struct PreparedEvent {
    batch_idx: usize,
    project_id: ProjectId,
    uuid_bytes: [u8; 16],
    event_name: String,
    distinct_id: String,
    ts_ms: i64,
    day_str: String,
    day_epoch: i64,
    seq: i64,
    props: PropertyMap,
    props_zstd: Vec<u8>,
    eff_set: Option<PropertyMap>,
    eff_set_once: Option<PropertyMap>,
    acquisition: AcquisitionDimensions,
    // Populated during core.db transaction:
    event_name_id: i64,
    person_id: PersonId,
    is_new_person: bool,
    group_ids: [Option<GroupId>; 5],
}

struct BorrowedFlagExposure<'a> {
    project_id: ProjectId,
    flag_key: &'a str,
    ts_ms: i64,
    seq: i64,
    uuid: &'a [u8; 16],
    person_id: PersonId,
    variant: &'a str,
}

struct OwnedFlagExposure {
    project_id: ProjectId,
    flag_key: String,
    ts_ms: i64,
    seq: i64,
    uuid: [u8; 16],
    person_id: PersonId,
    variant: String,
}

impl Storage {
    /// Ingests a single [`IngestBatch`] for `project_id` atomically across `core.db` and `events.db`.
    pub fn ingest_batch(
        &self,
        project_id: ProjectId,
        batch: &IngestBatch,
        now: DateTime<Utc>,
    ) -> Result<IngestResponse, StorageError> {
        let mut results = self.ingest_batches_coalesced(&[(project_id, batch)], now)?;
        Ok(results.pop().unwrap_or(IngestResponse {
            accepted: 0,
            deduplicated: 0,
            warnings: Vec::new(),
        }))
    }

    /// Commits multiple coalesced `(ProjectId, &IngestBatch)` pairs in ONE `core.db` transaction
    /// and ONE `events.db` transaction, accurately deduplicating intra-batch, cross-batch, and
    /// DB-level UUIDs and returning exact per-batch [`IngestResponse`] summaries.
    ///
    /// **Lock order**: Strictly acquires `events_writer` FIRST, then `core_writer`, then
    /// `cross_db_commit_lock.write()` (acyclic).
    pub fn ingest_batches_coalesced(
        &self,
        batches: &[(ProjectId, &IngestBatch)],
        now: DateTime<Utc>,
    ) -> Result<Vec<IngestResponse>, StorageError> {
        if batches.is_empty() {
            return Ok(Vec::new());
        }

        let now_ms = now.timestamp_millis();
        let mut responses: Vec<IngestResponse> = batches
            .iter()
            .map(|_| IngestResponse {
                accepted: 0,
                deduplicated: 0,
                warnings: Vec::new(),
            })
            .collect();

        // Step 1: CPU-only validation, timestamp resolution, and intra-/cross-batch UUID dedup.
        let mut seen_uuids: HashSet<(ProjectId, [u8; 16])> = HashSet::new();
        let mut prepared: Vec<PreparedEvent> = Vec::new();

        for (batch_idx, &(project_id, batch)) in batches.iter().enumerate() {
            for ev in &batch.batch {
                if ev.event.trim().is_empty()
                    || ev.event.contains('\0')
                    || ev.event.chars().count() > MAX_EVENT_NAME_CHARS
                {
                    responses[batch_idx].warnings.push(format!(
                        "Skipped event with invalid event name '{}'",
                        ev.event.chars().take(64).collect::<String>()
                    ));
                    continue;
                }

                if ev.distinct_id.trim().is_empty()
                    || ev.distinct_id.contains('\0')
                    || ev.distinct_id.chars().count() > MAX_DISTINCT_ID_CHARS
                {
                    responses[batch_idx].warnings.push(format!(
                        "Skipped event '{}' with invalid distinct_id",
                        ev.event
                    ));
                    continue;
                }

                let uuid = ev.uuid.unwrap_or_else(Uuid::now_v7);
                let uuid_bytes = *uuid.as_bytes();
                if !seen_uuids.insert((project_id, uuid_bytes)) {
                    responses[batch_idx].deduplicated += 1;
                    continue;
                }

                let sent_at_str = ev.sent_at.as_deref().or(batch.sent_at.as_deref());
                let ignore_sent_at = should_ignore_sent_at(&ev.properties);
                let resolved = resolve_event_timestamp_default(
                    ev.timestamp.as_deref(),
                    ev.offset,
                    sent_at_str,
                    ignore_sent_at,
                    now,
                );
                let ts_ms = resolved.ts_ms;
                let day_str = resolved.timestamp.format("%Y-%m-%d").to_string();
                let day_epoch = ts_ms.div_euclid(MILLIS_PER_DAY);
                let seq = ev.seq.unwrap_or(0).min(i64::MAX as u64) as i64;

                let mut props = ev.properties.clone();
                populate_os_aliases(&mut props);

                // Merge nested properties["$set"] with top-level ev.set (top-level wins)
                let eff_set = merge_property_sources(
                    props.get("$set").and_then(Value::as_object),
                    ev.set.as_ref(),
                );

                // Merge auto-extracted $initial_* < nested properties["$set_once"] < top-level ev.set_once
                let auto_initial = extract_initial_properties(&props);
                let eff_set_once = merge_three_property_sources(
                    if auto_initial.is_empty() {
                        None
                    } else {
                        Some(&auto_initial)
                    },
                    props.get("$set_once").and_then(Value::as_object),
                    ev.set_once.as_ref(),
                );

                let acquisition = extract_acquisition(&props);

                prepared.push(PreparedEvent {
                    batch_idx,
                    project_id,
                    uuid_bytes,
                    event_name: ev.event.clone(),
                    distinct_id: ev.distinct_id.clone(),
                    ts_ms,
                    day_str,
                    day_epoch,
                    seq,
                    props,
                    props_zstd: Vec::new(),
                    eff_set,
                    eff_set_once,
                    acquisition,
                    event_name_id: 0,
                    person_id: 0,
                    is_new_person: false,
                    group_ids: [None; 5],
                });
            }
        }

        if prepared.is_empty() {
            return Ok(responses);
        }

        // Step 2: Acquire `events_writer` FIRST (strict acyclic lock ordering!) and dedup against
        // `event_dedup` inside a single read transaction (1 WAL read-mark instead of N autocommit locks).
        let mut events_guard = self.lock_events_writer()?;
        let mut surviving: Vec<PreparedEvent> = Vec::with_capacity(prepared.len());
        {
            let dedup_tx = events_guard.conn.unchecked_transaction()?;
            {
                let mut dedup_stmt = dedup_tx.prepare_cached(
                    "SELECT 1 FROM event_dedup WHERE project_id = ?1 AND uuid = ?2",
                )?;
                for item in prepared {
                    let exists = dedup_stmt
                        .query_row(params![item.project_id, item.uuid_bytes.as_slice()], |_| {
                            Ok(())
                        })
                        .optional()?
                        .is_some();
                    if exists {
                        responses[item.batch_idx].deduplicated += 1;
                    } else {
                        surviving.push(item);
                    }
                }
            }
            dedup_tx.rollback()?;
        }

        if surviving.is_empty() {
            return Ok(responses);
        }

        // Pre-compress properties BEFORE acquiring `core_writer` / committing `core_tx` so any
        // oversized (> 4 MiB) or invalid payload fails cleanly with ZERO cross-DB split-brain!
        for item in &mut surviving {
            item.props_zstd = events_guard.codec.compress_map(&item.props)?;
        }

        // Step 3: Acquire `core_writer` SECOND (BEGIN IMMEDIATE) to resolve metadata, identity, groups & rollups.
        let mut merges: Vec<(ProjectId, PersonId, PersonId)> = Vec::new();
        {
            let mut core_guard = self.lock_core_writer()?;
            let core_state = &mut *core_guard;
            let track_phase1_exposures = core_state.phase1_protection.is_some();
            let core_tx = core_state
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;

            // Verify all referenced projects exist before mutating.
            let mut checked_projects: HashSet<ProjectId> = HashSet::new();
            for item in &surviving {
                if checked_projects.insert(item.project_id) {
                    let exists: Option<i64> = core_tx
                        .query_row(
                            "SELECT id FROM projects WHERE id = ?1",
                            [item.project_id],
                            |r| r.get(0),
                        )
                        .optional()?;
                    if exists.is_none() {
                        return Err(StorageError::NotFound(format!(
                            "project {} not found",
                            item.project_id
                        )));
                    }
                }
            }

            let mut local_event_names: HashMap<(ProjectId, String), i64> = HashMap::new();
            let mut new_event_names: Vec<(ProjectId, String, i64)> = Vec::new();
            let mut event_name_ts_bounds: HashMap<(ProjectId, i64), (i64, i64)> = HashMap::new();

            let mut local_group_types: HashMap<(ProjectId, String), GroupTypeIndex> =
                HashMap::new();
            let mut new_group_types: Vec<(ProjectId, String, GroupTypeIndex)> = Vec::new();
            let mut local_group_ids: HashMap<(ProjectId, GroupTypeIndex, String), GroupId> =
                HashMap::new();
            let mut new_group_ids: Vec<(ProjectId, GroupTypeIndex, String, GroupId)> = Vec::new();

            let mut continuity_flags_cache: HashMap<ProjectId, Vec<String>> = HashMap::new();

            for item in &mut surviving {
                // 3a. Event name dictionary resolution
                let ename_id = resolve_event_name_tx(
                    &core_tx,
                    &self.inner.caches.event_names,
                    &mut local_event_names,
                    &mut new_event_names,
                    item.project_id,
                    &item.event_name,
                    item.ts_ms,
                )?;
                item.event_name_id = ename_id;
                event_name_ts_bounds
                    .entry((item.project_id, ename_id))
                    .and_modify(|(mn, mx)| {
                        *mn = (*mn).min(item.ts_ms);
                        *mx = (*mx).max(item.ts_ms);
                    })
                    .or_insert((item.ts_ms, item.ts_ms));

                // 3b. Identity resolution ($identify, $create_alias, or regular event)
                let (pid, is_new) = resolve_event_identity_tx(
                    &core_tx,
                    item,
                    now_ms,
                    &mut continuity_flags_cache,
                    &mut merges,
                    &mut responses[item.batch_idx].warnings,
                )?;
                item.person_id = pid;
                item.is_new_person = is_new;

                // 3c. B2B groups resolution ($groupidentify and $groups)
                resolve_event_groups_tx(
                    &core_tx,
                    &self.inner.caches.group_types,
                    &self.inner.caches.group_ids,
                    &mut local_group_types,
                    &mut new_group_types,
                    &mut local_group_ids,
                    &mut new_group_ids,
                    item,
                    now_ms,
                    &mut responses[item.batch_idx].warnings,
                )?;
            }

            // 3d. Transitive intra-batch person_id remapping BEFORE writing daily_person_rollups
            let final_remap = build_transitive_merge_map(&merges);
            if !final_remap.is_empty() {
                for item in &mut surviving {
                    if let Some(&canonical) = final_remap.get(&(item.project_id, item.person_id)) {
                        item.person_id = canonical;
                    }
                }
            }

            // 3e. Update event_names.(first_seen_ms, last_seen_ms) once per distinct (project_id, event_name_id)
            {
                let mut stmt = core_tx.prepare_cached(
                    "UPDATE event_names
                     SET first_seen_ms = MIN(first_seen_ms, ?1),
                         last_seen_ms  = MAX(last_seen_ms, ?2)
                     WHERE id = ?3",
                )?;
                for ((_, ename_id), (min_ts, max_ts)) in event_name_ts_bounds {
                    stmt.execute(params![min_ts, max_ts, ename_id])?;
                }
            }

            // 3f. Aggregate and flush permanent daily rollups, person_event_first_seen, and flag_exposure_events
            let mut ev_rollups: HashMap<(ProjectId, &str, i64), i64> = HashMap::new();
            let mut person_rollups: HashSet<(ProjectId, i64, PersonId)> = HashSet::new();
            let mut acq_rollups: HashMap<(ProjectId, &str, &AcquisitionDimensions), (i64, i64)> =
                HashMap::new();
            let mut first_seen_map: HashMap<(ProjectId, i64, PersonId), i64> = HashMap::new();
            let mut flag_exposures: Vec<BorrowedFlagExposure<'_>> = Vec::new();
            let mut session_person_links: HashMap<(ProjectId, String, PersonId), (&str, i64)> =
                HashMap::new();
            let mut session_rollups: HashSet<(ProjectId, i64, String)> = HashSet::new();

            for item in &surviving {
                *ev_rollups
                    .entry((item.project_id, item.day_str.as_str(), item.event_name_id))
                    .or_insert(0) += 1;
                person_rollups.insert((item.project_id, item.day_epoch, item.person_id));
                let acq = acq_rollups
                    .entry((item.project_id, item.day_str.as_str(), &item.acquisition))
                    .or_insert((0, 0));
                acq.0 += 1;
                if item.is_new_person {
                    acq.1 += 1;
                }
                first_seen_map
                    .entry((item.project_id, item.event_name_id, item.person_id))
                    .and_modify(|cur| *cur = (*cur).min(item.ts_ms))
                    .or_insert(item.ts_ms);
                if item.event_name == "$feature_flag_called" {
                    if let Some((flag_key, variant)) = extract_flag_exposure_from_map(&item.props) {
                        flag_exposures.push(BorrowedFlagExposure {
                            project_id: item.project_id,
                            flag_key,
                            ts_ms: item.ts_ms,
                            seq: item.seq.max(0),
                            uuid: &item.uuid_bytes,
                            person_id: item.person_id,
                            variant,
                        });
                    }
                }
                if let Some(raw_sid) = item.props.get("$session_id").and_then(Value::as_str) {
                    if let Some(norm_sid) = crate::replays::normalize_session_id_str(raw_sid) {
                        session_rollups.insert((item.project_id, item.day_epoch, norm_sid.clone()));
                        session_person_links
                            .entry((item.project_id, norm_sid, item.person_id))
                            .and_modify(|(did, max_ts)| {
                                if item.ts_ms >= *max_ts {
                                    *max_ts = item.ts_ms;
                                    *did = item.distinct_id.as_str();
                                }
                            })
                            .or_insert((item.distinct_id.as_str(), item.ts_ms));
                    }
                }
            }

            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO daily_event_rollups (project_id, day, event_name_id, event_count)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(project_id, day, event_name_id)
                     DO UPDATE SET event_count = event_count + excluded.event_count",
                )?;
                for ((pid, day, ename_id), cnt) in ev_rollups {
                    stmt.execute(params![pid, day, ename_id, cnt])?;
                }
            }

            apply_person_rollup_inserts_with_bitmaps(&core_tx, &person_rollups)?;

            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO daily_acquisition_rollups (
                         project_id, day, utm_source, utm_medium, utm_campaign,
                         referring_domain, landing_path, event_count, new_person_count
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path)
                     DO UPDATE SET
                         event_count = event_count + excluded.event_count,
                         new_person_count = new_person_count + excluded.new_person_count",
                )?;
                for ((pid, day, acq), (ev_cnt, new_p_cnt)) in acq_rollups {
                    stmt.execute(params![
                        pid,
                        day,
                        acq.utm_source.as_str(),
                        acq.utm_medium.as_str(),
                        acq.utm_campaign.as_str(),
                        acq.referring_domain.as_str(),
                        acq.landing_path.as_str(),
                        ev_cnt,
                        new_p_cnt,
                    ])?;
                }
            }

            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(event_name_id, project_id, person_id)
                     DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms)
                     WHERE excluded.first_ts_ms < first_ts_ms",
                )?;
                for ((pid, ename_id, person_id), first_ts_ms) in first_seen_map {
                    stmt.execute(params![pid, ename_id, person_id, first_ts_ms])?;
                }
            }

            let mut inserted_phase1_exposures: Vec<(&str, ProjectId, i64, i64, [u8; 16])> =
                Vec::new();
            if !flag_exposures.is_empty() {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT OR IGNORE INTO flag_exposure_events (
                         project_id, feature_flag_key, ts_ms, seq, uuid, person_id, variant
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )?;
                for exp in flag_exposures {
                    let changed = stmt.execute(params![
                        exp.project_id,
                        exp.flag_key,
                        exp.ts_ms,
                        exp.seq,
                        exp.uuid.as_slice(),
                        exp.person_id,
                        exp.variant,
                    ])?;
                    if track_phase1_exposures && changed > 0 {
                        inserted_phase1_exposures.push((
                            exp.flag_key,
                            exp.project_id,
                            exp.ts_ms,
                            exp.seq,
                            *exp.uuid,
                        ));
                    }
                }
            }

            if !session_person_links.is_empty() {
                let mut sp_stmt = core_tx.prepare_cached(
                    "INSERT INTO session_persons (project_id, session_id, person_id, distinct_id, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(project_id, session_id, person_id)
                     DO UPDATE SET
                         distinct_id   = excluded.distinct_id,
                         updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)",
                )?;
                let mut rs_stmt = core_tx.prepare_cached(
                    "UPDATE replay_sessions
                     SET person_id   = COALESCE(person_id, ?3),
                         distinct_id = COALESCE(distinct_id, ?4)
                     WHERE project_id = ?1
                       AND session_id = ?2
                       AND (person_id IS NULL OR distinct_id IS NULL)",
                )?;
                for ((pid, sid_str, person_id), (distinct_id, max_ts_ms)) in session_person_links {
                    sp_stmt.execute(params![
                        pid,
                        sid_str.as_str(),
                        person_id,
                        distinct_id,
                        max_ts_ms.max(now_ms),
                    ])?;
                    if let Ok(uuid) = Uuid::parse_str(&sid_str) {
                        rs_stmt.execute(params![
                            pid,
                            uuid.as_bytes().as_slice(),
                            person_id,
                            distinct_id,
                        ])?;
                    }
                }
            }

            if !session_rollups.is_empty() {
                let mut sr_stmt = core_tx.prepare_cached(
                    "INSERT OR IGNORE INTO daily_session_rollups (project_id, day_epoch, session_id)
                     VALUES (?1, ?2, ?3)",
                )?;
                for (pid, day_epoch, sid_str) in session_rollups {
                    sr_stmt.execute(params![pid, day_epoch, sid_str.as_str()])?;
                }
            }

            // Step 4: Rewrite historical merged person_ids & insert compressed events in ONE
            // `events.db` transaction BEFORE committing `core_tx`. Any DML error rolls back BOTH
            // `events_tx` and `core_tx` cleanly (zero error-path cross-DB split-brain).
            let events_tx = events_guard
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;

            if !final_remap.is_empty() {
                let mut rewrite_stmt = events_tx.prepare_cached(
                    "UPDATE events SET person_id = ?1 WHERE project_id = ?2 AND person_id = ?3",
                )?;
                for ((proj_id, old_pid), new_pid) in final_remap {
                    if old_pid != new_pid {
                        rewrite_stmt.execute(params![new_pid, proj_id, old_pid])?;
                    }
                }
            }

            {
                let mut dedup_ins = events_tx.prepare_cached(
                    "INSERT OR IGNORE INTO event_dedup (project_id, uuid) VALUES (?1, ?2)",
                )?;
                let mut ev_ins = events_tx.prepare_cached(
                    "INSERT INTO events (
                         project_id, uuid, event_name_id, person_id, ts_ms, seq,
                         group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                )?;

                for item in &surviving {
                    let inserted =
                        dedup_ins.execute(params![item.project_id, item.uuid_bytes.as_slice()])?;
                    if inserted == 0 {
                        responses[item.batch_idx].deduplicated += 1;
                        continue;
                    }
                    ev_ins.execute(params![
                        item.project_id,
                        item.uuid_bytes.as_slice(),
                        item.event_name_id,
                        item.person_id,
                        item.ts_ms,
                        item.seq,
                        item.group_ids[0],
                        item.group_ids[1],
                        item.group_ids[2],
                        item.group_ids[3],
                        item.group_ids[4],
                        item.props_zstd.as_slice(),
                    ])?;
                    responses[item.batch_idx].accepted += 1;
                }
            }

            // Step 5: Atomic back-to-back cross-DB commit under `cross_db_commit_lock.write()`.
            // Always commits `core_tx` (`t_C`) strictly before `events_tx` (`t_E`) so external /
            // crash-recovery readers pinning `events_db` before `main` never observe `(C1, E2)`.
            {
                let _commit_guard = self.lock_cross_db_commit_write();
                core_tx.commit()?;
                events_tx.commit()?;
            }

            // Record newly committed expired exposures strictly AFTER both commits succeed while
            // `core_writer` is still held (zero overhead when Phase 1 is inactive; rollback-safe).
            if !inserted_phase1_exposures.is_empty() {
                core_state.record_post_fence_exposures(inserted_phase1_exposures);
            }

            // Update shared in-memory caches ONLY AFTER both transactions commit!
            self.inner.caches.insert_event_names(new_event_names);
            if !new_group_types.is_empty() {
                if let Ok(mut map) = self.inner.caches.group_types.write() {
                    for (pid, gtype, gti) in new_group_types {
                        map.insert((pid, gtype), gti);
                    }
                }
            }
            for (pid, gti, gkey, gid) in new_group_ids {
                self.inner.caches.insert_group_id(pid, gti, gkey, gid);
            }
        }

        Ok(responses)
    }

    /// Ensures an `event_names` dictionary entry exists for `(project_id, name)` and returns its integer ID.
    ///
    /// Useful for M2-D `benches/` pre-seeding event names before parallel compression.
    pub fn ensure_event_name(
        &self,
        project_id: ProjectId,
        name: &str,
        seen_ms: i64,
    ) -> Result<i64, StorageError> {
        let mut core_guard = self.lock_core_writer()?;
        let tx = core_guard
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id: i64 = tx.query_row(
            "INSERT INTO event_names (project_id, name, first_seen_ms, last_seen_ms)
             VALUES (?1, ?2, ?3, ?3)
             ON CONFLICT(project_id, name) DO UPDATE SET
                 first_seen_ms = MIN(first_seen_ms, excluded.first_seen_ms),
                 last_seen_ms  = MAX(last_seen_ms, excluded.last_seen_ms)
             RETURNING id",
            params![project_id, name, seen_ms],
            |r| r.get(0),
        )?;
        tx.commit()?;
        self.inner
            .caches
            .insert_event_name(project_id, name.to_owned(), id);
        Ok(id)
    }

    /// Bulk-seeds `persons` and `person_distinct_ids` in a single `core.db` transaction.
    pub fn seed_persons_batch(
        &self,
        project_id: ProjectId,
        persons: &[SeedPersonRow],
    ) -> Result<Vec<PersonId>, StorageError> {
        if persons.is_empty() {
            return Ok(Vec::new());
        }
        let mut core_guard = self.lock_core_writer()?;
        let tx = core_guard
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut ids = Vec::with_capacity(persons.len());
        {
            let mut p_stmt = tx.prepare_cached(
                "INSERT INTO persons (project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 RETURNING id",
            )?;
            let mut d_stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO person_distinct_ids (project_id, distinct_id, person_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            for row in persons {
                let pid: PersonId = p_stmt.query_row(
                    params![
                        project_id,
                        row.uuid.as_slice(),
                        i64::from(row.is_identified),
                        row.properties_json.as_str(),
                        row.created_at_ms,
                        row.updated_at_ms,
                    ],
                    |r| r.get(0),
                )?;
                for did in &row.distinct_ids {
                    d_stmt.execute(params![project_id, did.as_str(), pid, row.created_at_ms])?;
                }
                ids.push(pid);
            }
        }
        tx.commit()?;
        Ok(ids)
    }

    /// Bulk-seeds B2B `groups` for `group_type` in a single `core.db` transaction.
    pub fn seed_groups_batch(
        &self,
        project_id: ProjectId,
        group_type: &str,
        groups: &[SeedGroupRow],
    ) -> Result<(GroupTypeIndex, Vec<GroupId>), StorageError> {
        let mut core_guard = self.lock_core_writer()?;
        let tx = core_guard
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let now_ms = Utc::now().timestamp_millis();

        let existing: Option<GroupTypeIndex> = tx
            .query_row(
                "SELECT group_type_index FROM group_type_mappings WHERE project_id = ?1 AND group_type = ?2",
                params![project_id, group_type],
                |r| r.get(0),
            )
            .optional()?;

        let gti = match existing {
            Some(idx) => idx,
            None => {
                let used = load_used_group_type_indices(&tx, project_id)?;
                let next_idx = (0u8..5).find(|i| !used.contains(i)).ok_or_else(|| {
                    StorageError::InvalidInput(format!(
                        "maximum of 5 group types reached for project {project_id}"
                    ))
                })?;
                tx.execute(
                    "INSERT INTO group_type_mappings (project_id, group_type, group_type_index, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![project_id, group_type, i64::from(next_idx), now_ms],
                )?;
                next_idx
            }
        };

        let mut ids = Vec::with_capacity(groups.len());
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO groups (project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(project_id, group_type_index, group_key) DO UPDATE SET
                     properties = excluded.properties,
                     updated_at_ms = excluded.updated_at_ms
                 RETURNING id",
            )?;
            for row in groups {
                let gid: GroupId = stmt.query_row(
                    params![
                        project_id,
                        i64::from(gti),
                        row.group_key.as_str(),
                        row.properties_json.as_str(),
                        row.created_at_ms,
                        row.updated_at_ms,
                    ],
                    |r| r.get(0),
                )?;
                ids.push(gid);
            }
        }

        tx.commit()?;
        if let Ok(mut map) = self.inner.caches.group_types.write() {
            map.insert((project_id, group_type.to_owned()), gti);
        }
        Ok((gti, ids))
    }

    /// High-throughput bulk-seed helper for M2-D `benches/`: writes pre-compressed event rows into
    /// `events` + `event_dedup` (1 `events.db` transaction) and updates `event_names`,
    /// `daily_event_rollups`, `daily_person_rollups`, and `daily_acquisition_rollups` (1 `core.db`
    /// transaction).
    ///
    /// Returns the number of newly inserted (non-duplicate) rows.
    pub fn seed_precompressed_events_batch(
        &self,
        rows: &[PrecompressedEventRow],
    ) -> Result<usize, StorageError> {
        if rows.is_empty() {
            return Ok(0);
        }

        // Strict acyclic lock order: acquire `events_writer` FIRST, then `core_writer`, then
        // `cross_db_commit_lock.write()`. Keep `events_tx` open until `core_tx` DML succeeds so
        // both transactions commit atomically back-to-back in `t_C < t_E` order.
        let mut events_guard = self.lock_events_writer()?;
        let events_state = &mut *events_guard;
        let mut inserted_indices: Vec<usize> = Vec::with_capacity(rows.len());

        let events_tx = events_state
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut dedup_stmt = events_tx.prepare_cached(
                "INSERT OR IGNORE INTO event_dedup (project_id, uuid) VALUES (?1, ?2)",
            )?;
            let mut ev_stmt = events_tx.prepare_cached(
                "INSERT INTO events (
                     project_id, uuid, event_name_id, person_id, ts_ms, seq,
                     group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            )?;

            for (idx, row) in rows.iter().enumerate() {
                let changed = dedup_stmt.execute(params![row.project_id, row.uuid.as_slice()])?;
                if changed == 0 {
                    continue;
                }
                ev_stmt.execute(params![
                    row.project_id,
                    row.uuid.as_slice(),
                    row.event_name_id,
                    row.person_id,
                    row.ts_ms,
                    row.seq,
                    row.group_ids[0],
                    row.group_ids[1],
                    row.group_ids[2],
                    row.group_ids[3],
                    row.group_ids[4],
                    row.props_zstd.as_slice(),
                ])?;
                inserted_indices.push(idx);
            }
        }

        if inserted_indices.is_empty() {
            events_tx.rollback()?;
            return Ok(0);
        }

        // Aggregate rollups, person_event_first_seen, and hot-cache flag_exposure_events in memory
        // before opening core.db transaction.
        let mut day_str_cache: HashMap<i64, String> = HashMap::new();
        let mut ev_rollups: HashMap<(ProjectId, i64, i64), i64> = HashMap::new();
        let mut person_rollups: HashSet<(ProjectId, i64, PersonId)> = HashSet::new();
        let mut acq_rollups: HashMap<(ProjectId, i64, AcquisitionDimensions), (i64, i64)> =
            HashMap::new();
        let mut ename_bounds: HashMap<i64, (i64, i64)> = HashMap::new();
        let mut first_seen: HashMap<(i64, ProjectId, PersonId), i64> = HashMap::new();
        let mut distinct_projects: HashSet<ProjectId> = HashSet::new();

        for &idx in &inserted_indices {
            let row = &rows[idx];
            distinct_projects.insert(row.project_id);
            let day_epoch = row.ts_ms.div_euclid(MILLIS_PER_DAY);
            day_str_cache
                .entry(day_epoch)
                .or_insert_with(|| crate::analytics::day_str_from_epoch(day_epoch));

            *ev_rollups
                .entry((row.project_id, day_epoch, row.event_name_id))
                .or_insert(0) += 1;
            person_rollups.insert((row.project_id, day_epoch, row.person_id));

            let dims = row.acquisition.clone().unwrap_or_default();
            let entry = acq_rollups
                .entry((row.project_id, day_epoch, dims))
                .or_insert((0, 0));
            entry.0 += 1;
            if row.is_new_person {
                entry.1 += 1;
            }

            ename_bounds
                .entry(row.event_name_id)
                .and_modify(|(mn, mx)| {
                    *mn = (*mn).min(row.ts_ms);
                    *mx = (*mx).max(row.ts_ms);
                })
                .or_insert((row.ts_ms, row.ts_ms));

            first_seen
                .entry((row.event_name_id, row.project_id, row.person_id))
                .and_modify(|cur| *cur = (*cur).min(row.ts_ms))
                .or_insert(row.ts_ms);
        }

        // Sort PEFS keys in exact PK order `(event_name_id, project_id, person_id)` for sequential leaf hits.
        let mut sorted_first_seen: Vec<((i64, ProjectId, PersonId), i64)> =
            first_seen.into_iter().collect();
        sorted_first_seen.sort_unstable_by_key(|&(k, _)| k);

        // Resolve cached `$feature_flag_called` event_name_ids before acquiring `core_writer`.
        let mut cached_flag_eids: HashMap<ProjectId, i64> = HashMap::new();
        let mut uncached_projects: Vec<ProjectId> = Vec::new();
        if let Ok(cache) = self.inner.caches.event_names.read() {
            for &pid in &distinct_projects {
                if let Some(&eid) = cache.get(&(pid, "$feature_flag_called".to_owned())) {
                    cached_flag_eids.insert(pid, eid);
                } else {
                    uncached_projects.push(pid);
                }
            }
        } else {
            uncached_projects.extend(distinct_projects.iter().copied());
        }

        let mut flag_exposures: Vec<OwnedFlagExposure> = Vec::new();
        if !cached_flag_eids.is_empty() {
            for &idx in &inserted_indices {
                let row = &rows[idx];
                if cached_flag_eids.get(&row.project_id) == Some(&row.event_name_id) {
                    if let Some((flag_key, variant)) =
                        extract_flag_exposure_from_zstd(&mut events_state.codec, &row.props_zstd)
                    {
                        flag_exposures.push(OwnedFlagExposure {
                            project_id: row.project_id,
                            flag_key,
                            ts_ms: row.ts_ms,
                            seq: row.seq.max(0),
                            uuid: row.uuid,
                            person_id: row.person_id,
                            variant,
                        });
                    }
                }
            }
        }

        let mut newly_cached_flag_eids: Vec<(ProjectId, String, i64)> = Vec::new();
        {
            let mut core_guard = self.lock_core_writer()?;
            let core_state = &mut *core_guard;
            let track_phase1_exposures = core_state.phase1_protection.is_some();
            let core_tx = core_state
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            {
                let mut stmt = core_tx.prepare_cached(
                    "UPDATE event_names
                     SET first_seen_ms = MIN(first_seen_ms, ?1),
                         last_seen_ms  = MAX(last_seen_ms, ?2)
                     WHERE id = ?3",
                )?;
                for (ename_id, (min_ts, max_ts)) in ename_bounds {
                    stmt.execute(params![min_ts, max_ts, ename_id])?;
                }
            }
            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO daily_event_rollups (project_id, day, event_name_id, event_count)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(project_id, day, event_name_id)
                     DO UPDATE SET event_count = event_count + excluded.event_count",
                )?;
                for ((pid, day_epoch, ename_id), cnt) in ev_rollups {
                    let day = &day_str_cache[&day_epoch];
                    stmt.execute(params![pid, day.as_str(), ename_id, cnt])?;
                }
            }
            apply_person_rollup_inserts_with_bitmaps(&core_tx, &person_rollups)?;
            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO daily_acquisition_rollups (
                         project_id, day, utm_source, utm_medium, utm_campaign,
                         referring_domain, landing_path, event_count, new_person_count
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                     ON CONFLICT(project_id, day, utm_source, utm_medium, utm_campaign, referring_domain, landing_path)
                     DO UPDATE SET
                         event_count = event_count + excluded.event_count,
                         new_person_count = new_person_count + excluded.new_person_count",
                )?;
                for ((pid, day_epoch, acq), (ev_cnt, new_p_cnt)) in acq_rollups {
                    let day = &day_str_cache[&day_epoch];
                    stmt.execute(params![
                        pid,
                        day.as_str(),
                        acq.utm_source.as_str(),
                        acq.utm_medium.as_str(),
                        acq.utm_campaign.as_str(),
                        acq.referring_domain.as_str(),
                        acq.landing_path.as_str(),
                        ev_cnt,
                        new_p_cnt,
                    ])?;
                }
            }
            {
                let mut stmt = core_tx.prepare_cached(
                    "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(event_name_id, project_id, person_id)
                     DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms)
                     WHERE excluded.first_ts_ms < first_ts_ms",
                )?;
                for ((ename_id, pid, person_id), first_ts_ms) in sorted_first_seen {
                    stmt.execute(params![pid, ename_id, person_id, first_ts_ms])?;
                }
            }

            // Cold-cache fallback for projects whose `$feature_flag_called` event_name_id wasn't cached yet.
            if !uncached_projects.is_empty() {
                let mut discovered_flag_eids: HashMap<ProjectId, i64> = HashMap::new();
                {
                    let mut lookup = core_tx.prepare_cached(
                        "SELECT id FROM event_names
                         WHERE project_id = ?1 AND name = '$feature_flag_called'",
                    )?;
                    for pid in uncached_projects {
                        if let Some(eid) =
                            lookup.query_row([pid], |r| r.get::<_, i64>(0)).optional()?
                        {
                            discovered_flag_eids.insert(pid, eid);
                            newly_cached_flag_eids.push((
                                pid,
                                "$feature_flag_called".to_owned(),
                                eid,
                            ));
                        }
                    }
                }
                if !discovered_flag_eids.is_empty() {
                    for &idx in &inserted_indices {
                        let row = &rows[idx];
                        if discovered_flag_eids.get(&row.project_id) == Some(&row.event_name_id) {
                            if let Some((flag_key, variant)) = extract_flag_exposure_from_zstd(
                                &mut events_state.codec,
                                &row.props_zstd,
                            ) {
                                flag_exposures.push(OwnedFlagExposure {
                                    project_id: row.project_id,
                                    flag_key,
                                    ts_ms: row.ts_ms,
                                    seq: row.seq.max(0),
                                    uuid: row.uuid,
                                    person_id: row.person_id,
                                    variant,
                                });
                            }
                        }
                    }
                }
            }

            let mut inserted_phase1_exposures: Vec<(String, ProjectId, i64, i64, [u8; 16])> =
                Vec::new();
            if !flag_exposures.is_empty() {
                flag_exposures.sort_unstable_by(|a, b| {
                    a.flag_key
                        .cmp(&b.flag_key)
                        .then_with(|| a.project_id.cmp(&b.project_id))
                        .then_with(|| a.ts_ms.cmp(&b.ts_ms))
                        .then_with(|| a.seq.cmp(&b.seq))
                        .then_with(|| a.uuid.cmp(&b.uuid))
                });
                let mut stmt = core_tx.prepare_cached(
                    "INSERT OR IGNORE INTO flag_exposure_events (
                         project_id, feature_flag_key, ts_ms, seq, uuid, person_id, variant
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )?;
                for exp in flag_exposures {
                    let changed = stmt.execute(params![
                        exp.project_id,
                        exp.flag_key.as_str(),
                        exp.ts_ms,
                        exp.seq,
                        exp.uuid.as_slice(),
                        exp.person_id,
                        exp.variant.as_str(),
                    ])?;
                    if track_phase1_exposures && changed > 0 {
                        inserted_phase1_exposures.push((
                            exp.flag_key,
                            exp.project_id,
                            exp.ts_ms,
                            exp.seq,
                            exp.uuid,
                        ));
                    }
                }
            }

            {
                let _commit_guard = self.lock_cross_db_commit_write();
                core_tx.commit()?;
                events_tx.commit()?;
            }

            if !inserted_phase1_exposures.is_empty() {
                core_state.record_post_fence_exposures(
                    inserted_phase1_exposures
                        .iter()
                        .map(|(k, pid, ts, seq, uuid)| (k.as_str(), *pid, *ts, *seq, *uuid)),
                );
            }
        }

        self.inner.caches.insert_event_names(newly_cached_flag_eids);

        Ok(inserted_indices.len())
    }
}

fn merge_property_sources(
    nested: Option<&PropertyMap>,
    top_level: Option<&PropertyMap>,
) -> Option<PropertyMap> {
    match (nested, top_level) {
        (None, None) => None,
        (Some(n), None) => (!n.is_empty()).then(|| n.clone()),
        (None, Some(t)) => (!t.is_empty()).then(|| t.clone()),
        (Some(n), Some(t)) => {
            let mut out = n.clone();
            for (k, v) in t {
                out.insert(k.clone(), v.clone());
            }
            (!out.is_empty()).then_some(out)
        }
    }
}

fn merge_three_property_sources(
    first: Option<&PropertyMap>,
    second: Option<&PropertyMap>,
    third: Option<&PropertyMap>,
) -> Option<PropertyMap> {
    let mut out = PropertyMap::new();
    for map in [first, second, third].into_iter().flatten() {
        for (k, v) in map {
            out.insert(k.clone(), v.clone());
        }
    }
    (!out.is_empty()).then_some(out)
}

fn extract_acquisition(props: &PropertyMap) -> AcquisitionDimensions {
    let utm_source = prop_str_truncated(props, "utm_source");
    let utm_medium = prop_str_truncated(props, "utm_medium");
    let utm_campaign = prop_str_truncated(props, "utm_campaign");
    let referring_domain = prop_str_truncated(props, "$referring_domain");
    let mut landing_path = prop_str_truncated(props, "$pathname");
    if landing_path.is_empty() {
        if let Some(url) = props.get("$current_url").and_then(Value::as_str) {
            landing_path = extract_path_from_url(url);
        }
    }
    AcquisitionDimensions {
        utm_source,
        utm_medium,
        utm_campaign,
        referring_domain,
        landing_path,
    }
}

fn prop_str_truncated(props: &PropertyMap, key: &str) -> String {
    props
        .get(key)
        .and_then(Value::as_str)
        .map(|s| s.trim().chars().take(MAX_ACQ_DIM_CHARS).collect())
        .unwrap_or_default()
}

fn extract_path_from_url(url: &str) -> String {
    let trimmed = url.trim();
    let after_scheme = match trimmed.find("://") {
        Some(idx) => &trimmed[idx + 3..],
        None => trimmed,
    };
    let path_start = match after_scheme.find('/') {
        Some(idx) => &after_scheme[idx..],
        None => return String::new(),
    };
    let path_only = path_start.split(['?', '#']).next().unwrap_or(path_start);
    path_only.chars().take(MAX_ACQ_DIM_CHARS).collect()
}

fn resolve_event_name_tx(
    tx: &Connection,
    shared_cache: &std::sync::RwLock<HashMap<(ProjectId, String), i64>>,
    local_cache: &mut HashMap<(ProjectId, String), i64>,
    pending_additions: &mut Vec<(ProjectId, String, i64)>,
    project_id: ProjectId,
    name: &str,
    ts_ms: i64,
) -> Result<i64, StorageError> {
    if let Some(&id) = local_cache.get(&(project_id, name.to_owned())) {
        return Ok(id);
    }
    if let Ok(guard) = shared_cache.read() {
        if let Some(&id) = guard.get(&(project_id, name.to_owned())) {
            local_cache.insert((project_id, name.to_owned()), id);
            return Ok(id);
        }
    }
    let id: i64 = tx.query_row(
        "INSERT INTO event_names (project_id, name, first_seen_ms, last_seen_ms)
         VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(project_id, name) DO UPDATE SET
             first_seen_ms = MIN(first_seen_ms, excluded.first_seen_ms),
             last_seen_ms  = MAX(last_seen_ms, excluded.last_seen_ms)
         RETURNING id",
        params![project_id, name, ts_ms],
        |r| r.get(0),
    )?;
    local_cache.insert((project_id, name.to_owned()), id);
    pending_additions.push((project_id, name.to_owned(), id));
    Ok(id)
}

fn lookup_person_ref_tx(
    tx: &Connection,
    project_id: ProjectId,
    distinct_id: &str,
) -> Result<Option<ExistingPersonRef>, StorageError> {
    let mut stmt = tx.prepare_cached(
        "SELECT p.id, p.is_identified
         FROM person_distinct_ids pdi
         JOIN persons p ON p.id = pdi.person_id
         WHERE pdi.project_id = ?1 AND pdi.distinct_id = ?2",
    )?;
    let row = stmt
        .query_row(params![project_id, distinct_id], |r| {
            let pid: PersonId = r.get(0)?;
            let ident: i64 = r.get(1)?;
            Ok(ExistingPersonRef {
                person_id: pid,
                is_identified: ident != 0,
            })
        })
        .optional()?;
    Ok(row)
}

fn load_person_props_and_created_tx(
    tx: &Connection,
    person_id: PersonId,
) -> Result<(PropertyMap, i64, bool), StorageError> {
    let mut stmt = tx.prepare_cached(
        "SELECT properties, created_at_ms, is_identified FROM persons WHERE id = ?1",
    )?;
    let (props_json, created_at_ms, is_ident): (String, i64, i64) =
        stmt.query_row([person_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
    let props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
    Ok((props, created_at_ms, is_ident != 0))
}

fn create_person_tx(
    tx: &Connection,
    project_id: ProjectId,
    distinct_ids: &[&str],
    is_identified: bool,
    props: &PropertyMap,
    created_at_ms: i64,
    updated_at_ms: i64,
) -> Result<PersonId, StorageError> {
    let person_uuid = Uuid::now_v7();
    let props_json = serde_json::to_string(props)?;
    let mut p_stmt = tx.prepare_cached(
        "INSERT INTO persons (project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         RETURNING id",
    )?;
    let pid: PersonId = p_stmt.query_row(
        params![
            project_id,
            person_uuid.as_bytes().as_slice(),
            i64::from(is_identified),
            props_json.as_str(),
            created_at_ms,
            updated_at_ms,
        ],
        |r| r.get(0),
    )?;
    let mut d_stmt = tx.prepare_cached(
        "INSERT INTO person_distinct_ids (project_id, distinct_id, person_id, created_at_ms)
         VALUES (?1, ?2, ?3, ?4)",
    )?;
    for &did in distinct_ids {
        d_stmt.execute(params![project_id, did, pid, created_at_ms])?;
    }
    Ok(pid)
}

fn update_person_props_tx(
    tx: &Connection,
    person_id: PersonId,
    set: Option<&PropertyMap>,
    set_once: Option<&PropertyMap>,
    mark_identified: bool,
    now_ms: i64,
) -> Result<(), StorageError> {
    if set.is_none() && set_once.is_none() && !mark_identified {
        return Ok(());
    }
    let (mut props, _, was_ident) = load_person_props_and_created_tx(tx, person_id)?;
    let props_changed = apply_person_property_updates(&mut props, set, set_once);
    let ident_changed = mark_identified && !was_ident;
    if props_changed || ident_changed {
        let props_json = serde_json::to_string(&props)?;
        let new_ident = i64::from(was_ident || mark_identified);
        let mut stmt = tx.prepare_cached(
            "UPDATE persons SET properties = ?1, is_identified = ?2, updated_at_ms = ?3 WHERE id = ?4",
        )?;
        stmt.execute(params![props_json.as_str(), new_ident, now_ms, person_id])?;
    }
    Ok(())
}

fn get_continuity_flags_tx<'a>(
    tx: &Connection,
    cache: &'a mut HashMap<ProjectId, Vec<String>>,
    project_id: ProjectId,
) -> Result<&'a [String], StorageError> {
    if let std::collections::hash_map::Entry::Vacant(e) = cache.entry(project_id) {
        let mut stmt = tx.prepare_cached(
            "SELECT key FROM feature_flags
             WHERE project_id = ?1 AND deleted = 0 AND ensure_experience_continuity = 1",
        )?;
        let keys: Vec<String> = stmt
            .query_map([project_id], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        e.insert(keys);
    }
    Ok(cache.get(&project_id).map(Vec::as_slice).unwrap_or(&[]))
}

fn seed_continuity_overrides_tx(
    tx: &Connection,
    cache: &mut HashMap<ProjectId, Vec<String>>,
    project_id: ProjectId,
    person_id: PersonId,
    hash_key: &str,
    now_ms: i64,
) -> Result<(), StorageError> {
    if hash_key.is_empty() {
        return Ok(());
    }
    let flags = get_continuity_flags_tx(tx, cache, project_id)?.to_vec();
    if flags.is_empty() {
        return Ok(());
    }
    let mut stmt = tx.prepare_cached(
        "INSERT OR IGNORE INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for flag_key in flags {
        stmt.execute(params![
            project_id,
            person_id,
            flag_key.as_str(),
            hash_key,
            now_ms
        ])?;
    }
    Ok(())
}

fn resolve_event_identity_tx(
    tx: &Connection,
    item: &PreparedEvent,
    now_ms: i64,
    continuity_cache: &mut HashMap<ProjectId, Vec<String>>,
    merges: &mut Vec<(ProjectId, PersonId, PersonId)>,
    warnings: &mut Vec<String>,
) -> Result<(PersonId, bool), StorageError> {
    if item.event_name == "$identify" {
        if let Some(anon_id) = item.props.get("$anon_distinct_id").and_then(Value::as_str) {
            return execute_merge_flow_tx(
                tx,
                item.project_id,
                &item.distinct_id,
                anon_id,
                item.ts_ms,
                now_ms,
                item.eff_set.as_ref(),
                item.eff_set_once.as_ref(),
                continuity_cache,
                merges,
                warnings,
            );
        }

        // $identify without $anon_distinct_id
        if is_distinct_id_unmergeable(&item.distinct_id) {
            warnings.push(format!(
                "Rejected illegal distinct_id '{}'",
                item.distinct_id
            ));
            return resolve_regular_person_tx(
                tx,
                item.project_id,
                &item.distinct_id,
                false,
                item.ts_ms,
                now_ms,
                item.eff_set.as_ref(),
                item.eff_set_once.as_ref(),
            );
        }

        return resolve_regular_person_tx(
            tx,
            item.project_id,
            &item.distinct_id,
            true,
            item.ts_ms,
            now_ms,
            item.eff_set.as_ref(),
            item.eff_set_once.as_ref(),
        );
    }

    if item.event_name == "$create_alias" {
        if let Some(alias) = item.props.get("alias").and_then(Value::as_str) {
            return execute_merge_flow_tx(
                tx,
                item.project_id,
                &item.distinct_id,
                alias,
                item.ts_ms,
                now_ms,
                item.eff_set.as_ref(),
                item.eff_set_once.as_ref(),
                continuity_cache,
                merges,
                warnings,
            );
        }
        warnings.push("$create_alias missing 'alias' property".to_owned());
    }

    resolve_regular_person_tx(
        tx,
        item.project_id,
        &item.distinct_id,
        false,
        item.ts_ms,
        now_ms,
        item.eff_set.as_ref(),
        item.eff_set_once.as_ref(),
    )
}

#[allow(clippy::too_many_arguments)]
fn resolve_regular_person_tx(
    tx: &Connection,
    project_id: ProjectId,
    distinct_id: &str,
    mark_identified: bool,
    ts_ms: i64,
    now_ms: i64,
    eff_set: Option<&PropertyMap>,
    eff_set_once: Option<&PropertyMap>,
) -> Result<(PersonId, bool), StorageError> {
    if let Some(existing) = lookup_person_ref_tx(tx, project_id, distinct_id)? {
        update_person_props_tx(
            tx,
            existing.person_id,
            eff_set,
            eff_set_once,
            mark_identified,
            now_ms,
        )?;
        Ok((existing.person_id, false))
    } else {
        let mut props = PropertyMap::new();
        apply_person_property_updates(&mut props, eff_set, eff_set_once);
        let pid = create_person_tx(
            tx,
            project_id,
            &[distinct_id],
            mark_identified,
            &props,
            ts_ms,
            now_ms,
        )?;
        Ok((pid, true))
    }
}

#[allow(clippy::too_many_arguments)]
fn execute_merge_flow_tx(
    tx: &Connection,
    project_id: ProjectId,
    primary_distinct_id: &str,
    secondary_distinct_id: &str,
    ts_ms: i64,
    now_ms: i64,
    eff_set: Option<&PropertyMap>,
    eff_set_once: Option<&PropertyMap>,
    continuity_cache: &mut HashMap<ProjectId, Vec<String>>,
    merges: &mut Vec<(ProjectId, PersonId, PersonId)>,
    warnings: &mut Vec<String>,
) -> Result<(PersonId, bool), StorageError> {
    let primary_ref = lookup_person_ref_tx(tx, project_id, primary_distinct_id)?;
    let secondary_ref = lookup_person_ref_tx(tx, project_id, secondary_distinct_id)?;

    match evaluate_person_merge(
        primary_distinct_id,
        secondary_distinct_id,
        primary_ref,
        secondary_ref,
    ) {
        MergeDecision::CreateNew {
            primary_distinct_id: p_did,
            secondary_distinct_id: s_did,
            is_identified,
        } => {
            let mut props = PropertyMap::new();
            apply_person_property_updates(&mut props, eff_set, eff_set_once);
            let mut dids = vec![p_did.as_str()];
            if let Some(ref sec) = s_did {
                if sec != &p_did {
                    dids.push(sec.as_str());
                }
            }
            let pid =
                create_person_tx(tx, project_id, &dids, is_identified, &props, ts_ms, now_ms)?;
            if let Some(ref sec) = s_did {
                seed_continuity_overrides_tx(tx, continuity_cache, project_id, pid, sec, now_ms)?;
            }
            Ok((pid, true))
        }
        MergeDecision::AttachDistinctId {
            target_person_id,
            new_distinct_id,
            mark_identified,
        } => {
            let mut stmt = tx.prepare_cached(
                "INSERT OR IGNORE INTO person_distinct_ids (project_id, distinct_id, person_id, created_at_ms)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            stmt.execute(params![
                project_id,
                new_distinct_id.as_str(),
                target_person_id,
                ts_ms
            ])?;
            update_person_props_tx(
                tx,
                target_person_id,
                eff_set,
                eff_set_once,
                mark_identified,
                now_ms,
            )?;
            seed_continuity_overrides_tx(
                tx,
                continuity_cache,
                project_id,
                target_person_id,
                secondary_distinct_id,
                now_ms,
            )?;
            Ok((target_person_id, false))
        }
        MergeDecision::AlreadySamePerson {
            person_id,
            mark_identified,
        } => {
            update_person_props_tx(
                tx,
                person_id,
                eff_set,
                eff_set_once,
                mark_identified,
                now_ms,
            )?;
            Ok((person_id, false))
        }
        MergeDecision::MergeIntoPrimary {
            primary_person_id,
            secondary_person_id,
            mark_identified,
        } => {
            let (p_props, p_created_ms, p_ident) =
                load_person_props_and_created_tx(tx, primary_person_id)?;
            let (s_props, s_created_ms, _) =
                load_person_props_and_created_tx(tx, secondary_person_id)?;

            let p_created =
                DateTime::from_timestamp_millis(p_created_ms).unwrap_or(DateTime::UNIX_EPOCH);
            let s_created =
                DateTime::from_timestamp_millis(s_created_ms).unwrap_or(DateTime::UNIX_EPOCH);

            let merged_props = merge_person_properties(
                &p_props,
                p_created,
                &s_props,
                s_created,
                eff_set,
                eff_set_once,
            );
            let merged_json = serde_json::to_string(&merged_props)?;
            let min_created_ms = p_created_ms.min(s_created_ms);
            let final_ident = i64::from(p_ident || mark_identified);

            tx.execute(
                "UPDATE persons
                 SET properties = ?1, created_at_ms = ?2, is_identified = ?3, updated_at_ms = ?4
                 WHERE id = ?5",
                params![
                    merged_json.as_str(),
                    min_created_ms,
                    final_ident,
                    now_ms,
                    primary_person_id
                ],
            )?;

            // Re-point all distinct_ids from secondary -> primary
            tx.execute(
                "UPDATE person_distinct_ids INDEXED BY idx_pdi_proj_person
                 SET person_id = ?1
                 WHERE project_id = ?2 AND person_id = ?3",
                params![primary_person_id, project_id, secondary_person_id],
            )?;

            // Migrate hash_key_overrides (preserve existing overrides on primary, then secondary, then seed anon)
            tx.execute(
                "INSERT OR IGNORE INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                 SELECT project_id, ?1, feature_flag_key, hash_key, created_at_ms
                 FROM hash_key_overrides
                 WHERE project_id = ?2 AND person_id = ?3",
                params![primary_person_id, project_id, secondary_person_id],
            )?;
            tx.execute(
                "DELETE FROM hash_key_overrides WHERE project_id = ?1 AND person_id = ?2",
                params![project_id, secondary_person_id],
            )?;
            seed_continuity_overrides_tx(
                tx,
                continuity_cache,
                project_id,
                primary_person_id,
                secondary_distinct_id,
                now_ms,
            )?;

            // Migrate cohort_memberships & keep cohorts.member_count exact
            let affected_cohorts: Vec<i64> = {
                let mut stmt = tx.prepare_cached(
                    "SELECT cohort_id FROM cohort_memberships WHERE project_id = ?1 AND person_id = ?2",
                )?;
                let ids = stmt
                    .query_map(params![project_id, secondary_person_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };
            if !affected_cohorts.is_empty() {
                tx.execute(
                    "INSERT OR IGNORE INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
                     SELECT project_id, cohort_id, ?1, added_at_ms
                     FROM cohort_memberships INDEXED BY idx_cohort_members_person
                     WHERE project_id = ?2 AND person_id = ?3",
                    params![primary_person_id, project_id, secondary_person_id],
                )?;
                tx.execute(
                    "DELETE FROM cohort_memberships INDEXED BY idx_cohort_members_person
                     WHERE project_id = ?1 AND person_id = ?2",
                    params![project_id, secondary_person_id],
                )?;
                let mut cnt_stmt = tx.prepare_cached(
                    "UPDATE cohorts
                     SET member_count = (
                         SELECT COUNT(*) FROM cohort_memberships
                         WHERE project_id = ?1 AND cohort_id = ?2
                     )
                     WHERE id = ?2",
                )?;
                for cid in affected_cohorts {
                    cnt_stmt.execute(params![project_id, cid])?;
                }
            }

            // Migrate daily_person_rollups + daily_person_bitmaps (prevents merge-day DAU double-counting!)
            migrate_person_rollup_bitmaps_for_merge(
                tx,
                project_id,
                primary_person_id,
                secondary_person_id,
            )?;

            // Migrate person_event_first_seen (preserving earliest first_ts_ms across merged identities!)
            tx.execute(
                "INSERT INTO person_event_first_seen (project_id, event_name_id, person_id, first_ts_ms)
                 SELECT project_id, event_name_id, ?1, first_ts_ms
                 FROM person_event_first_seen INDEXED BY idx_pefs_person_proj
                 WHERE project_id = ?2 AND person_id = ?3
                 ON CONFLICT(event_name_id, project_id, person_id)
                 DO UPDATE SET first_ts_ms = MIN(first_ts_ms, excluded.first_ts_ms)
                 WHERE excluded.first_ts_ms < first_ts_ms",
                params![primary_person_id, project_id, secondary_person_id],
            )?;
            tx.execute(
                "DELETE FROM person_event_first_seen INDEXED BY idx_pefs_person_proj
                 WHERE project_id = ?1 AND person_id = ?2",
                params![project_id, secondary_person_id],
            )?;

            // Migrate flag_exposure_events (re-attributes anonymous exposures to surviving primary person_id)
            tx.execute(
                "UPDATE flag_exposure_events INDEXED BY idx_flag_exposure_events_person_proj
                 SET person_id = ?1
                 WHERE project_id = ?2 AND person_id = ?3",
                params![primary_person_id, project_id, secondary_person_id],
            )?;

            // Flatten person_merges redirect chains
            tx.execute(
                "UPDATE person_merges INDEXED BY idx_person_merges_proj_new
                 SET new_person_id = ?1
                 WHERE project_id = ?2 AND new_person_id = ?3",
                params![primary_person_id, project_id, secondary_person_id],
            )?;
            tx.execute(
                "INSERT OR REPLACE INTO person_merges (project_id, old_person_id, new_person_id, merged_at_ms)
                 VALUES (?1, ?2, ?3, ?4)",
                params![project_id, secondary_person_id, primary_person_id, now_ms],
            )?;

            // Delete secondary person row
            tx.execute("DELETE FROM persons WHERE id = ?1", [secondary_person_id])?;

            merges.push((project_id, secondary_person_id, primary_person_id));
            Ok((primary_person_id, false))
        }
        MergeDecision::RefuseAlreadyIdentified {
            primary_person_id,
            secondary_person_id: _,
            warning,
        } => {
            warnings.push(warning);
            if let Some(pid) = primary_person_id {
                update_person_props_tx(tx, pid, eff_set, eff_set_once, true, now_ms)?;
                Ok((pid, false))
            } else {
                let mut props = PropertyMap::new();
                apply_person_property_updates(&mut props, eff_set, eff_set_once);
                let pid = create_person_tx(
                    tx,
                    project_id,
                    &[primary_distinct_id],
                    true,
                    &props,
                    ts_ms,
                    now_ms,
                )?;
                Ok((pid, true))
            }
        }
        MergeDecision::RejectIllegalDistinctId {
            offending_distinct_id: _,
            warning,
        } => {
            warnings.push(warning);
            resolve_regular_person_tx(
                tx,
                project_id,
                primary_distinct_id,
                false,
                ts_ms,
                now_ms,
                eff_set,
                eff_set_once,
            )
        }
    }
}

fn build_transitive_merge_map(
    merges: &[(ProjectId, PersonId, PersonId)],
) -> HashMap<(ProjectId, PersonId), PersonId> {
    if merges.is_empty() {
        return HashMap::new();
    }
    let mut direct: HashMap<(ProjectId, PersonId), PersonId> = HashMap::new();
    for &(proj, old_pid, new_pid) in merges {
        direct.insert((proj, old_pid), new_pid);
    }
    let keys: Vec<(ProjectId, PersonId)> = direct.keys().copied().collect();
    let mut flattened: HashMap<(ProjectId, PersonId), PersonId> =
        HashMap::with_capacity(keys.len());
    for (proj, start_pid) in keys {
        let mut curr = start_pid;
        let mut hops = 0usize;
        while let Some(&next) = direct.get(&(proj, curr)) {
            if next == curr || hops > direct.len() {
                break;
            }
            curr = next;
            hops += 1;
        }
        flattened.insert((proj, start_pid), curr);
    }
    flattened
}

fn load_used_group_type_indices(
    tx: &Connection,
    project_id: ProjectId,
) -> Result<HashSet<GroupTypeIndex>, StorageError> {
    let mut stmt = tx
        .prepare_cached("SELECT group_type_index FROM group_type_mappings WHERE project_id = ?1")?;
    let used: HashSet<GroupTypeIndex> = stmt
        .query_map([project_id], |r| r.get::<_, u8>(0))?
        .collect::<Result<HashSet<_>, _>>()?;
    Ok(used)
}

#[allow(clippy::too_many_arguments)]
fn resolve_group_type_index_tx(
    tx: &Connection,
    shared_cache: &std::sync::RwLock<HashMap<(ProjectId, String), GroupTypeIndex>>,
    local_cache: &mut HashMap<(ProjectId, String), GroupTypeIndex>,
    pending_additions: &mut Vec<(ProjectId, String, GroupTypeIndex)>,
    project_id: ProjectId,
    group_type: &str,
    now_ms: i64,
    warnings: &mut Vec<String>,
) -> Result<Option<GroupTypeIndex>, StorageError> {
    if group_type.trim().is_empty() {
        return Ok(None);
    }
    let key = (project_id, group_type.to_owned());
    if let Some(&idx) = local_cache.get(&key) {
        return Ok(Some(idx));
    }
    if let Ok(guard) = shared_cache.read() {
        if let Some(&idx) = guard.get(&key) {
            local_cache.insert(key, idx);
            return Ok(Some(idx));
        }
    }

    let existing: Option<GroupTypeIndex> = tx
        .query_row(
            "SELECT group_type_index FROM group_type_mappings WHERE project_id = ?1 AND group_type = ?2",
            params![project_id, group_type],
            |r| r.get(0),
        )
        .optional()?;
    if let Some(idx) = existing {
        local_cache.insert(key, idx);
        pending_additions.push((project_id, group_type.to_owned(), idx));
        return Ok(Some(idx));
    }

    let used = load_used_group_type_indices(tx, project_id)?;
    let Some(next_idx) = (0u8..5).find(|i| !used.contains(i)) else {
        warnings.push(format!(
            "Maximum of 5 group types reached for project; ignoring '{group_type}'"
        ));
        return Ok(None);
    };

    tx.execute(
        "INSERT INTO group_type_mappings (project_id, group_type, group_type_index, created_at_ms)
         VALUES (?1, ?2, ?3, ?4)",
        params![project_id, group_type, i64::from(next_idx), now_ms],
    )?;
    local_cache.insert(key, next_idx);
    pending_additions.push((project_id, group_type.to_owned(), next_idx));
    Ok(Some(next_idx))
}

#[allow(clippy::too_many_arguments)]
fn upsert_group_tx(
    tx: &Connection,
    shared_cache: &std::sync::RwLock<HashMap<(ProjectId, GroupTypeIndex, String), GroupId>>,
    local_cache: &mut HashMap<(ProjectId, GroupTypeIndex, String), GroupId>,
    pending_additions: &mut Vec<(ProjectId, GroupTypeIndex, String, GroupId)>,
    project_id: ProjectId,
    gti: GroupTypeIndex,
    group_key: &str,
    set: Option<&PropertyMap>,
    set_once: Option<&PropertyMap>,
    now_ms: i64,
) -> Result<GroupId, StorageError> {
    let has_updates = set.is_some_and(|m| !m.is_empty()) || set_once.is_some_and(|m| !m.is_empty());
    let cache_key = (project_id, gti, group_key.to_owned());

    if !has_updates {
        if let Some(&gid) = local_cache.get(&cache_key) {
            return Ok(gid);
        }
        if let Ok(guard) = shared_cache.read() {
            if let Some(&gid) = guard.get(&cache_key) {
                local_cache.insert(cache_key, gid);
                return Ok(gid);
            }
        }
    }

    let existing: Option<(GroupId, String)> = tx
        .query_row(
            "SELECT id, properties FROM groups
             WHERE project_id = ?1 AND group_type_index = ?2 AND group_key = ?3",
            params![project_id, i64::from(gti), group_key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    let gid = match existing {
        Some((gid, props_json)) => {
            if has_updates {
                let mut props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
                if apply_person_property_updates(&mut props, set, set_once) {
                    let updated_json = serde_json::to_string(&props)?;
                    tx.execute(
                        "UPDATE groups SET properties = ?1, updated_at_ms = ?2 WHERE id = ?3",
                        params![updated_json.as_str(), now_ms, gid],
                    )?;
                }
            }
            gid
        }
        None => {
            let mut props = PropertyMap::new();
            apply_person_property_updates(&mut props, set, set_once);
            let props_json = serde_json::to_string(&props)?;
            tx.query_row(
                "INSERT INTO groups (project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 RETURNING id",
                params![
                    project_id,
                    i64::from(gti),
                    group_key,
                    props_json.as_str(),
                    now_ms,
                    now_ms
                ],
                |r| r.get(0),
            )?
        }
    };

    local_cache.insert(cache_key, gid);
    pending_additions.push((project_id, gti, group_key.to_owned(), gid));
    Ok(gid)
}

fn value_as_group_key(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_event_groups_tx(
    tx: &Connection,
    shared_gt_cache: &std::sync::RwLock<HashMap<(ProjectId, String), GroupTypeIndex>>,
    shared_gid_cache: &std::sync::RwLock<HashMap<(ProjectId, GroupTypeIndex, String), GroupId>>,
    local_gt_cache: &mut HashMap<(ProjectId, String), GroupTypeIndex>,
    new_gt: &mut Vec<(ProjectId, String, GroupTypeIndex)>,
    local_gid_cache: &mut HashMap<(ProjectId, GroupTypeIndex, String), GroupId>,
    new_gid: &mut Vec<(ProjectId, GroupTypeIndex, String, GroupId)>,
    item: &mut PreparedEvent,
    now_ms: i64,
    warnings: &mut Vec<String>,
) -> Result<(), StorageError> {
    // 1. Handle $groupidentify
    if item.event_name == "$groupidentify" {
        if let (Some(gtype), Some(gkey)) = (
            item.props.get("$group_type").and_then(Value::as_str),
            item.props.get("$group_key").and_then(value_as_group_key),
        ) {
            if let Some(gti) = resolve_group_type_index_tx(
                tx,
                shared_gt_cache,
                local_gt_cache,
                new_gt,
                item.project_id,
                gtype,
                now_ms,
                warnings,
            )? {
                let gset = item.props.get("$group_set").and_then(Value::as_object);
                let gset_once = item.props.get("$group_set_once").and_then(Value::as_object);
                let gid = upsert_group_tx(
                    tx,
                    shared_gid_cache,
                    local_gid_cache,
                    new_gid,
                    item.project_id,
                    gti,
                    &gkey,
                    gset,
                    gset_once,
                    now_ms,
                )?;
                item.group_ids[usize::from(gti)] = Some(gid);
            }
        }
    }

    // 2. Handle $groups map on any event
    if let Some(groups_obj) = item.props.get("$groups").and_then(Value::as_object) {
        // Iterate deterministically (serde_json::Map is BTreeMap-backed)
        let pairs: BTreeMap<&str, String> = groups_obj
            .iter()
            .filter_map(|(k, v)| value_as_group_key(v).map(|gk| (k.as_str(), gk)))
            .collect();
        for (gtype, gkey) in pairs {
            if let Some(gti) = resolve_group_type_index_tx(
                tx,
                shared_gt_cache,
                local_gt_cache,
                new_gt,
                item.project_id,
                gtype,
                now_ms,
                warnings,
            )? {
                let gid = upsert_group_tx(
                    tx,
                    shared_gid_cache,
                    local_gid_cache,
                    new_gid,
                    item.project_id,
                    gti,
                    &gkey,
                    None,
                    None,
                    now_ms,
                )?;
                item.group_ids[usize::from(gti)] = Some(gid);
            }
        }
    }

    Ok(())
}

/// Extracts `($feature_flag, $feature_flag_response)` from an already-parsed [`PropertyMap`]
/// with zero allocations, matching `experiments.rs` exposure semantics identically:
/// - `$feature_flag`: non-empty JSON string (exact, untrimmed)
/// - `$feature_flag_response`: non-empty JSON string, `true` -> `"true"`, `false` -> `"false"`;
///   all other JSON types or missing values return `None`.
pub(crate) fn extract_flag_exposure_from_map(props: &PropertyMap) -> Option<(&str, &str)> {
    let flag_key = props
        .get("$feature_flag")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let variant = match props.get("$feature_flag_response") {
        Some(Value::String(s)) if !s.is_empty() => s.as_str(),
        Some(Value::Bool(true)) => "true",
        Some(Value::Bool(false)) => "false",
        _ => return None,
    };
    Some((flag_key, variant))
}

/// Extracts `($feature_flag, $feature_flag_response)` directly from a compressed `props_zstd` BLOB
/// without allocating a `PropertyMap` (`BTreeMap`) or intermediate `String`, preserving exact
/// JSON string-unescaping and last-key-wins parity with `serde_json::Map`.
pub(crate) fn extract_flag_exposure_from_zstd(
    codec: &mut PropsCodec,
    blob: &[u8],
) -> Option<(String, String)> {
    if blob.is_empty() {
        return None;
    }
    codec
        .decompress_with(blob, extract_flag_exposure_from_json)
        .ok()
        .flatten()
}

fn extract_flag_exposure_from_json(json: &str) -> Option<(String, String)> {
    let mut de = serde_json::Deserializer::from_str(json);
    let result = FlagExposureSeed.deserialize(&mut de).ok()?;
    de.end().ok()?;
    result
}

struct FlagExposureSeed;

impl<'de> DeserializeSeed<'de> for FlagExposureSeed {
    type Value = Option<(String, String)>;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_map(FlagExposureMapVisitor)
    }
}

struct FlagExposureMapVisitor;

impl<'de> Visitor<'de> for FlagExposureMapVisitor {
    type Value = Option<(String, String)>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("a JSON object of event properties")
    }

    fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
    where
        A: MapAccess<'de>,
    {
        let mut flag_key: Option<String> = None;
        let mut variant: Option<String> = None;

        while let Some(key) = map.next_key::<Cow<'de, str>>()? {
            match key.as_ref() {
                "$feature_flag" => {
                    // Unconditionally overwrite to preserve exact last-key-wins parity with PropertyMap.
                    flag_key = map.next_value_seed(FlagKeyValueSeed)?;
                }
                "$feature_flag_response" => {
                    variant = map.next_value_seed(FlagResponseValueSeed)?;
                }
                _ => {
                    let _: IgnoredAny = map.next_value()?;
                }
            }
        }

        Ok(flag_key.zip(variant))
    }
}

struct FlagKeyValueSeed;

impl<'de> DeserializeSeed<'de> for FlagKeyValueSeed {
    type Value = Option<String>;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(FlagKeyValueVisitor)
    }
}

struct FlagKeyValueVisitor;

impl<'de> Visitor<'de> for FlagKeyValueVisitor {
    type Value = Option<String>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("any JSON value for $feature_flag")
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
        Ok((!v.is_empty()).then(|| v.to_owned()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
        Ok((!v.is_empty()).then_some(v))
    }

    fn visit_bool<E: de::Error>(self, _v: bool) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_i64<E: de::Error>(self, _v: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _v: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _v: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_some<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}

struct FlagResponseValueSeed;

impl<'de> DeserializeSeed<'de> for FlagResponseValueSeed {
    type Value = Option<String>;

    fn deserialize<D>(self, deserializer: D) -> Result<Self::Value, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(FlagResponseValueVisitor)
    }
}

struct FlagResponseValueVisitor;

impl<'de> Visitor<'de> for FlagResponseValueVisitor {
    type Value = Option<String>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("any JSON value for $feature_flag_response")
    }

    fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
        Ok((!v.is_empty()).then(|| v.to_owned()))
    }

    fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
        Ok((!v.is_empty()).then_some(v))
    }

    fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> {
        Ok(Some(if v {
            "true".to_owned()
        } else {
            "false".to_owned()
        }))
    }

    fn visit_i64<E: de::Error>(self, _v: i64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_u64<E: de::Error>(self, _v: u64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_f64<E: de::Error>(self, _v: f64) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_none<E: de::Error>(self) -> Result<Self::Value, E> {
        Ok(None)
    }

    fn visit_some<D: Deserializer<'de>>(self, deserializer: D) -> Result<Self::Value, D::Error> {
        deserializer.deserialize_any(self)
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
        while seq.next_element::<IgnoredAny>()?.is_some() {}
        Ok(None)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
        while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn flag_exposure_extractors_match_all_edge_cases_and_last_key_wins() {
        let mut codec = PropsCodec::new().unwrap();

        // 1. Standard string & bool responses match across map and zstd extractors.
        for (raw, expected) in [
            (
                r#"{"$feature_flag":"checkout-exp","$feature_flag_response":"variant_a","$lib":"ratata-web"}"#,
                Some(("checkout-exp".to_owned(), "variant_a".to_owned())),
            ),
            (
                r#"{"$feature_flag":"bool-flag","$feature_flag_response":true}"#,
                Some(("bool-flag".to_owned(), "true".to_owned())),
            ),
            (
                r#"{"$feature_flag":"bool-flag","$feature_flag_response":false}"#,
                Some(("bool-flag".to_owned(), "false".to_owned())),
            ),
            // Escaped key name & escaped string values
            (
                r#"{"\u0024feature_flag":"exp-\"quoted\"","\u0024feature_flag_response":"v\/1"}"#,
                Some(("exp-\"quoted\"".to_owned(), "v/1".to_owned())),
            ),
            // Duplicate keys: last-key-wins (valid -> invalid = None; invalid -> valid = Some)
            (
                r#"{"$feature_flag":"exp1","$feature_flag":123,"$feature_flag_response":"control"}"#,
                None,
            ),
            (
                r#"{"$feature_flag":null,"$feature_flag":"exp1","$feature_flag_response":{"nested":[1,2]},"$feature_flag_response":"variant_b"}"#,
                Some(("exp1".to_owned(), "variant_b".to_owned())),
            ),
            // Empty strings rejected
            (
                r#"{"$feature_flag":"","$feature_flag_response":"control"}"#,
                None,
            ),
            (
                r#"{"$feature_flag":"exp1","$feature_flag_response":""}"#,
                None,
            ),
            // Non-string/non-bool response values rejected cleanly
            (
                r#"{"$feature_flag":"exp1","$feature_flag_response":42}"#,
                None,
            ),
            (
                r#"{"$feature_flag":"exp1","$feature_flag_response":null}"#,
                None,
            ),
            (
                r#"{"$feature_flag":"exp1","$feature_flag_response":["a","b"]}"#,
                None,
            ),
            (
                r#"{"$feature_flag":"exp1","$feature_flag_response":{"k":"v"}}"#,
                None,
            ),
            // Untrimmed non-empty keys/variants preserved verbatim
            (
                r#"{"$feature_flag":" spaced ","$feature_flag_response":" a "}"#,
                Some((" spaced ".to_owned(), " a ".to_owned())),
            ),
        ] {
            let blob = codec.compress_json_bytes(raw.as_bytes()).unwrap();
            let from_zstd = extract_flag_exposure_from_zstd(&mut codec, &blob);
            assert_eq!(from_zstd, expected, "zstd mismatch for raw JSON: {raw}");

            let map: PropertyMap = serde_json::from_str(raw).unwrap();
            let from_map =
                extract_flag_exposure_from_map(&map).map(|(k, v)| (k.to_owned(), v.to_owned()));
            assert_eq!(from_map, expected, "map mismatch for raw JSON: {raw}");
        }

        // 2. Empty blob, non-object JSON, and corrupt Zstd payloads return None cleanly.
        assert_eq!(extract_flag_exposure_from_zstd(&mut codec, &[]), None);
        let non_obj = codec.compress_json_bytes(br#"[1,2,3]"#).unwrap();
        assert_eq!(extract_flag_exposure_from_zstd(&mut codec, &non_obj), None);
        let malformed = vec![crate::codec::TAG_RAW, b'{', b'"', b'x'];
        assert_eq!(
            extract_flag_exposure_from_zstd(&mut codec, &malformed),
            None
        );
        let corrupt = vec![crate::codec::TAG_ZSTD_DICT_V1, 0xFF, 0x00, 0x11];
        assert_eq!(extract_flag_exposure_from_zstd(&mut codec, &corrupt), None);

        // 3. PropertyMap sanity check with extra unrelated fields.
        let mut p = PropertyMap::new();
        p.insert("$feature_flag".into(), json!("my-flag"));
        p.insert("$feature_flag_response".into(), json!(true));
        p.insert("extra".into(), json!({"a": [1, 2, 3]}));
        assert_eq!(
            extract_flag_exposure_from_map(&p),
            Some(("my-flag", "true"))
        );
    }

    #[test]
    fn whitespace_only_distinct_id_is_skipped_with_warning_and_zero_ghost_persons() {
        let dir = tempfile::TempDir::new().unwrap();
        let storage = Storage::open(crate::StorageConfig::new(dir.path())).unwrap();
        let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let proj = storage
            .create_project(
                &crate::CreateProjectInput {
                    name: "Whitespace DID Test".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .unwrap();

        let ws_only = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![
                ratata_core::IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "ws_spaces".to_owned(),
                    distinct_id: "   ".to_owned(),
                    timestamp: None,
                    offset: None,
                    sent_at: None,
                    seq: None,
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                },
                ratata_core::IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "ws_tabs".to_owned(),
                    distinct_id: "\t\n ".to_owned(),
                    timestamp: None,
                    offset: None,
                    sent_at: None,
                    seq: None,
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                },
            ],
        };
        let resp1 = storage.ingest_batch(proj.id, &ws_only, now).unwrap();
        assert_eq!(resp1.accepted, 0);
        assert_eq!(resp1.deduplicated, 0);
        assert_eq!(resp1.warnings.len(), 2);

        let persons_after_ws = storage
            .list_persons(proj.id, &crate::PersonsExplorerQuery::default())
            .unwrap();
        assert!(persons_after_ws.items.is_empty());
        let events_after_ws = storage
            .list_events(proj.id, &crate::EventsExplorerQuery::default())
            .unwrap();
        assert!(events_after_ws.items.is_empty());

        let mixed = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![
                ratata_core::IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "ws_skipped".to_owned(),
                    distinct_id: "   ".to_owned(),
                    timestamp: None,
                    offset: None,
                    sent_at: None,
                    seq: None,
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                },
                ratata_core::IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "valid_sibling".to_owned(),
                    distinct_id: "user_valid".to_owned(),
                    timestamp: None,
                    offset: None,
                    sent_at: None,
                    seq: None,
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                },
            ],
        };
        let resp2 = storage.ingest_batch(proj.id, &mixed, now).unwrap();
        assert_eq!(resp2.accepted, 1);
        assert_eq!(resp2.deduplicated, 0);
        assert_eq!(resp2.warnings.len(), 1);

        let persons_after_mixed = storage
            .list_persons(proj.id, &crate::PersonsExplorerQuery::default())
            .unwrap();
        assert_eq!(persons_after_mixed.items.len(), 1);
        assert_eq!(
            persons_after_mixed.items[0].distinct_ids,
            vec!["user_valid".to_owned()]
        );
        let events_after_mixed = storage
            .list_events(proj.id, &crate::EventsExplorerQuery::default())
            .unwrap();
        assert_eq!(events_after_mixed.items.len(), 1);
        assert_eq!(events_after_mixed.items[0].event, "valid_sibling");
    }
}
