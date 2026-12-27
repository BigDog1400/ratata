//! Zero-`OFFSET` cursor-paginated Explorer APIs for Events, Persons, and Groups.
//!
//! **CRITICAL QUERY-PLAN GUARANTEE**:
//! - Filtered by `person_id` / `distinct_id`: reverse scan on `idx_events_proj_person_ts` with
//!   ZERO `USE TEMP B-TREE FOR ORDER BY` (same-ms ties sorted in Rust).
//! - Filtered by `event`: reverse scan on `idx_events_proj_type_ts` with ZERO `USE TEMP B-TREE`.
//! - Unfiltered recent feed: K-way reverse merge across `event_names` via `idx_events_proj_type_ts`
//!   with early termination using `event_names.last_seen_ms DESC` and ZERO `SCAN events` / ZERO
//!   `USE TEMP B-TREE`.

use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{collect_person_id_family, PersonMergeResolver, Storage};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Utc};
use ratata_core::{
    CohortId, Event, Group, GroupId, GroupTypeIndex, Person, PersonId, ProjectId, PropertyMap,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

const DEFAULT_EXPLORER_LIMIT: usize = 50;
const MAX_EXPLORER_LIMIT: usize = 500;

/// Generic keyset-paginated response envelope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CursorPage<T> {
    pub items: Vec<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub has_more: bool,
}

/// Query parameters for `GET /api/admin/projects/{pid}/events`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct EventsExplorerQuery {
    pub event: Option<String>,
    pub person_id: Option<PersonId>,
    pub distinct_id: Option<String>,
    #[serde(default)]
    pub cohort_id: Option<CohortId>,
    pub from_ms: Option<i64>,
    pub to_ms: Option<i64>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

/// Query parameters for `GET /api/admin/projects/{pid}/persons`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PersonsExplorerQuery {
    pub search: Option<String>,
    pub is_identified: Option<bool>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

/// Detailed person profile returned by `GET /api/admin/projects/{pid}/persons/{person_id}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersonDetail {
    pub person: Person,
    pub cohorts: Vec<CohortId>,
    pub recent_events: Vec<Event>,
}

/// Query parameters for `GET /api/admin/projects/{pid}/groups`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GroupsExplorerQuery {
    pub group_type: Option<String>,
    pub group_type_index: Option<GroupTypeIndex>,
    pub search: Option<String>,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct RawEventRow {
    pub(crate) id: i64,
    pub(crate) uuid_blob: Vec<u8>,
    pub(crate) event_name_id: i64,
    pub(crate) person_id: PersonId,
    pub(crate) ts_ms: i64,
    pub(crate) seq: i64,
    pub(crate) group_ids: [Option<GroupId>; 5],
    pub(crate) props_blob: Vec<u8>,
}

/// Encodes a `(primary_ts_or_updated_ms, row_id)` keyset cursor using base64url without padding.
pub fn encode_cursor(ts_ms: i64, id: i64) -> String {
    URL_SAFE_NO_PAD.encode(format!("{ts_ms}:{id}"))
}

/// Decodes a base64url keyset cursor back into `(ts_ms, id)`.
pub fn decode_cursor(cursor: &str) -> Result<(i64, i64), StorageError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(cursor.trim())
        .map_err(|_| StorageError::InvalidInput("invalid pagination cursor".to_owned()))?;
    let s = std::str::from_utf8(&bytes)
        .map_err(|_| StorageError::InvalidInput("invalid pagination cursor encoding".to_owned()))?;
    let (ts_s, id_s) = s
        .split_once(':')
        .ok_or_else(|| StorageError::InvalidInput("malformed pagination cursor".to_owned()))?;
    let ts_ms = ts_s
        .parse::<i64>()
        .map_err(|_| StorageError::InvalidInput("invalid cursor timestamp".to_owned()))?;
    let id = id_s
        .parse::<i64>()
        .map_err(|_| StorageError::InvalidInput("invalid cursor id".to_owned()))?;
    Ok((ts_ms, id))
}

