//! A/B Experiments CRUD and statistical result evaluation backed by `$feature_flag_called`
//! exposure deduplication, causal goal attribution, and `ratata_core::stats`.

use crate::analytics::DenseSlotMap;
use crate::codec::PropsCodec;
use crate::error::StorageError;
use crate::pool::{PersonMergeResolver, Storage};
use chrono::{DateTime, Utc};
use ratata_core::models::{DEFAULT_EXPERIMENT_ALPHA, DEFAULT_MIN_SAMPLE_SIZE};
use ratata_core::{
    analyze_continuous_experiment, analyze_conversion_experiment, check_srm,
    ContinuousExperimentResult, ContinuousVariantInput, ConversionExperimentResult,
    ConversionVariantInput, Experiment, ExperimentId, ExperimentMetricType, ExperimentStatus,
    ExperimentVariantSpec, FlagFilters, PersonId, ProjectId, StatsConfig,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Aggregation mode for continuous experiments.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExperimentContinuousAggregation {
    /// Intent-to-treat (ITT): sum of numeric goal metric per exposed user (`0.0` if no goal event).
    #[default]
    SumPerUser,
    /// Conditional mean per exposed user who fired at least one numeric goal event.
    /// SRM is ALWAYS still evaluated on observed exposure counts against expected weights!
    AvgPerUser,
}

/// Optional runtime overrides for `GET /api/admin/projects/{pid}/experiments/{eid}/results`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ExperimentResultsQuery {
    pub start_at: Option<DateTime<Utc>>,
    pub end_at: Option<DateTime<Utc>>,
    pub alpha: Option<f64>,
    pub min_sample_size: Option<u64>,
    #[serde(default)]
    pub aggregation: ExperimentContinuousAggregation,
}

/// Input parameters for creating an experiment.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateExperimentInput {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub feature_flag_key: String,
    #[serde(default)]
    pub metric_type: ExperimentMetricType,
    pub goal_event: String,
    #[serde(default)]
    pub goal_property: Option<String>,
    #[serde(default = "default_control_variant")]
    pub control_variant: String,
    #[serde(default)]
    pub variants: Vec<ExperimentVariantSpec>,
    #[serde(default)]
    pub status: ExperimentStatus,
    #[serde(default = "default_alpha")]
    pub alpha: f64,
    #[serde(default = "default_min_sample_size")]
    pub min_sample_size: u64,
    #[serde(default)]
    pub start_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub end_at: Option<DateTime<Utc>>,
}

fn default_control_variant() -> String {
    "control".to_owned()
}
fn default_alpha() -> f64 {
    DEFAULT_EXPERIMENT_ALPHA
}
fn default_min_sample_size() -> u64 {
    DEFAULT_MIN_SAMPLE_SIZE
}

/// Partial update parameters for patching an experiment.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateExperimentInput {
    pub name: Option<String>,
    pub description: Option<Option<String>>,
    pub metric_type: Option<ExperimentMetricType>,
    pub goal_event: Option<String>,
    pub goal_property: Option<Option<String>>,
    pub control_variant: Option<String>,
    pub variants: Option<Vec<ExperimentVariantSpec>>,
    pub status: Option<ExperimentStatus>,
    pub alpha: Option<f64>,
    pub min_sample_size: Option<u64>,
    pub start_at: Option<Option<DateTime<Utc>>>,
    pub end_at: Option<Option<DateTime<Utc>>>,
}

/// Untagged statistical payload flattened into [`ExperimentResultsResponse`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ExperimentStatsPayload {
    Conversion(ConversionExperimentResult),
    Continuous(ContinuousExperimentResult),
}

/// Full JSON response contract for `GET /api/admin/projects/{pid}/experiments/{eid}/results`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExperimentResultsResponse {
    pub experiment_id: ExperimentId,
    pub name: String,
    pub feature_flag_key: String,
    pub metric_type: ExperimentMetricType,
    pub status: ExperimentStatus,
    pub goal_event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_property: Option<String>,
    pub total_exposures: u64,
    pub multiple_variant_exposures: u64,
    #[serde(flatten)]
    pub stats: ExperimentStatsPayload,
}

