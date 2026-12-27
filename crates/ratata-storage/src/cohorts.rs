//! Static and dynamic cohorts AST, CRUD, cycle-safe evaluation, and atomic materialization
//! into `cohort_memberships`.

use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{PersonMergeResolver, Storage};
use chrono::{DateTime, Utc};
use ratata_core::{
    match_property_filter, populate_missing_initial_properties, populate_os_aliases, CohortId,
    PersonId, ProjectId, PropertyFilter, PropertyMap,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const MILLIS_PER_DAY: i64 = 86_400_000;

/// Logical combinator across cohort rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CohortLogic {
    #[default]
    And,
    Or,
}

/// Numeric comparison operator for event-count cohort rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CountOp {
    #[default]
    Gte,
    Gt,
    Lte,
    Lt,
    Eq,
}

impl CountOp {
    pub fn matches(self, actual: u64, target: u64) -> bool {
        match self {
            Self::Gte => actual >= target,
            Self::Gt => actual > target,
            Self::Lte => actual <= target,
            Self::Lt => actual < target,
            Self::Eq => actual == target,
        }
    }
}

/// Single rule inside a dynamic [`CohortDefinition`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CohortRule {
    PersonProperty {
        filter: PropertyFilter,
    },
    PerformedEvent {
        event: String,
        #[serde(default)]
        count_op: CountOp,
        #[serde(default = "default_min_count")]
        count: u64,
        #[serde(default = "default_window_days")]
        window_days: u32,
        #[serde(default)]
        filters: Vec<PropertyFilter>,
    },
    DidNotPerformEvent {
        event: String,
        #[serde(default = "default_window_days")]
        window_days: u32,
        #[serde(default)]
        filters: Vec<PropertyFilter>,
    },
    InCohort {
        cohort_id: CohortId,
        #[serde(default)]
        negated: bool,
    },
}

fn default_min_count() -> u64 {
    1
}
fn default_window_days() -> u32 {
    30
}

/// Dynamic cohort rule AST.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct CohortDefinition {
    #[serde(default)]
    pub logic: CohortLogic,
    #[serde(default)]
    pub rules: Vec<CohortRule>,
}

/// Stored cohort record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CohortRecord {
    pub id: CohortId,
    pub project_id: ProjectId,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_static: bool,
    pub definition: CohortDefinition,
    pub member_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_computed_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Input parameters for creating a static or dynamic cohort.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateCohortInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub is_static: bool,
    #[serde(default)]
    pub definition: CohortDefinition,
    #[serde(default)]
    pub static_person_ids: Vec<PersonId>,
}

