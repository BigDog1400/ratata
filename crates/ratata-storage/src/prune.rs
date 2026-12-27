//! Nightly batched raw-event retention pruning, `flag_exposure_events` pruning, and expired session cleanup.
//!
//! Preserves all permanent `daily_event_rollups`, `daily_person_rollups`,
//! `daily_acquisition_rollups`, and `person_event_first_seen` indefinitely while reclaiming freed
//! pages in `events.db` via `PRAGMA incremental_vacuum(500)`.

use crate::error::StorageError;
use crate::pool::{Phase1ExposureProtection, Storage};
use chrono::{DateTime, Utc};
use ratata_core::ProjectId;
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const MILLIS_PER_DAY: i64 = 86_400_000;
const INCREMENTAL_VACUUM_PAGES: usize = 500;

/// Summary statistics returned by [`Storage::prune_expired_events`].
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PruneStats {
    pub events_deleted: u64,
    pub dedup_deleted: u64,
    pub batches_executed: u64,
    pub sessions_deleted: u64,
}

/// RAII guard that unconditionally clears `core_writer.phase1_protection = None` when Phase 1
/// completes, returns early on error, or unwinds on panic.
struct Phase1ProtectionGuard<'a> {
    storage: &'a Storage,
}

impl Drop for Phase1ProtectionGuard<'_> {
    fn drop(&mut self) {
        if let Some(mut core_guard) = self.storage.lock_core_writer_recover_poison() {
            core_guard.phase1_protection = None;
        }
    }
}

