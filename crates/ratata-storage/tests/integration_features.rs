//! Comprehensive integration test suite covering:
//! - Feature Flags CRUD, partial unique index soft-delete + recreate, cross-flag dependencies
//!   under `only_evaluate_flags`, experience continuity (persisted & in-flight `anon_distinct_id`),
//!   groups, cohorts, and kill switch.
//! - Experiments CRUD & statistical evaluation: Conversion (significant lift, Bayesian, omnibus),
//!   Continuous (`sum_per_user` & `avg_per_user` proving SRM always tests exposures!), SRM detection,
//!   zero-exposure seeding, linked flag fallback, crossover diagnostics, pre-exposure goal exclusion.
//! - Explorer: K-way cursor pagination across >page-size same-ms ties, person merge redirects, groups.
//! - Auth: projects CRUD, API keys SHA-256 + `subtle` + revocation, concurrent 8-thread atomic
//!   `create_initial_admin_user`, admin sessions.
//! - Warehouse CRUD: `warehouse_sources` (reconciled schema + redacted Debug), sync state, sync runs,
//!   and `drop_tables = true` cleanup.
//! - Trends: all math modes (`total`, `unique_users`, `unique_groups`, `sum`, `avg`, `min`, `max`,
//!   `p50`, `p90`, `p99`), all breakdown types (`event`, `person`, `group`, `cohort`), intervals.
//! - Coalesced multi-project ingestion & bulk seeding helpers.

use chrono::{DateTime, Duration, Utc};
use ratata_core::{
    flag_hash, select_variant, ExperimentMetricType, ExperimentStatus, ExperimentVariantSpec,
    FlagCondition, FlagFilters, FlagValue, FlagsEvaluateRequest, IngestBatch, IngestEvent,
    MultivariateConfig, MultivariateVariant, PropertyFilter, PropertyFilterType, PropertyMap,
    PropertyOperator, SignificanceStatus,
};
use ratata_storage::{
    decode_cursor, generate_api_key, AnalyticsFilterScope, AnalyticsPropertyFilter, ApiKeyType,
    BreakdownType, CohortDefinition, CohortLogic, CohortRule, CreateApiKeyInput, CreateCohortInput,
    CreateExperimentInput, CreateFlagInput, CreateProjectInput, CreateWarehouseSourceInput,
    DateRange, EventsExplorerQuery, ExperimentContinuousAggregation, ExperimentResultsQuery,
    ExperimentStatsPayload, FunnelOrderType, FunnelQuery, FunnelStepSpec, GroupsExplorerQuery,
    OverviewQuery, PersonsExplorerQuery, PrecompressedEventRow, PropsCodec, RetentionQuery,
    RetentionType, RetentionWindowType, SeedGroupRow, SeedPersonRow, Storage, StorageConfig,
    StorageError, TimeInterval, TrendsMath, TrendsQuery, UpdateExperimentInput, UpdateFlagInput,
    UpdateWarehouseSourceInput, WarehouseTableSyncState,
};
use serde_json::json;
use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Barrier};
use tempfile::TempDir;
use uuid::Uuid;

fn setup_storage_and_project() -> (TempDir, Storage, i64, DateTime<Utc>) {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Test Project".to_owned(),
                slug: Some("test-project".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap();
    (dir, storage, proj.id, now)
}

#[test]
fn feature_flags_soft_delete_recreate_dependencies_continuity_groups_and_cohorts() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // 1. Create, duplicate-conflict, soft-delete, and recreate same flag key!
    let base_flag = storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "beta_access".to_owned(),
                name: Some("Beta Access".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "plan".to_owned(),
                            value: Some(json!("pro")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();
    assert_eq!(base_flag.key, "beta_access");

    // Duplicate active key MUST return Conflict
    let dup = storage.create_feature_flag(
        pid,
        &CreateFlagInput {
            key: "beta_access".to_owned(),
            name: None,
            active: true,
            ensure_experience_continuity: false,
            filters: FlagFilters::default(),
        },
        now,
    );
    assert!(matches!(dup, Err(StorageError::Conflict(_))));

    // Soft delete, then recreate the SAME key -> MUST succeed via partial unique index WHERE deleted = 0!
    assert!(storage
        .delete_feature_flag(pid, "beta_access", now)
        .unwrap());
    assert!(storage
        .get_feature_flag(pid, "beta_access")
        .unwrap()
        .is_none());

    let recreated = storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "beta_access".to_owned(),
                name: Some("Beta Access v2".to_owned()),
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "plan".to_owned(),
                            value: Some(json!("pro")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();
    assert_ne!(recreated.id, base_flag.id);

    // 2. Dependent flag referencing `beta_access` via FlagEvaluatesTo!
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "ai_copilot".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "beta_access".to_owned(),
                            value: Some(json!(true)),
                            operator: PropertyOperator::FlagEvaluatesTo,
                            filter_type: PropertyFilterType::Flag,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    payloads: BTreeMap::from([("true".to_owned(), json!({"model": "v2"}))]),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    // 3. Ingest person with stored `plan=pro` + B2B group `company=acme` (`seats=50`) + cohort
    let mut g_props = PropertyMap::new();
    g_props.insert("$group_type".into(), json!("company"));
    g_props.insert("$group_key".into(), json!("acme"));
    g_props.insert("$group_set".into(), json!({"seats": 50}));

    let mut set_p = PropertyMap::new();
    set_p.insert("plan".into(), json!("pro"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$groupidentify".to_owned(),
                    distinct_id: "alice".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: g_props,
                    set: Some(set_p),
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    // Evaluate ONLY `ai_copilot`: MUST still load `beta_access` from SQL so dependency resolves true!
    let eval_only = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "alice".to_owned(),
                only_evaluate_flags: Some(vec!["ai_copilot".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert!(!eval_only.errors_while_computing_flags);
    assert_eq!(eval_only.flags.len(), 1);
    assert_eq!(
        eval_only.flags.get("ai_copilot"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval_only.payloads.get("ai_copilot"),
        Some(&json!({"model": "v2"}))
    );

    // 4. Kill switch on `beta_access` immediately disables dependent `ai_copilot`!
    storage
        .update_feature_flag(
            pid,
            "beta_access",
            &UpdateFlagInput {
                active: Some(false),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    let eval_killed = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "alice".to_owned(),
                only_evaluate_flags: Some(vec!["ai_copilot".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        eval_killed.flags.get("ai_copilot"),
        Some(&FlagValue::Bool(false))
    );

    // 5. Group-targeted flag (`company` seats >= 25) + Cohort-targeted flag
    let pro_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "Pro Users".to_owned(),
                description: None,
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
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(pro_cohort.member_count, 1);

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "enterprise_seats".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    aggregation_group_type_index: Some(0),
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "seats".to_owned(),
                            value: Some(json!(25)),
                            operator: PropertyOperator::Gte,
                            filter_type: PropertyFilterType::Group,
                            negation: false,
                            group_type_index: Some(0),
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: Some(0),
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "cohort_flag".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: pro_cohort.id.to_string(),
                            value: Some(json!(pro_cohort.id)),
                            operator: PropertyOperator::Cohort,
                            filter_type: PropertyFilterType::Cohort,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    let eval_gc = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "alice".to_owned(),
                groups: BTreeMap::from([("company".to_owned(), "acme".to_owned())]),
                only_evaluate_flags: Some(vec![
                    "enterprise_seats".to_owned(),
                    "cohort_flag".to_owned(),
                ]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        eval_gc.flags.get("enterprise_seats"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval_gc.flags.get("cohort_flag"),
        Some(&FlagValue::Bool(true))
    );

    // 6. Experience continuity: in-flight `anon_distinct_id` BEFORE $identify AND persisted override AFTER $identify!
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "sticky_exp".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "treatment".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    // Find an (anon_id, user_id) pair that hashes to DIFFERENT variants so continuity is meaningfully tested!
    let mut chosen_pair = None;
    for i in 0..200 {
        let anon = format!("anon_sticky_{i}");
        let user = format!("user_sticky_{i}");
        let v_anon = storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: anon.clone(),
                    only_evaluate_flags: Some(vec!["sticky_exp".to_owned()]),
                    ..Default::default()
                },
                now,
            )
            .unwrap()
            .flags
            .remove("sticky_exp")
            .unwrap();
        let v_user = storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: user.clone(),
                    only_evaluate_flags: Some(vec!["sticky_exp".to_owned()]),
                    ..Default::default()
                },
                now,
            )
            .unwrap()
            .flags
            .remove("sticky_exp")
            .unwrap();
        if v_anon != v_user {
            chosen_pair = Some((anon, user, v_anon));
            break;
        }
    }
    let (anon_id, user_id, expected_anon_variant) = chosen_pair.expect("find diverging hash pair");

    // In-flight evaluation with `anon_distinct_id` BEFORE $identify flushes MUST return anon's variant!
    let inflight = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: user_id.clone(),
                anon_distinct_id: Some(anon_id.clone()),
                only_evaluate_flags: Some(vec!["sticky_exp".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        inflight.flags.get("sticky_exp"),
        Some(&expected_anon_variant)
    );

    // Now flush $identify(user_id, anon_id); subsequent evaluations WITHOUT anon_distinct_id MUST remain sticky!
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!(anon_id));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: user_id.clone(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    let post_identify = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: user_id,
                anon_distinct_id: None,
                only_evaluate_flags: Some(vec!["sticky_exp".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        post_identify.flags.get("sticky_exp"),
        Some(&expected_anon_variant)
    );
}

#[test]
fn experiments_conversion_continuous_srm_zero_exposure_crossover_and_causal_goals() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // Create linked multivariate flag so variant fallback is tested too
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "checkout_exp".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "variant_a".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    // 1. Conversion experiment (empty variants auto-derives from linked flag!)
    let conv_exp = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Checkout Conversion".to_owned(),
                description: None,
                feature_flag_key: "checkout_exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![], // auto-derived from linked flag!
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 50,
                start_at: Some(now - Duration::hours(2)),
                end_at: None,
            },
            now,
        )
        .unwrap();
    assert_eq!(conv_exp.variants.len(), 2);

    // Zero-exposure results MUST succeed with InsufficientData and finite stats!
    let zero_res = storage
        .compute_experiment_results(pid, conv_exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(zero_res.total_exposures, 0);
    match zero_res.stats {
        ExperimentStatsPayload::Conversion(ref c) => {
            assert_eq!(c.variants.len(), 2);
            assert!(c.variants.iter().all(|v| v.exposures == 0));
            assert!(c
                .variants
                .iter()
                .all(|v| v.status == SignificanceStatus::InsufficientData));
            assert!(!c.srm.srm_detected);
        }
        _ => panic!("expected conversion payload"),
    }

    // Seed 200 control users (10% conversion = 20) + 200 variant_a users (35% conversion = 70)
    // Plus:
    // - 1 pre-exposure goal event for control user #199 (MUST BE EXCLUDED!)
    // - 1 crossover exposure for control user #0 later seeing variant_a (MUST stay in control + increment multiple_variant_exposures!)
    let exp_start = now - Duration::hours(1);
    let mut batch_events = Vec::new();
    for i in 0..200 {
        // Control exposure
        let mut props = PropertyMap::new();
        props.insert("$feature_flag".into(), json!("checkout_exp"));
        props.insert("$feature_flag_response".into(), json!("control"));
        batch_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: format!("ctrl_{i}"),
            timestamp: Some(exp_start.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props,
            set: None,
            set_once: None,
        });
        if i < 20 {
            let mut gp = PropertyMap::new();
            gp.insert("revenue".into(), json!(10.0));
            batch_events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase".to_owned(),
                distinct_id: format!("ctrl_{i}"),
                timestamp: Some((exp_start + Duration::minutes(5)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: gp,
                set: None,
                set_once: None,
            });
        }
    }
    // Pre-exposure purchase for ctrl_199 (BEFORE exposure -> MUST NOT count as conversion!)
    batch_events.push(IngestEvent {
        uuid: Some(Uuid::now_v7()),
        event: "purchase".to_owned(),
        distinct_id: "ctrl_199".to_owned(),
        timestamp: Some((exp_start - Duration::minutes(10)).to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: Some(0),
        properties: PropertyMap::new(),
        set: None,
        set_once: None,
    });
    // Crossover exposure for ctrl_0 -> variant_a AFTER first exposure
    {
        let mut cross_props = PropertyMap::new();
        cross_props.insert("$feature_flag".into(), json!("checkout_exp"));
        cross_props.insert("$feature_flag_response".into(), json!("variant_a"));
        batch_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: "ctrl_0".to_owned(),
            timestamp: Some((exp_start + Duration::minutes(1)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(5),
            properties: cross_props,
            set: None,
            set_once: None,
        });
    }

    // 200 variant_a users (70 convert with revenue=25.0)
    for i in 0..200 {
        let mut props = PropertyMap::new();
        props.insert("$feature_flag".into(), json!("checkout_exp"));
        props.insert("$feature_flag_response".into(), json!("variant_a"));
        batch_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$feature_flag_called".to_owned(),
            distinct_id: format!("var_{i}"),
            timestamp: Some(exp_start.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props,
            set: None,
            set_once: None,
        });
        if i < 70 {
            let mut gp = PropertyMap::new();
            gp.insert("revenue".into(), json!(25.0));
            batch_events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase".to_owned(),
                distinct_id: format!("var_{i}"),
                timestamp: Some((exp_start + Duration::minutes(5)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: gp,
                set: None,
                set_once: None,
            });
        }
    }

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: batch_events,
            },
            now,
        )
        .unwrap();

    let conv_res = storage
        .compute_experiment_results(pid, conv_exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(conv_res.total_exposures, 400);
    assert_eq!(conv_res.multiple_variant_exposures, 1);
    match conv_res.stats {
        ExperimentStatsPayload::Conversion(ref c) => {
            assert!(!c.srm.srm_detected, "200/200 split should NOT trigger SRM");
            let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
            let var = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
            assert_eq!(ctrl.exposures, 200);
            assert_eq!(ctrl.conversions, 20, "pre-exposure goal must be excluded");
            assert_eq!(var.exposures, 200);
            assert_eq!(var.conversions, 70);
            assert_eq!(var.status, SignificanceStatus::SignificantPositive);
            assert!(var.bayesian_prob_beat_control.unwrap() > 0.99);
        }
        _ => panic!("expected conversion"),
    }

    // 2. Continuous experiment: test BOTH SumPerUser AND AvgPerUser with imbalanced exposures
    //    proving SRM ALWAYS checks exposure split even when AvgPerUser conditions on converters!
    let cont_exp = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Revenue Continuous".to_owned(),
                description: None,
                feature_flag_key: "srm_flag".to_owned(),
                metric_type: ExperimentMetricType::Continuous,
                goal_event: "purchase".to_owned(),
                goal_property: Some("revenue".to_owned()),
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Draft,
                alpha: 0.05,
                min_sample_size: 20,
                start_at: Some(now - Duration::hours(2)),
                end_at: None,
            },
            now,
        )
        .unwrap();

    // Update status to Completed -> auto-sets end_at!
    let patched = storage
        .update_experiment(
            pid,
            cont_exp.id,
            &UpdateExperimentInput {
                status: Some(ExperimentStatus::Completed),
                ..Default::default()
            },
            now + Duration::hours(1),
        )
        .unwrap();
    assert_eq!(patched.status, ExperimentStatus::Completed);
    assert!(patched.end_at.is_some());

    // Heavily skewed exposures: 300 control vs 100 variant_a (severe SRM!),
    // yet EQUAL 50 converting users in each bucket!
    // Under AvgPerUser, converters are 50 vs 50 (looks balanced!), so ONLY checking
    // actual exposures (300 vs 100) catches the SRM!
    let mut srm_events = Vec::new();
    for (variant, exp_n, rev) in [("control", 300usize, 10.0), ("variant_a", 100usize, 30.0)] {
        for i in 0..exp_n {
            let did = format!("srm_{variant}_{i}");
            let mut ep = PropertyMap::new();
            ep.insert("$feature_flag".into(), json!("srm_flag"));
            ep.insert("$feature_flag_response".into(), json!(variant));
            srm_events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(exp_start.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: ep,
                set: None,
                set_once: None,
            });
            if i < 50 {
                let mut gp = PropertyMap::new();
                gp.insert("revenue".into(), json!(rev + (i % 5) as f64));
                srm_events.push(IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "purchase".to_owned(),
                    distinct_id: did,
                    timestamp: Some((exp_start + Duration::minutes(2)).to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(2),
                    properties: gp,
                    set: None,
                    set_once: None,
                });
            }
        }
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: srm_events,
            },
            now,
        )
        .unwrap();

    let sum_res = storage
        .compute_experiment_results(
            pid,
            cont_exp.id,
            &ExperimentResultsQuery {
                aggregation: ExperimentContinuousAggregation::SumPerUser,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    let avg_res = storage
        .compute_experiment_results(
            pid,
            cont_exp.id,
            &ExperimentResultsQuery {
                aggregation: ExperimentContinuousAggregation::AvgPerUser,
                ..Default::default()
            },
            now,
        )
        .unwrap();

    match (sum_res.stats, avg_res.stats) {
        (ExperimentStatsPayload::Continuous(s), ExperimentStatsPayload::Continuous(a)) => {
            assert!(
                s.srm.srm_detected,
                "300 vs 100 MUST detect SRM in SumPerUser"
            );
            assert!(
                a.srm.srm_detected,
                "300 vs 100 MUST STILL detect SRM in AvgPerUser even with 50 vs 50 converters!"
            );
            assert!((s.srm.chi_squared - a.srm.chi_squared).abs() < 1e-9);
            let a_ctrl = a.variants.iter().find(|v| v.key == "control").unwrap();
            let a_var = a.variants.iter().find(|v| v.key == "variant_a").unwrap();
            assert_eq!(a_ctrl.count, 50);
            assert_eq!(a_var.count, 50);
            assert!((a_ctrl.mean - 12.0).abs() < 1e-9);
            assert!((a_var.mean - 32.0).abs() < 1e-9);
            assert_eq!(a_var.status, SignificanceStatus::SignificantPositive);
        }
        _ => panic!("expected continuous payloads"),
    }

    assert!(storage.delete_experiment(pid, cont_exp.id).unwrap());
    assert!(storage.get_experiment(pid, cont_exp.id).unwrap().is_none());
}

#[test]
fn explorer_kway_cursor_pagination_across_same_ms_ties_and_person_merge_redirect() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // Insert 35 events across 3 event names sharing ONLY 2 exact timestamps
    // so multiple page boundaries cut right through massive same-millisecond ties!
    let t1 = now - Duration::seconds(10);
    let t2 = now - Duration::seconds(5);
    let mut expected_uuids = HashSet::new();
    let mut events = Vec::new();
    let names = ["ev_alpha", "ev_beta", "ev_gamma"];

    for i in 0..35 {
        let uuid = Uuid::now_v7();
        expected_uuids.insert(uuid);
        let ts = if i < 18 { t1 } else { t2 };
        events.push(IngestEvent {
            uuid: Some(uuid),
            event: names[i % 3].to_owned(),
            distinct_id: if i < 10 { "anon_old" } else { "user_new" }.to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: events,
            },
            now,
        )
        .unwrap();

    // Paginate unfiltered K-way Events Explorer with small page size = 4!
    let mut seen_uuids = Vec::new();
    let mut cursor = None;
    let mut prev_ts = i64::MAX;
    loop {
        let page = storage
            .list_events(
                pid,
                &EventsExplorerQuery {
                    limit: Some(4),
                    cursor,
                    ..Default::default()
                },
            )
            .unwrap();
        for ev in &page.items {
            assert!(
                ev.ts_ms <= prev_ts,
                "events must be non-increasing by ts_ms"
            );
            prev_ts = ev.ts_ms;
            seen_uuids.push(ev.uuid);
        }
        if !page.has_more {
            assert!(page.next_cursor.is_none());
            break;
        }
        cursor = page.next_cursor;
        assert!(cursor.is_some());
    }

    assert_eq!(
        seen_uuids.len(),
        35,
        "K-way cursor pagination MUST yield every single event without skips or duplicates"
    );
    let unique_seen: HashSet<Uuid> = seen_uuids.into_iter().collect();
    assert_eq!(unique_seen, expected_uuids);

    // Also paginate single-event filter across ties
    let mut alpha_seen = HashSet::new();
    let mut cursor = None;
    loop {
        let page = storage
            .list_events(
                pid,
                &EventsExplorerQuery {
                    event: Some("ev_alpha".to_owned()),
                    limit: Some(3),
                    cursor,
                    ..Default::default()
                },
            )
            .unwrap();
        for ev in &page.items {
            assert_eq!(ev.event, "ev_alpha");
            assert!(
                alpha_seen.insert(ev.uuid),
                "duplicate event in filtered page"
            );
        }
        if !page.has_more {
            break;
        }
        cursor = page.next_cursor;
    }
    assert_eq!(alpha_seen.len(), 12);

    // Record old person_id for `anon_old`, then merge `anon_old` -> `user_new`
    let old_anon_pid: i64 = storage
        .with_reader(|conn| {
            let id: i64 = conn.query_row(
                "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = 'anon_old'",
                [pid],
                |r| r.get(0),
            )?;
            Ok(id)
        })
        .unwrap();

    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!("anon_old"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: "user_new".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(99),
                    properties: id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    // get_person(old_anon_pid) MUST follow person_merges redirect to surviving `user_new`!
    let detail = storage
        .get_person(pid, old_anon_pid, 50)
        .unwrap()
        .expect("merged old_person_id must redirect to surviving person");
    assert_ne!(detail.person.id, old_anon_pid);
    assert!(detail.person.is_identified);
    assert!(detail.person.distinct_ids.contains(&"anon_old".to_owned()));
    assert!(detail.person.distinct_ids.contains(&"user_new".to_owned()));
    assert_eq!(detail.recent_events.len(), 36);
}

#[test]
fn auth_atomic_initial_admin_user_api_keys_and_sessions() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // 1. Concurrent 8-thread race on `create_initial_admin_user`: STRICTLY 1 succeeds, 7 get Conflict!
    let storage_arc = Arc::new(storage.clone());
    let barrier = Arc::new(Barrier::new(8));
    let mut handles = Vec::new();
    for i in 0..8 {
        let s = Arc::clone(&storage_arc);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            s.create_initial_admin_user(
                &format!("admin_{i}@ratata.local"),
                "$argon2id$dummyhash",
                Some("Admin"),
                now,
            )
        }));
    }
    let mut ok_count = 0usize;
    let mut conflict_count = 0usize;
    for h in handles {
        match h.join().unwrap() {
            Ok(_) => ok_count += 1,
            Err(StorageError::Conflict(_)) => conflict_count += 1,
            Err(other) => panic!("unexpected error in initial admin race: {other:?}"),
        }
    }
    assert_eq!(
        ok_count, 1,
        "strictly 1 thread must win initial admin setup"
    );
    assert_eq!(conflict_count, 7, "all other 7 threads must get Conflict");
    assert_eq!(storage.count_admin_users().unwrap(), 1);

    // 2. API key generation, constant-time verification, public project_id constraint, and revocation
    let pk_gen = generate_api_key(ApiKeyType::Public);
    assert!(pk_gen.raw_key.starts_with("rat_pk_"));
    assert!(format!("{pk_gen:?}").contains("[REDACTED]"));

    // Public key without project_id MUST fail validation
    assert!(matches!(
        storage.create_api_key(
            &CreateApiKeyInput {
                project_id: None,
                key_type: ApiKeyType::Public,
                name: "Bad PK".to_owned(),
                key_prefix: pk_gen.key_prefix.clone(),
                key_last4: pk_gen.key_last4.clone(),
                key_hash: pk_gen.key_hash,
            },
            now,
        ),
        Err(StorageError::InvalidInput(_))
    ));

    let pk_rec = storage
        .create_api_key(
            &CreateApiKeyInput {
                project_id: Some(pid),
                key_type: ApiKeyType::Public,
                name: "Web SDK Key".to_owned(),
                key_prefix: pk_gen.key_prefix.clone(),
                key_last4: pk_gen.key_last4.clone(),
                key_hash: pk_gen.key_hash,
            },
            now,
        )
        .unwrap();

    let verified = storage.verify_api_key(&pk_gen.raw_key).unwrap().unwrap();
    assert_eq!(verified.id, pk_rec.id);
    assert_eq!(verified.key_type, ApiKeyType::Public);
    assert_eq!(verified.project_id, Some(pid));

    // Wrong key returns None
    assert!(storage.verify_api_key("rat_pk_wrong").unwrap().is_none());

    // Revoke immediately blocks verification
    assert!(storage.revoke_api_key(pid, pk_rec.id, now).unwrap());
    assert!(storage.verify_api_key(&pk_gen.raw_key).unwrap().is_none());
    assert!(storage.list_api_keys(pid, false).unwrap().is_empty());
    assert_eq!(storage.list_api_keys(pid, true).unwrap().len(), 1);
}

#[test]
fn warehouse_crud_sync_state_runs_and_table_drop() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    let src = storage
        .create_warehouse_source(
            pid,
            &CreateWarehouseSourceInput {
                name: "crm_pg".to_owned(),
                host: "db.internal".to_owned(),
                port: 5432,
                database_name: "appdb".to_owned(),
                username: "ratata_ro".to_owned(),
                ssl_mode: "require".to_owned(),
                dsn_encrypted: vec![1, 2, 3, 4, 5, 6, 7, 8],
                schema_name: "public".to_owned(),
                tables_config_json: r#"[{"table":"accounts","mode":"incremental"}]"#.to_owned(),
                sync_interval_secs: 1800,
                enabled: true,
            },
            now,
        )
        .unwrap();
    assert_eq!(src.name, "crm_pg");
    assert_eq!(src.host, "db.internal");

    // Ciphertext MUST be redacted in Debug output!
    let with_ct = storage.get_warehouse_source(pid, src.id).unwrap().unwrap();
    assert!(format!("{with_ct:?}").contains("[REDACTED]"));
    assert_eq!(with_ct.dsn_encrypted, vec![1, 2, 3, 4, 5, 6, 7, 8]);

    // Partial update
    let updated = storage
        .update_warehouse_source(
            pid,
            src.id,
            &UpdateWarehouseSourceInput {
                sync_interval_secs: Some(900),
                enabled: Some(false),
                ..Default::default()
            },
            now + Duration::minutes(1),
        )
        .unwrap();
    assert_eq!(updated.sync_interval_secs, 900);
    assert!(!updated.enabled);

    // Reject empty ciphertext on update_warehouse_source (matching create_warehouse_source!)
    let empty_dsn_err = storage.update_warehouse_source(
        pid,
        src.id,
        &UpdateWarehouseSourceInput {
            dsn_encrypted: Some(Vec::new()),
            ..Default::default()
        },
        now + Duration::minutes(2),
    );
    assert!(
        matches!(empty_dsn_err, Err(StorageError::InvalidInput(_))),
        "expected InvalidInput on empty dsn_encrypted update, got {empty_dsn_err:?}"
    );
    // Original ciphertext must remain intact!
    let after_rejected_update = storage.get_warehouse_source(pid, src.id).unwrap().unwrap();
    assert_eq!(
        after_rejected_update.dsn_encrypted,
        vec![1, 2, 3, 4, 5, 6, 7, 8]
    );

    // Create actual synced table `wh_crm_pg_accounts` via with_core_writer hook (as ratata-pgsync does!)
    storage
        .with_core_writer(|conn| {
            conn.execute_batch(
                "CREATE TABLE wh_crm_pg_accounts (id INTEGER PRIMARY KEY, mrr REAL);
                 INSERT INTO wh_crm_pg_accounts VALUES (1, 99.5);",
            )?;
            Ok(())
        })
        .unwrap();

    storage
        .upsert_warehouse_table_sync_state(&WarehouseTableSyncState {
            source_id: src.id,
            project_id: pid,
            pg_schema: "public".to_owned(),
            pg_table: "accounts".to_owned(),
            sqlite_table: "wh_crm_pg_accounts".to_owned(),
            relation_type: "table".to_owned(),
            sync_mode: "incremental".to_owned(),
            cursor_column: Some("updated_at".to_owned()),
            last_cursor_value: Some("2026-12-21T12:00:00Z".to_owned()),
            primary_key_json: r#"["id"]"#.to_owned(),
            columns_json: r#"[{"name":"id","type":"INTEGER"},{"name":"mrr","type":"REAL"}]"#
                .to_owned(),
            row_count: 1,
            last_synced_at: Some(now),
            last_status: Some("ok".to_owned()),
            last_error: None,
        })
        .unwrap();

    let run_id = storage
        .start_warehouse_sync_run(
            src.id,
            pid,
            "accounts",
            "wh_crm_pg_accounts",
            "incremental",
            now,
        )
        .unwrap();
    storage
        .finish_warehouse_sync_run(
            run_id,
            "succeeded",
            1,
            Some("2026-12-21T12:00:00Z"),
            None,
            now + Duration::seconds(2),
        )
        .unwrap();

    let tables = storage.list_synced_warehouse_tables(pid).unwrap();
    assert_eq!(tables.len(), 1);
    assert_eq!(tables[0].sqlite_table, "wh_crm_pg_accounts");
    assert_eq!(tables[0].row_count, 1);

    let runs = storage.list_warehouse_sync_runs(src.id, 10).unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].status, "succeeded");

    // Delete with drop_tables=true MUST drop `wh_crm_pg_accounts`!
    assert!(storage.delete_warehouse_source(pid, src.id, true).unwrap());
    let table_exists: i64 = storage
        .with_reader(|conn| {
            let c: i64 = conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='wh_crm_pg_accounts'",
                [],
                |r| r.get(0),
            )?;
            Ok(c)
        })
        .unwrap();
    assert_eq!(table_exists, 0);
}

#[test]
fn trends_all_math_modes_breakdowns_and_group_seeding() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // Seed B2B groups via seed_groups_batch
    let (gti, group_ids) = storage
        .seed_groups_batch(
            pid,
            "company",
            &[
                SeedGroupRow {
                    group_key: "acme".to_owned(),
                    properties_json: r#"{"tier":"enterprise"}"#.to_owned(),
                    created_at_ms: now.timestamp_millis(),
                    updated_at_ms: now.timestamp_millis(),
                },
                SeedGroupRow {
                    group_key: "beta".to_owned(),
                    properties_json: r#"{"tier":"starter"}"#.to_owned(),
                    created_at_ms: now.timestamp_millis(),
                    updated_at_ms: now.timestamp_millis(),
                },
            ],
        )
        .unwrap();
    assert_eq!(gti, 0);
    assert_eq!(group_ids.len(), 2);

    let groups_page = storage
        .list_groups(
            pid,
            &GroupsExplorerQuery {
                group_type: Some("company".to_owned()),
                ..Default::default()
            },
        )
        .unwrap();
    assert_eq!(groups_page.items.len(), 2);

    // Ingest 5 purchase events on the same day with amounts [10, 20, 30, 40, 50]
    let amounts = [10.0, 20.0, 30.0, 40.0, 50.0];
    let mut batch_events = Vec::new();
    for (i, &amt) in amounts.iter().enumerate() {
        let mut props = PropertyMap::new();
        props.insert("amount".into(), json!(amt));
        props.insert("region".into(), json!(if i < 3 { "us" } else { "eu" }));
        props.insert(
            "$groups".into(),
            json!({"company": if i < 3 { "acme" } else { "beta" }}),
        );
        batch_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "purchase".to_owned(),
            distinct_id: format!("buyer_{}", i % 3),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: props,
            set: None,
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: batch_events,
            },
            now,
        )
        .unwrap();

    let range = DateRange::new(
        now.timestamp_millis() - 1_000,
        now.timestamp_millis() + 1_000,
    )
    .unwrap();

    let run_math = |math: TrendsMath, prop: Option<&str>| {
        storage
            .query_trends(
                pid,
                &TrendsQuery {
                    event: Some("purchase".to_owned()),
                    range,
                    interval: TimeInterval::Day,
                    math,
                    math_group_type_index: Some(0),
                    math_property: prop.map(ToOwned::to_owned),
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![],
                },
                now,
            )
            .unwrap()
            .series[0]
            .data[0]
    };

    assert_eq!(run_math(TrendsMath::Total, None), 5.0);
    assert_eq!(run_math(TrendsMath::UniqueUsers, None), 3.0);
    assert_eq!(run_math(TrendsMath::UniqueGroups, None), 2.0);
    assert_eq!(run_math(TrendsMath::Sum, Some("amount")), 150.0);
    assert_eq!(run_math(TrendsMath::Avg, Some("amount")), 30.0);
    assert_eq!(run_math(TrendsMath::Min, Some("amount")), 10.0);
    assert_eq!(run_math(TrendsMath::Max, Some("amount")), 50.0);
    // R-7 percentiles on [10, 20, 30, 40, 50]: p50=30.0, p90=46.0, p99=49.6
    assert!((run_math(TrendsMath::P50, Some("amount")) - 30.0).abs() < 1e-9);
    assert!((run_math(TrendsMath::P90, Some("amount")) - 46.0).abs() < 1e-9);
    assert!((run_math(TrendsMath::P99, Some("amount")) - 49.6).abs() < 1e-9);

    // Group breakdown (`tier`: enterprise -> 3 events, starter -> 2 events) + Event filter
    let bd_res = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("purchase".to_owned()),
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Total,
                math_group_type_index: None,
                math_property: None,
                breakdown: Some("tier".to_owned()),
                breakdown_type: BreakdownType::Group,
                breakdown_group_type_index: Some(0),
                breakdown_limit: Some(10),
                filters: vec![AnalyticsPropertyFilter {
                    key: "amount".to_owned(),
                    value: Some(json!(20)),
                    operator: PropertyOperator::Gte,
                    scope: AnalyticsFilterScope::Event,
                    negation: false,
                    group_type_index: None,
                }],
            },
            now,
        )
        .unwrap();
    let by_tier: BTreeMap<String, f64> = bd_res
        .series
        .into_iter()
        .map(|s| (s.breakdown_value.unwrap(), s.total))
        .collect();
    // Amounts >= 20: [20(acme), 30(acme), 40(beta), 50(beta)] -> enterprise: 2, starter: 2
    assert_eq!(by_tier.get("enterprise"), Some(&2.0));
    assert_eq!(by_tier.get("starter"), Some(&2.0));

    // Also check Week & Month intervals
    let week_res = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("purchase".to_owned()),
                range,
                interval: TimeInterval::Week,
                math: TrendsMath::Total,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(week_res.series[0].total, 5.0);

    let month_res = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("purchase".to_owned()),
                range,
                interval: TimeInterval::Month,
                math: TrendsMath::Total,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(month_res.labels, vec!["2026-12".to_owned()]);
    assert_eq!(month_res.series[0].total, 5.0);
}

#[test]
fn coalesced_multi_project_ingest_group_funnels_cyclic_cohorts_and_wal_concurrency() {
    let (_dir, storage, pid1, now) = setup_storage_and_project();
    let proj2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Second Project".to_owned(),
                slug: Some("second-project".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();

    // 1. Multi-project coalesced ingest: same UUID across different projects MUST both be accepted,
    //    while same UUID within the same project across coalesced batches MUST deduplicate!
    let shared_uuid = Uuid::now_v7();
    let b1 = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(shared_uuid),
            event: "step_one".to_owned(),
            distinct_id: "u1".to_owned(),
            timestamp: Some((now - Duration::seconds(20)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: json!({"$groups": {"company": "acme"}})
                .as_object()
                .unwrap()
                .clone(),
            set: None,
            set_once: None,
        }],
    };
    let b2_dup_p1 = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![
            IngestEvent {
                uuid: Some(shared_uuid), // dup in pid1!
                event: "step_one".to_owned(),
                distinct_id: "u1".to_owned(),
                timestamp: Some((now - Duration::seconds(20)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_two".to_owned(),
                distinct_id: "u2".to_owned(), // DIFFERENT person, SAME company=acme!
                timestamp: Some((now - Duration::seconds(10)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: json!({"$groups": {"company": "acme"}})
                    .as_object()
                    .unwrap()
                    .clone(),
                set: None,
                set_once: None,
            },
        ],
    };
    let b3_p2 = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(shared_uuid), // SAME uuid, DIFFERENT project -> MUST accept!
            event: "step_one".to_owned(),
            distinct_id: "u1".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        }],
    };

    let resps = storage
        .ingest_batches_coalesced(&[(pid1, &b1), (pid1, &b2_dup_p1), (proj2.id, &b3_p2)], now)
        .unwrap();
    assert_eq!(resps[0].accepted, 1);
    assert_eq!(resps[0].deduplicated, 0);
    assert_eq!(resps[1].accepted, 1);
    assert_eq!(resps[1].deduplicated, 1);
    assert_eq!(resps[2].accepted, 1);
    assert_eq!(resps[2].deduplicated, 0);

    // 2. Group-aggregated funnel across Ordered / Strict / Unordered:
    //    u1 fired step_one and u2 fired step_two, both in company=acme ->
    //    Person-level conversion = 0, Group-level conversion = 1 across ALL 3 modes!
    let range = DateRange::new(
        (now - Duration::minutes(1)).timestamp_millis(),
        (now + Duration::minutes(1)).timestamp_millis(),
    )
    .unwrap();
    for mode in [
        ratata_storage::FunnelOrderType::Ordered,
        ratata_storage::FunnelOrderType::Strict,
        ratata_storage::FunnelOrderType::Unordered,
    ] {
        let group_funnel = storage
            .query_funnel(
                pid1,
                &ratata_storage::FunnelQuery {
                    steps: vec![
                        ratata_storage::FunnelStepSpec {
                            event: "step_one".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                        ratata_storage::FunnelStepSpec {
                            event: "step_two".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                    ],
                    range,
                    order_type: mode,
                    window_seconds: 300,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    aggregation_group_type_index: Some(0),
                    filters: vec![],
                },
                now,
            )
            .unwrap();
        assert_eq!(group_funnel.steps[0].count, 1, "mode={mode:?}");
        assert_eq!(group_funnel.steps[1].count, 1, "mode={mode:?}");
    }

    // 3. Cycle-safe dynamic cohort evaluation (A -> B -> A must NEVER stack-overflow!)
    let cohort_a = storage
        .create_cohort(
            pid1,
            &CreateCohortInput {
                name: "Cycle A".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition::default(),
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    let cohort_b = storage
        .create_cohort(
            pid1,
            &CreateCohortInput {
                name: "Cycle B".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::InCohort {
                        cohort_id: cohort_a.id,
                        negated: false,
                    }],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    // Manually point Cohort A -> Cohort B to create an adversarial cycle in DB
    let cyclic_def = serde_json::to_string(&CohortDefinition {
        logic: CohortLogic::And,
        rules: vec![CohortRule::InCohort {
            cohort_id: cohort_b.id,
            negated: false,
        }],
    })
    .unwrap();
    storage
        .with_core_writer(|conn| {
            conn.execute(
                "UPDATE cohorts SET definition_json = ?1 WHERE id = ?2",
                rusqlite::params![cyclic_def, cohort_a.id],
            )?;
            Ok(())
        })
        .unwrap();
    let cyclic_count = storage.recompute_cohort(pid1, cohort_a.id, now).unwrap();
    assert_eq!(cyclic_count, 0);

    // 4. Multi-threaded WAL concurrency: 6 reader threads (> reader_pool_size=4 to exercise Condvar!)
    //    concurrently querying while 1 writer thread ingests 10 batches.
    let barrier = Arc::new(Barrier::new(7));
    let mut handles = Vec::new();
    {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            for batch_i in 0..10 {
                let evs: Vec<IngestEvent> = (0..5)
                    .map(|j| IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "concurrent_ev".to_owned(),
                        distinct_id: format!("cu_{batch_i}_{j}"),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(j as u64),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    })
                    .collect();
                s.ingest_batch(
                    pid1,
                    &IngestBatch {
                        api_key: None,
                        sent_at: None,
                        batch: evs,
                    },
                    now,
                )
                .unwrap();
            }
        }));
    }
    for _ in 0..6 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            for _ in 0..15 {
                let _ = s
                    .list_events(
                        pid1,
                        &EventsExplorerQuery {
                            limit: Some(10),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                let _ = s
                    .query_overview(
                        pid1,
                        &ratata_storage::OverviewQuery {
                            range,
                            top_events_limit: Some(5),
                        },
                    )
                    .unwrap();
            }
        }));
    }
    for h in handles {
        h.join().expect("WAL concurrency thread must not panic");
    }
}

