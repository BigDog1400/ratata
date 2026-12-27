//! Product Analytics Overview (`GET /api/admin/projects/{pid}/analytics/overview`).
//!
//! Executes 100% against pre-aggregated `core.db` rollup tables (`daily_event_rollups`,
//! `daily_person_rollups`, `persons`, `groups`) in `< 5–35 ms`.

use crate::analytics::{
    bitmap_blob_count_ones, bitmap_chunk_and_bit, day_str_from_epoch, or_bitmap_blob_into,
    DateRange, BITMAP_CHUNK_WORDS,
};
use crate::error::StorageError;
use crate::pool::Storage;
use ratata_core::ProjectId;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// Query parameters for `query_overview`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OverviewQuery {
    pub range: DateRange,
    pub top_events_limit: Option<usize>,
}

/// Single daily active users point in `dau_series`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DauPoint {
    pub date: String,
    pub count: u64,
}

/// Single top-event row in `top_events`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopEventRow {
    pub event: String,
    pub count: u64,
}

/// Overview dashboard response payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OverviewResponse {
    pub from: String,
    pub to: String,
    pub total_events: u64,
    pub total_persons: u64,
    pub total_groups: u64,
    #[serde(default)]
    pub active_sessions: u64,
    pub dau: u64,
    pub wau: u64,
    pub mau: u64,
    pub dau_series: Vec<DauPoint>,
    pub top_events: Vec<TopEventRow>,
}