impl Storage {
    /// Prunes expired `flag_exposure_events` in `core.db` (Phase 1) STRICTLY BEFORE deleting
    /// expired raw events in `events.db` (Phase 2), then cleans up expired `admin_sessions`.
    ///
    /// **Cross-DB Ordering & Exact Ingestion-Order Fence Invariant**:
    /// 1. Under outermost Level-0 `prune_lock`, an ~20 µs atomic pre-Phase-1 fence acquires
    ///    Level-1 `events_writer` -> Level-2 `core_writer` (preserving the exact acyclic Lock DAG):
    ///    - Captures `max_event_id = SELECT MAX(id) FROM events` and `sentinel_meta` (`WHERE id = ?1`)
    ///      from `events.db`.
    ///    - Captures frozen per-project `project_cutoffs` (`SELECT id, retention_days FROM projects`)
    ///      from `core.db`.
    ///    - Arms `core_writer.phase1_protection = Some(Phase1ExposureProtection { cutoffs, protected })`
    ///      (guarded by an RAII [`Phase1ProtectionGuard`]) and immediately drops both writer locks.
    ///
    ///    Because BOTH writers are held momentarily at this fence, NO cross-DB commit can straddle
    ///    the boundary: every pre-fence row has `events.id <= max_event_id`, and every post-fence
    ///    expired exposure (`ts_ms < project_cutoff`) has `events.id > max_event_id` AND is recorded
    ///    in `phase1_protection.protected` strictly after `events_tx.commit()?` (while `core_writer`
    ///    is still held).
    /// 2. **Phase 1** discovers targets via zero-writer-lock `with_reader_snapshot` loose-index-scan,
    ///    then keyset-paginates in reverse PK order (`(ts_ms, seq, uuid) < (?3, ?4, ?5) ORDER BY
    ///    ts_ms DESC, seq DESC, uuid DESC`) in bounded `batch_size` chunks, deleting ONLY pre-fence
    ///    rows (skipping every post-fence PK recorded in `phase1_protection.protected`) and advancing
    ///    the cursor strictly downward BEFORE filtering (zero spinning on protected rows). Deleting
    ///    newest-first guarantees every pre-fence user's later re-exposures are pruned strictly before
    ///    (or atomically with) their first-touch exposure (zero mid-Phase-1 torn reads or phantom
    ///    variant flips on pre-fence multi-exposure sessions), while `phase1_protection` guarantees
    ///    post-fence offline-reconnected batches arriving during Phase 1 — regardless of event
    ///    timestamp (`<`, `==`, or `>` pre-existing rows) or multi-exposure crossovers — are NEVER
    ///    sliced or dropped.
    /// 3. Strictly BEFORE **Phase 2**, `Phase1ProtectionGuard` drops (`phase1_protection = None`).
    ///    Phase 2 bounds every deletion chunk strictly to `id < max_event_id` while keeping the
    ///    single sentinel row `id == max_event_id` physically present throughout the loop (preventing
    ///    plain `INTEGER PRIMARY KEY` rowid reuse `<= max_event_id`). If the sentinel row itself is
    ///    expired, its `(project_id, event_name_id)` target runs last and deletes row `max_event_id`
    ///    atomically inside its final chunk (`victims.len() < batch_size`).
    ///
    /// Both phases acquire `core_writer` and `events_writer` strictly separately per bounded chunk,
    /// release locks between chunks to yield to live ingestion, run `PRAGMA incremental_vacuum(500)`
    /// per `events.db` chunk, and preserve all `daily_*_rollups` and `person_event_first_seen`
    /// permanently.
    pub fn prune_expired_events(
        &self,
        now: DateTime<Utc>,
        batch_size: usize,
    ) -> Result<PruneStats, StorageError> {
        let effective_batch_size = batch_size.clamp(1, 100_000);
        let now_ms = now.timestamp_millis();

        // Outermost lock (Level 0 in lock DAG): serializes concurrent pruners so they cannot
        // conflict over `phase1_protection` or delete each other's Phase 2 sentinel row `hwm_id`.
        let _prune_guard = self.lock_prune();

        // Atomic pre-Phase-1 ingestion-order fence (~20 us; Level-1 events_writer -> Level-2 core_writer).
        let (max_event_id, sentinel_meta, project_cutoffs) = {
            let events_guard = self.lock_events_writer()?;
            let mut core_guard = self.lock_core_writer()?;

            // O(1) rightmost PK seek on `events.db.events`.
            let max_event_id: Option<i64> =
                events_guard
                    .conn
                    .query_row("SELECT MAX(id) FROM events", [], |r| r.get(0))?;

            let sentinel_meta: Option<(ProjectId, i64, i64)> = match max_event_id {
                Some(hwm_id) => events_guard
                    .conn
                    .query_row(
                        "SELECT project_id, event_name_id, ts_ms
                         FROM events
                         WHERE id = ?1",
                        [hwm_id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()?,
                None => None,
            };

            let project_cutoffs: HashMap<ProjectId, i64> = {
                let mut stmt = core_guard
                    .conn
                    .prepare("SELECT id, retention_days FROM projects")?;
                let map = stmt
                    .query_map([], |r| {
                        let pid: ProjectId = r.get(0)?;
                        let retention_days: i64 = r.get(1)?;
                        let cutoff_ms = now_ms
                            .saturating_sub(retention_days.max(1).saturating_mul(MILLIS_PER_DAY));
                        Ok((pid, cutoff_ms))
                    })?
                    .collect::<Result<HashMap<_, _>, _>>()?;
                map
            };

            // Infallible arming strictly after all fallible queries succeed.
            if !project_cutoffs.is_empty() {
                core_guard.phase1_protection = Some(Phase1ExposureProtection {
                    cutoffs: project_cutoffs.clone(),
                    protected: HashMap::new(),
                });
            }

            (max_event_id, sentinel_meta, project_cutoffs)
        };

        // Immediately construct the RAII drop guard so `phase1_protection` is ALWAYS cleared to
        // `None` even if target discovery or Phase 1 returns an error or panics.
        let phase1_guard =
            (!project_cutoffs.is_empty()).then_some(Phase1ProtectionGuard { storage: self });

        let sentinel_target: Option<(ProjectId, i64)> = match (max_event_id, sentinel_meta) {
            (Some(_), Some((s_pid, s_eid, s_ts_ms))) => match project_cutoffs.get(&s_pid) {
                Some(&s_cutoff) if s_ts_ms < s_cutoff => Some((s_pid, s_eid)),
                _ => None,
            },
            _ => None,
        };

        // Discover Phase 1 `fee_targets` (via zero-SCAN PK loose-index-scan) and Phase 2
        // `event_targets` on a read-only snapshot with ZERO writer locks held.
        let (fee_targets, event_targets) = if project_cutoffs.is_empty() {
            (Vec::new(), Vec::new())
        } else {
            self.with_reader_snapshot(|conn| {
                let mut fee_targets: Vec<(String, ProjectId, i64)> = Vec::new();
                let mut next_flag_stmt = conn.prepare_cached(
                    "SELECT feature_flag_key
                     FROM flag_exposure_events NOT INDEXED
                     WHERE feature_flag_key > ?1
                     ORDER BY feature_flag_key ASC
                     LIMIT 1",
                )?;
                let mut next_proj_stmt = conn.prepare_cached(
                    "SELECT project_id
                     FROM flag_exposure_events NOT INDEXED
                     WHERE feature_flag_key = ?1 AND project_id > ?2
                     ORDER BY project_id ASC
                     LIMIT 1",
                )?;
                let mut has_exp_stmt = conn.prepare_cached(
                    "SELECT 1
                     FROM flag_exposure_events NOT INDEXED
                     WHERE feature_flag_key = ?1 AND project_id = ?2 AND ts_ms < ?3
                     LIMIT 1",
                )?;

                let mut prev_flag = String::new();
                while let Some(flag_key) = next_flag_stmt
                    .query_row([prev_flag.as_str()], |r| r.get::<_, String>(0))
                    .optional()?
                {
                    let mut prev_pid = i64::MIN;
                    while let Some(pid) = next_proj_stmt
                        .query_row(params![flag_key.as_str(), prev_pid], |r| {
                            r.get::<_, ProjectId>(0)
                        })
                        .optional()?
                    {
                        if let Some(&cutoff_ms) = project_cutoffs.get(&pid) {
                            if has_exp_stmt
                                .query_row(params![flag_key.as_str(), pid, cutoff_ms], |r| {
                                    r.get::<_, i64>(0)
                                })
                                .optional()?
                                .is_some()
                            {
                                fee_targets.push((flag_key.clone(), pid, cutoff_ms));
                            }
                        }
                        if pid == i64::MAX {
                            break;
                        }
                        prev_pid = pid;
                    }
                    prev_flag = flag_key;
                }

                // Build Phase 2 targets from `event_names` using the frozen pre-fence `project_cutoffs`.
                let mut event_targets: Vec<(ProjectId, i64, i64)> = Vec::new();
                if max_event_id.is_some() {
                    let mut stmt = conn.prepare("SELECT project_id, id FROM event_names")?;
                    let mut rows = stmt.query([])?;
                    while let Some(r) = rows.next()? {
                        let pid: ProjectId = r.get(0)?;
                        let eid: i64 = r.get(1)?;
                        if let Some(&cutoff_ms) = project_cutoffs.get(&pid) {
                            event_targets.push((pid, eid, cutoff_ms));
                        }
                    }
                    event_targets.sort_unstable_by_key(|&(pid, eid, _)| (pid, eid));
                }

                // If the sentinel row `id == max_event_id` itself is expired, move its
                // `(project_id, event_name_id)` target strictly LAST so row `max_event_id` stays
                // physically present in `events` across every other target and every preceding
                // chunk, then is deleted atomically in the final chunk of Phase 2.
                if let Some((s_pid, s_eid)) = sentinel_target {
                    if let Some(pos) = event_targets
                        .iter()
                        .position(|&(pid, eid, _)| pid == s_pid && eid == s_eid)
                    {
                        let last_target = event_targets.remove(pos);
                        event_targets.push(last_target);
                    }
                }

                Ok((fee_targets, event_targets))
            })?
        };

        // Phase 1: Keyset-paginated pruning of pre-fence expired `flag_exposure_events` in bounded
        // chunks BEFORE touching `events.db`, skipping any post-fence PK in `phase1_protection`.
        let mut flag_exposures_deleted: u64 = 0;
        for (flag_key, project_id, cutoff_ms) in fee_targets {
            let target_key = (flag_key.clone(), project_id);
            let mut cursor: Option<(i64, i64, Vec<u8>)> = None;

            loop {
                // Acquire core_writer ONLY for a single bounded chunk, then drop to yield!
                let (deleted, fetched_len, next_cursor) = {
                    let mut core_guard = self.lock_core_writer()?;
                    let core_state = &mut *core_guard;
                    let tx = core_state
                        .conn
                        .transaction_with_behavior(TransactionBehavior::Immediate)?;

                    let fetched: Vec<(i64, i64, Vec<u8>)> = match &cursor {
                        None => {
                            let mut sel = tx.prepare_cached(
                                "SELECT ts_ms, seq, uuid
                                 FROM flag_exposure_events NOT INDEXED
                                 WHERE feature_flag_key = ?1 AND project_id = ?2 AND ts_ms < ?3
                                 ORDER BY ts_ms DESC, seq DESC, uuid DESC
                                 LIMIT ?4",
                            )?;
                            let rows = sel
                                .query_map(
                                    params![
                                        flag_key.as_str(),
                                        project_id,
                                        cutoff_ms,
                                        effective_batch_size as i64
                                    ],
                                    |r| {
                                        Ok((
                                            r.get::<_, i64>(0)?,
                                            r.get::<_, i64>(1)?,
                                            r.get::<_, Vec<u8>>(2)?,
                                        ))
                                    },
                                )?
                                .collect::<Result<Vec<_>, _>>()?;
                            rows
                        }
                        Some((last_ts, last_seq, last_uuid)) => {
                            // `last_ts < cutoff_ms` holds inductively from chunk 1, so
                            // `(ts_ms, seq, uuid) < (last_ts, last_seq, last_uuid)` strictly implies
                            // `ts_ms <= last_ts < cutoff_ms` while giving SQLite a single PK seek bound.
                            let mut sel = tx.prepare_cached(
                                "SELECT ts_ms, seq, uuid
                                 FROM flag_exposure_events NOT INDEXED
                                 WHERE feature_flag_key = ?1 AND project_id = ?2
                                   AND (ts_ms, seq, uuid) < (?3, ?4, ?5)
                                 ORDER BY ts_ms DESC, seq DESC, uuid DESC
                                 LIMIT ?6",
                            )?;
                            let rows = sel
                                .query_map(
                                    params![
                                        flag_key.as_str(),
                                        project_id,
                                        *last_ts,
                                        *last_seq,
                                        last_uuid.as_slice(),
                                        effective_batch_size as i64
                                    ],
                                    |r| {
                                        Ok((
                                            r.get::<_, i64>(0)?,
                                            r.get::<_, i64>(1)?,
                                            r.get::<_, Vec<u8>>(2)?,
                                        ))
                                    },
                                )?
                                .collect::<Result<Vec<_>, _>>()?;
                            rows
                        }
                    };

                    // Advance cursor to the last fetched PK BEFORE filtering protected rows so
                    // Phase 1 guarantees monotonic forward progress with zero spinning.
                    let fetched_len = fetched.len();
                    let next_cursor = fetched.last().cloned();

                    let protected_set = core_state
                        .phase1_protection
                        .as_ref()
                        .and_then(|p| p.protected.get(&target_key));

                    let mut chunk_deleted = 0u64;
                    if fetched_len > 0 {
                        let mut del = tx.prepare_cached(
                            "DELETE FROM flag_exposure_events
                             WHERE feature_flag_key = ?1 AND project_id = ?2
                               AND ts_ms = ?3 AND seq = ?4 AND uuid = ?5",
                        )?;
                        for (ts_ms, seq, uuid) in &fetched {
                            let is_protected = protected_set.is_some_and(|set| {
                                <[u8; 16]>::try_from(uuid.as_slice())
                                    .map(|arr| set.contains(&(*ts_ms, *seq, arr)))
                                    .unwrap_or(false)
                            });
                            if is_protected {
                                continue;
                            }
                            chunk_deleted += del.execute(params![
                                flag_key.as_str(),
                                project_id,
                                ts_ms,
                                seq,
                                uuid.as_slice(),
                            ])? as u64;
                        }
                    }
                    tx.commit()?;
                    (chunk_deleted, fetched_len, next_cursor)
                };

                flag_exposures_deleted += deleted;
                if fetched_len < effective_batch_size {
                    break;
                }
                cursor = next_cursor;
            }
        }

        // Explicitly disarm Phase 1 protection strictly BEFORE Phase 2 starts.
        drop(phase1_guard);

        // Phase 2: Delete expired raw events + dedup entries from `events.db` in bounded chunks,
        // strictly bounded by pre-Phase-1 `hwm_id` (`id < hwm_id` during the loop + atomic
        // sentinel deletion in the last target's final chunk when expired).
        let mut stats = PruneStats::default();

        if let Some(hwm_id) = max_event_id {
            for (project_id, event_name_id, cutoff_ms) in event_targets {
                let is_sentinel_target = sentinel_target == Some((project_id, event_name_id));
                let mut sentinel_handled = !is_sentinel_target;

                loop {
                    // Acquire events_writer ONLY for a single bounded chunk, then drop to yield to live ingest!
                    let (ev_del, dedup_del, batch_len, done_target) = {
                        let mut guard = self.lock_events_writer()?;
                        let tx = guard
                            .conn
                            .transaction_with_behavior(TransactionBehavior::Immediate)?;

                        let mut victims: Vec<(i64, Vec<u8>)> = {
                            let mut sel = tx.prepare_cached(
                                "SELECT id, uuid
                                 FROM events INDEXED BY idx_events_proj_type_ts
                                 WHERE project_id = ?1 AND event_name_id = ?2 AND ts_ms < ?3 AND id < ?4
                                 ORDER BY ts_ms ASC
                                 LIMIT ?5",
                            )?;
                            let rows = sel
                                .query_map(
                                    params![
                                        project_id,
                                        event_name_id,
                                        cutoff_ms,
                                        hwm_id,
                                        effective_batch_size as i64
                                    ],
                                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)),
                                )?
                                .collect::<Result<Vec<_>, _>>()?;
                            rows
                        };

                        let exhausted_below_hwm = victims.len() < effective_batch_size;

                        // All expired rows `< hwm_id` across all targets are now drained and this
                        // final chunk has capacity for 1 more row (`<= effective_batch_size`):
                        // fold the expired sentinel row `id == hwm_id` atomically into this chunk.
                        if exhausted_below_hwm && !sentinel_handled {
                            sentinel_handled = true;
                            if let Some(sentinel_row) = tx
                                .prepare_cached(
                                    "SELECT id, uuid
                                     FROM events
                                     WHERE id = ?1 AND project_id = ?2 AND event_name_id = ?3 AND ts_ms < ?4",
                                )?
                                .query_row(
                                    params![hwm_id, project_id, event_name_id, cutoff_ms],
                                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)),
                                )
                                .optional()?
                            {
                                victims.push(sentinel_row);
                            }
                        }

                        let count = victims.len();
                        if count == 0 {
                            tx.commit()?;
                            (0u64, 0u64, 0usize, true)
                        } else {
                            let mut ev_deleted = 0u64;
                            let mut dedup_deleted = 0u64;
                            {
                                let mut del_ev =
                                    tx.prepare_cached("DELETE FROM events WHERE id = ?1")?;
                                let mut del_dedup = tx.prepare_cached(
                                    "DELETE FROM event_dedup WHERE project_id = ?1 AND uuid = ?2",
                                )?;
                                for (id, uuid) in &victims {
                                    ev_deleted += del_ev.execute([id])? as u64;
                                    dedup_deleted += del_dedup
                                        .execute(params![project_id, uuid.as_slice()])?
                                        as u64;
                                }
                            }
                            tx.commit()?;

                            // Reclaim freed pages incrementally without locking DB for full VACUUM.
                            // PRAGMA incremental_vacuum(N) returns one row per freed page; we MUST
                            // drain all rows so up to N pages (not strictly 1 page) are reclaimed.
                            {
                                let mut vac_stmt = guard.conn.prepare(&format!(
                                    "PRAGMA incremental_vacuum({INCREMENTAL_VACUUM_PAGES})"
                                ))?;
                                let mut rows = vac_stmt.query([])?;
                                while rows.next()?.is_some() {}
                            }

                            (ev_deleted, dedup_deleted, count, exhausted_below_hwm)
                        }
                    };

                    if batch_len == 0 {
                        break;
                    }
                    stats.events_deleted += ev_del;
                    stats.dedup_deleted += dedup_del;
                    stats.batches_executed += 1;

                    if done_target {
                        break;
                    }
                }
            }
        }

        // Phase 3: Prune expired admin sessions in core.db (with `events_writer` released).
        let sessions_deleted: u64 = self.with_core_writer(|conn| {
            let deleted = conn.execute(
                "DELETE FROM admin_sessions WHERE expires_at_ms <= ?1",
                [now_ms],
            )?;
            Ok(deleted as u64)
        })?;
        stats.sessions_deleted = sessions_deleted;

        tracing::debug!(
            events_deleted = stats.events_deleted,
            dedup_deleted = stats.dedup_deleted,
            batches = stats.batches_executed,
            flag_exposures_deleted,
            sessions_deleted = stats.sessions_deleted,
            "completed retention prune cycle"
        );

        Ok(stats)
    }
}
