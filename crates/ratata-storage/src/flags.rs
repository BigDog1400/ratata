//! Feature flags CRUD (with partial unique index supporting soft-delete recreation)
//! and server-side single-actor flag evaluation context assembly.

use crate::error::StorageError;
use crate::pool::Storage;
use chrono::{DateTime, Utc};
use ratata_core::{
    evaluate_all_flags, evaluate_person_merge, merge_person_properties,
    populate_missing_initial_properties, populate_os_aliases, CohortId, ExistingPersonRef,
    FeatureFlag, FeatureFlagId, FlagFilters, FlagsEvaluateRequest, FlagsEvaluateResponse,
    GroupTypeIndex, MergeDecision, PersonId, ProjectId, PropertyFilter, PropertyFilterType,
    PropertyMap, PropertyOperator,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

/// Input payload for creating a feature flag.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateFlagInput {
    pub key: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default = "default_true")]
    pub active: bool,
    #[serde(default)]
    pub ensure_experience_continuity: bool,
    #[serde(default)]
    pub filters: FlagFilters,
}

fn default_true() -> bool {
    true
}

/// Partial update payload for patching an existing feature flag.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateFlagInput {
    #[serde(default)]
    pub name: Option<Option<String>>,
    #[serde(default)]
    pub active: Option<bool>,
    #[serde(default)]
    pub ensure_experience_continuity: Option<bool>,
    #[serde(default)]
    pub filters: Option<FlagFilters>,
}

impl Storage {
    /// Lists feature flags for `project_id`, ordered by `created_at_ms DESC, id DESC`.
    pub fn list_feature_flags(
        &self,
        project_id: ProjectId,
        include_deleted: bool,
    ) -> Result<Vec<FeatureFlag>, StorageError> {
        self.with_reader(|conn| {
            let sql = if include_deleted {
                "SELECT id, project_id, key, name, active, deleted, ensure_experience_continuity, filters_json
                 FROM feature_flags
                 WHERE project_id = ?1
                 ORDER BY created_at_ms DESC, id DESC"
            } else {
                "SELECT id, project_id, key, name, active, deleted, ensure_experience_continuity, filters_json
                 FROM feature_flags
                 WHERE project_id = ?1 AND deleted = 0
                 ORDER BY created_at_ms DESC, id DESC"
            };
            let mut stmt = conn.prepare(sql)?;
            let rows = stmt
                .query_map([project_id], map_flag_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Retrieves a single non-deleted feature flag by `(project_id, key)`.
    pub fn get_feature_flag(
        &self,
        project_id: ProjectId,
        key: &str,
    ) -> Result<Option<FeatureFlag>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, project_id, key, name, active, deleted, ensure_experience_continuity, filters_json
                     FROM feature_flags
                     WHERE project_id = ?1 AND key = ?2 AND deleted = 0",
                    params![project_id, key],
                    map_flag_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Creates a new feature flag.
    ///
    /// Returns [`StorageError::Conflict`] if an active (non-deleted) flag with the same key already exists.
    /// Because `feature_flags` uses partial unique index `WHERE deleted = 0`, recreating a previously
    /// soft-deleted flag key succeeds cleanly!
    pub fn create_feature_flag(
        &self,
        project_id: ProjectId,
        input: &CreateFlagInput,
        now: DateTime<Utc>,
    ) -> Result<FeatureFlag, StorageError> {
        validate_flag_key(&input.key)?;
        validate_flag_filters(&input.filters)?;
        let filters_json = serde_json::to_string(&input.filters)?;
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: FeatureFlagId = conn
                .query_row(
                    "INSERT INTO feature_flags (
                         project_id, key, name, active, deleted,
                         ensure_experience_continuity, filters_json, created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?7)
                     RETURNING id",
                    params![
                        project_id,
                        input.key.as_str(),
                        input.name.as_deref(),
                        i64::from(input.active),
                        i64::from(input.ensure_experience_continuity),
                        filters_json.as_str(),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        format!("feature flag '{}' already exists", input.key),
                        format!("project {project_id} not found"),
                    )
                })?;

            Ok(FeatureFlag {
                id,
                project_id,
                key: input.key.clone(),
                name: input.name.clone(),
                active: input.active,
                deleted: false,
                ensure_experience_continuity: input.ensure_experience_continuity,
                filters: input.filters.clone(),
            })
        })
    }