impl Storage {
    /// Cursor-paginated Events Explorer ordered strictly by `(ts_ms DESC, id DESC)`.
    pub fn list_events(
        &self,
        project_id: ProjectId,
        query: &EventsExplorerQuery,
    ) -> Result<CursorPage<Event>, StorageError> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_EXPLORER_LIMIT)
            .clamp(1, MAX_EXPLORER_LIMIT);
        let need = limit + 1;
        let from_ms = query.from_ms.unwrap_or(i64::MIN);
        let to_ms = query.to_ms.unwrap_or(i64::MAX);
        if from_ms > to_ms {
            return Ok(CursorPage {
                items: Vec::new(),
                next_cursor: None,
                has_more: false,
            });
        }
        let cursor = match query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(c) => Some(decode_cursor(c)?),
            None => None,
        };

        self.with_cross_db_reader_snapshot(|conn| {
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;

            // Resolve optional distinct_id / person_id to its full merge family
            // (`canonical_id` + all direct/transitive merged `old_person_id`s) so `(C2, E1)`
            // cross-DB seeks include events not yet rewritten in `events.db`.
            let mut filter_person_pids: Option<Vec<PersonId>> =
                if let Some(ref did) = query.distinct_id {
                    let found: Option<PersonId> = conn
                        .query_row(
                            "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                            params![project_id, did.as_str()],
                            |r| r.get(0),
                        )
                        .optional()?;
                    match found {
                        Some(pid) => {
                            let canonical = merge_resolver.resolve(conn, pid)?;
                            Some(collect_person_id_family(
                                conn,
                                project_id,
                                canonical,
                                None,
                                merge_resolver.has_merges(),
                            )?)
                        }
                        None => {
                            return Ok(CursorPage {
                                items: Vec::new(),
                                next_cursor: None,
                                has_more: false,
                            });
                        }
                    }
                } else if let Some(pid) = query.person_id {
                    let canonical = merge_resolver.resolve(conn, pid)?;
                    Some(collect_person_id_family(
                        conn,
                        project_id,
                        canonical,
                        (pid != canonical).then_some(pid),
                        merge_resolver.has_merges(),
                    )?)
                } else {
                    None
                };

            if let Some(cid) = query.cohort_id {
                let member_pids: Vec<PersonId> = {
                    let mut stmt = conn.prepare_cached(
                        "SELECT person_id FROM cohort_memberships
                         WHERE project_id = ?1 AND cohort_id = ?2",
                    )?;
                    let rows = stmt
                        .query_map(params![project_id, cid], |r| r.get(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    rows
                };
                let mut cohort_pids: HashSet<PersonId> = HashSet::new();
                for mpid in member_pids {
                    let canonical = merge_resolver.resolve(conn, mpid)?;
                    for fam_pid in collect_person_id_family(
                        conn,
                        project_id,
                        canonical,
                        (mpid != canonical).then_some(mpid),
                        merge_resolver.has_merges(),
                    )? {
                        cohort_pids.insert(fam_pid);
                    }
                }
                filter_person_pids = Some(match filter_person_pids {
                    Some(mut pids) => {
                        pids.retain(|p| cohort_pids.contains(p));
                        pids
                    }
                    None => {
                        let mut sorted: Vec<PersonId> = cohort_pids.into_iter().collect();
                        sorted.sort_unstable();
                        sorted
                    }
                });
                if filter_person_pids.as_ref().is_some_and(Vec::is_empty) {
                    return Ok(CursorPage {
                        items: Vec::new(),
                        next_cursor: None,
                        has_more: false,
                    });
                }
            }

            let filter_event_name_id: Option<i64> = if let Some(ref ev_name) = query.event {
                let found: Option<i64> = conn
                    .query_row(
                        "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                        params![project_id, ev_name.as_str()],
                        |r| r.get(0),
                    )
                    .optional()?;
                match found {
                    Some(eid) => Some(eid),
                    None => {
                        return Ok(CursorPage {
                            items: Vec::new(),
                            next_cursor: None,
                            has_more: false,
                        });
                    }
                }
            } else {
                None
            };

            let raw_rows: Vec<RawEventRow> = match (filter_person_pids, filter_event_name_id) {
                (Some(query_pids), optional_eid) => {
                    let mut rows: Vec<RawEventRow> = Vec::new();
                    for (idx, qpid) in query_pids.into_iter().enumerate() {
                        let chunk = fetch_by_person_index(
                            conn,
                            project_id,
                            qpid,
                            optional_eid,
                            from_ms,
                            to_ms,
                            cursor,
                            need,
                        )?;
                        if idx == 0 {
                            rows = chunk;
                        } else if !chunk.is_empty() {
                            rows.extend(chunk);
                            rows.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
                            rows.truncate(need);
                        }
                    }
                    rows
                }
                (None, Some(eid)) => fetch_by_event_name_index(
                    conn, project_id, eid, from_ms, to_ms, cursor, need,
                )?,
                (None, None) => {
                    // K-way reverse merge across event_names ordered by last_seen_ms DESC
                    let mut en_stmt = conn.prepare_cached(
                        "SELECT id, last_seen_ms
                         FROM event_names
                         WHERE project_id = ?1 AND last_seen_ms >= ?2
                         ORDER BY last_seen_ms DESC",
                    )?;
                    let event_names: Vec<(i64, i64)> = en_stmt
                        .query_map(params![project_id, from_ms], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<Result<Vec<_>, _>>()?;

                    let mut top: Vec<RawEventRow> = Vec::with_capacity(need * 2);
                    for (eid, last_seen_ms) in event_names {
                        // Early stop once the top `need` candidates all strictly beat this event_name's max ts_ms!
                        if top.len() >= need && top[need - 1].ts_ms > last_seen_ms {
                            break;
                        }
                        let chunk = fetch_by_event_name_index(
                            conn, project_id, eid, from_ms, to_ms, cursor, need,
                        )?;
                        if !chunk.is_empty() {
                            top.extend(chunk);
                            top.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
                            top.truncate(need);
                        }
                    }
                    top
                }
            };

            let has_more = raw_rows.len() > limit;
            let page_rows = &raw_rows[..raw_rows.len().min(limit)];
            let next_cursor = if has_more {
                page_rows.last().map(|r| encode_cursor(r.ts_ms, r.id))
            } else {
                None
            };

            let items = hydrate_events(conn, project_id, page_rows, &mut merge_resolver)?;
            Ok(CursorPage {
                items,
                next_cursor,
                has_more,
            })
        })
    }

    /// Cursor-paginated Persons Explorer using `idx_persons_proj_updated (project_id, updated_at_ms DESC, id DESC)`.
    pub fn list_persons(
        &self,
        project_id: ProjectId,
        query: &PersonsExplorerQuery,
    ) -> Result<CursorPage<Person>, StorageError> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_EXPLORER_LIMIT)
            .clamp(1, MAX_EXPLORER_LIMIT);
        let need = (limit + 1) as i64;
        let cursor = match query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(c) => Some(decode_cursor(c)?),
            None => None,
        };
        let search = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        self.with_reader_snapshot(|conn| {
            let mut persons: Vec<(Person, i64)> = Vec::new();

            if let Some(search_term) = search {
                let pattern = format!("%{}%", escape_like(search_term));
                let (c_ts, c_id) = cursor.unwrap_or((i64::MAX, i64::MAX));
                let ident_filter = query.is_identified.map(i64::from);
                let mut stmt = conn.prepare_cached(
                    "SELECT p.id, p.project_id, p.uuid, p.is_identified, p.properties, p.created_at_ms, p.updated_at_ms
                     FROM persons p
                     WHERE p.project_id = ?1
                       AND (?2 IS NULL OR p.is_identified = ?2)
                       AND (p.updated_at_ms, p.id) < (?3, ?4)
                       AND (
                           p.properties LIKE ?5 ESCAPE '\\'
                           OR EXISTS (
                               SELECT 1 FROM person_distinct_ids pdi
                               WHERE pdi.project_id = p.project_id AND pdi.person_id = p.id
                                 AND pdi.distinct_id LIKE ?5 ESCAPE '\\'
                           )
                       )
                     ORDER BY p.updated_at_ms DESC, p.id DESC
                     LIMIT ?6",
                )?;
                let mut rows =
                    stmt.query(params![project_id, ident_filter, c_ts, c_id, pattern, need])?;
                while let Some(r) = rows.next()? {
                    persons.push(map_person_base_row(r)?);
                }
            } else {
                let (c_ts, c_id) = cursor.unwrap_or((i64::MAX, i64::MAX));
                let ident_filter = query.is_identified.map(i64::from);
                let mut stmt = conn.prepare_cached(
                    "SELECT id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms
                     FROM persons
                     WHERE project_id = ?1
                       AND (?2 IS NULL OR is_identified = ?2)
                       AND (updated_at_ms, id) < (?3, ?4)
                     ORDER BY updated_at_ms DESC, id DESC
                     LIMIT ?5",
                )?;
                let mut rows = stmt.query(params![project_id, ident_filter, c_ts, c_id, need])?;
                while let Some(r) = rows.next()? {
                    persons.push(map_person_base_row(r)?);
                }
            }

            let has_more = persons.len() > limit;
            persons.truncate(limit);
            let next_cursor = if has_more {
                persons
                    .last()
                    .map(|(p, upd_ms)| encode_cursor(*upd_ms, p.id))
            } else {
                None
            };

            let mut items: Vec<Person> = Vec::with_capacity(persons.len());
            let mut did_stmt = conn.prepare_cached(
                "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person
                 WHERE project_id = ?1 AND person_id = ?2
                 ORDER BY created_at_ms ASC, distinct_id ASC",
            )?;
            for (mut person, _) in persons {
                person.distinct_ids = did_stmt
                    .query_map(params![project_id, person.id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                items.push(person);
            }

            Ok(CursorPage {
                items,
                next_cursor,
                has_more,
            })
        })
    }

    /// Fetches a single person's full profile (following `person_merges` redirect if `person_id` was merged!),
    /// including their `distinct_ids`, cohort memberships, and recent events.
    pub fn get_person(
        &self,
        project_id: ProjectId,
        person_id: PersonId,
        recent_events_limit: usize,
    ) -> Result<Option<PersonDetail>, StorageError> {
        let ev_limit = recent_events_limit.clamp(1, 200);
        self.with_cross_db_reader_snapshot(|conn| {
            let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;
            let canonical_id = merge_resolver.resolve(conn, person_id)?;
            let row = conn
                .query_row(
                    "SELECT id, project_id, uuid, is_identified, properties, created_at_ms, updated_at_ms
                     FROM persons
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, canonical_id],
                    map_person_base_row,
                )
                .optional()?;

            let Some((mut person, _)) = row else {
                return Ok(None);
            };

            person.distinct_ids = {
                let mut stmt = conn.prepare_cached(
                    "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person
                     WHERE project_id = ?1 AND person_id = ?2
                     ORDER BY created_at_ms ASC, distinct_id ASC",
                )?;
                let ids = stmt
                    .query_map(params![project_id, canonical_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };

            let cohorts: Vec<CohortId> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT cohort_id FROM cohort_memberships
                     WHERE project_id = ?1 AND person_id = ?2
                     ORDER BY cohort_id ASC",
                )?;
                let ids = stmt
                    .query_map(params![project_id, canonical_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                ids
            };

            let query_pids = collect_person_id_family(
                conn,
                project_id,
                canonical_id,
                (person_id != canonical_id).then_some(person_id),
                merge_resolver.has_merges(),
            )?;
            let mut raw_events: Vec<RawEventRow> = Vec::new();
            for (idx, qpid) in query_pids.into_iter().enumerate() {
                let chunk = fetch_by_person_index(
                    conn,
                    project_id,
                    qpid,
                    None,
                    i64::MIN,
                    i64::MAX,
                    None,
                    ev_limit,
                )?;
                if idx == 0 {
                    raw_events = chunk;
                } else if !chunk.is_empty() {
                    raw_events.extend(chunk);
                    raw_events.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
                    raw_events.truncate(ev_limit);
                }
            }
            let recent_events =
                hydrate_events(conn, project_id, &raw_events, &mut merge_resolver)?;

            Ok(Some(PersonDetail {
                person,
                cohorts,
                recent_events,
            }))
        })
    }

    /// Cursor-paginated B2B Groups Explorer using `idx_groups_proj_type_updated`.
    pub fn list_groups(
        &self,
        project_id: ProjectId,
        query: &GroupsExplorerQuery,
    ) -> Result<CursorPage<Group>, StorageError> {
        let limit = query
            .limit
            .unwrap_or(DEFAULT_EXPLORER_LIMIT)
            .clamp(1, MAX_EXPLORER_LIMIT);
        let need = (limit + 1) as i64;
        let cursor = match query.cursor.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(c) => Some(decode_cursor(c)?),
            None => None,
        };
        let search = query
            .search
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        self.with_reader_snapshot(|conn| {
            let gt_map: HashMap<GroupTypeIndex, String> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT group_type_index, group_type FROM group_type_mappings WHERE project_id = ?1",
                )?;
                let map = stmt
                    .query_map([project_id], |r| {
                        Ok((r.get::<_, u8>(0)?, r.get::<_, String>(1)?))
                    })?
                    .collect::<Result<HashMap<_, _>, _>>()?;
                map
            };

            let target_gti: Option<GroupTypeIndex> = if let Some(gti) = query.group_type_index {
                Some(gti)
            } else if let Some(ref gt_name) = query.group_type {
                match gt_map
                    .iter()
                    .find_map(|(&idx, name)| (name == gt_name).then_some(idx))
                {
                    Some(idx) => Some(idx),
                    None => {
                        return Ok(CursorPage {
                            items: Vec::new(),
                            next_cursor: None,
                            has_more: false,
                        });
                    }
                }
            } else {
                None
            };

            let (c_ts, c_id) = cursor.unwrap_or((i64::MAX, i64::MAX));
            let mut rows_out: Vec<(Group, i64)> = Vec::new();

            if let Some(gti) = target_gti {
                let gt_name = gt_map
                    .get(&gti)
                    .cloned()
                    .unwrap_or_else(|| format!("group_{gti}"));
                if let Some(s) = search {
                    let pattern = format!("%{}%", escape_like(s));
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                         FROM groups
                         WHERE project_id = ?1 AND group_type_index = ?2
                           AND (updated_at_ms, id) < (?3, ?4)
                           AND (group_key LIKE ?5 ESCAPE '\\' OR properties LIKE ?5 ESCAPE '\\')
                         ORDER BY updated_at_ms DESC, id DESC
                         LIMIT ?6",
                    )?;
                    let mut rows = stmt.query(params![
                        project_id,
                        i64::from(gti),
                        c_ts,
                        c_id,
                        pattern,
                        need
                    ])?;
                    while let Some(r) = rows.next()? {
                        rows_out.push(map_group_row(r, &gt_name)?);
                    }
                } else {
                    let mut stmt = conn.prepare_cached(
                        "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                         FROM groups
                         WHERE project_id = ?1 AND group_type_index = ?2
                           AND (updated_at_ms, id) < (?3, ?4)
                         ORDER BY updated_at_ms DESC, id DESC
                         LIMIT ?5",
                    )?;
                    let mut rows =
                        stmt.query(params![project_id, i64::from(gti), c_ts, c_id, need])?;
                    while let Some(r) = rows.next()? {
                        rows_out.push(map_group_row(r, &gt_name)?);
                    }
                }
            } else {
                // Merge across up to 5 group_type_index partitions via idx_groups_proj_type_updated
                for (&gti, gt_name) in &gt_map {
                    if let Some(s) = search {
                        let pattern = format!("%{}%", escape_like(s));
                        let mut stmt = conn.prepare_cached(
                            "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                             FROM groups
                             WHERE project_id = ?1 AND group_type_index = ?2
                               AND (updated_at_ms, id) < (?3, ?4)
                               AND (group_key LIKE ?5 ESCAPE '\\' OR properties LIKE ?5 ESCAPE '\\')
                             ORDER BY updated_at_ms DESC, id DESC
                             LIMIT ?6",
                        )?;
                        let mut rows = stmt.query(params![
                            project_id,
                            i64::from(gti),
                            c_ts,
                            c_id,
                            pattern,
                            need
                        ])?;
                        while let Some(r) = rows.next()? {
                            rows_out.push(map_group_row(r, gt_name)?);
                        }
                    } else {
                        let mut stmt = conn.prepare_cached(
                            "SELECT id, project_id, group_type_index, group_key, properties, created_at_ms, updated_at_ms
                             FROM groups
                             WHERE project_id = ?1 AND group_type_index = ?2
                               AND (updated_at_ms, id) < (?3, ?4)
                             ORDER BY updated_at_ms DESC, id DESC
                             LIMIT ?5",
                        )?;
                        let mut rows =
                            stmt.query(params![project_id, i64::from(gti), c_ts, c_id, need])?;
                        while let Some(r) = rows.next()? {
                            rows_out.push(map_group_row(r, gt_name)?);
                        }
                    }
                }
                rows_out.sort_by_key(|(g, upd_ms)| (Reverse(*upd_ms), Reverse(g.id)));
                rows_out.truncate(need as usize);
            }

            let has_more = rows_out.len() > limit;
            rows_out.truncate(limit);
            let next_cursor = if has_more {
                rows_out
                    .last()
                    .map(|(g, upd_ms)| encode_cursor(*upd_ms, g.id))
            } else {
                None
            };

            Ok(CursorPage {
                items: rows_out.into_iter().map(|(g, _)| g).collect(),
                next_cursor,
                has_more,
            })
        })
    }
}