#[test]
fn merged_person_id_is_never_reused_for_subsequent_new_persons() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // Batch 1: Create user_c (id=1, identified) and anon_4 (id=2, anonymous)
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "user_c".to_owned(),
                        timestamp: Some((now - Duration::seconds(30)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "anon_4".to_owned(),
                        timestamp: Some((now - Duration::seconds(20)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    // Batch 2: Merge anon_4 (id=2) into user_c (id=1), THEN capture brand-new anon_1 in the SAME batch!
    // SQLite AUTOINCREMENT must allocate id=3 (NEVER reuse deleted id=2!).
    let anon1_uuid = Uuid::now_v7();
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!("anon_4"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "user_c".to_owned(),
                        timestamp: Some((now - Duration::seconds(10)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(3),
                        properties: id_props,
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(anon1_uuid),
                        event: "$pageview".to_owned(),
                        distinct_id: "anon_1".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(4),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    let (anon1_pid, anon1_event_pid): (i64, i64) = storage
        .with_reader(|conn| {
            let p: i64 = conn.query_row(
                "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = 'anon_1'",
                [pid],
                |r| r.get(0),
            )?;
            let ev_p: i64 = conn.query_row(
                "SELECT person_id FROM events_db.events WHERE project_id = ?1 AND uuid = ?2",
                rusqlite::params![pid, anon1_uuid.as_bytes().as_slice()],
                |r| r.get(0),
            )?;
            Ok((p, ev_p))
        })
        .unwrap();

    assert_eq!(
        anon1_pid, 3,
        "deleted merged person_id 2 must NOT be reused"
    );
    assert_eq!(
        anon1_event_pid, anon1_pid,
        "anon_1's event must belong to anon_1 (id=3), NOT be remapped to user_c (id=1)"
    );
    // And get_person(2) redirects to user_c (id=1), while get_person(3) returns anon_1!
    assert_eq!(
        storage.get_person(pid, 2, 10).unwrap().unwrap().person.id,
        1
    );
    assert_eq!(
        storage.get_person(pid, 3, 10).unwrap().unwrap().person.id,
        3
    );
}

#[test]
fn offline_out_of_order_ingest_updates_event_names_first_seen_and_wildcard_trends() {
    let (_dir, storage, pid, _) = setup_storage_and_project();
    let day1 = DateTime::parse_from_rfc3339("2026-06-01T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day2 = DateTime::parse_from_rfc3339("2026-06-02T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day10 = DateTime::parse_from_rfc3339("2026-06-10T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day11 = DateTime::parse_from_rfc3339("2026-06-11T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);

    let make_ev = |name: &str, did: &str, ts: DateTime<Utc>, amount: f64| {
        let mut props = PropertyMap::new();
        props.insert("amount".into(), json!(amount));
        props.insert("channel".into(), json!("mobile"));
        IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: name.to_owned(),
            distinct_id: did.to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: props,
            set: None,
            set_once: None,
        }
    };

    // Case 1: Single batch with out-of-order timestamps [Day 10, Day 1] for brand-new "purchase"
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev("purchase", "u_single_late", day10, 10.0),
                    make_ev("purchase", "u_single_early", day1, 99.0),
                ],
            },
            day11,
        )
        .unwrap();

    // Case 2: Multi-batch offline reconnection hitting shared `caches.event_names`:
    //   Batch A populates caches.event_names for "checkout" at Day 10.
    //   Batch B reconnects offline with [Day 1, Day 11] for "checkout".
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![make_ev("checkout", "u_multi_d10", day10, 20.0)],
            },
            day11,
        )
        .unwrap();
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev("checkout", "u_multi_d1", day1, 51.0),
                    make_ev("checkout", "u_multi_d11", day11, 30.0),
                ],
            },
            day11,
        )
        .unwrap();

    // Verify exact event_names.(first_seen_ms, last_seen_ms) for BOTH event names
    let (p_first, p_last, c_first, c_last): (i64, i64, i64, i64) = storage
        .with_reader(|conn| {
            let p: (i64, i64) = conn.query_row(
                "SELECT first_seen_ms, last_seen_ms FROM event_names WHERE project_id = ?1 AND name = 'purchase'",
                [pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let c: (i64, i64) = conn.query_row(
                "SELECT first_seen_ms, last_seen_ms FROM event_names WHERE project_id = ?1 AND name = 'checkout'",
                [pid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            Ok((p.0, p.1, c.0, c.1))
        })
        .unwrap();
    assert_eq!(p_first, day1.timestamp_millis());
    assert_eq!(p_last, day10.timestamp_millis());
    assert_eq!(c_first, day1.timestamp_millis());
    assert_eq!(c_last, day11.timestamp_millis());

    // Query wildcard trends over [Day 1 00:00, Day 2 23:59]: MUST include BOTH backfilled Day 1 events!
    let range = DateRange::new(
        (day1 - Duration::hours(12)).timestamp_millis(),
        (day2 + Duration::hours(11)).timestamp_millis(),
    )
    .unwrap();

    // 1. Wildcard Sum: 99.0 + 51.0 = 150.0
    let sum_res = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: None,
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Sum,
                math_group_type_index: None,
                math_property: Some("amount".to_owned()),
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![],
            },
            day11,
        )
        .unwrap();
    assert_eq!(sum_res.series[0].data, vec![150.0, 0.0]);
    assert_eq!(sum_res.series[0].total, 150.0);

    // 2. Wildcard UniqueUsers (Week interval): 2 distinct users on Day 1
    let uniq_week = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: None,
                range,
                interval: TimeInterval::Week,
                math: TrendsMath::UniqueUsers,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![],
            },
            day11,
        )
        .unwrap();
    assert_eq!(uniq_week.series[0].total, 2.0);

    // 3. Wildcard filtered Total: 2 mobile events on Day 1
    let filtered_total = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: None,
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Total,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![AnalyticsPropertyFilter {
                    key: "channel".to_owned(),
                    value: Some(json!("mobile")),
                    operator: PropertyOperator::Exact,
                    scope: AnalyticsFilterScope::Event,
                    negation: false,
                    group_type_index: None,
                }],
            },
            day11,
        )
        .unwrap();
    assert_eq!(filtered_total.series[0].data, vec![2.0, 0.0]);
    assert_eq!(filtered_total.series[0].total, 2.0);
}

#[test]
fn oversized_event_properties_rollback_leaves_zero_cross_db_split_brain() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    let count_all = || -> (i64, i64, i64, i64, i64, i64, i64) {
        storage
            .with_reader(|conn| {
                let persons: i64 =
                    conn.query_row("SELECT COUNT(*) FROM persons WHERE project_id = ?1", [pid], |r| {
                        r.get(0)
                    })?;
                let enames: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM event_names WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                let ev_rollups: i64 = conn.query_row(
                    "SELECT COALESCE(SUM(event_count), 0) FROM daily_event_rollups WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                let p_rollups: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM daily_person_rollups WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                let acq_rollups: i64 = conn.query_row(
                    "SELECT COALESCE(SUM(event_count), 0) FROM daily_acquisition_rollups WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                let events: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM events_db.events WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                let dedup: i64 = conn.query_row(
                    "SELECT COUNT(*) FROM events_db.event_dedup WHERE project_id = ?1",
                    [pid],
                    |r| r.get(0),
                )?;
                Ok((
                    persons,
                    enames,
                    ev_rollups,
                    p_rollups,
                    acq_rollups,
                    events,
                    dedup,
                ))
            })
            .unwrap()
    };

    let mut huge_props = PropertyMap::new();
    huge_props.insert("blob".into(), json!("A".repeat(4 * 1024 * 1024 + 1024)));

    // 1. Single-batch oversized event MUST fail with StorageError::Codec and leave ZERO rows anywhere!
    let single_oversized = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "oversized_single".to_owned(),
            distinct_id: "mallory_single".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: huge_props.clone(),
            set: None,
            set_once: None,
        }],
    };
    let err1 = storage.ingest_batch(pid, &single_oversized, now);
    assert!(
        matches!(err1, Err(StorageError::Codec(_))),
        "expected StorageError::Codec on >4 MiB properties, got {err1:?}"
    );
    assert_eq!(count_all(), (0, 0, 0, 0, 0, 0, 0));

    // 2. Coalesced multi-batch mixing a valid batch + an oversized batch MUST fail atomically
    //    with ZERO phantom rows in core.db or events.db!
    let valid_batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "signup".to_owned(),
                distinct_id: "alice".to_owned(),
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            },
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "purchase".to_owned(),
                distinct_id: "bob".to_owned(),
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            },
        ],
    };
    let oversized_batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "huge_ev".to_owned(),
            distinct_id: "mallory".to_owned(),
            timestamp: Some(now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(3),
            properties: huge_props,
            set: None,
            set_once: None,
        }],
    };
    let err2 =
        storage.ingest_batches_coalesced(&[(pid, &valid_batch), (pid, &oversized_batch)], now);
    assert!(
        matches!(err2, Err(StorageError::Codec(_))),
        "expected StorageError::Codec on coalesced >4 MiB payload, got {err2:?}"
    );
    assert_eq!(count_all(), (0, 0, 0, 0, 0, 0, 0));

    // Retrying ONLY the valid batch afterwards MUST succeed cleanly with exact counts (no double-counting!)
    let retry_ok = storage.ingest_batch(pid, &valid_batch, now).unwrap();
    assert_eq!(retry_ok.accepted, 2);
    assert_eq!(count_all(), (2, 2, 2, 2, 2, 2, 2));
}

#[test]
fn flag_evaluation_preserves_stored_initial_properties_and_ignores_illegal_anon_id() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // 1. Seed a person with BOTH explicit stored $initial_utm_source AND implied stored $initial_os / $initial_browser
    //    (only `$os` and `$browser` stored in persons.properties without explicit `$initial_os`/`$initial_browser`!).
    let seeded_pids = storage
        .seed_persons_batch(
            pid,
            &[SeedPersonRow {
                uuid: *Uuid::now_v7().as_bytes(),
                is_identified: true,
                distinct_ids: vec!["user_init".to_owned()],
                properties_json: json!({
                    "$initial_utm_source": "google",
                    "$os": "iOS",
                    "$browser": "Safari",
                    "plan": "free"
                })
                .to_string(),
                created_at_ms: now.timestamp_millis(),
                updated_at_ms: now.timestamp_millis(),
            }],
        )
        .unwrap();
    assert_eq!(seeded_pids.len(), 1);

    let make_prop_flag = |key: &str, prop_key: &str, prop_val: &str| {
        storage
            .create_feature_flag(
                pid,
                &CreateFlagInput {
                    key: key.to_owned(),
                    name: None,
                    active: true,
                    ensure_experience_continuity: false,
                    filters: FlagFilters {
                        groups: vec![FlagCondition {
                            properties: vec![PropertyFilter {
                                key: prop_key.to_owned(),
                                value: Some(json!(prop_val)),
                                operator: PropertyOperator::Exact,
                                filter_type: PropertyFilterType::Person,
                                negation: false,
                                group_type_index: None,
                            }],
                            rollout_percentage: Some(100.0),
                            variant: None,
                            aggregation_group_type_index: None,
                        }],
                        ..Default::default()
                    },
                },
                now,
            )
            .unwrap();
    };

    make_prop_flag("f_init_utm_google", "$initial_utm_source", "google");
    make_prop_flag("f_init_os_ios", "$initial_os", "iOS");
    make_prop_flag("f_init_browser_safari", "$initial_browser", "Safari");
    make_prop_flag("f_curr_os_android", "$os", "Android");
    make_prop_flag("f_curr_os_name_android", "$os_name", "Android");
    make_prop_flag("f_curr_plan_enterprise", "plan", "enterprise");

    // Request passes conflicting $initial_* AND conflicting base properties ($os, $browser, plan):
    let mut req_props = PropertyMap::new();
    req_props.insert("$initial_utm_source".into(), json!("tiktok"));
    req_props.insert("$initial_os".into(), json!("Linux"));
    req_props.insert("$initial_browser".into(), json!("Edge"));
    req_props.insert("$os".into(), json!("Android"));
    req_props.insert("$browser".into(), json!("Chrome"));
    req_props.insert("plan".into(), json!("enterprise"));

    let eval = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "user_init".to_owned(),
                person_properties: req_props,
                ..Default::default()
            },
            now,
        )
        .unwrap();

    // Stored explicit & implied $initial_* MUST be preserved!
    assert_eq!(
        eval.flags.get("f_init_utm_google"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval.flags.get("f_init_os_ios"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval.flags.get("f_init_browser_safari"),
        Some(&FlagValue::Bool(true))
    );
    // Transient non-initial request properties MUST still override!
    assert_eq!(
        eval.flags.get("f_curr_os_android"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval.flags.get("f_curr_os_name_android"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        eval.flags.get("f_curr_plan_enterprise"),
        Some(&FlagValue::Bool(true))
    );

    // 2. Illegal `anon_distinct_id` sentinel ("anonymous") MUST NOT bleed stored properties,
    //    cohort memberships, or experience continuity overrides into an unknown user!
    let mut vip_set = PropertyMap::new();
    vip_set.insert("vip_tier".into(), json!("platinum"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$pageview".to_owned(),
                    distinct_id: "anonymous".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: PropertyMap::new(),
                    set: Some(vip_set),
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    let anon_sentinel_pid: i64 = storage
        .with_reader(|conn| {
            let id: i64 = conn.query_row(
                "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = 'anonymous'",
                [pid],
                |r| r.get(0),
            )?;
            Ok(id)
        })
        .unwrap();

    let vip_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "VIP Static".to_owned(),
                description: None,
                is_static: true,
                definition: CohortDefinition::default(),
                static_person_ids: vec![anon_sentinel_pid],
            },
            now,
        )
        .unwrap();

    make_prop_flag("f_vip_prop", "vip_tier", "platinum");
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "f_vip_cohort".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: vip_cohort.id.to_string(),
                            value: Some(json!(vip_cohort.id)),
                            operator: PropertyOperator::Cohort,
                            filter_type: PropertyFilterType::Cohort,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "f_cont_guard".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "a".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "b".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    // Find a fresh unknown user whose natural variant for `f_cont_guard` differs from `"anonymous"`
    let anon_variant = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "anonymous".to_owned(),
                only_evaluate_flags: Some(vec!["f_cont_guard".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap()
        .flags
        .remove("f_cont_guard")
        .unwrap();
    let (fresh_user, expected_fresh_variant) = (0..200)
        .find_map(|i| {
            let candidate = format!("brand_new_user_{i}");
            let v = storage
                .evaluate_flags_for_request(
                    pid,
                    &FlagsEvaluateRequest {
                        distinct_id: candidate.clone(),
                        only_evaluate_flags: Some(vec!["f_cont_guard".to_owned()]),
                        ..Default::default()
                    },
                    now,
                )
                .unwrap()
                .flags
                .remove("f_cont_guard")
                .unwrap();
            (v != anon_variant).then_some((candidate, v))
        })
        .expect("find diverging fresh user");

    let eval_illegal = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: fresh_user,
                anon_distinct_id: Some("anonymous".to_owned()),
                only_evaluate_flags: Some(vec![
                    "f_vip_prop".to_owned(),
                    "f_vip_cohort".to_owned(),
                    "f_cont_guard".to_owned(),
                ]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        eval_illegal.flags.get("f_vip_prop"),
        Some(&FlagValue::Bool(false))
    );
    assert_eq!(
        eval_illegal.flags.get("f_vip_cohort"),
        Some(&FlagValue::Bool(false))
    );
    assert_eq!(
        eval_illegal.flags.get("f_cont_guard"),
        Some(&expected_fresh_variant)
    );
}

#[test]
fn trends_series_total_ignores_empty_buckets_and_ranks_breakdowns_accurately() {
    let (_dir, storage, pid, _) = setup_storage_and_project();
    let day1 = DateTime::parse_from_rfc3339("2026-07-01T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day2 = day1 + Duration::days(1);
    let day3 = day1 + Duration::days(2);
    let range = DateRange::new(
        (day1 - Duration::hours(12)).timestamp_millis(),
        (day3 + Duration::hours(11)).timestamp_millis(),
    )
    .unwrap();

    // 1. Unequal sample sizes + empty Day 3:
    //    Day 1: 100 events with val=10.0
    //    Day 2: 1 event with val=1000.0
    //    Day 3: empty
    let mut events = Vec::with_capacity(105);
    for i in 0..100 {
        let mut p = PropertyMap::new();
        p.insert("val".into(), json!(10.0));
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "weighted_metric".to_owned(),
            distinct_id: format!("u_{}", i % 10),
            timestamp: Some((day1 + Duration::seconds(i)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: p,
            set: None,
            set_once: None,
        });
    }
    {
        let mut p = PropertyMap::new();
        p.insert("val".into(), json!(1000.0));
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "weighted_metric".to_owned(),
            distinct_id: "u_whale".to_owned(),
            timestamp: Some(day2.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(101),
            properties: p,
            set: None,
            set_once: None,
        });
    }

    // 2. Negative values + empty Day 2 & Day 3 for Max/Min & breakdown ranking
    for (seg, val, ts) in [
        ("neg_lo", -5.0, day1),
        ("neg_hi", -1.0, day1),
        ("high_min_sparse", 500.0, day1),
        ("low_min_dense", 10.0, day1),
        ("low_min_dense", 20.0, day2),
        ("low_min_dense", 30.0, day3),
    ] {
        let mut p = PropertyMap::new();
        p.insert("score".into(), json!(val));
        p.insert("seg".into(), json!(seg));
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "scored".to_owned(),
            distinct_id: "u_s".to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: p,
            set: None,
            set_once: None,
        });
    }

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: events,
            },
            day3,
        )
        .unwrap();

    let run_weighted = |math: TrendsMath| {
        storage
            .query_trends(
                pid,
                &TrendsQuery {
                    event: Some("weighted_metric".to_owned()),
                    range,
                    interval: TimeInterval::Day,
                    math,
                    math_group_type_index: None,
                    math_property: Some("val".to_owned()),
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![],
                },
                day3,
            )
            .unwrap()
            .series
            .remove(0)
    };

    // True weighted Avg: (100 * 10.0 + 1000.0) / 101 = 2000 / 101 ≈ 19.801980198
    let avg_s = run_weighted(TrendsMath::Avg);
    assert_eq!(avg_s.data, vec![10.0, 1000.0, 0.0]);
    assert!(
        (avg_s.total - (2000.0 / 101.0)).abs() < 1e-9,
        "expected true weighted avg 2000/101, got {}",
        avg_s.total
    );

    // True Min ignoring empty Day 3: 10.0 (NOT 0.0!)
    let min_s = run_weighted(TrendsMath::Min);
    assert_eq!(min_s.data, vec![10.0, 1000.0, 0.0]);
    assert_eq!(min_s.total, 10.0);

    // True Max: 1000.0
    let max_s = run_weighted(TrendsMath::Max);
    assert_eq!(max_s.data, vec![10.0, 1000.0, 0.0]);
    assert_eq!(max_s.total, 1000.0);

    // True overall R-7 percentiles over 100×10.0 + 1×1000.0 (n=101 -> pos_p50=50 -> 10.0, pos_p90=90 -> 10.0, pos_p99=99 -> 10.0)
    assert_eq!(run_weighted(TrendsMath::P50).total, 10.0);
    assert_eq!(run_weighted(TrendsMath::P90).total, 10.0);
    assert_eq!(run_weighted(TrendsMath::P99).total, 10.0);

    // Negative Max on [Day 1: [-5.0], Day 2: empty, Day 3: empty] MUST be -5.0 (NOT 0.0!)
    let neg_max = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("scored".to_owned()),
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Max,
                math_group_type_index: None,
                math_property: Some("score".to_owned()),
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![AnalyticsPropertyFilter {
                    key: "seg".to_owned(),
                    value: Some(json!("neg_lo")),
                    operator: PropertyOperator::Exact,
                    scope: AnalyticsFilterScope::Event,
                    negation: false,
                    group_type_index: None,
                }],
            },
            day3,
        )
        .unwrap();
    assert_eq!(neg_max.series[0].data, vec![-5.0, 0.0, 0.0]);
    assert_eq!(neg_max.series[0].total, -5.0);

    // Breakdown ranking with breakdown_limit = Some(1) on TrendsMath::Min:
    // "high_min_sparse" ([500.0, empty, empty] -> total=500.0) MUST beat "low_min_dense" ([10.0, 20.0, 30.0] -> total=10.0)!
    let bd_min = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("scored".to_owned()),
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Min,
                math_group_type_index: None,
                math_property: Some("score".to_owned()),
                breakdown: Some("seg".to_owned()),
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: Some(1),
                filters: vec![],
            },
            day3,
        )
        .unwrap();
    assert_eq!(bd_min.series.len(), 1);
    assert_eq!(
        bd_min.series[0].breakdown_value.as_deref(),
        Some("high_min_sparse")
    );
    assert_eq!(bd_min.series[0].total, 500.0);

    // Breakdown ranking with breakdown_limit = Some(1) on TrendsMath::Max filtered to negative segments:
    // "neg_hi" (-1.0) MUST beat "neg_lo" (-5.0)!
    let bd_neg_max = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: Some("scored".to_owned()),
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::Max,
                math_group_type_index: None,
                math_property: Some("score".to_owned()),
                breakdown: Some("seg".to_owned()),
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: Some(1),
                filters: vec![AnalyticsPropertyFilter {
                    key: "score".to_owned(),
                    value: Some(json!(0.0)),
                    operator: PropertyOperator::Lt,
                    scope: AnalyticsFilterScope::Event,
                    negation: false,
                    group_type_index: None,
                }],
            },
            day3,
        )
        .unwrap();
    assert_eq!(bd_neg_max.series.len(), 1);
    assert_eq!(
        bd_neg_max.series[0].breakdown_value.as_deref(),
        Some("neg_hi")
    );
    assert_eq!(bd_neg_max.series[0].total, -1.0);
}

#[test]
fn strict_funnel_s0_without_s1_tie_breaks_breakdown_by_exact_event_order_key() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t = now - Duration::seconds(30);

    // Deterministic UUIDs with uuid_low < uuid_high for identical (ts_ms, seq) tie-breaking
    let uuid_low = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_0001);
    let uuid_high = Uuid::from_u128(0x0000_0000_0000_7000_8000_0000_0000_ffff);

    let make_ev = |uuid: Uuid, event: &str, did: &str, seq: u64, plan: &str| {
        let mut p = PropertyMap::new();
        p.insert("plan".into(), json!(plan));
        IngestEvent {
            uuid: Some(uuid),
            event: event.to_owned(),
            distinct_id: did.to_owned(),
            timestamp: Some(t.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(seq),
            properties: p,
            set: None,
            set_once: None,
        }
    };

    // u_only_a (S0 \ S1): fires A(seq=2, plan="pro") FIRST (lower rowid), then A(seq=1, plan="free") SECOND (higher rowid).
    // u_uuid_tie (S0 \ S1): fires A(seq=5, uuid_high, plan="enterprise") FIRST, then A(seq=5, uuid_low, plan="starter") SECOND.
    // u_other fires B so step 1 exists in event_names!
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev(Uuid::now_v7(), "A", "u_only_a", 2, "pro"),
                    make_ev(Uuid::now_v7(), "A", "u_only_a", 1, "free"),
                    make_ev(uuid_high, "A", "u_uuid_tie", 5, "enterprise"),
                    make_ev(uuid_low, "A", "u_uuid_tie", 5, "starter"),
                    make_ev(Uuid::now_v7(), "B", "u_other", 1, "ignored"),
                ],
            },
            now,
        )
        .unwrap();

    let range = DateRange::new(
        (t - Duration::seconds(10)).timestamp_millis(),
        (t + Duration::seconds(10)).timestamp_millis(),
    )
    .unwrap();

    for order_type in [FunnelOrderType::Ordered, FunnelOrderType::Strict] {
        let res = storage
            .query_funnel(
                pid,
                &FunnelQuery {
                    steps: vec![
                        FunnelStepSpec {
                            event: "A".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                        FunnelStepSpec {
                            event: "B".to_owned(),
                            name: None,
                            filters: vec![],
                        },
                    ],
                    range,
                    order_type,
                    window_seconds: 300,
                    breakdown: Some("plan".to_owned()),
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: Some(10),
                    aggregation_group_type_index: None,
                    filters: vec![],
                },
                now,
            )
            .unwrap();

        let bd_counts: BTreeMap<String, u64> = res
            .breakdowns
            .into_iter()
            .map(|b| (b.breakdown_value, b.steps[0].count))
            .collect();
        assert_eq!(
            bd_counts,
            BTreeMap::from([("free".to_owned(), 1), ("starter".to_owned(), 1)]),
            "mode={order_type:?} must attribute S0\\S1 actors to earliest EventOrderKey(ts_ms, seq, uuid)"
        );
    }
}

#[test]
fn concurrent_upsert_feature_flag_is_atomic_under_eight_thread_barrier() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let storage_arc = Arc::new(storage);
    let barrier = Arc::new(Barrier::new(8));

    let mut handles = Vec::new();
    for i in 0..8 {
        let s = Arc::clone(&storage_arc);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            s.upsert_feature_flag(
                pid,
                &CreateFlagInput {
                    key: "shared_race_flag".to_owned(),
                    name: Some(format!("Race writer {i}")),
                    active: true,
                    ensure_experience_continuity: false,
                    filters: FlagFilters::default(),
                },
                now + Duration::seconds(i),
            )
        }));
    }

    let mut ids = HashSet::new();
    for h in handles {
        let flag = h
            .join()
            .expect("thread must not panic")
            .expect("concurrent upsert_feature_flag must never return Conflict/NotFound");
        assert_eq!(flag.key, "shared_race_flag");
        ids.insert(flag.id);
    }

    assert_eq!(
        ids.len(),
        1,
        "all 8 concurrent upserts must converge on the exact same live flag id"
    );
    assert_eq!(storage_arc.list_feature_flags(pid, false).unwrap().len(), 1);
}

#[test]
fn rolling_retention_is_unbounded_and_independent_of_range_to_ms() {
    let (_dir, storage, pid, _) = setup_storage_and_project();
    let day0 = DateTime::parse_from_rfc3339("2026-08-01T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day2 = day0 + Duration::days(2);
    let day3 = day0 + Duration::days(3);
    let day5 = day0 + Duration::days(5);
    let now = day0 + Duration::days(10);

    let make_ev = |event: &str, did: &str, ts: DateTime<Utc>| IngestEvent {
        uuid: Some(Uuid::now_v7()),
        event: event.to_owned(),
        distinct_id: did.to_owned(),
        timestamp: Some(ts.to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: Some(1),
        properties: PropertyMap::new(),
        set: None,
        set_once: None,
    };

    // Cohort Day 0: u1, u2, u3 sign up on Day 0.
    // u1 returns Day 2, u2 returns Day 5, u3 never returns.
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev("signup", "u1", day0),
                    make_ev("signup", "u2", day0),
                    make_ev("signup", "u3", day0),
                    make_ev("active", "u1", day2),
                    make_ev("active", "u2", day5),
                ],
            },
            now,
        )
        .unwrap();

    let range_day0_only = DateRange::new(
        (day0 - Duration::hours(12)).timestamp_millis(),
        (day0 + Duration::hours(11)).timestamp_millis(),
    )
    .unwrap();
    let range_day0_to_day3 = DateRange::new(
        (day0 - Duration::hours(12)).timestamp_millis(),
        (day3 + Duration::hours(11)).timestamp_millis(),
    )
    .unwrap();

    let rolling_narrow = storage
        .query_retention(
            pid,
            &RetentionQuery {
                target_event: "signup".to_owned(),
                returning_event: Some("active".to_owned()),
                range: range_day0_only,
                period: TimeInterval::Day,
                periods_count: 3,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Rolling,
                filters: vec![],
            },
            now,
        )
        .unwrap();
    let rolling_wide = storage
        .query_retention(
            pid,
            &RetentionQuery {
                target_event: "signup".to_owned(),
                returning_event: Some("active".to_owned()),
                range: range_day0_to_day3,
                period: TimeInterval::Day,
                periods_count: 3,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Rolling,
                filters: vec![],
            },
            now,
        )
        .unwrap();

    assert_eq!(rolling_narrow.cohorts[0].counts, vec![3, 2, 2]);
    assert_eq!(rolling_wide.cohorts[0].counts, vec![3, 2, 2]);

    // Meanwhile Fixed retention MUST remain tightly exact: Day 0=3, Day 1=0, Day 2=1 (u1 only; u2 returned Day 5)
    let fixed_narrow = storage
        .query_retention(
            pid,
            &RetentionQuery {
                target_event: "signup".to_owned(),
                returning_event: Some("active".to_owned()),
                range: range_day0_only,
                period: TimeInterval::Day,
                periods_count: 3,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Fixed,
                filters: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(fixed_narrow.cohorts[0].counts, vec![3, 0, 1]);
}

#[test]
fn cohort_double_negation_timestamp_precision_and_explorer_row_value_pagination() {
    let (_dir, storage, pid, base_now) = setup_storage_and_project();
    // Use timestamp WITH sub-millisecond nanoseconds so create_cohort == get_cohort tests exact truncation!
    let now_with_nanos = base_now + Duration::nanoseconds(789_123);

    // Ingest 12 persons at identical updated_at_ms (2 in cohort, 10 outside) + 12 groups at identical updated_at_ms
    let mut events = Vec::new();
    for i in 0..12 {
        let mut set = PropertyMap::new();
        set.insert("vip".into(), json!(i < 2));
        events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "ping".to_owned(),
            distinct_id: format!("person_{i:02}"),
            timestamp: Some(base_now.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: Some(set),
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: events,
            },
            base_now,
        )
        .unwrap();

    let group_rows: Vec<SeedGroupRow> = (0..12)
        .map(|i| SeedGroupRow {
            group_key: format!("team_{i:02}"),
            properties_json: format!(r#"{{"tier":"t_{i}"}}"#),
            created_at_ms: base_now.timestamp_millis(),
            updated_at_ms: base_now.timestamp_millis(),
        })
        .collect();
    storage.seed_groups_batch(pid, "team", &group_rows).unwrap();

    // 1. Defensive #14: create_cohort(...) == get_cohort(...).unwrap() even when `now` has sub-ms nanos!
    let cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "VIPs".to_owned(),
                description: Some("Exact timestamp check".to_owned()),
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "vip".to_owned(),
                            value: Some(json!(true)),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            now_with_nanos,
        )
        .unwrap();
    let fetched = storage.get_cohort(pid, cohort.id).unwrap().unwrap();
    assert_eq!(cohort, fetched);
    assert_eq!(cohort.member_count, 2);

    // 2. Defensive #13: Double-negated cohort filter (NotIn + negation=true) uses XOR -> matches the 2 VIPs!
    let range = DateRange::new(
        (base_now - Duration::minutes(1)).timestamp_millis(),
        (base_now + Duration::minutes(1)).timestamp_millis(),
    )
    .unwrap();
    let run_cohort_filter = |operator: PropertyOperator, negation: bool| {
        storage
            .query_trends(
                pid,
                &TrendsQuery {
                    event: Some("ping".to_owned()),
                    range,
                    interval: TimeInterval::Day,
                    math: TrendsMath::Total,
                    math_group_type_index: None,
                    math_property: None,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    filters: vec![AnalyticsPropertyFilter {
                        key: cohort.id.to_string(),
                        value: Some(json!(cohort.id)),
                        operator,
                        scope: AnalyticsFilterScope::Cohort,
                        negation,
                        group_type_index: None,
                    }],
                },
                base_now,
            )
            .unwrap()
            .series[0]
            .total
    };
    assert_eq!(run_cohort_filter(PropertyOperator::Cohort, false), 2.0);
    assert_eq!(run_cohort_filter(PropertyOperator::Cohort, true), 10.0);
    assert_eq!(run_cohort_filter(PropertyOperator::NotIn, false), 10.0);
    assert_eq!(run_cohort_filter(PropertyOperator::NotIn, true), 2.0);

    // 3. Defensive #15: Row-value `(updated_at_ms, id) < (?3, ?4)` deep pagination across tied timestamps
    //    must yield all 12 persons and all 12 groups with 0 skips and 0 duplicates!
    let mut seen_persons = Vec::new();
    let mut p_cursor = None;
    loop {
        let page = storage
            .list_persons(
                pid,
                &PersonsExplorerQuery {
                    limit: Some(3),
                    cursor: p_cursor,
                    ..Default::default()
                },
            )
            .unwrap();
        for p in &page.items {
            seen_persons.push(p.id);
        }
        if !page.has_more {
            break;
        }
        p_cursor = page.next_cursor;
    }
    assert_eq!(seen_persons.len(), 12);
    assert_eq!(seen_persons.iter().collect::<HashSet<_>>().len(), 12);

    let mut seen_groups = Vec::new();
    let mut g_cursor = None;
    loop {
        let page = storage
            .list_groups(
                pid,
                &GroupsExplorerQuery {
                    group_type: Some("team".to_owned()),
                    limit: Some(3),
                    cursor: g_cursor,
                    ..Default::default()
                },
            )
            .unwrap();
        for g in &page.items {
            seen_groups.push(g.id);
        }
        if !page.has_more {
            break;
        }
        g_cursor = page.next_cursor;
    }
    assert_eq!(seen_groups.len(), 12);
    assert_eq!(seen_groups.iter().collect::<HashSet<_>>().len(), 12);
}

#[test]
fn flags_anon_distinct_id_enforces_person_merge_isolation() {
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // 1. Create continuity flag BEFORE Alice's $identify so persisted hash_key_overrides are seeded!
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "sticky_exp".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "treatment".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    // 2. Shared-device Alice identifies kiosk_anon_1 (is_identified = 1, role = "admin"),
    //    while `unident_anon` remains unidentified (is_identified = 0, role = "admin").
    let mut alice_set = PropertyMap::new();
    alice_set.insert("role".into(), json!("admin"));
    alice_set.insert("tier".into(), json!("enterprise"));

    let mut alice_id_props = PropertyMap::new();
    alice_id_props.insert("$anon_distinct_id".into(), json!("kiosk_anon_1"));

    let mut unident_set = PropertyMap::new();
    unident_set.insert("role".into(), json!("admin"));

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "kiosk_anon_1".to_owned(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "alice".to_owned(),
                        timestamp: Some((now + Duration::seconds(1)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: alice_id_props,
                        set: Some(alice_set),
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "unident_anon".to_owned(),
                        timestamp: Some((now + Duration::seconds(2)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(3),
                        properties: PropertyMap::new(),
                        set: Some(unident_set),
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    // 3. Create dynamic "Admins" cohort, admin_prop_flag, admin_cohort_flag, and a second continuity flag
    //    (created AFTER Alice's $identify so we test both persisted overrides AND in-flight fallback).
    let admins_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "Admins".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "role".to_owned(),
                            value: Some(json!("admin")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(admins_cohort.member_count, 2);

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "admin_prop_flag".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "role".to_owned(),
                            value: Some(json!("admin")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "admin_cohort_flag".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: admins_cohort.id.to_string(),
                            value: Some(json!(admins_cohort.id)),
                            operator: PropertyOperator::Cohort,
                            filter_type: PropertyFilterType::Cohort,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "sticky_exp_inflight".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: vec![
                            MultivariateVariant {
                                key: "control".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                            MultivariateVariant {
                                key: "treatment".to_owned(),
                                name: None,
                                rollout_percentage: 50.0,
                            },
                        ],
                    }),
                    ..Default::default()
                },
            },
            now,
        )
        .unwrap();

    let eval_single = |did: &str, flag: &str| {
        storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: did.to_owned(),
                    only_evaluate_flags: Some(vec![flag.to_owned()]),
                    ..Default::default()
                },
                now,
            )
            .unwrap()
            .flags
            .remove(flag)
            .unwrap()
    };

    let kiosk_sticky = eval_single("kiosk_anon_1", "sticky_exp");
    let kiosk_inflight = eval_single("kiosk_anon_1", "sticky_exp_inflight");

    // Pick fresh `bob` whose own variants differ from `kiosk_anon_1` on BOTH continuity flags
    let (bob, bob_own_sticky, bob_own_inflight) = (0..500)
        .find_map(|i| {
            let candidate = format!("bob_shared_{i}");
            let v1 = eval_single(&candidate, "sticky_exp");
            let v2 = eval_single(&candidate, "sticky_exp_inflight");
            (v1 != kiosk_sticky && v2 != kiosk_inflight).then_some((candidate, v1, v2))
        })
        .expect("find bob diverging from kiosk_anon_1 on both continuity flags");

    // 4a. Brand-new Bob in-flight with Alice's already-identified `kiosk_anon_1`:
    //     MUST NOT inherit Alice's stored properties, cohorts, OR continuity!
    let bob_inflight = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: bob.clone(),
                anon_distinct_id: Some("kiosk_anon_1".to_owned()),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        bob_inflight.flags.get("admin_prop_flag"),
        Some(&FlagValue::Bool(false)),
        "in-flight Bob must not inherit Alice's stored properties"
    );
    assert_eq!(
        bob_inflight.flags.get("admin_cohort_flag"),
        Some(&FlagValue::Bool(false)),
        "in-flight Bob must not inherit Alice's cohort memberships"
    );
    assert_eq!(
        bob_inflight.flags.get("sticky_exp"),
        Some(&bob_own_sticky),
        "in-flight Bob must not inherit Alice's persisted hash_key_overrides"
    );
    assert_eq!(
        bob_inflight.flags.get("sticky_exp_inflight"),
        Some(&bob_own_inflight),
        "in-flight Bob must not inherit Alice's in-flight continuity override"
    );

    // 4b. Ingest $identify(bob, kiosk_anon_1) -> MUST refuse merging into identified Alice!
    let mut bob_id_props = PropertyMap::new();
    bob_id_props.insert("$anon_distinct_id".into(), json!("kiosk_anon_1"));
    let id_resp = storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: bob.clone(),
                    timestamp: Some((now + Duration::seconds(3)).to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(4),
                    properties: bob_id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();
    assert!(
        id_resp
            .warnings
            .iter()
            .any(|w| w.contains("Refused to attach distinct_id to an already identified user")),
        "expected RefuseAlreadyIdentified warning, got {:?}",
        id_resp.warnings
    );

    // 4c. Post-refusal Bob (now exists as distinct person P_bob != P_alice) still passing `kiosk_anon_1`:
    //     MUST STILL NOT inherit Alice's properties, cohorts, OR continuity!
    let bob_post_refusal = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: bob.clone(),
                anon_distinct_id: Some("kiosk_anon_1".to_owned()),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        bob_post_refusal.flags.get("admin_prop_flag"),
        Some(&FlagValue::Bool(false))
    );
    assert_eq!(
        bob_post_refusal.flags.get("admin_cohort_flag"),
        Some(&FlagValue::Bool(false))
    );
    assert_eq!(
        bob_post_refusal.flags.get("sticky_exp"),
        Some(&bob_own_sticky),
        "post-refusal Bob must not have sticky_exp hijacked by Alice's kiosk_anon_1"
    );
    assert_eq!(
        bob_post_refusal.flags.get("sticky_exp_inflight"),
        Some(&bob_own_inflight)
    );

    // 4d. Alice herself (`AlreadySamePerson`: primary_pid == anon_pid) MUST retain her properties,
    //     cohorts, and persisted continuity both with and without `anon_distinct_id`, AND agree on
    //     post-identify continuity flags (`sticky_exp_inflight`)!
    let alice_with_anon = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "alice".to_owned(),
                anon_distinct_id: Some("kiosk_anon_1".to_owned()),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    let alice_without_anon = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "alice".to_owned(),
                anon_distinct_id: None,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        alice_with_anon.flags, alice_without_anon.flags,
        "AlreadySamePerson must evaluate identically with and without anon_distinct_id"
    );
    assert_eq!(
        alice_with_anon.flags.get("admin_prop_flag"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        alice_with_anon.flags.get("admin_cohort_flag"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(alice_with_anon.flags.get("sticky_exp"), Some(&kiosk_sticky));

    // 5. Illegal / unmergeable primary distinct_ids ("anonymous", "a\0b", >400 chars) paired with
    //    valid unidentified `unident_anon` MUST NOT inherit stored properties, cohorts, or continuity!
    let unident_sticky = eval_single("unident_anon", "sticky_exp");
    let long_primary_a = "x".repeat(401);
    let long_primary_b = "y".repeat(401);
    let illegal_primaries = [
        "anonymous",
        "null",
        "a\0b",
        long_primary_a.as_str(),
        long_primary_b.as_str(),
    ];
    let mut verified_diverging_continuity = false;
    for illegal_did in illegal_primaries {
        let own_sticky = eval_single(illegal_did, "sticky_exp");
        if own_sticky != unident_sticky {
            verified_diverging_continuity = true;
        }
        let eval_illegal = storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: illegal_did.to_owned(),
                    anon_distinct_id: Some("unident_anon".to_owned()),
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        assert_eq!(
            eval_illegal.flags.get("admin_prop_flag"),
            Some(&FlagValue::Bool(false)),
            "illegal primary '{illegal_did:?}' must not inherit unident_anon properties"
        );
        assert_eq!(
            eval_illegal.flags.get("admin_cohort_flag"),
            Some(&FlagValue::Bool(false)),
            "illegal primary '{illegal_did:?}' must not inherit unident_anon cohorts"
        );
        assert_eq!(
            eval_illegal.flags.get("sticky_exp"),
            Some(&own_sticky),
            "illegal primary '{illegal_did:?}' must not inherit unident_anon continuity"
        );
    }
    assert!(
        verified_diverging_continuity,
        "at least one illegal primary must diverge from unident_anon to prove continuity non-leak"
    );

    // 5b. Illegal / unmergeable `anon_distinct_id` containing NUL or >400 chars MUST also be rejected
    let long_anon = "z".repeat(401);
    for illegal_anon in ["a\0b", long_anon.as_str()] {
        let illegal_anon_variant = eval_single(illegal_anon, "sticky_exp");
        let (legal_user, legal_own) = (0..200)
            .find_map(|i| {
                let candidate = format!("legal_user_vs_illegal_anon_{i}");
                let v = eval_single(&candidate, "sticky_exp");
                (v != illegal_anon_variant).then_some((candidate, v))
            })
            .expect("find legal user diverging from illegal anon");
        let res = storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: legal_user,
                    anon_distinct_id: Some(illegal_anon.to_owned()),
                    only_evaluate_flags: Some(vec!["sticky_exp".to_owned()]),
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        assert_eq!(res.flags.get("sticky_exp"), Some(&legal_own));
    }

    // 6. Legitimate fresh user paired with unidentified `unident_anon` MUST still inherit
    //    properties, cohort memberships, and in-flight continuity!
    let (carol, _carol_own) = (0..200)
        .find_map(|i| {
            let candidate = format!("carol_legit_{i}");
            let v = eval_single(&candidate, "sticky_exp");
            (v != unident_sticky).then_some((candidate, v))
        })
        .expect("find carol diverging from unident_anon");
    let carol_inflight = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: carol,
                anon_distinct_id: Some("unident_anon".to_owned()),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        carol_inflight.flags.get("admin_prop_flag"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        carol_inflight.flags.get("admin_cohort_flag"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        carol_inflight.flags.get("sticky_exp"),
        Some(&unident_sticky)
    );
}

#[test]
fn experiment_timestamps_roundtrip_millisecond_precision() {
    let (_dir, storage, pid, base_now) = setup_storage_and_project();
    let t1_nanos = base_now + Duration::nanoseconds(123_456_789);
    let t2_nanos = base_now + Duration::seconds(10) + Duration::nanoseconds(987_654_321);
    let t3_nanos = base_now + Duration::seconds(20) + Duration::nanoseconds(456_789_123);
    let t4_nanos = base_now + Duration::seconds(30) + Duration::nanoseconds(654_321_987);

    let variants = vec![
        ExperimentVariantSpec {
            key: "control".to_owned(),
            weight: 50.0,
        },
        ExperimentVariantSpec {
            key: "treatment".to_owned(),
            weight: 50.0,
        },
    ];

    // 1. create_experiment with explicit sub-ms start_at & end_at
    let created_explicit = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Explicit Nanos".to_owned(),
                description: None,
                feature_flag_key: "exp_nanos_1".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: variants.clone(),
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 20,
                start_at: Some(t1_nanos),
                end_at: Some(t2_nanos),
            },
            t1_nanos,
        )
        .unwrap();
    let fetched_explicit = storage
        .get_experiment(pid, created_explicit.id)
        .unwrap()
        .unwrap();
    assert_eq!(created_explicit, fetched_explicit);
    assert_eq!(
        created_explicit.start_at,
        DateTime::from_timestamp_millis(t1_nanos.timestamp_millis())
    );
    assert_eq!(
        created_explicit.end_at,
        DateTime::from_timestamp_millis(t2_nanos.timestamp_millis())
    );

    // 2. create_experiment with auto-populated start_at (Running) from now_with_nanos
    let created_auto_start = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Auto Start Nanos".to_owned(),
                description: None,
                feature_flag_key: "exp_nanos_2".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: variants.clone(),
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 20,
                start_at: None,
                end_at: None,
            },
            t1_nanos,
        )
        .unwrap();
    assert_eq!(
        created_auto_start,
        storage
            .get_experiment(pid, created_auto_start.id)
            .unwrap()
            .unwrap()
    );

    // 2b. create_experiment with auto-populated end_at (Completed) from now_with_nanos
    let created_auto_end = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Auto End Nanos".to_owned(),
                description: None,
                feature_flag_key: "exp_nanos_2b".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: variants.clone(),
                status: ExperimentStatus::Completed,
                alpha: 0.05,
                min_sample_size: 20,
                start_at: None,
                end_at: None,
            },
            t2_nanos,
        )
        .unwrap();
    assert_eq!(
        created_auto_end,
        storage
            .get_experiment(pid, created_auto_end.id)
            .unwrap()
            .unwrap()
    );

    // 3. update_experiment auto-populating start_at / end_at from now_with_nanos AND explicit patches
    let draft = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Draft Nanos".to_owned(),
                description: None,
                feature_flag_key: "exp_nanos_3".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants,
                status: ExperimentStatus::Draft,
                alpha: 0.05,
                min_sample_size: 20,
                start_at: None,
                end_at: None,
            },
            t1_nanos,
        )
        .unwrap();
    let started = storage
        .update_experiment(
            pid,
            draft.id,
            &UpdateExperimentInput {
                status: Some(ExperimentStatus::Running),
                ..Default::default()
            },
            t1_nanos,
        )
        .unwrap();
    assert_eq!(
        started,
        storage.get_experiment(pid, draft.id).unwrap().unwrap()
    );

    let completed = storage
        .update_experiment(
            pid,
            draft.id,
            &UpdateExperimentInput {
                status: Some(ExperimentStatus::Completed),
                ..Default::default()
            },
            t2_nanos,
        )
        .unwrap();
    assert_eq!(
        completed,
        storage.get_experiment(pid, draft.id).unwrap().unwrap()
    );

    let patched_explicit = storage
        .update_experiment(
            pid,
            draft.id,
            &UpdateExperimentInput {
                start_at: Some(Some(t3_nanos)),
                end_at: Some(Some(t4_nanos)),
                ..Default::default()
            },
            t4_nanos,
        )
        .unwrap();
    assert_eq!(
        patched_explicit,
        storage.get_experiment(pid, draft.id).unwrap().unwrap()
    );
}