    /// Partially updates a non-deleted feature flag by `(project_id, key)`.
    pub fn update_feature_flag(
        &self,
        project_id: ProjectId,
        key: &str,
        input: &UpdateFlagInput,
        now: DateTime<Utc>,
    ) -> Result<FeatureFlag, StorageError> {
        if let Some(ref filters) = input.filters {
            validate_flag_filters(filters)?;
        }
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let mut existing = conn
                .query_row(
                    "SELECT id, project_id, key, name, active, deleted, ensure_experience_continuity, filters_json
                     FROM feature_flags
                     WHERE project_id = ?1 AND key = ?2 AND deleted = 0",
                    params![project_id, key],
                    map_flag_row,
                )
                .optional()?
                .ok_or_else(|| StorageError::NotFound(format!("feature flag '{key}' not found")))?;

            if let Some(ref name_patch) = input.name {
                existing.name = name_patch.clone();
            }
            if let Some(active) = input.active {
                existing.active = active;
            }
            if let Some(continuity) = input.ensure_experience_continuity {
                existing.ensure_experience_continuity = continuity;
            }
            if let Some(ref filters) = input.filters {
                existing.filters = filters.clone();
            }

            let filters_json = serde_json::to_string(&existing.filters)?;
            conn.execute(
                "UPDATE feature_flags
                 SET name = ?1, active = ?2, ensure_experience_continuity = ?3,
                     filters_json = ?4, updated_at_ms = ?5
                 WHERE id = ?6",
                params![
                    existing.name.as_deref(),
                    i64::from(existing.active),
                    i64::from(existing.ensure_experience_continuity),
                    filters_json.as_str(),
                    now_ms,
                    existing.id,
                ],
            )?;

            Ok(existing)
        })
    }

    /// Upserts a non-deleted feature flag atomically inside a single `BEGIN IMMEDIATE` transaction
    /// (creates if absent, updates if active).
    pub fn upsert_feature_flag(
        &self,
        project_id: ProjectId,
        input: &CreateFlagInput,
        now: DateTime<Utc>,
    ) -> Result<FeatureFlag, StorageError> {
        validate_flag_key(&input.key)?;
        validate_flag_filters(&input.filters)?;
        let filters_json = serde_json::to_string(&input.filters)?;
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let existing_id: Option<FeatureFlagId> = tx
                .query_row(
                    "SELECT id FROM feature_flags
                     WHERE project_id = ?1 AND key = ?2 AND deleted = 0",
                    params![project_id, input.key.as_str()],
                    |r| r.get(0),
                )
                .optional()?;

            let id = if let Some(id) = existing_id {
                tx.execute(
                    "UPDATE feature_flags
                     SET name = ?1, active = ?2, ensure_experience_continuity = ?3,
                         filters_json = ?4, updated_at_ms = ?5
                     WHERE id = ?6",
                    params![
                        input.name.as_deref(),
                        i64::from(input.active),
                        i64::from(input.ensure_experience_continuity),
                        filters_json.as_str(),
                        now_ms,
                        id,
                    ],
                )?;
                id
            } else {
                tx.query_row(
                    "INSERT INTO feature_flags (
                         project_id, key, name, active, deleted,
                         ensure_experience_continuity, filters_json, created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?7)
                     RETURNING id",
                    params![
                        project_id,
                        input.key.as_str(),
                        input.name.as_deref(),
                        i64::from(input.active),
                        i64::from(input.ensure_experience_continuity),
                        filters_json.as_str(),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        format!("feature flag '{}' already exists", input.key),
                        format!("project {project_id} not found"),
                    )
                })?
            };

            tx.commit()?;

            Ok(FeatureFlag {
                id,
                project_id,
                key: input.key.clone(),
                name: input.name.clone(),
                active: input.active,
                deleted: false,
                ensure_experience_continuity: input.ensure_experience_continuity,
                filters: input.filters.clone(),
            })
        })
    }

    /// Soft-deletes a feature flag (`deleted = 1, active = 0`).
    ///
    /// Returns `true` if a live flag was deleted, `false` if not found.
    pub fn delete_feature_flag(
        &self,
        project_id: ProjectId,
        key: &str,
        now: DateTime<Utc>,
    ) -> Result<bool, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let updated = conn.execute(
                "UPDATE feature_flags
                 SET deleted = 1, active = 0, updated_at_ms = ?1
                 WHERE project_id = ?2 AND key = ?3 AND deleted = 0",
                params![now_ms, project_id, key],
            )?;
            Ok(updated > 0)
        })
    }

    /// Evaluates feature flags for a single actor (`POST /api/v1/flags/evaluate`).
    ///
    /// CRITICAL INVARIANTS:
    /// - Always loads ALL non-deleted flags for `project_id` (NEVER pre-filters SQL by `only_evaluate_flags`)
    ///   so `PropertyOperator::FlagEvaluatesTo` dependencies resolve accurately.
    /// - Merges stored person & group properties with transient request overrides (request wins matching keys;
    ///   stored `$initial_*` and other historical traits are preserved).
    /// - Applies persisted `hash_key_overrides` AND in-flight `anon_distinct_id` continuity so evaluations
    ///   immediately after `sdk.identify()` are consistent even before `$identify` flushes, strictly
    ///   enforcing `evaluate_person_merge` isolation (`RefuseAlreadyIdentified` & `RejectIllegalDistinctId`).
    /// - Lazily resolves referenced cohorts ONLY when at least one flag references a cohort filter.
    /// - Executes all reads inside a single SQLite `BEGIN DEFERRED` WAL read snapshot so concurrent
    ///   `$identify` commits never straddle pre-/post-commit state (eliminating torn reads).
    pub fn evaluate_flags_for_request(
        &self,
        project_id: ProjectId,
        req: &FlagsEvaluateRequest,
        now: DateTime<Utc>,
    ) -> Result<FlagsEvaluateResponse, StorageError> {
        if req.distinct_id.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "distinct_id must not be empty".to_owned(),
            ));
        }

        let (project_flags, ctx, parse_err) = self.with_reader_snapshot(|conn| {
            // 1. Load ALL non-deleted flags for project_id (NEVER pre-filter by only_evaluate_flags!)
            let mut parse_err = false;
            let project_flags: Vec<FeatureFlag> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT id, project_id, key, name, active, deleted, ensure_experience_continuity, filters_json
                     FROM feature_flags
                     WHERE project_id = ?1 AND deleted = 0
                     ORDER BY id ASC",
                )?;
                let mut flags = Vec::new();
                let mut rows = stmt.query([project_id])?;
                while let Some(r) = rows.next()? {
                    let filters_json: String = r.get(7)?;
                    let filters: FlagFilters = match serde_json::from_str(&filters_json) {
                        Ok(f) => f,
                        Err(_) => {
                            parse_err = true;
                            FlagFilters::default()
                        }
                    };
                    flags.push(FeatureFlag {
                        id: r.get(0)?,
                        project_id: r.get(1)?,
                        key: r.get(2)?,
                        name: r.get(3)?,
                        active: r.get::<_, i64>(4)? != 0,
                        deleted: r.get::<_, i64>(5)? != 0,
                        ensure_experience_continuity: r.get::<_, i64>(6)? != 0,
                        filters,
                    });
                }
                flags
            };

            // 2. Resolve person refs and enforce 6-for-6 `evaluate_person_merge` parity with `ingest.rs`
            let primary_ref = lookup_person_ref(conn, project_id, &req.distinct_id)?;

            let anon_id = req
                .anon_distinct_id
                .as_deref()
                .filter(|s| !s.trim().is_empty());

            let anon_ref = match anon_id {
                Some(anon) if anon != req.distinct_id => lookup_person_ref(conn, project_id, anon)?,
                _ => None,
            };

            let merge_decision = match anon_id {
                Some(anon) if !anon.is_empty() && anon != req.distinct_id => Some(
                    evaluate_person_merge(&req.distinct_id, anon, primary_ref, anon_ref),
                ),
                _ => None,
            };

            let anon_usable = matches!(
                merge_decision,
                Some(
                    MergeDecision::CreateNew { .. }
                        | MergeDecision::AttachDistinctId { .. }
                        | MergeDecision::MergeIntoPrimary { .. }
                )
            );

            let primary_pid: Option<PersonId> = primary_ref.map(|r| r.person_id);
            let anon_pid: Option<PersonId> = if anon_usable {
                anon_ref.map(|r| r.person_id)
            } else {
                None
            };
            let effective_pid = primary_pid.or(anon_pid);

            let mut merged_person_props = match (primary_pid, anon_pid) {
                (Some(ppid), Some(apid)) if ppid != apid => {
                    let primary_row = load_person_props_and_created(conn, ppid)?;
                    let secondary_row = load_person_props_and_created(conn, apid)?;
                    match (primary_row, secondary_row) {
                        (Some((p_props, p_created_ms)), Some((s_props, s_created_ms))) => {
                            let p_created = DateTime::from_timestamp_millis(p_created_ms)
                                .unwrap_or(DateTime::UNIX_EPOCH);
                            let s_created = DateTime::from_timestamp_millis(s_created_ms)
                                .unwrap_or(DateTime::UNIX_EPOCH);
                            merge_person_properties(
                                &p_props, p_created, &s_props, s_created, None, None,
                            )
                        }
                        (Some((p_props, _)), None) => p_props,
                        (None, Some((s_props, _))) => s_props,
                        (None, None) => PropertyMap::new(),
                    }
                }
                _ => match effective_pid {
                    Some(pid) => load_person_props_and_created(conn, pid)?
                        .map(|(props, _)| props)
                        .unwrap_or_default(),
                    None => PropertyMap::new(),
                },
            };
            populate_os_aliases(&mut merged_person_props);
            populate_missing_initial_properties(&mut merged_person_props);

            let mut req_person_props = req.person_properties.clone();
            populate_os_aliases(&mut req_person_props);
            for (k, v) in req_person_props {
                if k.starts_with("$initial_") && merged_person_props.contains_key(&k) {
                    continue;
                }
                merged_person_props.insert(k, v);
            }

            // 3. Resolve B2B group type mappings and merge stored + request group properties
            let group_type_map: HashMap<String, GroupTypeIndex> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT group_type, group_type_index FROM group_type_mappings WHERE project_id = ?1",
                )?;
                let map = stmt
                    .query_map([project_id], |r| {
                        Ok((r.get::<_, String>(0)?, r.get::<_, u8>(1)?))
                    })?
                    .collect::<Result<HashMap<_, _>, _>>()?;
                map
            };

            let mut group_keys: BTreeMap<GroupTypeIndex, String> = BTreeMap::new();
            let mut group_properties: BTreeMap<GroupTypeIndex, PropertyMap> = BTreeMap::new();

            for (gtype, gkey) in &req.groups {
                if let Some(&gti) = group_type_map.get(gtype) {
                    group_keys.insert(gti, gkey.clone());
                    let mut merged_gp = PropertyMap::new();
                    if let Some(props_json) = conn
                        .query_row(
                            "SELECT properties FROM groups
                             WHERE project_id = ?1 AND group_type_index = ?2 AND group_key = ?3",
                            params![project_id, i64::from(gti), gkey.as_str()],
                            |r| r.get::<_, String>(0),
                        )
                        .optional()?
                    {
                        if let Ok(stored) = serde_json::from_str::<PropertyMap>(&props_json) {
                            merged_gp = stored;
                        }
                    }
                    if let Some(req_gp) = req.group_properties.get(gtype) {
                        for (k, v) in req_gp {
                            merged_gp.insert(k.clone(), v.clone());
                        }
                    }
                    group_properties.insert(gti, merged_gp);
                }
            }

            // Also include any request group_properties whose group_type is mapped even if not in req.groups
            for (gtype, req_gp) in &req.group_properties {
                if let Some(&gti) = group_type_map.get(gtype) {
                    let entry = group_properties.entry(gti).or_default();
                    for (k, v) in req_gp {
                        entry.insert(k.clone(), v.clone());
                    }
                }
            }

            // 4. Assemble hash_key_overrides for experience continuity
            let mut hash_key_overrides: BTreeMap<String, String> = BTreeMap::new();
            if let Some(pid) = primary_pid {
                let mut stmt = conn.prepare_cached(
                    "SELECT feature_flag_key, hash_key FROM hash_key_overrides
                     WHERE project_id = ?1 AND person_id = ?2",
                )?;
                let mut rows = stmt.query(params![project_id, pid])?;
                while let Some(r) = rows.next()? {
                    hash_key_overrides.insert(r.get(0)?, r.get(1)?);
                }
            }
            if anon_usable {
                if let Some(anon) = anon_id {
                    if let Some(apid) = anon_pid.filter(|&apid| Some(apid) != primary_pid) {
                        let mut stmt = conn.prepare_cached(
                            "SELECT feature_flag_key, hash_key FROM hash_key_overrides
                             WHERE project_id = ?1 AND person_id = ?2",
                        )?;
                        let mut rows = stmt.query(params![project_id, apid])?;
                        while let Some(r) = rows.next()? {
                            let fk: String = r.get(0)?;
                            let hk: String = r.get(1)?;
                            hash_key_overrides.entry(fk).or_insert(hk);
                        }
                    }
                    for flag in &project_flags {
                        if flag.ensure_experience_continuity {
                            hash_key_overrides
                                .entry(flag.key.clone())
                                .or_insert_with(|| anon.to_owned());
                        }
                    }
                }
            }

            // 5. Lazily resolve referenced cohorts ONLY if any loaded flag references a cohort filter
            let referenced_cohorts = collect_referenced_cohorts(&project_flags);
            let mut cohort_memberships: BTreeMap<CohortId, bool> = BTreeMap::new();
            if !referenced_cohorts.is_empty() {
                match (primary_pid, anon_pid) {
                    (Some(ppid), Some(apid)) if ppid != apid => {
                        let mut stmt = conn.prepare_cached(
                            "SELECT 1 FROM cohort_memberships
                             WHERE project_id = ?1 AND cohort_id = ?2 AND person_id IN (?3, ?4)
                             LIMIT 1",
                        )?;
                        for cid in referenced_cohorts {
                            let is_member = stmt
                                .query_row(params![project_id, cid, ppid, apid], |_| Ok(()))
                                .optional()?
                                .is_some();
                            cohort_memberships.insert(cid, is_member);
                        }
                    }
                    _ => {
                        if let Some(pid) = effective_pid {
                            let mut stmt = conn.prepare_cached(
                                "SELECT 1 FROM cohort_memberships
                                 WHERE project_id = ?1 AND cohort_id = ?2 AND person_id = ?3",
                            )?;
                            for cid in referenced_cohorts {
                                let is_member = stmt
                                    .query_row(params![project_id, cid, pid], |_| Ok(()))
                                    .optional()?
                                    .is_some();
                                cohort_memberships.insert(cid, is_member);
                            }
                        } else {
                            for cid in referenced_cohorts {
                                cohort_memberships.insert(cid, false);
                            }
                        }
                    }
                }
            }

            let ctx = ratata_core::FlagEvalContext {
                distinct_id: req.distinct_id.clone(),
                person_properties: merged_person_props,
                group_keys,
                group_properties,
                cohort_memberships,
                hash_key_overrides,
                now,
            };

            Ok((project_flags, ctx, parse_err))
        })?;

        let batch = evaluate_all_flags(&project_flags, &ctx, req.only_evaluate_flags.as_deref());

        let flags = batch
            .results
            .iter()
            .map(|(k, r)| (k.clone(), r.value.clone()))
            .collect();
        let payloads = batch
            .results
            .iter()
            .filter_map(|(k, r)| r.payload.clone().map(|p| (k.clone(), p)))
            .collect();

        Ok(FlagsEvaluateResponse {
            flags,
            payloads,
            errors_while_computing_flags: batch.errors_while_computing_flags || parse_err,
            request_id: Uuid::now_v7().to_string(),
        })
    }
}