/// Fetches up to `need` rows strictly ordered by `(ts_ms DESC, id DESC)` using ONLY
/// `idx_events_proj_type_ts` with ZERO `USE TEMP B-TREE FOR ORDER BY`!
fn fetch_by_event_name_index(
    conn: &Connection,
    project_id: ProjectId,
    event_name_id: i64,
    from_ms: i64,
    to_ms: i64,
    cursor: Option<(i64, i64)>,
    need: usize,
) -> Result<Vec<RawEventRow>, StorageError> {
    let mut results: Vec<RawEventRow> = Vec::with_capacity(need);

    // Step A: If cursor=(c_ts, c_id), fetch exact-timestamp ties at ts_ms = c_ts with id < c_id (no ORDER BY -> zero temp B-tree!)
    if let Some((c_ts, c_id)) = cursor {
        if c_ts >= from_ms && c_ts <= to_ms {
            let mut stmt = conn.prepare_cached(
                "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                        group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 FROM events_db.events
                 WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms = ?3 AND id < ?4",
            )?;
            let mut ties: Vec<RawEventRow> = stmt
                .query_map(
                    params![project_id, event_name_id, c_ts, c_id],
                    map_raw_event_row,
                )?
                .collect::<Result<Vec<_>, _>>()?;
            ties.sort_by_key(|r| Reverse(r.id));
            ties.truncate(need);
            results.extend(ties);
            if results.len() >= need {
                return Ok(results);
            }
        }
    }

    // Step B: Pure reverse index scan on `ORDER BY ts_ms DESC` (ZERO temp B-tree!)
    let rem = need - results.len();
    let effective_to_ms = match cursor {
        Some((c_ts, _)) => match c_ts.checked_sub(1) {
            Some(prev) => to_ms.min(prev),
            None => return Ok(results),
        },
        None => to_ms,
    };
    if from_ms > effective_to_ms {
        return Ok(results);
    }

    let mut stmt = conn.prepare_cached(
        "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
         FROM events_db.events
         WHERE project_id = ?1 AND event_name_id = ?2
           AND ts_ms >= ?3 AND ts_ms <= ?4
         ORDER BY ts_ms DESC
         LIMIT ?5",
    )?;
    let mut batch: Vec<RawEventRow> = stmt
        .query_map(
            params![
                project_id,
                event_name_id,
                from_ms,
                effective_to_ms,
                rem as i64
            ],
            map_raw_event_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;

    if batch.len() < rem {
        // Exhausted the index range: simply sort interior same-ms ties by id DESC in Rust.
        batch.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
        results.extend(batch);
        return Ok(results);
    }

    // Hit LIMIT: ensure ALL rows sharing the tail boundary `last_ts` are fetched and sorted by `id DESC`
    // so no same-ms row with a higher `id` is ever skipped across page boundaries!
    let last_ts = batch.last().expect("batch.len() == rem >= 1").ts_ms;
    let mut strictly_newer: Vec<RawEventRow> =
        batch.into_iter().filter(|r| r.ts_ms > last_ts).collect();
    strictly_newer.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
    results.extend(strictly_newer);

    let still_needed = need - results.len();
    if still_needed > 0 {
        let mut tie_stmt = conn.prepare_cached(
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                    group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
             FROM events_db.events
             WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms = ?3",
        )?;
        let mut tail_ties: Vec<RawEventRow> = tie_stmt
            .query_map(
                params![project_id, event_name_id, last_ts],
                map_raw_event_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        tail_ties.sort_by_key(|r| Reverse(r.id));
        tail_ties.truncate(still_needed);
        results.extend(tail_ties);
    }

    Ok(results)
}

/// Fetches up to `need` rows for a specific `person_id` strictly ordered by `(ts_ms DESC, id DESC)`
/// using ONLY `idx_events_proj_person_ts` with ZERO `USE TEMP B-TREE FOR ORDER BY`!
#[allow(clippy::too_many_arguments)]
fn fetch_by_person_index(
    conn: &Connection,
    project_id: ProjectId,
    person_id: PersonId,
    optional_event_name_id: Option<i64>,
    from_ms: i64,
    to_ms: i64,
    cursor: Option<(i64, i64)>,
    need: usize,
) -> Result<Vec<RawEventRow>, StorageError> {
    let mut results: Vec<RawEventRow> = Vec::with_capacity(need);

    // Step A: Exact-timestamp ties at cursor.ts_ms with id < cursor.id
    if let Some((c_ts, c_id)) = cursor {
        if c_ts >= from_ms && c_ts <= to_ms {
            let mut stmt = conn.prepare_cached(
                "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                        group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
                 FROM events_db.events
                 WHERE project_id = ?1 AND person_id = ?2 AND ts_ms = ?3 AND id < ?4
                   AND (?5 IS NULL OR event_name_id = ?5)",
            )?;
            let mut ties: Vec<RawEventRow> = stmt
                .query_map(
                    params![project_id, person_id, c_ts, c_id, optional_event_name_id],
                    map_raw_event_row,
                )?
                .collect::<Result<Vec<_>, _>>()?;
            ties.sort_by_key(|r| Reverse(r.id));
            ties.truncate(need);
            results.extend(ties);
            if results.len() >= need {
                return Ok(results);
            }
        }
    }

    // Step B: Pure forward scan on `idx_events_proj_person_ts (project_id, person_id, ts_ms DESC)`
    let rem = need - results.len();
    let effective_to_ms = match cursor {
        Some((c_ts, _)) => match c_ts.checked_sub(1) {
            Some(prev) => to_ms.min(prev),
            None => return Ok(results),
        },
        None => to_ms,
    };
    if from_ms > effective_to_ms {
        return Ok(results);
    }

    let mut stmt = conn.prepare_cached(
        "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
         FROM events_db.events
         WHERE project_id = ?1 AND person_id = ?2
           AND ts_ms >= ?3 AND ts_ms <= ?4
           AND (?5 IS NULL OR event_name_id = ?5)
         ORDER BY ts_ms DESC
         LIMIT ?6",
    )?;
    let mut batch: Vec<RawEventRow> = stmt
        .query_map(
            params![
                project_id,
                person_id,
                from_ms,
                effective_to_ms,
                optional_event_name_id,
                rem as i64,
            ],
            map_raw_event_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;

    if batch.len() < rem {
        batch.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
        results.extend(batch);
        return Ok(results);
    }

    let last_ts = batch.last().expect("batch.len() == rem >= 1").ts_ms;
    let mut strictly_newer: Vec<RawEventRow> =
        batch.into_iter().filter(|r| r.ts_ms > last_ts).collect();
    strictly_newer.sort_by_key(|r| (Reverse(r.ts_ms), Reverse(r.id)));
    results.extend(strictly_newer);

    let still_needed = need - results.len();
    if still_needed > 0 {
        let mut tie_stmt = conn.prepare_cached(
            "SELECT id, uuid, event_name_id, person_id, ts_ms, seq,
                    group_id_0, group_id_1, group_id_2, group_id_3, group_id_4, props_zstd
             FROM events_db.events
             WHERE project_id = ?1 AND person_id = ?2 AND ts_ms = ?3
               AND (?4 IS NULL OR event_name_id = ?4)",
        )?;
        let mut tail_ties: Vec<RawEventRow> = tie_stmt
            .query_map(
                params![project_id, person_id, last_ts, optional_event_name_id],
                map_raw_event_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        tail_ties.sort_by_key(|r| Reverse(r.id));
        tail_ties.truncate(still_needed);
        results.extend(tail_ties);
    }

    Ok(results)
}

pub(crate) fn hydrate_events(
    conn: &Connection,
    project_id: ProjectId,
    rows: &[RawEventRow],
    merge_resolver: &mut PersonMergeResolver,
) -> Result<Vec<Event>, StorageError> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let mut codec = PropsCodec::new()?;
    let mut ename_cache: HashMap<i64, String> = HashMap::new();
    let mut person_did_cache: HashMap<PersonId, String> = HashMap::new();
    let mut gt_cache: HashMap<GroupTypeIndex, String> = HashMap::new();
    let mut group_key_cache: HashMap<GroupId, String> = HashMap::new();

    {
        let mut stmt = conn.prepare_cached(
            "SELECT group_type_index, group_type FROM group_type_mappings WHERE project_id = ?1",
        )?;
        let mut r = stmt.query([project_id])?;
        while let Some(row) = r.next()? {
            gt_cache.insert(row.get::<_, u8>(0)?, row.get::<_, String>(1)?);
        }
    }

    let mut ename_stmt = conn.prepare_cached("SELECT name FROM event_names WHERE id = ?1")?;
    let mut did_stmt = conn.prepare_cached(
        "SELECT distinct_id FROM person_distinct_ids INDEXED BY idx_pdi_proj_person
         WHERE project_id = ?1 AND person_id = ?2
         ORDER BY created_at_ms ASC, distinct_id ASC
         LIMIT 1",
    )?;
    let mut gkey_stmt = conn.prepare_cached("SELECT group_key FROM groups WHERE id = ?1")?;

    let mut out = Vec::with_capacity(rows.len());
    for raw in rows {
        let canonical_pid = merge_resolver.resolve(conn, raw.person_id)?;
        let event_name = match ename_cache.get(&raw.event_name_id) {
            Some(s) => s.clone(),
            None => {
                let s: String = ename_stmt
                    .query_row([raw.event_name_id], |r| r.get(0))
                    .optional()?
                    .unwrap_or_else(|| format!("event_{}", raw.event_name_id));
                ename_cache.insert(raw.event_name_id, s.clone());
                s
            }
        };

        let distinct_id = match person_did_cache.get(&canonical_pid) {
            Some(s) => s.clone(),
            None => {
                let s: String = did_stmt
                    .query_row(params![project_id, canonical_pid], |r| r.get(0))
                    .optional()?
                    .unwrap_or_else(|| format!("person_{canonical_pid}"));
                person_did_cache.insert(canonical_pid, s.clone());
                s
            }
        };

        let properties = codec.decompress_to_map(&raw.props_blob)?;
        let session_id = properties
            .get("$session_id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let window_id = properties
            .get("$window_id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);

        let mut groups = BTreeMap::new();
        for (idx, maybe_gid) in raw.group_ids.iter().enumerate() {
            if let Some(gid) = maybe_gid {
                let gti = idx as GroupTypeIndex;
                let gtype = gt_cache
                    .get(&gti)
                    .cloned()
                    .unwrap_or_else(|| format!("group_{gti}"));
                let gkey = match group_key_cache.get(gid) {
                    Some(k) => k.clone(),
                    None => {
                        let k: String = gkey_stmt
                            .query_row([gid], |r| r.get(0))
                            .optional()?
                            .unwrap_or_else(|| gid.to_string());
                        group_key_cache.insert(*gid, k.clone());
                        k
                    }
                };
                groups.insert(gtype, gkey);
            }
        }

        let uuid = Uuid::from_slice(&raw.uuid_blob).unwrap_or(Uuid::nil());
        out.push(Event {
            uuid,
            project_id,
            event: event_name,
            distinct_id,
            person_id: Some(canonical_pid),
            timestamp: ms_to_dt(raw.ts_ms),
            ts_ms: raw.ts_ms,
            seq: raw.seq.max(0) as u64,
            session_id,
            window_id,
            properties,
            groups,
        });
    }

    Ok(out)
}

pub(crate) fn map_raw_event_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawEventRow> {
    Ok(RawEventRow {
        id: r.get(0)?,
        uuid_blob: r.get(1)?,
        event_name_id: r.get(2)?,
        person_id: r.get(3)?,
        ts_ms: r.get(4)?,
        seq: r.get(5)?,
        group_ids: [r.get(6)?, r.get(7)?, r.get(8)?, r.get(9)?, r.get(10)?],
        props_blob: r.get(11)?,
    })
}

fn map_person_base_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(Person, i64)> {
    let uuid_blob: Vec<u8> = r.get(2)?;
    let props_json: String = r.get(4)?;
    let properties: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
    let created_ms: i64 = r.get(5)?;
    let updated_ms: i64 = r.get(6)?;
    Ok((
        Person {
            id: r.get(0)?,
            project_id: r.get(1)?,
            uuid: Uuid::from_slice(&uuid_blob).unwrap_or(Uuid::nil()),
            is_identified: r.get::<_, i64>(3)? != 0,
            distinct_ids: Vec::new(),
            properties,
            created_at: ms_to_dt(created_ms),
            updated_at: ms_to_dt(updated_ms),
        },
        updated_ms,
    ))
}

fn map_group_row(r: &rusqlite::Row<'_>, group_type: &str) -> rusqlite::Result<(Group, i64)> {
    let props_json: String = r.get(4)?;
    let properties: PropertyMap = serde_json::from_str(&props_json).unwrap_or_default();
    let created_ms: i64 = r.get(5)?;
    let updated_ms: i64 = r.get(6)?;
    Ok((
        Group {
            id: r.get(0)?,
            project_id: r.get(1)?,
            group_type_index: r.get::<_, u8>(2)?,
            group_type: group_type.to_owned(),
            group_key: r.get(3)?,
            properties,
            created_at: ms_to_dt(created_ms),
            updated_at: ms_to_dt(updated_ms),
        },
        updated_ms,
    ))
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        match c {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(c);
            }
            other => out.push(other),
        }
    }
    out
}

fn ms_to_dt(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)
}