const FLAG_CROSSOVER: u8 = 0x01;
const FLAG_CONVERTED: u8 = 0x02;

#[derive(Clone, Copy)]
struct CompactConversionExposure {
    first_ts_ms: i64,
    variant_idx: u32,
    flags: u8,
}

impl CompactConversionExposure {
    #[inline]
    fn is_crossover(self) -> bool {
        (self.flags & FLAG_CROSSOVER) != 0
    }

    #[inline]
    fn is_converted(self) -> bool {
        (self.flags & FLAG_CONVERTED) != 0
    }
}

#[derive(Clone, Copy)]
struct CompactContinuousExposure {
    first_ts_ms: i64,
    sum: f64,
    goal_count: u64,
    variant_idx: u32,
    crossover: bool,
}

enum CompactExposureStore {
    Conversion(Vec<CompactConversionExposure>),
    Continuous(Vec<CompactContinuousExposure>),
}

impl Storage {
    /// Lists all experiments for `project_id`, ordered by `created_at_ms DESC, id DESC`.
    pub fn list_experiments(&self, project_id: ProjectId) -> Result<Vec<Experiment>, StorageError> {
        self.with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, project_id, name, description, feature_flag_key, metric_type,
                        goal_event, goal_property, control_variant, variants_json,
                        status, alpha, min_sample_size, start_at_ms, end_at_ms
                 FROM experiments
                 WHERE project_id = ?1
                 ORDER BY created_at_ms DESC, id DESC",
            )?;
            let rows = stmt
                .query_map([project_id], map_experiment_row)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
    }

    /// Retrieves a single experiment scoped to `project_id`.
    pub fn get_experiment(
        &self,
        project_id: ProjectId,
        experiment_id: ExperimentId,
    ) -> Result<Option<Experiment>, StorageError> {
        self.with_reader(|conn| {
            let row = conn
                .query_row(
                    "SELECT id, project_id, name, description, feature_flag_key, metric_type,
                            goal_event, goal_property, control_variant, variants_json,
                            status, alpha, min_sample_size, start_at_ms, end_at_ms
                     FROM experiments
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, experiment_id],
                    map_experiment_row,
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Creates a new A/B experiment, auto-deriving variants from the linked multivariate flag if omitted.
    pub fn create_experiment(
        &self,
        project_id: ProjectId,
        input: &CreateExperimentInput,
        now: DateTime<Utc>,
    ) -> Result<Experiment, StorageError> {
        let name = input.name.trim();
        let flag_key = input.feature_flag_key.trim();
        let goal_event = input.goal_event.trim();
        let control_variant = input.control_variant.trim();
        if name.is_empty() || flag_key.is_empty() || goal_event.is_empty() {
            return Err(StorageError::InvalidInput(
                "experiment name, feature_flag_key, and goal_event must be non-empty".to_owned(),
            ));
        }
        validate_alpha(input.alpha)?;

        let mut variants = input.variants.clone();
        if variants.is_empty() {
            variants = self.derive_variants_from_flag(project_id, flag_key)?;
        }
        validate_variants(&variants, control_variant)?;

        let start_at = if input.status == ExperimentStatus::Running && input.start_at.is_none() {
            Some(now)
        } else {
            input.start_at
        }
        .map(|d| ms_to_dt(d.timestamp_millis()));
        let end_at = if input.status == ExperimentStatus::Completed && input.end_at.is_none() {
            Some(now)
        } else {
            input.end_at
        }
        .map(|d| ms_to_dt(d.timestamp_millis()));

        let variants_json = serde_json::to_string(&variants)?;
        let now_ms = now.timestamp_millis();

        self.with_core_writer(|conn| {
            let id: ExperimentId = conn
                .query_row(
                    "INSERT INTO experiments (
                         project_id, name, description, feature_flag_key, metric_type,
                         goal_event, goal_property, control_variant, variants_json,
                         status, alpha, min_sample_size, start_at_ms, end_at_ms,
                         created_at_ms, updated_at_ms
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15)
                     RETURNING id",
                    params![
                        project_id,
                        name,
                        input.description.as_deref(),
                        flag_key,
                        metric_type_str(input.metric_type),
                        goal_event,
                        input.goal_property.as_deref(),
                        control_variant,
                        variants_json.as_str(),
                        status_str(input.status),
                        input.alpha,
                        input.min_sample_size as i64,
                        start_at.map(|d| d.timestamp_millis()),
                        end_at.map(|d| d.timestamp_millis()),
                        now_ms,
                    ],
                    |r| r.get(0),
                )
                .map_err(|e| {
                    StorageError::from_sqlite_fk_or_conflict(
                        e,
                        "experiment conflict",
                        format!("project {project_id} not found"),
                    )
                })?;

            Ok(Experiment {
                id,
                project_id,
                name: name.to_owned(),
                description: input.description.clone(),
                feature_flag_key: flag_key.to_owned(),
                metric_type: input.metric_type,
                goal_event: goal_event.to_owned(),
                goal_property: input.goal_property.clone(),
                control_variant: control_variant.to_owned(),
                variants,
                status: input.status,
                alpha: input.alpha,
                min_sample_size: input.min_sample_size,
                start_at,
                end_at,
            })
        })
    }

    /// Partially updates an existing experiment.
    pub fn update_experiment(
        &self,
        project_id: ProjectId,
        experiment_id: ExperimentId,
        input: &UpdateExperimentInput,
        now: DateTime<Utc>,
    ) -> Result<Experiment, StorageError> {
        let now_ms = now.timestamp_millis();
        self.with_core_writer(|conn| {
            let mut exp = conn
                .query_row(
                    "SELECT id, project_id, name, description, feature_flag_key, metric_type,
                            goal_event, goal_property, control_variant, variants_json,
                            status, alpha, min_sample_size, start_at_ms, end_at_ms
                     FROM experiments
                     WHERE project_id = ?1 AND id = ?2",
                    params![project_id, experiment_id],
                    map_experiment_row,
                )
                .optional()?
                .ok_or_else(|| {
                    StorageError::NotFound(format!("experiment {experiment_id} not found"))
                })?;

            if let Some(ref name) = input.name {
                if name.trim().is_empty() {
                    return Err(StorageError::InvalidInput(
                        "experiment name must not be empty".to_owned(),
                    ));
                }
                exp.name = name.trim().to_owned();
            }
            if let Some(ref desc) = input.description {
                exp.description = desc.clone();
            }
            if let Some(mt) = input.metric_type {
                exp.metric_type = mt;
            }
            if let Some(ref ge) = input.goal_event {
                if ge.trim().is_empty() {
                    return Err(StorageError::InvalidInput(
                        "goal_event must not be empty".to_owned(),
                    ));
                }
                exp.goal_event = ge.trim().to_owned();
            }
            if let Some(ref gp) = input.goal_property {
                exp.goal_property = gp.clone();
            }
            if let Some(ref cv) = input.control_variant {
                exp.control_variant = cv.trim().to_owned();
            }
            if let Some(ref vars) = input.variants {
                exp.variants = vars.clone();
            }
            if let Some(status) = input.status {
                exp.status = status;
                if status == ExperimentStatus::Running && exp.start_at.is_none() {
                    exp.start_at = Some(ms_to_dt(now_ms));
                }
                if status == ExperimentStatus::Completed && exp.end_at.is_none() {
                    exp.end_at = Some(ms_to_dt(now_ms));
                }
            }
            if let Some(alpha) = input.alpha {
                validate_alpha(alpha)?;
                exp.alpha = alpha;
            }
            if let Some(min_n) = input.min_sample_size {
                exp.min_sample_size = min_n;
            }
            if let Some(start_at) = input.start_at {
                exp.start_at = start_at.map(|d| ms_to_dt(d.timestamp_millis()));
            }
            if let Some(end_at) = input.end_at {
                exp.end_at = end_at.map(|d| ms_to_dt(d.timestamp_millis()));
            }

            validate_variants(&exp.variants, &exp.control_variant)?;
            let variants_json = serde_json::to_string(&exp.variants)?;

            conn.execute(
                "UPDATE experiments
                 SET name = ?1, description = ?2, metric_type = ?3, goal_event = ?4,
                     goal_property = ?5, control_variant = ?6, variants_json = ?7,
                     status = ?8, alpha = ?9, min_sample_size = ?10,
                     start_at_ms = ?11, end_at_ms = ?12, updated_at_ms = ?13
                 WHERE project_id = ?14 AND id = ?15",
                params![
                    exp.name.as_str(),
                    exp.description.as_deref(),
                    metric_type_str(exp.metric_type),
                    exp.goal_event.as_str(),
                    exp.goal_property.as_deref(),
                    exp.control_variant.as_str(),
                    variants_json.as_str(),
                    status_str(exp.status),
                    exp.alpha,
                    exp.min_sample_size as i64,
                    exp.start_at.map(|d| d.timestamp_millis()),
                    exp.end_at.map(|d| d.timestamp_millis()),
                    now_ms,
                    project_id,
                    experiment_id,
                ],
            )?;

            Ok(exp)
        })
    }

    /// Deletes an experiment scoped to `project_id`. Returns `true` if deleted.
    pub fn delete_experiment(
        &self,
        project_id: ProjectId,
        experiment_id: ExperimentId,
    ) -> Result<bool, StorageError> {
        self.with_core_writer(|conn| {
            let deleted = conn.execute(
                "DELETE FROM experiments WHERE project_id = ?1 AND id = ?2",
                params![project_id, experiment_id],
            )?;
            Ok(deleted > 0)
        })
    }

    /// Computes statistical A/B experiment results with:
    /// - `$feature_flag_called` first-exposure-wins deduplication (by `EventOrderKey(ts_ms, seq, uuid)`)
    /// - `multiple_variant_exposures` crossover diagnostics
    /// - Causal goal attribution (`goal_ts_ms >= first_exposure_ts_ms`)
    /// - Both `Conversion` and `Continuous` (`sum_per_user` & `avg_per_user`)
    /// - Zero-exposure variant seeding & mandatory exposure-split SRM check (even in `avg_per_user`!)
    pub fn compute_experiment_results(
        &self,
        project_id: ProjectId,
        experiment_id: ExperimentId,
        query: &ExperimentResultsQuery,
        _now: DateTime<Utc>,
    ) -> Result<ExperimentResultsResponse, StorageError> {
        let (exp, variant_specs, stats_config, store, total_exposures, multiple_variant_exposures) =
            self.with_cross_db_reader_snapshot(|conn| {
                let exp = conn
                    .query_row(
                        "SELECT id, project_id, name, description, feature_flag_key, metric_type,
                            goal_event, goal_property, control_variant, variants_json,
                            status, alpha, min_sample_size, start_at_ms, end_at_ms
                     FROM experiments
                     WHERE project_id = ?1 AND id = ?2",
                        params![project_id, experiment_id],
                        map_experiment_row,
                    )
                    .optional()?
                    .ok_or_else(|| {
                        StorageError::NotFound(format!("experiment {experiment_id} not found"))
                    })?;

                let variant_specs = if !exp.variants.is_empty() {
                    exp.variants.clone()
                } else {
                    derive_variants_from_flag_conn(conn, project_id, &exp.feature_flag_key)?
                };
                validate_variants(&variant_specs, &exp.control_variant)?;

                let alpha = query.alpha.unwrap_or(exp.alpha);
                validate_alpha(alpha)?;
                let min_sample_size = query.min_sample_size.unwrap_or(exp.min_sample_size);
                let stats_config = StatsConfig {
                    alpha,
                    min_sample_size,
                    srm_alpha: 0.001,
                };

                let start_ms = query
                    .start_at
                    .or(exp.start_at)
                    .map(|d| d.timestamp_millis())
                    .unwrap_or(i64::MIN);
                let end_ms = query
                    .end_at
                    .or(exp.end_at)
                    .map(|d| d.timestamp_millis())
                    .unwrap_or(i64::MAX);

                let variant_index: HashMap<&str, u32> = variant_specs
                    .iter()
                    .enumerate()
                    .map(|(idx, v)| (v.key.as_str(), idx as u32))
                    .collect();

                let mut merge_resolver = PersonMergeResolver::new(conn, project_id)?;
                let mut slots = DenseSlotMap::default();
                let mut min_exp_ts = i64::MAX;

                // 1. Scan `core.db.flag_exposure_events NOT INDEXED` strictly in PK `EventOrderKey`
                //    order `(ts_ms ASC, seq ASC, uuid ASC)` — zero Zstd, zero JSON, zero temp B-tree,
                //    and first valid-variant row per person strictly wins!
                let mut store = match exp.metric_type {
                    ExperimentMetricType::Conversion => {
                        CompactExposureStore::Conversion(Vec::new())
                    }
                    ExperimentMetricType::Continuous => {
                        CompactExposureStore::Continuous(Vec::new())
                    }
                };

                {
                    let mut stmt = conn.prepare_cached(
                        "SELECT person_id, ts_ms, variant
                     FROM flag_exposure_events NOT INDEXED
                     WHERE feature_flag_key = ?1 AND project_id = ?2
                       AND ts_ms >= ?3 AND ts_ms <= ?4
                     ORDER BY ts_ms ASC, seq ASC, uuid ASC",
                    )?;
                    let mut rows = stmt.query(params![
                        exp.feature_flag_key.as_str(),
                        project_id,
                        start_ms,
                        end_ms
                    ])?;
                    while let Some(r) = rows.next()? {
                        let Ok(response_key) = r.get_ref(2)?.as_str() else {
                            continue;
                        };
                        let Some(&v_idx) = variant_index.get(response_key) else {
                            continue;
                        };
                        let raw_person_id: PersonId = r.get(0)?;
                        let ts_ms: i64 = r.get(1)?;
                        let person_id = merge_resolver.resolve(conn, raw_person_id)?;

                        match &mut store {
                            CompactExposureStore::Conversion(entries) => {
                                if let Some(slot) = slots.get(person_id) {
                                    let ep = &mut entries[slot];
                                    if v_idx != ep.variant_idx {
                                        ep.flags |= FLAG_CROSSOVER;
                                    }
                                } else {
                                    let slot = entries.len() as u32;
                                    slots.insert(person_id, slot);
                                    entries.push(CompactConversionExposure {
                                        first_ts_ms: ts_ms,
                                        variant_idx: v_idx,
                                        flags: 0,
                                    });
                                    min_exp_ts = min_exp_ts.min(ts_ms);
                                }
                            }
                            CompactExposureStore::Continuous(entries) => {
                                if let Some(slot) = slots.get(person_id) {
                                    let ep = &mut entries[slot];
                                    if v_idx != ep.variant_idx {
                                        ep.crossover = true;
                                    }
                                } else {
                                    let slot = entries.len() as u32;
                                    slots.insert(person_id, slot);
                                    entries.push(CompactContinuousExposure {
                                        first_ts_ms: ts_ms,
                                        sum: 0.0,
                                        goal_count: 0,
                                        variant_idx: v_idx,
                                        crossover: false,
                                    });
                                    min_exp_ts = min_exp_ts.min(ts_ms);
                                }
                            }
                        }
                    }
                }

                let total_exposures = match &store {
                    CompactExposureStore::Conversion(v) => v.len() as u64,
                    CompactExposureStore::Continuous(v) => v.len() as u64,
                };

                // 2. Scan goal_event causally (`goal_ts_ms >= first_exposure_ts_ms`)
                if total_exposures > 0 {
                    let goal_eid: Option<i64> = conn
                        .query_row(
                            "SELECT id FROM event_names WHERE project_id = ?1 AND name = ?2",
                            params![project_id, exp.goal_event.as_str()],
                            |r| r.get(0),
                        )
                        .optional()?;

                    if let Some(geid) = goal_eid {
                        match &mut store {
                            CompactExposureStore::Conversion(entries) => {
                                // Pure covering-index scan: zero main table lookup, zero Zstd decompression!
                                let mut stmt = conn.prepare_cached(
                                    "SELECT person_id, ts_ms
                                 FROM events_db.events
                                 WHERE project_id = ?1 AND event_name_id = ?2
                                   AND ts_ms >= ?3 AND ts_ms <= ?4",
                                )?;
                                let mut rows =
                                    stmt.query(params![project_id, geid, min_exp_ts, end_ms])?;
                                while let Some(r) = rows.next()? {
                                    let raw_person_id: PersonId = r.get(0)?;
                                    let person_id = merge_resolver.resolve(conn, raw_person_id)?;
                                    let Some(slot) = slots.get(person_id) else {
                                        continue;
                                    };
                                    let goal_ts_ms: i64 = r.get(1)?;
                                    let ep = &mut entries[slot];
                                    if goal_ts_ms >= ep.first_ts_ms {
                                        ep.flags |= FLAG_CONVERTED;
                                    }
                                }
                            }
                            CompactExposureStore::Continuous(entries) => {
                                let goal_prop = exp
                                    .goal_property
                                    .as_deref()
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty());

                                if let Some(prop_key) = goal_prop {
                                    let mut codec = PropsCodec::new()?;
                                    let mut stmt = conn.prepare_cached(
                                        "SELECT person_id, ts_ms, props_zstd
                                     FROM events_db.events
                                     WHERE project_id = ?1 AND event_name_id = ?2
                                       AND ts_ms >= ?3 AND ts_ms <= ?4",
                                    )?;
                                    let mut rows =
                                        stmt.query(params![project_id, geid, min_exp_ts, end_ms])?;
                                    while let Some(r) = rows.next()? {
                                        let raw_person_id: PersonId = r.get(0)?;
                                        let person_id =
                                            merge_resolver.resolve(conn, raw_person_id)?;
                                        let Some(slot) = slots.get(person_id) else {
                                            continue;
                                        };
                                        let goal_ts_ms: i64 = r.get(1)?;
                                        let ep = &mut entries[slot];
                                        if goal_ts_ms < ep.first_ts_ms {
                                            continue;
                                        }
                                        let Ok(props_blob) = r.get_ref(2)?.as_blob() else {
                                            continue;
                                        };
                                        let Ok(props) = codec.decompress_to_map(props_blob) else {
                                            continue;
                                        };
                                        if let Some(val) =
                                            props.get(prop_key).and_then(extract_finite_f64)
                                        {
                                            ep.sum += val;
                                            ep.goal_count += 1;
                                        }
                                    }
                                } else {
                                    // Pure covering scan when measuring goal event count per user
                                    let mut stmt = conn.prepare_cached(
                                        "SELECT person_id, ts_ms
                                     FROM events_db.events
                                     WHERE project_id = ?1 AND event_name_id = ?2
                                       AND ts_ms >= ?3 AND ts_ms <= ?4",
                                    )?;
                                    let mut rows =
                                        stmt.query(params![project_id, geid, min_exp_ts, end_ms])?;
                                    while let Some(r) = rows.next()? {
                                        let raw_person_id: PersonId = r.get(0)?;
                                        let person_id =
                                            merge_resolver.resolve(conn, raw_person_id)?;
                                        let Some(slot) = slots.get(person_id) else {
                                            continue;
                                        };
                                        let goal_ts_ms: i64 = r.get(1)?;
                                        let ep = &mut entries[slot];
                                        if goal_ts_ms >= ep.first_ts_ms {
                                            ep.sum += 1.0;
                                            ep.goal_count += 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                let crossovers = match &store {
                    CompactExposureStore::Conversion(v) => {
                        v.iter().filter(|e| e.is_crossover()).count() as u64
                    }
                    CompactExposureStore::Continuous(v) => {
                        v.iter().filter(|e| e.crossover).count() as u64
                    }
                };
                Ok((
                    exp,
                    variant_specs,
                    stats_config,
                    store,
                    total_exposures,
                    crossovers,
                ))
            })?;

        let n_variants = variant_specs.len();
        let mut exposure_counts = vec![0u64; n_variants];
        let expected_weights: Vec<f64> = variant_specs.iter().map(|v| v.weight).collect();

        let stats_payload = match store {
            CompactExposureStore::Conversion(entries) => {
                let mut conversion_counts = vec![0u64; n_variants];
                for ep in &entries {
                    let v_idx = ep.variant_idx as usize;
                    exposure_counts[v_idx] += 1;
                    if ep.is_converted() {
                        conversion_counts[v_idx] += 1;
                    }
                }
                let inputs: Vec<ConversionVariantInput> = variant_specs
                    .iter()
                    .enumerate()
                    .map(|(idx, spec)| ConversionVariantInput {
                        key: spec.key.clone(),
                        exposures: exposure_counts[idx],
                        conversions: conversion_counts[idx],
                        expected_weight: spec.weight,
                    })
                    .collect();
                let res =
                    analyze_conversion_experiment(&exp.control_variant, &inputs, &stats_config)?;
                ExperimentStatsPayload::Conversion(res)
            }
            CompactExposureStore::Continuous(entries) => {
                let mut samples_per_variant: Vec<Vec<f64>> = vec![Vec::new(); n_variants];
                for ep in &entries {
                    let v_idx = ep.variant_idx as usize;
                    exposure_counts[v_idx] += 1;
                    match query.aggregation {
                        ExperimentContinuousAggregation::SumPerUser => {
                            samples_per_variant[v_idx].push(ep.sum);
                        }
                        ExperimentContinuousAggregation::AvgPerUser => {
                            if ep.goal_count > 0 {
                                samples_per_variant[v_idx].push(ep.sum / (ep.goal_count as f64));
                            }
                        }
                    }
                }
                let inputs: Vec<ContinuousVariantInput> = variant_specs
                    .iter()
                    .enumerate()
                    .map(|(idx, spec)| {
                        ContinuousVariantInput::from_samples(
                            &spec.key,
                            &samples_per_variant[idx],
                            spec.weight,
                        )
                    })
                    .collect();
                let mut res =
                    analyze_continuous_experiment(&exp.control_variant, &inputs, &stats_config)?;
                // Always evaluate SRM against observed exposure counts (critical for AvgPerUser mode!).
                res.srm = check_srm(&exposure_counts, &expected_weights, stats_config.srm_alpha);
                ExperimentStatsPayload::Continuous(res)
            }
        };

        Ok(ExperimentResultsResponse {
            experiment_id: exp.id,
            name: exp.name,
            feature_flag_key: exp.feature_flag_key,
            metric_type: exp.metric_type,
            status: exp.status,
            goal_event: exp.goal_event,
            goal_property: exp.goal_property,
            total_exposures,
            multiple_variant_exposures,
            stats: stats_payload,
        })
    }

    fn derive_variants_from_flag(
        &self,
        project_id: ProjectId,
        flag_key: &str,
    ) -> Result<Vec<ExperimentVariantSpec>, StorageError> {
        self.with_reader(|conn| derive_variants_from_flag_conn(conn, project_id, flag_key))
    }
}

fn derive_variants_from_flag_conn(
    conn: &Connection,
    project_id: ProjectId,
    flag_key: &str,
) -> Result<Vec<ExperimentVariantSpec>, StorageError> {
    let filters_json: Option<String> = conn
        .query_row(
            "SELECT filters_json FROM feature_flags
             WHERE project_id = ?1 AND key = ?2 AND deleted = 0",
            params![project_id, flag_key],
            |r| r.get(0),
        )
        .optional()?;
    let Some(json) = filters_json else {
        return Ok(Vec::new());
    };
    let filters: FlagFilters = serde_json::from_str(&json).unwrap_or_default();
    let Some(mv) = filters.multivariate else {
        return Ok(Vec::new());
    };
    Ok(mv
        .variants
        .into_iter()
        .map(|v| ExperimentVariantSpec {
            key: v.key,
            weight: v.rollout_percentage,
        })
        .collect())
}

fn validate_alpha(alpha: f64) -> Result<(), StorageError> {
    if !alpha.is_finite() || alpha <= 0.0 || alpha >= 1.0 {
        return Err(StorageError::InvalidInput(
            "alpha must be finite in (0, 1)".to_owned(),
        ));
    }
    Ok(())
}

fn validate_variants(
    variants: &[ExperimentVariantSpec],
    control_variant: &str,
) -> Result<(), StorageError> {
    if variants.is_empty() {
        return Err(StorageError::InvalidInput(
            "experiment must define at least one variant (or link to a multivariate flag)"
                .to_owned(),
        ));
    }
    let mut seen = HashSet::new();
    let mut has_positive_weight = false;
    let mut has_control = false;
    for v in variants {
        if v.key.trim().is_empty() {
            return Err(StorageError::InvalidInput(
                "variant key must not be empty".to_owned(),
            ));
        }
        if !seen.insert(v.key.as_str()) {
            return Err(StorageError::InvalidInput(format!(
                "duplicate experiment variant key '{}'",
                v.key
            )));
        }
        if !v.weight.is_finite() || v.weight < 0.0 {
            return Err(StorageError::InvalidInput(
                "variant weight must be finite and >= 0".to_owned(),
            ));
        }
        if v.weight > 0.0 {
            has_positive_weight = true;
        }
        if v.key == control_variant {
            has_control = true;
        }
    }
    if !has_positive_weight {
        return Err(StorageError::InvalidInput(
            "at least one variant must have positive weight".to_owned(),
        ));
    }
    if !has_control {
        return Err(StorageError::InvalidInput(format!(
            "control_variant '{control_variant}' must be present in variants"
        )));
    }
    Ok(())
}

fn extract_finite_f64(v: &Value) -> Option<f64> {
    let f = match v {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) => s.trim().parse::<f64>().ok()?,
        _ => return None,
    };
    f.is_finite().then_some(f)
}

fn metric_type_str(mt: ExperimentMetricType) -> &'static str {
    match mt {
        ExperimentMetricType::Conversion => "conversion",
        ExperimentMetricType::Continuous => "continuous",
    }
}

fn status_str(st: ExperimentStatus) -> &'static str {
    match st {
        ExperimentStatus::Draft => "draft",
        ExperimentStatus::Running => "running",
        ExperimentStatus::Paused => "paused",
        ExperimentStatus::Completed => "completed",
    }
}

fn ms_to_dt(ms: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(ms).unwrap_or(DateTime::UNIX_EPOCH)
}

fn map_experiment_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Experiment> {
    let mt_str: String = r.get(5)?;
    let metric_type = match mt_str.as_str() {
        "continuous" => ExperimentMetricType::Continuous,
        _ => ExperimentMetricType::Conversion,
    };
    let variants_json: String = r.get(9)?;
    let variants: Vec<ExperimentVariantSpec> =
        serde_json::from_str(&variants_json).unwrap_or_default();
    let status_s: String = r.get(10)?;
    let status = match status_s.as_str() {
        "running" => ExperimentStatus::Running,
        "paused" => ExperimentStatus::Paused,
        "completed" => ExperimentStatus::Completed,
        _ => ExperimentStatus::Draft,
    };
    let min_n: i64 = r.get(12)?;
    let start_ms: Option<i64> = r.get(13)?;
    let end_ms: Option<i64> = r.get(14)?;

    Ok(Experiment {
        id: r.get(0)?,
        project_id: r.get(1)?,
        name: r.get(2)?,
        description: r.get(3)?,
        feature_flag_key: r.get(4)?,
        metric_type,
        goal_event: r.get(6)?,
        goal_property: r.get(7)?,
        control_variant: r.get(8)?,
        variants,
        status,
        alpha: r.get(11)?,
        min_sample_size: min_n.max(0) as u64,
        start_at: start_ms.map(ms_to_dt),
        end_at: end_ms.map(ms_to_dt),
    })
}