fn validate_flag_key(key: &str) -> Result<(), StorageError> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return Err(StorageError::InvalidInput(
            "feature flag key must be 1..=128 characters".to_owned(),
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(*b, b'.' | b'_' | b'-'))
    {
        return Err(StorageError::InvalidInput(
            "feature flag key must match ^[a-zA-Z0-9._-]{1,128}$".to_owned(),
        ));
    }
    Ok(())
}

fn validate_flag_filters(filters: &FlagFilters) -> Result<(), StorageError> {
    if let Some(gti) = filters.aggregation_group_type_index {
        if gti >= 5 {
            return Err(StorageError::InvalidInput(
                "aggregation_group_type_index must be in 0..=4".to_owned(),
            ));
        }
    }
    for cond in filters.super_groups.iter().chain(filters.groups.iter()) {
        if let Some(gti) = cond.aggregation_group_type_index {
            if gti >= 5 {
                return Err(StorageError::InvalidInput(
                    "condition aggregation_group_type_index must be in 0..=4".to_owned(),
                ));
            }
        }
        if let Some(pct) = cond.rollout_percentage {
            if !pct.is_finite() || !(0.0..=100.0).contains(&pct) {
                return Err(StorageError::InvalidInput(
                    "rollout_percentage must be finite in 0..=100".to_owned(),
                ));
            }
        }
    }
    if let Some(ref mv) = filters.multivariate {
        let mut seen_keys = HashSet::new();
        let mut total_pct = 0.0f64;
        for v in &mv.variants {
            if v.key.trim().is_empty() {
                return Err(StorageError::InvalidInput(
                    "multivariate variant key must not be empty".to_owned(),
                ));
            }
            if !seen_keys.insert(v.key.as_str()) {
                return Err(StorageError::InvalidInput(format!(
                    "duplicate multivariate variant key '{}'",
                    v.key
                )));
            }
            if !v.rollout_percentage.is_finite() || v.rollout_percentage < 0.0 {
                return Err(StorageError::InvalidInput(
                    "multivariate rollout_percentage must be finite and >= 0".to_owned(),
                ));
            }
            total_pct += v.rollout_percentage;
        }
        if total_pct > 100.0 + 1e-6 {
            return Err(StorageError::InvalidInput(format!(
                "multivariate variant percentages sum to {total_pct}, exceeding 100.0"
            )));
        }
    }
    Ok(())
}