#[test]
fn flags_merge_into_primary_two_phase_lifecycle_parity() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(10);
    let t2 = now - Duration::minutes(5);

    let variants = vec![
        MultivariateVariant {
            key: "control".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
        MultivariateVariant {
            key: "treatment".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
    ];
    let predict_variant = |flag_key: &str, did: &str| -> FlagValue {
        let v = select_variant(flag_hash(flag_key, did, "variant"), &variants)
            .expect("50/50 variant")
            .to_owned();
        FlagValue::Variant(v)
    };

    // Pick deterministic IDs so:
    // - `desktop_anon_3b` and `mobile_anon_3b` diverge on `primary_sticky` (proves primary's
    //   persisted override wins over in-flight `mobile_anon_3b`).
    // - `existing_user_3b` and `mobile_anon_3b` diverge on `new_sticky` (proves new continuity
    //   flag inherits `mobile_anon_3b` both before and after `$identify`).
    let desktop_anon = "desktop_anon_3b".to_owned();
    let desktop_primary_var = predict_variant("primary_sticky", &desktop_anon);
    let mobile_anon = (0..500)
        .find_map(|i| {
            let cand = format!("mobile_anon_3b_{i}");
            (predict_variant("primary_sticky", &cand) != desktop_primary_var).then_some(cand)
        })
        .expect("find mobile_anon diverging from desktop_anon on primary_sticky");
    let mobile_new_var = predict_variant("new_sticky", &mobile_anon);
    let existing_user = (0..500)
        .find_map(|i| {
            let cand = format!("existing_user_3b_{i}");
            (predict_variant("new_sticky", &cand) != mobile_new_var).then_some(cand)
        })
        .expect("find existing_user diverging from mobile_anon on new_sticky");

    // 1. Create `primary_sticky` BEFORE `existing_user`'s desktop `$identify` so it gets a
    //    persisted `hash_key_overrides` row pointing to `desktop_anon`.
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "primary_sticky".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: variants.clone(),
                    }),
                    payloads: BTreeMap::from([
                        (
                            "control".to_owned(),
                            json!({"flag": "primary_sticky", "v": "c"}),
                        ),
                        (
                            "treatment".to_owned(),
                            json!({"flag": "primary_sticky", "v": "t"}),
                        ),
                    ]),
                    ..Default::default()
                },
            },
            t1 - Duration::seconds(10),
        )
        .unwrap();

    // 2. Ingest unidentified `mobile_anon` at T1 (EARLIER `created_at_ms`), then identified
    //    `existing_user` at T2 > T1 (LATER `created_at_ms`).
    let mut mob_props = PropertyMap::new();
    mob_props.insert("utm_source".into(), json!("app_earlier"));
    let mut mob_set = PropertyMap::new();
    mob_set.insert("mobile_beta".into(), json!("yes"));
    mob_set.insert("tier".into(), json!("free"));

    let mut user_props = PropertyMap::new();
    user_props.insert("utm_source".into(), json!("web_later"));
    user_props.insert("$anon_distinct_id".into(), json!(desktop_anon));
    let mut user_set = PropertyMap::new();
    user_set.insert("plan".into(), json!("pro"));
    user_set.insert("tier".into(), json!("enterprise"));

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: mobile_anon.clone(),
                        timestamp: Some(t1.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: mob_props,
                        set: Some(mob_set),
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: existing_user.clone(),
                        timestamp: Some(t2.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: user_props,
                        set: Some(user_set),
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();

    // 3. Create `new_sticky` AFTER `existing_user`'s desktop `$identify` (no persisted override yet).
    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "new_sticky".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig {
                        variants: variants.clone(),
                    }),
                    payloads: BTreeMap::from([
                        (
                            "control".to_owned(),
                            json!({"flag": "new_sticky", "v": "c"}),
                        ),
                        (
                            "treatment".to_owned(),
                            json!({"flag": "new_sticky", "v": "t"}),
                        ),
                    ]),
                    ..Default::default()
                },
            },
            t2 + Duration::seconds(5),
        )
        .unwrap();

    // 4. Create dynamic cohorts: `MobileBeta` (contains P_anon only) & `ProUsers` (contains P_user only).
    let mobile_beta_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "MobileBeta".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "mobile_beta".to_owned(),
                            value: Some(json!("yes")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(mobile_beta_cohort.member_count, 1);

    let pro_users_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "ProUsers".to_owned(),
                description: None,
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
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(pro_users_cohort.member_count, 1);

    // 5. Create flags covering anon-only prop, primary-wins conflict, earlier-created_at $initial_*,
    //    anon cohort, primary cohort, and a FlagEvaluatesTo dependency combining them.
    let prop_flag =
        |key: &str, prop: &str, val: &str, payload: serde_json::Value| CreateFlagInput {
            key: key.to_owned(),
            name: None,
            active: true,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: prop.to_owned(),
                        value: Some(json!(val)),
                        operator: PropertyOperator::Exact,
                        filter_type: PropertyFilterType::Person,
                        negation: false,
                        group_type_index: None,
                    }],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                payloads: BTreeMap::from([("true".to_owned(), payload)]),
                ..Default::default()
            },
        };
    let cohort_flag = |key: &str, cid: i64, payload: serde_json::Value| CreateFlagInput {
        key: key.to_owned(),
        name: None,
        active: true,
        ensure_experience_continuity: false,
        filters: FlagFilters {
            groups: vec![FlagCondition {
                properties: vec![PropertyFilter {
                    key: cid.to_string(),
                    value: Some(json!(cid)),
                    operator: PropertyOperator::Cohort,
                    filter_type: PropertyFilterType::Cohort,
                    negation: false,
                    group_type_index: None,
                }],
                rollout_percentage: Some(100.0),
                variant: None,
                aggregation_group_type_index: None,
            }],
            payloads: BTreeMap::from([("true".to_owned(), payload)]),
            ..Default::default()
        },
    };

    for input in [
        prop_flag(
            "f_3b_mob_prop",
            "mobile_beta",
            "yes",
            json!({"src": "anon"}),
        ),
        prop_flag(
            "f_3b_tier_primary",
            "tier",
            "enterprise",
            json!({"winner": "primary"}),
        ),
        prop_flag("f_3b_tier_anon", "tier", "free", json!({"winner": "anon"})),
        prop_flag(
            "f_3b_early_init",
            "$initial_utm_source",
            "app_earlier",
            json!({"initial": "earliest"}),
        ),
        cohort_flag(
            "f_3b_mob_cohort",
            mobile_beta_cohort.id,
            json!({"cohort": "MobileBeta"}),
        ),
        cohort_flag(
            "f_3b_pro_cohort",
            pro_users_cohort.id,
            json!({"cohort": "ProUsers"}),
        ),
        CreateFlagInput {
            key: "f_3b_dep_combined".to_owned(),
            name: None,
            active: true,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![FlagCondition {
                    properties: vec![
                        PropertyFilter {
                            key: "f_3b_mob_cohort".to_owned(),
                            value: Some(json!(true)),
                            operator: PropertyOperator::FlagEvaluatesTo,
                            filter_type: PropertyFilterType::Flag,
                            negation: false,
                            group_type_index: None,
                        },
                        PropertyFilter {
                            key: "f_3b_early_init".to_owned(),
                            value: Some(json!(true)),
                            operator: PropertyOperator::FlagEvaluatesTo,
                            filter_type: PropertyFilterType::Flag,
                            negation: false,
                            group_type_index: None,
                        },
                    ],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                payloads: BTreeMap::from([("true".to_owned(), json!({"chain": "ok"}))]),
                ..Default::default()
            },
        },
    ] {
        storage.create_feature_flag(pid, &input, now).unwrap();
    }

    // 6. Evaluate BEFORE `$identify` (MergeIntoPrimary pending)
    let before = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: existing_user.clone(),
                anon_distinct_id: Some(mobile_anon.clone()),
                ..Default::default()
            },
            now,
        )
        .unwrap();

    assert_eq!(
        before.flags.get("f_3b_mob_prop"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("f_3b_tier_primary"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("f_3b_tier_anon"),
        Some(&FlagValue::Bool(false))
    );
    assert_eq!(
        before.flags.get("f_3b_early_init"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("f_3b_mob_cohort"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("f_3b_pro_cohort"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("f_3b_dep_combined"),
        Some(&FlagValue::Bool(true))
    );
    assert_eq!(
        before.flags.get("primary_sticky"),
        Some(&desktop_primary_var),
        "persisted primary override must take precedence over mobile_anon"
    );
    assert_eq!(
        before.flags.get("new_sticky"),
        Some(&mobile_new_var),
        "new continuity flag must inherit mobile_anon before merge"
    );

    // 7. Commit `$identify(existing_user, $anon_distinct_id: mobile_anon)` -> MergeIntoPrimary
    let mut merge_props = PropertyMap::new();
    merge_props.insert("$anon_distinct_id".into(), json!(mobile_anon));
    let merge_resp = storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: existing_user.clone(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(3),
                    properties: merge_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();
    assert!(
        merge_resp.warnings.is_empty(),
        "MergeIntoPrimary should succeed cleanly, got warnings: {:?}",
        merge_resp.warnings
    );

    // 8. Evaluate AFTER `$identify` (anon=None AND anon=Some(mobile_anon)):
    //    MUST match `before` verbatim on BOTH `flags` AND `payloads`!
    let after = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: existing_user.clone(),
                anon_distinct_id: None,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        before.flags, after.flags,
        "MergeIntoPrimary flags before $identify must equal flags after $identify"
    );
    assert_eq!(
        before.payloads, after.payloads,
        "MergeIntoPrimary payloads before $identify must equal payloads after $identify"
    );

    let after_with_anon = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: existing_user,
                anon_distinct_id: Some(mobile_anon),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(after_with_anon.flags, after.flags);
    assert_eq!(after_with_anon.payloads, after.payloads);

    // 9. Reverse timestamp order (`older_primary` at T1 < `newer_anon` at T2):
    //    primary's earlier `$initial_utm_source` must win both BEFORE and AFTER `$identify`!
    let mut old_p_props = PropertyMap::new();
    old_p_props.insert("utm_source".into(), json!("older_primary_utm"));
    let mut new_a_props = PropertyMap::new();
    new_a_props.insert("utm_source".into(), json!("newer_anon_utm"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: "older_primary_3b".to_owned(),
                        timestamp: Some(t1.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(10),
                        properties: old_p_props,
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: "newer_anon_3b".to_owned(),
                        timestamp: Some(t2.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(11),
                        properties: new_a_props,
                        set: None,
                        set_once: None,
                    },
                ],
            },
            now,
        )
        .unwrap();
    storage
        .create_feature_flag(
            pid,
            &prop_flag(
                "f_3b_older_primary_init",
                "$initial_utm_source",
                "older_primary_utm",
                json!({"initial": "primary"}),
            ),
            now,
        )
        .unwrap();

    let rev_before = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "older_primary_3b".to_owned(),
                anon_distinct_id: Some("newer_anon_3b".to_owned()),
                only_evaluate_flags: Some(vec!["f_3b_older_primary_init".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(
        rev_before.flags.get("f_3b_older_primary_init"),
        Some(&FlagValue::Bool(true))
    );

    let mut rev_merge_props = PropertyMap::new();
    rev_merge_props.insert("$anon_distinct_id".into(), json!("newer_anon_3b"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: "older_primary_3b".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(12),
                    properties: rev_merge_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    let rev_after = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: "older_primary_3b".to_owned(),
                anon_distinct_id: None,
                only_evaluate_flags: Some(vec!["f_3b_older_primary_init".to_owned()]),
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(rev_before.flags, rev_after.flags);
    assert_eq!(rev_before.payloads, rev_after.payloads);
}

#[test]
fn flags_already_same_person_late_continuity_flag_parity() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(5);
    let t2 = now - Duration::minutes(1);

    let variants = vec![
        MultivariateVariant {
            key: "control".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
        MultivariateVariant {
            key: "treatment".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
    ];
    let predict_variant = |flag_key: &str, did: &str| -> FlagValue {
        let v = select_variant(flag_hash(flag_key, did, "variant"), &variants)
            .expect("50/50 variant")
            .to_owned();
        FlagValue::Variant(v)
    };

    let unident_anon = "unident_anon".to_owned();
    let anon_early = predict_variant("early_sticky", &unident_anon);
    let anon_late = predict_variant("late_sticky", &unident_anon);

    // Deterministically choose `fresh_user` diverging from `unident_anon` on BOTH flags.
    let (fresh_user, user_early, user_late) = (0..500)
        .find_map(|i| {
            let cand = format!("fresh_user_3c_{i}");
            let ve = predict_variant("early_sticky", &cand);
            let vl = predict_variant("late_sticky", &cand);
            (ve != anon_early && vl != anon_late).then_some((cand, ve, vl))
        })
        .expect("find fresh_user diverging from unident_anon on early_sticky and late_sticky");
    assert_ne!(user_early, anon_early);
    assert_ne!(user_late, anon_late);

    let make_sticky_flag = |key: &str| CreateFlagInput {
        key: key.to_owned(),
        name: None,
        active: true,
        ensure_experience_continuity: true,
        filters: FlagFilters {
            groups: vec![FlagCondition {
                properties: vec![],
                rollout_percentage: Some(100.0),
                variant: None,
                aggregation_group_type_index: None,
            }],
            multivariate: Some(MultivariateConfig {
                variants: variants.clone(),
            }),
            payloads: BTreeMap::from([
                (
                    "control".to_owned(),
                    json!({"flag": key, "variant": "control"}),
                ),
                (
                    "treatment".to_owned(),
                    json!({"flag": key, "variant": "treatment"}),
                ),
            ]),
            ..Default::default()
        },
    };

    // 1. Create `early_sticky` BEFORE `$identify` at T1.
    storage
        .create_feature_flag(pid, &make_sticky_flag("early_sticky"), t1)
        .unwrap();

    // 2. Ingest anonymous event + `$identify(fresh_user, $anon="unident_anon")` at T1.
    //    Persists `early_sticky -> unident_anon` override.
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!(unident_anon));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$pageview".to_owned(),
                        distinct_id: unident_anon.clone(),
                        timestamp: Some(t1.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: PropertyMap::new(),
                        set: None,
                        set_once: None,
                    },
                    IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: fresh_user.clone(),
                        timestamp: Some((t1 + Duration::seconds(1)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: id_props.clone(),
                        set: None,
                        set_once: None,
                    },
                ],
            },
            t1 + Duration::seconds(2),
        )
        .unwrap();

    // 3. Create `late_sticky` at T2 > T1 (STRICTLY AFTER `$identify`).
    storage
        .create_feature_flag(pid, &make_sticky_flag("late_sticky"), t2)
        .unwrap();

    // 4. Evaluate `with_anon` (`AlreadySamePerson`) BEFORE repeat `$identify`.
    let with_anon = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: fresh_user.clone(),
                anon_distinct_id: Some(unident_anon.clone()),
                ..Default::default()
            },
            now,
        )
        .unwrap();

    // 5. Repeat `$identify(fresh_user, $anon="unident_anon")` (`AlreadySamePerson` — never seeds overrides).
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: fresh_user.clone(),
                    timestamp: Some((t2 + Duration::seconds(1)).to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(3),
                    properties: id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    // 6. Evaluate `without_anon` and `with_anon_after` AFTER repeat `$identify`.
    let without_anon = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: fresh_user.clone(),
                anon_distinct_id: None,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    let with_anon_after = storage
        .evaluate_flags_for_request(
            pid,
            &FlagsEvaluateRequest {
                distinct_id: fresh_user,
                anon_distinct_id: Some(unident_anon),
                ..Default::default()
            },
            now,
        )
        .unwrap();

    // Exact parity across all three evaluations:
    // - `early_sticky` keeps persisted `unident_anon` override
    // - `late_sticky` evaluates using `fresh_user` (zero ephemeral override synthesized)
    assert_eq!(with_anon.flags, without_anon.flags);
    assert_eq!(with_anon.payloads, without_anon.payloads);
    assert_eq!(with_anon_after.flags, without_anon.flags);
    assert_eq!(with_anon_after.payloads, without_anon.payloads);
    assert_eq!(with_anon.flags.get("early_sticky"), Some(&anon_early));
    assert_eq!(without_anon.flags.get("early_sticky"), Some(&anon_early));
    assert_eq!(with_anon.flags.get("late_sticky"), Some(&user_late));
    assert_eq!(without_anon.flags.get("late_sticky"), Some(&user_late));
}

#[test]
fn concurrent_wal_snapshot_attach_distinct_id_flags_zero_torn_reads() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    const PAIRS: usize = 150;
    const READER_THREADS: usize = 3;

    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(5);

    let variants = vec![
        MultivariateVariant {
            key: "control".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
        MultivariateVariant {
            key: "treatment".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
    ];
    let predict_variant = |flag_key: &str, did: &str| -> FlagValue {
        let v = select_variant(flag_hash(flag_key, did, "variant"), &variants)
            .expect("50/50 variant")
            .to_owned();
        FlagValue::Variant(v)
    };

    // Deterministically pair each unidentified `race_anon_i` with a `race_user_i` whose
    // continuity hash strictly DIFFERS from `race_anon_i`, so any torn read falsely
    // classifying the pair as `RefuseAlreadyIdentified` is guaranteed to flip the variant!
    let mut pairs: Vec<(String, String, FlagValue)> = Vec::with_capacity(PAIRS);
    let mut seed_events: Vec<IngestEvent> = Vec::with_capacity(PAIRS);
    for i in 0..PAIRS {
        let anon = format!("race_anon_{i}");
        let expected_cont = predict_variant("cont_race_5a", &anon);
        let user = (0..200)
            .find_map(|nonce| {
                let cand = format!("race_user_{i}_{nonce}");
                (predict_variant("cont_race_5a", &cand) != expected_cont).then_some(cand)
            })
            .expect("find diverging user distinct_id for continuity flag");

        let mut set_props = PropertyMap::new();
        set_props.insert("vip".into(), json!("yes"));
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: anon.clone(),
            timestamp: Some(t1.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: Some(set_props),
            set_once: None,
        });
        pairs.push((user, anon, expected_cont));
    }

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: seed_events,
            },
            t1 + Duration::seconds(1),
        )
        .unwrap();

    let vip_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "VipRaceCohort5A".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "vip".to_owned(),
                            value: Some(json!("yes")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            t1 + Duration::seconds(2),
        )
        .unwrap();
    assert_eq!(vip_cohort.member_count, PAIRS as u64);

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "f_vip_prop".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "vip".to_owned(),
                            value: Some(json!("yes")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            t1 + Duration::seconds(2),
        )
        .unwrap();

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "f_vip_cohort".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: false,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![PropertyFilter {
                            key: vip_cohort.id.to_string(),
                            value: Some(json!(vip_cohort.id)),
                            operator: PropertyOperator::Cohort,
                            filter_type: PropertyFilterType::Cohort,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    ..Default::default()
                },
            },
            t1 + Duration::seconds(2),
        )
        .unwrap();

    storage
        .create_feature_flag(
            pid,
            &CreateFlagInput {
                key: "cont_race_5a".to_owned(),
                name: None,
                active: true,
                ensure_experience_continuity: true,
                filters: FlagFilters {
                    groups: vec![FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    }],
                    multivariate: Some(MultivariateConfig { variants }),
                    ..Default::default()
                },
            },
            t1 + Duration::seconds(2),
        )
        .unwrap();

    // Race 3 reader threads tightly against `ingest_batch($identify)` across all 150 pairs.
    let pairs = Arc::new(pairs);
    let start_barrier = Arc::new(Barrier::new(READER_THREADS + 1));
    let end_barrier = Arc::new(Barrier::new(READER_THREADS + 1));
    let pair_writing = Arc::new(AtomicBool::new(false));
    let total_reads = Arc::new(AtomicUsize::new(0));
    let torn_reads = Arc::new(AtomicUsize::new(0));
    let continuity_flips = Arc::new(AtomicUsize::new(0));
    let first_sample: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let mut handles = Vec::with_capacity(READER_THREADS);
    for _ in 0..READER_THREADS {
        let storage_c = storage.clone();
        let pairs_c = Arc::clone(&pairs);
        let sb = Arc::clone(&start_barrier);
        let eb = Arc::clone(&end_barrier);
        let pw = Arc::clone(&pair_writing);
        let tr = Arc::clone(&total_reads);
        let torn = Arc::clone(&torn_reads);
        let flips = Arc::clone(&continuity_flips);
        let sample = Arc::clone(&first_sample);

        handles.push(std::thread::spawn(move || {
            for (i, (user, anon, expected_cont)) in pairs_c.iter().enumerate() {
                sb.wait();
                let mut local_reads = 0usize;
                loop {
                    let resp = storage_c
                        .evaluate_flags_for_request(
                            pid,
                            &FlagsEvaluateRequest {
                                distinct_id: user.clone(),
                                anon_distinct_id: Some(anon.clone()),
                                ..Default::default()
                            },
                            now,
                        )
                        .unwrap();
                    tr.fetch_add(1, Ordering::Relaxed);
                    local_reads += 1;

                    let vip_prop = resp.flags.get("f_vip_prop");
                    let vip_coh = resp.flags.get("f_vip_cohort");
                    let cont = resp.flags.get("cont_race_5a");
                    if vip_prop != Some(&FlagValue::Bool(true))
                        || vip_coh != Some(&FlagValue::Bool(true))
                        || cont != Some(expected_cont)
                    {
                        torn.fetch_add(1, Ordering::Relaxed);
                        if cont != Some(expected_cont) {
                            flips.fetch_add(1, Ordering::Relaxed);
                        }
                        let mut guard = sample.lock().unwrap();
                        if guard.is_none() {
                            *guard = Some(format!(
                                "pair={i} ({user}, {anon}) expected cont={expected_cont:?}, got flags={:?}",
                                resp.flags
                            ));
                        }
                    }

                    if !pw.load(Ordering::Acquire) && local_reads >= 2 {
                        break;
                    }
                }
                eb.wait();
            }
        }));
    }

    for (i, (user, anon, _)) in pairs.iter().enumerate() {
        pair_writing.store(true, Ordering::Release);
        start_barrier.wait();

        let mut id_props = PropertyMap::new();
        id_props.insert("$anon_distinct_id".into(), json!(anon));
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: user.clone(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(i as u64),
                        properties: id_props,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .unwrap();
        assert!(
            res.warnings.is_empty(),
            "AttachDistinctId $identify must succeed cleanly on pair {i}: {:?}",
            res.warnings
        );

        pair_writing.store(false, Ordering::Release);
        end_barrier.wait();
    }

    for h in handles {
        h.join().expect("reader thread must not panic");
    }

    let reads = total_reads.load(Ordering::Relaxed);
    let torn = torn_reads.load(Ordering::Relaxed);
    let flips = continuity_flips.load(Ordering::Relaxed);
    let sample = first_sample.lock().unwrap().clone();

    assert!(
        reads >= PAIRS * READER_THREADS * 2,
        "expected substantial concurrent flag reads, got {reads}"
    );
    assert_eq!(
        torn, 0,
        "AttachDistinctId concurrent WAL snapshot race produced {torn}/{reads} torn reads ({flips} continuity flips); first sample: {sample:?}"
    );
    assert_eq!(
        flips, 0,
        "AttachDistinctId concurrent WAL snapshot race produced {flips} continuity variant flips"
    );
}

#[test]
fn concurrent_wal_snapshot_merge_into_primary_flags_zero_torn_reads() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    const PAIRS: usize = 150;
    const READER_THREADS: usize = 3;

    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(10);
    let t2 = now - Duration::minutes(2);

    let variants = vec![
        MultivariateVariant {
            key: "control".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
        MultivariateVariant {
            key: "treatment".to_owned(),
            name: None,
            rollout_percentage: 50.0,
        },
    ];
    let predict_variant = |flag_key: &str, did: &str| -> FlagValue {
        let v = select_variant(flag_hash(flag_key, did, "variant"), &variants)
            .expect("50/50 variant")
            .to_owned();
        FlagValue::Variant(v)
    };

    // Build 150 pairs where:
    // - `m_anon_i` (created earlier at T1) has `mobile_beta="yes"`, `utm_source="app_earlier"`,
    //   membership in `AnonMobileCohort`, AND a persisted `hash_key_overrides` row for
    //   `f_panon_sticky` whose variant strictly DIFFERS from BOTH `m_anon_i` and `m_user_i`.
    // - `m_user_i` (identified later at T2 > T1) has `plan="pro"`, `utm_source="web_later"`.
    // Any torn read straddling `MergeIntoPrimary` commit drops `P_anon` properties, earlier
    // `$initial_utm_source`, cohort membership, or persisted `hash_key_overrides`!
    let mut pairs: Vec<(String, String, String, FlagValue)> = Vec::with_capacity(PAIRS);
    let mut anon_events: Vec<IngestEvent> = Vec::with_capacity(PAIRS);
    let mut user_events: Vec<IngestEvent> = Vec::with_capacity(PAIRS);

    for i in 0..PAIRS {
        let anon = format!("m_anon_{i}");
        let default_var = predict_variant("f_panon_sticky", &anon);
        let user = (0..200)
            .find_map(|nonce| {
                let cand = format!("m_user_{i}_{nonce}");
                (predict_variant("f_panon_sticky", &cand) == default_var).then_some(cand)
            })
            .expect("find primary distinct_id sharing default variant with m_anon");
        let (override_key, expected_override_var) = (0..200)
            .find_map(|nonce| {
                let cand = format!("m_override_{i}_{nonce}");
                let v = predict_variant("f_panon_sticky", &cand);
                (v != default_var).then_some((cand, v))
            })
            .expect("find persisted P_anon override key diverging from both m_anon and m_user");

        let mut anon_ev_props = PropertyMap::new();
        anon_ev_props.insert("utm_source".into(), json!("app_earlier"));
        let mut anon_set = PropertyMap::new();
        anon_set.insert("mobile_beta".into(), json!("yes"));
        anon_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: anon.clone(),
            timestamp: Some(t1.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: anon_ev_props,
            set: Some(anon_set),
            set_once: None,
        });

        let mut user_ev_props = PropertyMap::new();
        user_ev_props.insert("utm_source".into(), json!("web_later"));
        let mut user_set = PropertyMap::new();
        user_set.insert("plan".into(), json!("pro"));
        user_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$identify".to_owned(),
            distinct_id: user.clone(),
            timestamp: Some(t2.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: user_ev_props,
            set: Some(user_set),
            set_once: None,
        });

        pairs.push((user, anon, override_key, expected_override_var));
    }

    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: anon_events,
            },
            t1 + Duration::seconds(1),
        )
        .unwrap();
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: user_events,
            },
            t2 + Duration::seconds(1),
        )
        .unwrap();

    // Seed persisted `hash_key_overrides` on each unidentified `P_anon`.
    storage
        .with_core_writer(|conn| {
            let tx = conn.transaction()?;
            for (_, anon, override_key, _) in &pairs {
                let apid: i64 = tx.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![pid, anon.as_str()],
                    |r| r.get(0),
                )?;
                tx.execute(
                    "INSERT INTO hash_key_overrides (project_id, person_id, feature_flag_key, hash_key, created_at_ms)
                     VALUES (?1, ?2, 'f_panon_sticky', ?3, ?4)",
                    rusqlite::params![pid, apid, override_key.as_str(), t1.timestamp_millis()],
                )?;
            }
            tx.commit()?;
            Ok(())
        })
        .unwrap();

    let anon_cohort = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "AnonMobileCohort5B".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "mobile_beta".to_owned(),
                            value: Some(json!("yes")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            t2 + Duration::seconds(2),
        )
        .unwrap();
    assert_eq!(anon_cohort.member_count, PAIRS as u64);

    let prop_flag = |key: &str, prop_key: &str, expected: &str| CreateFlagInput {
        key: key.to_owned(),
        name: None,
        active: true,
        ensure_experience_continuity: false,
        filters: FlagFilters {
            groups: vec![FlagCondition {
                properties: vec![PropertyFilter {
                    key: prop_key.to_owned(),
                    value: Some(json!(expected)),
                    operator: PropertyOperator::Exact,
                    filter_type: PropertyFilterType::Person,
                    negation: false,
                    group_type_index: None,
                }],
                rollout_percentage: Some(100.0),
                variant: None,
                aggregation_group_type_index: None,
            }],
            ..Default::default()
        },
    };
    for input in [
        prop_flag("f_mob_beta", "mobile_beta", "yes"),
        prop_flag("f_early_init", "$initial_utm_source", "app_earlier"),
        prop_flag("f_plan_pro", "plan", "pro"),
        CreateFlagInput {
            key: "f_anon_cohort".to_owned(),
            name: None,
            active: true,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: anon_cohort.id.to_string(),
                        value: Some(json!(anon_cohort.id)),
                        operator: PropertyOperator::Cohort,
                        filter_type: PropertyFilterType::Cohort,
                        negation: false,
                        group_type_index: None,
                    }],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                ..Default::default()
            },
        },
        CreateFlagInput {
            key: "f_panon_sticky".to_owned(),
            name: None,
            active: true,
            ensure_experience_continuity: true,
            filters: FlagFilters {
                groups: vec![FlagCondition {
                    properties: vec![],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                multivariate: Some(MultivariateConfig { variants }),
                ..Default::default()
            },
        },
    ] {
        storage
            .create_feature_flag(pid, &input, t2 + Duration::seconds(2))
            .unwrap();
    }

    let pairs = Arc::new(pairs);
    let start_barrier = Arc::new(Barrier::new(READER_THREADS + 1));
    let end_barrier = Arc::new(Barrier::new(READER_THREADS + 1));
    let pair_writing = Arc::new(AtomicBool::new(false));
    let total_reads = Arc::new(AtomicUsize::new(0));
    let torn_reads = Arc::new(AtomicUsize::new(0));
    let override_flips = Arc::new(AtomicUsize::new(0));
    let first_sample: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let mut handles = Vec::with_capacity(READER_THREADS);
    for _ in 0..READER_THREADS {
        let storage_c = storage.clone();
        let pairs_c = Arc::clone(&pairs);
        let sb = Arc::clone(&start_barrier);
        let eb = Arc::clone(&end_barrier);
        let pw = Arc::clone(&pair_writing);
        let tr = Arc::clone(&total_reads);
        let torn = Arc::clone(&torn_reads);
        let oflips = Arc::clone(&override_flips);
        let sample = Arc::clone(&first_sample);

        handles.push(std::thread::spawn(move || {
            for (i, (user, anon, _, expected_sticky)) in pairs_c.iter().enumerate() {
                sb.wait();
                let mut local_reads = 0usize;
                loop {
                    let resp = storage_c
                        .evaluate_flags_for_request(
                            pid,
                            &FlagsEvaluateRequest {
                                distinct_id: user.clone(),
                                anon_distinct_id: Some(anon.clone()),
                                ..Default::default()
                            },
                            now,
                        )
                        .unwrap();
                    tr.fetch_add(1, Ordering::Relaxed);
                    local_reads += 1;

                    let mob = resp.flags.get("f_mob_beta");
                    let init = resp.flags.get("f_early_init");
                    let pro = resp.flags.get("f_plan_pro");
                    let coh = resp.flags.get("f_anon_cohort");
                    let sticky = resp.flags.get("f_panon_sticky");

                    if mob != Some(&FlagValue::Bool(true))
                        || init != Some(&FlagValue::Bool(true))
                        || pro != Some(&FlagValue::Bool(true))
                        || coh != Some(&FlagValue::Bool(true))
                        || sticky != Some(expected_sticky)
                    {
                        torn.fetch_add(1, Ordering::Relaxed);
                        if sticky != Some(expected_sticky) {
                            oflips.fetch_add(1, Ordering::Relaxed);
                        }
                        let mut guard = sample.lock().unwrap();
                        if guard.is_none() {
                            *guard = Some(format!(
                                "pair={i} ({user}, {anon}) expected sticky={expected_sticky:?}, got flags={:?}",
                                resp.flags
                            ));
                        }
                    }

                    if !pw.load(Ordering::Acquire) && local_reads >= 2 {
                        break;
                    }
                }
                eb.wait();
            }
        }));
    }

    for (i, (user, anon, _, _)) in pairs.iter().enumerate() {
        pair_writing.store(true, Ordering::Release);
        start_barrier.wait();

        let mut merge_props = PropertyMap::new();
        merge_props.insert("$anon_distinct_id".into(), json!(anon));
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: user.clone(),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(i as u64),
                        properties: merge_props,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .unwrap();
        assert!(
            res.warnings.is_empty(),
            "MergeIntoPrimary $identify must succeed cleanly on pair {i}: {:?}",
            res.warnings
        );

        pair_writing.store(false, Ordering::Release);
        end_barrier.wait();
    }

    for h in handles {
        h.join().expect("reader thread must not panic");
    }

    let reads = total_reads.load(Ordering::Relaxed);
    let torn = torn_reads.load(Ordering::Relaxed);
    let flips = override_flips.load(Ordering::Relaxed);
    let sample = first_sample.lock().unwrap().clone();

    assert!(
        reads >= PAIRS * READER_THREADS * 2,
        "expected substantial concurrent flag reads, got {reads}"
    );
    assert_eq!(
        torn, 0,
        "MergeIntoPrimary concurrent WAL snapshot race produced {torn}/{reads} torn reads ({flips} persisted override flips); first sample: {sample:?}"
    );
    assert_eq!(
        flips, 0,
        "MergeIntoPrimary concurrent WAL snapshot race dropped persisted P_anon hash_key_overrides {flips} times"
    );
}