impl Storage {
    /// Creates a static or dynamic cohort and atomically materializes its `cohort_memberships`.
    pub fn create_cohort(
        &self,
        project_id: ProjectId,
        input: &CreateCohortInput,
        now: DateTime<Utc>,
    ) -> Result<CohortRecord, StorageError> {
        let name = input.name.trim();
        if name.is_empty() || name.chars().count() > 128 {
            return Err(StorageError::InvalidInput(
                "cohort name must be 1..=128 characters".to_owned(),
            ));
        }

        let def_json = serde_json::to_string(&input.definition)?;
        let now_ms = now.timestamp_millis();

        if input.is_static {
            // Static cohort: perform INSERT INTO cohorts, person_merges-resolved membership
            // population, and member_count update atomically inside ONE BEGIN IMMEDIATE tx.
            // Readers never observe a transient 0-member cohort, and neither concurrent $identify
            // merges nor concurrent delete_cohort can race with materialization.
            return self.with_core_writer(|conn| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let cohort_id: CohortId = tx
                    .query_row(
                        "INSERT INTO cohorts (
                             project_id, name, description, is_static, definition_json,
                             member_count, last_computed_at_ms, created_at_ms, updated_at_ms
                         ) VALUES (?1, ?2, ?3, 1, ?4, 0, ?5, ?5, ?5)
                         RETURNING id",
                        params![
                            project_id,
                            name,
                            input.description.as_deref(),
                            def_json.as_str(),
                            now_ms,
                        ],
                        |r| r.get(0),
                    )
                    .map_err(|e| {
                        StorageError::from_sqlite_fk_or_conflict(
                            e,
                            "cohort conflict",
                            format!("project {project_id} not found"),
                        )
                    })?;

                let member_count = insert_resolved_memberships_tx(
                    &tx,
                    project_id,
                    cohort_id,
                    input.static_person_ids.iter().copied(),
                    now_ms,
                )?;

                tx.execute(
                    "UPDATE cohorts
                     SET member_count = ?1, last_computed_at_ms = ?2, updated_at_ms = ?2
                     WHERE project_id = ?3 AND id = ?4",
                    params![member_count as i64, now_ms, project_id, cohort_id],
                )?;
                tx.commit()?;

                Ok(CohortRecord {
                    id: cohort_id,
                    project_id,
                    name: name.to_owned(),
                    description: input.description.clone(),
                    is_static: true,
                    definition: input.definition.clone(),
                    member_count,
                    last_computed_at: Some(ms_to_dt(now_ms)),
                    created_at: ms_to_dt(now_ms),
                    updated_at: ms_to_dt(now_ms),
                })
            });
        }

        // Dynamic cohort: evaluate matching members under a cross-DB WAL snapshot (events_db
        // pinned strictly before core.db, zero writer lock held during scan), then insert the
        // cohort row + person_merges-resolved memberships atomically in ONE BEGIN IMMEDIATE tx.
        let members = self.with_cross_db_reader_snapshot(|conn| {
            let project_exists: Option<i64> = conn
                .query_row("SELECT 1 FROM projects WHERE id = ?1", [project_id], |r| {
                    r.get(0)
                })
                .optional()?;
            if project_exists.is_none() {
                return Err(StorageError::NotFound(format!(
                    "project {project_id} not found"
                )));
            }
            let mut visiting = HashSet::new();
            evaluate_cohort_definition(conn, project_id, &input.definition, now, &mut visiting)
        })?;

        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let cohort_id: CohortId = tx
                .query_row(
                    "INSERT INTO cohorts (
                         project_id, name, description, is_static, definition_json,
                         member_count, last_computed_at_ms, created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, 0, ?4, 0, ?5, ?5, ?5)
                     RETURNING id",
                    params![
                        project_id,
                        name,
                        input.description.as_deref(),
                        def_json.as_str(),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        "cohort conflict",
                        format!("project {project_id} not found"),
                    )
                })?;

            let member_count = insert_resolved_memberships_tx(
                &tx,
                project_id,
                cohort_id,
                members.iter().copied(),
                now_ms,
            )?;

            tx.execute(
                "UPDATE cohorts
                 SET member_count = ?1, last_computed_at_ms = ?2, updated_at_ms = ?2
                 WHERE project_id = ?3 AND id = ?4",
                params![member_count as i64, now_ms, project_id, cohort_id],
            )?;
            tx.commit()?;

            Ok(CohortRecord {
                id: cohort_id,
                project_id,
                name: name.to_owned(),
                description: input.description.clone(),
                is_static: false,
                definition: input.definition.clone(),
                member_count,
                last_computed_at: Some(ms_to_dt(now_ms)),
                created_at: ms_to_dt(now_ms),
                updated_at: ms_to_dt(now_ms),
            })
        })
    }

    /// Lists all cohorts for `project_id`, ordered by `created_at_ms DESC, id DESC`.
    pub fn list_cohorts(&self, project_id: ProjectId) -> Result<Vec<CohortRecord>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, name, description, is_static, definition_json,
                        member_count, last_computed_at_ms, created_at_ms, updated_at_ms
                 FROM cohorts
                 WHERE project_id = ?1
                 ORDER BY created_at_ms DESC, id DESC",
            )?;
            let rows = stmt
                .query_map([project_id], map_cohort_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Retrieves a single cohort by `(project_id, cohort_id)`.
    pub fn get_cohort(
        &self,
        project_id: ProjectId,
        cohort_id: CohortId,
    ) -> Result<Option<CohortRecord>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, project_id, name, description, is_static, definition_json,
                            member_count, last_computed_at_ms, created_at_ms, updated_at_ms
                     FROM cohorts
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, cohort_id],
                    map_cohort_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Lists all materialized `person_id` members of a cohort.
    pub fn list_cohort_member_ids(
        &self,
        project_id: ProjectId,
        cohort_id: CohortId,
    ) -> Result<Vec<PersonId>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT person_id FROM cohort_memberships
                 WHERE project_id = ?1 AND cohort_id = ?2
                 ORDER BY person_id ASC",
            )?;
            let ids = stmt
                .query_map(params![project_id, cohort_id], |r| r.get(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(ids)
        })
    }

    /// Deletes a cohort (cascading its `cohort_memberships`). Returns `true` if deleted.
    pub fn delete_cohort(
        &self,
        project_id: ProjectId,
        cohort_id: CohortId,
    ) -> Result<bool, StorageError> {
        self.with_core_writer(|conn| {
            let deleted = conn.execute(
                "DELETE FROM cohorts WHERE project_id = ?1 AND id = ?2",
                params![project_id, cohort_id],
            )?;
            Ok(deleted > 0)
        })
    }

    /// Re-evaluates a dynamic cohort (or returns current count for static cohorts) and
    /// atomically materializes `cohort_memberships` and `cohorts.member_count`.
    pub fn recompute_cohort(
        &self,
        project_id: ProjectId,
        cohort_id: CohortId,
        now: DateTime<Utc>,
    ) -> Result<u64, StorageError> {
        // Read cohort definition & evaluate matching members under a cross-DB WAL snapshot
        // (`events_db` pinned strictly before `core.db` -> (C1, E2) impossible; `PersonMergeResolver`
        // remaps un-rewritten `events_db.events.person_id` under (C2, E1); zero writer lock held).
        let read_outcome = self.with_cross_db_reader_snapshot(|conn| {
            let cohort = conn
                .query_row(
                    "SELECT id, project_id, name, description, is_static, definition_json,
                            member_count, last_computed_at_ms, created_at_ms, updated_at_ms
                     FROM cohorts
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, cohort_id],
                    map_cohort_row,
                )
                .optional()?
                .ok_or_else(|| StorageError::NotFound(format!("cohort {cohort_id} not found")))?;

            if cohort.is_static {
                return Ok(Err(cohort.member_count));
            }

            let mut visiting = HashSet::new();
            visiting.insert(cohort_id);
            let members = evaluate_cohort_definition(
                conn,
                project_id,
                &cohort.definition,
                now,
                &mut visiting,
            )?;
            Ok(Ok(members))
        })?;

        match read_outcome {
            Err(static_count) => Ok(static_count),
            Ok(members) => self.replace_cohort_memberships(project_id, cohort_id, &members, now),
        }
    }

    fn replace_cohort_memberships(
        &self,
        project_id: ProjectId,
        cohort_id: CohortId,
        members: &HashSet<PersonId>,
        now: DateTime<Utc>,
    ) -> Result<u64, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            // Re-verify cohort still exists inside BEGIN IMMEDIATE so a concurrent `delete_cohort`
            // between the read snapshot and write phase cleanly returns `NotFound` instead of
            // tripping SQLite's `FOREIGN KEY constraint failed` (extended code 787).
            let cohort_exists: Option<i64> = tx
                .query_row(
                    "SELECT 1 FROM cohorts WHERE project_id = ?1 AND id = ?2",
                    params![project_id, cohort_id],
                    |r| r.get(0),
                )
                .optional()?;
            if cohort_exists.is_none() {
                return Err(StorageError::NotFound(format!(
                    "cohort {cohort_id} not found"
                )));
            }

            tx.execute(
                "DELETE FROM cohort_memberships WHERE project_id = ?1 AND cohort_id = ?2",
                params![project_id, cohort_id],
            )?;

            let exact_count = insert_resolved_memberships_tx(
                &tx,
                project_id,
                cohort_id,
                members.iter().copied(),
                now_ms,
            )?;

            tx.execute(
                "UPDATE cohorts
                 SET member_count = ?1, last_computed_at_ms = ?2, updated_at_ms = ?2
                 WHERE project_id = ?3 AND id = ?4",
                params![exact_count as i64, now_ms, project_id, cohort_id],
            )?;
            tx.commit()?;
            Ok(exact_count)
        })
    }
}

