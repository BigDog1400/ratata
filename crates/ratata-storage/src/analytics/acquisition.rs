//! Product Analytics Acquisition (`GET /api/admin/projects/{pid}/analytics/acquisition`).
//!
//! Executes a single range scan over permanent `daily_acquisition_rollups` in `core.db` (`< 5 ms`).

use crate::analytics::DateRange;
use crate::error::StorageError;
use crate::pool::Storage;
use ratata_core::ProjectId;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Dimension filter for `query_acquisition`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcquisitionDimension {
    #[default]
    All,
    UtmSource,
    UtmMedium,
    UtmCampaign,
    ReferringDomain,
    LandingPath,
}

/// Query parameters for `query_acquisition`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AcquisitionQuery {
    pub range: DateRange,
    #[serde(default)]
    pub dimension: AcquisitionDimension,
    pub limit: Option<usize>,
}

/// Single ranked acquisition row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcquisitionRow {
    #[serde(default)]
    pub key: String,
    pub value: String,
    pub events: u64,
    pub new_persons: u64,
    pub share_pct: f64,
}

/// Acquisition response payload across UTM, referrer, and landing page dimensions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcquisitionResponse {
    pub from: String,
    pub to: String,
    pub utm_sources: Vec<AcquisitionRow>,
    pub utm_mediums: Vec<AcquisitionRow>,
    pub utm_campaigns: Vec<AcquisitionRow>,
    pub referrers: Vec<AcquisitionRow>,
    pub landing_pages: Vec<AcquisitionRow>,
}

impl Storage {
    /// Aggregates UTM parameters, referring domains, and landing paths from `daily_acquisition_rollups`.
    pub fn query_acquisition(
        &self,
        project_id: ProjectId,
        query: &AcquisitionQuery,
    ) -> Result<AcquisitionResponse, StorageError> {
        let from_day = query.range.from_day_str();
        let to_day = query.range.to_day_str();
        let limit = query.limit.unwrap_or(25).clamp(1, 100);

        self.with_reader_snapshot(|conn| {
            let mut stmt = conn.prepare_cached(
                "SELECT utm_source, utm_medium, utm_campaign, referring_domain, landing_path,
                        event_count, new_person_count
                 FROM daily_acquisition_rollups
                 WHERE project_id = ?1 AND day BETWEEN ?2 AND ?3",
            )?;

            let mut sources: HashMap<String, (u64, u64)> = HashMap::new();
            let mut mediums: HashMap<String, (u64, u64)> = HashMap::new();
            let mut campaigns: HashMap<String, (u64, u64)> = HashMap::new();
            let mut referrers: HashMap<String, (u64, u64)> = HashMap::new();
            let mut landings: HashMap<String, (u64, u64)> = HashMap::new();
            let mut total_events = 0u64;

            let mut rows = stmt.query(params![project_id, from_day.as_str(), to_day.as_str()])?;
            while let Some(r) = rows.next()? {
                let utm_source: String = r.get(0)?;
                let utm_medium: String = r.get(1)?;
                let utm_campaign: String = r.get(2)?;
                let ref_domain: String = r.get(3)?;
                let landing_path: String = r.get(4)?;
                let ev_cnt = r.get::<_, i64>(5)?.max(0) as u64;
                let new_p_cnt = r.get::<_, i64>(6)?.max(0) as u64;
                total_events += ev_cnt;

                if matches!(
                    query.dimension,
                    AcquisitionDimension::All | AcquisitionDimension::UtmSource
                ) {
                    let key = if utm_source.is_empty() {
                        "(none)".to_owned()
                    } else {
                        utm_source
                    };
                    add_counts(&mut sources, key, ev_cnt, new_p_cnt);
                }
                if matches!(
                    query.dimension,
                    AcquisitionDimension::All | AcquisitionDimension::UtmMedium
                ) {
                    let key = if utm_medium.is_empty() {
                        "(none)".to_owned()
                    } else {
                        utm_medium
                    };
                    add_counts(&mut mediums, key, ev_cnt, new_p_cnt);
                }
                if matches!(
                    query.dimension,
                    AcquisitionDimension::All | AcquisitionDimension::UtmCampaign
                ) {
                    let key = if utm_campaign.is_empty() {
                        "(none)".to_owned()
                    } else {
                        utm_campaign
                    };
                    add_counts(&mut campaigns, key, ev_cnt, new_p_cnt);
                }
                if matches!(
                    query.dimension,
                    AcquisitionDimension::All | AcquisitionDimension::ReferringDomain
                ) {
                    let key = if ref_domain.is_empty() {
                        "(direct)".to_owned()
                    } else {
                        ref_domain
                    };
                    add_counts(&mut referrers, key, ev_cnt, new_p_cnt);
                }
                if matches!(
                    query.dimension,
                    AcquisitionDimension::All | AcquisitionDimension::LandingPath
                ) {
                    let key = if landing_path.is_empty() {
                        "(unknown)".to_owned()
                    } else {
                        landing_path
                    };
                    add_counts(&mut landings, key, ev_cnt, new_p_cnt);
                }
            }

            Ok(AcquisitionResponse {
                from: from_day,
                to: to_day,
                utm_sources: finalize_dimension(sources, total_events, limit),
                utm_mediums: finalize_dimension(mediums, total_events, limit),
                utm_campaigns: finalize_dimension(campaigns, total_events, limit),
                referrers: finalize_dimension(referrers, total_events, limit),
                landing_pages: finalize_dimension(landings, total_events, limit),
            })
        })
    }
}

fn add_counts(map: &mut HashMap<String, (u64, u64)>, key: String, events: u64, new_persons: u64) {
    let entry = map.entry(key).or_insert((0, 0));
    entry.0 += events;
    entry.1 += new_persons;
}

fn finalize_dimension(
    map: HashMap<String, (u64, u64)>,
    total_events: u64,
    limit: usize,
) -> Vec<AcquisitionRow> {
    let mut rows: Vec<AcquisitionRow> = map
        .into_iter()
        .map(|(value, (events, new_persons))| {
            let share_pct = if total_events == 0 {
                0.0
            } else {
                (events as f64 / total_events as f64) * 100.0
            };
            AcquisitionRow {
                key: value.clone(),
                value,
                events,
                new_persons,
                share_pct,
            }
        })
        .collect();

    rows.sort_by(|a, b| {
        b.new_persons
            .cmp(&a.new_persons)
            .then_with(|| b.events.cmp(&a.events))
            .then_with(|| a.value.cmp(&b.value))
    });
    rows.truncate(limit);
    rows
}
