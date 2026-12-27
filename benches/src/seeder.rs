//! Benchmark 1: Real 90-day saturation seeder (`12,000,000` events, `500,000` persons,
//! `5,000` B2B groups, `15` event names, `2` feature flags, `1` running A/B experiment,
//! `1` cohort, Project 1 + `rat_pk_*` + `rat_sk_*` + initial admin user).
//!
//! Uses 100% genuine production `ratata-storage` paths (`Storage::open`, `PropsCodec` with
//! `RATATA_PROPS_DICT_V1`, `event_dedup`, both covering indexes on `events`, and permanent
//! `daily_*_rollups`) via a 3-thread parallel compression pipeline feeding `50,000`-row
//! chronological transactions over `std::sync::mpsc::sync_channel(2)`.

use crate::report::SeedReport;
use anyhow::{bail, Context, Result};
use argon2::{Algorithm, Argon2, Params, PasswordHasher, Version};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use ratata_core::{
    flag_hash, CohortId, ExperimentId, ExperimentMetricType, ExperimentStatus,
    ExperimentVariantSpec, FlagCondition, FlagFilters, GroupId, MultivariateConfig,
    MultivariateVariant, PersonId, ProjectId, PropertyFilter, PropertyFilterType, PropertyOperator,
};
use ratata_storage::{
    generate_api_key, AcquisitionDimensions, ApiKeyType, CohortDefinition, CohortLogic, CohortRule,
    CreateApiKeyInput, CreateCohortInput, CreateExperimentInput, CreateFlagInput,
    CreateProjectInput, DbFileSizes, PrecompressedEventRow, PropsCodec, SeedGroupRow,
    SeedPersonRow, Storage, StorageConfig,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Instant;

/// Number of UTC days spanned by the 90-day saturation seed (`4M events/mo × 3 mo`).
pub const SEED_DAYS: usize = 90;
/// Number of events committed per SQLite transaction during bulk seeding.
pub const SEED_TX_BATCH_SIZE: usize = 50_000;
/// Run `PRAGMA wal_checkpoint(PASSIVE)` every N committed events (`1,000,000`).
pub const PASSIVE_CHECKPOINT_INTERVAL_EVENTS: u64 = 1_000_000;
/// Number of parallel Zstd `PropsCodec` worker threads.
pub const COMPRESSION_WORKER_THREADS: usize = 3;
/// Bounded in-flight chunk channel capacity between compression pipeline and SQLite writer.
pub const WRITER_CHANNEL_BOUND: usize = 2;
/// Metadata filename stored inside `<data_dir>` (permissions `0600` on Unix).
pub const BENCH_META_FILENAME: &str = "bench_meta.json";
/// Default benchmark admin email.
pub const BENCH_ADMIN_EMAIL: &str = "bench@ratata.local";
/// Default benchmark admin password.
pub const BENCH_ADMIN_PASSWORD: &str = "bench-password-12345";

const MILLIS_PER_DAY: i64 = 86_400_000;
const EXPERIMENT_WINDOW_DAYS: i64 = 14;
const SAMPLE_DISTINCT_IDS_COUNT: usize = 256;

/// Canonical 15 PostHog-style event names and their per-mille weights (sum = `1,000`).
pub const EVENT_SPECS: [(&str, u64); 15] = [
    ("$pageview", 450),            // 0: 45.0%
    ("button_clicked", 150),       // 1: 15.0%
    ("$screen", 120),              // 2: 12.0%
    ("$feature_flag_called", 100), // 3: 10.0%
    ("signup_started", 60),        // 4:  6.0% (funnel step 1)
    ("signup_completed", 40),      // 5:  4.0% (funnel step 2)
    ("onboarding_completed", 25),  // 6:  2.5% (funnel step 3)
    ("purchase_completed", 15),    // 7:  1.5% (funnel step 4 + A/B goal)
    ("feature_used", 12),          // 8:  1.2%
    ("search_performed", 7),       // 9:  0.7%
    ("file_exported", 6),          // 10: 0.6%
    ("settings_updated", 5),       // 11: 0.5%
    ("invite_sent", 4),            // 12: 0.4%
    ("api_key_created", 3),        // 13: 0.3%
    ("billing_viewed", 3),         // 14: 0.3%
];

const KIND_PAGEVIEW: u8 = 0;
const KIND_BUTTON_CLICKED: u8 = 1;
const KIND_SCREEN: u8 = 2;
const KIND_FLAG_CALLED: u8 = 3;
const KIND_SIGNUP_STARTED: u8 = 4;
const KIND_SIGNUP_COMPLETED: u8 = 5;
const KIND_ONBOARDING_COMPLETED: u8 = 6;
const KIND_PURCHASE_COMPLETED: u8 = 7;

const FLAG_IS_NEW_PERSON: u8 = 0x01;
const FLAG_VARIANT_A: u8 = 0x02;

/// Configuration for running Benchmark 1 (90-day saturation seeder).
#[derive(Debug, Clone)]
pub struct SeedConfig {
    pub data_dir: PathBuf,
    pub target_events: u64,
    pub target_persons: u64,
    pub target_groups: u64,
    /// Anchor "now" timestamp in UTC ms (defaults to `Utc::now().timestamp_millis()`).
    pub seed_now_ms: i64,
}

impl SeedConfig {
    pub fn new(
        data_dir: impl Into<PathBuf>,
        target_events: u64,
        target_persons: u64,
        target_groups: u64,
    ) -> Self {
        Self {
            data_dir: data_dir.into(),
            target_events,
            target_persons,
            target_groups,
            seed_now_ms: Utc::now().timestamp_millis(),
        }
    }

    /// Overrides the anchor "now" timestamp (UTC milliseconds) for deterministic runs/tests.
    pub fn with_seed_now_ms(mut self, seed_now_ms: i64) -> Self {
        self.seed_now_ms = seed_now_ms;
        self
    }
}

/// Non-DB metadata persisted to `<data_dir>/bench_meta.json` (`0600`) so `ratata-bench burst`
/// can execute cleanly against a previously seeded directory across invocations.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchMetadata {
    pub project_id: ProjectId,
    pub public_key: String,
    pub secret_key: String,
    pub admin_email: String,
    pub experiment_id: ExperimentId,
    pub cohort_id: CohortId,
    pub seed_now_ms: i64,
    pub target_events: u64,
    pub target_persons: u64,
    pub target_groups: u64,
    pub sample_distinct_ids: Vec<String>,
    pub db_sizes: DbFileSizes,
}

impl BenchMetadata {
    pub fn path_in(data_dir: &Path) -> PathBuf {
        data_dir.join(BENCH_META_FILENAME)
    }

    /// Saves metadata atomically with owner-only `0600` permissions on Unix.
    pub fn save_to_dir(&self, data_dir: &Path) -> Result<PathBuf> {
        let path = Self::path_in(data_dir);
        let json =
            serde_json::to_string_pretty(self).context("failed to serialize bench_meta.json")?;
        write_restricted_file(&path, json.as_bytes())?;
        Ok(path)
    }

    /// Loads `<data_dir>/bench_meta.json`.
    pub fn load_from_dir(data_dir: &Path) -> Result<Self> {
        let path = Self::path_in(data_dir);
        let raw = std::fs::read_to_string(&path).with_context(|| {
            format!(
                "failed to read benchmark metadata at {} (run `ratata-bench seed` first)",
                path.display()
            )
        })?;
        serde_json::from_str(&raw).with_context(|| format!("invalid JSON in {}", path.display()))
    }
}

/// Output of [`run_seed`]: both the verified [`SeedReport`] and the persisted [`BenchMetadata`].
#[derive(Debug, Clone)]
pub struct SeedOutcome {
    pub report: SeedReport,
    pub metadata: BenchMetadata,
}

#[derive(Debug, Clone, Copy)]
struct EventPlan {
    ts_ms: i64,
    person_idx: u32,
    event_kind: u8,
    flags: u8,
    variant_seed: u16,
}

struct WorkerSliceJob {
    base_global_idx: u64,
    plans: Vec<EventPlan>,
}

struct SharedSeedContext {
    project_id: ProjectId,
    event_name_ids: [i64; 15],
    person_ids: Vec<PersonId>,
    group_ids: Vec<GroupId>,
}

/// Constructs a genuine RFC 9562 UUIDv7 encoding `ts_ms` (48-bit BE timestamp) and a strictly
/// monotonic 62-bit `global_seq` (zero collisions across up to `2^48+` events, strictly monotonic
/// byte ordering when `(ts_ms, global_seq)` increases).
#[inline]
pub fn make_chronological_uuid_v7(ts_ms: i64, global_seq: u64) -> [u8; 16] {
    let ts = ts_ms.max(0) as u64;
    let rand_a = ((global_seq >> 50) & 0x0FFF) as u16;
    let rand_b = global_seq & 0x3FFF_FFFF_FFFF_FFFF;

    let mut b = [0u8; 16];
    b[0] = ((ts >> 40) & 0xFF) as u8;
    b[1] = ((ts >> 32) & 0xFF) as u8;
    b[2] = ((ts >> 24) & 0xFF) as u8;
    b[3] = ((ts >> 16) & 0xFF) as u8;
    b[4] = ((ts >> 8) & 0xFF) as u8;
    b[5] = (ts & 0xFF) as u8;

    // Version 7 (0111) + 12-bit rand_a
    b[6] = 0x70 | (((rand_a >> 8) & 0x0F) as u8);
    b[7] = (rand_a & 0xFF) as u8;

    // RFC 9562 / RFC 4122 Variant (10) + 62-bit strictly monotonic global_seq
    let var_word = 0x8000_0000_0000_0000u64 | rand_b;
    b[8..16].copy_from_slice(&var_word.to_be_bytes());
    b
}