#[test]
fn concurrent_wal_snapshot_hygiene_read_marks_released_and_explorer_overview_consistency() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const PAIRS: usize = 60;
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(10);
    let t2 = now - Duration::minutes(2);

    // Seed 60 unidentified anon persons and 60 identified user persons.
    let mut seed_batch = Vec::with_capacity(PAIRS * 2);
    for i in 0..PAIRS {
        let mut anon_set = PropertyMap::new();
        anon_set.insert("src".into(), json!("anon"));
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("hyg_anon_{i}"),
            timestamp: Some(t1.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: Some(anon_set),
            set_once: None,
        });

        let mut user_set = PropertyMap::new();
        user_set.insert("src".into(), json!("user"));
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$identify".to_owned(),
            distinct_id: format!("hyg_user_{i}"),
            timestamp: Some(t2.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((PAIRS + i) as u64),
            properties: PropertyMap::new(),
            set: Some(user_set),
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: seed_batch,
            },
            t2 + Duration::seconds(1),
        )
        .unwrap();

    // Capture each anon's pre-merge person_id so reader thread 1 can call `get_person(pid, old_apid)`
    // concurrently during `MergeIntoPrimary`!
    let anon_pids: Vec<i64> = storage
        .with_reader(|conn| {
            let mut out = Vec::with_capacity(PAIRS);
            for i in 0..PAIRS {
                let apid: i64 = conn.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![pid, format!("hyg_anon_{i}")],
                    |r| r.get(0),
                )?;
                out.push(apid);
            }
            Ok(out)
        })
        .unwrap();

    let anon_pids = Arc::new(anon_pids);
    let start_barrier = Arc::new(Barrier::new(4));
    let end_barrier = Arc::new(Barrier::new(4));
    let pair_writing = Arc::new(AtomicBool::new(false));
    let get_person_reads = Arc::new(AtomicUsize::new(0));
    let overview_reads = Arc::new(AtomicUsize::new(0));
    let list_events_reads = Arc::new(AtomicUsize::new(0));

    // Reader 1: `get_person(pid, old_anon_pid)` during concurrent `MergeIntoPrimary` commit.
    // Must NEVER return `Ok(None)` or empty `distinct_ids` (proves atomic redirect + person lookup!).
    let r1 = {
        let storage_c = storage.clone();
        let pids_c = Arc::clone(&anon_pids);
        let sb = Arc::clone(&start_barrier);
        let eb = Arc::clone(&end_barrier);
        let pw = Arc::clone(&pair_writing);
        let cnt = Arc::clone(&get_person_reads);
        std::thread::spawn(move || {
            for (i, &old_apid) in pids_c.iter().enumerate() {
                sb.wait();
                let mut local = 0usize;
                loop {
                    let detail = storage_c
                        .get_person(pid, old_apid, 20)
                        .unwrap()
                        .unwrap_or_else(|| {
                            panic!(
                                "get_person({old_apid}) returned None mid-merge on pair {i} (torn WAL read!)"
                            )
                        });
                    assert!(
                        !detail.person.distinct_ids.is_empty(),
                        "person {} must never have 0 distinct_ids mid-merge on pair {i}",
                        detail.person.id
                    );
                    cnt.fetch_add(1, Ordering::Relaxed);
                    local += 1;
                    if !pw.load(Ordering::Acquire) && local >= 2 {
                        break;
                    }
                }
                eb.wait();
            }
        })
    };

    // Reader 2: `query_overview` during concurrent commits -> all 8 queries must agree atomically.
    let r2 = {
        let storage_c = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let eb = Arc::clone(&end_barrier);
        let pw = Arc::clone(&pair_writing);
        let cnt = Arc::clone(&overview_reads);
        std::thread::spawn(move || {
            let query = ratata_storage::OverviewQuery {
                range: DateRange::last_30_days(now),
                top_events_limit: Some(10),
            };
            for _ in 0..PAIRS {
                sb.wait();
                let mut local = 0usize;
                loop {
                    let ov = storage_c.query_overview(pid, &query).unwrap();
                    assert!(
                        ov.dau <= ov.wau && ov.wau <= ov.mau,
                        "overview snapshot violated dau <= wau <= mau: {:?}",
                        (ov.dau, ov.wau, ov.mau)
                    );
                    assert_eq!(
                        ov.dau_series.last().map(|p| p.count),
                        Some(ov.dau),
                        "overview dau must match final day of dau_series in single snapshot"
                    );
                    let top_sum: u64 = ov.top_events.iter().map(|r| r.count).sum();
                    assert!(
                        top_sum <= ov.total_events,
                        "top_events sum ({top_sum}) exceeded total_events ({})",
                        ov.total_events
                    );
                    assert!(
                        ov.dau <= ov.total_persons,
                        "dau ({}) exceeded total_persons ({}) in single snapshot",
                        ov.dau,
                        ov.total_persons
                    );
                    cnt.fetch_add(1, Ordering::Relaxed);
                    local += 1;
                    if !pw.load(Ordering::Acquire) && local >= 2 {
                        break;
                    }
                }
                eb.wait();
            }
        })
    };

    // Reader 3: `list_events` during concurrent commits.
    let r3 = {
        let storage_c = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let eb = Arc::clone(&end_barrier);
        let pw = Arc::clone(&pair_writing);
        let cnt = Arc::clone(&list_events_reads);
        std::thread::spawn(move || {
            let query = EventsExplorerQuery {
                limit: Some(25),
                ..Default::default()
            };
            for _ in 0..PAIRS {
                sb.wait();
                let mut local = 0usize;
                loop {
                    let page = storage_c.list_events(pid, &query).unwrap();
                    for win in page.items.windows(2) {
                        assert!(
                            win[0].ts_ms >= win[1].ts_ms,
                            "list_events ordering violated: {} < {}",
                            win[0].ts_ms,
                            win[1].ts_ms
                        );
                    }
                    cnt.fetch_add(1, Ordering::Relaxed);
                    local += 1;
                    if !pw.load(Ordering::Acquire) && local >= 2 {
                        break;
                    }
                }
                eb.wait();
            }
        })
    };

    for i in 0..PAIRS {
        pair_writing.store(true, Ordering::Release);
        start_barrier.wait();

        let mut props = PropertyMap::new();
        props.insert("$anon_distinct_id".into(), json!(format!("hyg_anon_{i}")));
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: format!("hyg_user_{i}"),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(i as u64),
                        properties: props,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .unwrap();
        assert!(res.warnings.is_empty());

        pair_writing.store(false, Ordering::Release);
        end_barrier.wait();
    }

    r1.join().expect("get_person reader must not panic");
    r2.join().expect("query_overview reader must not panic");
    r3.join().expect("list_events reader must not panic");

    assert!(get_person_reads.load(Ordering::Relaxed) >= PAIRS * 2);
    assert!(overview_reads.load(Ordering::Relaxed) >= PAIRS * 2);
    assert!(list_events_reads.load(Ordering::Relaxed) >= PAIRS * 2);

    // Exercise error-return paths through snapshot readers as well.
    assert!(matches!(
        storage.recompute_cohort(pid, 999_999, now),
        Err(StorageError::NotFound(_))
    ));
    assert!(matches!(
        storage.compute_experiment_results(pid, 999_999, &ExperimentResultsQuery::default(), now),
        Err(StorageError::NotFound(_))
    ));

    // Verify EVERY connection in the default 4-reader pool is in autocommit mode (no leaked tx).
    let pool_barrier = Arc::new(Barrier::new(4));
    let mut check_handles = Vec::with_capacity(4);
    for _ in 0..4 {
        let storage_c = storage.clone();
        let pb = Arc::clone(&pool_barrier);
        check_handles.push(std::thread::spawn(move || {
            storage_c
                .with_reader(|conn| {
                    assert!(
                        conn.is_autocommit(),
                        "pooled reader connection left outside autocommit!"
                    );
                    pb.wait();
                    Ok(())
                })
                .unwrap();
        }));
    }
    for h in check_handles {
        h.join().expect("autocommit check thread must not panic");
    }

    // Verify WAL read marks are completely released on BOTH `core.db` and `events.db` so
    // `PRAGMA wal_checkpoint(TRUNCATE)` succeeds with `busy == 0`, `log == ckpt`, and 0-byte WALs!
    let (core_busy, core_log, core_ckpt): (i64, i64, i64) = storage
        .with_core_writer(|conn| {
            Ok(conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?)
        })
        .unwrap();
    assert_eq!(
        core_busy, 0,
        "core.db wal_checkpoint(TRUNCATE) was blocked by stale read mark! (busy={core_busy}, log={core_log}, ckpt={core_ckpt})"
    );
    assert_eq!(
        core_log, core_ckpt,
        "all core.db WAL frames must checkpoint"
    );

    let (events_busy, events_log, events_ckpt): (i64, i64, i64) = {
        let ev_conn = rusqlite::Connection::open(storage.events_db_path()).unwrap();
        ev_conn
            .execute_batch("PRAGMA busy_timeout = 5000;")
            .unwrap();
        ev_conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .unwrap()
    };
    assert_eq!(
        events_busy, 0,
        "events.db wal_checkpoint(TRUNCATE) was blocked by stale read mark! (busy={events_busy}, log={events_log}, ckpt={events_ckpt})"
    );
    assert_eq!(
        events_log, events_ckpt,
        "all events.db WAL frames must checkpoint"
    );

    let sizes = storage.db_file_sizes().unwrap();
    assert_eq!(
        sizes.core_wal_bytes, 0,
        "core.db-wal must truncate to 0 bytes when no reader holds a stale snapshot"
    );
    assert_eq!(
        sizes.events_wal_bytes, 0,
        "events.db-wal must truncate to 0 bytes when no reader holds a stale snapshot"
    );
}