fn collect_referenced_cohorts(flags: &[FeatureFlag]) -> HashSet<CohortId> {
    let mut ids = HashSet::new();
    for flag in flags {
        for cond in flag
            .filters
            .super_groups
            .iter()
            .chain(flag.filters.groups.iter())
        {
            for filter in &cond.properties {
                if let Some(cid) = extract_cohort_id(filter) {
                    ids.insert(cid);
                }
            }
        }
    }
    ids
}

fn extract_cohort_id(filter: &PropertyFilter) -> Option<CohortId> {
    if filter.filter_type != PropertyFilterType::Cohort
        && filter.operator != PropertyOperator::Cohort
    {
        return None;
    }
    if let Some(ref val) = filter.value {
        if let Some(id) = val.as_i64() {
            return Some(id);
        }
        if let Some(s) = val.as_str() {
            if let Ok(id) = s.trim().parse::<CohortId>() {
                return Some(id);
            }
        }
    }
    filter.key.trim().parse::<CohortId>().ok()
}

fn lookup_person_ref(
    conn: &Connection,
    project_id: ProjectId,
    distinct_id: &str,
) -> Result<Option<ExistingPersonRef>, StorageError> {
    let mut stmt = conn.prepare_cached(
        "SELECT p.id, p.is_identified
         FROM person_distinct_ids pdi
         JOIN persons p ON p.id = pdi.person_id
         WHERE pdi.project_id = ?1 AND pdi.distinct_id = ?2",
    )?;
    let row = stmt
        .query_row(params![project_id, distinct_id], |r| {
            Ok(ExistingPersonRef {
                person_id: r.get(0)?,
                is_identified: r.get::<_, i64>(1)? != 0,
            })
        })
        .optional()?;
    Ok(row)
}

fn load_person_props_and_created(
    conn: &Connection,
    person_id: PersonId,
) -> Result<Option<(PropertyMap, i64)>, StorageError> {
    let mut stmt =
        conn.prepare_cached("SELECT properties, created_at_ms FROM persons WHERE id = ?1")?;
    let row = stmt
        .query_row([person_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .optional()?;
    Ok(row.map(|(props_json, created_at_ms)| {
        let props = serde_json::from_str::<PropertyMap>(&props_json).unwrap_or_default();
        (props, created_at_ms)
    }))
}

fn map_flag_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<FeatureFlag> {
    let filters_json: String = r.get(7)?;
    let filters: FlagFilters = serde_json::from_str(&filters_json).unwrap_or_default();
    Ok(FeatureFlag {
        id: r.get(0)?,
        project_id: r.get(1)?,
        key: r.get(2)?,
        name: r.get(3)?,
        active: r.get::<_, i64>(4)? != 0,
        deleted: r.get::<_, i64>(5)? != 0,
        ensure_experience_continuity: r.get::<_, i64>(6)? != 0,
        filters,
    })
}