/// Executes Benchmark 1: seeds `core.db` and `events.db` using production `ratata-storage` APIs,
/// verifies exact SQLite row counts, index counts, rollups, WAL truncation, and filesystem disk
/// sizes, and writes `<data_dir>/bench_meta.json` (`0600`).
pub fn run_seed(config: &SeedConfig, cancel: &Arc<AtomicBool>) -> Result<SeedOutcome> {
    if config.target_events == 0 {
        bail!("target_events must be > 0");
    }
    if config.target_persons == 0 {
        bail!("target_persons must be > 0");
    }
    if config.target_groups == 0 {
        bail!("target_groups must be > 0");
    }
    if config.target_persons > u32::MAX as u64 {
        bail!("target_persons exceeds u32::MAX");
    }

    let started = Instant::now();
    std::fs::create_dir_all(&config.data_dir).with_context(|| {
        format!(
            "failed to create seed data directory {}",
            config.data_dir.display()
        )
    })?;

    let storage = Storage::open(StorageConfig::new(&config.data_dir))
        .context("failed to open production Ratata Storage for seeding")?;

    let seed_now = DateTime::from_timestamp_millis(config.seed_now_ms).unwrap_or_else(Utc::now);
    let seed_start_ms = config.seed_now_ms - (SEED_DAYS as i64) * MILLIS_PER_DAY;

    tracing::info!(
        data_dir = %config.data_dir.display(),
        events = config.target_events,
        persons = config.target_persons,
        groups = config.target_groups,
        "starting Benchmark 1 (90-day saturation seed)"
    );

    // 1. Project 1 + API keys (rat_pk_*, rat_sk_*) + initial admin user
    let project = storage
        .create_project(
            &CreateProjectInput {
                name: "Ratata Benchmark Project".to_owned(),
                slug: Some("ratata-bench".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            seed_now,
        )
        .context("failed to create Project 1")?;
    let project_id = project.id;

    let pk = generate_api_key(ApiKeyType::Public);
    storage
        .create_api_key(
            &CreateApiKeyInput {
                project_id: Some(project_id),
                key_type: ApiKeyType::Public,
                name: "Benchmark Public Write Key".to_owned(),
                key_prefix: pk.key_prefix.clone(),
                key_last4: pk.key_last4.clone(),
                key_hash: pk.key_hash,
            },
            seed_now,
        )
        .context("failed to create public API key")?;

    let sk = generate_api_key(ApiKeyType::Admin);
    storage
        .create_api_key(
            &CreateApiKeyInput {
                project_id: Some(project_id),
                key_type: ApiKeyType::Admin,
                name: "Benchmark Admin Secret Key".to_owned(),
                key_prefix: sk.key_prefix.clone(),
                key_last4: sk.key_last4.clone(),
                key_hash: sk.key_hash,
            },
            seed_now,
        )
        .context("failed to create admin secret key")?;

    let admin_hash = hash_bench_password(BENCH_ADMIN_PASSWORD)?;
    storage
        .create_initial_admin_user(
            BENCH_ADMIN_EMAIL,
            &admin_hash,
            Some("Bench Admin"),
            seed_now,
        )
        .context("failed to create initial benchmark admin user")?;

    // 2. Register all 15 PostHog-style event_names
    let mut event_name_ids = [0i64; 15];
    for (idx, (name, _)) in EVENT_SPECS.iter().enumerate() {
        event_name_ids[idx] = storage
            .ensure_event_name(project_id, name, seed_start_ms)
            .with_context(|| format!("failed to ensure event_name '{name}'"))?;
    }

    // 3. Seed B2B groups (`company`, group_type_index = 0)
    let group_ids = seed_all_groups(
        &storage,
        project_id,
        config.target_groups,
        seed_start_ms,
        cancel,
    )?;

    // 4. Seed persons (`10%` identified with 2 distinct_ids, `90%` anonymous with 1 distinct_id)
    let (person_ids, sample_distinct_ids, variant_a_bitset) = seed_all_persons(
        &storage,
        project_id,
        config.target_persons,
        seed_start_ms,
        cancel,
    )?;

    // 5. Create 2 feature flags (`dark-mode` 50% boolean + `checkout-exp` 50/50 multivariate)
    storage
        .create_feature_flag(
            project_id,
            &CreateFlagInput {
                key: "dark-mode".to_owned(),
                name: Some("Dark Mode Rollout".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(50.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    super_groups: Vec::new(),
                    holdout: None,
                    multivariate: None,
                    aggregation_group_type_index: None,
                    payloads: BTreeMap::new(),
                },
            },
            seed_now,
        )
        .context("failed to create 'dark-mode' feature flag")?;

    let mut checkout_payloads = BTreeMap::new();
    checkout_payloads.insert(
        "control".to_owned(),
        json!({"layout": "classic", "cta": "Pay now"}),
    );
    checkout_payloads.insert(
        "variant_a".to_owned(),
        json!({"layout": "streamlined", "cta": "Complete order"}),
    );

    storage
        .create_feature_flag(
            project_id,
            &CreateFlagInput {
                key: "checkout-exp".to_owned(),
                name: Some("Checkout Redesign 50/50 Experiment".to_owned()),
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: Vec::new(),
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    super_groups: Vec::new(),
                    holdout: None,
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: Some("Control".to_owned()),
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "variant_a".to_owned(),
                                name: Some("Variant A".to_owned()),
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    aggregation_group_type_index: None,
                    payloads: checkout_payloads,
                },
            },
            seed_now,
        )
        .context("failed to create 'checkout-exp' feature flag")?;

    // 6. Create 1 running A/B experiment on `checkout-exp` (goal: `purchase_completed`)
    let exp_start = seed_now - ChronoDuration::days(EXPERIMENT_WINDOW_DAYS);
    let experiment = storage
        .create_experiment(
            project_id,
            &CreateExperimentInput {
                name: "Checkout Redesign Conversion Test".to_owned(),
                description: Some(
                    "90-day benchmark running A/B experiment on checkout-exp".to_owned(),
                ),
                feature_flag_key: "checkout-exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase_completed".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 0.5,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 0.5,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 100,
                start_at: Some(exp_start),
                end_at: None,
            },
            seed_now,
        )
        .context("failed to create running A/B experiment")?;

    // 7. Create 1 cohort (dynamic Pro-plan users, populated cleanly in `cohort_memberships`)
    let cohort = storage
        .create_cohort(
            project_id,
            &CreateCohortInput {
                name: "Pro Plan Users".to_owned(),
                description: Some("Users on the pro subscription plan".to_owned()),
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "plan".to_owned(),
                            value: Some(json!("pro")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: Vec::new(),
            },
            seed_now,
        )
        .context("failed to create benchmark cohort")?;

    tracing::info!(
        project_id,
        persons = person_ids.len(),
        groups = group_ids.len(),
        experiment_id = experiment.id,
        cohort_id = cohort.id,
        cohort_members = cohort.member_count,
        "core metadata seeded; starting chronological 90-day event pipeline"
    );

    // 8. Chronological 90-day event generation -> 3 parallel PropsCodec threads -> sync_channel(2) -> 50k SQLite tx
    let shared_ctx = Arc::new(SharedSeedContext {
        project_id,
        event_name_ids,
        person_ids,
        group_ids,
    });
    seed_all_events_pipeline(
        &storage,
        shared_ctx,
        &variant_a_bitset,
        config.target_events,
        config.target_persons as usize,
        seed_start_ms,
        cancel,
    )?;

    if cancel.load(Ordering::Relaxed) {
        bail!("benchmark seed cancelled by signal");
    }

    // 9. Final ANALYZE + PRAGMA wal_checkpoint(TRUNCATE) so WALs are 0 B and sqlite_stat1 is fresh
    tracing::info!("running final ANALYZE and PRAGMA wal_checkpoint(TRUNCATE)");
    storage
        .checkpoint_truncate_and_analyze()
        .context("failed to run checkpoint_truncate_and_analyze")?;

    // 10. Independent post-seed SQLite & filesystem verification
    let db_sizes = storage
        .db_file_sizes()
        .context("failed to query storage db_file_sizes")?;
    let fs_verified_total_bytes = measure_fs_db_bytes(&config.data_dir)?;
    let verified = verify_seeded_sqlite(&config.data_dir)?;

    let elapsed_secs = started.elapsed().as_secs_f64().max(1e-6);
    let total_bytes = db_sizes.total_bytes;
    let seed_report = SeedReport {
        target_events: config.target_events,
        target_persons: config.target_persons,
        target_groups: config.target_groups,
        verified_events: verified.events,
        verified_event_dedup: verified.event_dedup,
        verified_persons: verified.persons,
        verified_groups: verified.groups,
        verified_events_index_count: verified.events_index_count,
        verified_daily_event_rollup_sum: verified.daily_event_rollup_sum,
        verified_daily_person_rollup_rows: verified.daily_person_rollup_rows,
        verified_daily_acquisition_rollup_rows: verified.daily_acquisition_rollup_rows,
        db_sizes,
        fs_verified_total_bytes,
        bytes_per_event_total: total_bytes as f64 / (config.target_events as f64),
        bytes_per_event_events_db: db_sizes.events_db_bytes as f64 / (config.target_events as f64),
        elapsed_secs,
        seed_events_per_sec: (config.target_events as f64) / elapsed_secs,
    };

    let metadata = BenchMetadata {
        project_id,
        public_key: pk.raw_key,
        secret_key: sk.raw_key,
        admin_email: BENCH_ADMIN_EMAIL.to_owned(),
        experiment_id: experiment.id,
        cohort_id: cohort.id,
        seed_now_ms: config.seed_now_ms,
        target_events: config.target_events,
        target_persons: config.target_persons,
        target_groups: config.target_groups,
        sample_distinct_ids,
        db_sizes,
    };
    metadata.save_to_dir(&config.data_dir)?;

    tracing::info!(
        elapsed_secs = format_args!("{elapsed_secs:.2}"),
        total_bytes,
        bytes_per_event = format_args!("{:.2}", seed_report.bytes_per_event_total),
        events = verified.events,
        dedup = verified.event_dedup,
        wal_core = db_sizes.core_wal_bytes,
        wal_events = db_sizes.events_wal_bytes,
        "Benchmark 1 seeding completed and independently verified"
    );

    Ok(SeedOutcome {
        report: seed_report,
        metadata,
    })
}

fn hash_bench_password(password: &str) -> Result<String> {
    let params = Params::new(19_456, 2, 1, None)
        .map_err(|e| anyhow::anyhow!("invalid argon2 params: {e}"))?;
    let argon2 = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let hash = argon2
        .hash_password(password.as_bytes())
        .map_err(|e| anyhow::anyhow!("argon2 hash failed: {e}"))?;
    Ok(hash.to_string())
}

fn seed_all_groups(
    storage: &Storage,
    project_id: ProjectId,
    target_groups: u64,
    seed_start_ms: i64,
    cancel: &Arc<AtomicBool>,
) -> Result<Vec<GroupId>> {
    const PLANS: [&str; 4] = ["starter", "pro", "team", "enterprise"];
    const CHUNK: usize = 5_000;
    let mut all_ids = Vec::with_capacity(target_groups as usize);
    let mut batch = Vec::with_capacity(CHUNK.min(target_groups as usize));

    for idx in 0..target_groups {
        if cancel.load(Ordering::Relaxed) {
            bail!("seed cancelled while seeding groups");
        }
        let plan = PLANS[(idx as usize) % PLANS.len()];
        let seats = 5 + ((idx * 7) % 195);
        let arr = seats
            * match plan {
                "starter" => 120,
                "pro" => 360,
                "team" => 600,
                _ => 1200,
            };
        let ts = seed_start_ms + ((idx as i64) * 1_000) % (SEED_DAYS as i64 * MILLIS_PER_DAY);
        batch.push(SeedGroupRow {
            group_key: format!("company_{idx:05}"),
            properties_json: format!(
                r#"{{"name":"Company {idx:05}","plan":"{plan}","seats":{seats},"arr":{arr}}}"#
            ),
            created_at_ms: ts,
            updated_at_ms: ts,
        });

        if batch.len() >= CHUNK {
            let (gti, ids) = storage
                .seed_groups_batch(project_id, "company", &batch)
                .context("failed to seed groups batch")?;
            if gti != 0 {
                bail!("expected company group_type_index == 0, got {gti}");
            }
            all_ids.extend(ids);
            batch.clear();
        }
    }

    if !batch.is_empty() {
        let (gti, ids) = storage
            .seed_groups_batch(project_id, "company", &batch)
            .context("failed to seed final groups batch")?;
        if gti != 0 {
            bail!("expected company group_type_index == 0, got {gti}");
        }
        all_ids.extend(ids);
    }

    Ok(all_ids)
}

fn seed_all_persons(
    storage: &Storage,
    project_id: ProjectId,
    target_persons: u64,
    seed_start_ms: i64,
    cancel: &Arc<AtomicBool>,
) -> Result<(Vec<PersonId>, Vec<String>, Vec<u8>)> {
    const PLANS: [&str; 4] = ["free", "free", "starter", "pro"];
    const COUNTRIES: [&str; 8] = ["US", "GB", "DE", "CA", "FR", "ES", "BR", "AU"];
    const BROWSERS: [&str; 5] = ["Chrome", "Safari", "Firefox", "Edge", "Mobile Safari"];
    const OSES: [&str; 5] = ["macOS", "Windows", "Linux", "iOS", "Android"];

    let n_persons = target_persons as usize;
    let mut all_ids = Vec::with_capacity(n_persons);
    let mut sample_dids = Vec::with_capacity(SAMPLE_DISTINCT_IDS_COUNT);
    let mut variant_a_bitset = vec![0u8; n_persons.div_ceil(8)];
    let sample_step = (n_persons / SAMPLE_DISTINCT_IDS_COUNT).max(1);

    let mut batch = Vec::with_capacity(SEED_TX_BATCH_SIZE.min(n_persons));

    for idx in 0..n_persons {
        if (idx & 0x3FFF) == 0 && cancel.load(Ordering::Relaxed) {
            bail!("seed cancelled while seeding persons");
        }
        let acq_day = ((idx as u64) * (SEED_DAYS as u64)) / target_persons;
        let created_at_ms =
            seed_start_ms + (acq_day as i64) * MILLIS_PER_DAY + ((idx as i64 * 17) % 43_200_000);
        let is_identified = (idx % 10) == 0;
        let anon_did = format!("anon_{idx:07}");
        let primary_did = if is_identified {
            format!("user_{idx:07}")
        } else {
            anon_did.clone()
        };

        // Precompute exact SHA-1 `checkout-exp` variant matching `POST /api/v1/flags/evaluate`.
        if flag_hash("checkout-exp", &primary_did, "variant") >= 0.5 {
            variant_a_bitset[idx >> 3] |= 1u8 << (idx & 7);
        }

        if sample_dids.len() < SAMPLE_DISTINCT_IDS_COUNT && (idx % sample_step) == 0 {
            sample_dids.push(primary_did.clone());
        }

        let distinct_ids = if is_identified {
            vec![anon_did, primary_did]
        } else {
            vec![anon_did]
        };

        let plan = if is_identified {
            PLANS[(idx / 10) % PLANS.len()]
        } else {
            "free"
        };
        let country = COUNTRIES[idx % COUNTRIES.len()];
        let browser = BROWSERS[(idx / 3) % BROWSERS.len()];
        let os = OSES[(idx / 5) % OSES.len()];
        let props_json = format!(
            r#"{{"plan":"{plan}","country":"{country}","$browser":"{browser}","$os":"{os}"}}"#
        );

        let uuid = make_chronological_uuid_v7(created_at_ms, idx as u64);
        batch.push(SeedPersonRow {
            uuid,
            is_identified,
            distinct_ids,
            properties_json: props_json,
            created_at_ms,
            updated_at_ms: created_at_ms,
        });

        if batch.len() >= SEED_TX_BATCH_SIZE {
            let ids = storage
                .seed_persons_batch(project_id, &batch)
                .context("failed to seed persons batch")?;
            all_ids.extend(ids);
            batch.clear();
        }
    }

    if !batch.is_empty() {
        let ids = storage
            .seed_persons_batch(project_id, &batch)
            .context("failed to seed final persons batch")?;
        all_ids.extend(ids);
    }

    Ok((all_ids, sample_dids, variant_a_bitset))
}

#[inline]
fn is_person_variant_a(bitset: &[u8], person_idx: usize) -> bool {
    ((bitset[person_idx >> 3] >> (person_idx & 7)) & 1) != 0
}

fn seed_all_events_pipeline(
    storage: &Storage,
    ctx: Arc<SharedSeedContext>,
    variant_a_bitset: &[u8],
    target_events: u64,
    n_persons: usize,
    seed_start_ms: i64,
    cancel: &Arc<AtomicBool>,
) -> Result<()> {
    // Spawn dedicated SQLite writer thread receiving 50k-row chunks over bounded `sync_channel(2)`.
    let (writer_tx, writer_rx) =
        mpsc::sync_channel::<Vec<PrecompressedEventRow>>(WRITER_CHANNEL_BOUND);
    let writer_storage = storage.clone();
    let writer_cancel = Arc::clone(cancel);

    let writer_handle = thread::Builder::new()
        .name("ratata-seed-writer".to_owned())
        .spawn(move || -> Result<u64> {
            let mut total_inserted: u64 = 0;
            let mut next_checkpoint: u64 = PASSIVE_CHECKPOINT_INTERVAL_EVENTS;
            let mut chunks_committed: u64 = 0;

            while let Ok(chunk) = writer_rx.recv() {
                if writer_cancel.load(Ordering::Relaxed) {
                    bail!("seed writer cancelled");
                }
                let inserted = writer_storage
                    .seed_precompressed_events_batch(&chunk)
                    .context("seed_precompressed_events_batch failed")?;
                total_inserted += inserted as u64;
                chunks_committed += 1;

                if total_inserted >= next_checkpoint {
                    writer_storage
                        .checkpoint_passive()
                        .context("periodic passive WAL checkpoint failed")?;
                    tracing::info!(
                        inserted = total_inserted,
                        chunks = chunks_committed,
                        "seed progress (passive WAL checkpoint completed)"
                    );
                    while next_checkpoint <= total_inserted {
                        next_checkpoint += PASSIVE_CHECKPOINT_INTERVAL_EVENTS;
                    }
                }
            }
            Ok(total_inserted)
        })
        .context("failed to spawn seed writer thread")?;

    // Spawn 3 persistent compression worker threads, each owning a reusable `PropsCodec::new()`.
    let mut worker_in_txs: Vec<SyncSender<WorkerSliceJob>> =
        Vec::with_capacity(COMPRESSION_WORKER_THREADS);
    let mut worker_out_rxs = Vec::with_capacity(COMPRESSION_WORKER_THREADS);
    let mut worker_handles = Vec::with_capacity(COMPRESSION_WORKER_THREADS);

    for w_idx in 0..COMPRESSION_WORKER_THREADS {
        let (in_tx, in_rx) = mpsc::sync_channel::<WorkerSliceJob>(1);
        let (out_tx, out_rx) = mpsc::sync_channel::<Result<Vec<PrecompressedEventRow>>>(1);
        let w_ctx = Arc::clone(&ctx);
        let handle = thread::Builder::new()
            .name(format!("ratata-seed-zstd-{w_idx}"))
            .spawn(move || {
                let mut codec = match PropsCodec::new() {
                    Ok(c) => c,
                    Err(e) => {
                        let _ = out_tx.send(Err(anyhow::anyhow!("PropsCodec init failed: {e}")));
                        return;
                    }
                };
                let mut json_buf = String::with_capacity(512);
                while let Ok(job) = in_rx.recv() {
                    let res = compress_event_slice(&w_ctx, &mut codec, &mut json_buf, job);
                    if out_tx.send(res).is_err() {
                        break;
                    }
                }
            })
            .with_context(|| format!("failed to spawn compression worker {w_idx}"))?;
        worker_in_txs.push(in_tx);
        worker_out_rxs.push(out_rx);
        worker_handles.push(handle);
    }

    // Compute exact global per-kind quotas summing strictly to `target_events`.
    let total_by_kind = compute_total_counts_by_kind(target_events);
    let mut prev_cum_by_kind = [0u64; 15];

    let mut pending_plans: Vec<EventPlan> = Vec::with_capacity(SEED_TX_BATCH_SIZE * 2);
    let mut global_idx: u64 = 0;
    let mut last_ts_ms: i64 = i64::MIN;
    let mut producer_err: Option<anyhow::Error> = None;

    for day in 0..SEED_DAYS {
        if cancel.load(Ordering::Relaxed) {
            producer_err = Some(anyhow::anyhow!("seed cancelled during day {day}"));
            break;
        }
        let mut day_counts = [0usize; 15];
        for k in 0..15 {
            let next_cum = (total_by_kind[k] * ((day + 1) as u64)) / (SEED_DAYS as u64);
            day_counts[k] = (next_cum - prev_cum_by_kind[k]) as usize;
            prev_cum_by_kind[k] = next_cum;
        }

        let day_plans =
            generate_day_plans(day, seed_start_ms, n_persons, &day_counts, variant_a_bitset);

        for mut plan in day_plans {
            if plan.ts_ms < last_ts_ms {
                plan.ts_ms = last_ts_ms;
            }
            last_ts_ms = plan.ts_ms;
            pending_plans.push(plan);

            if pending_plans.len() >= SEED_TX_BATCH_SIZE {
                let chunk: Vec<EventPlan> = pending_plans.drain(..SEED_TX_BATCH_SIZE).collect();
                let chunk_len = chunk.len() as u64;
                match dispatch_parallel_compress(chunk, global_idx, &worker_in_txs, &worker_out_rxs)
                {
                    Ok(rows) => {
                        if writer_tx.send(rows).is_err() {
                            producer_err =
                                Some(anyhow::anyhow!("seed writer channel closed prematurely"));
                            break;
                        }
                    }
                    Err(e) => {
                        producer_err = Some(e);
                        break;
                    }
                }
                global_idx += chunk_len;
            }
        }
        if producer_err.is_some() {
            break;
        }
    }

    if producer_err.is_none() && !pending_plans.is_empty() {
        let chunk_len = pending_plans.len() as u64;
        match dispatch_parallel_compress(pending_plans, global_idx, &worker_in_txs, &worker_out_rxs)
        {
            Ok(rows) => {
                if writer_tx.send(rows).is_err() {
                    producer_err =
                        Some(anyhow::anyhow!("seed writer channel closed on final chunk"));
                } else {
                    global_idx += chunk_len;
                }
            }
            Err(e) => {
                producer_err = Some(e);
            }
        }
    }

    // Close all channels cleanly before joining workers and writer.
    drop(worker_in_txs);
    drop(worker_out_rxs);
    for h in worker_handles {
        let _ = h.join();
    }
    drop(writer_tx);

    let writer_res = writer_handle
        .join()
        .map_err(|_| anyhow::anyhow!("seed writer thread panicked"))?;

    if let Some(err) = producer_err {
        return Err(err);
    }
    let inserted = writer_res?;
    if inserted != target_events || global_idx != target_events {
        bail!(
            "seeded event count mismatch: generated={global_idx}, inserted={inserted}, target={target_events}"
        );
    }

    Ok(())
}

fn dispatch_parallel_compress(
    mut chunk: Vec<EventPlan>,
    base_global_idx: u64,
    worker_in_txs: &[SyncSender<WorkerSliceJob>],
    worker_out_rxs: &[mpsc::Receiver<Result<Vec<PrecompressedEventRow>>>],
) -> Result<Vec<PrecompressedEventRow>> {
    let total = chunk.len();
    let n_workers = worker_in_txs.len();
    let slice_len = total.div_ceil(n_workers);

    let mut dispatched = 0usize;
    let mut offset = 0usize;
    for tx in worker_in_txs {
        if chunk.is_empty() {
            break;
        }
        let take = slice_len.min(chunk.len());
        let part: Vec<EventPlan> = chunk.drain(..take).collect();
        tx.send(WorkerSliceJob {
            base_global_idx: base_global_idx + offset as u64,
            plans: part,
        })
        .map_err(|_| anyhow::anyhow!("compression worker channel closed"))?;
        offset += take;
        dispatched += 1;
    }

    let mut combined = Vec::with_capacity(total);
    for rx in worker_out_rxs.iter().take(dispatched) {
        let rows = rx
            .recv()
            .map_err(|_| anyhow::anyhow!("compression worker terminated unexpectedly"))??;
        combined.extend(rows);
    }
    Ok(combined)
}

fn compute_total_counts_by_kind(target_events: u64) -> [u64; 15] {
    let mut counts = [0u64; 15];
    let mut assigned = 0u64;
    for (idx, &(_, weight)) in EVENT_SPECS.iter().enumerate().skip(1) {
        let c = (target_events * weight) / 1_000;
        counts[idx] = c;
        assigned += c;
    }
    counts[KIND_PAGEVIEW as usize] = target_events.saturating_sub(assigned);
    counts
}

fn retention_permille(age: usize) -> usize {
    match age {
        0 => 1_000,
        1 => 400,
        2 => 340,
        3 => 300,
        4 => 270,
        5 => 250,
        6 => 230,
        7 => 220,
        8..=14 => 200 - (age - 8) * 8,
        15..=30 => 145 - (age - 15) * 2,
        _ => 45,
    }
}

fn generate_day_plans(
    day: usize,
    seed_start_ms: i64,
    n_persons: usize,
    day_counts: &[usize; 15],
    variant_a_bitset: &[u8],
) -> Vec<EventPlan> {
    let day_total: usize = day_counts.iter().sum();
    if day_total == 0 {
        return Vec::new();
    }
    let day_start_ms = seed_start_ms + (day as i64) * MILLIS_PER_DAY;
    let day_span_ms = MILLIS_PER_DAY - 1;

    // 1. Assemble day `day`'s active user pool with authentic cohort retention decay.
    let c_start = (day * n_persons) / SEED_DAYS;
    let c_end = ((day + 1) * n_persons) / SEED_DAYS;
    let d0_count = c_end.saturating_sub(c_start);

    let mut active_pool: Vec<u32> = Vec::with_capacity(d0_count * 8 + 64);
    for p in c_start..c_end {
        active_pool.push(p as u32);
    }

    let mut d1_to_d7_returning_end = active_pool.len();
    for age in 1..=day {
        let acq_day = day - age;
        let ac_start = (acq_day * n_persons) / SEED_DAYS;
        let ac_end = ((acq_day + 1) * n_persons) / SEED_DAYS;
        let ac_len = ac_end.saturating_sub(ac_start);
        if ac_len == 0 {
            continue;
        }
        let want = (ac_len * retention_permille(age)) / 1_000;
        let want = if want == 0 && age <= 7 { 1 } else { want }.min(ac_len);
        if want == 0 {
            continue;
        }
        let stride = coprime_stride(ac_len);
        let shift =
            (splitmix64(((day as u64) << 16) ^ (acq_day as u64) ^ 0xA5A5_5A5A) as usize) % ac_len;
        for i in 0..want {
            let offset = (i.wrapping_mul(stride).wrapping_add(shift)) % ac_len;
            active_pool.push((ac_start + offset) as u32);
        }
        if age <= 7 {
            d1_to_d7_returning_end = active_pool.len();
        }
    }

    if active_pool.is_empty() {
        active_pool.push((day % n_persons) as u32);
        d1_to_d7_returning_end = 1;
    }

    let mut plans = Vec::with_capacity(day_total);
    let mut rng_state = splitmix64(0x9E37_79B9_7F4A_7C15u64 ^ ((day as u64) + 1));

    // 2. `$pageview` events: guarantee D0 100% + D1..D7 active cohorts emit at least 1 `$pageview`
    //    so both FirstTime & Recurring cohort retention heatmaps decay smoothly and authentically.
    let mut remaining_pv = day_counts[KIND_PAGEVIEW as usize];
    for (slot, &p_idx) in active_pool.iter().take(d0_count).enumerate() {
        if remaining_pv == 0 {
            break;
        }
        let h = next_u64(&mut rng_state);
        // Place D0 landing pageview in first 16 hours of the day so funnel/subsequent events follow cleanly.
        let ts_ms = day_start_ms + non_negative_mod(h, 16 * 3_600_000);
        plans.push(EventPlan {
            ts_ms,
            person_idx: p_idx,
            event_kind: KIND_PAGEVIEW,
            flags: FLAG_IS_NEW_PERSON,
            variant_seed: (slot as u16).wrapping_add((h & 0xFFFF) as u16),
        });
        remaining_pv -= 1;
    }

    for &p_idx in &active_pool[d0_count.min(active_pool.len())..d1_to_d7_returning_end] {
        if remaining_pv == 0 {
            break;
        }
        let h = next_u64(&mut rng_state);
        let ts_ms = day_start_ms + non_negative_mod(h, day_span_ms);
        plans.push(EventPlan {
            ts_ms,
            person_idx: p_idx,
            event_kind: KIND_PAGEVIEW,
            flags: 0,
            variant_seed: (h & 0xFFFF) as u16,
        });
        remaining_pv -= 1;
    }

    for _ in 0..remaining_pv {
        let h = next_u64(&mut rng_state);
        let p_idx = active_pool[(h as usize) % active_pool.len()];
        let ts_ms = day_start_ms + non_negative_mod(h >> 16, day_span_ms);
        plans.push(EventPlan {
            ts_ms,
            person_idx: p_idx,
            event_kind: KIND_PAGEVIEW,
            flags: 0,
            variant_seed: ((h >> 8) & 0xFFFF) as u16,
        });
    }

    // 3. Coordinated 4-step Activation Funnel + A/B Experiment Exposure & Causal Conversion
    //    signup_started (s1) -> signup_completed (s2) -> onboarding_completed (s3) -> purchase_completed (s4)
    //    Preceded causally by `$feature_flag_called` (`checkout-exp`) with genuine `variant_a` lift!
    let n_flag = day_counts[KIND_FLAG_CALLED as usize];
    let n_s1 = day_counts[KIND_SIGNUP_STARTED as usize];
    let n_s2 = day_counts[KIND_SIGNUP_COMPLETED as usize];
    let n_s3 = day_counts[KIND_ONBOARDING_COMPLETED as usize];
    let n_s4 = day_counts[KIND_PURCHASE_COMPLETED as usize];

    let funnel_actors = n_s1.min(active_pool.len());
    let mut emitted_flag = 0usize;
    let mut emitted_s1 = 0usize;
    let mut emitted_s2 = 0usize;
    let mut emitted_s3 = 0usize;
    let mut onboarding_control: Vec<(u32, i64)> = Vec::new();
    let mut onboarding_variant_a: Vec<(u32, i64)> = Vec::new();

    // Headroom of 3 hours before end of day so every funnel step completes inside day `day`
    // in strictly ascending chronological order (`t_exp < t_s1 < t_s2 < t_s3 < t_s4`).
    let journey_window_ms = 21 * 3_600_000i64;

    for (i, &p_idx) in active_pool.iter().take(funnel_actors).enumerate() {
        let h = next_u64(&mut rng_state);
        let is_va = is_person_variant_a(variant_a_bitset, p_idx as usize);
        let vflag = if is_va { FLAG_VARIANT_A } else { 0 };
        let t_exp = day_start_ms + 30_000 + non_negative_mod(h, journey_window_ms);

        if emitted_flag < n_flag {
            plans.push(EventPlan {
                ts_ms: t_exp,
                person_idx: p_idx,
                event_kind: KIND_FLAG_CALLED,
                flags: vflag,
                variant_seed: (h & 0xFFFF) as u16,
            });
            emitted_flag += 1;
        }

        let t_s1 = t_exp + 30_000 + non_negative_mod(h >> 12, 300_000);
        plans.push(EventPlan {
            ts_ms: t_s1,
            person_idx: p_idx,
            event_kind: KIND_SIGNUP_STARTED,
            flags: vflag,
            variant_seed: ((h >> 4) & 0xFFFF) as u16,
        });
        emitted_s1 += 1;

        if i < n_s2 {
            let t_s2 = t_s1 + 45_000 + non_negative_mod(h >> 20, 600_000);
            plans.push(EventPlan {
                ts_ms: t_s2,
                person_idx: p_idx,
                event_kind: KIND_SIGNUP_COMPLETED,
                flags: vflag,
                variant_seed: ((h >> 8) & 0xFFFF) as u16,
            });
            emitted_s2 += 1;

            if i < n_s3 {
                let t_s3 = t_s2 + 60_000 + non_negative_mod(h >> 28, 900_000);
                plans.push(EventPlan {
                    ts_ms: t_s3,
                    person_idx: p_idx,
                    event_kind: KIND_ONBOARDING_COMPLETED,
                    flags: vflag,
                    variant_seed: ((h >> 16) & 0xFFFF) as u16,
                });
                emitted_s3 += 1;
                if is_va {
                    onboarding_variant_a.push((p_idx, t_s3));
                } else {
                    onboarding_control.push((p_idx, t_s3));
                }
            }
        }
    }

    // Emit any excess funnel steps not emitted by the causal loop (e.g. n_s1 > active_pool.len(),
    // or integer rounding across 90 days producing a day where n_s3 > n_s2 or n_s2 > n_s1).
    for (extra_kind, extra_count) in [
        (KIND_SIGNUP_STARTED, n_s1.saturating_sub(emitted_s1)),
        (KIND_SIGNUP_COMPLETED, n_s2.saturating_sub(emitted_s2)),
        (KIND_ONBOARDING_COMPLETED, n_s3.saturating_sub(emitted_s3)),
    ] {
        for _ in 0..extra_count {
            let h = next_u64(&mut rng_state);
            let p_idx = active_pool[(h as usize) % active_pool.len()];
            let ts_ms = day_start_ms + non_negative_mod(h, day_span_ms);
            plans.push(EventPlan {
                ts_ms,
                person_idx: p_idx,
                event_kind: extra_kind,
                flags: 0,
                variant_seed: (h & 0xFFFF) as u16,
            });
        }
    }

    // Emit `purchase_completed` (`n_s4`) with ~+35% relative lift for `variant_a` over `control`
    // (58% variant_a vs 42% control share of conversions, causally strictly AFTER `t_s3 > t_exp`).
    let want_va_purchases = ((n_s4 * 58) / 100).min(onboarding_variant_a.len());
    let want_ctrl_purchases = n_s4
        .saturating_sub(want_va_purchases)
        .min(onboarding_control.len());
    let mut emitted_s4 = 0usize;

    for &(p_idx, t_s3) in onboarding_variant_a.iter().take(want_va_purchases) {
        let h = next_u64(&mut rng_state);
        let t_s4 =
            (t_s3 + 120_000 + non_negative_mod(h, 1_200_000)).min(day_start_ms + day_span_ms);
        plans.push(EventPlan {
            ts_ms: t_s4,
            person_idx: p_idx,
            event_kind: KIND_PURCHASE_COMPLETED,
            flags: FLAG_VARIANT_A,
            variant_seed: (h & 0xFFFF) as u16,
        });
        emitted_s4 += 1;
    }
    for &(p_idx, t_s3) in onboarding_control.iter().take(want_ctrl_purchases) {
        let h = next_u64(&mut rng_state);
        let t_s4 =
            (t_s3 + 120_000 + non_negative_mod(h, 1_200_000)).min(day_start_ms + day_span_ms);
        plans.push(EventPlan {
            ts_ms: t_s4,
            person_idx: p_idx,
            event_kind: KIND_PURCHASE_COMPLETED,
            flags: 0,
            variant_seed: (h & 0xFFFF) as u16,
        });
        emitted_s4 += 1;
    }
    // Fill any remaining purchases (e.g. if n_s4 > emitted causal onboarding completions)
    for _ in 0..n_s4.saturating_sub(emitted_s4) {
        let h = next_u64(&mut rng_state);
        let p_idx = active_pool[(h as usize) % active_pool.len()];
        let is_va = is_person_variant_a(variant_a_bitset, p_idx as usize);
        let ts_ms = day_start_ms + non_negative_mod(h, day_span_ms);
        plans.push(EventPlan {
            ts_ms,
            person_idx: p_idx,
            event_kind: KIND_PURCHASE_COMPLETED,
            flags: if is_va { FLAG_VARIANT_A } else { 0 },
            variant_seed: (h & 0xFFFF) as u16,
        });
    }

    // Remaining `$feature_flag_called` events on additional actors from `active_pool` (maintaining 50/50 split)
    let remaining_flag = n_flag.saturating_sub(emitted_flag);
    for i in 0..remaining_flag {
        let h = next_u64(&mut rng_state);
        let p_idx = active_pool[(funnel_actors + i) % active_pool.len()];
        let is_va = is_person_variant_a(variant_a_bitset, p_idx as usize);
        let ts_ms = day_start_ms + non_negative_mod(h, day_span_ms);
        plans.push(EventPlan {
            ts_ms,
            person_idx: p_idx,
            event_kind: KIND_FLAG_CALLED,
            flags: if is_va { FLAG_VARIANT_A } else { 0 },
            variant_seed: (h & 0xFFFF) as u16,
        });
    }

    // 4. Remaining 9 event kinds (`button_clicked`, `$screen`, `feature_used`, etc.)
    for kind in [KIND_BUTTON_CLICKED, KIND_SCREEN, 8, 9, 10, 11, 12, 13, 14] {
        let count = day_counts[kind as usize];
        for _ in 0..count {
            let h = next_u64(&mut rng_state);
            let p_idx = active_pool[(h as usize) % active_pool.len()];
            let ts_ms = day_start_ms + non_negative_mod(h >> 16, day_span_ms);
            plans.push(EventPlan {
                ts_ms,
                person_idx: p_idx,
                event_kind: kind,
                flags: 0,
                variant_seed: ((h >> 8) & 0xFFFF) as u16,
            });
        }
    }

    // 5. Guarantee at least one event on the final seeded day falls within the UTC calendar day
    //    of `seed_now_ms` (`[today_utc_start_ms, seed_now_ms]`), even when `seed_now_ms` is right
    //    after UTC midnight (e.g. `00:00:00Z..00:35:00Z`) on small seeds.
    if day == SEED_DAYS - 1 {
        let seed_now_ms = seed_start_ms + (SEED_DAYS as i64) * MILLIS_PER_DAY;
        let today_utc_start_ms = seed_now_ms.div_euclid(MILLIS_PER_DAY) * MILLIS_PER_DAY;
        if !plans.iter().any(|p| p.ts_ms >= today_utc_start_ms) {
            let anchor_ts = today_utc_start_ms + (seed_now_ms - today_utc_start_ms) / 2;
            let target_idx = plans
                .iter()
                .rposition(|p| p.event_kind == KIND_PAGEVIEW && (p.flags & FLAG_IS_NEW_PERSON) == 0)
                .or_else(|| {
                    plans.iter().rposition(|p| {
                        matches!(p.event_kind, KIND_BUTTON_CLICKED | KIND_SCREEN | 8..=14)
                    })
                })
                .or_else(|| plans.len().checked_sub(1));
            if let Some(idx) = target_idx {
                plans[idx].ts_ms = anchor_ts;
            }
        }
    }

    // 6. Sort strictly by `(ts_ms, event_kind, person_idx)` for right-edge B-tree appends!
    plans.sort_unstable_by_key(|p| (p.ts_ms, p.event_kind, p.person_idx));
    debug_assert_eq!(plans.len(), day_total);
    plans
}

fn compress_event_slice(
    ctx: &SharedSeedContext,
    codec: &mut PropsCodec,
    json_buf: &mut String,
    job: WorkerSliceJob,
) -> Result<Vec<PrecompressedEventRow>> {
    const PATHS: [&str; 12] = [
        "/",
        "/pricing",
        "/signup",
        "/dashboard",
        "/onboarding",
        "/checkout",
        "/settings",
        "/billing",
        "/docs",
        "/blog",
        "/features",
        "/integrations",
    ];
    const REFERRERS: [(&str, &str); 6] = [
        ("$direct", ""),
        ("google.com", "https://www.google.com"),
        ("github.com", "https://github.com"),
        ("twitter.com", "https://twitter.com"),
        ("news.ycombinator.com", "https://news.ycombinator.com"),
        ("producthunt.com", "https://producthunt.com"),
    ];
    const UTMS: [(&str, &str, &str); 6] = [
        ("google", "organic", "brand"),
        ("google", "cpc", "launch"),
        ("github", "referral", "docs"),
        ("twitter", "social", "spring_promo"),
        ("hackernews", "social", "launch"),
        ("newsletter", "email", "weekly_digest"),
    ];
    const BROWSERS: [&str; 5] = ["Chrome", "Safari", "Firefox", "Edge", "Mobile Safari"];
    const OSES: [&str; 5] = ["macOS", "Windows", "Linux", "iOS", "Android"];
    const DEVICES: [(&str, u16, u16); 4] = [
        ("Desktop", 1920, 1080),
        ("Desktop", 1440, 900),
        ("Mobile", 390, 844),
        ("Tablet", 1280, 720),
    ];
    const SCREENS: [&str; 6] = [
        "HomeScreen",
        "DashboardScreen",
        "SettingsScreen",
        "CheckoutScreen",
        "ProfileScreen",
        "OnboardingScreen",
    ];
    const BUTTONS: [&str; 4] = ["cta_signup", "cta_upgrade", "nav_pricing", "submit"];
    const FEATURES: [&str; 7] = [
        "dashboard",
        "funnels",
        "retention",
        "flags",
        "replay",
        "sql_console",
        "export",
    ];
    const AMOUNTS: [&str; 4] = ["29", "49", "99", "199"];

    let mut out = Vec::with_capacity(job.plans.len());
    let n_groups = ctx.group_ids.len();

    for (i, plan) in job.plans.iter().enumerate() {
        let global_seq = job.base_global_idx + i as u64;
        let uuid = make_chronological_uuid_v7(plan.ts_ms, global_seq);
        let p_idx = plan.person_idx as usize;
        let person_id = ctx.person_ids[p_idx];
        let event_name_id = ctx.event_name_ids[plan.event_kind as usize];
        let is_new_person = (plan.flags & FLAG_IS_NEW_PERSON) != 0;

        // Attach B2B company group (`group_type_index = 0`) to 50% of actors.
        let group_ids = if (p_idx & 1) == 0 && n_groups > 0 {
            [
                Some(ctx.group_ids[p_idx % n_groups]),
                None,
                None,
                None,
                None,
            ]
        } else {
            [None; 5]
        };

        let s = plan.variant_seed as usize;
        json_buf.clear();
        let acquisition = match plan.event_kind {
            KIND_PAGEVIEW => {
                let path = PATHS[s % PATHS.len()];
                let (ref_dom, ref_url) = REFERRERS[(s / 3) % REFERRERS.len()];
                let browser = BROWSERS[p_idx % BROWSERS.len()];
                let os = OSES[(p_idx / 2) % OSES.len()];
                let (dev, sw, sh) = DEVICES[(p_idx / 3) % DEVICES.len()];
                let has_utm = is_new_person || s.is_multiple_of(5);
                if has_utm {
                    let (us, um, uc) = UTMS[(s / 5) % UTMS.len()];
                    let _ = write!(
                        json_buf,
                        r#"{{"$browser":"{browser}","$current_url":"https://app.example.com{path}","$device_type":"{dev}","$lib":"ratata-web","$lib_version":"0.1.0","$os":"{os}","$pathname":"{path}","$referrer":"{ref_url}","$referring_domain":"{ref_dom}","$screen_height":{sh},"$screen_width":{sw},"utm_campaign":"{uc}","utm_medium":"{um}","utm_source":"{us}"}}"#
                    );
                    Some(AcquisitionDimensions {
                        utm_source: us.to_owned(),
                        utm_medium: um.to_owned(),
                        utm_campaign: uc.to_owned(),
                        referring_domain: ref_dom.to_owned(),
                        landing_path: path.to_owned(),
                    })
                } else {
                    let _ = write!(
                        json_buf,
                        r#"{{"$browser":"{browser}","$current_url":"https://app.example.com{path}","$device_type":"{dev}","$lib":"ratata-web","$lib_version":"0.1.0","$os":"{os}","$pathname":"{path}","$referrer":"{ref_url}","$referring_domain":"{ref_dom}","$screen_height":{sh},"$screen_width":{sw}}}"#
                    );
                    Some(AcquisitionDimensions {
                        utm_source: String::new(),
                        utm_medium: String::new(),
                        utm_campaign: String::new(),
                        referring_domain: ref_dom.to_owned(),
                        landing_path: path.to_owned(),
                    })
                }
            }
            KIND_BUTTON_CLICKED => {
                let btn = BUTTONS[s % BUTTONS.len()];
                let path = PATHS[(s / 4) % PATHS.len()];
                let _ = write!(
                    json_buf,
                    r#"{{"$lib":"ratata-web","button_id":"{btn}","page":"{path}"}}"#
                );
                None
            }
            KIND_SCREEN => {
                let scr = SCREENS[s % SCREENS.len()];
                let os = if (p_idx & 1) == 0 { "iOS" } else { "Android" };
                let _ = write!(
                    json_buf,
                    r#"{{"$app_version":"2.1.0","$lib":"ratata-rn","$os":"{os}","$screen_name":"{scr}"}}"#
                );
                None
            }
            KIND_FLAG_CALLED => {
                let variant = if (plan.flags & FLAG_VARIANT_A) != 0 {
                    "variant_a"
                } else {
                    "control"
                };
                let _ = write!(
                    json_buf,
                    r#"{{"$feature_flag":"checkout-exp","$feature_flag_response":"{variant}","$lib":"ratata-web"}}"#
                );
                None
            }
            KIND_SIGNUP_STARTED | KIND_SIGNUP_COMPLETED | KIND_ONBOARDING_COMPLETED => {
                let step = plan.event_kind - KIND_SIGNUP_STARTED + 1;
                let _ = write!(
                    json_buf,
                    r#"{{"$lib":"ratata-web","plan":"pro","step":{step}}}"#
                );
                None
            }
            KIND_PURCHASE_COMPLETED => {
                let amt = AMOUNTS[s % AMOUNTS.len()];
                let _ = write!(
                    json_buf,
                    r#"{{"$lib":"ratata-web","amount":{amt},"currency":"USD","plan":"pro"}}"#
                );
                None
            }
            8 => {
                let feat = FEATURES[s % FEATURES.len()];
                let _ = write!(
                    json_buf,
                    r#"{{"$lib":"ratata-web","feature_name":"{feat}"}}"#
                );
                None
            }
            _ => {
                let idx = (s % 10) + 1;
                let _ = write!(
                    json_buf,
                    r#"{{"$lib":"ratata-web","count":{idx},"success":true}}"#
                );
                None
            }
        };

        let props_zstd = codec
            .compress_json_bytes(json_buf.as_bytes())
            .context("PropsCodec::compress_json_bytes failed")?;

        out.push(PrecompressedEventRow {
            project_id: ctx.project_id,
            uuid,
            event_name_id,
            person_id,
            ts_ms: plan.ts_ms,
            seq: (global_seq & 0xFFFF) as i64,
            group_ids,
            props_zstd,
            acquisition,
            is_new_person,
        });
    }

    Ok(out)
}

struct VerifiedSqliteCounts {
    events: u64,
    event_dedup: u64,
    persons: u64,
    groups: u64,
    events_index_count: u64,
    daily_event_rollup_sum: u64,
    daily_person_rollup_rows: u64,
    daily_acquisition_rollup_rows: u64,
}

fn verify_seeded_sqlite(data_dir: &Path) -> Result<VerifiedSqliteCounts> {
    let ro = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let core_conn = Connection::open_with_flags(data_dir.join("core.db"), ro)
        .context("failed to open core.db read-only for post-seed verification")?;
    let events_conn = Connection::open_with_flags(data_dir.join("events.db"), ro)
        .context("failed to open events.db read-only for post-seed verification")?;

    let events: i64 = events_conn.query_row("SELECT COUNT(*) FROM events", [], |r| r.get(0))?;
    let event_dedup: i64 =
        events_conn.query_row("SELECT COUNT(*) FROM event_dedup", [], |r| r.get(0))?;
    let events_index_count: i64 = events_conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events' AND sql IS NOT NULL",
        [],
        |r| r.get(0),
    )?;

    let persons: i64 = core_conn.query_row("SELECT COUNT(*) FROM persons", [], |r| r.get(0))?;
    let groups: i64 = core_conn.query_row("SELECT COUNT(*) FROM groups", [], |r| r.get(0))?;
    let daily_event_rollup_sum: i64 = core_conn.query_row(
        "SELECT COALESCE(SUM(event_count), 0) FROM daily_event_rollups",
        [],
        |r| r.get(0),
    )?;
    let daily_person_rollup_rows: i64 =
        core_conn.query_row("SELECT COUNT(*) FROM daily_person_rollups", [], |r| {
            r.get(0)
        })?;
    let daily_acquisition_rollup_rows: i64 =
        core_conn.query_row("SELECT COUNT(*) FROM daily_acquisition_rollups", [], |r| {
            r.get(0)
        })?;

    Ok(VerifiedSqliteCounts {
        events: events.max(0) as u64,
        event_dedup: event_dedup.max(0) as u64,
        persons: persons.max(0) as u64,
        groups: groups.max(0) as u64,
        events_index_count: events_index_count.max(0) as u64,
        daily_event_rollup_sum: daily_event_rollup_sum.max(0) as u64,
        daily_person_rollup_rows: daily_person_rollup_rows.max(0) as u64,
        daily_acquisition_rollup_rows: daily_acquisition_rollup_rows.max(0) as u64,
    })
}

/// Independently sums on-disk sizes of `core.db`, `events.db`, and their `-wal`/`-shm` sidecars
/// directly via `std::fs::metadata` (cross-checking `Storage::db_file_sizes()`).
pub fn measure_fs_db_bytes(data_dir: &Path) -> Result<u64> {
    let names = [
        "core.db",
        "core.db-wal",
        "core.db-shm",
        "events.db",
        "events.db-wal",
        "events.db-shm",
    ];
    let mut total = 0u64;
    for name in names {
        let p = data_dir.join(name);
        match std::fs::metadata(&p) {
            Ok(m) => total = total.saturating_add(m.len()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("failed to stat {}", p.display())),
        }
    }
    Ok(total)
}

fn write_restricted_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .with_context(|| format!("failed to create restricted file {}", path.display()))?;
        f.write_all(bytes)
            .with_context(|| format!("failed to write {}", path.display()))?;
        f.sync_all()
            .with_context(|| format!("failed to sync {}", path.display()))?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes).with_context(|| format!("failed to write {}", path.display()))
    }
}