/// Resolves every `raw_pid` through `person_merges` (up to 8 hops) inside an active `core_writer`
/// `BEGIN IMMEDIATE` transaction before inserting into `cohort_memberships`, closing the
/// read-snapshot-to-writer `MergeIntoPrimary` TOCTOU race.
fn insert_resolved_memberships_tx<I>(
    tx: &Connection,
    project_id: ProjectId,
    cohort_id: CohortId,
    raw_person_ids: I,
    now_ms: i64,
) -> Result<u64, StorageError>
where
    I: IntoIterator<Item = PersonId>,
{
    let mut iter = raw_person_ids.into_iter().peekable();
    if iter.peek().is_none() {
        return Ok(0);
    }

    let mut merge_resolver = PersonMergeResolver::new(tx, project_id)?;
    let mut ins = tx.prepare_cached(
        "INSERT OR IGNORE INTO cohort_memberships (project_id, cohort_id, person_id, added_at_ms)
         SELECT ?1, ?2, id, ?4 FROM persons WHERE project_id = ?1 AND id = ?3",
    )?;
    for raw_pid in iter {
        let canonical = merge_resolver.resolve(tx, raw_pid)?;
        ins.execute(params![project_id, cohort_id, canonical, now_ms])?;
    }
    drop(ins);

    let exact_count: i64 = tx.query_row(
        "SELECT COUNT(*) FROM cohort_memberships WHERE project_id = ?1 AND cohort_id = ?2",
        params![project_id, cohort_id],
        |r| r.get(0),
    )?;
    Ok(exact_count.max(0) as u64)
}