#[test]
fn concurrent_cohort_materialize_static_and_recompute_vs_merge_into_primary() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;

    const PAIRS: usize = 160;
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(10);
    let t2 = now - Duration::minutes(5);

    // Seed 160 pairs:
    // - cm_anon_i (unidentified): $pageview with $set { vip: "yes" } + "purchase" event
    // - cm_user_i (identified): standalone $identify with $set { plan: "pro" } (no vip, no purchase)
    let mut seed_events = Vec::with_capacity(PAIRS * 3);
    for i in 0..PAIRS {
        let mut anon_set = PropertyMap::new();
        anon_set.insert("vip".into(), json!("yes"));
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("cm_anon_{i}"),
            timestamp: Some(t1.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3) as u64),
            properties: PropertyMap::new(),
            set: Some(anon_set),
            set_once: None,
        });
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "purchase".to_owned(),
            distinct_id: format!("cm_anon_{i}"),
            timestamp: Some((t1 + Duration::seconds(5)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3 + 1) as u64),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });

        let mut user_set = PropertyMap::new();
        user_set.insert("plan".into(), json!("pro"));
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$identify".to_owned(),
            distinct_id: format!("cm_user_{i}"),
            timestamp: Some(t2.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3 + 2) as u64),
            properties: PropertyMap::new(),
            set: Some(user_set),
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: seed_events,
            },
            t2 + Duration::seconds(1),
        )
        .unwrap();

    // Record pre-merge anon_pids & user_pids
    let (anon_pids, user_pids): (Vec<i64>, Vec<i64>) = storage
        .with_reader(|conn| {
            let mut a_ids = Vec::with_capacity(PAIRS);
            let mut u_ids = Vec::with_capacity(PAIRS);
            for i in 0..PAIRS {
                let apid: i64 = conn.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![pid, format!("cm_anon_{i}")],
                    |r| r.get(0),
                )?;
                let upid: i64 = conn.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![pid, format!("cm_user_{i}")],
                    |r| r.get(0),
                )?;
                a_ids.push(apid);
                u_ids.push(upid);
            }
            Ok((a_ids, u_ids))
        })
        .unwrap();

    // Dynamic cohorts whose exact membership is ALWAYS 160 both pre-merge and post-merge!
    let dyn_vip = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "DynVip".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PersonProperty {
                        filter: PropertyFilter {
                            key: "vip".to_owned(),
                            value: Some(json!("yes")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        },
                    }],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(dyn_vip.member_count, PAIRS as u64);

    let dyn_purchase = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "DynPurchase".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![CohortRule::PerformedEvent {
                        event: "purchase".to_owned(),
                        count_op: ratata_storage::CountOp::Gte,
                        count: 1,
                        window_days: 30,
                        filters: vec![],
                    }],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(dyn_purchase.member_count, PAIRS as u64);

    // Feature flags targeting each dynamic cohort
    for (flag_key, cid) in [("f_vip_coh", dyn_vip.id), ("f_buyer_coh", dyn_purchase.id)] {
        storage
            .create_feature_flag(
                pid,
                &CreateFlagInput {
                    key: flag_key.to_owned(),
                    name: None,
                    active: true,
                    ensure_experience_continuity: false,
                    filters: FlagFilters {
                        groups: vec![FlagCondition {
                            properties: vec![PropertyFilter {
                                key: cid.to_string(),
                                value: Some(json!(cid)),
                                operator: PropertyOperator::Cohort,
                                filter_type: PropertyFilterType::Cohort,
                                negation: false,
                                group_type_index: None,
                            }],
                            rollout_percentage: Some(100.0),
                            variant: None,
                            aggregation_group_type_index: None,
                        }],
                        ..Default::default()
                    },
                },
                now,
            )
            .unwrap();
    }

    // Pre-merge control static cohort
    let pre_ctrl = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "PreCtrlStatic".to_owned(),
                description: None,
                is_static: true,
                definition: CohortDefinition::default(),
                static_person_ids: vec![anon_pids[0]],
            },
            now,
        )
        .unwrap();
    assert_eq!(pre_ctrl.member_count, 1);

    let anon_pids_arc = Arc::new(anon_pids.clone());
    let done = Arc::new(AtomicBool::new(false));
    let start_barrier = Arc::new(Barrier::new(4));

    let single_static_created: Arc<Mutex<Vec<(i64, usize)>>> = Arc::new(Mutex::new(Vec::new()));
    let bulk_static_runs = Arc::new(AtomicUsize::new(0));
    let recompute_runs = Arc::new(AtomicUsize::new(0));

    // Thread A: single-ID static cohorts created concurrently against merging pairs (Chal1 Probe 3B-2)
    let t_single_static = {
        let storage_c = storage.clone();
        let anon_c = Arc::clone(&anon_pids_arc);
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let created_c = Arc::clone(&single_static_created);
        std::thread::spawn(move || {
            sb.wait();
            let mut idx = 0usize;
            while !done_c.load(Ordering::Acquire) || idx < PAIRS {
                let pair_i = idx % PAIRS;
                let rec = storage_c
                    .create_cohort(
                        pid,
                        &CreateCohortInput {
                            name: format!("SingleStatic_{idx}"),
                            description: None,
                            is_static: true,
                            definition: CohortDefinition::default(),
                            static_person_ids: vec![anon_c[pair_i]],
                        },
                        now,
                    )
                    .unwrap();
                assert_eq!(
                    rec.member_count, 1,
                    "single-ID static cohort {idx} (pair {pair_i}) dropped merged member!"
                );
                let members = storage_c.list_cohort_member_ids(pid, rec.id).unwrap();
                assert_eq!(
                    members.len(),
                    1,
                    "single-ID static cohort {idx} materialized {} members instead of 1",
                    members.len()
                );
                created_c.lock().unwrap().push((rec.id, pair_i));
                idx += 1;
                if done_c.load(Ordering::Acquire) && idx >= PAIRS {
                    break;
                }
            }
        })
    };

    // Thread B: all-160-ID static cohorts created concurrently during merges (Chal2 Probe 2C)
    let t_bulk_static = {
        let storage_c = storage.clone();
        let anon_c = Arc::clone(&anon_pids_arc);
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let runs_c = Arc::clone(&bulk_static_runs);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !done_c.load(Ordering::Acquire) || iter == 0 {
                let rec = storage_c
                    .create_cohort(
                        pid,
                        &CreateCohortInput {
                            name: format!("BulkStatic_{iter}"),
                            description: None,
                            is_static: true,
                            definition: CohortDefinition::default(),
                            static_person_ids: (*anon_c).clone(),
                        },
                        now,
                    )
                    .unwrap();
                assert_eq!(
                    rec.member_count, PAIRS as u64,
                    "bulk static cohort iter {iter} dropped merged members: got {}/{PAIRS}",
                    rec.member_count
                );
                let members = storage_c.list_cohort_member_ids(pid, rec.id).unwrap();
                assert_eq!(
                    members.len(),
                    PAIRS,
                    "bulk static cohort iter {iter} list_cohort_member_ids len {} != {PAIRS}",
                    members.len()
                );
                runs_c.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Thread C: continuous dynamic recompute_cohort(DynVip & DynPurchase) during merges (Chal1 3B-1 & Chal2 2D)
    let t_recompute = {
        let storage_c = storage.clone();
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let runs_c = Arc::clone(&recompute_runs);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !done_c.load(Ordering::Acquire) || iter == 0 {
                let vip_cnt = storage_c.recompute_cohort(pid, dyn_vip.id, now).unwrap();
                assert_eq!(
                    vip_cnt, PAIRS as u64,
                    "recompute_cohort(DynVip) iter {iter} dropped merged members: {vip_cnt}/{PAIRS}"
                );
                let buy_cnt = storage_c
                    .recompute_cohort(pid, dyn_purchase.id, now)
                    .unwrap();
                assert_eq!(
                    buy_cnt, PAIRS as u64,
                    "recompute_cohort(DynPurchase) iter {iter} dropped merged members: {buy_cnt}/{PAIRS}"
                );
                runs_c.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Main thread: execute all 160 MergeIntoPrimary $identify merges
    start_barrier.wait();
    for i in 0..PAIRS {
        let mut props = PropertyMap::new();
        props.insert("$anon_distinct_id".into(), json!(format!("cm_anon_{i}")));
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: format!("cm_user_{i}"),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(i as u64),
                        properties: props,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .unwrap();
        assert!(
            res.warnings.is_empty(),
            "merge {i} warnings: {:?}",
            res.warnings
        );
    }
    done.store(true, Ordering::Release);

    t_single_static
        .join()
        .expect("single static cohort thread must not panic");
    t_bulk_static
        .join()
        .expect("bulk static cohort thread must not panic");
    t_recompute
        .join()
        .expect("recompute cohort thread must not panic");

    assert!(bulk_static_runs.load(Ordering::Relaxed) >= 1);
    assert!(recompute_runs.load(Ordering::Relaxed) >= 1);

    // Post-merge verification WITHOUT any post-hoc recompute!
    let mut expected_user_pids = user_pids.clone();
    expected_user_pids.sort_unstable();

    for (label, cid) in [("DynVip", dyn_vip.id), ("DynPurchase", dyn_purchase.id)] {
        let rec = storage.get_cohort(pid, cid).unwrap().unwrap();
        assert_eq!(
            rec.member_count, PAIRS as u64,
            "{label} stored member_count drifted after merges"
        );
        let ids = storage.list_cohort_member_ids(pid, cid).unwrap();
        assert_eq!(
            ids, expected_user_pids,
            "{label} materialized member IDs must equal all {PAIRS} merged user_pids"
        );
    }

    // Verify InCohort feature flags return Bool(true) for ALL 160 merged users!
    for i in 0..PAIRS {
        let eval = storage
            .evaluate_flags_for_request(
                pid,
                &FlagsEvaluateRequest {
                    distinct_id: format!("cm_user_{i}"),
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        assert_eq!(
            eval.flags.get("f_vip_coh"),
            Some(&FlagValue::Bool(true)),
            "cm_user_{i} evicted from DynVip cohort flag!"
        );
        assert_eq!(
            eval.flags.get("f_buyer_coh"),
            Some(&FlagValue::Bool(true)),
            "cm_user_{i} evicted from DynPurchase cohort flag!"
        );
    }

    // Every single-ID static cohort created concurrently must now hold its migrated user_pid!
    for &(cid, pair_i) in single_static_created.lock().unwrap().iter() {
        let rec = storage.get_cohort(pid, cid).unwrap().unwrap();
        assert_eq!(rec.member_count, 1);
        assert_eq!(
            storage.list_cohort_member_ids(pid, cid).unwrap(),
            vec![user_pids[pair_i]],
            "single-ID static cohort {cid} lost member for pair {pair_i}"
        );
    }

    // Pre-merge control migrated cleanly and post-merge static creation resolves old anon_pid
    assert_eq!(
        storage.list_cohort_member_ids(pid, pre_ctrl.id).unwrap(),
        vec![user_pids[0]]
    );
    let post_ctrl = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "PostCtrlStatic".to_owned(),
                description: None,
                is_static: true,
                definition: CohortDefinition::default(),
                static_person_ids: vec![anon_pids[0]],
            },
            now,
        )
        .unwrap();
    assert_eq!(post_ctrl.member_count, 1);
    assert_eq!(
        storage.list_cohort_member_ids(pid, post_ctrl.id).unwrap(),
        vec![user_pids[0]]
    );
}

#[test]
fn concurrent_cohort_recompute_cross_db_did_not_perform_zero_false_positives() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const PAIRS: usize = 160;
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t1 = now - Duration::minutes(10);
    let t2 = now - Duration::minutes(5);

    // Seed 160 pairs where every cdp_anon_i has vip="yes" + "$pageview" + "purchase",
    // and every cdp_user_i has plan="pro" (no vip, no $pageview, no purchase).
    let mut seed_events = Vec::with_capacity(PAIRS * 3);
    for i in 0..PAIRS {
        let mut anon_set = PropertyMap::new();
        anon_set.insert("vip".into(), json!("yes"));
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("cdp_anon_{i}"),
            timestamp: Some(t1.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3) as u64),
            properties: PropertyMap::new(),
            set: Some(anon_set),
            set_once: None,
        });
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "purchase".to_owned(),
            distinct_id: format!("cdp_anon_{i}"),
            timestamp: Some((t1 + Duration::seconds(10)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3 + 1) as u64),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });

        let mut user_set = PropertyMap::new();
        user_set.insert("plan".into(), json!("pro"));
        seed_events.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$identify".to_owned(),
            distinct_id: format!("cdp_user_{i}"),
            timestamp: Some(t2.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some((i * 3 + 2) as u64),
            properties: PropertyMap::new(),
            set: Some(user_set),
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: seed_events,
            },
            t2 + Duration::seconds(1),
        )
        .unwrap();

    let vip_filter = PropertyFilter {
        key: "vip".to_owned(),
        value: Some(json!("yes")),
        operator: PropertyOperator::Exact,
        filter_type: PropertyFilterType::Person,
        negation: false,
        group_type_index: None,
    };

    // Exact truth is ALWAYS 0 (both pre-merge and post-merge, every vip=="yes" person performed "purchase")!
    let dyn_impossible = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "DynImpossible".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![
                        CohortRule::PersonProperty {
                            filter: vip_filter.clone(),
                        },
                        CohortRule::DidNotPerformEvent {
                            event: "purchase".to_owned(),
                            window_days: 30,
                            filters: vec![],
                        },
                    ],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(dyn_impossible.member_count, 0);

    // Exact truth is ALWAYS 160!
    let dyn_compound = storage
        .create_cohort(
            pid,
            &CreateCohortInput {
                name: "DynVipBuyer".to_owned(),
                description: None,
                is_static: false,
                definition: CohortDefinition {
                    logic: CohortLogic::And,
                    rules: vec![
                        CohortRule::PersonProperty { filter: vip_filter },
                        CohortRule::PerformedEvent {
                            event: "purchase".to_owned(),
                            count_op: ratata_storage::CountOp::Gte,
                            count: 1,
                            window_days: 30,
                            filters: vec![],
                        },
                    ],
                },
                static_person_ids: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(dyn_compound.member_count, PAIRS as u64);

    let done = Arc::new(AtomicBool::new(false));
    let start_barrier = Arc::new(Barrier::new(4));
    let impossible_runs = Arc::new(AtomicUsize::new(0));
    let compound_runs = Arc::new(AtomicUsize::new(0));
    let analytics_runs = Arc::new(AtomicUsize::new(0));

    // Thread 1: Hammer recompute_cohort(DynImpossible) -> MUST observe 0 false positives on EVERY run!
    let t_imp = {
        let storage_c = storage.clone();
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let runs_c = Arc::clone(&impossible_runs);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !done_c.load(Ordering::Acquire) || iter == 0 {
                let count = storage_c
                    .recompute_cohort(pid, dyn_impossible.id, now)
                    .unwrap();
                assert_eq!(
                    count, 0,
                    "CROSS-DB SPLIT-COMMIT FALSE POSITIVE on DynImpossible iter {iter}: count={count}, members={:?}",
                    storage_c.list_cohort_member_ids(pid, dyn_impossible.id).unwrap()
                );
                runs_c.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Thread 2: Hammer recompute_cohort(DynVipBuyer) -> MUST observe EXACTLY 160 on EVERY run!
    let t_comp = {
        let storage_c = storage.clone();
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let runs_c = Arc::clone(&compound_runs);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !done_c.load(Ordering::Acquire) || iter == 0 {
                let count = storage_c
                    .recompute_cohort(pid, dyn_compound.id, now)
                    .unwrap();
                assert_eq!(
                    count, PAIRS as u64,
                    "CROSS-DB SPLIT-COMMIT DROP on DynVipBuyer iter {iter}: count={count}/{PAIRS}"
                );
                runs_c.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Thread 3: Concurrently hammer cross-DB Trends (UniqueUsers + Person filter) & Strict/Ordered Funnels!
    let t_analytics = {
        let storage_c = storage.clone();
        let done_c = Arc::clone(&done);
        let sb = Arc::clone(&start_barrier);
        let runs_c = Arc::clone(&analytics_runs);
        std::thread::spawn(move || {
            let vip_af = AnalyticsPropertyFilter {
                key: "vip".to_owned(),
                value: Some(json!("yes")),
                operator: PropertyOperator::Exact,
                scope: AnalyticsFilterScope::Person,
                negation: false,
                group_type_index: None,
            };
            let range = DateRange::last_30_days(now);
            let trends_q = TrendsQuery {
                event: Some("purchase".to_owned()),
                range,
                interval: TimeInterval::Day,
                math: TrendsMath::UniqueUsers,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![vip_af.clone()],
            };
            let strict_funnel_q = FunnelQuery {
                steps: vec![
                    FunnelStepSpec {
                        event: "$pageview".to_owned(),
                        name: None,
                        filters: vec![],
                    },
                    FunnelStepSpec {
                        event: "purchase".to_owned(),
                        name: None,
                        filters: vec![],
                    },
                ],
                range,
                order_type: FunnelOrderType::Strict,
                window_seconds: 3600,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                aggregation_group_type_index: None,
                filters: vec![vip_af],
            };
            sb.wait();
            let mut iter = 0usize;
            while !done_c.load(Ordering::Acquire) || iter == 0 {
                let tr = storage_c.query_trends(pid, &trends_q, now).unwrap();
                assert_eq!(
                    tr.series[0].total as u64, PAIRS as u64,
                    "cross-DB trends UniqueUsers with Person filter skewed on iter {iter}: {}",
                    tr.series[0].total
                );
                let fnl = storage_c.query_funnel(pid, &strict_funnel_q, now).unwrap();
                assert_eq!(
                    (fnl.steps[0].count, fnl.steps[1].count),
                    (PAIRS as u64, PAIRS as u64),
                    "cross-DB strict funnel with Person filter skewed on iter {iter}: {:?}",
                    (fnl.steps[0].count, fnl.steps[1].count)
                );
                runs_c.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Main thread: commit all 160 $identify merges across core.db + events.db
    start_barrier.wait();
    for i in 0..PAIRS {
        let mut props = PropertyMap::new();
        props.insert("$anon_distinct_id".into(), json!(format!("cdp_anon_{i}")));
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$identify".to_owned(),
                        distinct_id: format!("cdp_user_{i}"),
                        timestamp: Some(now.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(i as u64),
                        properties: props,
                        set: None,
                        set_once: None,
                    }],
                },
                now,
            )
            .unwrap();
        assert!(res.warnings.is_empty());
    }
    done.store(true, Ordering::Release);

    t_imp
        .join()
        .expect("impossible cohort thread must not panic");
    t_comp
        .join()
        .expect("compound cohort thread must not panic");
    t_analytics
        .join()
        .expect("cross-DB analytics thread must not panic");

    assert!(impossible_runs.load(Ordering::Relaxed) >= 1);
    assert!(compound_runs.load(Ordering::Relaxed) >= 1);
    assert!(analytics_runs.load(Ordering::Relaxed) >= 1);
    assert!(storage
        .list_cohort_member_ids(pid, dyn_impossible.id)
        .unwrap()
        .is_empty());
    assert_eq!(
        storage
            .list_cohort_member_ids(pid, dyn_compound.id)
            .unwrap()
            .len(),
        PAIRS
    );
}

#[test]
fn concurrent_cohort_recompute_vs_delete_cohort_returns_not_found_never_fk_error() {
    const ITERS: usize = 60;
    const PERSONS: usize = 200;
    let (_dir, storage, pid, now) = setup_storage_and_project();

    // Seed 200 persons matching k == "v"
    let mut seed = Vec::with_capacity(PERSONS);
    for i in 0..PERSONS {
        let mut p = PropertyMap::new();
        p.insert("k".into(), json!("v"));
        seed.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$pageview".to_owned(),
            distinct_id: format!("del_race_u_{i}"),
            timestamp: Some((now - Duration::minutes(5)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(i as u64),
            properties: PropertyMap::new(),
            set: Some(p),
            set_once: None,
        });
    }
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: seed,
            },
            now,
        )
        .unwrap();

    let def = CohortDefinition {
        logic: CohortLogic::And,
        rules: vec![CohortRule::PersonProperty {
            filter: PropertyFilter {
                key: "k".to_owned(),
                value: Some(json!("v")),
                operator: PropertyOperator::Exact,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            },
        }],
    };

    let mut ok_count = 0usize;
    let mut not_found_count = 0usize;

    for iter in 0..ITERS {
        let coh = storage
            .create_cohort(
                pid,
                &CreateCohortInput {
                    name: format!("DelRaceCohort_{iter}"),
                    description: None,
                    is_static: false,
                    definition: def.clone(),
                    static_person_ids: vec![],
                },
                now,
            )
            .unwrap();
        assert_eq!(coh.member_count, PERSONS as u64);

        let barrier = Arc::new(Barrier::new(2));
        let s_recomp = storage.clone();
        let b_recomp = Arc::clone(&barrier);
        let cid = coh.id;

        let t_recomp = std::thread::spawn(move || {
            b_recomp.wait();
            s_recomp.recompute_cohort(pid, cid, now)
        });

        barrier.wait();
        let deleted = storage.delete_cohort(pid, cid).unwrap();
        assert!(deleted, "delete_cohort must return true on iter {iter}");

        match t_recomp.join().expect("recompute thread must not panic") {
            Ok(cnt) => {
                assert_eq!(cnt, PERSONS as u64);
                ok_count += 1;
            }
            Err(StorageError::NotFound(_)) => {
                not_found_count += 1;
            }
            Err(other) => {
                panic!(
                    "concurrent recompute_cohort vs delete_cohort returned unexpected error on iter {iter} (expected Ok or NotFound, NEVER FK 787): {other:?}"
                );
            }
        }
    }

    assert_eq!(ok_count + not_found_count, ITERS);
    assert!(
        not_found_count > 0,
        "expected delete-before-recompute race to exercise StorageError::NotFound at least once across {ITERS} iterations (ok={ok_count}, not_found={not_found_count})"
    );
}

#[test]
fn concurrent_cross_db_strict_funnel_and_explorer_reverse_merge_consistency() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const PAIRS: usize = 80;
    const PAD_EVENTS: usize = 25;
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let t0 = now - Duration::minutes(5);
    let pad_base = t0 - Duration::minutes(30);
    let t_tie = t0 + Duration::seconds(10);
    let funnel_range = DateRange::new(
        (t0 - Duration::minutes(1)).timestamp_millis(),
        (now + Duration::minutes(1)).timestamp_millis(),
    )
    .unwrap();

    // Helper to look up a distinct_id's current PersonId from core.db
    let lookup_pid = |did: &str| -> i64 {
        storage
            .with_reader(|conn| {
                let p: i64 = conn.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![pid, did],
                    |r| r.get(0),
                )?;
                Ok(p)
            })
            .unwrap()
    };

    // Helper to paginate list_events to completion and assert strict (ts_ms DESC, id DESC) cursor
    // order, non-increasing ts_ms, and zero duplicate event UUIDs.
    fn paginate_all(s: &Storage, pid: i64, q: &EventsExplorerQuery) -> Vec<ratata_core::Event> {
        let mut cursor: Option<String> = None;
        let mut prev_cursor_key: Option<(i64, i64)> = None;
        let mut prev_ts: Option<i64> = None;
        let mut seen_uuids: HashSet<Uuid> = HashSet::new();
        let mut all = Vec::new();
        for page_idx in 0..128 {
            let mut pq = q.clone();
            pq.cursor = cursor.clone();
            let page = s.list_events(pid, &pq).unwrap();
            for ev in &page.items {
                assert!(
                    seen_uuids.insert(ev.uuid),
                    "duplicate event uuid {:?} observed on page {page_idx} for query {q:?}",
                    ev.uuid
                );
                if let Some(pts) = prev_ts {
                    assert!(
                        pts >= ev.ts_ms,
                        "non-monotonic ts_ms ordering: prev={pts} < curr={} on page {page_idx}",
                        ev.ts_ms
                    );
                }
                prev_ts = Some(ev.ts_ms);
            }
            all.extend(page.items);
            if !page.has_more {
                assert!(
                    page.next_cursor.is_none(),
                    "has_more=false must yield next_cursor=None"
                );
                break;
            }
            let next_c = page
                .next_cursor
                .expect("has_more=true must yield Some(next_cursor)");
            let decoded = decode_cursor(&next_c).expect("valid cursor");
            if let Some(prev_k) = prev_cursor_key {
                assert!(
                    prev_k > decoded,
                    "cursor keys must strictly decrease in (ts_ms DESC, id DESC): prev={prev_k:?} <= curr={decoded:?}"
                );
            }
            prev_cursor_key = Some(decoded);
            cursor = Some(next_c);
        }
        all
    }

    // -------------------------------------------------------------------------
    // Seed ALL 4 Wave 6 reverse-merge datasets:
    //   (A) 2-step Strict funnel FP: user has step_a + step_b; anon has vip_fp="yes" + intervening_noise (+ same-ms tie subset)
    //   (B) 3-step Strict funnel FN: user has step_x + step_y; anon has vip_fn="yes" + step_c (+ same-ms tie subset)
    //   (C) Explorer single-merge pairs: anon has vip_ex="yes" + anon_signup + 2 tie_ev@t_tie; user has user_login + 2 tie_ev@t_tie
    //   (D) Explorer multi-alias fan-in: ma_a pre-merged into ma_u; ma_b has vip_b="yes" + from_b + ma_tie@t_tie
    // -------------------------------------------------------------------------
    let mut seq = 100u64;
    let mut seed_batch = Vec::new();

    for i in 0..PAIRS {
        // --- Dataset A (2-step Strict FP) ---
        let mut plan_props = PropertyMap::new();
        plan_props.insert("plan".into(), json!("pro"));
        let mut vip_fp = PropertyMap::new();
        vip_fp.insert("vip_fp".into(), json!("yes"));

        if i < 60 {
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_a".to_owned(),
                distinct_id: format!("sf_fp_user_{i}"),
                timestamp: Some((t0 + Duration::seconds(10)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: Some(plan_props.clone()),
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_b".to_owned(),
                distinct_id: format!("sf_fp_user_{i}"),
                timestamp: Some((t0 + Duration::seconds(30)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "intervening_noise".to_owned(),
                distinct_id: format!("sf_fp_anon_{i}"),
                timestamp: Some((t0 + Duration::seconds(20)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: Some(vip_fp),
                set_once: None,
            });
        } else {
            // Exact same-ms tie across user_i (seq=1, seq=3) and anon_i (seq=2)!
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_a".to_owned(),
                distinct_id: format!("sf_fp_user_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: Some(plan_props.clone()),
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_b".to_owned(),
                distinct_id: format!("sf_fp_user_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "intervening_noise".to_owned(),
                distinct_id: format!("sf_fp_anon_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: Some(vip_fp),
                set_once: None,
            });
        }
        for k in 0..PAD_EVENTS {
            seq += 1;
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "bg_pad".to_owned(),
                distinct_id: format!("sf_fp_anon_{i}"),
                timestamp: Some((pad_base + Duration::milliseconds(k as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }

        // --- Dataset B (3-step Strict FN) ---
        let mut vip_fn = PropertyMap::new();
        vip_fn.insert("vip_fn".into(), json!("yes"));
        if i < 60 {
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_x".to_owned(),
                distinct_id: format!("sf_fn_user_{i}"),
                timestamp: Some((t0 + Duration::seconds(10)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: Some(plan_props.clone()),
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_y".to_owned(),
                distinct_id: format!("sf_fn_user_{i}"),
                timestamp: Some((t0 + Duration::seconds(20)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_c".to_owned(),
                distinct_id: format!("sf_fn_anon_{i}"),
                timestamp: Some((t0 + Duration::seconds(30)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: PropertyMap::new(),
                set: Some(vip_fn),
                set_once: None,
            });
        } else {
            // Exact same-ms tie across user_i (seq=1, seq=2) and anon_i (seq=3)!
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_x".to_owned(),
                distinct_id: format!("sf_fn_user_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: Some(plan_props.clone()),
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_y".to_owned(),
                distinct_id: format!("sf_fn_user_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "step_c".to_owned(),
                distinct_id: format!("sf_fn_anon_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: PropertyMap::new(),
                set: Some(vip_fn),
                set_once: None,
            });
        }
        for k in 0..PAD_EVENTS {
            seq += 1;
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "bg_pad".to_owned(),
                distinct_id: format!("sf_fn_anon_{i}"),
                timestamp: Some((pad_base + Duration::milliseconds(k as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }

        // --- Dataset C (Explorer single-merge pairs + 4-event same-ms tie cluster) ---
        let mut vip_ex = PropertyMap::new();
        vip_ex.insert("vip_ex".into(), json!("yes"));
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "anon_signup".to_owned(),
            distinct_id: format!("ex_anon_{i}"),
            timestamp: Some((t0 + Duration::seconds(5)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(10),
            properties: PropertyMap::new(),
            set: Some(vip_ex),
            set_once: None,
        });
        for k in 0..2 {
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "tie_ev".to_owned(),
                distinct_id: format!("ex_anon_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(20 + k),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        for k in 0..PAD_EVENTS {
            seq += 1;
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "ex_pad".to_owned(),
                distinct_id: format!("ex_anon_{i}"),
                timestamp: Some((pad_base + Duration::milliseconds(k as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "user_login".to_owned(),
            distinct_id: format!("ex_user_{i}"),
            timestamp: Some((t0 + Duration::seconds(6)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(11),
            properties: PropertyMap::new(),
            set: Some(plan_props.clone()),
            set_once: None,
        });
        for k in 0..2 {
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "tie_ev".to_owned(),
                distinct_id: format!("ex_user_{i}"),
                timestamp: Some(t_tie.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(30 + k),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }

        // --- Dataset D (Multi-alias fan-in: ma_a_i -> ma_u_i pre-merged; ma_b_i -> ma_u_i races) ---
        let mut vip_b = PropertyMap::new();
        vip_b.insert("vip_b".into(), json!("yes"));
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "from_u".to_owned(),
            distinct_id: format!("ma_u_{i}"),
            timestamp: Some((t0 + Duration::seconds(1)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(1),
            properties: PropertyMap::new(),
            set: Some(plan_props),
            set_once: None,
        });
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "ma_tie".to_owned(),
            distinct_id: format!("ma_u_{i}"),
            timestamp: Some(t_tie.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(10),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "from_a".to_owned(),
            distinct_id: format!("ma_a_{i}"),
            timestamp: Some((t0 + Duration::seconds(2)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(2),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "ma_tie".to_owned(),
            distinct_id: format!("ma_a_{i}"),
            timestamp: Some(t_tie.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(11),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "from_b".to_owned(),
            distinct_id: format!("ma_b_{i}"),
            timestamp: Some((t0 + Duration::seconds(3)).to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(3),
            properties: PropertyMap::new(),
            set: Some(vip_b),
            set_once: None,
        });
        seed_batch.push(IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "ma_tie".to_owned(),
            distinct_id: format!("ma_b_{i}"),
            timestamp: Some(t_tie.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(12),
            properties: PropertyMap::new(),
            set: None,
            set_once: None,
        });
        for k in 0..PAD_EVENTS {
            seq += 1;
            seed_batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "ma_pad".to_owned(),
                distinct_id: format!("ma_b_{i}"),
                timestamp: Some((pad_base + Duration::milliseconds(k as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
    }

    // Ingest seed events in chunks of 500
    for chunk in seed_batch.chunks(500) {
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: chunk.to_vec(),
                },
                now,
            )
            .unwrap();
        assert!(res.warnings.is_empty());
    }

    // Record raw person_ids BEFORE merges (including ma_a_pids BEFORE pre-merging ma_a -> ma_u!)
    let ex_user_pids: Arc<Vec<i64>> = Arc::new(
        (0..PAIRS)
            .map(|i| lookup_pid(&format!("ex_user_{i}")))
            .collect(),
    );
    let ma_a_pids: Arc<Vec<i64>> = Arc::new(
        (0..PAIRS)
            .map(|i| lookup_pid(&format!("ma_a_{i}")))
            .collect(),
    );
    let ma_u_pids: Arc<Vec<i64>> = Arc::new(
        (0..PAIRS)
            .map(|i| lookup_pid(&format!("ma_u_{i}")))
            .collect(),
    );

    // Pre-merge ma_a_i -> ma_u_i so Dataset D starts as a pre-existing merge awaiting fan-in of ma_b_i
    {
        let pre_merges: Vec<IngestEvent> = (0..PAIRS)
            .map(|i| {
                let mut props = PropertyMap::new();
                props.insert("$anon_distinct_id".into(), json!(format!("ma_a_{i}")));
                IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: format!("ma_u_{i}"),
                    timestamp: Some((t0 + Duration::seconds(4)).to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(i as u64),
                    properties: props,
                    set: None,
                    set_once: None,
                }
            })
            .collect();
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: pre_merges,
                },
                now,
            )
            .unwrap();
        assert!(res.warnings.is_empty());
    }

    let q_strict_fp = FunnelQuery {
        steps: vec![
            FunnelStepSpec {
                event: "step_a".to_owned(),
                name: None,
                filters: vec![],
            },
            FunnelStepSpec {
                event: "step_b".to_owned(),
                name: None,
                filters: vec![],
            },
        ],
        range: funnel_range,
        order_type: FunnelOrderType::Strict,
        window_seconds: 3600,
        breakdown: None,
        breakdown_type: BreakdownType::Event,
        breakdown_group_type_index: None,
        breakdown_limit: None,
        aggregation_group_type_index: None,
        filters: vec![AnalyticsPropertyFilter {
            scope: AnalyticsFilterScope::Person,
            group_type_index: None,
            key: "vip_fp".to_owned(),
            operator: PropertyOperator::Exact,
            value: Some(json!("yes")),
            negation: false,
        }],
    };
    let q_strict_fn = FunnelQuery {
        steps: vec![
            FunnelStepSpec {
                event: "step_x".to_owned(),
                name: None,
                filters: vec![],
            },
            FunnelStepSpec {
                event: "step_y".to_owned(),
                name: None,
                filters: vec![],
            },
            FunnelStepSpec {
                event: "step_c".to_owned(),
                name: None,
                filters: vec![],
            },
        ],
        range: funnel_range,
        order_type: FunnelOrderType::Strict,
        window_seconds: 3600,
        breakdown: None,
        breakdown_type: BreakdownType::Event,
        breakdown_group_type_index: None,
        breakdown_limit: None,
        aggregation_group_type_index: None,
        filters: vec![AnalyticsPropertyFilter {
            scope: AnalyticsFilterScope::Person,
            group_type_index: None,
            key: "vip_fn".to_owned(),
            operator: PropertyOperator::Exact,
            value: Some(json!("yes")),
            negation: false,
        }],
    };

    // Pre-merge oracle checks
    let pre_fp = storage.query_funnel(pid, &q_strict_fp, now).unwrap();
    assert_eq!((pre_fp.steps[0].count, pre_fp.steps[1].count), (0, 0));
    let pre_fn = storage.query_funnel(pid, &q_strict_fn, now).unwrap();
    assert_eq!(
        (
            pre_fn.steps[0].count,
            pre_fn.steps[1].count,
            pre_fn.steps[2].count
        ),
        (0, 0, 0)
    );

    let start_barrier = Arc::new(Barrier::new(5));
    let done = Arc::new(AtomicBool::new(false));
    let active_idx = Arc::new(AtomicUsize::new(0));
    let fp_runs = Arc::new(AtomicUsize::new(0));
    let fn_runs = Arc::new(AtomicUsize::new(0));
    let ex_runs = Arc::new(AtomicUsize::new(0));
    let ex_merged_hits = Arc::new(AtomicUsize::new(0));
    let ma_runs = Arc::new(AtomicUsize::new(0));
    let ma_merged_hits = Arc::new(AtomicUsize::new(0));

    // Reader 1: 2-step Strict funnel FP invariant (steps[1].count MUST ALWAYS be 0!)
    let t_fp = {
        let s = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let d = Arc::clone(&done);
        let runs = Arc::clone(&fp_runs);
        let q = q_strict_fp.clone();
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !d.load(Ordering::Acquire) || iter == 0 {
                let res = s.query_funnel(pid, &q, now).unwrap();
                assert_eq!(
                    res.steps[1].count, 0,
                    "2-step Strict funnel fabricated phantom conversion on iter {iter}: counts=({}, {})",
                    res.steps[0].count, res.steps[1].count
                );
                assert!(res.steps[0].count <= PAIRS as u64);
                runs.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Reader 2: 3-step Strict funnel FN invariant (s0 == s1 == s2 MUST ALWAYS hold!)
    let t_fn = {
        let s = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let d = Arc::clone(&done);
        let runs = Arc::clone(&fn_runs);
        let q = q_strict_fn.clone();
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !d.load(Ordering::Acquire) || iter == 0 {
                let res = s.query_funnel(pid, &q, now).unwrap();
                let (c0, c1, c2) = (res.steps[0].count, res.steps[1].count, res.steps[2].count);
                assert!(
                    c0 == c1 && c1 == c2,
                    "3-step Strict funnel dropped Step 2 on iter {iter}: counts=({c0}, {c1}, {c2})"
                );
                assert!(c0 <= PAIRS as u64);
                runs.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Reader 3: Explorer list_events(distinct_id), list_events(person_id: user_pid), get_person(user_pid) + tie pagination
    let t_ex = {
        let s = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let d = Arc::clone(&done);
        let aidx = Arc::clone(&active_idx);
        let runs = Arc::clone(&ex_runs);
        let merged_hits = Arc::clone(&ex_merged_hits);
        let user_pids = Arc::clone(&ex_user_pids);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !d.load(Ordering::Acquire) || iter == 0 {
                let i = aidx.load(Ordering::Acquire).min(PAIRS - 1);
                let anon_did = format!("ex_anon_{i}");
                let user_pid = user_pids[i];

                // (1) list_events(distinct_id = ex_anon_i, event = anon_signup) MUST ALWAYS return 1 event!
                let anon_page = s
                    .list_events(
                        pid,
                        &EventsExplorerQuery {
                            distinct_id: Some(anon_did.clone()),
                            event: Some("anon_signup".to_owned()),
                            limit: Some(50),
                            ..Default::default()
                        },
                    )
                    .unwrap();
                assert_eq!(
                    anon_page.items.len(),
                    1,
                    "list_events(distinct_id={anon_did}, event=anon_signup) dropped anon event on iter {iter}"
                );

                // (2) Cursor-paginate tie_ev via distinct_id=ex_anon_i with limit=1 (strict (ts_ms DESC, id DESC))
                let anon_ties = paginate_all(
                    &s,
                    pid,
                    &EventsExplorerQuery {
                        distinct_id: Some(anon_did.clone()),
                        event: Some("tie_ev".to_owned()),
                        limit: Some(1),
                        ..Default::default()
                    },
                );
                assert!(
                    anon_ties.len() == 2 || anon_ties.len() == 4,
                    "list_events(distinct_id={anon_did}, event=tie_ev) returned torn tie count {} on iter {iter} (expected 2 pre-merge or 4 merged)",
                    anon_ties.len()
                );

                // (3) get_person(pid, user_pid, 50): zero torn PersonDetail, zero duplicates, strict ts_ms DESC
                let detail = s
                    .get_person(pid, user_pid, 50)
                    .unwrap()
                    .expect("user_pid must always resolve");
                assert_eq!(detail.person.id, user_pid);
                let mut seen_u: HashSet<Uuid> = HashSet::new();
                let mut prev_ts: Option<i64> = None;
                for ev in &detail.recent_events {
                    assert!(
                        seen_u.insert(ev.uuid),
                        "duplicate uuid {:?} in get_person({user_pid}) recent_events",
                        ev.uuid
                    );
                    assert_eq!(ev.person_id, Some(user_pid));
                    if let Some(pts) = prev_ts {
                        assert!(pts >= ev.ts_ms);
                    }
                    prev_ts = Some(ev.ts_ms);
                }
                let is_merged = detail.person.distinct_ids.iter().any(|x| x == &anon_did)
                    || detail.person.properties.get("vip_ex") == Some(&json!("yes"));
                if is_merged {
                    merged_hits.fetch_add(1, Ordering::Relaxed);
                    let has_anon_signup = detail
                        .recent_events
                        .iter()
                        .any(|e| e.event == "anon_signup");
                    let tie_cnt = detail
                        .recent_events
                        .iter()
                        .filter(|e| e.event == "tie_ev")
                        .count();
                    assert!(
                        has_anon_signup && tie_cnt == 4,
                        "torn get_person({user_pid}) on iter {iter}: merged in C2 (distinct_ids={:?}) yet recent_events had anon_signup={has_anon_signup}, tie_cnt={tie_cnt}",
                        detail.person.distinct_ids
                    );

                    // Once C2 is committed (monotonic!), list_events(person_id: user_pid) MUST also see
                    // anon_signup and all 4 same-ms tie_ev rows across cursor pagination!
                    let user_signup = s
                        .list_events(
                            pid,
                            &EventsExplorerQuery {
                                person_id: Some(user_pid),
                                event: Some("anon_signup".to_owned()),
                                limit: Some(50),
                                ..Default::default()
                            },
                        )
                        .unwrap();
                    assert_eq!(
                        user_signup.items.len(),
                        1,
                        "list_events(person_id={user_pid}, event=anon_signup) dropped merged event on iter {iter}"
                    );
                    let user_ties = paginate_all(
                        &s,
                        pid,
                        &EventsExplorerQuery {
                            person_id: Some(user_pid),
                            event: Some("tie_ev".to_owned()),
                            limit: Some(1),
                            ..Default::default()
                        },
                    );
                    assert_eq!(
                        user_ties.len(),
                        4,
                        "list_events(person_id={user_pid}, event=tie_ev) dropped merged ties on iter {iter}"
                    );
                } else {
                    // Pre-merge (or racing into merge): list_events(person_id: user_pid) must yield 2 or 4 ties, never 0/1/3
                    let user_ties = paginate_all(
                        &s,
                        pid,
                        &EventsExplorerQuery {
                            person_id: Some(user_pid),
                            event: Some("tie_ev".to_owned()),
                            limit: Some(1),
                            ..Default::default()
                        },
                    );
                    assert!(
                        user_ties.len() == 2 || user_ties.len() == 4,
                        "list_events(person_id={user_pid}, event=tie_ev) returned torn tie count {} on iter {iter}",
                        user_ties.len()
                    );
                }

                runs.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Reader 4: Multi-alias fan-in get_person(pid, ma_a_pid, 50) + list_events(person_id: ma_a_pid)
    let t_ma = {
        let s = storage.clone();
        let sb = Arc::clone(&start_barrier);
        let d = Arc::clone(&done);
        let aidx = Arc::clone(&active_idx);
        let runs = Arc::clone(&ma_runs);
        let merged_hits = Arc::clone(&ma_merged_hits);
        let a_pids = Arc::clone(&ma_a_pids);
        let u_pids = Arc::clone(&ma_u_pids);
        std::thread::spawn(move || {
            sb.wait();
            let mut iter = 0usize;
            while !d.load(Ordering::Acquire) || iter == 0 {
                let i = aidx.load(Ordering::Acquire).min(PAIRS - 1);
                let ma_a_pid = a_pids[i];
                let ma_u_pid = u_pids[i];
                let ma_b_did = format!("ma_b_{i}");

                let detail = s
                    .get_person(pid, ma_a_pid, 50)
                    .unwrap()
                    .expect("pre-merged ma_a_pid must resolve to ma_u_pid");
                assert_eq!(detail.person.id, ma_u_pid);
                let mut seen_u: HashSet<Uuid> = HashSet::new();
                let mut prev_ts: Option<i64> = None;
                for ev in &detail.recent_events {
                    assert!(
                        seen_u.insert(ev.uuid),
                        "duplicate uuid {:?} in multi-alias get_person({ma_a_pid})",
                        ev.uuid
                    );
                    assert_eq!(ev.person_id, Some(ma_u_pid));
                    if let Some(pts) = prev_ts {
                        assert!(pts >= ev.ts_ms);
                    }
                    prev_ts = Some(ev.ts_ms);
                }
                let b_merged = detail.person.distinct_ids.iter().any(|x| x == &ma_b_did)
                    || detail.person.properties.get("vip_b") == Some(&json!("yes"));
                if b_merged {
                    merged_hits.fetch_add(1, Ordering::Relaxed);
                    let has_a = detail.recent_events.iter().any(|e| e.event == "from_a");
                    let has_u = detail.recent_events.iter().any(|e| e.event == "from_u");
                    let has_b = detail.recent_events.iter().any(|e| e.event == "from_b");
                    let tie_cnt = detail
                        .recent_events
                        .iter()
                        .filter(|e| e.event == "ma_tie")
                        .count();
                    assert!(
                        has_a && has_u && has_b && tie_cnt == 3,
                        "torn multi-alias get_person(ma_a_pid={ma_a_pid}) on iter {iter}: has_a={has_a}, has_u={has_u}, has_b={has_b}, tie_cnt={tie_cnt}"
                    );

                    let ma_ties = paginate_all(
                        &s,
                        pid,
                        &EventsExplorerQuery {
                            person_id: Some(ma_a_pid),
                            event: Some("ma_tie".to_owned()),
                            limit: Some(1),
                            ..Default::default()
                        },
                    );
                    assert_eq!(
                        ma_ties.len(),
                        3,
                        "multi-alias list_events(person_id={ma_a_pid}, event=ma_tie) dropped merged tie on iter {iter}"
                    );
                }

                runs.fetch_add(1, Ordering::Relaxed);
                iter += 1;
            }
        })
    };

    // Main thread: commit all 80 merge waves (4 $identify merges per wave = 100+ event row rewrites per wave)
    start_barrier.wait();
    for i in 0..PAIRS {
        active_idx.store(i, Ordering::Release);
        let mk_id = |user: String, anon: String, s_num: u64| {
            let mut props = PropertyMap::new();
            props.insert("$anon_distinct_id".into(), json!(anon));
            IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$identify".to_owned(),
                distinct_id: user,
                timestamp: Some(now.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(s_num),
                properties: props,
                set: None,
                set_once: None,
            }
        };
        let res = storage
            .ingest_batch(
                pid,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: vec![
                        mk_id(format!("sf_fp_user_{i}"), format!("sf_fp_anon_{i}"), 1),
                        mk_id(format!("sf_fn_user_{i}"), format!("sf_fn_anon_{i}"), 2),
                        mk_id(format!("ex_user_{i}"), format!("ex_anon_{i}"), 3),
                        mk_id(format!("ma_u_{i}"), format!("ma_b_{i}"), 4),
                    ],
                },
                now,
            )
            .unwrap();
        assert!(res.warnings.is_empty());
    }
    done.store(true, Ordering::Release);

    t_fp.join().expect("strict FP thread must not panic");
    t_fn.join().expect("strict FN thread must not panic");
    t_ex.join().expect("explorer thread must not panic");
    t_ma.join().expect("multi-alias thread must not panic");

    assert!(fp_runs.load(Ordering::Relaxed) >= 1);
    assert!(fn_runs.load(Ordering::Relaxed) >= 1);
    assert!(ex_runs.load(Ordering::Relaxed) >= 1);
    assert!(ma_runs.load(Ordering::Relaxed) >= 1);
    assert!(
        ex_merged_hits.load(Ordering::Relaxed) >= 1,
        "expected explorer reader to observe merged C2 state concurrently"
    );
    assert!(
        ma_merged_hits.load(Ordering::Relaxed) >= 1,
        "expected multi-alias reader to observe merged C2 state concurrently"
    );

    // Post-merge oracle checks (funnels + explorer single-merge + multi-alias fan-in)
    let post_fp = storage.query_funnel(pid, &q_strict_fp, now).unwrap();
    assert_eq!(
        (post_fp.steps[0].count, post_fp.steps[1].count),
        (PAIRS as u64, 0)
    );
    let post_fn = storage.query_funnel(pid, &q_strict_fn, now).unwrap();
    assert_eq!(
        (
            post_fn.steps[0].count,
            post_fn.steps[1].count,
            post_fn.steps[2].count
        ),
        (PAIRS as u64, PAIRS as u64, PAIRS as u64)
    );
    for i in [0, PAIRS / 2, PAIRS - 1] {
        let d_ex = storage
            .get_person(pid, ex_user_pids[i], 50)
            .unwrap()
            .unwrap();
        assert_eq!(
            d_ex.recent_events
                .iter()
                .filter(|e| e.event == "tie_ev")
                .count(),
            4
        );
        assert!(d_ex.recent_events.iter().any(|e| e.event == "anon_signup"));
        let d_ma = storage.get_person(pid, ma_a_pids[i], 50).unwrap().unwrap();
        assert_eq!(d_ma.person.id, ma_u_pids[i]);
        assert_eq!(
            d_ma.recent_events
                .iter()
                .filter(|e| e.event == "ma_tie")
                .count(),
            3
        );
        assert!(d_ma.recent_events.iter().any(|e| e.event == "from_a"));
        assert!(d_ma.recent_events.iter().any(|e| e.event == "from_b"));
        assert!(d_ma.recent_events.iter().any(|e| e.event == "from_u"));
    }
}

#[test]
fn daily_person_rollups_merge_dedup_empty_partial_overlap_and_coalesced_batch() {
    let (_dir, storage, proj1_id, _now) = setup_storage_and_project();
    let day1 = DateTime::parse_from_rfc3339("2026-12-18T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let day2 = day1 + Duration::days(1);
    let day3 = day1 + Duration::days(2);
    let day4 = day1 + Duration::days(3);
    let day1_ep = day1.timestamp().div_euclid(86_400);
    let day2_ep = day2.timestamp().div_euclid(86_400);
    let day3_ep = day3.timestamp().div_euclid(86_400);
    let day4_ep = day4.timestamp().div_euclid(86_400);

    let proj2 = storage
        .create_project(
            &CreateProjectInput {
                name: "Tenant Two".to_owned(),
                slug: Some("tenant-two-dpr".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(90),
                replay_ttl_days: Some(7),
            },
            day1,
        )
        .unwrap();
    let proj2_id = proj2.id;

    let mk_event = |event: &str, did: &str, ts: DateTime<Utc>, seq: u64| IngestEvent {
        uuid: Some(Uuid::now_v7()),
        event: event.to_owned(),
        distinct_id: did.to_owned(),
        timestamp: Some(ts.to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: Some(seq),
        properties: PropertyMap::new(),
        set: None,
        set_once: None,
    };
    let mk_identify = |user: &str, anon: &str, ts: DateTime<Utc>, seq: u64| {
        let mut props = PropertyMap::new();
        props.insert("$anon_distinct_id".into(), json!(anon));
        IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: "$identify".to_owned(),
            distinct_id: user.to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(seq),
            properties: props,
            set: None,
            set_once: None,
        }
    };
    let lookup_pid = |project_id: i64, did: &str| -> i64 {
        storage
            .with_reader(|conn| {
                let pid: i64 = conn.query_row(
                    "SELECT person_id FROM person_distinct_ids WHERE project_id = ?1 AND distinct_id = ?2",
                    rusqlite::params![project_id, did],
                    |r| r.get(0),
                )?;
                Ok(pid)
            })
            .unwrap()
    };
    let dpr_days = |project_id: i64, person_id: i64| -> Vec<i64> {
        storage
            .with_reader(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT day_epoch FROM daily_person_rollups
                     WHERE project_id = ?1 AND person_id = ?2
                     ORDER BY day_epoch ASC",
                )?;
                let rows = stmt
                    .query_map(rusqlite::params![project_id, person_id], |r| r.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .unwrap()
    };

    // -------------------------------------------------------------------------
    // Scenario 1: Merge when `daily_person_rollups` is strictly EMPTY (0 rows)
    // -------------------------------------------------------------------------
    let empty_dir = TempDir::new().unwrap();
    let empty_storage = Storage::open(StorageConfig::new(empty_dir.path())).unwrap();
    let empty_proj = empty_storage
        .create_project(
            &CreateProjectInput {
                name: "Empty DPR".to_owned(),
                slug: Some("empty-dpr".to_owned()),
                timezone: None,
                retention_days: None,
                replay_ttl_days: None,
            },
            day1,
        )
        .unwrap();
    let seeded_pids = empty_storage
        .seed_persons_batch(
            empty_proj.id,
            &[
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    is_identified: false,
                    distinct_ids: vec!["empty_anon".to_owned()],
                    properties_json: "{}".to_owned(),
                    created_at_ms: day1.timestamp_millis(),
                    updated_at_ms: day1.timestamp_millis(),
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    is_identified: true,
                    distinct_ids: vec!["empty_user".to_owned()],
                    properties_json: "{}".to_owned(),
                    created_at_ms: day1.timestamp_millis(),
                    updated_at_ms: day1.timestamp_millis(),
                },
            ],
        )
        .unwrap();
    let empty_dpr_before: i64 = empty_storage
        .with_reader(|conn| {
            let cnt: i64 =
                conn.query_row("SELECT COUNT(*) FROM daily_person_rollups", [], |r| {
                    r.get(0)
                })?;
            Ok(cnt)
        })
        .unwrap();
    assert_eq!(empty_dpr_before, 0, "daily_person_rollups must start empty");

    let empty_resp = empty_storage
        .ingest_batch(
            empty_proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_identify("empty_user", "empty_anon", day2, 1)],
            },
            day2,
        )
        .unwrap();
    assert_eq!(empty_resp.accepted, 1);
    assert!(empty_resp.warnings.is_empty());

    let (sec_cnt, pri_days): (i64, Vec<i64>) = empty_storage
        .with_reader(|conn| {
            let sec: i64 = conn.query_row(
                "SELECT COUNT(*) FROM daily_person_rollups WHERE project_id = ?1 AND person_id = ?2",
                rusqlite::params![empty_proj.id, seeded_pids[0]],
                |r| r.get(0),
            )?;
            let mut stmt = conn.prepare(
                "SELECT day_epoch FROM daily_person_rollups WHERE project_id = ?1 AND person_id = ?2 ORDER BY day_epoch ASC",
            )?;
            let pri = stmt
                .query_map(rusqlite::params![empty_proj.id, seeded_pids[1]], |r| {
                    r.get(0)
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok((sec, pri))
        })
        .unwrap();
    assert_eq!(sec_cnt, 0);
    assert_eq!(pri_days, vec![day2_ep]);

    // -------------------------------------------------------------------------
    // Scenario 2: Partial-overlap multi-day merge (Days 1+2 vs Days 2+3) + tenant isolation
    // -------------------------------------------------------------------------
    for project_id in [proj1_id, proj2_id] {
        let seed_batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: vec![
                // anon_overlap: Days 1 & 2
                mk_event("$pageview", "anon_overlap", day1, 1),
                mk_event("$pageview", "anon_overlap", day2, 2),
                // user_overlap: Days 2 & 3
                mk_event("$pageview", "user_overlap", day2, 3),
                mk_event("$pageview", "user_overlap", day3, 4),
                // control_user: Days 1, 2, 3
                mk_event("$pageview", "control_user", day1, 5),
                mk_event("$pageview", "control_user", day2, 6),
                mk_event("$pageview", "control_user", day3, 7),
            ],
        };
        let resp = storage.ingest_batch(project_id, &seed_batch, day3).unwrap();
        assert_eq!(resp.accepted, 7);
    }

    let p1_anon_pid = lookup_pid(proj1_id, "anon_overlap");
    let p1_user_pid = lookup_pid(proj1_id, "user_overlap");
    let p2_anon_pid = lookup_pid(proj2_id, "anon_overlap");
    let p2_user_pid = lookup_pid(proj2_id, "user_overlap");

    let range_1_3 = DateRange::new(day1.timestamp_millis(), day3.timestamp_millis()).unwrap();
    let ov_p1_before = storage
        .query_overview(
            proj1_id,
            &OverviewQuery {
                range: range_1_3,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    let series_counts = |ov: &ratata_storage::OverviewResponse| -> Vec<u64> {
        ov.dau_series.iter().map(|p| p.count).collect()
    };
    assert_eq!(series_counts(&ov_p1_before), vec![2, 3, 2]);
    assert_eq!(
        (ov_p1_before.dau, ov_p1_before.wau, ov_p1_before.mau),
        (2, 3, 3)
    );

    // Merge anon_overlap -> user_overlap in proj1 ONLY on Day 3
    let merge_resp = storage
        .ingest_batch(
            proj1_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_identify("user_overlap", "anon_overlap", day3, 10)],
            },
            day3,
        )
        .unwrap();
    assert_eq!(merge_resp.accepted, 1);
    assert!(merge_resp.warnings.is_empty());

    assert_eq!(
        dpr_days(proj1_id, p1_anon_pid),
        Vec::<i64>::new(),
        "secondary person must have 0 daily_person_rollups rows after merge"
    );
    assert_eq!(
        dpr_days(proj1_id, p1_user_pid),
        vec![day1_ep, day2_ep, day3_ep],
        "primary person must have deduplicated union of Days 1, 2, 3"
    );

    let ov_p1_after = storage
        .query_overview(
            proj1_id,
            &OverviewQuery {
                range: range_1_3,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!(
        series_counts(&ov_p1_after),
        vec![2, 2, 2],
        "Day 2 DAU must deduplicate merged anon_overlap + user_overlap from 3 -> 2"
    );
    assert_eq!(
        (ov_p1_after.dau, ov_p1_after.wau, ov_p1_after.mau),
        (2, 2, 2)
    );

    let trends_p1_after = storage
        .query_trends(
            proj1_id,
            &TrendsQuery {
                event: None,
                range: range_1_3,
                interval: TimeInterval::Day,
                math: TrendsMath::UniqueUsers,
                math_group_type_index: None,
                math_property: None,
                breakdown: None,
                breakdown_type: BreakdownType::Event,
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: Vec::new(),
            },
            day3,
        )
        .unwrap();
    assert_eq!(trends_p1_after.series[0].data, vec![2.0, 2.0, 2.0]);

    // Verify proj2 is 100% untouched despite identical distinct_ids!
    assert_eq!(dpr_days(proj2_id, p2_anon_pid), vec![day1_ep, day2_ep]);
    assert_eq!(dpr_days(proj2_id, p2_user_pid), vec![day2_ep, day3_ep]);
    let ov_p2_untouched = storage
        .query_overview(
            proj2_id,
            &OverviewQuery {
                range: range_1_3,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!(series_counts(&ov_p2_untouched), vec![2, 3, 2]);
    assert_eq!(
        (
            ov_p2_untouched.dau,
            ov_p2_untouched.wau,
            ov_p2_untouched.mau
        ),
        (2, 3, 3)
    );

    // -------------------------------------------------------------------------
    // Scenario 3: Multiple merges in ONE coalesced multi-project batch
    // -------------------------------------------------------------------------
    storage
        .ingest_batch(
            proj1_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    // multi_anon_a: Days 1 & 2
                    mk_event("$pageview", "multi_anon_a", day1, 20),
                    mk_event("$pageview", "multi_anon_a", day2, 21),
                    // multi_anon_b: Days 2 & 4
                    mk_event("$pageview", "multi_anon_b", day2, 22),
                    mk_event("$pageview", "multi_anon_b", day4, 23),
                    // multi_user: Days 3 & 4
                    mk_event("$pageview", "multi_user", day3, 24),
                    mk_event("$pageview", "multi_user", day4, 25),
                ],
            },
            day4,
        )
        .unwrap();

    let p1_ma_pid = lookup_pid(proj1_id, "multi_anon_a");
    let p1_mb_pid = lookup_pid(proj1_id, "multi_anon_b");
    let p1_mu_pid = lookup_pid(proj1_id, "multi_user");

    let coalesced_resps = storage
        .ingest_batches_coalesced(
            &[
                (
                    proj1_id,
                    &IngestBatch {
                        api_key: None,
                        sent_at: None,
                        batch: vec![
                            mk_identify("multi_user", "multi_anon_a", day4, 30),
                            mk_identify("multi_user", "multi_anon_b", day4, 31),
                        ],
                    },
                ),
                (
                    proj2_id,
                    &IngestBatch {
                        api_key: None,
                        sent_at: None,
                        batch: vec![mk_identify("user_overlap", "anon_overlap", day3, 32)],
                    },
                ),
            ],
            day4,
        )
        .unwrap();
    assert_eq!(coalesced_resps.len(), 2);
    assert_eq!(coalesced_resps[0].accepted, 2);
    assert!(coalesced_resps[0].warnings.is_empty());
    assert_eq!(coalesced_resps[1].accepted, 1);
    assert!(coalesced_resps[1].warnings.is_empty());

    // Verify exact migrated & deduplicated day sets on BOTH projects
    assert_eq!(dpr_days(proj1_id, p1_ma_pid), Vec::<i64>::new());
    assert_eq!(dpr_days(proj1_id, p1_mb_pid), Vec::<i64>::new());
    assert_eq!(
        dpr_days(proj1_id, p1_mu_pid),
        vec![day1_ep, day2_ep, day3_ep, day4_ep]
    );
    assert_eq!(dpr_days(proj2_id, p2_anon_pid), Vec::<i64>::new());
    assert_eq!(
        dpr_days(proj2_id, p2_user_pid),
        vec![day1_ep, day2_ep, day3_ep]
    );

    let range_1_4 = DateRange::new(day1.timestamp_millis(), day4.timestamp_millis()).unwrap();
    let assert_final_rollups = |phase: &str| {
        let ov_p1 = storage
            .query_overview(
                proj1_id,
                &OverviewQuery {
                    range: range_1_4,
                    top_events_limit: Some(10),
                },
            )
            .unwrap();
        // proj1 surviving persons:
        //   user_overlap: Days 1, 2, 3
        //   control_user: Days 1, 2, 3
        //   multi_user:   Days 1, 2, 3, 4
        assert_eq!(
            series_counts(&ov_p1),
            vec![3, 3, 3, 1],
            "[{phase}] proj1 dau_series mismatch"
        );
        assert_eq!(
            (ov_p1.dau, ov_p1.wau, ov_p1.mau),
            (1, 3, 3),
            "[{phase}] proj1 DAU/WAU/MAU mismatch"
        );

        let ov_p2 = storage
            .query_overview(
                proj2_id,
                &OverviewQuery {
                    range: range_1_3,
                    top_events_limit: Some(10),
                },
            )
            .unwrap();
        assert_eq!(
            series_counts(&ov_p2),
            vec![2, 2, 2],
            "[{phase}] proj2 dau_series mismatch"
        );
        assert_eq!(
            (ov_p2.dau, ov_p2.wau, ov_p2.mau),
            (2, 2, 2),
            "[{phase}] proj2 DAU/WAU/MAU mismatch"
        );
    };

    assert_final_rollups("PRE-ANALYZE");
    storage.checkpoint_truncate_and_analyze().unwrap();
    assert_final_rollups("POST-ANALYZE");
    let sizes = storage.db_file_sizes().unwrap();
    assert_eq!((sizes.core_wal_bytes, sizes.events_wal_bytes), (0, 0));
}

#[test]
fn pefs_and_flag_exposures_survive_identify_merge_with_exact_min_ts_and_exposure_attribution() {
    let (_dir, storage, project_id, now) = setup_storage_and_project();
    let d0 = now - Duration::days(3);
    let d1 = now - Duration::days(2);
    let d2 = now - Duration::days(1);
    let d3 = now;

    // Case 1: anon_1 has earlier $pageview + control exposure at d0; user_1 has $pageview at d2 + purchase at d3.
    // Case 2: user_2 has earlier $pageview at d0; anon_2 has later $pageview + variant_a exposure at d2.
    // Case 3: fresh_user enters $pageview at d1 and returns at d2 (control for FirstTime retention).
    let make_ev = |event: &str, did: &str, ts: DateTime<Utc>, props: PropertyMap| IngestEvent {
        uuid: Some(Uuid::now_v7()),
        event: event.to_owned(),
        distinct_id: did.to_owned(),
        timestamp: Some(ts.to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: Some(0),
        properties: props,
        set: None,
        set_once: None,
    };

    let mut ctrl_props = PropertyMap::new();
    ctrl_props.insert("$feature_flag".into(), json!("merge-exp"));
    ctrl_props.insert("$feature_flag_response".into(), json!("control"));

    let mut var_props = PropertyMap::new();
    var_props.insert("$feature_flag".into(), json!("merge-exp"));
    var_props.insert("$feature_flag_response".into(), json!("variant_a"));

    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev("$pageview", "anon_1", d0, PropertyMap::new()),
                    make_ev("$feature_flag_called", "anon_1", d0, ctrl_props),
                    make_ev("$pageview", "user_1", d2, PropertyMap::new()),
                    make_ev("purchase", "user_1", d3, PropertyMap::new()),
                    make_ev("$pageview", "user_2", d0, PropertyMap::new()),
                    make_ev("$pageview", "anon_2", d2, PropertyMap::new()),
                    make_ev("$feature_flag_called", "anon_2", d2, var_props),
                    make_ev("$pageview", "fresh_user", d1, PropertyMap::new()),
                    make_ev("$pageview", "fresh_user", d2, PropertyMap::new()),
                ],
            },
            now,
        )
        .unwrap();

    // Now merge anon_1 -> user_1 and anon_2 -> user_2 via $identify!
    let mut id1_props = PropertyMap::new();
    id1_props.insert("$anon_distinct_id".into(), json!("anon_1"));
    let mut id2_props = PropertyMap::new();
    id2_props.insert("$anon_distinct_id".into(), json!("anon_2"));

    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make_ev("$identify", "user_1", d3, id1_props),
                    make_ev("$identify", "user_2", d3, id2_props),
                ],
            },
            now,
        )
        .unwrap();

    // Verify FirstTime retention over [d1, d3]: BOTH merged user_1 and user_2 had first_ts_ms == d0 < d1,
    // so ONLY fresh_user appears in d1 cohort with 100% return on d2!
    let ret = storage
        .query_retention(
            project_id,
            &RetentionQuery {
                target_event: "$pageview".to_owned(),
                returning_event: None,
                range: DateRange::new(d1.timestamp_millis(), d3.timestamp_millis()).unwrap(),
                period: TimeInterval::Day,
                periods_count: 3,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Fixed,
                filters: Vec::new(),
            },
            now,
        )
        .unwrap();
    assert_eq!(ret.cohorts.len(), 3);
    assert_eq!(ret.cohorts[0].size, 1);
    assert_eq!(ret.cohorts[0].counts, vec![1, 1, 0]);
    assert_eq!(ret.cohorts[1].size, 0);
    assert_eq!(ret.cohorts[2].size, 0);

    // Verify experiment results: anon_1's control exposure migrated to user_1 and causally converts via user_1's purchase!
    let exp = storage
        .create_experiment(
            project_id,
            &CreateExperimentInput {
                name: "Merge Exp".to_owned(),
                description: None,
                feature_flag_key: "merge-exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(d0),
                end_at: None,
            },
            now,
        )
        .unwrap();
    let res = storage
        .compute_experiment_results(project_id, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(res.total_exposures, 2);
    assert_eq!(res.multiple_variant_exposures, 0);
    if let ExperimentStatsPayload::Conversion(c) = res.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let var_a = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
        assert_eq!((ctrl.exposures, ctrl.conversions), (1, 1));
        assert_eq!((var_a.exposures, var_a.conversions), (1, 0));
    } else {
        panic!("expected conversion payload");
    }
}

#[test]
fn seed_precompressed_cold_cache_populates_pefs_and_flag_exposures_with_exact_dedup() {
    let (dir, storage, project_id, now) = setup_storage_and_project();
    let d0 = (now - Duration::days(2)).timestamp_millis();
    let d1 = (now - Duration::days(1)).timestamp_millis();
    let d2 = now.timestamp_millis();

    let pv_eid = storage
        .ensure_event_name(project_id, "$pageview", d0)
        .unwrap();
    let ff_eid = storage
        .ensure_event_name(project_id, "$feature_flag_called", d0)
        .unwrap();
    let buy_eid = storage
        .ensure_event_name(project_id, "purchase", d0)
        .unwrap();

    let pids = storage
        .seed_persons_batch(
            project_id,
            &[
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    is_identified: true,
                    distinct_ids: vec!["seed_u0".to_owned()],
                    properties_json: "{}".to_owned(),
                    created_at_ms: d0,
                    updated_at_ms: d0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    is_identified: true,
                    distinct_ids: vec!["seed_u1".to_owned()],
                    properties_json: "{}".to_owned(),
                    created_at_ms: d0,
                    updated_at_ms: d0,
                },
            ],
        )
        .unwrap();

    // Drop & reopen Storage so in-memory `event_names` cache is 100% COLD!
    drop(storage);
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();

    let mut codec = PropsCodec::new().unwrap();
    let exp_ctrl = codec
        .compress_json_bytes(br#"{"$feature_flag":"cold-exp","$feature_flag_response":"control"}"#)
        .unwrap();
    let exp_var = codec
        .compress_json_bytes(
            br#"{"$feature_flag":"cold-exp","$feature_flag_response":"variant_a"}"#,
        )
        .unwrap();
    let exp_invalid = codec
        .compress_json_bytes(br#"{"$feature_flag":"cold-exp","$feature_flag_response":123}"#)
        .unwrap();
    let dup_uuid = *Uuid::now_v7().as_bytes();

    let rows = vec![
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: pv_eid,
            person_id: pids[0],
            ts_ms: d2,
            seq: 1,
            group_ids: [None; 5],
            props_zstd: Vec::new(),
            acquisition: None,
            is_new_person: false,
        },
        // Out-of-order earlier timestamp for pids[0] -> PEFS must record MIN = d0!
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: pv_eid,
            person_id: pids[0],
            ts_ms: d0,
            seq: 0,
            group_ids: [None; 5],
            props_zstd: Vec::new(),
            acquisition: None,
            is_new_person: true,
        },
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: pv_eid,
            person_id: pids[1],
            ts_ms: d1,
            seq: 0,
            group_ids: [None; 5],
            props_zstd: Vec::new(),
            acquisition: None,
            is_new_person: true,
        },
        // Exposure for pids[0] (control) + exact duplicate UUID row that must be deduped!
        PrecompressedEventRow {
            project_id,
            uuid: dup_uuid,
            event_name_id: ff_eid,
            person_id: pids[0],
            ts_ms: d0,
            seq: 0,
            group_ids: [None; 5],
            props_zstd: exp_ctrl.clone(),
            acquisition: None,
            is_new_person: false,
        },
        PrecompressedEventRow {
            project_id,
            uuid: dup_uuid,
            event_name_id: ff_eid,
            person_id: pids[0],
            ts_ms: d0,
            seq: 0,
            group_ids: [None; 5],
            props_zstd: exp_ctrl,
            acquisition: None,
            is_new_person: false,
        },
        // Exposure for pids[1] (variant_a) + invalid numeric exposure skipped cleanly
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: ff_eid,
            person_id: pids[1],
            ts_ms: d1,
            seq: 0,
            group_ids: [None; 5],
            props_zstd: exp_var,
            acquisition: None,
            is_new_person: false,
        },
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: ff_eid,
            person_id: pids[1],
            ts_ms: d2,
            seq: 1,
            group_ids: [None; 5],
            props_zstd: exp_invalid,
            acquisition: None,
            is_new_person: false,
        },
        // Purchase by pids[1] at d2
        PrecompressedEventRow {
            project_id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: buy_eid,
            person_id: pids[1],
            ts_ms: d2,
            seq: 2,
            group_ids: [None; 5],
            props_zstd: Vec::new(),
            acquisition: None,
            is_new_person: false,
        },
    ];

    let inserted = storage.seed_precompressed_events_batch(&rows).unwrap();
    assert_eq!(inserted, 7, "1 duplicate UUID row must be deduplicated");

    // Verify FirstTime retention over [d1, d2]: pids[0] had d0 so excluded; pids[1] entered at d1!
    let ret = storage
        .query_retention(
            project_id,
            &RetentionQuery {
                target_event: "$pageview".to_owned(),
                returning_event: None,
                range: DateRange::new(d1, d2).unwrap(),
                period: TimeInterval::Day,
                periods_count: 2,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Fixed,
                filters: Vec::new(),
            },
            now,
        )
        .unwrap();
    assert_eq!(ret.cohorts[0].size, 1);
    assert_eq!(ret.cohorts[1].size, 0);

    // Verify experiment results populated despite cold event_names cache!
    let exp = storage
        .create_experiment(
            project_id,
            &CreateExperimentInput {
                name: "Cold Seed Exp".to_owned(),
                description: None,
                feature_flag_key: "cold-exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "purchase".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(DateTime::from_timestamp_millis(d0).unwrap()),
                end_at: None,
            },
            now,
        )
        .unwrap();
    let res = storage
        .compute_experiment_results(project_id, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(res.total_exposures, 2);
    if let ExperimentStatsPayload::Conversion(c) = res.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let var_a = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
        assert_eq!((ctrl.exposures, ctrl.conversions), (1, 0));
        assert_eq!((var_a.exposures, var_a.conversions), (1, 1));
    } else {
        panic!("expected conversion payload");
    }
}

#[test]
fn ordered_funnel_compact_fast_path_matches_general_path_on_repeated_steps_and_equal_ts_ties() {
    let (_dir, storage, project_id, now) = setup_storage_and_project();
    let t0 = now - Duration::hours(2);
    let t1 = t0 + Duration::seconds(10);
    let t2 = t0 + Duration::seconds(25);
    let t3 = t0 + Duration::seconds(40);

    let make = |ev: &str, did: &str, ts: DateTime<Utc>, seq: u64, uuid_byte: u8| IngestEvent {
        uuid: Some(Uuid::from_bytes([uuid_byte; 16])),
        event: ev.to_owned(),
        distinct_id: did.to_owned(),
        timestamp: Some(ts.to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: Some(seq),
        properties: PropertyMap::new(),
        set: None,
        set_once: None,
    };

    // - u_single_a: only ONE 'A' -> MUST NOT complete [A, A]!
    // - u_double_a: two 'A's at same ts_ms (seq 1, seq 2) -> completes [A, A] with delta 0.0!
    // - u_tie_ok: 'A' (t0, seq=1) then 'B' (t0, seq=2) then 'A' (t1, seq=0) then 'C' (t2, seq=0) -> completes [A, B, A, C]!
    // - u_tie_wrong_seq: 'B' (t0, seq=1) before 'A' (t0, seq=2) -> MUST NOT reach B in [A, B]!
    // - u_tie_uuid: same ts_ms & same seq=5: 'A' (uuid 0x01) before 'B' (uuid 0x02) -> completes [A, B]!
    // - u_restart: 'A' (t0) -> 'A' (t1) -> 'B' (t2) -> 'A' (t3): latest start wins!
    let batch = vec![
        make("A", "u_single_a", t0, 0, 1),
        make("A", "u_double_a", t0, 1, 2),
        make("A", "u_double_a", t0, 2, 3),
        make("B", "u_tie_ok", t0, 2, 5), // intentionally inserted before A with higher seq!
        make("A", "u_tie_ok", t0, 1, 4),
        make("A", "u_tie_ok", t1, 0, 6),
        make("C", "u_tie_ok", t2, 0, 7),
        make("A", "u_tie_wrong_seq", t0, 2, 9), // intentionally inserted before B with higher seq!
        make("B", "u_tie_wrong_seq", t0, 1, 8),
        make("B", "u_tie_uuid", t0, 5, 0x20),
        make("A", "u_tie_uuid", t0, 5, 0x10),
        make("A", "u_restart", t0, 0, 11),
        make("A", "u_restart", t1, 0, 12),
        make("B", "u_restart", t2, 0, 13),
        make("A", "u_restart", t3, 0, 14),
        // Merge case: anon_m fires A at t0, user_m fires B at t1, then $identify merges anon_m -> user_m!
        make("A", "anon_m", t0, 0, 15),
        make("B", "user_m", t1, 0, 16),
    ];

    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch,
            },
            now,
        )
        .unwrap();

    let mut merge_props = PropertyMap::new();
    merge_props.insert("$anon_distinct_id".into(), json!("anon_m"));
    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::from_bytes([17u8; 16])),
                    event: "$identify".to_owned(),
                    distinct_id: "user_m".to_owned(),
                    timestamp: Some(t2.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(0),
                    properties: merge_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    let range = DateRange::new(
        (t0 - Duration::seconds(5)).timestamp_millis(),
        (t3 + Duration::seconds(5)).timestamp_millis(),
    )
    .unwrap();
    let empty_range = DateRange::new(
        (t0 - Duration::hours(5)).timestamp_millis(),
        (t0 - Duration::hours(4)).timestamp_millis(),
    )
    .unwrap();

    // A no-op event filter forces `needs_props == true`, routing to general `run_ordered_or_unordered`!
    let noop_filter = vec![AnalyticsPropertyFilter {
        key: "__never_present_prop".to_owned(),
        value: None,
        operator: PropertyOperator::IsNotSet,
        scope: AnalyticsFilterScope::Event,
        negation: false,
        group_type_index: None,
    }];

    for (step_names, win_secs, cur_range) in [
        (vec!["A", "A"], 3600u64, range),
        (vec!["A", "A"], 0u64, range),
        (vec!["A", "B"], 3600, range),
        (vec!["A", "B"], 0, range),
        (vec!["A", "B", "A"], 3600, range),
        (vec!["A", "B", "A", "C"], 3600, range),
        (vec!["A", "nonexistent", "B"], 3600, range),
        (vec!["A", "B", "nonexistent"], 3600, range),
        (vec!["nonexistent", "A"], 3600, range),
        (vec!["A", "B"], 3600, empty_range),
    ] {
        let specs: Vec<FunnelStepSpec> = step_names
            .iter()
            .map(|&ev| FunnelStepSpec {
                event: ev.to_owned(),
                name: None,
                filters: Vec::new(),
            })
            .collect();

        let fast = storage
            .query_funnel(
                project_id,
                &FunnelQuery {
                    steps: specs.clone(),
                    range: cur_range,
                    order_type: FunnelOrderType::Ordered,
                    window_seconds: win_secs,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    aggregation_group_type_index: None,
                    filters: Vec::new(),
                },
                now,
            )
            .unwrap();

        let general = storage
            .query_funnel(
                project_id,
                &FunnelQuery {
                    steps: specs,
                    range: cur_range,
                    order_type: FunnelOrderType::Ordered,
                    window_seconds: win_secs,
                    breakdown: None,
                    breakdown_type: BreakdownType::Event,
                    breakdown_group_type_index: None,
                    breakdown_limit: None,
                    aggregation_group_type_index: None,
                    filters: noop_filter.clone(),
                },
                now,
            )
            .unwrap();

        assert_eq!(
            fast, general,
            "compact Ordered funnel fast path diverged from general path on steps {step_names:?}, win={win_secs}"
        );
    }
}

#[test]
fn overview_streaming_handles_pre_mau_sub_mau_and_overflow_person_ids_in_mau_window() {
    let (_dir, storage, project_id, now) = setup_storage_and_project();
    let today_epoch = now.timestamp_millis().div_euclid(86_400_000);

    // Seed daily_person_rollups directly with both dense IDs (1..=3) AND overflow IDs
    // (10_000_000, 10_000_001, -7) spanning pre-MAU (day -32), MAU-only (day -15),
    // WAU-only (day -3), and DAU/today (day 0).
    storage
        .with_core_writer(|conn| {
            let rows = [
                // Pre-MAU (today - 32): 3 distinct users (dense + overflow)
                (today_epoch - 32, 1i64),
                (today_epoch - 32, 10_000_000),
                (today_epoch - 32, 10_000_002),
                // MAU-only (today - 15): 2 users (dense 2 + overflow 10_000_001)
                (today_epoch - 15, 2),
                (today_epoch - 15, 10_000_001),
                // WAU-only (today - 3): 3 users (dense 1, dense 3, overflow 10_000_000)
                (today_epoch - 3, 1),
                (today_epoch - 3, 3),
                (today_epoch - 3, 10_000_000),
                // DAU / today (today - 0): 3 users (dense 1, overflow 10_000_000, negative -7)
                (today_epoch, 1),
                (today_epoch, 10_000_000),
                (today_epoch, -7),
            ];
            for (day_ep, pid) in rows {
                conn.execute(
                    "INSERT INTO daily_person_rollups (project_id, day_epoch, person_id)
                     VALUES (?1, ?2, ?3)",
                    rusqlite::params![project_id, day_ep, pid],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Expected active sets relative to today_epoch:
    // - DAU (day 0): {1, 10_000_000, -7} => 3
    // - WAU ([today-6, today]): {1, 3, 10_000_000, -7} => 4
    // - MAU ([today-29, today]): {1, 2, 3, 10_000_000, 10_000_001, -7} => 6

    // 1. Sub-MAU window (7d: from_epoch > mau_from): single scan, dau_series length 7
    let ov_7d = storage
        .query_overview(
            project_id,
            &OverviewQuery {
                range: DateRange::new(
                    (now - Duration::days(6)).timestamp_millis(),
                    now.timestamp_millis(),
                )
                .unwrap(),
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!((ov_7d.dau, ov_7d.wau, ov_7d.mau), (3, 4, 6));
    assert_eq!(ov_7d.dau_series.len(), 7);
    assert_eq!(
        ov_7d.dau_series.iter().map(|p| p.count).collect::<Vec<_>>(),
        vec![0, 0, 0, 3, 0, 0, 3]
    );

    // 2. Exact 30d window (from_epoch == mau_from): single scan, dau_series length 30
    let ov_30d = storage
        .query_overview(
            project_id,
            &OverviewQuery {
                range: DateRange::new(
                    (now - Duration::days(29)).timestamp_millis(),
                    now.timestamp_millis(),
                )
                .unwrap(),
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!((ov_30d.dau, ov_30d.wau, ov_30d.mau), (3, 4, 6));
    assert_eq!(ov_30d.dau_series.len(), 30);
    assert_eq!(ov_30d.dau_series[29 - 15].count, 2);
    assert_eq!(ov_30d.dau_series[29 - 3].count, 3);
    assert_eq!(ov_30d.dau_series[29].count, 3);

    // 3. Wide 35d window (from_epoch < mau_from): pre-MAU GROUP BY + MAU streaming scan
    let ov_35d = storage
        .query_overview(
            project_id,
            &OverviewQuery {
                range: DateRange::new(
                    (now - Duration::days(34)).timestamp_millis(),
                    now.timestamp_millis(),
                )
                .unwrap(),
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!((ov_35d.dau, ov_35d.wau, ov_35d.mau), (3, 4, 6));
    assert_eq!(ov_35d.dau_series.len(), 35);
    assert_eq!(ov_35d.dau_series[34 - 32].count, 3);
    assert_eq!(ov_35d.dau_series[34 - 15].count, 2);
    assert_eq!(ov_35d.dau_series[34 - 3].count, 3);
    assert_eq!(ov_35d.dau_series[34].count, 3);
}

#[test]
fn retention_fast_paths_match_general_path_across_all_modes_filters_merges_and_post_prune() {
    let (_dir, storage, project_id, now) = setup_storage_and_project();
    let d0 = DateTime::parse_from_rfc3339("2026-12-10T10:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let d1 = d0 + Duration::days(1);
    let d2 = d0 + Duration::days(2);
    let d3 = d0 + Duration::days(3);
    let d4 = d0 + Duration::days(4);
    let d5 = d0 + Duration::days(5);
    // Mid-bucket timestamp later on d3 (after a mid-day query.range.to_ms at d3 + 1h!)
    let d3_late = d3 + Duration::hours(4);

    let make = |ev: &str, did: &str, ts: DateTime<Utc>, plan: Option<&str>| {
        let mut set = PropertyMap::new();
        if let Some(p) = plan {
            set.insert("plan".into(), json!(p));
        }
        IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: ev.to_owned(),
            distinct_id: did.to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(0),
            properties: PropertyMap::new(),
            set: (!set.is_empty()).then_some(set),
            set_once: None,
        }
    };

    // Part A: Rich dataset covering prior-window visitors, multi-day returns, rolling horizon beyond
    // to_ms, mid-bucket to_ms, $identify merge, person property filter, and cohort filter.
    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    // u_prior visited on d0 (before query from=d1), returns on d1 & d2
                    make("$pageview", "u_prior", d0, Some("pro")),
                    make("$pageview", "u_prior", d1, None),
                    make("$pageview", "u_prior", d2, None),
                    make("action", "u_prior", d2, None),
                    // u_pro enters on d1, returns on d2 & d5 (past to_ms=d3+1h for Rolling!)
                    make("$pageview", "u_pro", d1, Some("pro")),
                    make("$pageview", "u_pro", d2, None),
                    make("action", "u_pro", d2, None),
                    make("$pageview", "u_pro", d5, None),
                    make("action", "u_pro", d5, None),
                    // u_free enters on d2, returns on d3
                    make("$pageview", "u_free", d2, Some("free")),
                    make("$pageview", "u_free", d3, None),
                    // u_mid_bucket ONLY has an event on d3_late (strictly > to_ms = d3 + 1h, same UTC day!)
                    make("$pageview", "u_mid_bucket", d3_late, Some("pro")),
                    make("$pageview", "u_mid_bucket", d4, None),
                    // Merge pair: anon_ret on d1 + user_ret on d3 -> merged into user_ret
                    make("$pageview", "anon_ret", d1, Some("pro")),
                    make("$pageview", "user_ret", d3, Some("pro")),
                    make("action", "user_ret", d4, None),
                ],
            },
            now,
        )
        .unwrap();

    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!("anon_ret"));
    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: "user_ret".to_owned(),
                    timestamp: Some(d3.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(1),
                    properties: id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    // Create a dynamic cohort for plan == "pro"
    let pro_cohort = storage
        .create_cohort(
            project_id,
            &CreateCohortInput {
                name: "Pro Retention Cohort".to_owned(),
                description: None,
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
            now,
        )
        .unwrap();

    // Mid-bucket to_ms (`d3 + 1h`, strictly before `d3_late` on the same UTC day d3)
    let range = DateRange::new(
        d1.timestamp_millis(),
        (d3 + Duration::hours(1)).timestamp_millis(),
    )
    .unwrap();

    let noop_event_filter = AnalyticsPropertyFilter {
        key: "__never_present_prop".to_owned(),
        value: None,
        operator: PropertyOperator::IsNotSet,
        scope: AnalyticsFilterScope::Event,
        negation: false,
        group_type_index: None,
    };
    let person_pro_filter = AnalyticsPropertyFilter {
        key: "plan".to_owned(),
        value: Some(json!("pro")),
        operator: PropertyOperator::Exact,
        scope: AnalyticsFilterScope::Person,
        negation: false,
        group_type_index: None,
    };
    let cohort_pro_filter = AnalyticsPropertyFilter {
        key: "id".to_owned(),
        value: Some(json!(pro_cohort.id)),
        operator: PropertyOperator::In,
        scope: AnalyticsFilterScope::Cohort,
        negation: false,
        group_type_index: None,
    };

    for filter_case in [
        vec![],
        vec![person_pro_filter.clone()],
        vec![cohort_pro_filter.clone()],
    ] {
        let mut general_filters = filter_case.clone();
        general_filters.push(noop_event_filter.clone());

        for ret_type in [RetentionType::FirstTime, RetentionType::Recurring] {
            for win_type in [RetentionWindowType::Fixed, RetentionWindowType::Rolling] {
                for returning_ev in [None, Some("action".to_owned())] {
                    for periods_count in [1usize, 5] {
                        let fast = storage
                            .query_retention(
                                project_id,
                                &RetentionQuery {
                                    target_event: "$pageview".to_owned(),
                                    returning_event: returning_ev.clone(),
                                    range,
                                    period: TimeInterval::Day,
                                    periods_count,
                                    retention_type: ret_type,
                                    window_type: win_type,
                                    filters: filter_case.clone(),
                                },
                                now,
                            )
                            .unwrap();
                        let general = storage
                            .query_retention(
                                project_id,
                                &RetentionQuery {
                                    target_event: "$pageview".to_owned(),
                                    returning_event: returning_ev.clone(),
                                    range,
                                    period: TimeInterval::Day,
                                    periods_count,
                                    retention_type: ret_type,
                                    window_type: win_type,
                                    filters: general_filters.clone(),
                                },
                                now,
                            )
                            .unwrap();
                        assert_eq!(
                            fast, general,
                            "retention fast path diverged from general path: type={ret_type:?} win={win_type:?} ret={returning_ev:?} periods={periods_count} filters={filter_case:?}"
                        );
                    }
                }
            }
        }
    }

    // Part B: Post-prune FirstTime history preservation (PEFS survives 90d/30d raw pruning!)
    let short_proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Post Prune Ret".to_owned(),
                slug: Some("post-prune-ret".to_owned()),
                timezone: None,
                retention_days: Some(30),
                replay_ttl_days: None,
            },
            now,
        )
        .unwrap();
    storage
        .ingest_batch(
            short_proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![make("$pageview", "veteran", now - Duration::days(45), None)],
            },
            now,
        )
        .unwrap();
    let prune_stats = storage.prune_expired_events(now, 10).unwrap();
    assert_eq!(prune_stats.events_deleted, 1);

    // Now veteran & newcomer both visit on now-2d and now-1d; veteran MUST still be excluded from FirstTime!
    let p_d0 = now - Duration::days(2);
    let p_d1 = now - Duration::days(1);
    storage
        .ingest_batch(
            short_proj.id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![
                    make("$pageview", "veteran", p_d0, None),
                    make("$pageview", "veteran", p_d1, None),
                    make("$pageview", "newcomer", p_d0, None),
                    make("$pageview", "newcomer", p_d1, None),
                ],
            },
            now,
        )
        .unwrap();
    let post_prune_ret = storage
        .query_retention(
            short_proj.id,
            &RetentionQuery {
                target_event: "$pageview".to_owned(),
                returning_event: None,
                range: DateRange::new(p_d0.timestamp_millis(), now.timestamp_millis()).unwrap(),
                period: TimeInterval::Day,
                periods_count: 3,
                retention_type: RetentionType::FirstTime,
                window_type: RetentionWindowType::Fixed,
                filters: Vec::new(),
            },
            now,
        )
        .unwrap();
    assert_eq!(post_prune_ret.cohorts[0].size, 1);
    assert_eq!(post_prune_ret.cohorts[0].counts, vec![1, 1, 0]);
    assert_eq!(post_prune_ret.cohorts[1].size, 0);
}

#[test]
fn experiments_fast_path_covers_bool_variants_same_ms_tiebreak_merge_crossover_and_avg_srm() {
    let (_dir, storage, project_id, now) = setup_storage_and_project();
    let t0 = now - Duration::hours(3);
    let t1 = t0 + Duration::minutes(10);
    let t2 = t0 + Duration::minutes(20);

    let make_ff =
        |did: &str, flag: &str, resp: serde_json::Value, ts: DateTime<Utc>, seq: u64, ub: u8| {
            let mut props = PropertyMap::new();
            props.insert("$feature_flag".into(), json!(flag));
            props.insert("$feature_flag_response".into(), resp);
            IngestEvent {
                uuid: Some(Uuid::from_bytes([ub; 16])),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.to_owned(),
                timestamp: Some(ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(seq),
                properties: props,
                set: None,
                set_once: None,
            }
        };
    let make_goal = |did: &str, event: &str, ts: DateTime<Utc>, amount: Option<f64>| {
        let mut props = PropertyMap::new();
        if let Some(a) = amount {
            props.insert("amount".into(), json!(a));
        }
        IngestEvent {
            uuid: Some(Uuid::now_v7()),
            event: event.to_owned(),
            distinct_id: did.to_owned(),
            timestamp: Some(ts.to_rfc3339()),
            offset: None,
            sent_at: None,
            seq: Some(0),
            properties: props,
            set: None,
            set_once: None,
        }
    };

    // 1. Boolean flag experiment + same-ms EventOrderKey tie-break (seq & uuid) + invalid/unlisted ignored
    let mut batch = vec![
        // u_bool_seq: same ts=t0; false has seq=2, true has seq=1 -> "true" wins & crossover=1!
        make_ff("u_bool_seq", "bool-exp", json!(false), t0, 2, 0x10),
        make_ff("u_bool_seq", "bool-exp", json!(true), t0, 1, 0x20),
        make_goal("u_bool_seq", "conv_goal", t1, None),
        // u_bool_uuid: same ts=t0, same seq=5; uuid 0x05 ("false") < uuid 0x09 ("true") -> "false" wins & crossover=1!
        make_ff("u_bool_uuid", "bool-exp", json!(true), t0, 5, 0x09),
        make_ff("u_bool_uuid", "bool-exp", json!(false), t0, 5, 0x05),
        // u_invalid_noise: unlisted variant + numeric + null + empty ignored; only valid "true" counted with 0 crossover!
        make_ff("u_invalid_noise", "bool-exp", json!("unknown"), t0, 0, 0x30),
        make_ff("u_invalid_noise", "bool-exp", json!(42), t0, 1, 0x31),
        make_ff("u_invalid_noise", "bool-exp", json!(null), t0, 2, 0x32),
        make_ff("u_invalid_noise", "bool-exp", json!(""), t0, 3, 0x33),
        make_ff("u_invalid_noise", "bool-exp", json!(true), t1, 4, 0x34),
        // Merge crossover on bool-exp: anon_cx exposed to "false" at t0, user_cx exposed to "true" at t1,
        // user_cx converts at t2 -> after merge, canonical user_cx stays "false", crossover=1, converted=1!
        make_ff("anon_cx", "bool-exp", json!(false), t0, 0, 0x40),
        make_ff("user_cx", "bool-exp", json!(true), t1, 0, 0x41),
        make_goal("user_cx", "conv_goal", t2, None),
    ];

    // 2. Continuous experiment with severe SRM (90 control vs 10 variant_a), but balanced 5 vs 5 converters
    //    so AvgPerUser MUST still detect SRM on the 90:10 observed exposure counts!
    for i in 0..90u32 {
        let did = format!("srm_c_{i}");
        batch.push(make_ff(
            &did,
            "srm-cont-exp",
            json!("control"),
            t0 + Duration::milliseconds(i64::from(i)),
            0,
            0x50u8.wrapping_add(i as u8),
        ));
        if i < 5 {
            batch.push(make_goal(&did, "rev_goal", t1, Some(10.0)));
            batch.push(make_goal(&did, "rev_goal", t2, Some(20.0)));
        }
    }
    for i in 0..10u32 {
        let did = format!("srm_v_{i}");
        batch.push(make_ff(
            &did,
            "srm-cont-exp",
            json!("variant_a"),
            t0 + Duration::milliseconds(i64::from(i)),
            0,
            0xC0u8.wrapping_add(i as u8),
        ));
        if i < 5 {
            batch.push(make_goal(&did, "rev_goal", t1, Some(40.0)));
        }
    }

    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch,
            },
            now,
        )
        .unwrap();

    // Merge anon_cx -> user_cx
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".into(), json!("anon_cx"));
    storage
        .ingest_batch(
            project_id,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "$identify".to_owned(),
                    distinct_id: "user_cx".to_owned(),
                    timestamp: Some(t2.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(0),
                    properties: id_props,
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();

    let bool_exp = storage
        .create_experiment(
            project_id,
            &CreateExperimentInput {
                name: "Bool Tie-Break & Merge Exp".to_owned(),
                description: None,
                feature_flag_key: "bool-exp".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "conv_goal".to_owned(),
                goal_property: None,
                control_variant: "false".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "false".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "true".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(t0),
                end_at: None,
            },
            now,
        )
        .unwrap();
    let bool_res = storage
        .compute_experiment_results(
            project_id,
            bool_exp.id,
            &ExperimentResultsQuery::default(),
            now,
        )
        .unwrap();
    assert_eq!(bool_res.total_exposures, 4);
    assert_eq!(
        bool_res.multiple_variant_exposures, 3,
        "u_bool_seq, u_bool_uuid, and merged user_cx all crossed over"
    );
    if let ExperimentStatsPayload::Conversion(c) = bool_res.stats {
        let v_false = c.variants.iter().find(|v| v.key == "false").unwrap();
        let v_true = c.variants.iter().find(|v| v.key == "true").unwrap();
        // false: u_bool_uuid (no conv) + user_cx (conv via t2) => (2, 1)
        // true: u_bool_seq (conv via t1) + u_invalid_noise (no conv) => (2, 1)
        assert_eq!((v_false.exposures, v_false.conversions), (2, 1));
        assert_eq!((v_true.exposures, v_true.conversions), (2, 1));
    } else {
        panic!("expected conversion payload");
    }

    let cont_exp = storage
        .create_experiment(
            project_id,
            &CreateExperimentInput {
                name: "Continuous AvgPerUser SRM Exp".to_owned(),
                description: None,
                feature_flag_key: "srm-cont-exp".to_owned(),
                metric_type: ExperimentMetricType::Continuous,
                goal_event: "rev_goal".to_owned(),
                goal_property: Some("amount".to_owned()),
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant_a".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 5,
                start_at: Some(t0),
                end_at: None,
            },
            now,
        )
        .unwrap();

    // SumPerUser (ITT): control has 90 samples (5 x 30.0 + 85 x 0.0), variant_a has 10 samples (5 x 40.0 + 5 x 0.0)
    let sum_res = storage
        .compute_experiment_results(
            project_id,
            cont_exp.id,
            &ExperimentResultsQuery {
                aggregation: ExperimentContinuousAggregation::SumPerUser,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(sum_res.total_exposures, 100);
    if let ExperimentStatsPayload::Continuous(c) = sum_res.stats {
        assert!(
            c.srm.srm_detected,
            "90:10 split must trigger SRM in SumPerUser"
        );
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let var_a = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
        assert_eq!(ctrl.count, 90);
        assert_eq!(var_a.count, 10);
        assert!((ctrl.mean - (150.0 / 90.0)).abs() < 1e-9);
        assert!((var_a.mean - (200.0 / 10.0)).abs() < 1e-9);
    } else {
        panic!("expected continuous payload");
    }

    // AvgPerUser: sample counts are 5 vs 5 (control mean=15.0, variant_a mean=40.0), yet SRM MUST STILL
    // be detected because exposure split is 90:10!
    let avg_res = storage
        .compute_experiment_results(
            project_id,
            cont_exp.id,
            &ExperimentResultsQuery {
                aggregation: ExperimentContinuousAggregation::AvgPerUser,
                ..Default::default()
            },
            now,
        )
        .unwrap();
    assert_eq!(avg_res.total_exposures, 100);
    if let ExperimentStatsPayload::Continuous(c) = avg_res.stats {
        assert!(
            c.srm.srm_detected,
            "90:10 exposure split MUST still trigger SRM in AvgPerUser even with 5:5 converter samples"
        );
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let var_a = c.variants.iter().find(|v| v.key == "variant_a").unwrap();
        assert_eq!(ctrl.count, 5);
        assert_eq!(var_a.count, 5);
        assert!((ctrl.mean - 15.0).abs() < 1e-9);
        assert!((var_a.mean - 40.0).abs() < 1e-9);
    } else {
        panic!("expected continuous payload");
    }
}

#[test]
fn prune_expired_events_never_tears_concurrent_experiment_results() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Prune Experiment Race".to_owned(),
                slug: Some("prune-exp-race".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(30),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap();

    let exp_ts = now - Duration::days(40);
    let exp = storage
        .create_experiment(
            proj.id,
            &CreateExperimentInput {
                name: "Prune Consistency Exp".to_owned(),
                description: None,
                feature_flag_key: "pf".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "goal".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "test".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(now - Duration::days(50)),
                end_at: None,
            },
            now,
        )
        .unwrap();

    // Seed 2,000 expired users with 100.0% conversion (2,000 exposures + 2,000 goals).
    const TOTAL_USERS: usize = 2_000;
    const CHUNK_USERS: usize = 200;
    for chunk in 0..(TOTAL_USERS / CHUNK_USERS) {
        let mut events = Vec::with_capacity(CHUNK_USERS * 2);
        for i in 0..CHUNK_USERS {
            let uid = chunk * CHUNK_USERS + i;
            let did = format!("prune_user_{uid}");
            let mut exp_props = PropertyMap::new();
            exp_props.insert("$feature_flag".into(), json!("pf"));
            exp_props.insert("$feature_flag_response".into(), json!("control"));
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(exp_ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: exp_props,
                set: None,
                set_once: None,
            });
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "goal".to_owned(),
                distinct_id: did,
                timestamp: Some((exp_ts + Duration::seconds(10)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: events,
                },
                now,
            )
            .unwrap();
    }

    // Verify pre-prune baseline is exact 2,000 / 2,000.
    let pre = storage
        .compute_experiment_results(proj.id, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(pre.total_exposures, TOTAL_USERS as u64);
    if let ExperimentStatsPayload::Conversion(c) = pre.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        assert_eq!(
            (ctrl.exposures, ctrl.conversions),
            (TOTAL_USERS as u64, TOTAL_USERS as u64)
        );
    } else {
        panic!("expected conversion payload");
    }

    // Spawn 2 concurrent reader threads looping `compute_experiment_results` while
    // `prune_expired_events(now, 100)` runs in bounded chunks.
    let barrier = Arc::new(Barrier::new(3));
    let done = Arc::new(AtomicBool::new(false));
    let total_reads = Arc::new(AtomicU64::new(0));
    let torn_reads = Arc::new(AtomicU64::new(0));
    let max_gap = Arc::new(AtomicU64::new(0));

    let mut handles = Vec::new();
    for _ in 0..2 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let r = Arc::clone(&total_reads);
        let t = Arc::clone(&torn_reads);
        let g = Arc::clone(&max_gap);
        let pid = proj.id;
        let eid = exp.id;
        handles.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let res = s
                    .compute_experiment_results(pid, eid, &ExperimentResultsQuery::default(), now)
                    .unwrap();
                r.fetch_add(1, Ordering::Relaxed);
                if let ExperimentStatsPayload::Conversion(c) = res.stats {
                    let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
                    if ctrl.exposures != ctrl.conversions {
                        t.fetch_add(1, Ordering::Relaxed);
                        let gap = ctrl.exposures.abs_diff(ctrl.conversions);
                        g.fetch_max(gap, Ordering::Relaxed);
                    }
                } else {
                    panic!("expected conversion payload");
                }
            }
        }));
    }

    barrier.wait();
    let stats = storage.prune_expired_events(now, 100).unwrap();
    done.store(true, Ordering::Release);
    for h in handles {
        h.join().unwrap();
    }

    let reads = total_reads.load(Ordering::Relaxed);
    let torn = torn_reads.load(Ordering::Relaxed);
    let peak_gap = max_gap.load(Ordering::Relaxed);
    assert!(reads > 0, "concurrent readers must execute during prune");
    assert_eq!(
        torn, 0,
        "prune_expired_events caused {torn}/{reads} torn experiment reads (peak gap={peak_gap})"
    );
    assert_eq!(stats.events_deleted, (TOTAL_USERS * 2) as u64);

    // Post-prune quiescent state: all expired exposures & goals removed, PEFS preserved permanently.
    let post = storage
        .compute_experiment_results(proj.id, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(post.total_exposures, 0);
    let pefs_count: i64 = storage
        .with_reader(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM person_event_first_seen WHERE project_id = ?1",
                [proj.id],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(
        pefs_count,
        (TOTAL_USERS * 2) as i64,
        "person_event_first_seen must remain permanently intact after pruning"
    );
}

#[test]
fn concurrent_paired_batch_ingest_never_tears_first_time_retention_or_experiments() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let day0 = now - Duration::days(2);
    let day1 = now - Duration::days(1);

    let exp = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Paired Batch Atomicity Exp".to_owned(),
                description: None,
                feature_flag_key: "paired_flag".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "paired_goal".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(day0 - Duration::hours(1)),
                end_at: None,
            },
            now,
        )
        .unwrap();

    const BATCHES: usize = 80;
    const USERS_PER_BATCH: usize = 50;
    const TOTAL_USERS: u64 = (BATCHES * USERS_PER_BATCH) as u64;

    let barrier = Arc::new(Barrier::new(4));
    let done = Arc::new(AtomicBool::new(false));
    let ret_reads = Arc::new(AtomicU64::new(0));
    let ret_tears = Arc::new(AtomicU64::new(0));
    let exp_reads = Arc::new(AtomicU64::new(0));
    let exp_tears = Arc::new(AtomicU64::new(0));

    let ret_query = RetentionQuery {
        target_event: "signup".to_owned(),
        returning_event: Some("signup".to_owned()),
        range: DateRange::new(day0.timestamp_millis(), day1.timestamp_millis()).unwrap(),
        period: TimeInterval::Day,
        periods_count: 2,
        retention_type: RetentionType::FirstTime,
        window_type: RetentionWindowType::Fixed,
        filters: Vec::new(),
    };

    let mut readers = Vec::new();
    for _ in 0..3 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let rr = Arc::clone(&ret_reads);
        let rt = Arc::clone(&ret_tears);
        let er = Arc::clone(&exp_reads);
        let et = Arc::clone(&exp_tears);
        let rq = ret_query.clone();
        let eid = exp.id;
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let r_res = s.query_retention(pid, &rq, now).unwrap();
                rr.fetch_add(1, Ordering::Relaxed);
                let c0 = &r_res.cohorts[0];
                if c0.counts[0] != c0.size || c0.counts[1] != c0.size {
                    rt.fetch_add(1, Ordering::Relaxed);
                }

                let e_res = s
                    .compute_experiment_results(pid, eid, &ExperimentResultsQuery::default(), now)
                    .unwrap();
                er.fetch_add(1, Ordering::Relaxed);
                if let ExperimentStatsPayload::Conversion(c) = e_res.stats {
                    let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
                    if ctrl.exposures != ctrl.conversions {
                        et.fetch_add(1, Ordering::Relaxed);
                    }
                } else {
                    panic!("expected conversion payload");
                }
            }
        }));
    }

    barrier.wait();
    for batch_idx in 0..BATCHES {
        let mut events = Vec::with_capacity(USERS_PER_BATCH * 4);
        for u in 0..USERS_PER_BATCH {
            let uid = batch_idx * USERS_PER_BATCH + u;
            let did = format!("paired_u_{uid}");
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "signup".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(day0.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "signup".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(day1.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
            let mut exp_props = PropertyMap::new();
            exp_props.insert("$feature_flag".into(), json!("paired_flag"));
            exp_props.insert("$feature_flag_response".into(), json!("control"));
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(day0.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: exp_props,
                set: None,
                set_once: None,
            });
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "paired_goal".to_owned(),
                distinct_id: did,
                timestamp: Some(day1.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(4),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: events,
        };
        let resp = storage
            .ingest_batches_coalesced(&[(pid, &batch)], now)
            .unwrap();
        assert_eq!(resp[0].accepted, USERS_PER_BATCH * 4);
    }

    done.store(true, Ordering::Release);
    for h in readers {
        h.join().unwrap();
    }

    let r_reads = ret_reads.load(Ordering::Relaxed);
    let r_tears = ret_tears.load(Ordering::Relaxed);
    let e_reads = exp_reads.load(Ordering::Relaxed);
    let e_tears = exp_tears.load(Ordering::Relaxed);
    assert!(
        r_reads > 0 && e_reads > 0,
        "readers must execute concurrently"
    );
    assert_eq!(
        r_tears, 0,
        "observed {r_tears}/{r_reads} torn FirstTime retention reads during paired-batch ingest"
    );
    assert_eq!(
        e_tears, 0,
        "observed {e_tears}/{e_reads} torn experiment reads during paired-batch ingest"
    );

    // Verify exact post-ingest quiescent totals.
    let final_ret = storage.query_retention(pid, &ret_query, now).unwrap();
    assert_eq!(final_ret.cohorts[0].size, TOTAL_USERS);
    assert_eq!(final_ret.cohorts[0].counts, vec![TOTAL_USERS, TOTAL_USERS]);

    let final_exp = storage
        .compute_experiment_results(pid, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(final_exp.total_exposures, TOTAL_USERS);
    if let ExperimentStatsPayload::Conversion(c) = final_exp.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        assert_eq!(
            (ctrl.exposures, ctrl.conversions),
            (TOTAL_USERS, TOTAL_USERS)
        );
    } else {
        panic!("expected conversion payload");
    }
}

#[test]
fn append_only_first_time_never_exceeds_subsequent_recurring_retention() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let day0 = now - Duration::days(1);

    const BATCHES: usize = 60;
    const USERS_PER_BATCH: usize = 100;
    const TOTAL_USERS: u64 = (BATCHES * USERS_PER_BATCH) as u64;

    let ft_query = RetentionQuery {
        target_event: "signup".to_owned(),
        returning_event: Some("signup".to_owned()),
        range: DateRange::new(day0.timestamp_millis(), day0.timestamp_millis()).unwrap(),
        period: TimeInterval::Day,
        periods_count: 1,
        retention_type: RetentionType::FirstTime,
        window_type: RetentionWindowType::Fixed,
        filters: Vec::new(),
    };
    let rec_query = RetentionQuery {
        retention_type: RetentionType::Recurring,
        ..ft_query.clone()
    };

    let barrier = Arc::new(Barrier::new(3));
    let done = Arc::new(AtomicBool::new(false));
    let total_pairs = Arc::new(AtomicU64::new(0));
    let violations = Arc::new(AtomicU64::new(0));

    let mut readers = Vec::new();
    for _ in 0..2 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let p = Arc::clone(&total_pairs);
        let v = Arc::clone(&violations);
        let fq = ft_query.clone();
        let rq = rec_query.clone();
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let ft = s.query_retention(pid, &fq, now).unwrap();
                let rec = s.query_retention(pid, &rq, now).unwrap();
                p.fetch_add(1, Ordering::Relaxed);
                if ft.cohorts[0].size > rec.cohorts[0].size {
                    v.fetch_add(1, Ordering::Relaxed);
                }
            }
        }));
    }

    barrier.wait();
    for batch_idx in 0..BATCHES {
        let mut events = Vec::with_capacity(USERS_PER_BATCH);
        for u in 0..USERS_PER_BATCH {
            let uid = batch_idx * USERS_PER_BATCH + u;
            events.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "signup".to_owned(),
                distinct_id: format!("append_u_{uid}"),
                timestamp: Some(day0.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        let batch = IngestBatch {
            api_key: None,
            sent_at: None,
            batch: events,
        };
        storage
            .ingest_batches_coalesced(&[(pid, &batch)], now)
            .unwrap();
    }

    done.store(true, Ordering::Release);
    for h in readers {
        h.join().unwrap();
    }

    let pairs = total_pairs.load(Ordering::Relaxed);
    let viols = violations.load(Ordering::Relaxed);
    assert!(
        pairs > 0,
        "readers must execute sequential FirstTime->Recurring pairs"
    );
    assert_eq!(
        viols, 0,
        "observed {viols}/{pairs} append-only violations where FirstTime.size > subsequent Recurring.size"
    );

    let final_ft = storage.query_retention(pid, &ft_query, now).unwrap();
    let final_rec = storage.query_retention(pid, &rec_query, now).unwrap();
    assert_eq!(final_ft.cohorts[0].size, TOTAL_USERS);
    assert_eq!(final_rec.cohorts[0].size, TOTAL_USERS);
}

#[test]
fn concurrent_seed_precompressed_batch_never_tears_first_time_retention_or_experiments() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let day0 = now - Duration::days(2);
    let day1 = now - Duration::days(1);
    let day0_ms = day0.timestamp_millis();
    let day1_ms = day1.timestamp_millis();

    let exp = storage
        .create_experiment(
            pid,
            &CreateExperimentInput {
                name: "Seed Atomicity Exp".to_owned(),
                description: None,
                feature_flag_key: "seed_flag".to_owned(),
                metric_type: ExperimentMetricType::Conversion,
                goal_event: "seed_goal".to_owned(),
                goal_property: None,
                control_variant: "control".to_owned(),
                variants: vec![
                    ExperimentVariantSpec {
                        key: "control".to_owned(),
                        weight: 50.0,
                    },
                    ExperimentVariantSpec {
                        key: "variant".to_owned(),
                        weight: 50.0,
                    },
                ],
                status: ExperimentStatus::Running,
                alpha: 0.05,
                min_sample_size: 1,
                start_at: Some(day0 - Duration::hours(1)),
                end_at: None,
            },
            now,
        )
        .unwrap();

    const BATCHES: usize = 40;
    const USERS_PER_BATCH: usize = 50;
    const TOTAL_USERS: usize = BATCHES * USERS_PER_BATCH;

    let signup_eid = storage
        .ensure_event_name(pid, "seed_signup", day0_ms)
        .unwrap();
    let ff_eid = storage
        .ensure_event_name(pid, "$feature_flag_called", day0_ms)
        .unwrap();
    let goal_eid = storage
        .ensure_event_name(pid, "seed_goal", day1_ms)
        .unwrap();

    let seed_persons: Vec<SeedPersonRow> = (0..TOTAL_USERS)
        .map(|i| SeedPersonRow {
            uuid: *Uuid::now_v7().as_bytes(),
            is_identified: true,
            distinct_ids: vec![format!("seed_atomic_u_{i}")],
            properties_json: "{}".to_owned(),
            created_at_ms: day0_ms,
            updated_at_ms: day0_ms,
        })
        .collect();
    let person_ids = storage.seed_persons_batch(pid, &seed_persons).unwrap();
    assert_eq!(person_ids.len(), TOTAL_USERS);

    let mut codec = PropsCodec::new().unwrap();
    let empty_props = codec.compress_map(&PropertyMap::new()).unwrap();
    let mut ff_map = PropertyMap::new();
    ff_map.insert("$feature_flag".into(), json!("seed_flag"));
    ff_map.insert("$feature_flag_response".into(), json!("control"));
    let ff_props = codec.compress_map(&ff_map).unwrap();

    let ret_query = RetentionQuery {
        target_event: "seed_signup".to_owned(),
        returning_event: Some("seed_signup".to_owned()),
        range: DateRange::new(day0_ms, day1_ms).unwrap(),
        period: TimeInterval::Day,
        periods_count: 2,
        retention_type: RetentionType::FirstTime,
        window_type: RetentionWindowType::Fixed,
        filters: Vec::new(),
    };

    let barrier = Arc::new(Barrier::new(3));
    let done = Arc::new(AtomicBool::new(false));
    let ret_reads = Arc::new(AtomicU64::new(0));
    let ret_tears = Arc::new(AtomicU64::new(0));
    let exp_reads = Arc::new(AtomicU64::new(0));
    let exp_tears = Arc::new(AtomicU64::new(0));

    let mut readers = Vec::new();
    for _ in 0..2 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let rr = Arc::clone(&ret_reads);
        let rt = Arc::clone(&ret_tears);
        let er = Arc::clone(&exp_reads);
        let et = Arc::clone(&exp_tears);
        let rq = ret_query.clone();
        let eid = exp.id;
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let r_res = s.query_retention(pid, &rq, now).unwrap();
                rr.fetch_add(1, Ordering::Relaxed);
                let c0 = &r_res.cohorts[0];
                if c0.counts[0] != c0.size || c0.counts[1] != c0.size {
                    rt.fetch_add(1, Ordering::Relaxed);
                }

                let e_res = s
                    .compute_experiment_results(pid, eid, &ExperimentResultsQuery::default(), now)
                    .unwrap();
                er.fetch_add(1, Ordering::Relaxed);
                if let ExperimentStatsPayload::Conversion(c) = e_res.stats {
                    let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
                    if ctrl.exposures != ctrl.conversions {
                        et.fetch_add(1, Ordering::Relaxed);
                    }
                } else {
                    panic!("expected conversion payload");
                }
            }
        }));
    }

    barrier.wait();
    for batch_idx in 0..BATCHES {
        let mut rows = Vec::with_capacity(USERS_PER_BATCH * 4);
        for u in 0..USERS_PER_BATCH {
            let person_id = person_ids[batch_idx * USERS_PER_BATCH + u];
            rows.push(PrecompressedEventRow {
                project_id: pid,
                uuid: *Uuid::now_v7().as_bytes(),
                event_name_id: signup_eid,
                person_id,
                ts_ms: day0_ms,
                seq: 1,
                group_ids: [None; 5],
                props_zstd: empty_props.clone(),
                acquisition: None,
                is_new_person: true,
            });
            rows.push(PrecompressedEventRow {
                project_id: pid,
                uuid: *Uuid::now_v7().as_bytes(),
                event_name_id: signup_eid,
                person_id,
                ts_ms: day1_ms,
                seq: 2,
                group_ids: [None; 5],
                props_zstd: empty_props.clone(),
                acquisition: None,
                is_new_person: false,
            });
            rows.push(PrecompressedEventRow {
                project_id: pid,
                uuid: *Uuid::now_v7().as_bytes(),
                event_name_id: ff_eid,
                person_id,
                ts_ms: day0_ms,
                seq: 3,
                group_ids: [None; 5],
                props_zstd: ff_props.clone(),
                acquisition: None,
                is_new_person: false,
            });
            rows.push(PrecompressedEventRow {
                project_id: pid,
                uuid: *Uuid::now_v7().as_bytes(),
                event_name_id: goal_eid,
                person_id,
                ts_ms: day1_ms,
                seq: 4,
                group_ids: [None; 5],
                props_zstd: empty_props.clone(),
                acquisition: None,
                is_new_person: false,
            });
        }
        let inserted = storage.seed_precompressed_events_batch(&rows).unwrap();
        assert_eq!(inserted, USERS_PER_BATCH * 4);
    }

    done.store(true, Ordering::Release);
    for h in readers {
        h.join().unwrap();
    }

    let r_reads = ret_reads.load(Ordering::Relaxed);
    let r_tears = ret_tears.load(Ordering::Relaxed);
    let e_reads = exp_reads.load(Ordering::Relaxed);
    let e_tears = exp_tears.load(Ordering::Relaxed);
    assert!(
        r_reads > 0 && e_reads > 0,
        "readers must execute concurrently"
    );
    assert_eq!(
        r_tears, 0,
        "observed {r_tears}/{r_reads} torn FirstTime retention reads during precompressed seeding"
    );
    assert_eq!(
        e_tears, 0,
        "observed {e_tears}/{e_reads} torn experiment reads during precompressed seeding"
    );

    let final_ret = storage.query_retention(pid, &ret_query, now).unwrap();
    assert_eq!(final_ret.cohorts[0].size, TOTAL_USERS as u64);
    assert_eq!(
        final_ret.cohorts[0].counts,
        vec![TOTAL_USERS as u64, TOTAL_USERS as u64]
    );
    let final_exp = storage
        .compute_experiment_results(pid, exp.id, &ExperimentResultsQuery::default(), now)
        .unwrap();
    assert_eq!(final_exp.total_exposures, TOTAL_USERS as u64);
    if let ExperimentStatsPayload::Conversion(c) = final_exp.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        assert_eq!(
            (ctrl.exposures, ctrl.conversions),
            (TOTAL_USERS as u64, TOTAL_USERS as u64)
        );
    } else {
        panic!("expected conversion payload");
    }
}

#[test]
fn prune_expired_events_preserves_concurrent_offline_expired_batches_with_zero_ghost_exposures() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);

    // Project with minimum valid retention (1 day), so 25h-old offline batches are strictly `< cutoff_ms`.
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Offline Prune Parity".to_owned(),
                slug: Some("offline-prune-parity".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(1),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap();

    // Create 4 experiments covering BOTH a pre-existing flag ("existing_flag") AND a brand-new
    // flag ("brand_new_flag") not present during Phase 1, across Conversion & Continuous metrics.
    let make_exp = |name: &str, flag: &str, metric: ExperimentMetricType, prop: Option<&str>| {
        storage
            .create_experiment(
                proj.id,
                &CreateExperimentInput {
                    name: name.to_owned(),
                    description: None,
                    feature_flag_key: flag.to_owned(),
                    metric_type: metric,
                    goal_event: "offline_goal".to_owned(),
                    goal_property: prop.map(str::to_owned),
                    control_variant: "control".to_owned(),
                    variants: vec![
                        ExperimentVariantSpec {
                            key: "control".to_owned(),
                            weight: 50.0,
                        },
                        ExperimentVariantSpec {
                            key: "test".to_owned(),
                            weight: 50.0,
                        },
                    ],
                    status: ExperimentStatus::Running,
                    alpha: 0.05,
                    min_sample_size: 1,
                    start_at: Some(now - Duration::days(10)),
                    end_at: None,
                },
                now,
            )
            .unwrap()
    };

    let exp_new_conv = make_exp(
        "New Conv",
        "brand_new_flag",
        ExperimentMetricType::Conversion,
        None,
    );
    let exp_new_cont = make_exp(
        "New Cont",
        "brand_new_flag",
        ExperimentMetricType::Continuous,
        Some("revenue"),
    );
    let exp_old_conv = make_exp(
        "Old Conv",
        "existing_flag",
        ExperimentMetricType::Conversion,
        None,
    );
    let exp_old_cont = make_exp(
        "Old Cont",
        "existing_flag",
        ExperimentMetricType::Continuous,
        Some("revenue"),
    );

    // Pre-seed 100% expired events (0 active rows, so `hwm_id` itself is expired — exercising
    // plain-INTEGER-PRIMARY-KEY sentinel rowid-reuse protection as well!):
    //   - 2,000 expired `$pageview` filler events (now - 3d)
    //   - 300 expired 100%-converting paired users on `existing_flag` (now - 3d)
    let seed_ts = now - Duration::days(3);
    for chunk in 0..10 {
        let mut batch = Vec::with_capacity(260);
        for i in 0..200 {
            let idx = chunk * 200 + i;
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$pageview".to_owned(),
                distinct_id: format!("filler_{}", idx % 50),
                timestamp: Some((seed_ts + Duration::milliseconds(idx as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(idx as u64),
                properties: PropertyMap::new(),
                set: None,
                set_once: None,
            });
        }
        for i in 0..30 {
            let uid = chunk * 30 + i;
            let did = format!("pre_old_u_{uid}");
            let mut ff_props = PropertyMap::new();
            ff_props.insert("$feature_flag".into(), json!("existing_flag"));
            ff_props.insert("$feature_flag_response".into(), json!("control"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(seed_ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: ff_props,
                set: None,
                set_once: None,
            });
            let mut goal_props = PropertyMap::new();
            goal_props.insert("revenue".into(), json!(50.0));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "offline_goal".to_owned(),
                distinct_id: did,
                timestamp: Some((seed_ts + Duration::seconds(5)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: goal_props,
                set: None,
                set_once: None,
            });
        }
        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch,
                },
                now,
            )
            .unwrap();
    }

    // Run 3 consecutive rounds to hammer both Phase 1 and Phase 2 timing windows deterministically.
    // During `prune_expired_events(now, 10)`:
    //   - Thread 1 continuously ingests 25-hour-old (expired: `< now - 1d`) offline-reconnected
    //     paired batches for BOTH `brand_new_flag` and `existing_flag` (100% converting, rev=100.0).
    //   - Threads 2 & 3 continuously query `compute_experiment_results` checking 0 torn reads.
    let offline_ts = now - Duration::hours(25);
    let barrier = Arc::new(Barrier::new(4));
    let done = Arc::new(AtomicBool::new(false));
    let offline_new_users = Arc::new(AtomicU64::new(0));
    let offline_old_users = Arc::new(AtomicU64::new(0));
    let reader_ops = Arc::new(AtomicU64::new(0));
    let torn_reads = Arc::new(AtomicU64::new(0));

    let ingester = {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let new_cnt = Arc::clone(&offline_new_users);
        let old_cnt = Arc::clone(&offline_old_users);
        let pid = proj.id;
        std::thread::spawn(move || {
            b.wait();
            // Brief 1ms pause lets prune_expired_events take its pre-Phase-1 snapshot so offline
            // batches land cleanly during Phase 1 & Phase 2; we still allow pre-snapshot batches
            // in our accounting below so the test is 100% schedule-independent.
            std::thread::sleep(std::time::Duration::from_millis(1));
            let mut batch_no = 0u64;
            while !d.load(Ordering::Acquire) || batch_no < 5 {
                let mut events = Vec::with_capacity(20);
                for i in 0..5u64 {
                    let uid = batch_no * 5 + i;
                    // 5 users for brand_new_flag + 5 users for existing_flag
                    for (flag, prefix) in [
                        ("brand_new_flag", "offline_new_u"),
                        ("existing_flag", "offline_old_u"),
                    ] {
                        let did = format!("{prefix}_{uid}");
                        let mut ff_props = PropertyMap::new();
                        ff_props.insert("$feature_flag".into(), json!(flag));
                        ff_props.insert("$feature_flag_response".into(), json!("test"));
                        events.push(IngestEvent {
                            uuid: Some(Uuid::now_v7()),
                            event: "$feature_flag_called".to_owned(),
                            distinct_id: did.clone(),
                            timestamp: Some(offline_ts.to_rfc3339()),
                            offset: None,
                            sent_at: None,
                            seq: Some(1),
                            properties: ff_props,
                            set: None,
                            set_once: None,
                        });
                        let mut goal_props = PropertyMap::new();
                        goal_props.insert("revenue".into(), json!(100.0));
                        events.push(IngestEvent {
                            uuid: Some(Uuid::now_v7()),
                            event: "offline_goal".to_owned(),
                            distinct_id: did,
                            timestamp: Some((offline_ts + Duration::seconds(5)).to_rfc3339()),
                            offset: None,
                            sent_at: None,
                            seq: Some(2),
                            properties: goal_props,
                            set: None,
                            set_once: None,
                        });
                    }
                }
                let ingest_batch = IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: events,
                };
                s.ingest_batches_coalesced(&[(pid, &ingest_batch)], now)
                    .unwrap();
                new_cnt.fetch_add(5, Ordering::Relaxed);
                old_cnt.fetch_add(5, Ordering::Relaxed);
                batch_no += 1;
                if batch_no >= 40 {
                    break;
                }
            }
        })
    };

    let mut readers = Vec::new();
    for exp_id in [exp_new_conv.id, exp_old_conv.id] {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let ops = Arc::clone(&reader_ops);
        let torn = Arc::clone(&torn_reads);
        let pid = proj.id;
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let res = s
                    .compute_experiment_results(
                        pid,
                        exp_id,
                        &ExperimentResultsQuery::default(),
                        now,
                    )
                    .unwrap();
                ops.fetch_add(1, Ordering::Relaxed);
                if let ExperimentStatsPayload::Conversion(c) = res.stats {
                    for v in &c.variants {
                        if v.exposures != v.conversions {
                            torn.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
        }));
    }

    barrier.wait();
    let prune1 = storage.prune_expired_events(now, 10).unwrap();
    done.store(true, Ordering::Release);
    ingester.join().unwrap();
    for r in readers {
        r.join().unwrap();
    }

    // All 2,600 pre-seeded expired rows (plus any offline batches committed strictly BEFORE
    // prune1's pre-Phase-1 snapshot, in atomic multiples of 20 events) must be pruned cleanly.
    assert!(
        prune1.events_deleted >= 2_600 && (prune1.events_deleted - 2_600).is_multiple_of(20),
        "unexpected prune1.events_deleted = {}",
        prune1.events_deleted
    );
    assert_eq!(prune1.dedup_deleted, prune1.events_deleted);
    assert!(reader_ops.load(Ordering::Relaxed) > 0);
    assert_eq!(
        torn_reads.load(Ordering::Relaxed),
        0,
        "concurrent experiment readers must NEVER observe torn reads during offline-ingest prune"
    );

    let ingested_new = offline_new_users.load(Ordering::Relaxed);
    let ingested_old = offline_old_users.load(Ordering::Relaxed);
    let pre_snap_users_per_flag = (prune1.events_deleted - 2_600) / 4;
    let expected_surviving_per_flag = ingested_new - pre_snap_users_per_flag;
    assert_eq!(ingested_new, ingested_old);
    assert!(
        expected_surviving_per_flag > 0,
        "at least one offline batch must land after pre-Phase-1 snapshot (ingested={ingested_new}, pre_snap={pre_snap_users_per_flag})"
    );

    // At quiescence after prune #1:
    //   - ZERO ghost exposures and 100.0% conversion parity on BOTH brand_new_flag & existing_flag!
    //   - Continuous SumPerUser & AvgPerUser exact mean = 100.0 and count == exposures!
    for (label, conv_eid, cont_eid) in [
        ("brand_new_flag", exp_new_conv.id, exp_new_cont.id),
        ("existing_flag", exp_old_conv.id, exp_old_cont.id),
    ] {
        let conv = storage
            .compute_experiment_results(proj.id, conv_eid, &ExperimentResultsQuery::default(), now)
            .unwrap();
        if let ExperimentStatsPayload::Conversion(c) = conv.stats {
            let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
            let test = c.variants.iter().find(|v| v.key == "test").unwrap();
            assert_eq!(
                (ctrl.exposures, ctrl.conversions),
                (0, 0),
                "[{label}] pre-existing expired control exposures must all be pruned"
            );
            assert_eq!(
                test.exposures, test.conversions,
                "[{label}] ghost exposures detected at quiescence: exp={} conv={}",
                test.exposures, test.conversions
            );
            assert_eq!(
                test.exposures, expected_surviving_per_flag,
                "[{label}] all post-snapshot offline test exposures must survive prune #1 intact"
            );
        } else {
            panic!("expected conversion payload");
        }

        for agg in [
            ExperimentContinuousAggregation::SumPerUser,
            ExperimentContinuousAggregation::AvgPerUser,
        ] {
            let cont = storage
                .compute_experiment_results(
                    proj.id,
                    cont_eid,
                    &ExperimentResultsQuery {
                        aggregation: agg,
                        ..Default::default()
                    },
                    now,
                )
                .unwrap();
            if let ExperimentStatsPayload::Continuous(c) = cont.stats {
                let test = c.variants.iter().find(|v| v.key == "test").unwrap();
                assert_eq!(
                    test.count, cont.total_exposures,
                    "[{label} {agg:?}] continuous count {} != total_exposures {}",
                    test.count, cont.total_exposures
                );
                assert!(
                    (test.mean - 100.0).abs() < 1e-9,
                    "[{label} {agg:?}] continuous mean {} != 100.0",
                    test.mean
                );
            } else {
                panic!("expected continuous payload");
            }
        }
    }

    // Cross-DB 1-to-1 count parity at quiescence after prune #1.
    let (fee_total, ev_ff_total, ev_goal_total): (i64, i64, i64) = storage
        .with_reader(|conn| {
            let fee: i64 = conn.query_row(
                "SELECT COUNT(*) FROM flag_exposure_events WHERE project_id = ?1",
                [proj.id],
                |r| r.get(0),
            )?;
            let ev_ff: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events_db.events e
                 JOIN event_names en ON en.id = e.event_name_id
                 WHERE e.project_id = ?1 AND en.name = '$feature_flag_called'",
                [proj.id],
                |r| r.get(0),
            )?;
            let ev_goal: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events_db.events e
                 JOIN event_names en ON en.id = e.event_name_id
                 WHERE e.project_id = ?1 AND en.name = 'offline_goal'",
                [proj.id],
                |r| r.get(0),
            )?;
            Ok((fee, ev_ff, ev_goal))
        })
        .unwrap();
    let expected_surviving = (expected_surviving_per_flag * 2) as i64;
    assert_eq!(
        (fee_total, ev_ff_total, ev_goal_total),
        (expected_surviving, expected_surviving, expected_surviving),
        "cross-DB parity must hold exactly at quiescence after prune #1"
    );

    // Second prune cycle MUST cleanly remove all surviving offline-reconnected expired rows across BOTH DBs!
    let prune2 = storage.prune_expired_events(now, 10).unwrap();
    assert_eq!(prune2.events_deleted, (expected_surviving * 2) as u64);
    assert_eq!(prune2.dedup_deleted, (expected_surviving * 2) as u64);
    assert_eq!(
        prune1.events_deleted + prune2.events_deleted,
        2_600 + ingested_new * 4
    );

    let (fee_after, ev_after, dedup_after): (i64, i64, i64) = storage
        .with_reader(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM flag_exposure_events", [], |r| {
                    r.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?,
                conn.query_row("SELECT COUNT(*) FROM events_db.event_dedup", [], |r| {
                    r.get(0)
                })?,
            ))
        })
        .unwrap();
    assert_eq!(
        (fee_after, ev_after, dedup_after),
        (0, 0, 0),
        "second prune cycle must completely clean up offline expired batches across both DBs"
    );
}

#[test]
fn seed_precompressed_events_batch_handles_extreme_i64_timestamps_without_panic_or_poison() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let eid = storage
        .ensure_event_name(pid, "extreme_seed", now.timestamp_millis())
        .unwrap();
    let person_ids = storage
        .seed_persons_batch(
            pid,
            &[SeedPersonRow {
                uuid: *Uuid::now_v7().as_bytes(),
                distinct_ids: vec!["extreme_user".to_owned()],
                is_identified: true,
                properties_json: "{}".to_owned(),
                created_at_ms: now.timestamp_millis(),
                updated_at_ms: now.timestamp_millis(),
            }],
        )
        .unwrap();
    let mut codec = PropsCodec::new().unwrap();
    let props_zstd = codec.compress_map(&PropertyMap::new()).unwrap();

    let extreme_ts = [i64::MIN, i64::MIN + 1, i64::MAX - 1, i64::MAX];
    let rows: Vec<PrecompressedEventRow> = extreme_ts
        .iter()
        .enumerate()
        .map(|(i, &ts_ms)| PrecompressedEventRow {
            project_id: pid,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: eid,
            person_id: person_ids[0],
            ts_ms,
            seq: i as i64,
            group_ids: [None; 5],
            props_zstd: props_zstd.clone(),
            acquisition: None,
            is_new_person: i == 0,
        })
        .collect();

    // Must NOT panic with multiplication overflow or poison `events_writer`!
    let inserted = storage.seed_precompressed_events_batch(&rows).unwrap();
    assert_eq!(inserted, extreme_ts.len());

    // `checkpoint_passive()` acquires BOTH `events_writer` and `core_writer` — proves zero poisoning!
    storage
        .checkpoint_passive()
        .expect("events_writer must remain unpoisoned after extreme-timestamp seed");

    // Subsequent normal ingestion & read must continue working cleanly.
    let resp = storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![IngestEvent {
                    uuid: Some(Uuid::now_v7()),
                    event: "extreme_seed".to_owned(),
                    distinct_id: "extreme_user".to_owned(),
                    timestamp: Some(now.to_rfc3339()),
                    offset: None,
                    sent_at: None,
                    seq: Some(10),
                    properties: PropertyMap::new(),
                    set: None,
                    set_once: None,
                }],
            },
            now,
        )
        .unwrap();
    assert_eq!(resp.accepted, 1);

    let total_rows: i64 = storage
        .with_reader(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM events_db.events WHERE project_id = ?1",
                [pid],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(total_rows, 5);
}

#[test]
fn retention_extreme_timestamps_fixed_vs_rolling_and_all_intervals_panic_free() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let ret_eid = storage
        .ensure_event_name(pid, "ret_ev", now.timestamp_millis())
        .unwrap();
    let person_ids = storage
        .seed_persons_batch(
            pid,
            &[
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_max".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_min_utc".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_max_utc_day".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_max_utc_week".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_max_utc_month".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
            ],
        )
        .unwrap();

    let mut codec = PropsCodec::new().unwrap();
    let mut tagged_map = PropertyMap::new();
    tagged_map.insert("env".into(), json!("extreme"));
    let tagged_props = codec.compress_map(&tagged_map).unwrap();

    const DAY_MS: i64 = 86_400_000;
    let min_utc_ms = DateTime::<Utc>::MIN_UTC.timestamp_millis();
    let max_utc_ms = DateTime::<Utc>::MAX_UTC.timestamp_millis();

    // 1. `u_max`: enters 1 day before `i64::MAX`, returns at EXACT `ts_ms = i64::MAX`!
    // 2. `u_min_utc`: enters at `DateTime::MIN_UTC`, returns +1 day, +1 week, +35 days.
    // 3. Dedicated `MAX_UTC` actors for Day/Week/Month so BOTH FirstTime and Recurring match cleanly.
    let seed_pairs: Vec<(i64, i64)> = vec![
        (person_ids[0], i64::MAX - DAY_MS),
        (person_ids[0], i64::MAX),
        (person_ids[1], min_utc_ms),
        (person_ids[1], min_utc_ms + DAY_MS),
        (person_ids[1], min_utc_ms + 7 * DAY_MS),
        (person_ids[1], min_utc_ms + 35 * DAY_MS),
        (person_ids[2], max_utc_ms - DAY_MS),
        (person_ids[2], max_utc_ms),
        (person_ids[3], max_utc_ms - 7 * DAY_MS),
        (person_ids[3], max_utc_ms),
        (person_ids[4], max_utc_ms - 35 * DAY_MS),
        (person_ids[4], max_utc_ms),
    ];
    let rows: Vec<PrecompressedEventRow> = seed_pairs
        .into_iter()
        .enumerate()
        .map(|(i, (person_id, ts_ms))| PrecompressedEventRow {
            project_id: pid,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: ret_eid,
            person_id,
            ts_ms,
            seq: i as i64,
            group_ids: [None; 5],
            props_zstd: tagged_props.clone(),
            acquisition: None,
            is_new_person: false,
        })
        .collect();
    assert_eq!(storage.seed_precompressed_events_batch(&rows).unwrap(), 12);

    let event_filter = vec![AnalyticsPropertyFilter {
        key: "env".to_owned(),
        value: Some(json!("extreme")),
        operator: PropertyOperator::Exact,
        scope: AnalyticsFilterScope::Event,
        negation: false,
        group_type_index: None,
    }];

    // A. `i64::MAX` Fixed vs Rolling parity across BOTH FirstTime & Recurring, BOTH fast & general paths!
    let max_range = DateRange::new(i64::MAX - DAY_MS, i64::MAX - DAY_MS).unwrap();
    for ret_type in [RetentionType::FirstTime, RetentionType::Recurring] {
        for filters in [vec![], event_filter.clone()] {
            let fixed = storage
                .query_retention(
                    pid,
                    &RetentionQuery {
                        target_event: "ret_ev".to_owned(),
                        returning_event: Some("ret_ev".to_owned()),
                        range: max_range,
                        period: TimeInterval::Day,
                        periods_count: 3,
                        retention_type: ret_type,
                        window_type: RetentionWindowType::Fixed,
                        filters: filters.clone(),
                    },
                    now,
                )
                .unwrap();
            let rolling = storage
                .query_retention(
                    pid,
                    &RetentionQuery {
                        target_event: "ret_ev".to_owned(),
                        returning_event: Some("ret_ev".to_owned()),
                        range: max_range,
                        period: TimeInterval::Day,
                        periods_count: 3,
                        retention_type: ret_type,
                        window_type: RetentionWindowType::Rolling,
                        filters,
                    },
                    now,
                )
                .unwrap();
            assert_eq!(
                fixed.cohorts[0].counts,
                vec![1, 1, 0],
                "Fixed retention dropped ts_ms = i64::MAX for {ret_type:?}"
            );
            assert_eq!(
                rolling.cohorts[0].counts,
                vec![1, 1, 0],
                "Rolling retention mismatch at ts_ms = i64::MAX for {ret_type:?}"
            );
        }
    }

    // B. `DateTime::MIN_UTC` and `DateTime::MAX_UTC` across ALL 3 intervals (Day, Week, Month):
    //    ZERO panics and exact Fixed vs Rolling inclusion of boundary events!
    for (label, interval, range_min, range_max) in [
        (
            "Day",
            TimeInterval::Day,
            DateRange::new(min_utc_ms, min_utc_ms).unwrap(),
            DateRange::new(max_utc_ms - DAY_MS, max_utc_ms - DAY_MS).unwrap(),
        ),
        (
            "Week",
            TimeInterval::Week,
            DateRange::new(min_utc_ms, min_utc_ms).unwrap(),
            DateRange::new(max_utc_ms - 7 * DAY_MS, max_utc_ms - 7 * DAY_MS).unwrap(),
        ),
        (
            "Month",
            TimeInterval::Month,
            DateRange::new(min_utc_ms, min_utc_ms).unwrap(),
            DateRange::new(max_utc_ms - 35 * DAY_MS, max_utc_ms - 35 * DAY_MS).unwrap(),
        ),
    ] {
        for (bound_name, range) in [("MIN_UTC", range_min), ("MAX_UTC", range_max)] {
            for ret_type in [RetentionType::FirstTime, RetentionType::Recurring] {
                let fixed = storage
                    .query_retention(
                        pid,
                        &RetentionQuery {
                            target_event: "ret_ev".to_owned(),
                            returning_event: Some("ret_ev".to_owned()),
                            range,
                            period: interval,
                            periods_count: 3,
                            retention_type: ret_type,
                            window_type: RetentionWindowType::Fixed,
                            filters: vec![],
                        },
                        now,
                    )
                    .unwrap();
                let rolling = storage
                    .query_retention(
                        pid,
                        &RetentionQuery {
                            target_event: "ret_ev".to_owned(),
                            returning_event: Some("ret_ev".to_owned()),
                            range,
                            period: interval,
                            periods_count: 3,
                            retention_type: ret_type,
                            window_type: RetentionWindowType::Rolling,
                            filters: vec![],
                        },
                        now,
                    )
                    .unwrap();
                assert_eq!(
                    fixed.cohorts[0].size, 1,
                    "[{label} {bound_name} {ret_type:?}] expected cohort size 1"
                );
                assert!(
                    fixed.cohorts[0].counts[1] >= 1 || fixed.cohorts[0].counts[2] >= 1,
                    "[{label} {bound_name} {ret_type:?}] Fixed retention dropped extreme boundary return: {:?}",
                    fixed.cohorts[0].counts
                );
                assert_eq!(
                    rolling.cohorts[0].counts[1], 1,
                    "[{label} {bound_name} {ret_type:?}] Rolling retention must see extreme boundary return: {:?}",
                    rolling.cohorts[0].counts
                );
            }
        }
    }
}

#[test]
fn prune_phase1_fence_protects_offline_multi_exposure_and_older_or_tied_ts_batches() {
    let dir = TempDir::new().unwrap();
    let storage = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let now = DateTime::parse_from_rfc3339("2026-12-21T12:00:00Z")
        .unwrap()
        .with_timezone(&Utc);
    let proj = storage
        .create_project(
            &CreateProjectInput {
                name: "Phase1 Fence Stress".to_owned(),
                slug: Some("phase1-fence-stress".to_owned()),
                timezone: Some("UTC".to_owned()),
                retention_days: Some(1),
                replay_ttl_days: Some(7),
            },
            now,
        )
        .unwrap();

    let make_exp = |name: &str,
                    flag_key: &str,
                    metric_type: ExperimentMetricType,
                    goal_property: Option<&str>| {
        storage
            .create_experiment(
                proj.id,
                &CreateExperimentInput {
                    name: name.to_owned(),
                    description: None,
                    feature_flag_key: flag_key.to_owned(),
                    metric_type,
                    goal_event: "mob_goal".to_owned(),
                    goal_property: goal_property.map(str::to_owned),
                    control_variant: "control".to_owned(),
                    variants: vec![
                        ExperimentVariantSpec {
                            key: "control".to_owned(),
                            weight: 50.0,
                        },
                        ExperimentVariantSpec {
                            key: "test".to_owned(),
                            weight: 50.0,
                        },
                    ],
                    status: ExperimentStatus::Running,
                    alpha: 0.05,
                    min_sample_size: 1,
                    start_at: Some(now - Duration::days(10)),
                    end_at: None,
                },
                now,
            )
            .unwrap()
    };

    let exp_target_conv = make_exp(
        "Target Conv",
        "zzz_target_flag",
        ExperimentMetricType::Conversion,
        None,
    );
    let exp_target_cont = make_exp(
        "Target Cont",
        "zzz_target_flag",
        ExperimentMetricType::Continuous,
        Some("revenue"),
    );
    let exp_same_ts_conv = make_exp(
        "Same TS Conv",
        "same_ts_flag",
        ExperimentMetricType::Conversion,
        None,
    );

    // Pre-seed realistic continuous expired traffic RIGHT below the 24h cutoff (`seed_ts = cutoff - 5m`):
    //   - 1,500 expired exposures on `aaa_filler_flag` (keeps Phase 1 yielding `core_writer` across
    //     300 bounded chunks of size 5 before reaching `same_ts_flag` and `zzz_target_flag`)
    //   - 150 expired 100%-converting `"control"` pairs on `zzz_target_flag` at `seed_ts`
    //   - 1 expired exposure on `same_ts_flag` at exact `seed_ts` (exact-timestamp collision setup)
    let cutoff = now - Duration::days(1);
    let seed_ts = cutoff - Duration::minutes(5);
    for chunk in 0..10 {
        let mut batch = Vec::with_capacity(181);
        for i in 0..150 {
            let idx = chunk * 150 + i;
            let mut ff_props = PropertyMap::new();
            ff_props.insert("$feature_flag".into(), json!("aaa_filler_flag"));
            ff_props.insert("$feature_flag_response".into(), json!("control"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: format!("filler_{}", idx % 50),
                timestamp: Some((seed_ts - Duration::milliseconds(idx as i64)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(idx as u64),
                properties: ff_props,
                set: None,
                set_once: None,
            });
        }
        for i in 0..15 {
            let uid = chunk * 15 + i;
            let did = format!("pre_target_u_{uid}");
            let mut ff_props = PropertyMap::new();
            ff_props.insert("$feature_flag".into(), json!("zzz_target_flag"));
            ff_props.insert("$feature_flag_response".into(), json!("control"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some(seed_ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: ff_props,
                set: None,
                set_once: None,
            });
            let mut goal_props = PropertyMap::new();
            goal_props.insert("revenue".into(), json!(50.0));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "mob_goal".to_owned(),
                distinct_id: did,
                timestamp: Some((seed_ts + Duration::seconds(5)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: goal_props,
                set: None,
                set_once: None,
            });
        }
        for i in 0..2 {
            let uid = chunk * 2 + i;
            let did = format!("pre_xover_u_{uid}");
            let mut p1 = PropertyMap::new();
            p1.insert("$feature_flag".into(), json!("zzz_target_flag"));
            p1.insert("$feature_flag_response".into(), json!("control"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some((now - Duration::hours(25)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: p1,
                set: None,
                set_once: None,
            });
            let mut gp = PropertyMap::new();
            gp.insert("revenue".into(), json!(50.0));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "mob_goal".to_owned(),
                distinct_id: did.clone(),
                timestamp: Some((now - Duration::hours(24) - Duration::minutes(30)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(2),
                properties: gp,
                set: None,
                set_once: None,
            });
            let mut p2 = PropertyMap::new();
            p2.insert("$feature_flag".into(), json!("zzz_target_flag"));
            p2.insert("$feature_flag_response".into(), json!("test"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: did,
                timestamp: Some((now - Duration::hours(24) - Duration::minutes(1)).to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(3),
                properties: p2,
                set: None,
                set_once: None,
            });
        }
        if chunk == 0 {
            let mut ff_props = PropertyMap::new();
            ff_props.insert("$feature_flag".into(), json!("same_ts_flag"));
            ff_props.insert("$feature_flag_response".into(), json!("control"));
            batch.push(IngestEvent {
                uuid: Some(Uuid::now_v7()),
                event: "$feature_flag_called".to_owned(),
                distinct_id: "pre_same_ts_u_0".to_owned(),
                timestamp: Some(seed_ts.to_rfc3339()),
                offset: None,
                sent_at: None,
                seq: Some(1),
                properties: ff_props,
                set: None,
                set_once: None,
            });
        }
        storage
            .ingest_batch(
                proj.id,
                &IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch,
                },
                now,
            )
            .unwrap();
    }

    // Concurrent storm during `prune_expired_events(now, 5)`:
    //   - Thread 1 ingests offline batches covering ALL Wave 3 Phase 1 attack shapes:
    //       1. Crossover multi-exposure spanning `seed_ts`:
    //          [control @ -25h (< seed_ts), mob_goal(100.0) @ -24h30m, test @ -24h1m (> seed_ts)]
    //       2. Same-variant multi-exposure spanning `seed_ts`:
    //          [control @ -25h (< seed_ts), mob_goal(100.0) @ -24h30m, control @ -24h1m (> seed_ts)]
    //       3. Single-exposure older-ts offline pair (`-26h << seed_ts`)
    //       4. Exact-timestamp-tie offline pair on `same_ts_flag` (`ts == seed_ts`)
    //   - Threads 2 & 3 continuously query `compute_experiment_results` checking 0 torn reads
    //     and 0 phantom `"test"` exposures.
    let barrier = Arc::new(Barrier::new(4));
    let done = Arc::new(AtomicBool::new(false));
    let batches_committed = Arc::new(AtomicU64::new(0));
    let reader_ops = Arc::new(AtomicU64::new(0));
    let torn_reads = Arc::new(AtomicU64::new(0));
    let phantom_test_reads = Arc::new(AtomicU64::new(0));

    let ingester = {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let committed = Arc::clone(&batches_committed);
        let pid = proj.id;
        std::thread::spawn(move || {
            b.wait();
            // Brief 1ms pause lets prune complete its ~20us atomic fence and enter Phase 1.
            std::thread::sleep(std::time::Duration::from_millis(1));
            let mut batch_no = 0u64;
            while !d.load(Ordering::Acquire) || batch_no < 6 {
                let mut events = Vec::with_capacity(20);
                // 1. 2 crossover multi-exposure users (6 events)
                for i in 0..2u64 {
                    let uid = batch_no * 2 + i;
                    let did = format!("off_xover_{uid}");
                    let mut p1 = PropertyMap::new();
                    p1.insert("$feature_flag".into(), json!("zzz_target_flag"));
                    p1.insert("$feature_flag_response".into(), json!("control"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some((now - Duration::hours(25)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: p1,
                        set: None,
                        set_once: None,
                    });
                    let mut gp = PropertyMap::new();
                    gp.insert("revenue".into(), json!(100.0));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "mob_goal".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some(
                            (now - Duration::hours(24) - Duration::minutes(30)).to_rfc3339(),
                        ),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: gp,
                        set: None,
                        set_once: None,
                    });
                    let mut p2 = PropertyMap::new();
                    p2.insert("$feature_flag".into(), json!("zzz_target_flag"));
                    p2.insert("$feature_flag_response".into(), json!("test"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did,
                        timestamp: Some(
                            (now - Duration::hours(24) - Duration::minutes(1)).to_rfc3339(),
                        ),
                        offset: None,
                        sent_at: None,
                        seq: Some(3),
                        properties: p2,
                        set: None,
                        set_once: None,
                    });
                }
                // 2. 2 same-variant multi-exposure users (6 events)
                for i in 0..2u64 {
                    let uid = batch_no * 2 + i;
                    let did = format!("off_samevar_{uid}");
                    let mut p1 = PropertyMap::new();
                    p1.insert("$feature_flag".into(), json!("zzz_target_flag"));
                    p1.insert("$feature_flag_response".into(), json!("control"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some((now - Duration::hours(25)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: p1,
                        set: None,
                        set_once: None,
                    });
                    let mut gp = PropertyMap::new();
                    gp.insert("revenue".into(), json!(100.0));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "mob_goal".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some(
                            (now - Duration::hours(24) - Duration::minutes(30)).to_rfc3339(),
                        ),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: gp,
                        set: None,
                        set_once: None,
                    });
                    let mut p2 = PropertyMap::new();
                    p2.insert("$feature_flag".into(), json!("zzz_target_flag"));
                    p2.insert("$feature_flag_response".into(), json!("control"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did,
                        timestamp: Some(
                            (now - Duration::hours(24) - Duration::minutes(1)).to_rfc3339(),
                        ),
                        offset: None,
                        sent_at: None,
                        seq: Some(3),
                        properties: p2,
                        set: None,
                        set_once: None,
                    });
                }
                // 3. 2 older single-exposure offline users (4 events)
                for i in 0..2u64 {
                    let uid = batch_no * 2 + i;
                    let did = format!("off_older_{uid}");
                    let mut p1 = PropertyMap::new();
                    p1.insert("$feature_flag".into(), json!("zzz_target_flag"));
                    p1.insert("$feature_flag_response".into(), json!("control"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some((now - Duration::hours(26)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: p1,
                        set: None,
                        set_once: None,
                    });
                    let mut gp = PropertyMap::new();
                    gp.insert("revenue".into(), json!(100.0));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "mob_goal".to_owned(),
                        distinct_id: did,
                        timestamp: Some(
                            (now - Duration::hours(25) - Duration::minutes(59)).to_rfc3339(),
                        ),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: gp,
                        set: None,
                        set_once: None,
                    });
                }
                // 4. 2 exact-timestamp-tie offline users on `same_ts_flag` (4 events)
                for i in 0..2u64 {
                    let uid = batch_no * 2 + i;
                    let did = format!("off_samets_{uid}");
                    let mut p1 = PropertyMap::new();
                    p1.insert("$feature_flag".into(), json!("same_ts_flag"));
                    p1.insert("$feature_flag_response".into(), json!("control"));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "$feature_flag_called".to_owned(),
                        distinct_id: did.clone(),
                        timestamp: Some(seed_ts.to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(1),
                        properties: p1,
                        set: None,
                        set_once: None,
                    });
                    let mut gp = PropertyMap::new();
                    gp.insert("revenue".into(), json!(100.0));
                    events.push(IngestEvent {
                        uuid: Some(Uuid::now_v7()),
                        event: "mob_goal".to_owned(),
                        distinct_id: did,
                        timestamp: Some((seed_ts + Duration::seconds(5)).to_rfc3339()),
                        offset: None,
                        sent_at: None,
                        seq: Some(2),
                        properties: gp,
                        set: None,
                        set_once: None,
                    });
                }

                let ingest_batch = IngestBatch {
                    api_key: None,
                    sent_at: None,
                    batch: events,
                };
                s.ingest_batches_coalesced(&[(pid, &ingest_batch)], now)
                    .unwrap();
                committed.fetch_add(1, Ordering::Relaxed);
                batch_no += 1;
                if batch_no >= 30 {
                    break;
                }
            }
        })
    };

    let mut readers = Vec::new();
    for _ in 0..2 {
        let s = storage.clone();
        let b = Arc::clone(&barrier);
        let d = Arc::clone(&done);
        let ops = Arc::clone(&reader_ops);
        let torn = Arc::clone(&torn_reads);
        let phantom = Arc::clone(&phantom_test_reads);
        let pid = proj.id;
        let eid = exp_target_conv.id;
        readers.push(std::thread::spawn(move || {
            b.wait();
            while !d.load(Ordering::Acquire) {
                let res = s
                    .compute_experiment_results(pid, eid, &ExperimentResultsQuery::default(), now)
                    .unwrap();
                ops.fetch_add(1, Ordering::Relaxed);
                if let ExperimentStatsPayload::Conversion(c) = res.stats {
                    for v in &c.variants {
                        if v.exposures != v.conversions {
                            torn.fetch_add(1, Ordering::Relaxed);
                        }
                        if v.key == "test" && v.exposures > 0 {
                            phantom.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                }
            }
        }));
    }

    barrier.wait();
    let prune1 = storage.prune_expired_events(now, 5).unwrap();
    done.store(true, Ordering::Release);
    ingester.join().unwrap();
    for r in readers {
        r.join().unwrap();
    }

    const PRE_SEEDED_EVENTS: u64 = 1_500 + 300 + 60 + 1;
    assert!(
        prune1.events_deleted >= PRE_SEEDED_EVENTS
            && (prune1.events_deleted - PRE_SEEDED_EVENTS).is_multiple_of(20),
        "unexpected prune1.events_deleted = {}",
        prune1.events_deleted
    );
    assert_eq!(prune1.dedup_deleted, prune1.events_deleted);
    assert!(reader_ops.load(Ordering::Relaxed) > 0);
    assert_eq!(
        torn_reads.load(Ordering::Relaxed),
        0,
        "Phase 1 fence MUST prevent all torn experiment reads on multi-exposure & older-ts offline batches"
    );
    assert_eq!(
        phantom_test_reads.load(Ordering::Relaxed),
        0,
        "Phase 1 fence MUST NEVER slice crossover sessions to emit phantom 'test' exposures"
    );

    let total_batches = batches_committed.load(Ordering::Relaxed);
    let pre_fence_batches = (prune1.events_deleted - PRE_SEEDED_EVENTS) / 20;
    let surviving_batches = total_batches - pre_fence_batches;
    assert!(
        surviving_batches > 0,
        "at least one offline batch must land after pre-Phase-1 fence (total={total_batches}, pre_fence={pre_fence_batches})"
    );

    // Quiescent assertions on `zzz_target_flag`:
    //   - 100% conversion on `"control"` (6 users/batch), 0 phantom `"test"` exposures,
    //     exact `multiple_variant_exposures` (2 crossover users/batch), exact continuous mean 100.0!
    let target_conv = storage
        .compute_experiment_results(
            proj.id,
            exp_target_conv.id,
            &ExperimentResultsQuery::default(),
            now,
        )
        .unwrap();
    assert_eq!(
        target_conv.multiple_variant_exposures,
        surviving_batches * 2,
        "crossover count must be preserved intact after Phase 1"
    );
    if let ExperimentStatsPayload::Conversion(c) = target_conv.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        let test = c.variants.iter().find(|v| v.key == "test").unwrap();
        assert_eq!(
            (ctrl.exposures, ctrl.conversions),
            (surviving_batches * 6, surviving_batches * 6),
            "control variant must retain 100% conversion and all surviving offline users"
        );
        assert_eq!(
            (test.exposures, test.conversions),
            (0, 0),
            "test variant must have 0 phantom exposures"
        );
    } else {
        panic!("expected conversion payload");
    }

    for agg in [
        ExperimentContinuousAggregation::SumPerUser,
        ExperimentContinuousAggregation::AvgPerUser,
    ] {
        let cont = storage
            .compute_experiment_results(
                proj.id,
                exp_target_cont.id,
                &ExperimentResultsQuery {
                    aggregation: agg,
                    ..Default::default()
                },
                now,
            )
            .unwrap();
        if let ExperimentStatsPayload::Continuous(c) = cont.stats {
            let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
            assert_eq!(ctrl.count, surviving_batches * 6);
            assert_eq!(cont.total_exposures, surviving_batches * 6);
            assert!(
                (ctrl.mean - 100.0).abs() < 1e-9,
                "[{agg:?}] expected exact mean 100.0, got {}",
                ctrl.mean
            );
        } else {
            panic!("expected continuous payload");
        }
    }

    // Quiescent assertions on `same_ts_flag` (exact-timestamp tie collision):
    let same_ts_conv = storage
        .compute_experiment_results(
            proj.id,
            exp_same_ts_conv.id,
            &ExperimentResultsQuery::default(),
            now,
        )
        .unwrap();
    if let ExperimentStatsPayload::Conversion(c) = same_ts_conv.stats {
        let ctrl = c.variants.iter().find(|v| v.key == "control").unwrap();
        assert_eq!(
            (ctrl.exposures, ctrl.conversions),
            (surviving_batches * 2, surviving_batches * 2),
            "exact-timestamp-tie offline exposures must NOT be silently lost"
        );
    } else {
        panic!("expected conversion payload");
    }

    // Exact cross-DB 1-to-1 count parity at quiescence: `fee == ev_ff`!
    let (fee_total, ev_ff_total, ev_total, dedup_total): (i64, i64, i64, i64) = storage
        .with_reader(|conn| {
            let fee: i64 = conn.query_row(
                "SELECT COUNT(*) FROM flag_exposure_events WHERE project_id = ?1",
                [proj.id],
                |r| r.get(0),
            )?;
            let ev_ff: i64 = conn.query_row(
                "SELECT COUNT(*) FROM events_db.events e
                 JOIN event_names en ON en.id = e.event_name_id
                 WHERE e.project_id = ?1 AND en.name = '$feature_flag_called'",
                [proj.id],
                |r| r.get(0),
            )?;
            let ev: i64 =
                conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?;
            let dedup: i64 =
                conn.query_row("SELECT COUNT(*) FROM events_db.event_dedup", [], |r| {
                    r.get(0)
                })?;
            Ok((fee, ev_ff, ev, dedup))
        })
        .unwrap();
    assert_eq!(
        (fee_total, ev_ff_total, ev_total, dedup_total),
        (
            (surviving_batches * 12) as i64,
            (surviving_batches * 12) as i64,
            (surviving_batches * 20) as i64,
            (surviving_batches * 20) as i64,
        ),
        "exact fee == ev_ff cross-DB parity must hold at quiescence after prune #1"
    );

    // 2nd prune cleanly removes all surviving offline-reconnected expired rows to (0, 0, 0).
    let prune2 = storage.prune_expired_events(now, 5).unwrap();
    assert_eq!(prune2.events_deleted, surviving_batches * 20);
    assert_eq!(prune2.dedup_deleted, surviving_batches * 20);
    let (fee_after, ev_after, dedup_after): (i64, i64, i64) = storage
        .with_reader(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM flag_exposure_events", [], |r| {
                    r.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?,
                conn.query_row("SELECT COUNT(*) FROM events_db.event_dedup", [], |r| {
                    r.get(0)
                })?,
            ))
        })
        .unwrap();
    assert_eq!((fee_after, ev_after, dedup_after), (0, 0, 0));

    // Also verify `seed_precompressed_events_batch` obeys Phase 1 exposure protection identically!
    let ff_eid = storage
        .ensure_event_name(proj.id, "$feature_flag_called", seed_ts.timestamp_millis())
        .unwrap();
    let seed_persons = storage
        .seed_persons_batch(
            proj.id,
            &[SeedPersonRow {
                uuid: *Uuid::now_v7().as_bytes(),
                distinct_ids: vec!["seed_p1_user".to_owned()],
                is_identified: true,
                properties_json: "{}".to_owned(),
                created_at_ms: seed_ts.timestamp_millis(),
                updated_at_ms: seed_ts.timestamp_millis(),
            }],
        )
        .unwrap();
    let mut codec = PropsCodec::new().unwrap();
    let mut filler_props = PropertyMap::new();
    filler_props.insert("$feature_flag".into(), json!("aaa_filler_flag"));
    filler_props.insert("$feature_flag_response".into(), json!("control"));
    let filler_zstd = codec.compress_map(&filler_props).unwrap();
    let mut target_props = PropertyMap::new();
    target_props.insert("$feature_flag".into(), json!("zzz_target_flag"));
    target_props.insert("$feature_flag_response".into(), json!("control"));
    let target_zstd = codec.compress_map(&target_props).unwrap();

    // Pre-seed 500 filler + 10 target rows at `seed_ts`.
    let mut pre_rows: Vec<PrecompressedEventRow> = (0..500)
        .map(|i| PrecompressedEventRow {
            project_id: proj.id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: ff_eid,
            person_id: seed_persons[0],
            ts_ms: seed_ts.timestamp_millis() - i,
            seq: i,
            group_ids: [None; 5],
            props_zstd: filler_zstd.clone(),
            acquisition: None,
            is_new_person: false,
        })
        .collect();
    for i in 0..10 {
        pre_rows.push(PrecompressedEventRow {
            project_id: proj.id,
            uuid: *Uuid::now_v7().as_bytes(),
            event_name_id: ff_eid,
            person_id: seed_persons[0],
            ts_ms: seed_ts.timestamp_millis(),
            seq: i,
            group_ids: [None; 5],
            props_zstd: target_zstd.clone(),
            acquisition: None,
            is_new_person: false,
        });
    }
    assert_eq!(
        storage.seed_precompressed_events_batch(&pre_rows).unwrap(),
        510
    );

    let seed_barrier = Arc::new(Barrier::new(2));
    let seed_done = Arc::new(AtomicBool::new(false));
    let seeded_batches = Arc::new(AtomicU64::new(0));
    let seeder = {
        let s = storage.clone();
        let b = Arc::clone(&seed_barrier);
        let d = Arc::clone(&seed_done);
        let cnt = Arc::clone(&seeded_batches);
        let pid = proj.id;
        let person_id = seed_persons[0];
        let props = target_zstd;
        let old_ts = (now - Duration::hours(26)).timestamp_millis();
        std::thread::spawn(move || {
            b.wait();
            std::thread::sleep(std::time::Duration::from_millis(1));
            let mut n = 0u64;
            while !d.load(Ordering::Acquire) || n < 4 {
                let batch: Vec<PrecompressedEventRow> = (0..5)
                    .map(|j| PrecompressedEventRow {
                        project_id: pid,
                        uuid: *Uuid::now_v7().as_bytes(),
                        event_name_id: ff_eid,
                        person_id,
                        ts_ms: old_ts,
                        seq: (n * 5 + j) as i64,
                        group_ids: [None; 5],
                        props_zstd: props.clone(),
                        acquisition: None,
                        is_new_person: false,
                    })
                    .collect();
                assert_eq!(s.seed_precompressed_events_batch(&batch).unwrap(), 5);
                cnt.fetch_add(1, Ordering::Relaxed);
                n += 1;
                if n >= 20 {
                    break;
                }
            }
        })
    };

    seed_barrier.wait();
    let sp1 = storage.prune_expired_events(now, 5).unwrap();
    seed_done.store(true, Ordering::Release);
    seeder.join().unwrap();

    let (fee_seed_q, ev_seed_q): (i64, i64) = storage
        .with_reader(|conn| {
            Ok((
                conn.query_row("SELECT COUNT(*) FROM flag_exposure_events", [], |r| {
                    r.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM events_db.events", [], |r| r.get(0))?,
            ))
        })
        .unwrap();
    assert_eq!(
        fee_seed_q, ev_seed_q,
        "seed_precompressed_events_batch must preserve exact fee == ev cross-DB parity (sp1.events_deleted={})",
        sp1.events_deleted
    );
    let sp2 = storage.prune_expired_events(now, 5).unwrap();
    assert_eq!(sp2.events_deleted, ev_seed_q as u64);
}

#[test]
fn retention_extreme_i64_week_and_month_all_three_paths_parity() {
    let (_dir, storage, pid, now) = setup_storage_and_project();
    let ret_eid = storage
        .ensure_event_name(pid, "ret_extreme", now.timestamp_millis())
        .unwrap();
    let person_ids = storage
        .seed_persons_batch(
            pid,
            &[
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_2026_to_max".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
                SeedPersonRow {
                    uuid: *Uuid::now_v7().as_bytes(),
                    distinct_ids: vec!["u_min_to_1970".to_owned()],
                    is_identified: true,
                    properties_json: "{}".to_owned(),
                    created_at_ms: 0,
                    updated_at_ms: 0,
                },
            ],
        )
        .unwrap();

    let mut codec = PropsCodec::new().unwrap();
    let mut tagged = PropertyMap::new();
    tagged.insert("tag".into(), json!("extreme"));
    let tagged_zstd = codec.compress_map(&tagged).unwrap();

    let ts_2026_ms = DateTime::parse_from_rfc3339("2026-01-05T12:00:00Z")
        .unwrap()
        .timestamp_millis();
    let ts_1970_01_06_ms = DateTime::parse_from_rfc3339("1970-01-06T00:00:00Z")
        .unwrap()
        .timestamp_millis();

    let seed_rows: Vec<PrecompressedEventRow> = [
        (person_ids[0], ts_2026_ms),
        (person_ids[0], i64::MAX),
        (person_ids[1], i64::MIN + 1),
        (person_ids[1], ts_1970_01_06_ms),
    ]
    .into_iter()
    .enumerate()
    .map(|(i, (person_id, ts_ms))| PrecompressedEventRow {
        project_id: pid,
        uuid: *Uuid::now_v7().as_bytes(),
        event_name_id: ret_eid,
        person_id,
        ts_ms,
        seq: i as i64,
        group_ids: [None; 5],
        props_zstd: tagged_zstd.clone(),
        acquisition: None,
        is_new_person: false,
    })
    .collect();
    assert_eq!(
        storage.seed_precompressed_events_batch(&seed_rows).unwrap(),
        4
    );

    let event_filter = vec![AnalyticsPropertyFilter {
        key: "tag".to_owned(),
        value: Some(json!("extreme")),
        operator: PropertyOperator::Exact,
        scope: AnalyticsFilterScope::Event,
        negation: false,
        group_type_index: None,
    }];

    // 1. `2026-01-05 -> i64::MAX` Rolling retention for Day, Week, AND Month MUST return [1, 1, 1]
    //    across ALL 3 retention.rs paths:
    //      - Fast Path A (FirstTime, unfiltered)
    //      - Fast Path B (Recurring, unfiltered, narrow range)
    //      - General Fallback (event-filtered FirstTime & Recurring, AND >64-bucket wide Recurring)
    const DAY_MS: i64 = 86_400_000;
    for (interval, wide_lookback_ms) in [
        (TimeInterval::Day, 66 * DAY_MS),
        (TimeInterval::Week, 66 * 7 * DAY_MS),
        (TimeInterval::Month, 66 * 31 * DAY_MS),
    ] {
        let single_range = DateRange::new(ts_2026_ms, ts_2026_ms).unwrap();
        for (path_label, ret_type, range, filters) in [
            (
                "FastPathA_FirstTime",
                RetentionType::FirstTime,
                single_range,
                vec![],
            ),
            (
                "FastPathB_Recurring",
                RetentionType::Recurring,
                single_range,
                vec![],
            ),
            (
                "General_FirstTime_Filtered",
                RetentionType::FirstTime,
                single_range,
                event_filter.clone(),
            ),
            (
                "General_Recurring_Filtered",
                RetentionType::Recurring,
                single_range,
                event_filter.clone(),
            ),
            (
                "General_Recurring_WideUnfiltered",
                RetentionType::Recurring,
                DateRange::new(ts_2026_ms - wide_lookback_ms, ts_2026_ms).unwrap(),
                vec![],
            ),
        ] {
            let res = storage
                .query_retention(
                    pid,
                    &RetentionQuery {
                        target_event: "ret_extreme".to_owned(),
                        returning_event: Some("ret_extreme".to_owned()),
                        range,
                        period: interval,
                        periods_count: 3,
                        retention_type: ret_type,
                        window_type: RetentionWindowType::Rolling,
                        filters,
                    },
                    now,
                )
                .unwrap();
            let last = res.cohorts.last().expect("non-empty cohorts");
            assert_eq!(
                last.counts,
                vec![1, 1, 1],
                "[{interval:?} {path_label}] 2026->i64::MAX Rolling retention must equal [1, 1, 1], got {:?}",
                last.counts
            );
        }
    }

    // 2. `i64::MIN + 1 -> 1970-01-06` Fixed Week retention MUST return [1, 0, 0] (ZERO false
    //    positive from snapping `i64::MIN + 1` onto `1969-12-29`!) across ALL 3 paths.
    let min_range = DateRange::new(i64::MIN + 1, i64::MIN + 1).unwrap();
    for (path_label, ret_type, filters) in [
        ("FastPathA_FirstTime", RetentionType::FirstTime, vec![]),
        ("FastPathB_Recurring", RetentionType::Recurring, vec![]),
        (
            "General_FirstTime_Filtered",
            RetentionType::FirstTime,
            event_filter.clone(),
        ),
        (
            "General_Recurring_Filtered",
            RetentionType::Recurring,
            event_filter,
        ),
    ] {
        let fixed_week = storage
            .query_retention(
                pid,
                &RetentionQuery {
                    target_event: "ret_extreme".to_owned(),
                    returning_event: Some("ret_extreme".to_owned()),
                    range: min_range,
                    period: TimeInterval::Week,
                    periods_count: 3,
                    retention_type: ret_type,
                    window_type: RetentionWindowType::Fixed,
                    filters,
                },
                now,
            )
            .unwrap();
        assert_eq!(fixed_week.cohorts.len(), 1);
        assert_ne!(
            fixed_week.cohorts[0].date, "1969-12-29",
            "[{path_label}] i64::MIN+1 must NEVER fold onto 1969-12-29"
        );
        assert_eq!(
            fixed_week.cohorts[0].counts,
            vec![1, 0, 0],
            "[{path_label}] i64::MIN+1 -> 1970-01-06 Fixed Week MUST NOT false-positive"
        );
    }
}

#[test]
fn daily_person_bitmaps_exact_parity_across_ingest_merges_dirty_fallback_and_v3_backfill() {
    let (dir, storage, pid, now) = setup_storage_and_project();
    let today_epoch = now.timestamp_millis().div_euclid(86_400_000);
    let ts_day = |offset_days: i64| (today_epoch + offset_days) * 86_400_000 + 43_200_000;
    let mk_ev = |event: &str, distinct_id: &str, ts_ms: i64, props: PropertyMap| IngestEvent {
        uuid: Some(Uuid::now_v7()),
        event: event.to_owned(),
        distinct_id: distinct_id.to_owned(),
        timestamp: Some(DateTime::from_timestamp_millis(ts_ms).unwrap().to_rfc3339()),
        offset: None,
        sent_at: None,
        seq: None,
        properties: props,
        set: None,
        set_once: None,
    };

    // 1. Ingest events across 3 days (day -15, day -3, day 0) -> bitmaps clean (dirty == 0)
    let batch = IngestBatch {
        api_key: None,
        sent_at: None,
        batch: vec![
            mk_ev("pv", "anon_a", ts_day(-15), PropertyMap::new()),
            mk_ev("pv", "user_b", ts_day(-3), PropertyMap::new()),
            mk_ev("pv", "anon_a", ts_day(0), PropertyMap::new()),
            mk_ev("pv", "user_b", ts_day(0), PropertyMap::new()),
        ],
    };
    storage
        .ingest_batch(pid, &batch, now)
        .expect("initial ingest");

    let dirty_cnt: i64 = storage
        .with_reader(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM daily_person_bitmap_dirty", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    assert_eq!(dirty_cnt, 0, "clean ingest must leave 0 dirty bitmap days");

    let range_30d = DateRange::new(ts_day(-29), ts_day(0)).unwrap();
    let ov1 = storage
        .query_overview(
            pid,
            &OverviewQuery {
                range: range_30d,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!((ov1.dau, ov1.wau, ov1.mau), (2, 2, 2));

    // 2. Merge anon_a into user_b via $identify -> day 0 DAU MUST drop from 2 to 1 (no double-count)
    //    and day -15 must migrate cleanly onto user_b with 0 dirty days.
    let mut id_props = PropertyMap::new();
    id_props.insert("$anon_distinct_id".to_owned(), json!("anon_a"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_ev("$identify", "user_b", ts_day(0) + 1_000, id_props)],
            },
            now,
        )
        .unwrap();

    let dirty_after_merge: i64 = storage
        .with_reader(|conn| {
            Ok(
                conn.query_row("SELECT COUNT(*) FROM daily_person_bitmap_dirty", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    assert_eq!(dirty_after_merge, 0);

    let ov2 = storage
        .query_overview(
            pid,
            &OverviewQuery {
                range: range_30d,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!((ov2.dau, ov2.wau, ov2.mau), (1, 1, 1));
    assert_eq!(ov2.dau_series[29 - 15].count, 1);
    assert_eq!(ov2.dau_series[29 - 3].count, 1);
    assert_eq!(ov2.dau_series[29].count, 1);

    // 2b. Cross-chunk merge: advance sqlite_sequence so a new anon person gets id > 20_000 (chunk 1),
    //     emit a clean event on day -20 (only person in chunk 1 on day -20), then merge into user_b
    //     (chunk 0) -> chunk 1 row on day -20 MUST be deleted cleanly (no zombie all-zero chunk!).
    storage
        .with_core_writer(|conn| {
            conn.execute(
                "UPDATE sqlite_sequence SET seq = 20000 WHERE name = 'persons'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_ev("pv", "anon_chunk1", ts_day(-20), PropertyMap::new())],
            },
            now,
        )
        .unwrap();
    let chunk1_before: i64 = storage
        .with_reader(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM daily_person_bitmaps
                 WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = 1",
                rusqlite::params![pid, today_epoch - 20],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    assert_eq!(chunk1_before, 1);

    let mut id_props2 = PropertyMap::new();
    id_props2.insert("$anon_distinct_id".to_owned(), json!("anon_chunk1"));
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_ev("$identify", "user_b", ts_day(0) + 2_000, id_props2)],
            },
            now,
        )
        .unwrap();
    let (chunk1_after, chunk0_after, dirty_after_xchunk): (i64, i64, i64) = storage
        .with_reader(|conn| {
            let c1: i64 = conn.query_row(
                "SELECT COUNT(*) FROM daily_person_bitmaps
                 WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = 1",
                rusqlite::params![pid, today_epoch - 20],
                |r| r.get(0),
            )?;
            let c0: i64 = conn.query_row(
                "SELECT COUNT(*) FROM daily_person_bitmaps
                 WHERE project_id = ?1 AND day_epoch = ?2 AND chunk_id = 0",
                rusqlite::params![pid, today_epoch - 20],
                |r| r.get(0),
            )?;
            let d: i64 =
                conn.query_row("SELECT COUNT(*) FROM daily_person_bitmap_dirty", [], |r| {
                    r.get(0)
                })?;
            Ok((c1, c0, d))
        })
        .unwrap();
    assert_eq!(chunk1_after, 0, "empty secondary chunk must be deleted");
    assert_eq!(chunk0_after, 1, "primary chunk must receive migrated bit");
    assert_eq!(dirty_after_xchunk, 0);

    // 3. Raw SQL INSERT into daily_person_rollups on day -3 (including negative & cross-chunk IDs)
    //    MUST automatically mark day -3 dirty via trigger; subsequent ingest on day -3 MUST NOT
    //    clear that pre-existing dirty flag, and overview + trends MUST deduplicate cleanly across
    //    clean days (day -20, day -15, day 0) and dirty day (day -3)!
    storage
        .with_core_writer(|conn| {
            for extra_pid in [-7i64, 100_000i64] {
                conn.execute(
                    "INSERT OR IGNORE INTO daily_person_rollups (project_id, day_epoch, person_id)
                     VALUES (?1, ?2, ?3)",
                    rusqlite::params![pid, today_epoch - 3, extra_pid],
                )?;
            }
            Ok(())
        })
        .unwrap();

    // Subsequent normal ingest on already-dirty day -3 adds `user_c`
    storage
        .ingest_batch(
            pid,
            &IngestBatch {
                api_key: None,
                sent_at: None,
                batch: vec![mk_ev("pv", "user_c", ts_day(-3) + 500, PropertyMap::new())],
            },
            now,
        )
        .unwrap();

    let dirty_days: Vec<i64> = storage
        .with_reader(|conn| {
            let mut stmt = conn.prepare(
                "SELECT day_epoch FROM daily_person_bitmap_dirty WHERE project_id = ?1 ORDER BY day_epoch",
            )?;
            let rows = stmt
                .query_map([pid], |r| r.get(0))?
                .collect::<Result<Vec<i64>, _>>()?;
            Ok(rows)
        })
        .unwrap();
    assert_eq!(
        dirty_days,
        vec![today_epoch - 3],
        "ingest on an already-dirty day MUST preserve dirty flag until backfilled"
    );

    let ov3 = storage
        .query_overview(
            pid,
            &OverviewQuery {
                range: range_30d,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    // Active persons: day -20 = {user_b}; day -15 = {user_b}; day -3 = {user_b, -7, 100_000, user_c}; day 0 = {user_b}
    // -> DAU = 1, WAU = 4, MAU = 4
    assert_eq!((ov3.dau, ov3.wau, ov3.mau), (1, 4, 4));
    assert_eq!(ov3.dau_series[29 - 20].count, 1);
    assert_eq!(ov3.dau_series[29 - 15].count, 1);
    assert_eq!(ov3.dau_series[29 - 3].count, 4);
    assert_eq!(ov3.dau_series[29].count, 1);

    let tr3 = storage
        .query_trends(
            pid,
            &TrendsQuery {
                event: None,
                range: range_30d,
                interval: TimeInterval::Day,
                math: TrendsMath::UniqueUsers,
                math_property: None,
                math_group_type_index: None,
                breakdown: None,
                breakdown_type: Default::default(),
                breakdown_group_type_index: None,
                breakdown_limit: None,
                filters: vec![],
            },
            now,
        )
        .unwrap();
    assert_eq!(tr3.series[0].data[29 - 20], 1.0);
    assert_eq!(tr3.series[0].data[29 - 15], 1.0);
    assert_eq!(tr3.series[0].data[29 - 3], 4.0);
    assert_eq!(tr3.series[0].data[29], 1.0);

    // 4. Simulate pre-v3 DB reopen (delete schema_migrations version=3 and daily_person_bitmaps),
    //    reopen Storage, verify atomic v3 backfill restores 0 dirty days and bit-exact metrics + EQPs.
    storage
        .with_core_writer(|conn| {
            conn.execute("DELETE FROM schema_migrations WHERE version = 3", [])?;
            conn.execute("DELETE FROM daily_person_bitmaps", [])?;
            Ok(())
        })
        .unwrap();
    drop(storage);

    let reopened = Storage::open(StorageConfig::new(dir.path())).unwrap();
    let (v3_cnt, dirty_after_reopen, bm_rows): (i64, i64, i64) = reopened
        .with_reader(|conn| {
            let v3: i64 = conn.query_row(
                "SELECT COUNT(*) FROM schema_migrations WHERE version = 3",
                [],
                |r| r.get(0),
            )?;
            let dirty: i64 =
                conn.query_row("SELECT COUNT(*) FROM daily_person_bitmap_dirty", [], |r| {
                    r.get(0)
                })?;
            let bms: i64 =
                conn.query_row("SELECT COUNT(*) FROM daily_person_bitmaps", [], |r| {
                    r.get(0)
                })?;

            // Verify EXPLAIN QUERY PLAN on daily_person_bitmaps & daily_person_bitmap_dirty
            for sql in [
                "EXPLAIN QUERY PLAN SELECT day_epoch, chunk_id, bitmap FROM daily_person_bitmaps WHERE project_id = 1 AND day_epoch BETWEEN 1 AND 30",
                "EXPLAIN QUERY PLAN SELECT day_epoch FROM daily_person_bitmap_dirty WHERE project_id = 1 AND day_epoch BETWEEN 1 AND 30",
            ] {
                let mut st = conn.prepare(sql)?;
                let plan: Vec<String> = st
                    .query_map([], |r| r.get::<_, String>(3))?
                    .collect::<Result<Vec<_>, _>>()?;
                let joined = plan.join(" | ");
                assert!(
                    joined.contains("USING PRIMARY KEY")
                        && !joined.contains("SCAN ")
                        && !joined.contains("ANY(")
                        && !joined.contains("TEMP B-TREE"),
                    "unexpected EQP for `{sql}`: {joined}"
                );
            }
            Ok((v3, dirty, bms))
        })
        .unwrap();
    assert_eq!(v3_cnt, 1);
    assert_eq!(dirty_after_reopen, 0);
    assert!(
        bm_rows >= 5,
        "expected backfilled bitmap chunks incl. negative & cross-chunk IDs, got {bm_rows}"
    );

    let ov4 = reopened
        .query_overview(
            pid,
            &OverviewQuery {
                range: range_30d,
                top_events_limit: Some(10),
            },
        )
        .unwrap();
    assert_eq!(ov4, ov3);
}