impl Storage {
    /// Computes project overview metrics strictly from `core.db` pre-aggregated rollups.
    pub fn query_overview(
        &self,
        project_id: ProjectId,
        query: &OverviewQuery,
    ) -> Result<OverviewResponse, StorageError> {
        let from_day = query.range.from_day_str();
        let to_day = query.range.to_day_str();
        let from_epoch = query.range.from_day_epoch();
        let to_epoch = query.range.to_day_epoch();
        let top_limit = query.top_events_limit.unwrap_or(10).clamp(1, 50) as i64;

        self.with_reader_snapshot(|conn| {
            let total_events: i64 = conn.query_row(
                "SELECT COALESCE(SUM(event_count), 0)
                 FROM daily_event_rollups
                 WHERE project_id = ?1 AND day BETWEEN ?2 AND ?3",
                params![project_id, from_day.as_str(), to_day.as_str()],
                |r| r.get(0),
            )?;

            let top_events: Vec<TopEventRow> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT en.name, SUM(r.event_count) AS cnt
                     FROM daily_event_rollups r
                     JOIN event_names en ON en.id = r.event_name_id
                     WHERE r.project_id = ?1 AND r.day BETWEEN ?2 AND ?3
                     GROUP BY r.event_name_id
                     ORDER BY cnt DESC, en.name ASC
                     LIMIT ?4",
                )?;
                let rows = stmt
                    .query_map(
                        params![project_id, from_day.as_str(), to_day.as_str(), top_limit],
                        |r| {
                            let cnt: i64 = r.get(1)?;
                            Ok(TopEventRow {
                                event: r.get(0)?,
                                count: cnt.max(0) as u64,
                            })
                        },
                    )?
                    .collect::<Result<Vec<_>, _>>()?;
                rows
            };

            // Compute exact DAU, WAU, MAU, and `dau_series` from compact 16,384-person
            // `daily_person_bitmaps` chunks (~930 rows / ~1.9 MiB for 30 days @ 500k persons),
            // transparently falling back to `daily_person_rollups NOT INDEXED` for any day marked
            // dirty by external/raw SQL writes to `daily_person_rollups`.
            let wau_from = to_epoch.saturating_sub(6);
            let mau_from = to_epoch.saturating_sub(29);
            let series_len = if from_epoch <= to_epoch {
                (to_epoch - from_epoch + 1) as usize
            } else {
                0
            };
            let mut dau_counts = vec![0u64; series_len];
            let scan_from = if from_epoch <= to_epoch {
                from_epoch.min(mau_from)
            } else {
                mau_from
            };

            let dirty_days: HashSet<i64> = {
                let mut stmt = conn.prepare_cached(
                    "SELECT day_epoch
                     FROM daily_person_bitmap_dirty
                     WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                )?;
                let rows = stmt
                    .query_map(params![project_id, scan_from, to_epoch], |r| r.get(0))?
                    .collect::<Result<HashSet<i64>, _>>()?;
                rows
            };

            let mut dau: u64 = 0;
            let mut wau_chunks: HashMap<i64, Box<[u64; BITMAP_CHUNK_WORDS]>> = HashMap::new();
            let mut mau_chunks: HashMap<i64, Box<[u64; BITMAP_CHUNK_WORDS]>> = HashMap::new();

            {
                let mut stmt = conn.prepare_cached(
                    "SELECT day_epoch, chunk_id, bitmap
                     FROM daily_person_bitmaps
                     WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                )?;
                let mut rows = stmt.query(params![project_id, scan_from, to_epoch])?;
                while let Some(r) = rows.next()? {
                    let day_ep: i64 = r.get(0)?;
                    if dirty_days.contains(&day_ep) {
                        continue;
                    }
                    let chunk_id: i64 = r.get(1)?;
                    let blob = r.get_ref(2)?.as_bytes().map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(
                            2,
                            rusqlite::types::Type::Blob,
                            Box::new(e),
                        )
                    })?;
                    let cnt = bitmap_blob_count_ones(blob);
                    if day_ep == to_epoch {
                        dau += cnt;
                    }
                    if from_epoch <= to_epoch && day_ep >= from_epoch && day_ep <= to_epoch {
                        dau_counts[(day_ep - from_epoch) as usize] += cnt;
                    }
                    if day_ep >= mau_from {
                        let mau_words = mau_chunks
                            .entry(chunk_id)
                            .or_insert_with(|| Box::new([0u64; BITMAP_CHUNK_WORDS]));
                        or_bitmap_blob_into(blob, mau_words);
                        if day_ep >= wau_from {
                            let wau_words = wau_chunks
                                .entry(chunk_id)
                                .or_insert_with(|| Box::new([0u64; BITMAP_CHUNK_WORDS]));
                            or_bitmap_blob_into(blob, wau_words);
                        }
                    }
                }
            }

            if !dirty_days.is_empty() {
                let mut pre_mau_cnt_stmt = conn.prepare_cached(
                    "SELECT COUNT(*)
                     FROM daily_person_rollups NOT INDEXED
                     WHERE project_id = ?1 AND day_epoch = ?2",
                )?;
                let mut mau_rows_stmt = conn.prepare_cached(
                    "SELECT person_id
                     FROM daily_person_rollups NOT INDEXED
                     WHERE project_id = ?1 AND day_epoch = ?2",
                )?;

                for &day_ep in &dirty_days {
                    if day_ep < mau_from {
                        if from_epoch <= to_epoch && day_ep >= from_epoch && day_ep <= to_epoch {
                            let cnt: i64 = pre_mau_cnt_stmt
                                .query_row(params![project_id, day_ep], |r| r.get(0))?;
                            dau_counts[(day_ep - from_epoch) as usize] = cnt.max(0) as u64;
                        }
                        continue;
                    }
                    let mut rows = mau_rows_stmt.query(params![project_id, day_ep])?;
                    while let Some(r) = rows.next()? {
                        let pid: i64 = r.get(0)?;
                        if day_ep == to_epoch {
                            dau += 1;
                        }
                        if from_epoch <= to_epoch && day_ep >= from_epoch && day_ep <= to_epoch {
                            dau_counts[(day_ep - from_epoch) as usize] += 1;
                        }
                        let (chunk_id, bit_idx) = bitmap_chunk_and_bit(pid);
                        let w = bit_idx >> 6;
                        let mask = 1u64 << (bit_idx & 63);
                        mau_chunks
                            .entry(chunk_id)
                            .or_insert_with(|| Box::new([0u64; BITMAP_CHUNK_WORDS]))[w] |= mask;
                        if day_ep >= wau_from {
                            wau_chunks
                                .entry(chunk_id)
                                .or_insert_with(|| Box::new([0u64; BITMAP_CHUNK_WORDS]))[w] |= mask;
                        }
                    }
                }
            }

            let wau: u64 = wau_chunks
                .values()
                .map(|words| words.iter().map(|w| u64::from(w.count_ones())).sum::<u64>())
                .sum();
            let mau: u64 = mau_chunks
                .values()
                .map(|words| words.iter().map(|w| u64::from(w.count_ones())).sum::<u64>())
                .sum();

            let mut dau_series = Vec::with_capacity(series_len);
            for (idx, count) in dau_counts.into_iter().enumerate() {
                dau_series.push(DauPoint {
                    date: day_str_from_epoch(from_epoch + idx as i64),
                    count,
                });
            }

            let total_persons: i64 = conn.query_row(
                "SELECT COUNT(*) FROM persons WHERE project_id = ?1",
                [project_id],
                |r| r.get(0),
            )?;

            let total_groups: i64 = conn.query_row(
                "SELECT COUNT(*) FROM groups WHERE project_id = ?1",
                [project_id],
                |r| r.get(0),
            )?;

            let active_sessions: i64 = conn.query_row(
                "SELECT COUNT(DISTINCT session_id)
                 FROM daily_session_rollups
                 WHERE project_id = ?1 AND day_epoch BETWEEN ?2 AND ?3",
                params![project_id, from_epoch, to_epoch],
                |r| r.get(0),
            )?;

            Ok(OverviewResponse {
                from: from_day,
                to: to_day,
                total_events: total_events.max(0) as u64,
                total_persons: total_persons.max(0) as u64,
                total_groups: total_groups.max(0) as u64,
                active_sessions: active_sessions.max(0) as u64,
                dau,
                wau,
                mau,
                dau_series,
                top_events,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pool::StorageConfig;
    use crate::CreateProjectInput;
    use chrono::{Duration, Utc};
    use ratata_core::{IngestBatch, IngestEvent, PropertyMap};
    use serde_json::json;
    use tempfile::TempDir;
    use uuid::Uuid;

    #[test]
    fn overview_counts_distinct_active_sessions_across_date_range() {
        let dir = TempDir::new().expect("tempdir");
        let storage = Storage::open(StorageConfig::new(dir.path())).expect("open storage");
        let now = Utc::now();
        let proj = storage
            .create_project(
                &CreateProjectInput {
                    name: "Overview Sessions".to_owned(),
                    slug: None,
                    timezone: None,
                    retention_days: None,
                    replay_ttl_days: None,
                },
                now,
            )
            .expect("create project");

        let s1 = Uuid::now_v7().to_string();
        let s2 = Uuid::now_v7().to_string();
        let s_old = Uuid::now_v7().to_string();
        let make_ev =
            |event: &str, distinct_id: &str, ts: chrono::DateTime<Utc>, seq: u64, sid: &str| {
                let mut m = PropertyMap::new();
                m.insert("$session_id".to_owned(), json!(sid));
                IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: event.to_owned(),
                    distinct_id: distinct_id.to_owned(),
                    timestamp: Some(ts.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(seq),
                    properties: m,
                    set: None,
                    set_once: None,
                }
            };

        let old_ts = now - Duration::days(10);
        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![
                        make_ev("$pageview", "u1", now - Duration::seconds(60), 1, &s1),
                        make_ev("click", "u1", now - Duration::seconds(30), 2, &s1),
                        make_ev("$pageview", "u2", now - Duration::seconds(20), 3, &s2),
                        make_ev("$pageview", "u3", old_ts, 4, &s_old),
                    ],
                },
                now,
            )
            .expect("ingest batch");

        // Last 3 days: sees s1 and s2 (2 distinct sessions), excludes s_old (10d ago)
        let recent_range = DateRange::new(
            (now - Duration::days(3)).timestamp_millis(),
            now.timestamp_millis(),
        )
        .expect("recent range");
        let recent = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range: recent_range,
                    top_events_limit: None,
                },
            )
            .expect("query recent overview");
        assert_eq!(recent.active_sessions, 2);

        // Last 30 days: sees all 3 distinct sessions
        let wide_range = DateRange::new(
            (now - Duration::days(30)).timestamp_millis(),
            now.timestamp_millis(),
        )
        .expect("wide range");
        let wide = storage
            .query_overview(
                proj.id,
                &OverviewQuery {
                    range: wide_range,
                    top_events_limit: None,
                },
            )
            .expect("query wide overview");
        assert_eq!(wide.active_sessions, 3);
    }
}