pub(crate) fn evaluate_cohort_definition(
    conn: &Connection,
    project_id: ProjectId,
    def: &CohortDefinition,
    now: DateTime<Utc>,
    visiting: &mut HashSet<CohortId>,
) -> Result<HashSet<PersonId>, StorageError> {
    if def.rules.is_empty() {
        return Ok(HashSet::new());
    }

    let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;
    evaluate_cohort_definition_with_resolver(
        conn,
        project_id,
        def,
        now,
        visiting,
        &mut merge_resolver,
    )
}

fn evaluate_cohort_definition_with_resolver(
    conn: &Connection,
    project_id: ProjectId,
    def: &CohortDefinition,
    now: DateTime<Utc>,
    visiting: &mut HashSet<CohortId>,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<HashSet<PersonId>, StorageError> {
    if def.rules.is_empty() {
        return Ok(HashSet::new());
    }

    let mut all_persons_cache: Option<HashSet<PersonId>> = None;
    let mut codec = PropsCodec::new()?;

    let mut rule_sets: Vec<HashSet<PersonId>> = Vec::with_capacity(def.rules.len());
    for rule in &def.rules {
        let set = evaluate_single_rule(
            conn,
            project_id,
            rule,
            now,
            visiting,
            &mut all_persons_cache,
            &mut codec,
            merge_resolver,
        )?;
        rule_sets.push(set);
    }

    match def.logic {
        CohortLogic::And => {
            let mut iter = rule_sets.into_iter();
            let mut acc = iter.next().unwrap_or_default();
            for next in iter {
                acc.retain(|pid| next.contains(pid));
                if acc.is_empty() {
                    break;
                }
            }
            Ok(acc)
        }
        CohortLogic::Or => {
            let mut acc = HashSet::new();
            for s in rule_sets {
                acc.extend(s);
            }
            Ok(acc)
        }
    }
}

fn load_all_project_persons<'a>(
    conn: &Connection,
    project_id: ProjectId,
    cache: &'a mut Option<HashSet<PersonId>>,
) -> Result<&'a HashSet<PersonId>, StorageError> {
    if cache.is_none() {
        let mut stmt = conn.prepare_cached("SELECT id FROM persons WHERE project_id = ?1")?;
        let set: HashSet<PersonId> = stmt
            .query_map([project_id], |r| r.get(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        *cache = Some(set);
    }
    Ok(cache.as_ref().expect("populated above"))
}

#[allow(clippy::too_many_arguments)]
fn evaluate_single_rule(
    conn: &Connection,
    project_id: ProjectId,
    rule: &CohortRule,
    now: DateTime<Utc>,
    visiting: &mut HashSet<CohortId>,
    all_persons_cache: &mut Option<HashSet<PersonId>>,
    codec: &mut PropsCodec,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<HashSet<PersonId>, StorageError> {
    match rule {
        CohortRule::PersonProperty { filter } => {
            let mut matched = HashSet::new();
            let mut stmt =
                conn.prepare_cached("SELECT id, properties FROM persons WHERE project_id = ?1")?;
            let mut rows = stmt.query([project_id])?;
            while let Some(r) = rows.next()? {
                let pid: PersonId = r.get(0)?;
                let props_json: String = r.get(1)?;
                let mut props: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
                populate_os_aliases(&mut props);
                populate_missing_initial_properties(&mut props);
                if match_property_filter(filter, &props, now) {
                    matched.insert(pid);
                }
            }
            Ok(matched)
        }
        CohortRule::PerformedEvent {
            event,
            count_op,
            count,
            window_days,
            filters,
        } => {
            let counts = count_matching_events_per_person(
                conn,
                project_id,
                event,
                *window_days,
                filters,
                now,
                codec,
                merge_resolver,
            )?;

            if count_op.matches(0, *count) {
                // Zero-event persons also satisfy e.g. `<= 0`, `< 1`, `== 0`, `>= 0`
                let all = load_all_project_persons(conn, project_id, all_persons_cache)?;
                let matched = all
                    .iter()
                    .copied()
                    .filter(|pid| {
                        let c = counts.get(pid).copied().unwrap_or(0);
                        count_op.matches(c, *count)
                    })
                    .collect();
                Ok(matched)
            } else {
                let matched = counts
                    .into_iter()
                    .filter_map(|(pid, c)| count_op.matches(c, *count).then_some(pid))
                    .collect();
                Ok(matched)
            }
        }
        CohortRule::DidNotPerformEvent {
            event,
            window_days,
            filters,
        } => {
            let counts = count_matching_events_per_person(
                conn,
                project_id,
                event,
                *window_days,
                filters,
                now,
                codec,
                merge_resolver,
            )?;
            let all = load_all_project_persons(conn, project_id, all_persons_cache)?;
            let matched = all
                .iter()
                .copied()
                .filter(|pid| !counts.contains_key(pid))
                .collect();
            Ok(matched)
        }
        CohortRule::InCohort { cohort_id, negated } => {
            let referenced_members: HashSet<PersonId> = if !visiting.insert(*cohort_id) {
                // Cycle detected — safely treat recursive edge as empty set rather than infinite recursion!
                HashSet::new()
            } else {
                let target_row: Option<(bool, String)> = conn
                    .query_row(
                        "SELECT is_static, definition_json FROM cohorts WHERE project_id = ?1 AND id = ?2",
                        params![project_id, *cohort_id],
                        |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, String>(1)?)),
                    )
                    .optional()?;
                let members = match target_row {
                    None => HashSet::new(),
                    Some((true, _)) => {
                        let mut stmt = conn.prepare_cached(
                            "SELECT person_id FROM cohort_memberships
                             WHERE project_id = ?1 AND cohort_id = ?2",
                        )?;
                        let set = stmt
                            .query_map(params![project_id, *cohort_id], |r| r.get(0))?
                            .collect::<Result<HashSet<_>, _>>()?;
                        set
                    }
                    Some((false, def_json)) => {
                        let def: CohortDefinition =
                            serde_json::from_str(&def_json).unwrap_or_default();
                        evaluate_cohort_definition_with_resolver(
                            conn,
                            project_id,
                            &def,
                            now,
                            visiting,
                            merge_resolver,
                        )?
                    }
                };
                visiting.remove(cohort_id);
                members
            };

            if *negated {
                let all = load_all_project_persons(conn, project_id, all_persons_cache)?;
                Ok(all
                    .iter()
                    .copied()
                    .filter(|pid| !referenced_members.contains(pid))
                    .collect())
            } else {
                Ok(referenced_members)
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn count_matching_events_per_person(
    conn: &Connection,
    project_id: ProjectId,
    event_name: &str,
    window_days: u32,
    filters: &[PropertyFilter],
    now: DateTime<Utc>,
    codec: &mut PropsCodec,
    merge_resolver: &mut PersonMergeResolver,
) -> Result<HashMap<PersonId, u64>, StorageError> {
    let ename_id: Option<i64> = conn
        .query_row(
            "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
            params![project_id, event_name],
            |r| r.get(0),
        )
        .optional()?;
    let Some(eid) = ename_id else {
        return Ok(HashMap::new());
    };

    let now_ms = now.timestamp_millis();
    let window_start_ms =
        now_ms.saturating_sub(i64::from(window_days).saturating_mul(MILLIS_PER_DAY));
    let mut counts: HashMap<PersonId, u64> = HashMap::new();

    if filters.is_empty() {
        // Pure covering-index scan via idx_events_proj_type_ts — zero Zstd decompression!
        let mut stmt = conn.prepare_cached(
            "SELECT person_id
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;
        let mut rows = stmt.query(params![project_id, eid, window_start_ms, now_ms])?;
        while let Some(r) = rows.next()? {
            let raw_pid: PersonId = r.get(0)?;
            let pid = merge_resolver.resolve(conn, raw_pid)?;
            *counts.entry(pid).or_insert(0) += 1;
        }
    } else {
        let mut stmt = conn.prepare_cached(
            "SELECT person_id, props_zstd
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2
               AND ts_ms >= ?3 AND ts_ms <= ?4",
        )?;
        let mut rows = stmt.query(params![project_id, eid, window_start_ms, now_ms])?;
        while let Some(r) = rows.next()? {
            let raw_pid: PersonId = r.get(0)?;
            let blob: Vec<u8> = r.get(1)?;
            let Ok(props) = codec.decompress_to_map(&blob) else {
                continue;
            };
            if filters
                .iter()
                .all(|f| match_property_filter(f, &props, now))
            {
                let pid = merge_resolver.resolve(conn, raw_pid)?;
                *counts.entry(pid).or_insert(0) += 1;
            }
        }
    }

    Ok(counts)
}

fn ms_to_dt(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)
}

fn map_cohort_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<CohortRecord> {
    let def_json: String = r.get(5)?;
    let definition: CohortDefinition = serde_json::from_str(&def_json).unwrap_or_default();
    let member_count: i64 = r.get(6)?;
    let last_comp_ms: Option<i64> = r.get(7)?;
    Ok(CohortRecord {
        id: r.get(0)?,
        project_id: r.get(1)?,
        name: r.get(2)?,
        description: r.get(3)?,
        is_static: r.get::<_, i64>(4)? != 0,
        definition,
        member_count: member_count.max(0) as u64,
        last_computed_at: last_comp_ms.map(ms_to_dt),
        created_at: ms_to_dt(r.get(8)?),
        updated_at: ms_to_dt(r.get(9)?),
    })
}