#[inline]
fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9E37_79B9_7F4A_7C15);
    x = (x ^ (x >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^ (x >> 31)
}

#[inline]
fn next_u64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    splitmix64(*state)
}

/// Mask sign bit before `% modulus` so `h == 0x8000_0000_0000_0000` (`i64::MIN`) can never
/// overflow or panic as `(h as i64).abs()` would.
#[inline]
fn non_negative_mod(h: u64, modulus: i64) -> i64 {
    debug_assert!(modulus > 0);
    ((h & 0x7FFF_FFFF_FFFF_FFFF) as i64) % modulus
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn coprime_stride(n: usize) -> usize {
    if n <= 2 {
        return 1;
    }
    let mut s = ((n * 618) / 1_000) | 1;
    while s < n {
        if gcd(s, n) == 1 {
            return s;
        }
        s += 2;
    }
    1
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratata_storage::{
        DateRange, ExperimentResultsQuery, FunnelOrderType, FunnelQuery, FunnelStepSpec,
        OverviewQuery, RetentionQuery, RetentionType, RetentionWindowType, TimeInterval,
    };
    use tempfile::TempDir;
    use uuid::{Uuid, Variant};

    #[test]
    fn chronological_uuid_v7_is_valid_unique_and_strictly_monotonic() {
        let base_ts = 1_766_000_000_000i64;
        let mut prev = [0u8; 16];
        for i in 0..10_000u64 {
            let ts = base_ts + (i / 10) as i64;
            let raw = make_chronological_uuid_v7(ts, i);
            let u = Uuid::from_bytes(raw);
            assert_eq!(u.get_version_num(), 7);
            assert_eq!(u.get_variant(), Variant::RFC4122);
            if i > 0 {
                assert!(
                    raw > prev,
                    "UUIDv7 must be strictly monotonically increasing at i={i}"
                );
            }
            prev = raw;
        }
    }

    #[test]
    fn seeder_populates_rollups_funnels_retention_and_experiment_genuinely() {
        let dir = TempDir::new().unwrap();
        let cancel = Arc::new(AtomicBool::new(false));
        let midday_utc_ms = DateTime::parse_from_rfc3339("2026-12-22T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        let cfg = SeedConfig::new(dir.path(), 18_000, 1_800, 50).with_seed_now_ms(midday_utc_ms);
        let outcome = run_seed(&cfg, &cancel).unwrap();

        assert_eq!(outcome.report.verified_events, 18_000);
        assert_eq!(outcome.report.verified_event_dedup, 18_000);
        assert_eq!(outcome.report.verified_persons, 1_800);
        assert_eq!(outcome.report.verified_groups, 50);
        assert_eq!(outcome.report.verified_events_index_count, 2);
        assert_eq!(outcome.report.verified_daily_event_rollup_sum, 18_000);
        assert!(outcome.report.verified_daily_person_rollup_rows > 0);
        assert!(outcome.report.verified_daily_acquisition_rollup_rows > 0);
        assert_eq!(outcome.report.db_sizes.core_wal_bytes, 0);
        assert_eq!(outcome.report.db_sizes.events_wal_bytes, 0);
        assert_eq!(
            outcome.report.db_sizes.total_bytes,
            outcome.report.fs_verified_total_bytes
        );
        assert!(
            outcome.report.bytes_per_event_events_db < 260.0,
            "unexpected events.db B/row: {}",
            outcome.report.bytes_per_event_events_db
        );

        // Verify bench_meta.json permissions on Unix (0600) and reloadability
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let meta_path = BenchMetadata::path_in(dir.path());
            let mode = std::fs::metadata(&meta_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let reloaded = BenchMetadata::load_from_dir(dir.path()).unwrap();
        assert_eq!(reloaded.project_id, outcome.metadata.project_id);
        assert!(reloaded.public_key.starts_with("rat_pk_"));
        assert!(reloaded.secret_key.starts_with("rat_sk_"));

        // Verify real analytics queries return meaningful non-zero results on the seeded DB!
        let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
        let pid = reloaded.project_id;
        let to_ms = reloaded.seed_now_ms;
        let from_30d = to_ms - 29 * MILLIS_PER_DAY;
        let from_14d = to_ms - 13 * MILLIS_PER_DAY;
        let now = DateTime::from_timestamp_millis(to_ms).unwrap();

        let ov = storage
            .query_overview(
                pid,
                &OverviewQuery {
                    range: DateRange::new(from_30d, to_ms).unwrap(),
                    top_events_limit: Some(10),
                },
            )
            .unwrap();
        assert!(ov.total_events > 0 && ov.dau > 0 && ov.mau >= ov.wau && ov.wau >= ov.dau);

        let funnel = storage
            .query_funnel(
                pid,
                &FunnelQuery {
                    steps: vec![
                        FunnelStepSpec {
                            event: "signup_started".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                        FunnelStepSpec {
                            event: "signup_completed".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                        FunnelStepSpec {
                            event: "onboarding_completed".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                        FunnelStepSpec {
                            event: "purchase_completed".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                    ],
                    range: DateRange::new(from_14d, to_ms).unwrap(),
                    order_type: FunnelOrderType::Ordered,
                    window_seconds: 604_800,
                    breakdown: None,
                    breakdown_type: Default::default(),
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    aggregation_group_type_index: None,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        assert_eq!(funnel.steps.len(), 4);
        assert!(funnel.steps[0].count > 0);
        assert!(funnel.steps[3].count > 0);
        assert!(funnel.steps[0].count >= funnel.steps[3].count);

        let ret = storage
            .query_retention(
                pid,
                &RetentionQuery {
                    target_event: "$pageview".to_owned(),
                    returning_event: None,
                    range: DateRange::new(from_14d, to_ms).unwrap(),
                    period: TimeInterval::Day,
                    periods_count: 8,
                    retention_type: RetentionType::FirstTime,
                    window_type: RetentionWindowType::Fixed,
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        assert!(!ret.cohorts.is_empty());
        assert!(ret.cohorts.iter().any(|c| c.size > 0 && c.counts[1] > 0));

        let exp_res = storage
            .compute_experiment_results(
                pid,
                reloaded.experiment_id,
                &ExperimentResultsQuery::default(),
                now,
            )
            .unwrap();
        assert!(exp_res.total_exposures > 0);
    }

    #[test]
    fn seeder_handles_utc_midnight_boundary_anchors() {
        for anchor_rfc3339 in ["2026-12-22T00:00:01Z", "2026-12-22T00:00:00Z"] {
            let dir = TempDir::new().unwrap();
            let cancel = Arc::new(AtomicBool::new(false));
            let anchor_ms = DateTime::parse_from_rfc3339(anchor_rfc3339)
                .unwrap()
                .timestamp_millis();
            let cfg = SeedConfig::new(dir.path(), 18_000, 1_800, 50).with_seed_now_ms(anchor_ms);
            let outcome = run_seed(&cfg, &cancel).unwrap();

            assert_eq!(outcome.report.verified_events, 18_000);
            assert_eq!(outcome.report.verified_event_dedup, 18_000);
            assert_eq!(outcome.report.verified_persons, 1_800);
            assert_eq!(outcome.report.verified_groups, 50);
            assert_eq!(outcome.report.verified_events_index_count, 2);
            assert_eq!(outcome.report.verified_daily_event_rollup_sum, 18_000);
            assert_eq!(outcome.report.db_sizes.core_wal_bytes, 0);
            assert_eq!(outcome.report.db_sizes.events_wal_bytes, 0);

            // Independently verify timestamp bounds & UTC-day coverage on events.db.
            let ro = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let events_conn =
                Connection::open_with_flags(dir.path().join("events.db"), ro).unwrap();
            let (min_ts, max_ts): (i64, i64) = events_conn
                .query_row("SELECT MIN(ts_ms), MAX(ts_ms) FROM events", [], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .unwrap();
            assert!(
                min_ts >= anchor_ms - (SEED_DAYS as i64) * MILLIS_PER_DAY,
                "anchor {anchor_rfc3339}: min_ts={min_ts} below 90d window"
            );
            assert!(
                max_ts <= anchor_ms,
                "anchor {anchor_rfc3339}: max_ts={max_ts} exceeded seed_now_ms={anchor_ms}"
            );
            assert_eq!(
                max_ts.div_euclid(MILLIS_PER_DAY),
                anchor_ms.div_euclid(MILLIS_PER_DAY),
                "anchor {anchor_rfc3339}: expected at least one event on anchor UTC day"
            );

            let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
            let pid = outcome.metadata.project_id;
            let to_ms = anchor_ms;
            let from_30d = to_ms - 29 * MILLIS_PER_DAY;
            let from_14d = to_ms - 13 * MILLIS_PER_DAY;
            let now = DateTime::from_timestamp_millis(to_ms).unwrap();

            let ov = storage
                .query_overview(
                    pid,
                    &OverviewQuery {
                        range: DateRange::new(from_30d, to_ms).unwrap(),
                        top_events_limit: Some(10),
                    },
                )
                .unwrap();
            assert!(
                ov.total_events > 0 && ov.dau > 0 && ov.mau >= ov.wau && ov.wau >= ov.dau,
                "anchor {anchor_rfc3339}: overview invariant failed: dau={}, wau={}, mau={}, total={}",
                ov.dau,
                ov.wau,
                ov.mau,
                ov.total_events
            );

            let funnel = storage
                .query_funnel(
                    pid,
                    &FunnelQuery {
                        steps: vec![
                            FunnelStepSpec {
                                event: "signup_started".to_owned(),
                                name: None,
                                filters: vec![],
                            },
                            FunnelStepSpec {
                                event: "signup_completed".to_owned(),
                                name: None,
                                filters: vec![],
                            },
                            FunnelStepSpec {
                                event: "onboarding_completed".to_owned(),
                                name: None,
                                filters: vec![],
                            },
                            FunnelStepSpec {
                                event: "purchase_completed".to_owned(),
                                name: None,
                                filters: vec![],
                            },
                        ],
                        range: DateRange::new(from_14d, to_ms).unwrap(),
                        order_type: FunnelOrderType::Ordered,
                        window_seconds: 604_800,
                        breakdown: None,
                        breakdown_type: Default::default(),
                        breakdown_group_type_index: None,
                        breakdown_limit: None,
                        aggregation_group_type_index: None,
                        filters: vec![],
                    },
                    now,
                )
                .unwrap();
            assert_eq!(funnel.steps.len(), 4);
            assert!(funnel.steps[0].count > 0 && funnel.steps[3].count > 0);
            assert!(funnel.steps[0].count >= funnel.steps[3].count);

            let ret = storage
                .query_retention(
                    pid,
                    &RetentionQuery {
                        target_event: "$pageview".to_owned(),
                        returning_event: None,
                        range: DateRange::new(from_14d, to_ms).unwrap(),
                        period: TimeInterval::Day,
                        periods_count: 8,
                        retention_type: RetentionType::FirstTime,
                        window_type: RetentionWindowType::Fixed,
                        filters: vec![],
                    },
                    now,
                )
                .unwrap();
            assert!(!ret.cohorts.is_empty());
            assert!(ret.cohorts.iter().any(|c| c.size > 0 && c.counts[1] > 0));

            let exp_res = storage
                .compute_experiment_results(
                    pid,
                    outcome.metadata.experiment_id,
                    &ExperimentResultsQuery::default(),
                    now,
                )
                .unwrap();
            assert!(exp_res.total_exposures > 0);
        }
    }

    #[test]
    fn generate_day_plans_matches_exact_target_events_across_1_to_5000() {
        // Also verify `non_negative_mod` handles `i64::MIN` bit pattern safely without overflow.
        assert_eq!(
            non_negative_mod(0x8000_0000_0000_0000u64, 16 * 3_600_000),
            0
        );
        assert!(non_negative_mod(u64::MAX, MILLIS_PER_DAY - 1) >= 0);

        let seed_now_ms = DateTime::parse_from_rfc3339("2026-12-22T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        let seed_start_ms = seed_now_ms - (SEED_DAYS as i64) * MILLIS_PER_DAY;
        let n_persons = 100usize;
        let bitset = vec![0xAAu8; n_persons.div_ceil(8)];

        for target_events in 1..=5_000u64 {
            let total_by_kind = compute_total_counts_by_kind(target_events);
            assert_eq!(total_by_kind.iter().sum::<u64>(), target_events);
            let mut prev_cum_by_kind = [0u64; 15];
            let mut generated_total = 0u64;

            for day in 0..SEED_DAYS {
                let mut day_counts = [0usize; 15];
                for k in 0..15 {
                    let next_cum = (total_by_kind[k] * ((day + 1) as u64)) / (SEED_DAYS as u64);
                    day_counts[k] = (next_cum - prev_cum_by_kind[k]) as usize;
                    prev_cum_by_kind[k] = next_cum;
                }
                let day_total: usize = day_counts.iter().sum();
                let plans = generate_day_plans(day, seed_start_ms, n_persons, &day_counts, &bitset);
                assert_eq!(
                    plans.len(),
                    day_total,
                    "day_plans length mismatch at target_events={target_events}, day={day}"
                );

                // Verify exact per-kind conservation on every day as well.
                let mut kind_counts = [0usize; 15];
                for p in &plans {
                    kind_counts[p.event_kind as usize] += 1;
                }
                assert_eq!(
                    kind_counts, day_counts,
                    "per-kind count mismatch at target_events={target_events}, day={day}"
                );
                generated_total += plans.len() as u64;
            }

            assert_eq!(
                generated_total, target_events,
                "90-day sum mismatch at target_events={target_events}"
            );
        }

        // Also stress tiny `n_persons = 1` where `n_s1 > active_pool.len()` and `n_s3 > n_s2` overlap.
        let tiny_bitset = vec![0xFFu8; 1];
        for target_events in [1u64, 80, 500, 1_000, 1_500, 4_424, 5_000] {
            let total_by_kind = compute_total_counts_by_kind(target_events);
            let mut prev_cum = [0u64; 15];
            let mut generated_total = 0u64;
            for day in 0..SEED_DAYS {
                let mut day_counts = [0usize; 15];
                for k in 0..15 {
                    let next_cum = (total_by_kind[k] * ((day + 1) as u64)) / (SEED_DAYS as u64);
                    day_counts[k] = (next_cum - prev_cum[k]) as usize;
                    prev_cum[k] = next_cum;
                }
                let plans = generate_day_plans(day, seed_start_ms, 1, &day_counts, &tiny_bitset);
                assert_eq!(plans.len(), day_counts.iter().sum::<usize>());
                generated_total += plans.len() as u64;
            }
            assert_eq!(generated_total, target_events);
        }
    }

    #[test]
    fn run_seed_exact_counts_for_500_and_1000_events() {
        let anchor_ms = DateTime::parse_from_rfc3339("2026-12-22T12:00:00Z")
            .unwrap()
            .timestamp_millis();
        for target_events in [500u64, 1_000u64] {
            let dir = TempDir::new().unwrap();
            let cancel = Arc::new(AtomicBool::new(false));
            let cfg =
                SeedConfig::new(dir.path(), target_events, 100, 10).with_seed_now_ms(anchor_ms);
            let outcome = run_seed(&cfg, &cancel).unwrap();

            assert_eq!(outcome.report.verified_events, target_events);
            assert_eq!(outcome.report.verified_event_dedup, target_events);
            assert_eq!(
                outcome.report.verified_daily_event_rollup_sum,
                target_events
            );
            assert_eq!(outcome.report.verified_persons, 100);
            assert_eq!(outcome.report.verified_groups, 10);
            assert_eq!(outcome.report.verified_events_index_count, 2);
            assert_eq!(outcome.report.db_sizes.core_wal_bytes, 0);
            assert_eq!(outcome.report.db_sizes.events_wal_bytes, 0);
            assert_eq!(
                outcome.report.db_sizes.total_bytes,
                outcome.report.fs_verified_total_bytes
            );
        }
    }
}
