//! Deterministic PostHog-compatible 60-bit SHA-1 Feature Flag evaluator with full property
//! operators, ReDoS-bounded regex matching, B2B group bucketing, experience continuity
//! overrides, holdout groups, and cycle-safe flag dependencies.

use crate::identity::{populate_missing_initial_properties, populate_os_aliases};
use crate::models::{
    CohortId, FeatureFlag, FlagCondition, FlagValue, GroupTypeIndex, MultivariateVariant,
    PropertyFilter, PropertyFilterType, PropertyMap, PropertyOperator, MAX_GROUP_TYPES,
};
use crate::timestamp::parse_timestamp_str;
use chrono::{DateTime, Datelike, NaiveDate, TimeDelta, Timelike, Utc};
use fancy_regex::{Assertion, Expr, LookAround, RegexBuilder};
use regex_automata::{
    hybrid::dfa as hybrid_dfa,
    nfa::thompson::{self, WhichCaptures},
    util::{look::Look, primitives::StateID},
    Input, MatchErrorKind, MatchKind,
};
use regex_syntax::{
    ast::{self, parse::ParserBuilder as AstParserBuilder},
    hir::{
        translate::TranslatorBuilder, Capture, Class, ClassUnicode, Dot, Hir, HirKind,
        Look as HirLook, Repetition,
    },
};
use semver::{Version, VersionReq};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashSet};

/// 60-bit scaling denominator (`15` hex nibbles = `1_152_921_504_606_846_975`).
pub const LONG_SCALE: u64 = 0x0fff_ffff_ffff_ffff;
pub const MAX_REGEX_PATTERN_LEN: usize = 4_096;
pub const MAX_FANCY_PATTERN_LEN: usize = 512;
pub const MAX_REGEX_HAYSTACK_LEN: usize = 16_384;
pub const MAX_FANCY_HAYSTACK_LEN: usize = 1_024;
pub const MAX_REGEX_AST_DEPTH: usize = 64;
pub const MAX_LINEAR_AST_NODES: usize = 1_024;
pub const MAX_LINEAR_CHAR_CLASSES: usize = 64;
pub const MAX_LINEAR_CHAR_CLASS_BYTES: usize = 256;
pub const MAX_FANCY_CHAR_CLASSES: usize = 16;
pub const MAX_FANCY_CHAR_CLASS_BYTES: usize = 128;
pub const REGEX_SIZE_LIMIT_BYTES: usize = 64 * 1024;
pub const REGEX_DFA_SIZE_LIMIT_BYTES: usize = 256 * 1024;
pub const MAX_DFA_BYTE_STEPS: usize = 65_536;
pub const MAX_DFA_DETERMINIZE_WORK: usize = 48_000;
pub const MAX_NFA_RUNTIME_STEPS: usize = 120_000;
pub const MAX_REGEX_LOOKAROUNDS: usize = 2;
pub const REGEX_BACKTRACK_LIMIT: usize = 2_000;
pub const REGEX_FANCY_SIZE_LIMIT_BYTES: usize = 32 * 1024;
pub const REGEX_FANCY_DFA_SIZE_LIMIT_BYTES: usize = 64 * 1024;
pub const REGEX_MAX_PROG_SIZE: usize = 1_000;
pub const MAX_FANCY_AST_NODES: usize = 64;
pub const MAX_FANCY_REPEATS: usize = 8;
pub const MAX_FANCY_EXPANDED_COST: usize = 64;
pub const MAX_FANCY_REPEAT_BOUND: usize = 32;
pub const MAX_FANCY_WORK_BUDGET: usize = 750_000;
pub const MAX_FANCY_DELEGATE_NFA_STATES: usize = 1_024;
pub const MAX_FANCY_TOTAL_NFA_STATES: usize = 1_536;
pub const MAX_FANCY_TOTAL_NFA_BYTES: usize = 48 * 1024;
pub const MAX_FANCY_DELEGATE_COUNT: usize = 8;
const MAX_REGEX_ATOMIC_GROUPS: usize = 2;
const MAX_REGEX_BACKREFS: usize = 4;
const MAX_REGEX_FANCY_NODES: usize = 4;
const MAX_LOOKAROUND_REPEAT: usize = 64;
const CLASS_SEQ_MAX_SLOTS: usize = 16;
const MAX_PARSED_NESTED_BRACKETS: usize = 4;
const MAX_PARSED_CLASS_SET_OPS: usize = 4;
const MAX_LINEAR_PARSED_CLASS_ATOMS: usize = 16;
const MAX_FANCY_PARSED_CLASS_ATOMS: usize = 8;
const MAX_PARSED_CLASS_ITEMS: usize = 256;
const MAX_CASEI_RANGE_SPAN: u32 = 4_096;
const MAX_LINEAR_CASEI_UNICODE_CLASS_FOLDS: usize = 4;
const MAX_FANCY_CASEI_UNICODE_CLASS_FOLDS: usize = 2;
const MAX_LINEAR_CASEI_FOLD_SCALARS: usize = 40_000;
const MAX_FANCY_CASEI_FOLD_SCALARS: usize = 32_768;
const MAX_PARSED_CLASS_RANGES: usize = 2_400;
const MAX_RELATIVE_DATE_VALUE: i32 = 10_000;

/// Computes deterministic PostHog-compatible 60-bit SHA-1 hash in `[0.0, 1.0]`.
pub fn calculate_hash(prefix: &str, hashed_identifier: &str, salt: &str) -> f64 {
    let input = format!("{prefix}.{hashed_identifier}{salt}");
    let digest = Sha1::digest(input.as_bytes());
    let mut first8 = [0u8; 8];
    first8.copy_from_slice(&digest[..8]);
    let hash_val = u64::from_be_bytes(first8) >> 4;
    (hash_val as f64) / (LONG_SCALE as f64)
}

/// Computes flag rollout/variant hash for `(flag_key, hashed_identifier, salt)`.
pub fn flag_hash(flag_key: &str, hashed_identifier: &str, salt: &str) -> f64 {
    calculate_hash(flag_key, hashed_identifier, salt)
}

/// Computes holdout exclusion hash for `(hashed_identifier, salt)`.
pub fn holdout_hash(hashed_identifier: &str, salt: &str) -> f64 {
    calculate_hash("holdout", hashed_identifier, salt)
}

/// Evaluates whether an actor falls within `percentage` (`0.0..=100.0`), short-circuiting
/// at `<= 0.0` (always `false`) and `>= 100.0` (always `true`, never invoking `hash_fn`).
pub fn is_in_rollout(percentage: f64, hash_fn: impl FnOnce() -> f64) -> bool {
    if !percentage.is_finite() || percentage <= 0.0 {
        return false;
    }
    if percentage >= 100.0 {
        return true;
    }
    hash_fn() <= percentage / 100.0
}

/// Selects a multivariate variant given a deterministic `hash` in `[0.0, 1.0]`.
pub fn select_variant<'a>(hash: f64, variants: &'a [MultivariateVariant]) -> Option<&'a str> {
    if !hash.is_finite() || !(0.0..=1.0).contains(&hash) {
        return None;
    }
    let mut cumulative_pct = 0.0;
    let mut last_positive: Option<&'a str> = None;
    for variant in variants {
        if !variant.rollout_percentage.is_finite() || variant.rollout_percentage <= 0.0 {
            continue;
        }
        cumulative_pct += variant.rollout_percentage;
        last_positive = Some(variant.key.as_str());
        if hash < cumulative_pct / 100.0 {
            return Some(variant.key.as_str());
        }
    }
    if cumulative_pct >= 100.0 - 1e-12 && hash <= 1.0 {
        return last_positive;
    }
    None
}

/// Inputs required to evaluate feature flags for a single actor/request.
#[derive(Debug, Clone, Default)]
pub struct FlagEvalContext {
    pub distinct_id: String,
    pub person_properties: PropertyMap,
    pub group_keys: BTreeMap<GroupTypeIndex, String>,
    pub group_properties: BTreeMap<GroupTypeIndex, PropertyMap>,
    pub cohort_memberships: BTreeMap<CohortId, bool>,
    pub hash_key_overrides: BTreeMap<String, String>,
    pub now: DateTime<Utc>,
}

/// Diagnostic explanation for how a feature flag resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlagMatchReason {
    SuperConditionValue,
    HoldoutConditionValue,
    ConditionMatch,
    NoConditionMatch,
    OutOfRolloutBound,
    NoGroupType,
    FlagDisabled,
    CycleDetected,
    MissingDependency,
}

/// Evaluation outcome for a single feature flag.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlagEvaluationResult {
    pub value: FlagValue,
    pub matched: bool,
    pub variant: Option<String>,
    pub payload: Option<serde_json::Value>,
    pub reason: FlagMatchReason,
    pub condition_index: Option<usize>,
}

/// Aggregated result of evaluating a batch of feature flags.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatchFlagEvaluation {
    pub results: BTreeMap<String, FlagEvaluationResult>,
    pub errors_while_computing_flags: bool,
}

fn disabled_result(reason: FlagMatchReason) -> FlagEvaluationResult {
    FlagEvaluationResult {
        value: FlagValue::Bool(false),
        matched: false,
        variant: None,
        payload: None,
        reason,
        condition_index: None,
    }
}

fn lookup_payload(flag: &FeatureFlag, value: &FlagValue) -> Option<serde_json::Value> {
    match value {
        FlagValue::Variant(k) => flag.filters.payloads.get(k).cloned(),
        FlagValue::Bool(true) => flag.filters.payloads.get("true").cloned(),
        FlagValue::Bool(false) => None,
    }
}

fn effective_person_properties(raw: &PropertyMap) -> PropertyMap {
    let mut props = raw.clone();
    populate_os_aliases(&mut props);
    populate_missing_initial_properties(&mut props);
    props
}

/// Evaluates a single feature flag against `ctx`, resolving dependent flags from `all_flags`.
pub fn evaluate_flag(
    flag: &FeatureFlag,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
) -> FlagEvaluationResult {
    let effective_props = effective_person_properties(&ctx.person_properties);
    let mut visiting = HashSet::new();
    let mut memo = BTreeMap::new();
    let mut errors = false;
    evaluate_flag_inner(
        flag,
        all_flags,
        ctx,
        &effective_props,
        &mut visiting,
        &mut memo,
        &mut errors,
    )
}

/// Evaluates all flags (or the subset named in `only_evaluate_flags`) using shared memoization
/// and cycle detection across dependent flags.
pub fn evaluate_all_flags(
    flags: &[FeatureFlag],
    ctx: &FlagEvalContext,
    only_evaluate_flags: Option<&[String]>,
) -> BatchFlagEvaluation {
    let mut all_flags: BTreeMap<String, FeatureFlag> = BTreeMap::new();
    for f in flags {
        all_flags.insert(f.key.clone(), f.clone());
    }

    let effective_props = effective_person_properties(&ctx.person_properties);
    let mut visiting = HashSet::new();
    let mut memo = BTreeMap::new();
    let mut errors = false;

    let keys_to_eval: Vec<String> = match only_evaluate_flags {
        Some(requested) => requested
            .iter()
            .filter(|k| all_flags.contains_key(k.as_str()))
            .cloned()
            .collect(),
        None => all_flags.keys().cloned().collect(),
    };

    let mut results = BTreeMap::new();
    for key in keys_to_eval {
        if let Some(flag) = all_flags.get(&key) {
            let res = evaluate_flag_inner(
                flag,
                &all_flags,
                ctx,
                &effective_props,
                &mut visiting,
                &mut memo,
                &mut errors,
            );
            results.insert(key, res);
        }
    }

    BatchFlagEvaluation {
        results,
        errors_while_computing_flags: errors,
    }
}

fn resolve_actor_key<'a>(
    flag: &FeatureFlag,
    group_type_index: Option<GroupTypeIndex>,
    ctx: &'a FlagEvalContext,
) -> Result<&'a str, FlagMatchReason> {
    if let Some(gti) = group_type_index {
        if usize::from(gti) >= MAX_GROUP_TYPES {
            return Err(FlagMatchReason::NoGroupType);
        }
        return match ctx.group_keys.get(&gti) {
            Some(k) if !k.is_empty() => Ok(k.as_str()),
            _ => Err(FlagMatchReason::NoGroupType),
        };
    }

    if flag.ensure_experience_continuity {
        if let Some(override_key) = ctx.hash_key_overrides.get(&flag.key) {
            if !override_key.is_empty() {
                return Ok(override_key.as_str());
            }
        }
    }

    Ok(ctx.distinct_id.as_str())
}

#[allow(clippy::too_many_arguments)]
fn evaluate_flag_inner(
    flag: &FeatureFlag,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
    effective_person_props: &PropertyMap,
    visiting: &mut HashSet<String>,
    memo: &mut BTreeMap<String, FlagEvaluationResult>,
    errors: &mut bool,
) -> FlagEvaluationResult {
    if let Some(cached) = memo.get(&flag.key) {
        return cached.clone();
    }

    if !visiting.insert(flag.key.clone()) {
        *errors = true;
        return disabled_result(FlagMatchReason::CycleDetected);
    }

    let result = if !flag.active || flag.deleted {
        disabled_result(FlagMatchReason::FlagDisabled)
    } else {
        evaluate_active_flag(
            flag,
            all_flags,
            ctx,
            effective_person_props,
            visiting,
            memo,
            errors,
        )
    };

    visiting.remove(&flag.key);
    // Do not memoize a CycleDetected placeholder for an outer caller still unwinding;
    // memoize only stable completed evaluations.
    if result.reason != FlagMatchReason::CycleDetected {
        memo.insert(flag.key.clone(), result.clone());
    }
    result
}

#[allow(clippy::too_many_arguments)]
fn evaluate_active_flag(
    flag: &FeatureFlag,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
    effective_person_props: &PropertyMap,
    visiting: &mut HashSet<String>,
    memo: &mut BTreeMap<String, FlagEvaluationResult>,
    errors: &mut bool,
) -> FlagEvaluationResult {
    let mut last_failure_reason = FlagMatchReason::NoConditionMatch;

    // 1. Super conditions (evaluated before holdout & release conditions).
    for (idx, cond) in flag.filters.super_groups.iter().enumerate() {
        match evaluate_condition(
            flag,
            cond,
            idx,
            FlagMatchReason::SuperConditionValue,
            all_flags,
            ctx,
            effective_person_props,
            visiting,
            memo,
            errors,
        ) {
            Ok(Some(res)) => return res,
            Ok(None) => {}
            Err(FlagMatchReason::CycleDetected) => {
                return disabled_result(FlagMatchReason::CycleDetected);
            }
            Err(err_reason) => {
                last_failure_reason = err_reason;
            }
        }
    }

    // 2. Holdout check.
    if let Some(holdout) = &flag.filters.holdout {
        if let Ok(actor) = resolve_actor_key(flag, flag.filters.aggregation_group_type_index, ctx) {
            let pct = holdout.exclusion_percentage.clamp(0.0, 100.0);
            if is_in_rollout(pct, || holdout_hash(actor, "")) {
                let variant_key = format!("holdout-{}", holdout.id);
                let value = FlagValue::Variant(variant_key.clone());
                let payload = lookup_payload(flag, &value);
                return FlagEvaluationResult {
                    value,
                    matched: true,
                    variant: Some(variant_key),
                    payload,
                    reason: FlagMatchReason::HoldoutConditionValue,
                    condition_index: None,
                };
            }
        }
    }

    // 3. Release conditions — variant-override conditions first, preserving original indices.
    let mut ordered_indices: Vec<usize> = Vec::with_capacity(flag.filters.groups.len());
    for (idx, cond) in flag.filters.groups.iter().enumerate() {
        if cond.variant.is_some() {
            ordered_indices.push(idx);
        }
    }
    for (idx, cond) in flag.filters.groups.iter().enumerate() {
        if cond.variant.is_none() {
            ordered_indices.push(idx);
        }
    }

    for orig_idx in ordered_indices {
        let cond = &flag.filters.groups[orig_idx];
        let effective_gti = cond
            .aggregation_group_type_index
            .or(flag.filters.aggregation_group_type_index);

        let hashed_id = match resolve_actor_key(flag, effective_gti, ctx) {
            Ok(id) => id,
            Err(reason) => {
                last_failure_reason = reason;
                continue;
            }
        };

        let mut dep_error: Option<FlagMatchReason> = None;
        let mut all_props_match = true;
        for filter in &cond.properties {
            match evaluate_filter_in_context(
                filter,
                effective_gti,
                all_flags,
                ctx,
                effective_person_props,
                visiting,
                memo,
                errors,
            ) {
                Ok(true) => {}
                Ok(false) => {
                    all_props_match = false;
                    break;
                }
                Err(err_reason) => {
                    dep_error = Some(err_reason);
                    all_props_match = false;
                    break;
                }
            }
        }

        if let Some(err_reason) = dep_error {
            if err_reason == FlagMatchReason::CycleDetected {
                return disabled_result(FlagMatchReason::CycleDetected);
            }
            last_failure_reason = err_reason;
            continue;
        }

        if !all_props_match {
            continue;
        }

        let rollout_pct = cond.rollout_percentage.unwrap_or(100.0);
        if !is_in_rollout(rollout_pct, || flag_hash(&flag.key, hashed_id, "")) {
            last_failure_reason = FlagMatchReason::OutOfRolloutBound;
            continue;
        }

        let value = resolve_matched_value(flag, cond, hashed_id);
        let matched = value.is_enabled();
        let variant = value.as_variant().map(ToOwned::to_owned);
        let payload = lookup_payload(flag, &value);
        return FlagEvaluationResult {
            value,
            matched,
            variant,
            payload,
            reason: FlagMatchReason::ConditionMatch,
            condition_index: Some(orig_idx),
        };
    }

    disabled_result(last_failure_reason)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_condition(
    flag: &FeatureFlag,
    cond: &FlagCondition,
    orig_idx: usize,
    match_reason: FlagMatchReason,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
    effective_person_props: &PropertyMap,
    visiting: &mut HashSet<String>,
    memo: &mut BTreeMap<String, FlagEvaluationResult>,
    errors: &mut bool,
) -> Result<Option<FlagEvaluationResult>, FlagMatchReason> {
    let effective_gti = cond
        .aggregation_group_type_index
        .or(flag.filters.aggregation_group_type_index);
    let Ok(hashed_id) = resolve_actor_key(flag, effective_gti, ctx) else {
        return Ok(None);
    };

    for filter in &cond.properties {
        match evaluate_filter_in_context(
            filter,
            effective_gti,
            all_flags,
            ctx,
            effective_person_props,
            visiting,
            memo,
            errors,
        )? {
            true => {}
            false => return Ok(None),
        }
    }

    let rollout_pct = cond.rollout_percentage.unwrap_or(100.0);
    if !is_in_rollout(rollout_pct, || flag_hash(&flag.key, hashed_id, "")) {
        return Ok(None);
    }

    let value = resolve_matched_value(flag, cond, hashed_id);
    let matched = value.is_enabled();
    let variant = value.as_variant().map(ToOwned::to_owned);
    let payload = lookup_payload(flag, &value);
    Ok(Some(FlagEvaluationResult {
        value,
        matched,
        variant,
        payload,
        reason: match_reason,
        condition_index: Some(orig_idx),
    }))
}

fn resolve_matched_value(flag: &FeatureFlag, cond: &FlagCondition, hashed_id: &str) -> FlagValue {
    if let Some(override_variant) = &cond.variant {
        return FlagValue::Variant(override_variant.clone());
    }
    if let Some(mv) = &flag.filters.multivariate {
        if !mv.variants.is_empty() {
            let h = flag_hash(&flag.key, hashed_id, "variant");
            return match select_variant(h, &mv.variants) {
                Some(v) => FlagValue::Variant(v.to_owned()),
                None => FlagValue::Bool(false),
            };
        }
    }
    FlagValue::Bool(true)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_filter_in_context(
    filter: &PropertyFilter,
    effective_gti: Option<GroupTypeIndex>,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
    effective_person_props: &PropertyMap,
    visiting: &mut HashSet<String>,
    memo: &mut BTreeMap<String, FlagEvaluationResult>,
    errors: &mut bool,
) -> Result<bool, FlagMatchReason> {
    let raw_match = if filter.filter_type == PropertyFilterType::Cohort
        || filter.operator == PropertyOperator::Cohort
    {
        evaluate_cohort_filter(filter, &ctx.cohort_memberships)
    } else if filter.filter_type == PropertyFilterType::Flag
        || filter.operator == PropertyOperator::FlagEvaluatesTo
    {
        // Short-circuit BEFORE `filter.negation` so `CycleDetected` / `MissingDependency`
        // can NEVER be inverted into `true`.
        evaluate_flag_dependency_filter(
            filter,
            all_flags,
            ctx,
            effective_person_props,
            visiting,
            memo,
            errors,
        )?
    } else if filter.filter_type == PropertyFilterType::Group {
        let gti = filter.group_type_index.or(effective_gti);
        let empty = PropertyMap::new();
        let props = gti
            .and_then(|idx| ctx.group_properties.get(&idx))
            .unwrap_or(&empty);
        match_property_filter_raw(filter, props, ctx.now)
    } else {
        match_property_filter_raw(filter, effective_person_props, ctx.now)
    };

    Ok(if filter.negation {
        !raw_match
    } else {
        raw_match
    })
}

fn evaluate_cohort_filter(
    filter: &PropertyFilter,
    cohort_memberships: &BTreeMap<CohortId, bool>,
) -> bool {
    let cohort_id = filter
        .value
        .as_ref()
        .and_then(value_to_i64)
        .or_else(|| filter.key.parse::<i64>().ok());

    let Some(id) = cohort_id else {
        return false;
    };
    let member = cohort_memberships.get(&id).copied().unwrap_or(false);
    match filter.operator {
        PropertyOperator::NotIn | PropertyOperator::IsNot => !member,
        _ => member,
    }
}

#[allow(clippy::too_many_arguments)]
fn evaluate_flag_dependency_filter(
    filter: &PropertyFilter,
    all_flags: &BTreeMap<String, FeatureFlag>,
    ctx: &FlagEvalContext,
    effective_person_props: &PropertyMap,
    visiting: &mut HashSet<String>,
    memo: &mut BTreeMap<String, FlagEvaluationResult>,
    errors: &mut bool,
) -> Result<bool, FlagMatchReason> {
    let Some(dep_flag) = all_flags.get(&filter.key) else {
        *errors = true;
        return Err(FlagMatchReason::MissingDependency);
    };

    let dep_res = evaluate_flag_inner(
        dep_flag,
        all_flags,
        ctx,
        effective_person_props,
        visiting,
        memo,
        errors,
    );
    if dep_res.reason == FlagMatchReason::CycleDetected {
        return Err(FlagMatchReason::CycleDetected);
    }

    let matches_target = match &filter.value {
        Some(serde_json::Value::Bool(true)) => dep_res.value.is_enabled(),
        Some(serde_json::Value::Bool(false)) => !dep_res.value.is_enabled(),
        Some(serde_json::Value::String(s)) => match &dep_res.value {
            FlagValue::Variant(v) => v == s,
            FlagValue::Bool(true) => s.eq_ignore_ascii_case("true"),
            FlagValue::Bool(false) => s.eq_ignore_ascii_case("false"),
        },
        None => dep_res.value.is_enabled(),
        _ => false,
    };

    Ok(match filter.operator {
        PropertyOperator::IsNot | PropertyOperator::NotIn => !matches_target,
        _ => matches_target,
    })
}

/// Evaluates a single [`PropertyFilter`] against `properties` at timestamp `now`,
/// including `filter.negation`.
pub fn match_property_filter(
    filter: &PropertyFilter,
    properties: &PropertyMap,
    now: DateTime<Utc>,
) -> bool {
    let raw = match_property_filter_raw(filter, properties, now);
    if filter.negation {
        !raw
    } else {
        raw
    }
}

fn match_property_filter_raw(
    filter: &PropertyFilter,
    properties: &PropertyMap,
    now: DateTime<Utc>,
) -> bool {
    let prop = properties.get(&filter.key);
    let is_present = matches!(prop, Some(v) if !v.is_null());

    match filter.operator {
        PropertyOperator::IsSet => is_present,
        PropertyOperator::IsNotSet => !is_present,

        PropertyOperator::Exact | PropertyOperator::In => {
            let (Some(actual), Some(expected)) = (prop.filter(|v| !v.is_null()), &filter.value)
            else {
                return false;
            };
            match_exact(actual, expected)
        }
        PropertyOperator::IsNot | PropertyOperator::NotIn => {
            let (Some(actual), Some(expected)) = (prop.filter(|v| !v.is_null()), &filter.value)
            else {
                return true;
            };
            !match_exact(actual, expected)
        }

        PropertyOperator::Icontains => {
            match_string_op(prop, &filter.value, |a, b| a.contains(b), false)
        }
        PropertyOperator::NotIcontains => {
            !match_string_op(prop, &filter.value, |a, b| a.contains(b), false)
        }
        PropertyOperator::StartsWith => {
            match_string_op(prop, &filter.value, |a, b| a.starts_with(b), false)
        }
        PropertyOperator::NotStartsWith => {
            !match_string_op(prop, &filter.value, |a, b| a.starts_with(b), false)
        }
        PropertyOperator::EndsWith => {
            match_string_op(prop, &filter.value, |a, b| a.ends_with(b), false)
        }
        PropertyOperator::NotEndsWith => {
            !match_string_op(prop, &filter.value, |a, b| a.ends_with(b), false)
        }

        PropertyOperator::Regex => match_regex(prop, &filter.value, false),
        PropertyOperator::NotRegex => match_regex(prop, &filter.value, true),

        PropertyOperator::Gt => compare_numeric(prop, &filter.value, |a, b| a > b),
        PropertyOperator::Gte => compare_numeric(prop, &filter.value, |a, b| a >= b),
        PropertyOperator::Lt => compare_numeric(prop, &filter.value, |a, b| a < b),
        PropertyOperator::Lte => compare_numeric(prop, &filter.value, |a, b| a <= b),
        PropertyOperator::Between => match_between(prop, &filter.value, false),
        PropertyOperator::NotBetween => match_between(prop, &filter.value, true),

        PropertyOperator::SemverEq => match_semver(prop, &filter.value, SemverOp::Eq),
        PropertyOperator::SemverNeq => match_semver(prop, &filter.value, SemverOp::Neq),
        PropertyOperator::SemverGt => match_semver(prop, &filter.value, SemverOp::Gt),
        PropertyOperator::SemverGte => match_semver(prop, &filter.value, SemverOp::Gte),
        PropertyOperator::SemverLt => match_semver(prop, &filter.value, SemverOp::Lt),
        PropertyOperator::SemverLte => match_semver(prop, &filter.value, SemverOp::Lte),
        PropertyOperator::SemverTilde => match_semver(prop, &filter.value, SemverOp::Tilde),
        PropertyOperator::SemverCaret => match_semver(prop, &filter.value, SemverOp::Caret),
        PropertyOperator::SemverWildcard => match_semver(prop, &filter.value, SemverOp::Wildcard),

        PropertyOperator::IsDateExact => match_date(prop, &filter.value, now, DateOp::Exact),
        PropertyOperator::IsDateBefore => match_date(prop, &filter.value, now, DateOp::Before),
        PropertyOperator::IsDateAfter => match_date(prop, &filter.value, now, DateOp::After),

        PropertyOperator::Cohort | PropertyOperator::FlagEvaluatesTo => false,
    }
}

fn value_to_string_repr(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn value_to_f64(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

fn value_to_i64(v: &serde_json::Value) -> Option<i64> {
    match v {
        serde_json::Value::Number(n) => n.as_i64(),
        serde_json::Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn json_numbers_equal(a: &serde_json::Number, b: &serde_json::Number) -> bool {
    if let (Some(ai), Some(bi)) = (a.as_i64(), b.as_i64()) {
        return ai == bi;
    }
    if let (Some(au), Some(bu)) = (a.as_u64(), b.as_u64()) {
        return au == bu;
    }
    if (a.is_i64() && b.is_u64()) || (a.is_u64() && b.is_i64()) {
        return false;
    }
    if let (Some(ai), Some(bf)) = (a.as_i64(), b.as_f64()) {
        return bf.is_finite()
            && bf.fract() == 0.0
            && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&bf)
            && (bf as i64) == ai;
    }
    if let (Some(af), Some(bi)) = (a.as_f64(), b.as_i64()) {
        return af.is_finite()
            && af.fract() == 0.0
            && (-9_223_372_036_854_775_808.0..9_223_372_036_854_775_808.0).contains(&af)
            && (af as i64) == bi;
    }
    if let (Some(au), Some(bf)) = (a.as_u64(), b.as_f64()) {
        return bf.is_finite()
            && bf.fract() == 0.0
            && (0.0..18_446_744_073_709_551_616.0).contains(&bf)
            && (bf as u64) == au;
    }
    if let (Some(af), Some(bu)) = (a.as_f64(), b.as_u64()) {
        return af.is_finite()
            && af.fract() == 0.0
            && (0.0..18_446_744_073_709_551_616.0).contains(&af)
            && (af as u64) == bu;
    }
    if let (Some(af), Some(bf)) = (a.as_f64(), b.as_f64()) {
        return af.is_finite() && bf.is_finite() && af == bf;
    }
    false
}

fn match_scalar_exact(actual: &serde_json::Value, expected: &serde_json::Value) -> bool {
    if let (serde_json::Value::Number(a), serde_json::Value::Number(b)) = (actual, expected) {
        return json_numbers_equal(a, b);
    }
    if let (Some(a_str), Some(b_str)) =
        (value_to_string_repr(actual), value_to_string_repr(expected))
    {
        return a_str.to_lowercase() == b_str.to_lowercase();
    }
    actual == expected
}

fn match_exact(actual: &serde_json::Value, expected: &serde_json::Value) -> bool {
    match expected {
        serde_json::Value::Array(items) => {
            items.iter().any(|item| match_scalar_exact(actual, item))
        }
        _ => match_scalar_exact(actual, expected),
    }
}

fn match_string_op(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    pred: impl Fn(&str, &str) -> bool,
    missing_default: bool,
) -> bool {
    let Some(actual) = prop.filter(|v| !v.is_null()).and_then(value_to_string_repr) else {
        return missing_default;
    };
    let Some(exp_val) = expected else {
        return false;
    };
    let actual_lower = actual.to_lowercase();
    match exp_val {
        serde_json::Value::Array(items) => items.iter().any(|it| {
            value_to_string_repr(it).is_some_and(|s| pred(&actual_lower, &s.to_lowercase()))
        }),
        _ => value_to_string_repr(exp_val).is_some_and(|s| pred(&actual_lower, &s.to_lowercase())),
    }
}

#[derive(Default)]
struct RegexAstStats {
    uses_fancy: bool,
    disallowed: bool,
    total_ast_nodes: usize,
    char_class_count: usize,
    char_class_bytes: usize,
    total_repeats: usize,
    has_nested_repeat: bool,
    max_repeat_bound: usize,
    expanded_cost: usize,
    lookaround_count: usize,
    atomic_group_count: usize,
    backref_count: usize,
    fancy_node_count: usize,
    lookaround_repeat_sum: usize,
}

#[derive(Clone, Copy)]
struct RegexAstContext {
    depth: usize,
    in_repeat: bool,
    in_lookaround: bool,
    in_atomic: bool,
    repeat_factor: usize,
}

fn walk_regex_ast(expr: &Expr, ctx: RegexAstContext, stats: &mut RegexAstStats) -> usize {
    stats.total_ast_nodes = stats.total_ast_nodes.saturating_add(1);
    if stats.disallowed
        || ctx.depth > MAX_REGEX_AST_DEPTH
        || stats.total_ast_nodes > MAX_LINEAR_AST_NODES
    {
        stats.disallowed = true;
        return 0;
    }
    let next_depth = ctx.depth + 1;

    match expr {
        Expr::Empty | Expr::Any { .. } => 1,
        Expr::Delegate { inner, .. } => {
            stats.char_class_count = stats.char_class_count.saturating_add(1);
            stats.char_class_bytes = stats.char_class_bytes.saturating_add(inner.len());
            1
        }
        Expr::Literal { val, .. } => {
            if ctx.in_repeat {
                val.chars().count().max(1)
            } else {
                1
            }
        }
        Expr::Assertion(assertion) => match assertion {
            Assertion::StartText
            | Assertion::EndText
            | Assertion::StartLine { .. }
            | Assertion::EndLine { .. }
            | Assertion::LeftWordBoundary
            | Assertion::RightWordBoundary
            | Assertion::WordBoundary
            | Assertion::NotWordBoundary => 1,
            Assertion::EndTextIgnoreTrailingNewlines { .. }
            | Assertion::StartLineOniguruma { .. }
            | Assertion::LeftWordHalfBoundary
            | Assertion::RightWordHalfBoundary => {
                stats.uses_fancy = true;
                stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
                if ctx.in_repeat {
                    stats.disallowed = true;
                    return 0;
                }
                1
            }
        },
        Expr::GeneralNewline { .. }
        | Expr::LiteralBytes { .. }
        | Expr::KeepOut
        | Expr::ContinueFromPreviousMatchEnd => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            if ctx.in_repeat {
                stats.disallowed = true;
                return 0;
            }
            1
        }
        Expr::BackrefExistsCondition { .. } => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            if ctx.in_repeat {
                stats.disallowed = true;
                return 0;
            }
            1
        }
        Expr::Concat(children) | Expr::Alt(children) => {
            let child_ctx = RegexAstContext {
                depth: next_depth,
                ..ctx
            };
            let mut sum = 0usize;
            for child in children {
                let child_cost = walk_regex_ast(child, child_ctx, stats);
                if stats.disallowed {
                    return 0;
                }
                sum = sum.saturating_add(child_cost);
            }
            sum.max(1)
        }
        Expr::Group(child) => walk_regex_ast(
            child,
            RegexAstContext {
                depth: next_depth,
                ..ctx
            },
            stats,
        ),
        Expr::Repeat { child, lo, hi, .. } => {
            stats.total_repeats = stats.total_repeats.saturating_add(1);
            if ctx.in_repeat {
                stats.has_nested_repeat = true;
            }
            let single_bound = if *hi != usize::MAX { *hi } else { *lo };
            stats.max_repeat_bound = stats.max_repeat_bound.max(single_bound);

            let mut child_ctx = RegexAstContext {
                depth: next_depth,
                in_repeat: true,
                ..ctx
            };
            if ctx.in_lookaround || ctx.in_atomic {
                if *hi == usize::MAX {
                    stats.disallowed = true;
                    return 0;
                }
                let next_factor = ctx.repeat_factor.saturating_mul((*hi).max(1));
                stats.lookaround_repeat_sum =
                    stats.lookaround_repeat_sum.saturating_add(next_factor);
                if next_factor > MAX_LOOKAROUND_REPEAT
                    || stats.lookaround_repeat_sum > MAX_LOOKAROUND_REPEAT
                {
                    stats.disallowed = true;
                    return 0;
                }
                child_ctx.repeat_factor = next_factor;
            }
            let child_cost = walk_regex_ast(child, child_ctx, stats);
            if stats.disallowed {
                return 0;
            }
            if *hi != usize::MAX {
                child_cost.saturating_mul((*hi).max(1))
            } else {
                child_cost.saturating_mul((*lo).max(1)).saturating_add(2)
            }
        }
        Expr::LookAround(child, _) => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            stats.lookaround_count = stats.lookaround_count.saturating_add(1);
            if ctx.in_lookaround
                || ctx.in_atomic
                || ctx.in_repeat
                || stats.lookaround_count > MAX_REGEX_LOOKAROUNDS
            {
                stats.disallowed = true;
                return 0;
            }
            walk_regex_ast(
                child,
                RegexAstContext {
                    depth: next_depth,
                    in_lookaround: true,
                    repeat_factor: 1,
                    ..ctx
                },
                stats,
            )
            .max(1)
        }
        Expr::AtomicGroup(child) => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            stats.atomic_group_count = stats.atomic_group_count.saturating_add(1);
            if ctx.in_lookaround
                || ctx.in_atomic
                || ctx.in_repeat
                || stats.atomic_group_count > MAX_REGEX_ATOMIC_GROUPS
            {
                stats.disallowed = true;
                return 0;
            }
            walk_regex_ast(
                child,
                RegexAstContext {
                    depth: next_depth,
                    in_atomic: true,
                    repeat_factor: 1,
                    ..ctx
                },
                stats,
            )
            .max(1)
        }
        Expr::Backref { .. } => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            stats.backref_count = stats.backref_count.saturating_add(1);
            if ctx.in_lookaround || ctx.in_repeat || stats.backref_count > MAX_REGEX_BACKREFS {
                stats.disallowed = true;
                return 0;
            }
            1
        }
        Expr::Conditional {
            condition,
            true_branch,
            false_branch,
        } => {
            stats.uses_fancy = true;
            stats.fancy_node_count = stats.fancy_node_count.saturating_add(1);
            if ctx.in_lookaround || ctx.in_atomic || ctx.in_repeat {
                stats.disallowed = true;
                return 0;
            }
            let cond_ctx = if matches!(
                condition.as_ref(),
                Expr::BackrefExistsCondition { .. } | Expr::LookAround(_, _)
            ) {
                RegexAstContext {
                    depth: next_depth,
                    ..ctx
                }
            } else {
                stats.lookaround_count = stats.lookaround_count.saturating_add(1);
                if stats.lookaround_count > MAX_REGEX_LOOKAROUNDS {
                    stats.disallowed = true;
                    return 0;
                }
                RegexAstContext {
                    depth: next_depth,
                    in_lookaround: true,
                    repeat_factor: 1,
                    ..ctx
                }
            };
            let branch_ctx = RegexAstContext {
                depth: next_depth,
                ..ctx
            };
            let c1 = walk_regex_ast(condition, cond_ctx, stats);
            let c2 = walk_regex_ast(true_branch, branch_ctx, stats);
            let c3 = walk_regex_ast(false_branch, branch_ctx, stats);
            c1.saturating_add(c2).saturating_add(c3).max(1)
        }
        Expr::SubroutineCall(_)
        | Expr::DefineGroup { .. }
        | Expr::Absent(_)
        | Expr::BackrefWithRelativeRecursionLevel { .. }
        | Expr::BacktrackingControlVerb(_)
        | Expr::AstNode(_, _) => {
            stats.uses_fancy = true;
            stats.disallowed = true;
            0
        }
    }
}

fn inspect_regex_ast(expr: &Expr) -> RegexAstStats {
    let mut stats = RegexAstStats::default();
    let expanded_cost = walk_regex_ast(
        expr,
        RegexAstContext {
            depth: 0,
            in_repeat: false,
            in_lookaround: false,
            in_atomic: false,
            repeat_factor: 1,
        },
        &mut stats,
    );
    stats.expanded_cost = expanded_cost;
    if !stats.uses_fancy {
        if stats.char_class_count > MAX_LINEAR_CHAR_CLASSES
            || stats.char_class_bytes > MAX_LINEAR_CHAR_CLASS_BYTES
        {
            stats.disallowed = true;
        }
    } else if stats.total_ast_nodes > MAX_FANCY_AST_NODES
        || stats.char_class_count > MAX_FANCY_CHAR_CLASSES
        || stats.char_class_bytes > MAX_FANCY_CHAR_CLASS_BYTES
        || stats.total_repeats > MAX_FANCY_REPEATS
        || stats.has_nested_repeat
        || stats.max_repeat_bound > MAX_FANCY_REPEAT_BOUND
        || stats.expanded_cost > MAX_FANCY_EXPANDED_COST
        || stats.fancy_node_count > MAX_REGEX_FANCY_NODES
    {
        stats.disallowed = true;
    }
    stats
}

/// Computes exact worst-case per-byte transition work of a compiled Thompson NFA.
/// Accounts for `State::Sparse` linear scans and `State::Union` / `State::BinaryUnion` fan-out.
fn nfa_transition_cost(nfa: &thompson::NFA) -> usize {
    nfa.states()
        .iter()
        .fold(0usize, |acc, st| {
            let weight = match st {
                thompson::State::Sparse(sp) => sp.transitions.len().max(1),
                thompson::State::Union { alternates } => alternates.len().max(1),
                thompson::State::BinaryUnion { .. } => 2,
                thompson::State::ByteRange { .. }
                | thompson::State::Dense(_)
                | thompson::State::Look { .. }
                | thompson::State::Capture { .. }
                | thompson::State::Fail
                | thompson::State::Match { .. } => 1,
            };
            acc.saturating_add(weight)
        })
        .max(1)
}

fn count_hir_class_ranges(hir: &Hir) -> usize {
    match hir.kind() {
        HirKind::Class(Class::Unicode(cu)) => cu.ranges().len(),
        HirKind::Class(Class::Bytes(cb)) => cb.ranges().len(),
        HirKind::Concat(subs) | HirKind::Alternation(subs) => subs.iter().fold(0usize, |acc, s| {
            acc.saturating_add(count_hir_class_ranges(s))
        }),
        HirKind::Capture(cap) => count_hir_class_ranges(&cap.sub),
        HirKind::Repetition(rep) => count_hir_class_ranges(&rep.sub),
        HirKind::Empty | HirKind::Literal(_) | HirKind::Look(_) => 0,
    }
}

fn apply_ast_flags(flags: &ast::Flags, casei: &mut bool, unicode: &mut bool) {
    if let Some(ci) = flags.flag_state(ast::Flag::CaseInsensitive) {
        *casei = ci;
    }
    if let Some(u) = flags.flag_state(ast::Flag::Unicode) {
        *unicode = u;
    }
}

fn normalize_unicode_prop_name(raw: &str) -> String {
    raw.chars()
        .filter(|c| !matches!(c, '_' | '-' | ' '))
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn is_full_plane_unicode_property(cu: &ast::ClassUnicode) -> bool {
    match &cu.kind {
        ast::ClassUnicodeKind::OneLetter(c) => matches!(c.to_ascii_lowercase(), 'c'),
        ast::ClassUnicodeKind::Named(name) => {
            let norm = normalize_unicode_prop_name(name);
            matches!(
                norm.as_str(),
                "any"
                    | "assigned"
                    | "all"
                    | "c"
                    | "other"
                    | "cn"
                    | "unassigned"
                    | "co"
                    | "privateuse"
                    | "unknown"
                    | "zzzz"
                    | "print"
                    | "graph"
            )
        }
        ast::ClassUnicodeKind::NamedValue { name, value, .. } => {
            let norm_name = normalize_unicode_prop_name(name);
            let norm_val = normalize_unicode_prop_name(value);
            norm_name == "age"
                || matches!(
                    norm_val.as_str(),
                    "any"
                        | "assigned"
                        | "all"
                        | "c"
                        | "other"
                        | "cn"
                        | "unassigned"
                        | "co"
                        | "privateuse"
                        | "unknown"
                        | "zzzz"
                        | "xx"
                )
        }
    }
}

#[inline]
fn estimate_scalar_range_fold_cost(start: char, end: char) -> usize {
    let s = u32::from(start);
    let e = u32::from(end);
    if s > e {
        return 0;
    }
    // Ranges strictly outside `CASE_FOLDING_SIMPLE` (`U+0041..=U+1E943`) or strictly inside
    // its four large fold-free gaps (CJK, Hangul, Cuneiform, Tangut) are skipped in O(log n)
    // by `SimpleCaseFolder::overlaps()` with zero scalar iterations.
    let fold_free = e < 0x0041
        || s > 0x1E943
        || (s > 0x2D2D && e < 0xA640)
        || (s > 0xABBF && e < 0xFB05)
        || (s > 0x118DF && e < 0x16E40)
        || (s > 0x16E7F && e < 0x1E900);
    if fold_free {
        0
    } else {
        (e - s + 1) as usize
    }
}

fn estimate_unicode_class_ranges_fold_scalars(cls: &ClassUnicode) -> usize {
    cls.ranges().iter().fold(0usize, |acc, r| {
        acc.saturating_add(estimate_scalar_range_fold_cost(r.start(), r.end()))
    })
}

fn estimate_unicode_class_fold_scalars(fragment: &str, cu: &ast::ClassUnicode) -> Option<usize> {
    let probe_ast = ast::Ast::class_unicode(ast::ClassUnicode {
        span: cu.span,
        negated: false,
        kind: cu.kind.clone(),
    });
    let hir = TranslatorBuilder::new()
        .utf8(true)
        .unicode(true)
        .case_insensitive(false)
        .build()
        .translate(fragment, &probe_ast)
        .ok()?;
    let HirKind::Class(Class::Unicode(cls)) = hir.kind() else {
        return None;
    };
    Some(estimate_unicode_class_ranges_fold_scalars(cls))
}

fn estimate_perl_class_fold_scalars(fragment: &str, cp: &ast::ClassPerl) -> Option<usize> {
    let probe_ast = ast::Ast::class_perl(ast::ClassPerl {
        span: cp.span,
        kind: cp.kind.clone(),
        negated: false,
    });
    let hir = TranslatorBuilder::new()
        .utf8(true)
        .unicode(true)
        .case_insensitive(false)
        .build()
        .translate(fragment, &probe_ast)
        .ok()?;
    let HirKind::Class(Class::Unicode(cls)) = hir.kind() else {
        return None;
    };
    Some(estimate_unicode_class_ranges_fold_scalars(cls))
}

fn estimate_bracketed_class_fold_scalars(
    fragment: &str,
    cb: &ast::ClassBracketed,
) -> Option<usize> {
    let probe_ast = ast::Ast::class_bracketed(ast::ClassBracketed {
        span: cb.span,
        negated: false,
        kind: cb.kind.clone(),
    });
    let hir = TranslatorBuilder::new()
        .utf8(true)
        .unicode(true)
        .case_insensitive(false)
        .build()
        .translate(fragment, &probe_ast)
        .ok()?;
    match hir.kind() {
        HirKind::Class(Class::Unicode(cls)) => {
            Some(estimate_unicode_class_ranges_fold_scalars(cls))
        }
        HirKind::Literal(_) | HirKind::Empty => Some(0),
        _ => None,
    }
}

#[derive(Clone, Copy, Default)]
struct FragmentCost {
    nested_brackets: usize,
    class_set_ops: usize,
    class_atoms: usize,
    class_items: usize,
    casei_unicode_folds: usize,
    casei_fold_scalars: usize,
    class_ranges: usize,
}

#[derive(Default)]
struct BracketSummary {
    has_non_ascii_or_unicode_class: bool,
    fold_scalars: usize,
}

#[derive(Clone, Copy)]
struct AstValidateScope<'a> {
    fragment: &'a str,
    casei: bool,
    unicode: bool,
}

impl AstValidateScope<'_> {
    #[inline]
    fn casei_unicode(self) -> bool {
        self.casei && self.unicode
    }
}

struct HirTranslateCtx {
    is_fancy: bool,
    next_group: u32,
    casei_scalar_mult: usize,
    cost: FragmentCost,
    fragments: BTreeMap<String, Option<(Hir, FragmentCost)>>,
}

impl HirTranslateCtx {
    fn new_linear() -> Self {
        Self {
            is_fancy: false,
            next_group: 1,
            casei_scalar_mult: 1,
            cost: FragmentCost::default(),
            fragments: BTreeMap::new(),
        }
    }

    fn new_fancy() -> Self {
        Self {
            is_fancy: true,
            next_group: 1,
            casei_scalar_mult: 1,
            cost: FragmentCost::default(),
            fragments: BTreeMap::new(),
        }
    }

    fn max_class_atoms(&self) -> usize {
        if self.is_fancy {
            MAX_FANCY_PARSED_CLASS_ATOMS
        } else {
            MAX_LINEAR_PARSED_CLASS_ATOMS
        }
    }

    fn max_casei_unicode_folds(&self) -> usize {
        if self.is_fancy {
            MAX_FANCY_CASEI_UNICODE_CLASS_FOLDS
        } else {
            MAX_LINEAR_CASEI_UNICODE_CLASS_FOLDS
        }
    }

    fn max_casei_fold_scalars(&self) -> usize {
        if self.is_fancy {
            MAX_FANCY_CASEI_FOLD_SCALARS
        } else {
            MAX_LINEAR_CASEI_FOLD_SCALARS
        }
    }

    fn within_pre_hir_caps(&self, delta: FragmentCost) -> bool {
        let scaled_fold_scalars = delta
            .casei_fold_scalars
            .saturating_mul(self.casei_scalar_mult);
        self.cost
            .nested_brackets
            .saturating_add(delta.nested_brackets)
            <= MAX_PARSED_NESTED_BRACKETS
            && self.cost.class_set_ops.saturating_add(delta.class_set_ops)
                <= MAX_PARSED_CLASS_SET_OPS
            && self.cost.class_atoms.saturating_add(delta.class_atoms) <= self.max_class_atoms()
            && self.cost.class_items.saturating_add(delta.class_items) <= MAX_PARSED_CLASS_ITEMS
            && self
                .cost
                .casei_unicode_folds
                .saturating_add(delta.casei_unicode_folds)
                <= self.max_casei_unicode_folds()
            && self
                .cost
                .casei_fold_scalars
                .saturating_add(scaled_fold_scalars)
                <= self.max_casei_fold_scalars()
    }

    fn try_charge_cost(&mut self, delta: FragmentCost) -> bool {
        if !self.within_pre_hir_caps(delta) {
            return false;
        }
        let next_ranges = self.cost.class_ranges.saturating_add(delta.class_ranges);
        if next_ranges > MAX_PARSED_CLASS_RANGES {
            return false;
        }
        let scaled_fold_scalars = delta
            .casei_fold_scalars
            .saturating_mul(self.casei_scalar_mult);
        self.cost = FragmentCost {
            nested_brackets: self
                .cost
                .nested_brackets
                .saturating_add(delta.nested_brackets),
            class_set_ops: self.cost.class_set_ops.saturating_add(delta.class_set_ops),
            class_atoms: self.cost.class_atoms.saturating_add(delta.class_atoms),
            class_items: self.cost.class_items.saturating_add(delta.class_items),
            casei_unicode_folds: self
                .cost
                .casei_unicode_folds
                .saturating_add(delta.casei_unicode_folds),
            casei_fold_scalars: self
                .cost
                .casei_fold_scalars
                .saturating_add(scaled_fold_scalars),
            class_ranges: next_ranges,
        };
        true
    }

    fn validate_class_item(
        &self,
        scope: AstValidateScope<'_>,
        item: &ast::ClassSetItem,
        depth: usize,
        frag_cost: &mut FragmentCost,
        summary: &mut BracketSummary,
    ) -> bool {
        if depth > MAX_REGEX_AST_DEPTH {
            return false;
        }
        frag_cost.class_items = frag_cost.class_items.saturating_add(1);
        if !self.within_pre_hir_caps(*frag_cost) {
            return false;
        }
        match item {
            ast::ClassSetItem::Empty(_) => true,
            ast::ClassSetItem::Literal(lit) => {
                if !lit.c.is_ascii() {
                    summary.has_non_ascii_or_unicode_class = true;
                }
                if scope.casei_unicode() {
                    summary.fold_scalars = summary
                        .fold_scalars
                        .saturating_add(estimate_scalar_range_fold_cost(lit.c, lit.c));
                }
                true
            }
            ast::ClassSetItem::Range(r) => {
                if !r.is_valid() {
                    return false;
                }
                if !r.start.c.is_ascii() || !r.end.c.is_ascii() {
                    summary.has_non_ascii_or_unicode_class = true;
                }
                if scope.casei_unicode() {
                    let span = u32::from(r.end.c).saturating_sub(u32::from(r.start.c));
                    if span > MAX_CASEI_RANGE_SPAN {
                        return false;
                    }
                    summary.fold_scalars = summary
                        .fold_scalars
                        .saturating_add(estimate_scalar_range_fold_cost(r.start.c, r.end.c));
                }
                true
            }
            ast::ClassSetItem::Ascii(a) => {
                frag_cost.class_atoms = frag_cost.class_atoms.saturating_add(1);
                !(scope.casei_unicode() && a.negated) && self.within_pre_hir_caps(*frag_cost)
            }
            ast::ClassSetItem::Perl(p) => {
                frag_cost.class_atoms = frag_cost.class_atoms.saturating_add(1);
                if !self.within_pre_hir_caps(*frag_cost) {
                    return false;
                }
                if scope.casei_unicode() {
                    if p.negated {
                        return false;
                    }
                    summary.has_non_ascii_or_unicode_class = true;
                    let Some(scalars) = estimate_perl_class_fold_scalars(scope.fragment, p) else {
                        return false;
                    };
                    summary.fold_scalars = summary.fold_scalars.saturating_add(scalars);
                }
                true
            }
            ast::ClassSetItem::Unicode(cu) => {
                frag_cost.class_atoms = frag_cost.class_atoms.saturating_add(1);
                if !self.within_pre_hir_caps(*frag_cost) {
                    return false;
                }
                if scope.casei_unicode() {
                    if cu.is_negated() || is_full_plane_unicode_property(cu) {
                        return false;
                    }
                    frag_cost.casei_unicode_folds = frag_cost.casei_unicode_folds.saturating_add(1);
                    if !self.within_pre_hir_caps(*frag_cost) {
                        return false;
                    }
                    let Some(scalars) = estimate_unicode_class_fold_scalars(scope.fragment, cu)
                    else {
                        return false;
                    };
                    frag_cost.casei_fold_scalars =
                        frag_cost.casei_fold_scalars.saturating_add(scalars);
                    if !self.within_pre_hir_caps(*frag_cost) {
                        return false;
                    }
                    summary.has_non_ascii_or_unicode_class = true;
                    summary.fold_scalars = summary.fold_scalars.saturating_add(scalars);
                }
                true
            }
            ast::ClassSetItem::Bracketed(nested) => {
                let Some(nested_summary) =
                    self.validate_class_bracketed(scope, nested, true, depth + 1, frag_cost)
                else {
                    return false;
                };
                summary.has_non_ascii_or_unicode_class |=
                    nested_summary.has_non_ascii_or_unicode_class;
                summary.fold_scalars = summary
                    .fold_scalars
                    .saturating_add(nested_summary.fold_scalars);
                true
            }
            ast::ClassSetItem::Union(u) => {
                for sub in &u.items {
                    if !self.validate_class_item(scope, sub, depth + 1, frag_cost, summary) {
                        return false;
                    }
                }
                true
            }
        }
    }

    fn validate_class_set(
        &self,
        scope: AstValidateScope<'_>,
        set: &ast::ClassSet,
        depth: usize,
        frag_cost: &mut FragmentCost,
        summary: &mut BracketSummary,
    ) -> bool {
        if depth > MAX_REGEX_AST_DEPTH {
            return false;
        }
        match set {
            ast::ClassSet::Item(item) => {
                self.validate_class_item(scope, item, depth + 1, frag_cost, summary)
            }
            ast::ClassSet::BinaryOp(op) => {
                if scope.casei_unicode() {
                    return false;
                }
                frag_cost.class_set_ops = frag_cost.class_set_ops.saturating_add(1);
                if !self.within_pre_hir_caps(*frag_cost) {
                    return false;
                }
                self.validate_class_set(scope, &op.lhs, depth + 1, frag_cost, summary)
                    && self.validate_class_set(scope, &op.rhs, depth + 1, frag_cost, summary)
            }
        }
    }

    fn validate_class_bracketed(
        &self,
        scope: AstValidateScope<'_>,
        cb: &ast::ClassBracketed,
        is_nested: bool,
        depth: usize,
        frag_cost: &mut FragmentCost,
    ) -> Option<BracketSummary> {
        if depth > MAX_REGEX_AST_DEPTH {
            return None;
        }
        if is_nested {
            frag_cost.nested_brackets = frag_cost.nested_brackets.saturating_add(1);
            if scope.casei_unicode() || !self.within_pre_hir_caps(*frag_cost) {
                return None;
            }
        }
        let mut summary = BracketSummary::default();
        if !self.validate_class_set(scope, &cb.kind, depth + 1, frag_cost, &mut summary) {
            return None;
        }
        if scope.casei_unicode() && summary.has_non_ascii_or_unicode_class {
            let merged_fold_scalars = estimate_bracketed_class_fold_scalars(scope.fragment, cb)?;
            let class_fold_scalars = summary.fold_scalars.max(merged_fold_scalars);
            frag_cost.casei_unicode_folds = frag_cost.casei_unicode_folds.saturating_add(1);
            frag_cost.casei_fold_scalars = frag_cost
                .casei_fold_scalars
                .saturating_add(class_fold_scalars);
            if !self.within_pre_hir_caps(*frag_cost) {
                return None;
            }
            summary.fold_scalars = class_fold_scalars;
        }
        Some(summary)
    }

    fn validate_ast(
        &self,
        scope: &mut AstValidateScope<'_>,
        ast: &ast::Ast,
        depth: usize,
        frag_cost: &mut FragmentCost,
    ) -> bool {
        if depth > MAX_REGEX_AST_DEPTH {
            return false;
        }
        match ast {
            ast::Ast::Empty(_)
            | ast::Ast::Literal(_)
            | ast::Ast::Dot(_)
            | ast::Ast::Assertion(_) => true,
            ast::Ast::Flags(set_flags) => {
                apply_ast_flags(&set_flags.flags, &mut scope.casei, &mut scope.unicode);
                true
            }
            ast::Ast::ClassPerl(p) => {
                frag_cost.class_atoms = frag_cost.class_atoms.saturating_add(1);
                if scope.casei_unicode() && p.negated {
                    frag_cost.casei_unicode_folds = frag_cost.casei_unicode_folds.saturating_add(1);
                }
                self.within_pre_hir_caps(*frag_cost)
            }
            ast::Ast::ClassUnicode(cu) => {
                frag_cost.class_atoms = frag_cost.class_atoms.saturating_add(1);
                if !self.within_pre_hir_caps(*frag_cost) {
                    return false;
                }
                if scope.casei_unicode() {
                    if cu.is_negated() || is_full_plane_unicode_property(cu) {
                        return false;
                    }
                    frag_cost.casei_unicode_folds = frag_cost.casei_unicode_folds.saturating_add(1);
                    if !self.within_pre_hir_caps(*frag_cost) {
                        return false;
                    }
                    let Some(scalars) = estimate_unicode_class_fold_scalars(scope.fragment, cu)
                    else {
                        return false;
                    };
                    frag_cost.casei_fold_scalars =
                        frag_cost.casei_fold_scalars.saturating_add(scalars);
                    if !self.within_pre_hir_caps(*frag_cost) {
                        return false;
                    }
                }
                true
            }
            ast::Ast::ClassBracketed(cb) => self
                .validate_class_bracketed(*scope, cb, false, depth + 1, frag_cost)
                .is_some(),
            ast::Ast::Repetition(rep) => self.validate_ast(scope, &rep.ast, depth + 1, frag_cost),
            ast::Ast::Group(g) => {
                let saved = *scope;
                if let ast::GroupKind::NonCapturing(ref flags) = g.kind {
                    apply_ast_flags(flags, &mut scope.casei, &mut scope.unicode);
                }
                let ok = self.validate_ast(scope, &g.ast, depth + 1, frag_cost);
                *scope = saved;
                ok
            }
            ast::Ast::Concat(c) => c
                .asts
                .iter()
                .all(|sub| self.validate_ast(scope, sub, depth + 1, frag_cost)),
            ast::Ast::Alternation(a) => a
                .asts
                .iter()
                .all(|sub| self.validate_ast(scope, sub, depth + 1, frag_cost)),
        }
    }

    fn parse_fragment(&mut self, fragment: &str) -> Option<Hir> {
        if let Some(cached) = self.fragments.get(fragment).cloned() {
            let (hir, cost) = cached?;
            if self.is_fancy && !self.try_charge_cost(cost) {
                return None;
            }
            return Some(hir);
        }

        // Stage 1: Syntax-only O(|fragment|) AST parse & validation BEFORE any
        // Unicode property expansion or `try_case_fold_simple()` ever runs.
        let ast = match AstParserBuilder::new()
            .nest_limit(MAX_REGEX_AST_DEPTH as u32)
            .build()
            .parse(fragment)
        {
            Ok(ast) => ast,
            Err(_) => {
                self.fragments.insert(fragment.to_owned(), None);
                return None;
            }
        };

        let mut frag_cost = FragmentCost::default();
        let mut scope = AstValidateScope {
            fragment,
            casei: false,
            unicode: true,
        };
        if !self.validate_ast(&mut scope, &ast, 0, &mut frag_cost) {
            self.fragments.insert(fragment.to_owned(), None);
            return None;
        }

        // Stage 2: Translate validated AST to HIR and enforce cumulative caps.
        let Ok(hir) = TranslatorBuilder::new()
            .utf8(true)
            .unicode(true)
            .build()
            .translate(fragment, &ast)
        else {
            self.fragments.insert(fragment.to_owned(), None);
            return None;
        };
        frag_cost.class_ranges = count_hir_class_ranges(&hir);
        if !self.try_charge_cost(frag_cost) {
            self.fragments.insert(fragment.to_owned(), None);
            return None;
        }
        self.fragments
            .insert(fragment.to_owned(), Some((hir.clone(), frag_cost)));
        Some(hir)
    }

    fn expr_to_hir(&mut self, expr: &Expr) -> Option<Hir> {
        Some(match expr {
            Expr::Empty => Hir::empty(),
            Expr::Any { newline, crlf } => Hir::dot(match (*newline, *crlf) {
                (true, _) => Dot::AnyChar,
                (false, false) => Dot::AnyCharExceptLF,
                (false, true) => Dot::AnyCharExceptCRLF,
            }),
            Expr::Literal { val, casei } => {
                if !*casei {
                    Hir::literal(val.as_bytes())
                } else {
                    let escaped = regex_syntax::escape(val);
                    let mut cooked = String::with_capacity(escaped.len() + 5);
                    cooked.push_str("(?i:");
                    cooked.push_str(&escaped);
                    cooked.push(')');
                    self.parse_fragment(&cooked)?
                }
            }
            Expr::LiteralBytes { bytes, .. } => {
                let s: String = bytes.iter().map(|&b| char::from(b)).collect();
                Hir::literal(s.as_bytes())
            }
            Expr::Assertion(assertion) => Hir::look(match assertion {
                Assertion::StartText => HirLook::Start,
                Assertion::EndText => HirLook::End,
                Assertion::StartLine { crlf: false }
                | Assertion::StartLineOniguruma { crlf: false } => HirLook::StartLF,
                Assertion::EndLine { crlf: false } => HirLook::EndLF,
                Assertion::StartLine { crlf: true }
                | Assertion::StartLineOniguruma { crlf: true } => HirLook::StartCRLF,
                Assertion::EndLine { crlf: true } => HirLook::EndCRLF,
                Assertion::WordBoundary => HirLook::WordUnicode,
                Assertion::NotWordBoundary => HirLook::WordUnicodeNegate,
                Assertion::LeftWordBoundary => HirLook::WordStartUnicode,
                Assertion::RightWordBoundary => HirLook::WordEndUnicode,
                Assertion::LeftWordHalfBoundary => HirLook::WordStartHalfUnicode,
                Assertion::RightWordHalfBoundary => HirLook::WordEndHalfUnicode,
                Assertion::EndTextIgnoreTrailingNewlines { .. } => return None,
            }),
            Expr::Concat(children) => {
                let mut subs = Vec::with_capacity(children.len());
                for child in children {
                    subs.push(self.expr_to_hir(child)?);
                }
                Hir::concat(subs)
            }
            Expr::Alt(children) => {
                let mut subs = Vec::with_capacity(children.len());
                for child in children {
                    subs.push(self.expr_to_hir(child)?);
                }
                Hir::alternation(subs)
            }
            Expr::Group(child) => {
                let index = self.next_group;
                self.next_group = self.next_group.saturating_add(1);
                let sub = self.expr_to_hir(child)?;
                Hir::capture(Capture {
                    index,
                    name: None,
                    sub: Box::new(sub),
                })
            }
            Expr::Repeat {
                child,
                lo,
                hi,
                greedy,
            } => {
                let min = u32::try_from(*lo).ok()?;
                let max = if *hi == usize::MAX {
                    None
                } else {
                    Some(u32::try_from(*hi).ok()?)
                };
                let sub = self.expr_to_hir(child)?;
                Hir::repetition(Repetition {
                    min,
                    max,
                    greedy: *greedy,
                    sub: Box::new(sub),
                })
            }
            Expr::Delegate { inner, casei } => {
                if *casei {
                    let mut cooked = String::with_capacity(inner.len() + 5);
                    cooked.push_str("(?i:");
                    cooked.push_str(inner);
                    cooked.push(')');
                    self.parse_fragment(&cooked)?
                } else {
                    self.parse_fragment(inner)?
                }
            }
            _ => return None,
        })
    }

    /// Translates a hard variable-length lookbehind body to the reverse-DFA seek `Hir`
    /// (mirroring `fancy-regex`'s `build_seek_pattern(..., drop_word_boundaries = true)`).
    fn lookbehind_seek_hir(&mut self, expr: &Expr) -> Option<Hir> {
        Some(match expr {
            Expr::Empty
            | Expr::KeepOut
            | Expr::ContinueFromPreviousMatchEnd
            | Expr::BackrefExistsCondition { .. } => Hir::empty(),
            Expr::Any { .. }
            | Expr::Literal { .. }
            | Expr::LiteralBytes { .. }
            | Expr::Delegate { .. } => self.expr_to_hir(expr)?,
            Expr::GeneralNewline { unicode } => {
                if *unicode {
                    self.parse_fragment(r"(?:\r\n|[\n\x0B\x0C\r\u{0085}\u{2028}\u{2029}])")?
                } else {
                    self.parse_fragment(r"(?:\r\n|[\n\x0B\x0C\r])")?
                }
            }
            Expr::Assertion(assertion) => match assertion {
                Assertion::WordBoundary
                | Assertion::NotWordBoundary
                | Assertion::LeftWordBoundary
                | Assertion::RightWordBoundary
                | Assertion::LeftWordHalfBoundary
                | Assertion::RightWordHalfBoundary => Hir::empty(),
                Assertion::EndTextIgnoreTrailingNewlines { crlf } => {
                    if *crlf {
                        self.parse_fragment(r"[\r\n]*$")?
                    } else {
                        self.parse_fragment(r"\n*$")?
                    }
                }
                _ => self.expr_to_hir(expr)?,
            },
            Expr::Concat(children) => {
                let mut subs = Vec::with_capacity(children.len());
                for child in children {
                    subs.push(self.lookbehind_seek_hir(child)?);
                }
                Hir::concat(subs)
            }
            Expr::Alt(children) => {
                let mut subs = Vec::with_capacity(children.len());
                for child in children {
                    subs.push(self.lookbehind_seek_hir(child)?);
                }
                Hir::alternation(subs)
            }
            Expr::Group(child) => self.lookbehind_seek_hir(child)?,
            Expr::AtomicGroup(child) => self.lookbehind_seek_hir(child)?,
            Expr::Repeat {
                child,
                lo,
                hi,
                greedy,
            } => {
                let min = u32::try_from(*lo).ok()?;
                let max = if *hi == usize::MAX {
                    None
                } else {
                    Some(u32::try_from(*hi).ok()?)
                };
                let sub = self.lookbehind_seek_hir(child)?;
                Hir::repetition(Repetition {
                    min,
                    max,
                    greedy: *greedy,
                    sub: Box::new(sub),
                })
            }
            Expr::Conditional {
                true_branch,
                false_branch,
                ..
            } => {
                let t = self.lookbehind_seek_hir(true_branch)?;
                let f = self.lookbehind_seek_hir(false_branch)?;
                Hir::alternation(vec![t, f])
            }
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DfaStop {
    /// Hit a configured quit byte (e.g., non-ASCII byte with Unicode `\b`/`\B`).
    Quit,
    /// Cache capacity reached (`minimum_cache_clear_count = 0`) or exact work budget exceeded.
    BudgetExceeded,
}

struct DfaBudget {
    step_cost: usize,
    determinize_work: usize,
    byte_steps: usize,
}

impl DfaBudget {
    fn new(step_cost: usize) -> Self {
        Self {
            step_cost,
            determinize_work: 0,
            byte_steps: 0,
        }
    }

    #[inline]
    fn charge_determinize(&mut self) -> Result<(), DfaStop> {
        self.determinize_work = self.determinize_work.saturating_add(self.step_cost);
        if self.determinize_work > MAX_DFA_DETERMINIZE_WORK {
            return Err(DfaStop::BudgetExceeded);
        }
        Ok(())
    }

    #[inline]
    fn charge_byte(&mut self) -> Result<(), DfaStop> {
        self.byte_steps = self.byte_steps.saturating_add(1);
        if self.byte_steps > MAX_DFA_BYTE_STEPS {
            return Err(DfaStop::BudgetExceeded);
        }
        Ok(())
    }
}

fn compile_linear_nfa(expr: &Expr) -> Option<thompson::NFA> {
    let mut hir_ctx = HirTranslateCtx::new_linear();
    let hir = hir_ctx.expr_to_hir(expr)?;
    let thompson_cfg = thompson::NFA::config()
        .utf8(true)
        .which_captures(WhichCaptures::None)
        .nfa_size_limit(Some(REGEX_SIZE_LIMIT_BYTES))
        .shrink(false);
    let nfa = thompson::NFA::compiler()
        .configure(thompson_cfg)
        .build_from_hir(&hir)
        .ok()?;
    if nfa.look_set_any().available().is_err() {
        return None;
    }
    Some(nfa)
}

fn match_linear_regex(expr: &Expr, haystack: Option<&str>, invert: bool) -> bool {
    let Some(nfa) = compile_linear_nfa(expr) else {
        return false;
    };

    let dfa_cfg = hybrid_dfa::Config::new()
        .match_kind(MatchKind::LeftmostFirst)
        .unicode_word_boundary(true)
        .specialize_start_states(false)
        .cache_capacity(REGEX_DFA_SIZE_LIMIT_BYTES)
        .skip_cache_capacity_check(false)
        .minimum_cache_clear_count(Some(0))
        .minimum_bytes_per_state(None);
    let Ok(dfa) = hybrid_dfa::Builder::new()
        .configure(dfa_cfg)
        .build_from_nfa(nfa.clone())
    else {
        return false;
    };

    let Some(text) = haystack else {
        return invert;
    };

    // Charge both NFA transition work and fixed per-state determinization overhead
    // (byte-class transition-row fill + state-map lookup) so small-NFA high-state-count
    // patterns (e.g., `[ab]*a[ab]{11..16}Z`) stay tightly bounded in both debug and release.
    let step_cost = nfa_transition_cost(&nfa)
        .saturating_add(dfa.byte_classes().alphabet_len())
        .saturating_add(96);
    let dfa_outcome = dfa_is_match_bounded(&dfa, text, step_cost);
    // Drop DFA + its cache BEFORE allocating bounded NFA fallback scratch buffers so RAM never stacks.
    drop(dfa);

    let matched = match dfa_outcome {
        Ok(m) => m,
        Err((DfaStop::Quit | DfaStop::BudgetExceeded, spent_det_work, spent_byte_steps)) => {
            // Deduct already-spent DFA determinization work (2x NFA step equiv) AND DFA byte
            // steps so Layer 2 + Layer 3 share one combined runtime ceiling and can never
            // double-spend CPU time (e.g., Quit byte at end of a 16 KiB scan or budget stop).
            let dfa_equiv_steps = spent_det_work
                .saturating_mul(2)
                .saturating_add(spent_byte_steps);
            let remaining_steps = MAX_NFA_RUNTIME_STEPS.saturating_sub(dfa_equiv_steps);
            if remaining_steps == 0 {
                return false;
            }
            match nfa_is_match_bounded(&nfa, text, remaining_steps) {
                Ok(m) => m,
                Err(()) => return false,
            }
        }
    };

    if invert {
        !matched
    } else {
        matched
    }
}

fn dfa_is_match_bounded(
    dfa: &hybrid_dfa::DFA,
    haystack: &str,
    step_cost: usize,
) -> Result<bool, (DfaStop, usize, usize)> {
    let mut cache = dfa.create_cache();
    let utf8empty = dfa.get_nfa().has_empty() && dfa.get_nfa().is_utf8();
    let anchored = dfa.get_nfa().is_always_start_anchored();
    let mut budget = DfaBudget::new(step_cost);

    let mut start = 0usize;
    loop {
        let input = Input::new(haystack)
            .range(start..haystack.len())
            .earliest(true);
        match dfa_find_earliest_fwd_bounded(dfa, &mut cache, &input, &mut budget) {
            Err(stop) => return Err((stop, budget.determinize_work, budget.byte_steps)),
            Ok(None) => return Ok(false),
            Ok(Some(end_offset)) => {
                if !utf8empty || haystack.is_char_boundary(end_offset) {
                    return Ok(true);
                }
                if anchored {
                    return Ok(false);
                }
                start = end_offset.saturating_add(1);
                if start > haystack.len() {
                    return Ok(false);
                }
            }
        }
    }
}

fn dfa_find_earliest_fwd_bounded(
    dfa: &hybrid_dfa::DFA,
    cache: &mut hybrid_dfa::Cache,
    input: &Input<'_>,
    budget: &mut DfaBudget,
) -> Result<Option<usize>, DfaStop> {
    if input.is_done() {
        return Ok(None);
    }
    budget.charge_determinize()?;
    let mut sid = dfa
        .start_state_forward(cache, input)
        .map_err(|err| match err.kind() {
            MatchErrorKind::Quit { .. } => DfaStop::Quit,
            _ => DfaStop::BudgetExceeded,
        })?;
    if sid.is_dead() {
        return Ok(None);
    }

    let bytes = input.haystack();
    let end = input.end();
    let mut at = input.start();
    while at < end {
        budget.charge_byte()?;
        let b = bytes[at];
        if !sid.is_tagged() {
            let next = dfa.next_state_untagged(cache, sid, b);
            if !next.is_unknown() {
                sid = next;
            } else {
                budget.charge_determinize()?;
                sid = dfa
                    .next_state(cache, sid, b)
                    .map_err(|_| DfaStop::BudgetExceeded)?;
            }
        } else {
            budget.charge_determinize()?;
            sid = dfa
                .next_state(cache, sid, b)
                .map_err(|_| DfaStop::BudgetExceeded)?;
        }

        if sid.is_match() {
            // Matches in `hybrid::dfa` are delayed by 1 byte, so `at` is the exclusive end offset.
            return Ok(Some(at));
        }
        if sid.is_dead() {
            return Ok(None);
        }
        if sid.is_quit() {
            return Err(DfaStop::Quit);
        }
        at += 1;
    }

    budget.charge_determinize()?;
    sid = dfa
        .next_eoi_state(cache, sid)
        .map_err(|_| DfaStop::BudgetExceeded)?;
    if sid.is_match() {
        return Ok(Some(end));
    }
    Ok(None)
}

#[inline]
fn is_unicode_word_look(look: Look) -> bool {
    matches!(
        look,
        Look::WordUnicode
            | Look::WordUnicodeNegate
            | Look::WordStartUnicode
            | Look::WordEndUnicode
            | Look::WordStartHalfUnicode
            | Look::WordEndHalfUnicode
    )
}

/// Binary-search lookup over sorted, non-overlapping `SparseTransitions`,
/// charging exact probes (`O(log |Σ|) <= 8`) against `steps`.
#[inline]
fn sparse_matches_byte_counted(
    transitions: &[thompson::Transition],
    byte: u8,
    steps: &mut usize,
) -> Option<StateID> {
    if transitions.len() <= 8 {
        for t in transitions {
            *steps = steps.saturating_add(1);
            if t.start > byte {
                return None;
            }
            if t.matches_byte(byte) {
                return Some(t.next);
            }
        }
        return None;
    }
    let mut lo = 0usize;
    let mut hi = transitions.len();
    while lo < hi {
        *steps = steps.saturating_add(1);
        let mid = lo + (hi - lo) / 2;
        let t = &transitions[mid];
        if byte < t.start {
            hi = mid;
        } else if byte > t.end {
            lo = mid + 1;
        } else {
            return Some(t.next);
        }
    }
    None
}

struct BoundedNfaRunner<'a> {
    nfa: &'a thompson::NFA,
    bytes: &'a [u8],
    max_steps: usize,
    stack: Vec<StateID>,
    steps: usize,
}

impl<'a> BoundedNfaRunner<'a> {
    fn eps_closure(
        &mut self,
        target_gen: &mut [u32],
        target_list: &mut Vec<StateID>,
        cur_gen: u32,
        at: usize,
        root: StateID,
    ) -> Result<(), ()> {
        let lookm = self.nfa.look_matcher();
        self.stack.push(root);
        while let Some(mut sid) = self.stack.pop() {
            loop {
                self.steps = self.steps.saturating_add(1);
                if self.steps > self.max_steps {
                    return Err(());
                }
                let idx = sid.as_usize();
                if target_gen[idx] == cur_gen {
                    break;
                }
                target_gen[idx] = cur_gen;
                match *self.nfa.state(sid) {
                    thompson::State::ByteRange { .. }
                    | thompson::State::Sparse(_)
                    | thompson::State::Dense(_)
                    | thompson::State::Match { .. } => {
                        target_list.push(sid);
                        break;
                    }
                    thompson::State::Fail => break,
                    thompson::State::Look { look, next } => {
                        if is_unicode_word_look(look) {
                            self.steps = self.steps.saturating_add(3);
                            if self.steps > self.max_steps {
                                return Err(());
                            }
                        }
                        if !lookm.matches(look, self.bytes, at) {
                            break;
                        }
                        sid = next;
                    }
                    thompson::State::Union { ref alternates } => {
                        let Some(&first) = alternates.first() else {
                            break;
                        };
                        self.steps = self
                            .steps
                            .saturating_add(alternates.len().saturating_sub(1));
                        if self.steps > self.max_steps {
                            return Err(());
                        }
                        self.stack.extend(alternates[1..].iter().copied().rev());
                        sid = first;
                    }
                    thompson::State::BinaryUnion { alt1, alt2 } => {
                        self.stack.push(alt2);
                        sid = alt1;
                    }
                    thompson::State::Capture { next, .. } => {
                        sid = next;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Exact runtime-step-counted Thompson NFA simulation for `is_match` (pure safe Rust,
/// zero capture slots, generation-stamped visited arrays, exact UTF-8 char-boundary parity).
fn nfa_is_match_bounded(nfa: &thompson::NFA, haystack: &str, max_steps: usize) -> Result<bool, ()> {
    let bytes = haystack.as_bytes();
    let num_states = nfa.states().len();
    let anchored = nfa.is_always_start_anchored();
    let start_id = nfa.start_anchored();
    let utf8empty = nfa.has_empty() && nfa.is_utf8();

    let mut curr_gen: Vec<u32> = vec![0; num_states];
    let mut next_gen: Vec<u32> = vec![0; num_states];
    let mut curr_list: Vec<StateID> = Vec::new();
    let mut next_list: Vec<StateID> = Vec::new();
    let mut runner = BoundedNfaRunner {
        nfa,
        bytes,
        max_steps,
        stack: Vec::new(),
        steps: 0,
    };
    let mut gen: u32 = 1;

    for at in 0..=bytes.len() {
        if at == 0 || (!anchored && haystack.is_char_boundary(at)) {
            runner.eps_closure(&mut curr_gen, &mut curr_list, gen, at, start_id)?;
        } else if anchored && curr_list.is_empty() {
            return Ok(false);
        }

        let next_pos_gen = gen.wrapping_add(1);
        let byte_opt = bytes.get(at).copied();
        for &sid in &curr_list {
            runner.steps = runner.steps.saturating_add(1);
            if runner.steps > runner.max_steps {
                return Err(());
            }
            match *nfa.state(sid) {
                thompson::State::Match { .. } => {
                    if !utf8empty || haystack.is_char_boundary(at) {
                        return Ok(true);
                    }
                }
                thompson::State::ByteRange { ref trans } => {
                    if let Some(b) = byte_opt {
                        if trans.matches_byte(b) {
                            runner.eps_closure(
                                &mut next_gen,
                                &mut next_list,
                                next_pos_gen,
                                at + 1,
                                trans.next,
                            )?;
                        }
                    }
                }
                thompson::State::Sparse(ref sparse) => {
                    if let Some(b) = byte_opt {
                        let matched_next =
                            sparse_matches_byte_counted(&sparse.transitions, b, &mut runner.steps);
                        if runner.steps > runner.max_steps {
                            return Err(());
                        }
                        if let Some(next_sid) = matched_next {
                            runner.eps_closure(
                                &mut next_gen,
                                &mut next_list,
                                next_pos_gen,
                                at + 1,
                                next_sid,
                            )?;
                        }
                    }
                }
                thompson::State::Dense(ref dense) => {
                    if let Some(b) = byte_opt {
                        if let Some(next_sid) = dense.matches_byte(b) {
                            runner.eps_closure(
                                &mut next_gen,
                                &mut next_list,
                                next_pos_gen,
                                at + 1,
                                next_sid,
                            )?;
                        }
                    }
                }
                thompson::State::Fail
                | thompson::State::Look { .. }
                | thompson::State::Union { .. }
                | thompson::State::BinaryUnion { .. }
                | thompson::State::Capture { .. } => {}
            }
        }

        std::mem::swap(&mut curr_gen, &mut next_gen);
        std::mem::swap(&mut curr_list, &mut next_list);
        next_list.clear();
        gen = next_pos_gen;
    }

    Ok(false)
}

// =============================================================================
// Fancy Path (`ast.uses_fancy == true`): Exact Compiled-Delegate-NFA Work Budget
// =============================================================================

struct FancyNodeInfo<'a> {
    expr: &'a Expr,
    hard: bool,
    const_size: bool,
    min_size: usize,
    capture_count: usize,
    children: Vec<FancyNodeInfo<'a>>,
}

impl<'a> FancyNodeInfo<'a> {
    fn is_literal_get_casei(&self) -> Option<bool> {
        match self.expr {
            Expr::Literal { casei, .. } => Some(*casei),
            Expr::LiteralBytes { .. } => None,
            Expr::Concat(_) => self.children.iter().try_fold(false, |any, child| {
                child.is_literal_get_casei().map(|c| any || c)
            }),
            _ => None,
        }
    }

    fn literal_len(&self) -> usize {
        match self.expr {
            Expr::Literal { val, .. } => val.len(),
            Expr::Concat(_) => self
                .children
                .iter()
                .fold(0usize, |acc, c| acc.saturating_add(c.literal_len())),
            _ => 0,
        }
    }
}

struct FancyAnalyzer<F> {
    is_backref: F,
    next_group: usize,
    group_sizes: BTreeMap<usize, (usize, bool)>,
    in_lookahead: bool,
    in_lookbehind: bool,
}

impl<F: Fn(usize) -> bool> FancyAnalyzer<F> {
    fn analyze<'a>(expr: &'a Expr, is_backref: F) -> FancyNodeInfo<'a> {
        let mut analyzer = Self {
            is_backref,
            next_group: 1,
            group_sizes: BTreeMap::new(),
            in_lookahead: false,
            in_lookbehind: false,
        };
        analyzer.visit(expr)
    }

    fn visit<'a>(&mut self, expr: &'a Expr) -> FancyNodeInfo<'a> {
        match expr {
            Expr::Empty => FancyNodeInfo {
                expr,
                hard: false,
                const_size: true,
                min_size: 0,
                capture_count: 0,
                children: Vec::new(),
            },
            Expr::Any { .. } | Expr::Delegate { .. } | Expr::Literal { .. } => FancyNodeInfo {
                expr,
                hard: false,
                const_size: true,
                min_size: 1,
                capture_count: 0,
                children: Vec::new(),
            },
            Expr::LiteralBytes { bytes, .. } => FancyNodeInfo {
                expr,
                hard: true,
                const_size: true,
                min_size: bytes.len(),
                capture_count: 0,
                children: Vec::new(),
            },
            Expr::GeneralNewline { .. } => FancyNodeInfo {
                expr,
                hard: true,
                const_size: false,
                min_size: 1,
                capture_count: 0,
                children: Vec::new(),
            },
            Expr::Assertion(assertion) => {
                let hard = match assertion {
                    Assertion::EndTextIgnoreTrailingNewlines { .. }
                    | Assertion::LeftWordHalfBoundary
                    | Assertion::RightWordHalfBoundary => true,
                    Assertion::StartLineOniguruma { .. } => {
                        !(self.in_lookahead || self.in_lookbehind)
                    }
                    Assertion::WordBoundary
                    | Assertion::NotWordBoundary
                    | Assertion::LeftWordBoundary
                    | Assertion::RightWordBoundary => self.in_lookbehind,
                    Assertion::StartText
                    | Assertion::EndText
                    | Assertion::StartLine { .. }
                    | Assertion::EndLine { .. } => false,
                };
                FancyNodeInfo {
                    expr,
                    hard,
                    const_size: true,
                    min_size: 0,
                    capture_count: 0,
                    children: Vec::new(),
                }
            }
            Expr::Concat(v) => {
                let mut children = Vec::with_capacity(v.len());
                let mut hard = false;
                let mut const_size = true;
                let mut min_size = 0usize;
                let mut capture_count = 0usize;
                for child in v {
                    let info = self.visit(child);
                    hard |= info.hard;
                    const_size &= info.const_size;
                    min_size = min_size.saturating_add(info.min_size);
                    capture_count = capture_count.saturating_add(info.capture_count);
                    children.push(info);
                }
                FancyNodeInfo {
                    expr,
                    hard,
                    const_size,
                    min_size,
                    capture_count,
                    children,
                }
            }
            Expr::Alt(v) => {
                if v.is_empty() {
                    return FancyNodeInfo {
                        expr,
                        hard: false,
                        const_size: true,
                        min_size: 0,
                        capture_count: 0,
                        children: Vec::new(),
                    };
                }
                let mut children = Vec::with_capacity(v.len());
                let first = self.visit(&v[0]);
                let mut hard = first.hard;
                let mut const_size = first.const_size;
                let mut min_size = first.min_size;
                let mut capture_count = first.capture_count;
                children.push(first);
                for child in &v[1..] {
                    let info = self.visit(child);
                    const_size &= info.const_size && min_size == info.min_size;
                    min_size = min_size.min(info.min_size);
                    hard |= info.hard;
                    capture_count = capture_count.saturating_add(info.capture_count);
                    children.push(info);
                }
                FancyNodeInfo {
                    expr,
                    hard,
                    const_size,
                    min_size,
                    capture_count,
                    children,
                }
            }
            Expr::Group(child) => {
                let g = self.next_group;
                self.next_group = self.next_group.saturating_add(1);
                let info = self.visit(child);
                self.group_sizes.insert(g, (info.min_size, info.const_size));
                let hard = info.hard || (self.is_backref)(g);
                let const_size = info.const_size;
                let min_size = info.min_size;
                let capture_count = info.capture_count.saturating_add(1);
                FancyNodeInfo {
                    expr,
                    hard,
                    const_size,
                    min_size,
                    capture_count,
                    children: vec![info],
                }
            }
            Expr::LookAround(child, la) => {
                let was_la = self.in_lookahead;
                let was_lb = self.in_lookbehind;
                self.in_lookbehind =
                    matches!(la, LookAround::LookBehind | LookAround::LookBehindNeg);
                self.in_lookahead = !self.in_lookbehind;
                let info = self.visit(child);
                self.in_lookahead = was_la;
                self.in_lookbehind = was_lb;
                let capture_count = info.capture_count;
                FancyNodeInfo {
                    expr,
                    hard: true,
                    const_size: true,
                    min_size: 0,
                    capture_count,
                    children: vec![info],
                }
            }
            Expr::Repeat { child, lo, hi, .. } => {
                let info = self.visit(child);
                let hard = info.hard;
                let const_size = info.const_size && lo == hi;
                let min_size = info.min_size.saturating_mul(*lo);
                let capture_count = info.capture_count;
                FancyNodeInfo {
                    expr,
                    hard,
                    const_size,
                    min_size,
                    capture_count,
                    children: vec![info],
                }
            }
            Expr::Backref { group, .. } => {
                let (min_size, const_size) =
                    self.group_sizes.get(group).copied().unwrap_or((0, false));
                FancyNodeInfo {
                    expr,
                    hard: true,
                    const_size,
                    min_size,
                    capture_count: 0,
                    children: Vec::new(),
                }
            }
            Expr::AtomicGroup(child) => {
                let info = self.visit(child);
                let const_size = info.const_size;
                let min_size = info.min_size;
                let capture_count = info.capture_count;
                FancyNodeInfo {
                    expr,
                    hard: true,
                    const_size,
                    min_size,
                    capture_count,
                    children: vec![info],
                }
            }
            Expr::KeepOut
            | Expr::ContinueFromPreviousMatchEnd
            | Expr::BackrefExistsCondition { .. } => FancyNodeInfo {
                expr,
                hard: true,
                const_size: true,
                min_size: 0,
                capture_count: 0,
                children: Vec::new(),
            },
            Expr::Conditional {
                condition,
                true_branch,
                false_branch,
            } => {
                let c = self.visit(condition);
                let t = self.visit(true_branch);
                let f = self.visit(false_branch);
                let min_size = c.min_size.saturating_add(t.min_size.min(f.min_size));
                let const_size = c.const_size
                    && t.const_size
                    && f.const_size
                    && c.min_size.saturating_add(t.min_size) == f.min_size;
                let capture_count = c
                    .capture_count
                    .saturating_add(t.capture_count)
                    .saturating_add(f.capture_count);
                FancyNodeInfo {
                    expr,
                    hard: true,
                    const_size,
                    min_size,
                    capture_count,
                    children: vec![c, t, f],
                }
            }
            _ => FancyNodeInfo {
                expr,
                hard: true,
                const_size: false,
                min_size: 0,
                capture_count: 0,
                children: Vec::new(),
            },
        }
    }
}

enum SeqElemMirror {
    Look(HirLook),
    Lit(Box<[u8]>),
    Class(Vec<(u32, u32)>),
    GroupMarker,
    ClassRepeat {
        ranges: Vec<(u32, u32)>,
        min: u32,
        greedy: bool,
    },
    Optional {
        elems: Vec<SeqElemMirror>,
    },
}

fn hir_class_ranges_u32(class: &Class) -> Vec<(u32, u32)> {
    match class {
        Class::Unicode(cu) => cu
            .ranges()
            .iter()
            .map(|r| (r.start() as u32, r.end() as u32))
            .collect(),
        Class::Bytes(cb) => cb
            .ranges()
            .iter()
            .map(|r| (u32::from(r.start()), u32::from(r.end())))
            .collect(),
    }
}

fn seq_elem_nullable(elem: &SeqElemMirror) -> bool {
    matches!(
        elem,
        SeqElemMirror::ClassRepeat { min: 0, .. }
            | SeqElemMirror::Look(_)
            | SeqElemMirror::GroupMarker
            | SeqElemMirror::Optional { .. }
    )
}

fn seq_first_ranges(elems: &[SeqElemMirror]) -> Option<Vec<(u32, u32)>> {
    let mut out = Vec::new();
    for elem in elems {
        out.extend(seq_elem_first_ranges(elem)?);
        if !seq_elem_nullable(elem) {
            break;
        }
    }
    Some(out)
}

fn seq_elem_first_ranges(elem: &SeqElemMirror) -> Option<Vec<(u32, u32)>> {
    match elem {
        SeqElemMirror::Look(HirLook::EndLF) => Some(vec![(u32::from(b'\n'), u32::from(b'\n'))]),
        SeqElemMirror::Look(_) | SeqElemMirror::GroupMarker => Some(Vec::new()),
        SeqElemMirror::Optional { elems } => seq_first_ranges(elems),
        SeqElemMirror::Lit(bytes) => {
            let ch = std::str::from_utf8(bytes).ok()?.chars().next()? as u32;
            Some(vec![(ch, ch)])
        }
        SeqElemMirror::Class(ranges) | SeqElemMirror::ClassRepeat { ranges, .. } => {
            Some(ranges.clone())
        }
    }
}

fn u32_ranges_overlap(a: &[(u32, u32)], b: &[(u32, u32)]) -> bool {
    a.iter()
        .any(|&(alo, ahi)| b.iter().any(|&(blo, bhi)| alo <= bhi && blo <= ahi))
}

struct ClassSeqCost {
    optionals: usize,
    max_len: Option<usize>,
}

/// Conservative mirror of `fancy-regex 0.21.0::compile::class_seq_matcher_from_hirs`.
/// Returns `Some` only when `fancy-regex` is guaranteed to compile the slice to `Insn::ClassSeq`.
fn try_classify_class_seq(hirs: &[Hir], capture_count: usize) -> Option<ClassSeqCost> {
    fn collect(hir: &Hir, out: &mut Vec<SeqElemMirror>) -> Option<()> {
        match hir.kind() {
            HirKind::Empty => Some(()),
            HirKind::Look(look) => match look {
                HirLook::Start | HirLook::End | HirLook::StartLF | HirLook::EndLF => {
                    out.push(SeqElemMirror::Look(*look));
                    Some(())
                }
                _ => None,
            },
            HirKind::Literal(lit) => {
                out.push(SeqElemMirror::Lit(lit.0.clone()));
                Some(())
            }
            HirKind::Class(class) => {
                out.push(SeqElemMirror::Class(hir_class_ranges_u32(class)));
                Some(())
            }
            HirKind::Concat(subs) => {
                for sub in subs {
                    collect(sub, out)?;
                }
                Some(())
            }
            HirKind::Capture(cap) => {
                out.push(SeqElemMirror::GroupMarker);
                collect(&cap.sub, out)?;
                out.push(SeqElemMirror::GroupMarker);
                Some(())
            }
            HirKind::Repetition(rep) => {
                if let HirKind::Class(class) = rep.sub.kind() {
                    out.push(SeqElemMirror::ClassRepeat {
                        ranges: hir_class_ranges_u32(class),
                        min: rep.min,
                        greedy: rep.greedy,
                    });
                    return Some(());
                }
                if rep.min == 0 && rep.max == Some(1) {
                    let mut inner = Vec::new();
                    collect(&rep.sub, &mut inner)?;
                    if inner.iter().any(|e| {
                        !matches!(
                            e,
                            SeqElemMirror::Lit(_)
                                | SeqElemMirror::Class(_)
                                | SeqElemMirror::GroupMarker
                        )
                    }) {
                        return None;
                    }
                    out.push(SeqElemMirror::Optional { elems: inner });
                    return Some(());
                }
                None
            }
            _ => None,
        }
    }

    let mut elems = Vec::new();
    for hir in hirs {
        collect(hir, &mut elems)?;
    }
    if elems.is_empty() {
        return None;
    }
    if elems
        .iter()
        .enumerate()
        .any(|(i, e)| i > 0 && matches!(e, SeqElemMirror::Look(HirLook::Start | HirLook::StartLF)))
    {
        return None;
    }
    let optionals = elems
        .iter()
        .filter(|e| matches!(e, SeqElemMirror::Optional { .. }))
        .count();
    if optionals > 4 || (capture_count + 1) * 2 > CLASS_SEQ_MAX_SLOTS {
        return None;
    }

    let mut eff_first: Vec<(u32, u32)> = Vec::new();
    for i in (0..elems.len()).rev() {
        if let SeqElemMirror::ClassRepeat { ranges, greedy, .. } = &elems[i] {
            let effectively_trailing = elems[i + 1..]
                .iter()
                .all(|e| matches!(e, SeqElemMirror::GroupMarker));
            if !effectively_trailing && (!greedy || u32_ranges_overlap(ranges, &eff_first)) {
                return None;
            }
        }
        let this = seq_elem_first_ranges(&elems[i])?;
        if seq_elem_nullable(&elems[i]) {
            eff_first.extend(this);
        } else {
            eff_first = this;
        }
    }

    let mut max_len: Option<usize> = Some(0);
    for hir in hirs {
        max_len = match (max_len, hir.properties().maximum_len()) {
            (Some(acc), Some(m)) => Some(acc.saturating_add(m)),
            _ => None,
        };
    }
    Some(ClassSeqCost { optionals, max_len })
}

fn lookbehind_alt_as_delegate(inner: &FancyNodeInfo<'_>) -> bool {
    !inner.hard
        && inner.capture_count == 0
        && (inner.children.len() >= 4
            || inner
                .children
                .iter()
                .any(|branch| branch.is_literal_get_casei().is_none()))
}

struct FancyBudgetCollector {
    haystack_len: usize,
    char_cost: usize,
    simple_char_cost: usize,
    delegate_count: usize,
    total_nfa_states: usize,
    total_nfa_bytes: usize,
    max_delegate_dfa_cache: usize,
    per_segment_work: usize,
    hir_ctx: HirTranslateCtx,
}

impl FancyBudgetCollector {
    fn compute(info: &FancyNodeInfo<'_>, haystack: Option<&str>) -> Result<Self, ()> {
        let (haystack_len, char_cost, simple_char_cost) = match haystack {
            Some(h) => {
                let ascii_bytes = h.bytes().filter(|&b| b < 0x80).count();
                let non_ascii_chars = h.chars().filter(|c| !c.is_ascii()).count();
                let cc = ascii_bytes
                    .saturating_mul(2)
                    .saturating_add(non_ascii_chars.saturating_mul(12))
                    .max(1);
                let scc = ascii_bytes
                    .saturating_div(2)
                    .saturating_add(non_ascii_chars.saturating_mul(2))
                    .max(1);
                (h.len(), cc, scc)
            }
            None => (0, 1, 1),
        };
        let mut collector = Self {
            haystack_len,
            char_cost,
            simple_char_cost,
            delegate_count: 0,
            total_nfa_states: 0,
            total_nfa_bytes: 0,
            max_delegate_dfa_cache: 8 * 1024,
            per_segment_work: 0,
            hir_ctx: HirTranslateCtx::new_fancy(),
        };
        collector.visit(info, false, false, false)?;
        Ok(collector)
    }

    fn validate_zero_repeat_delegates(&mut self, expr: &Expr) -> Result<(), ()> {
        match expr {
            Expr::Delegate { .. } => {
                let _ = self.hir_ctx.expr_to_hir(expr).ok_or(())?;
                Ok(())
            }
            Expr::Concat(v) | Expr::Alt(v) => {
                for child in v {
                    self.validate_zero_repeat_delegates(child)?;
                }
                Ok(())
            }
            Expr::Group(c) => self.validate_zero_repeat_delegates(c),
            Expr::Repeat { child: c, .. } | Expr::LookAround(c, _) | Expr::AtomicGroup(c) => {
                self.validate_zero_repeat_delegates(c)
            }
            Expr::Conditional {
                condition,
                true_branch,
                false_branch,
            } => {
                self.validate_zero_repeat_delegates(condition)?;
                self.validate_zero_repeat_delegates(true_branch)?;
                self.validate_zero_repeat_delegates(false_branch)
            }
            _ => Ok(()),
        }
    }

    fn visit(
        &mut self,
        info: &FancyNodeInfo<'_>,
        hard: bool,
        in_vm_repeat: bool,
        in_atomic: bool,
    ) -> Result<(), ()> {
        if !hard && !info.hard {
            return self.charge_forward_delegates(std::slice::from_ref(info), in_vm_repeat);
        }
        match info.expr {
            Expr::Empty | Expr::Any { .. } | Expr::KeepOut | Expr::ContinueFromPreviousMatchEnd => {
                self.per_segment_work = self.per_segment_work.saturating_add(1);
                Ok(())
            }
            Expr::Literal { val, casei } => {
                let mult = if *casei { 4 } else { 1 };
                self.per_segment_work = self
                    .per_segment_work
                    .saturating_add(val.len().max(1).saturating_mul(mult));
                Ok(())
            }
            Expr::LiteralBytes { bytes, .. } => {
                self.per_segment_work = self.per_segment_work.saturating_add(bytes.len().max(1));
                Ok(())
            }
            Expr::GeneralNewline { .. } => {
                self.per_segment_work = self.per_segment_work.saturating_add(12);
                Ok(())
            }
            Expr::Delegate { .. } => {
                let _ = self.hir_ctx.expr_to_hir(info.expr).ok_or(())?;
                self.per_segment_work = self.per_segment_work.saturating_add(12);
                Ok(())
            }
            Expr::Assertion(Assertion::EndTextIgnoreTrailingNewlines { .. }) => {
                self.per_segment_work = self
                    .per_segment_work
                    .saturating_add(self.haystack_len.saturating_add(1));
                Ok(())
            }
            Expr::Assertion(_) | Expr::BackrefExistsCondition { .. } => {
                self.per_segment_work = self.per_segment_work.saturating_add(1);
                Ok(())
            }
            Expr::Concat(_) => {
                let prefix_end = info
                    .children
                    .iter()
                    .take_while(|c| c.const_size && !c.hard)
                    .count();
                let suffix_len = if !hard {
                    info.children[prefix_end..]
                        .iter()
                        .rev()
                        .take_while(|c| !c.hard)
                        .count()
                } else {
                    info.children[prefix_end..]
                        .iter()
                        .rev()
                        .take_while(|c| c.const_size && !c.hard)
                        .count()
                };
                let suffix_begin = info.children.len() - suffix_len;

                self.charge_forward_delegates(&info.children[..prefix_end], in_vm_repeat)?;
                for child in &info.children[prefix_end..suffix_begin] {
                    self.visit(child, true, in_vm_repeat, in_atomic)?;
                }
                self.charge_forward_delegates(&info.children[suffix_begin..], in_vm_repeat)
            }
            Expr::Alt(_) => {
                for child in &info.children {
                    self.visit(child, hard, in_vm_repeat, in_atomic)?;
                }
                Ok(())
            }
            Expr::Group(_) => self.visit(&info.children[0], hard, in_vm_repeat, in_atomic),
            Expr::Repeat { lo, hi, .. } => {
                if *lo == 0 && *hi == 0 {
                    return self.validate_zero_repeat_delegates(info.children[0].expr);
                }
                if *lo == 0 && *hi == 1 {
                    self.per_segment_work = self.per_segment_work.saturating_add(1);
                    return self.visit(&info.children[0], hard, in_vm_repeat, in_atomic);
                }
                let loop_cost = if *hi == usize::MAX {
                    self.char_cost
                } else {
                    self.char_cost.min(hi.saturating_mul(12))
                };
                let atomic_mult = if in_atomic { 2 } else { 1 };
                self.per_segment_work = self
                    .per_segment_work
                    .saturating_add(loop_cost.saturating_mul(atomic_mult));
                self.visit(&info.children[0], hard || info.hard, true, in_atomic)
            }
            Expr::LookAround(_, la) => {
                let inner = &info.children[0];
                match la {
                    LookAround::LookAhead | LookAround::LookAheadNeg => {
                        self.visit(inner, false, false, false)
                    }
                    LookAround::LookBehind | LookAround::LookBehindNeg => {
                        if !inner.const_size
                            && matches!(inner.expr, Expr::Alt(_))
                            && !lookbehind_alt_as_delegate(inner)
                        {
                            for alt in &inner.children {
                                self.visit_lookbehind_inner(alt)?;
                            }
                            Ok(())
                        } else {
                            self.visit_lookbehind_inner(inner)
                        }
                    }
                }
            }
            Expr::AtomicGroup(_) => self.visit(&info.children[0], false, in_vm_repeat, true),
            Expr::Backref { casei, .. } => {
                let cost = if *casei {
                    64usize.saturating_mul((self.haystack_len / 2).saturating_add(1))
                } else {
                    (self.haystack_len / 4).saturating_add(1)
                };
                self.per_segment_work = self.per_segment_work.saturating_add(cost);
                Ok(())
            }
            Expr::Conditional { .. } => {
                for child in &info.children {
                    self.visit(child, hard, in_vm_repeat, in_atomic)?;
                }
                Ok(())
            }
            _ => Err(()),
        }
    }

    fn visit_lookbehind_inner(&mut self, inner: &FancyNodeInfo<'_>) -> Result<(), ()> {
        if inner.const_size {
            self.visit(inner, false, false, false)
        } else if !inner.hard {
            self.charge_reverse_delegates(std::slice::from_ref(inner), inner.capture_count > 0)
        } else if matches!(inner.expr, Expr::Concat(_))
            && inner.children.iter().all(|c| !c.hard || c.const_size)
        {
            let needs_fallback = !inner
                .children
                .iter()
                .skip_while(|c| !c.hard)
                .all(|c| c.const_size);
            let mut easy_slice: Vec<&FancyNodeInfo<'_>> = Vec::new();
            for child in inner.children.iter().rev() {
                if child.hard {
                    if !easy_slice.is_empty() {
                        easy_slice.reverse();
                        let has_caps = easy_slice.iter().any(|c| c.capture_count > 0);
                        self.charge_reverse_delegate_refs(&easy_slice, has_caps)?;
                        easy_slice.clear();
                    }
                    self.visit(child, false, false, false)?;
                } else {
                    easy_slice.push(child);
                }
            }
            if !easy_slice.is_empty() {
                easy_slice.reverse();
                let has_caps = easy_slice.iter().any(|c| c.capture_count > 0);
                self.charge_reverse_delegate_refs(&easy_slice, has_caps)?;
            }
            if needs_fallback {
                self.charge_hard_lookbehind_seek(inner)?;
                self.visit(inner, true, false, false)?;
            }
            Ok(())
        } else {
            self.charge_hard_lookbehind_seek(inner)?;
            self.visit(inner, true, false, false)
        }
    }

    fn charge_forward_delegates(
        &mut self,
        infos: &[FancyNodeInfo<'_>],
        in_vm_repeat: bool,
    ) -> Result<(), ()> {
        if infos.is_empty() {
            return Ok(());
        }
        if infos.len() == 1 {
            if let Expr::LiteralBytes { bytes, .. } = infos[0].expr {
                self.per_segment_work = self.per_segment_work.saturating_add(bytes.len().max(1));
                return Ok(());
            }
        }
        if let Some(any_casei) = infos
            .iter()
            .try_fold(false, |any, e| e.is_literal_get_casei().map(|c| any || c))
        {
            let lit_len = infos
                .iter()
                .fold(0usize, |acc, e| acc.saturating_add(e.literal_len()))
                .max(1);
            let mult = if any_casei { 4 } else { 1 };
            self.per_segment_work = self
                .per_segment_work
                .saturating_add(lit_len.saturating_mul(mult));
            return Ok(());
        }

        let mut hirs = Vec::with_capacity(infos.len());
        let mut capture_count = 0usize;
        for info in infos {
            capture_count = capture_count.saturating_add(info.capture_count);
            let Some(hir) = self.hir_ctx.expr_to_hir(info.expr) else {
                return Err(());
            };
            hirs.push(hir);
        }
        if capture_count == 0 && hirs.len() == 1 && matches!(hirs[0].kind(), HirKind::Class(_)) {
            self.per_segment_work = self.per_segment_work.saturating_add(12);
            return Ok(());
        }
        if let Some(cs) = try_classify_class_seq(&hirs, capture_count) {
            let base_cost = if cs.optionals == 0 {
                self.simple_char_cost
            } else {
                self.char_cost
            };
            let per_char_cap = if cs.optionals == 0 { 4 } else { 12 };
            let scan = if in_vm_repeat {
                base_cost
            } else {
                cs.max_len.map_or(base_cost, |m| {
                    base_cost.min(m.saturating_mul(per_char_cap).max(1))
                })
            };
            let branch_work = (1usize << cs.optionals).saturating_mul(scan);
            self.per_segment_work = self.per_segment_work.saturating_add(branch_work);
            return Ok(());
        }

        let combined = Hir::concat(hirs);
        let base_mult = if in_vm_repeat { 8 } else { 3 };
        let weight_mult = if capture_count > 0 {
            base_mult * 2
        } else {
            base_mult
        };
        self.charge_compiled_nfa(
            &combined,
            false,
            capture_count > 0,
            weight_mult,
            in_vm_repeat,
        )
    }

    fn charge_reverse_delegates(
        &mut self,
        infos: &[FancyNodeInfo<'_>],
        has_captures: bool,
    ) -> Result<(), ()> {
        let refs: Vec<&FancyNodeInfo<'_>> = infos.iter().collect();
        self.charge_reverse_delegate_refs(&refs, has_captures)
    }

    fn charge_reverse_delegate_refs(
        &mut self,
        infos: &[&FancyNodeInfo<'_>],
        has_captures: bool,
    ) -> Result<(), ()> {
        if infos.is_empty() {
            return Ok(());
        }
        // `fancy-regex::compile_variable_lookbehind` parses and case-folds the lookbehind
        // pattern in `DelegateBuilder` plus `dfa::DFA::builder().build(pattern)`, and again
        // in `compile_inner` when extracting capture groups (2x non-capturing, 3x capturing).
        let prev_mult = self.hir_ctx.casei_scalar_mult;
        self.hir_ctx.casei_scalar_mult = if has_captures { 3 } else { 2 };
        let mut hirs = Vec::with_capacity(infos.len());
        for info in infos {
            let Some(hir) = self.hir_ctx.expr_to_hir(info.expr) else {
                self.hir_ctx.casei_scalar_mult = prev_mult;
                return Err(());
            };
            hirs.push(hir);
        }
        self.hir_ctx.casei_scalar_mult = prev_mult;

        let combined = Hir::concat(hirs);
        self.charge_compiled_nfa(&combined, true, false, 2, false)?;
        if has_captures {
            self.charge_compiled_nfa(&combined, false, true, 6, false)?;
        }
        Ok(())
    }

    fn charge_hard_lookbehind_seek(&mut self, inner: &FancyNodeInfo<'_>) -> Result<(), ()> {
        let Some(seek_hir) = self.hir_ctx.lookbehind_seek_hir(inner.expr) else {
            return Err(());
        };
        self.charge_compiled_nfa(&seek_hir, true, false, 4, false)
    }

    fn charge_compiled_nfa(
        &mut self,
        hir: &Hir,
        reverse: bool,
        has_captures: bool,
        weight_mult: usize,
        in_vm_repeat: bool,
    ) -> Result<(), ()> {
        if self.delegate_count >= MAX_FANCY_DELEGATE_COUNT {
            return Err(());
        }
        self.delegate_count += 1;

        let remaining_bytes = MAX_FANCY_TOTAL_NFA_BYTES.saturating_sub(self.total_nfa_bytes);
        let size_limit = REGEX_FANCY_SIZE_LIMIT_BYTES.min(remaining_bytes);
        let which_captures = if reverse {
            WhichCaptures::None
        } else if has_captures {
            WhichCaptures::All
        } else {
            WhichCaptures::Implicit
        };
        let nfa = thompson::Compiler::new()
            .configure(
                thompson::Config::new()
                    .utf8(true)
                    .reverse(reverse)
                    .which_captures(which_captures)
                    .nfa_size_limit(Some(size_limit)),
            )
            .build_from_hir(hir)
            .map_err(|_| ())?;

        let states = nfa.states().len();
        let mem = nfa.memory_usage();
        let trans = nfa_transition_cost(&nfa);

        if states > MAX_FANCY_DELEGATE_NFA_STATES
            || self.total_nfa_states.saturating_add(states) > MAX_FANCY_TOTAL_NFA_STATES
            || self.total_nfa_bytes.saturating_add(mem) > MAX_FANCY_TOTAL_NFA_BYTES
        {
            return Err(());
        }
        self.total_nfa_states = self.total_nfa_states.saturating_add(states);
        self.total_nfa_bytes = self.total_nfa_bytes.saturating_add(mem);
        // Tight per-delegate lazy-DFA cache sizing (`32 * states + 6 KiB` >= `minimum_cache_capacity`
        // for any stride <= 256) prevents small exponential NFAs from wasting tens of milliseconds
        // filling a 64 KiB lazy DFA cache before switching to BoundedBacktracker.
        let min_cache_needed = states.saturating_mul(32).saturating_add(6 * 1024);
        self.max_delegate_dfa_cache = self.max_delegate_dfa_cache.max(min_cache_needed);

        let scan_len = if in_vm_repeat {
            self.haystack_len
        } else {
            hir.properties()
                .maximum_len()
                .map_or(self.haystack_len, |m| m.min(self.haystack_len))
        };
        let work = weight_mult
            .saturating_mul(scan_len.saturating_add(1))
            .saturating_mul(trans);
        self.per_segment_work = self.per_segment_work.saturating_add(work);
        Ok(())
    }
}

fn match_fancy_regex(
    pattern: &str,
    expr: &Expr,
    is_backref: impl Fn(usize) -> bool,
    haystack: Option<&str>,
    invert: bool,
) -> bool {
    let info = FancyAnalyzer::analyze(expr, is_backref);
    let Ok(budget) = FancyBudgetCollector::compute(&info, haystack) else {
        return false;
    };

    let effective_backtrack_limit = if haystack.is_some() {
        let per_seg = budget.per_segment_work.max(64);
        if per_seg > MAX_FANCY_WORK_BUDGET {
            return false;
        }
        let limit = (MAX_FANCY_WORK_BUDGET / per_seg)
            .saturating_sub(1)
            .min(REGEX_BACKTRACK_LIMIT);
        if limit == 0 {
            return false;
        }
        limit
    } else {
        REGEX_BACKTRACK_LIMIT
    };

    let effective_dfa_limit = budget
        .max_delegate_dfa_cache
        .clamp(8 * 1024, REGEX_FANCY_DFA_SIZE_LIMIT_BYTES);

    let Ok(regex) = RegexBuilder::new(pattern)
        .optimize(false)
        .seek(false)
        .backtrack_limit(effective_backtrack_limit)
        .delegate_size_limit(REGEX_FANCY_SIZE_LIMIT_BYTES)
        .delegate_dfa_size_limit(effective_dfa_limit)
        .delegate_dfa_skip_cache_capacity_check(false)
        .max_prog_size(REGEX_MAX_PROG_SIZE)
        .build()
    else {
        return false;
    };

    let Some(text) = haystack else {
        return invert;
    };
    match regex.is_match(text) {
        Ok(matched) => {
            if invert {
                !matched
            } else {
                matched
            }
        }
        Err(_) => false,
    }
}

/// Evaluates `Regex` / `NotRegex` with exact compiled-automaton ReDoS protection:
/// - Linear patterns (`!ast.uses_fancy`) compile directly to a `<= 64 KiB` Thompson NFA and run
///   through a step-budgeted zero-clear lazy `hybrid::dfa::DFA` (`256 KiB` strict cache) with a
///   runtime-step-counted pure-Rust Thompson NFA fallback (zero unbounded PikeVM fallback).
/// - Fancy patterns (`ast.uses_fancy`) enforce structural lookaround/nesting limits, compile every
///   delegate sub-expression to its exact Thompson NFA (`<= 1_024` states/delegate preventing
///   `BoundedBacktracker -> PikeVM` fallback), and scale `backtrack_limit` dynamically against
///   `MAX_FANCY_WORK_BUDGET`.
///
/// Invalid, disallowed, oversized, or budget-exceeded patterns/haystacks ALWAYS fail closed
/// returning `false` for both `Regex` and `NotRegex`.
fn match_regex(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    invert: bool,
) -> bool {
    let Some(pattern) = expected.as_ref().and_then(value_to_string_repr) else {
        return false;
    };
    if pattern.len() > MAX_REGEX_PATTERN_LEN {
        return false;
    }
    let Ok(tree) = Expr::parse_tree(&pattern) else {
        return false;
    };
    let ast = inspect_regex_ast(&tree.expr);
    if ast.disallowed {
        return false;
    }

    let haystack = prop.filter(|v| !v.is_null()).and_then(value_to_string_repr);

    if !ast.uses_fancy {
        if let Some(ref text) = haystack {
            if text.len() > MAX_REGEX_HAYSTACK_LEN {
                return false;
            }
        }
        return match_linear_regex(&tree.expr, haystack.as_deref(), invert);
    }

    if pattern.len() > MAX_FANCY_PATTERN_LEN {
        return false;
    }
    if let Some(ref text) = haystack {
        if text.len() > MAX_FANCY_HAYSTACK_LEN {
            return false;
        }
    }
    match_fancy_regex(
        &pattern,
        &tree.expr,
        |g| tree.backrefs.contains(g),
        haystack.as_deref(),
        invert,
    )
}

fn compare_numeric(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    cmp: impl Fn(f64, f64) -> bool,
) -> bool {
    let (Some(a), Some(b)) = (
        prop.and_then(value_to_f64),
        expected.as_ref().and_then(value_to_f64),
    ) else {
        return false;
    };
    cmp(a, b)
}

fn match_between(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    invert: bool,
) -> bool {
    let Some(serde_json::Value::Array(bounds)) = expected else {
        return false;
    };
    if bounds.len() != 2 {
        return false;
    }
    let (Some(low), Some(high)) = (value_to_f64(&bounds[0]), value_to_f64(&bounds[1])) else {
        return false;
    };
    if low > high {
        return false;
    }
    let Some(raw) = prop.filter(|v| !v.is_null()) else {
        return invert;
    };
    let Some(val) = value_to_f64(raw) else {
        return invert;
    };
    let inside = val >= low && val <= high;
    if invert {
        !inside
    } else {
        inside
    }
}

#[derive(Clone, Copy)]
enum SemverOp {
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Tilde,
    Caret,
    Wildcard,
}

fn strip_leading_zeros(part: &str) -> Option<&str> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let trimmed = part.trim_start_matches('0');
    if trimmed.is_empty() {
        Some("0")
    } else {
        Some(trimmed)
    }
}

fn canonicalize_semver(raw: &str) -> Option<Version> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    let (before_build, build) = match without_v.split_once('+') {
        Some((l, r)) => (l, Some(r)),
        None => (without_v, None),
    };
    let (core, pre) = match before_build.split_once('-') {
        Some((l, r)) => (l, Some(r)),
        None => (before_build, None),
    };

    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 3 {
        return None;
    }
    let major = strip_leading_zeros(parts[0])?;
    let minor = if parts.len() >= 2 {
        strip_leading_zeros(parts[1])?
    } else {
        "0"
    };
    let patch = if parts.len() == 3 {
        strip_leading_zeros(parts[2])?
    } else {
        "0"
    };

    let mut canonical = format!("{major}.{minor}.{patch}");
    if let Some(p) = pre {
        canonical.push('-');
        canonical.push_str(p);
    }
    if let Some(b) = build {
        canonical.push('+');
        canonical.push_str(b);
    }
    Version::parse(&canonical).ok()
}

fn is_valid_semver_build_metadata(b: &str) -> bool {
    !b.is_empty()
        && b.split('.').all(|ident| {
            !ident.is_empty()
                && ident
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || ch == b'-')
        })
}

fn parse_semver_req(raw: &str, prefix_char: Option<char>) -> Option<VersionReq> {
    let mut trimmed = raw.trim();
    if let Some(ch) = prefix_char {
        if let Some(rest) = trimmed.strip_prefix(ch) {
            trimmed = rest.trim();
        }
    } else if let Some(rest) = trimmed.strip_prefix('=') {
        trimmed = rest.trim();
    }
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);

    let (before_build, build) = match without_v.split_once('+') {
        Some((l, r)) => (l, Some(r)),
        None => (without_v, None),
    };
    if let Some(b) = build {
        if !is_valid_semver_build_metadata(b) {
            return None;
        }
    }
    let (core, pre) = match before_build.split_once('-') {
        Some((l, r)) => (l, Some(r)),
        None => (before_build, None),
    };

    let mut normalized_parts: Vec<String> = Vec::new();
    for part in core.split('.') {
        if part == "*" || part.eq_ignore_ascii_case("x") {
            normalized_parts.push("*".to_owned());
        } else {
            normalized_parts.push(strip_leading_zeros(part)?.to_owned());
        }
    }
    if normalized_parts.is_empty() || normalized_parts.len() > 3 {
        return None;
    }

    let has_wildcard = normalized_parts.iter().any(|p| p == "*");
    let effective_prefix = match prefix_char {
        Some(ch) => Some(ch),
        None if !has_wildcard => Some('='),
        None => None,
    };

    let mut req_str = String::new();
    if let Some(ch) = effective_prefix {
        req_str.push(ch);
    }
    req_str.push_str(&normalized_parts.join("."));
    if let Some(p) = pre {
        req_str.push('-');
        req_str.push_str(p);
    }
    // SemVer 2.0.0 §10: build metadata MUST be ignored when determining version precedence.
    VersionReq::parse(&req_str).ok()
}

fn match_semver(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    op: SemverOp,
) -> bool {
    let Some(actual_str) = prop.filter(|v| !v.is_null()).and_then(value_to_string_repr) else {
        return false;
    };
    let Some(expected_str) = expected.as_ref().and_then(value_to_string_repr) else {
        return false;
    };
    let Some(actual_ver) = canonicalize_semver(&actual_str) else {
        return false;
    };

    match op {
        // SemVer 2.0.0 §10: build metadata is ignored in precedence comparisons (`cmp_precedence`).
        SemverOp::Eq => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_eq()),
        SemverOp::Neq => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_ne()),
        SemverOp::Gt => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_gt()),
        SemverOp::Gte => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_ge()),
        SemverOp::Lt => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_lt()),
        SemverOp::Lte => canonicalize_semver(&expected_str)
            .is_some_and(|v| actual_ver.cmp_precedence(&v).is_le()),
        SemverOp::Tilde => {
            parse_semver_req(&expected_str, Some('~')).is_some_and(|req| req.matches(&actual_ver))
        }
        SemverOp::Caret => {
            parse_semver_req(&expected_str, Some('^')).is_some_and(|req| req.matches(&actual_ver))
        }
        SemverOp::Wildcard => {
            parse_semver_req(&expected_str, None).is_some_and(|req| req.matches(&actual_ver))
        }
    }
}

#[derive(Clone, Copy)]
enum DateOp {
    Exact,
    Before,
    After,
}

fn is_date_only_ymd(s: &str) -> Option<NaiveDate> {
    let trimmed = s.trim();
    if trimmed.len() == 10 {
        NaiveDate::parse_from_str(trimmed, "%Y-%m-%d").ok()
    } else {
        None
    }
}

fn days_in_month(year: i32, month: u32) -> u32 {
    let (next_y, next_m) = if month == 12 {
        (year + 1, 1)
    } else {
        (year, month + 1)
    };
    NaiveDate::from_ymd_opt(next_y, next_m, 1)
        .and_then(|d| d.pred_opt())
        .map(|d| d.day())
        .unwrap_or(28)
}

fn add_calendar_months(dt: DateTime<Utc>, delta_months: i32) -> Option<DateTime<Utc>> {
    let total_months = dt.year().checked_mul(12)? + (dt.month() as i32 - 1) + delta_months;
    let target_year = total_months.div_euclid(12);
    let target_month = (total_months.rem_euclid(12) + 1) as u32;
    let max_day = days_in_month(target_year, target_month);
    let target_day = dt.day().min(max_day);
    let date = NaiveDate::from_ymd_opt(target_year, target_month, target_day)?;
    let naive = date.and_hms_nano_opt(dt.hour(), dt.minute(), dt.second(), dt.nanosecond())?;
    Some(DateTime::from_naive_utc_and_offset(naive, Utc))
}

fn parse_relative_date(s: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let trimmed = s.trim();
    if trimmed.len() < 2 || !trimmed.is_ascii() {
        return None;
    }
    let unit = trimmed.as_bytes()[trimmed.len() - 1] as char;
    let num_str = &trimmed[..trimmed.len() - 1];
    let amount: i32 = num_str.parse().ok()?;
    if amount.unsigned_abs() >= MAX_RELATIVE_DATE_VALUE as u32 {
        return None;
    }
    match unit {
        'h' => now.checked_add_signed(TimeDelta::hours(i64::from(amount))),
        'd' => now.checked_add_signed(TimeDelta::days(i64::from(amount))),
        'w' => now.checked_add_signed(TimeDelta::weeks(i64::from(amount))),
        'm' => add_calendar_months(now, amount),
        'y' => add_calendar_months(now, amount.checked_mul(12)?),
        _ => None,
    }
}

fn match_date(
    prop: Option<&serde_json::Value>,
    expected: &Option<serde_json::Value>,
    now: DateTime<Utc>,
    op: DateOp,
) -> bool {
    let Some(prop_str) = prop.filter(|v| !v.is_null()).and_then(value_to_string_repr) else {
        return false;
    };
    let Some(exp_str) = expected.as_ref().and_then(value_to_string_repr) else {
        return false;
    };
    let Some(prop_dt) = parse_timestamp_str(&prop_str) else {
        return false;
    };

    if matches!(op, DateOp::Exact) {
        if let Some(filter_date) = is_date_only_ymd(&exp_str) {
            return prop_dt.date_naive() == filter_date;
        }
    }

    let Some(target_dt) =
        parse_relative_date(&exp_str, now).or_else(|| parse_timestamp_str(&exp_str))
    else {
        return false;
    };

    match op {
        DateOp::Exact => prop_dt == target_dt,
        DateOp::Before => prop_dt < target_dt,
        DateOp::After => prop_dt > target_dt,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{FlagFilters, HoldoutConfig, MultivariateConfig};
    use serde_json::json;

    #[test]
    fn sha1_golden_vectors_match_posthog() {
        let h_rollout = flag_hash("my-flag", "user_123", "");
        assert!((h_rollout - 0.1220836134113677).abs() < 1e-15);

        let h_variant = flag_hash("my-flag", "user_123", "variant");
        assert!((h_variant - 0.420_910_036_348_028).abs() < 1e-15);
    }

    #[test]
    fn evaluates_variant_override_priority_and_payloads() {
        let mut payloads = BTreeMap::new();
        payloads.insert("control".into(), json!({"color": "gray"}));
        payloads.insert("beta".into(), json!({"color": "blue"}));

        let flag = FeatureFlag {
            id: 1,
            project_id: 1,
            key: "checkout_exp".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![
                    FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    },
                    FlagCondition {
                        properties: vec![PropertyFilter {
                            key: "plan".into(),
                            value: Some(json!("enterprise")),
                            operator: PropertyOperator::Exact,
                            filter_type: PropertyFilterType::Person,
                            negation: false,
                            group_type_index: None,
                        }],
                        rollout_percentage: Some(100.0),
                        variant: Some("beta".into()),
                        aggregation_group_type_index: None,
                    },
                ],
                super_groups: vec![],
                holdout: None,
                multivariate: Some(MultivariateConfig {
                    variants: vec![
                        MultivariateVariant {
                            key: "control".into(),
                            name: None,
                            rollout_percentage: 50.0,
                        },
                        MultivariateVariant {
                            key: "beta".into(),
                            name: None,
                            rollout_percentage: 50.0,
                        },
                    ],
                }),
                aggregation_group_type_index: None,
                payloads,
            },
        };

        let mut props = PropertyMap::new();
        props.insert("plan".into(), json!("enterprise"));
        let ctx = FlagEvalContext {
            distinct_id: "user_99".into(),
            person_properties: props,
            now: Utc::now(),
            ..Default::default()
        };

        let res = evaluate_flag(&flag, &BTreeMap::new(), &ctx);
        assert_eq!(res.value, FlagValue::Variant("beta".into()));
        assert_eq!(res.condition_index, Some(1));
        assert_eq!(res.payload, Some(json!({"color": "blue"})));
    }

    #[test]
    fn redos_and_invalid_regex_return_false_for_both_regex_and_not_regex() {
        let mut props = PropertyMap::new();
        props.insert("email".into(), json!("aaaaaaaaaaaaaaaaaaaaaaaaaaaa!"));
        let now = Utc::now();

        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            let redos_filter = PropertyFilter {
                key: "email".into(),
                value: Some(json!(r"^((?=a)a+)+X$")),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            assert!(!match_property_filter(&redos_filter, &props, now));

            let bad_filter = PropertyFilter {
                key: "email".into(),
                value: Some(json!("[unclosed")),
                operator: op,
                filter_type: PropertyFilterType::Person,
                negation: false,
                group_type_index: None,
            };
            assert!(!match_property_filter(&bad_filter, &props, now));
        }
    }

    #[test]
    fn lookaround_redos_attacks_finish_instantly_while_safe_lookarounds_work() {
        use std::time::Instant;

        let now = Utc::now();
        let big_haystack = format!("{}!", "a".repeat(100_000));
        let mut big_props = PropertyMap::new();
        big_props.insert("s".into(), json!(big_haystack));

        let mid_haystack = format!("{}!", "a".repeat(10_000));
        let mut mid_props = PropertyMap::new();
        mid_props.insert("s".into(), json!(mid_haystack));

        let attacks = vec![
            format!("{}X", "(?=a+)".repeat(50)),
            format!("{}X", "(?<=a+)".repeat(10)),
            r"(?<=a+)(a+)+X$".to_owned(),
            format!("{}X", "(?=.*a)".repeat(10)),
            r"(?<=.*a)X".to_owned(),
            r"(?<=a+|b+)X".to_owned(),
            r"(?<!ba+)X".to_owned(),
            r"^(a+)+$".to_owned(),
            r"^([a-zA-Z]+)*$".to_owned(),
            format!("{}X", "(?>a+)".repeat(20)),
            r"(?=(?:a{1,10}){1,10})X".to_owned(),
        ];

        for props in [&mid_props, &big_props] {
            for pat in &attacks {
                for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
                    let f = PropertyFilter {
                        key: "s".into(),
                        value: Some(json!(pat)),
                        operator: op,
                        filter_type: PropertyFilterType::Person,
                        negation: false,
                        group_type_index: None,
                    };
                    let start = Instant::now();
                    let matched = match_property_filter(&f, props, now);
                    let elapsed = start.elapsed();
                    assert!(
                        elapsed.as_millis() < 50,
                        "pattern {pat:?} ({op:?}) took {elapsed:?} (>= 50ms)"
                    );
                    if pat != r"^(a+)+$" && pat != r"^([a-zA-Z]+)*$" {
                        assert!(
                            !matched,
                            "disallowed lookaround/atomic attack {pat:?} must fail closed for {op:?}"
                        );
                    }
                }
            }
        }

        // Valid fixed-length and small-bounded lookarounds MUST keep working accurately.
        let mut props_user = PropertyMap::new();
        props_user.insert("user".into(), json!("alice"));
        props_user.insert("admin".into(), json!("admin_root"));
        props_user.insert("ver".into(), json!("v123"));
        props_user.insert("bounded".into(), json!("aaaaaX"));

        let mk = |key: &str, pat: &str, op: PropertyOperator| PropertyFilter {
            key: key.into(),
            value: Some(json!(pat)),
            operator: op,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };

        assert!(match_property_filter(
            &mk("user", r"^(?!admin).*$", PropertyOperator::Regex),
            &props_user,
            now
        ));
        assert!(!match_property_filter(
            &mk("admin", r"^(?!admin).*$", PropertyOperator::Regex),
            &props_user,
            now
        ));
        assert!(match_property_filter(
            &mk("admin", r"^(?!admin).*$", PropertyOperator::NotRegex),
            &props_user,
            now
        ));
        assert!(match_property_filter(
            &mk("ver", r"(?<=v)\d+", PropertyOperator::Regex),
            &props_user,
            now
        ));
        assert!(match_property_filter(
            &mk("bounded", r"(?<=a{1,10})X", PropertyOperator::Regex),
            &props_user,
            now
        ));

        // Oversized haystacks fail closed (`false`) for BOTH Regex and NotRegex.
        let mut huge_fancy = PropertyMap::new();
        huge_fancy.insert("s".into(), json!("a".repeat(MAX_FANCY_HAYSTACK_LEN + 1)));
        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            assert!(!match_property_filter(
                &mk("s", r"^(?!admin).*$", op),
                &huge_fancy,
                now
            ));
        }

        let mut huge_linear = PropertyMap::new();
        huge_linear.insert("s".into(), json!("a".repeat(MAX_REGEX_HAYSTACK_LEN + 1)));
        for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
            assert!(!match_property_filter(
                &mk("s", r"^a+$", op),
                &huge_linear,
                now
            ));
        }
    }

    #[test]
    fn global_ast_and_pikevm_dos_counterexamples_fail_closed_fast_while_legitimate_regexes_match() {
        use std::time::Instant;

        let now = Utc::now();
        let mk = |key: &str, pat: &str, op: PropertyOperator| PropertyFilter {
            key: key.into(),
            value: Some(json!(pat)),
            operator: op,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };

        // Exact-cap haystacks (1,024 B fancy cap, 16,384 B linear cap, plus ab-alternating variants)
        let mut h1k_a = PropertyMap::new();
        h1k_a.insert("s".into(), json!(format!("{}!", "a".repeat(1_023))));

        let mut h1k_ab = PropertyMap::new();
        h1k_ab.insert(
            "s".into(),
            json!(format!("{}{}", "a".repeat(24), "ab".repeat(500))),
        );

        let mut h1k_a80_ab = PropertyMap::new();
        h1k_a80_ab.insert(
            "s".into(),
            json!(format!("{}{}", "a".repeat(80), "ab".repeat(472))),
        );

        let mut h16k_a = PropertyMap::new();
        h16k_a.insert("s".into(), json!(format!("{}!", "a".repeat(16_383))));

        let mut h16k_ab = PropertyMap::new();
        h16k_ab.insert("s".into(), json!(format!("{}cZ", "ab".repeat(8_191))));

        // Every Iteration 3 counterexample from Rev 1, Rev 2, Chal 1, and Chal 2 MUST fail closed
        // `(false, false)` for BOTH Regex and NotRegex in `< 50 ms` even in debug builds.
        let disallowed_attacks: Vec<String> = vec![
            r"(?=a)(?:a{1,50}){1,50}X".to_owned(),
            r"(?=a)a{1,1000}a{1,1000}X".to_owned(),
            r"(?=a)(a+){1,500}X".to_owned(),
            r"(?=a)(a{1,100}){1,20}X".to_owned(),
            r"(?=a)(a{1,40}){1,40}Z".to_owned(),
            format!("(?=a){}X", "(?:a+)".repeat(650)),
            format!("(?=a){}X", "(?:a|b)+".repeat(500)),
            r"^(a|a\K)+[ab]*a[ab]{400}Z".to_owned(),
            format!(r"^(a|a\K)+[ab]*a{}Z", "[ab]".repeat(400)),
            r"(a+)(a+)\1[ab]*a[ab]{200}Z".to_owned(),
            r"(a|\R)+[ab]*a[ab]{400}Z".to_owned(),
            r"(a|a\Z)+[ab]*a[ab]{400}Z".to_owned(),
            r"a{8000}X".to_owned(),
            r"a{1,3000}X".to_owned(),
            r"(a{1,50}){1,50}Z".to_owned(),
            r"[ab]*a[ab]{2500}Z".to_owned(),
            format!("{}a{{1500}}X", "a?".repeat(1_500)),
            format!("{}X", "a?a".repeat(1_300)),
            r"(?=(?:a{1,1000}){0})X".to_owned(),
            // Order-independence: fancy feature AFTER nested/large repeats must also fail closed
            r"(a{1,20}){1,2}(?=a)X".to_owned(),
            // Repeated literal expansion attack
            format!("({}){{128}}X", "a".repeat(30)),
        ];

        for props in [&h1k_a, &h1k_ab, &h1k_a80_ab, &h16k_a, &h16k_ab] {
            for pat in &disallowed_attacks {
                for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
                    let start = Instant::now();
                    let matched = match_property_filter(&mk("s", pat, op), props, now);
                    let elapsed = start.elapsed();
                    assert!(
                        elapsed.as_millis() < 50,
                        "attack {pat:?} ({op:?}) took {elapsed:?} (>= 50ms)"
                    );
                    assert!(
                        !matched,
                        "disallowed attack {pat:?} must fail closed for {op:?}"
                    );
                }
            }
        }

        // Adversarial boundary fancy & linear patterns sitting RIGHT AT the AST caps
        // (WITH trailing sentinel char present so prefilters cannot short-circuit!)
        // must STILL terminate well under 50 ms even in unoptimized debug builds!
        let mut h1k_a80_ab_z = PropertyMap::new();
        h1k_a80_ab_z.insert(
            "s".into(),
            json!(format!(
                "{}{}{}Z",
                "a".repeat(80),
                "ab".repeat(450),
                "b".repeat(43)
            )),
        );
        let mut h1k_ab_z = PropertyMap::new();
        h1k_ab_z.insert(
            "s".into(),
            json!(format!("{}{}Z", "ab".repeat(490), "b".repeat(43))),
        );
        let mut h1k_a_bx = PropertyMap::new();
        h1k_a_bx.insert("s".into(), json!(format!("{}bX", "a".repeat(1_022))));

        let mut h16k_ab_z = PropertyMap::new();
        h16k_ab_z.insert(
            "s".into(),
            json!(format!("{}{}Z", "ab".repeat(8_100), "b".repeat(183))),
        );
        let mut h16k_a_bx = PropertyMap::new();
        h16k_a_bx.insert("s".into(), json!(format!("{}bX", "a".repeat(16_382))));

        // Pseudorandom a/b haystacks defeat periodic-DFA caching and force maximum
        // lazy-DFA state explosion -> PikeVM fallback on `[ab]*a[ab]{k}Z`.
        let gen_prng_ab = |prefix_a: usize, total_len: usize, suffix_b: usize| -> String {
            let mut s = String::with_capacity(total_len);
            for _ in 0..prefix_a {
                s.push('a');
            }
            let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
            let body_len = total_len - prefix_a - suffix_b - 1;
            for _ in 0..body_len {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                s.push(if state & 1 == 0 { 'a' } else { 'b' });
            }
            for _ in 0..suffix_b {
                s.push('b');
            }
            s.push('Z');
            s
        };
        let mut h1k_prng_a80 = PropertyMap::new();
        h1k_prng_a80.insert("s".into(), json!(gen_prng_ab(80, 1_024, 40)));
        let mut h1k_prng = PropertyMap::new();
        h1k_prng.insert("s".into(), json!(gen_prng_ab(0, 1_024, 40)));
        let mut h16k_prng = PropertyMap::new();
        h16k_prng.insert("s".into(), json!(gen_prng_ab(0, 16_384, 140)));

        let boundary_probes = [
            (r"(a+)(a+)\1[ab]*a[ab]{32}Z", &h1k_a80_ab_z, false),
            (r"(a+)(a+)\1[ab]*a[ab]{32}Z", &h1k_prng_a80, true),
            (r"(?=a)[ab]*a[ab]{32}Z", &h1k_ab_z, false),
            (r"(?=a)[ab]*a[ab]{32}Z", &h1k_prng, true),
            (r"(?=a)a{1,30}a{1,30}X", &h1k_a_bx, false),
            (r"(a+)(a+)\1a{1,25}a{1,25}X", &h1k_a_bx, false),
            (r"[ab]*a[ab]{128}Z", &h16k_ab_z, false),
            (r"[ab]*a[ab]{128}Z", &h16k_prng, true),
            (r"(?:a|b)*a(?:a|b){120}Z", &h16k_ab_z, false),
            (r"(?:a|b)*a(?:a|b){120}Z", &h16k_prng, true),
            (r"a{1,127}a{1,127}X", &h16k_a_bx, false),
            (r"(a{1,15}){1,15}X", &h16k_a_bx, false),
        ];
        for (pat, props, is_prng) in boundary_probes {
            for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
                let start = Instant::now();
                let _ = match_property_filter(&mk("s", pat, op), props, now);
                let elapsed = start.elapsed();
                assert!(
                    elapsed.as_millis() < 50,
                    "boundary probe {pat:?} ({op:?}, prng={is_prng}) took {elapsed:?} (>= 50ms)"
                );
            }
        }

        // All realistic / legitimate linear, Unicode, UUID, SHA-256, lookaround, and backref regexes MUST match accurately!
        let mut legit = PropertyMap::new();
        legit.insert("word".into(), json!("hello_мир_42"));
        legit.insert("letters_digits".into(), json!("Ελληνικά2026"));
        legit.insert("uuid".into(), json!("550e8400-e29b-41d4-a716-446655440000"));
        legit.insert(
            "sha256".into(),
            json!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
        );
        legit.insert("user".into(), json!("alice_42"));
        legit.insert("admin".into(), json!("admin_root"));
        legit.insert("ver".into(), json!("release-v2026"));
        legit.insert("bounded".into(), json!("aaaaaaX"));
        legit.insert("pair".into(), json!("foo-foo"));
        legit.insert("non_pair".into(), json!("foo-bar"));

        let legit_cases = [
            ("word", r"^\w+$", true),
            ("letters_digits", r"^\p{L}+\d+$", true),
            (
                "uuid",
                r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
                true,
            ),
            ("sha256", r"^[0-9a-f]{64}$", true),
            ("user", r"^(?!admin).*$", true),
            ("admin", r"^(?!admin).*$", false),
            ("ver", r"(?<=v)\d+", true),
            ("bounded", r"(?<=a{1,10})X", true),
            ("pair", r"^(\w+)-\1$", true),
            ("non_pair", r"^(\w+)-\1$", false),
        ];
        for (key, pat, expected_match) in legit_cases {
            assert_eq!(
                match_property_filter(&mk(key, pat, PropertyOperator::Regex), &legit, now),
                expected_match,
                "Regex failed for key={key} pat={pat}"
            );
            assert_eq!(
                match_property_filter(&mk(key, pat, PropertyOperator::NotRegex), &legit, now),
                !expected_match,
                "NotRegex failed for key={key} pat={pat}"
            );
        }
    }

    /// Generates a deterministic binary De Bruijn B(2, 14) sequence (`16,384` bytes)
    /// over `{'a', 'b'}` with `suffix_b` trailing `'b'`s and terminal `'Z'`.
    fn gen_debruijn_b2_14(suffix_b: usize) -> String {
        fn db(t: usize, p: usize, n: usize, a: &mut [u8], seq: &mut Vec<u8>) {
            if t > n {
                if n.is_multiple_of(p) {
                    seq.extend_from_slice(&a[1..=p]);
                }
            } else {
                a[t] = a[t - p];
                db(t + 1, p, n, a, seq);
                for j in (a[t - p] + 1)..2 {
                    a[t] = j;
                    db(t + 1, t, n, a, seq);
                }
            }
        }
        let n = 14;
        let mut a = vec![0u8; 2 * n + 1];
        let mut seq = Vec::with_capacity(1 << n);
        db(1, 1, n, &mut a, &mut seq);
        let body_len = MAX_REGEX_HAYSTACK_LEN - suffix_b - 1;
        let mut out = String::with_capacity(MAX_REGEX_HAYSTACK_LEN);
        for &bit in seq.iter().take(body_len) {
            out.push(if bit == 0 { 'a' } else { 'b' });
        }
        for _ in 0..suffix_b {
            out.push('b');
        }
        out.push('Z');
        assert_eq!(out.len(), MAX_REGEX_HAYSTACK_LEN);
        out
    }

    #[allow(clippy::too_many_arguments)]
    fn gen_xorshift_haystack(
        prefix_ch: char,
        prefix_len: usize,
        ch0: char,
        ch1: char,
        pct0: u64,
        target_bytes: usize,
        suffix_ch: char,
        suffix_count: usize,
        tail: char,
    ) -> String {
        let mut s = String::with_capacity(target_bytes);
        for _ in 0..prefix_len {
            s.push(prefix_ch);
        }
        let suffix_bytes = suffix_count * suffix_ch.len_utf8() + tail.len_utf8();
        let body_budget = target_bytes.saturating_sub(s.len() + suffix_bytes);
        let mut state: u64 = 0x9e37_79b9_7f4a_7c15;
        let mut body_bytes = 0usize;
        while body_bytes < body_budget {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let ch = if state % 100 < pct0 { ch0 } else { ch1 };
            if body_bytes + ch.len_utf8() > body_budget {
                break;
            }
            s.push(ch);
            body_bytes += ch.len_utf8();
        }
        for _ in 0..suffix_count {
            s.push(suffix_ch);
        }
        s.push(tail);
        assert!(s.len() <= target_bytes);
        s
    }

    #[test]
    fn iter5_master_attack_matrix_and_legitimate_compatibility_suite() {
        use regex_automata::nfa::thompson::pikevm::PikeVM;
        use std::time::Instant;

        let now = Utc::now();
        let mk = |key: &str, pat: &str, op: PropertyOperator| PropertyFilter {
            key: key.into(),
            value: Some(json!(pat)),
            operator: op,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        let props_of = |s: String| {
            let mut m = PropertyMap::new();
            m.insert("s".into(), json!(s));
            m
        };

        // --- Worst-case deterministic haystacks ---
        let db16k_str = gen_debruijn_b2_14(260);
        let db16k = props_of(db16k_str.clone());
        let h1k_ks_80 = props_of(gen_xorshift_haystack(
            'k', 0, 'k', 's', 80, 1_024, 's', 65, 'Z',
        ));
        let h1k_ks_80_bang = props_of(gen_xorshift_haystack(
            'k', 0, 'k', 's', 80, 1_024, 's', 65, '!',
        ));
        let h1k_ab_80 = props_of(gen_xorshift_haystack(
            'a', 0, 'a', 'b', 80, 1_024, 'b', 65, 'Z',
        ));
        let h1k_a90_ab_80 = props_of(gen_xorshift_haystack(
            'a', 90, 'a', 'b', 80, 1_024, 'b', 40, 'Z',
        ));
        let h1k_a90_ks_80 = props_of(gen_xorshift_haystack(
            'a', 90, 'k', 's', 80, 1_024, 's', 40, 'Z',
        ));
        let h16k_ab_50 = props_of(gen_xorshift_haystack(
            'a', 0, 'a', 'b', 50, 16_384, 'b', 260, 'Z',
        ));
        let h16k_ab_80 = props_of(gen_xorshift_haystack(
            'a', 0, 'a', 'b', 80, 16_384, 'b', 260, 'Z',
        ));
        let h16k_ks_50 = props_of(gen_xorshift_haystack(
            'k', 0, 'k', 's', 50, 16_384, 's', 260, 'Z',
        ));
        let utf8_1k_a90_2b = props_of(gen_xorshift_haystack(
            'a', 90, 'a', 'é', 50, 1_023, 'é', 40, 'Z',
        ));
        let utf8_1k_a90_2b_bang = props_of(gen_xorshift_haystack(
            'a', 90, 'a', 'é', 50, 1_023, 'é', 40, '!',
        ));
        let utf8_1k_a90_greek = props_of(gen_xorshift_haystack(
            'a', 90, 'a', 'α', 50, 1_023, 'α', 40, 'Z',
        ));
        let utf8_16k_2b_nomatch = props_of(gen_xorshift_haystack(
            'a', 0, 'a', 'é', 50, 16_384, 'é', 260, 'Z',
        ));
        let utf8_1k_3b_cjk = props_of(gen_xorshift_haystack(
            'a', 90, 'a', '中', 50, 1_023, '中', 20, 'Z',
        ));
        let utf8_1k_4b_deseret = props_of(gen_xorshift_haystack(
            'a',
            0,
            'a',
            '\u{10400}',
            50,
            1_024,
            '\u{10400}',
            20,
            'Z',
        ));
        let high_stride_16k = {
            let alphabet: Vec<char> = ('0'..='9').chain('A'..='Y').chain('a'..='z').collect();
            let mut s = String::with_capacity(16_384);
            let mut st: u64 = 0x517c_c1b7_2722_0a95;
            for i in 0..16_383 {
                st ^= st << 13;
                st ^= st >> 7;
                st ^= st << 17;
                let mut ch = alphabet[(i + (st as usize % 7)) % alphabet.len()];
                if i >= 16_383 - 65 && ch == 'a' {
                    ch = 'b';
                }
                s.push(ch);
            }
            s.push('Z');
            props_of(s)
        };
        let quit_bypass_16k = props_of(format!("☃{}", &db16k_str[..16_381]));
        let quit_end_16k = props_of(format!("{}☃", &db16k_str[..16_381]));
        let h1_a = props_of("a".to_owned());
        let empty_props = PropertyMap::new();
        let h1k_a = props_of(format!("{}!", "a".repeat(1_023)));
        let h1k_casei_br = props_of(format!("{}{}", "é".repeat(256), "É".repeat(256)));
        let h1k_class_seq = props_of(format!("{}{}", "a".repeat(90), "é".repeat(466)));
        let h1k_atomic_rep = props_of(format!("{}{}.", "a".repeat(90), "é".repeat(466)));

        // E1: 256-class Eulerian-walk determinization attack (zero cache clears!)
        let e1_pat = {
            let mut p = String::from("(?:");
            for b in 0x21u8..=0x7eu8 {
                let ch = b as char;
                if matches!(
                    ch,
                    '\\' | '.'
                        | '+'
                        | '*'
                        | '?'
                        | '('
                        | ')'
                        | '|'
                        | '['
                        | ']'
                        | '{'
                        | '}'
                        | '^'
                        | '$'
                ) {
                    p.push('\\');
                }
                p.push(ch);
            }
            p.push_str("Q)|[!-~]*![!-~]{1,200}Z");
            p
        };
        let e1_haystack = {
            let mut s = String::with_capacity(16_384);
            let mut st: u64 = 0xdead_beef_cafe_babe;
            for i in 0..16_383 {
                st ^= st << 13;
                st ^= st >> 7;
                st ^= st << 17;
                let mut b = 0x21u8 + (st % 94) as u8;
                if b == b'Z' {
                    b = b'Y';
                }
                if i >= 16_383 - 205 && b == b'!' {
                    b = b'#';
                }
                s.push(b as char);
            }
            s.push('Z');
            props_of(s)
        };
        // E2: 64-disjoint-range State::Sparse repeated {1,60}
        let e2_pat = {
            let mut cls = String::from("[");
            for i in 0..64u8 {
                let b = (0x21u8 + i * 2).min(0x7e);
                let ch = b as char;
                if matches!(ch, '\\' | '-' | '[' | ']' | '^') {
                    cls.push('\\');
                }
                cls.push(ch);
            }
            cls.push(']');
            format!("{cls}*!{cls}{{1,60}}Z")
        };
        // E4 & Iter 6: Pre-NFA HIR Unicode/case-fold class compilation DoS vectors
        let e4_pat_repeat = "(?i:\\w)".repeat(500);
        let e4_pat_huge_class = format!("[{}]", "a-z".repeat(400));
        let e4_pat_distinct_unicode: String = (0u8..64)
            .map(|i| format!("(?i:[\\p{{L}}\\x{:02x}])", 0x21 + i))
            .collect();
        let a1_pat = format!("(?i:[{}])", r"\pL".repeat(340));
        let p1b_pat = format!("(?i:[{}])", r"\p{L}".repeat(168));
        let p1c_pat = format!("(?i:[{}])", r"[\w&&\p{L}]".repeat(90));
        let p1d_pat = format!("(?i:[{}])", r"[\w~~\p{L}]".repeat(90));
        let a5_pat = format!("(?=a)(?i:[{}])", r"\pL".repeat(165));
        let a6_pat = format!("(?:(?=a)|(?i:[{}]))b(?=c)", r"\pL".repeat(160));
        let p2a_pat = format!(
            "(?:(?=a)|{})b(?=c)",
            (0u8..25)
                .map(|i| format!("(?i:[\\p{{L}}\\x{:02x}])", 0x21 + i))
                .collect::<Vec<_>>()
                .join("|")
        );
        let p2e_pat = format!(
            "(?:(?=a)|{})b(?=c)",
            (0u8..30)
                .map(|i| format!("(?i:[\\w\\x{:02x}])", 0x21 + i))
                .collect::<Vec<_>>()
                .join("|")
        );
        let e4_cancel_any_48: String = (0u8..48)
            .map(|i| format!("(?i:[\\p{{Any}}--\\p{{Any}}\\x{:02x}])", 0x21 + i))
            .collect();
        let e4_cancel_64: String = (0u8..64)
            .map(|i| format!("(?i:[\\p{{L}}--\\p{{L}}\\x{:02x}])", 0x21 + i))
            .collect();
        let plain_casei_any_140 = format!("(?i:[{}])", r"\p{Any}".repeat(140));
        let plain_any_10 = format!("(?i:[{}])", r"\p{Any}".repeat(10));
        let plain_any_64_lin: String = (0u8..64)
            .map(|i| format!("(?i:[\\p{{Any}}\\x{:02x}])", 0x21 + i))
            .collect();
        let lin_d_symdiff_55 = format!("(?i:[{}\\x21])", r"\D~~".repeat(55));
        let lin_d_cancel_64: String = (0u8..64)
            .map(|i| format!("(?i:[\\D--\\D\\x{:02x}])", 0x21 + i))
            .collect();
        let neg_cc_64_lin: String = (0u8..64)
            .map(|i| format!("(?i:[\\P{{Cc}}\\x{:02x}])", 0x21 + i))
            .collect();
        let range_all_20: String = (0u8..20)
            .map(|i| format!("(?i:[\\x00-\\u{{10ffff}}\\x{:02x}])", 0x21 + i))
            .collect();
        let fcomp3_pat = format!("(?!X)(?i:[{}\\p{{Any}}])(?!Y)", r"\p{Any}~~".repeat(53));
        let fancy_any_60_easy = format!("(?!X)(?i:[{}])", r"\p{Any}".repeat(60));
        let h_f1_pat = format!("(?<=\\b((?i:[{}--\\w])?))", r"[\w]".repeat(122));
        let h_f2_pat = format!("(?<=((?i:[{}--\\w])?))", r"[\w]".repeat(121));
        let h_f3_pat = format!(
            "(?<=\\b((?i:[{}--\\p{{Any}}])?))",
            r"[\p{Cased}]".repeat(44)
        );
        let h_f4_pat = format!("(?=a)(?i:[{}])", r"[\w]".repeat(124));
        let h_f5_pat = format!("(?<=\\b((?i:[{}--\\w])?))", r"[\p{LC}]".repeat(61));
        let h_l1_pat = format!("(?i:[{}])", r"[\w]".repeat(255));
        let h_l2_pat = format!("(?i:[{}--\\w])", r"[\w]".repeat(254));
        let h_l3_pat: String = (0u8..50)
            .map(|i| format!("(?i:[\\p{{L}}--\\p{{L}}&&\\x{:02x}])", 0x21 + i))
            .collect();
        let rt_fancy_repeat_pl = format!("(?!X){}(?!Y)", r"(?i:\p{L})".repeat(16));
        let rt_fancy_zero_rep = format!("(?!X)(?:(?i:[{}])){{0}}", r"\p{Any}".repeat(10));
        // Iter 7: Interior-gap bridge range-merging, nested-bracket re-unfolding, and
        // BackwardsDelegate multi-parse / capture-extraction regression vectors
        let push_chunked_range = |out: &mut String, start: u32, end: u32| {
            let mut cur = start;
            while cur <= end {
                let hi = cur.saturating_add(4_096).min(end);
                out.push(char::from_u32(cur).expect("valid start char"));
                out.push('-');
                out.push(char::from_u32(hi).expect("valid end char"));
                cur = hi + 1;
            }
        };
        let all4 = {
            let mut s = String::new();
            s.push('\u{2D2D}');
            push_chunked_range(&mut s, 0x2D2E, 0xA63F);
            s.push('\u{ABBF}');
            push_chunked_range(&mut s, 0xABC0, 0xD7FF);
            push_chunked_range(&mut s, 0xE000, 0xFB04);
            s.push('\u{FB05}');
            s.push('\u{118DF}');
            push_chunked_range(&mut s, 0x118E0, 0x16E3F);
            s.push('\u{16E7F}');
            push_chunked_range(&mut s, 0x16E80, 0x1E8FF);
            assert_eq!(s.len(), 234);
            s
        };
        let fancy_gaps = {
            let mut s = String::new();
            s.push('\u{2D2D}');
            push_chunked_range(&mut s, 0x2D2E, 0xA63F);
            s.push('\u{ABBF}');
            push_chunked_range(&mut s, 0xABC0, 0xD7FF);
            push_chunked_range(&mut s, 0xE000, 0xFB04);
            s.push('\u{FB05}');
            s.push('\u{16E7F}');
            push_chunked_range(&mut s, 0x16E80, 0x18E81);
            assert_eq!(s.len(), 122);
            s
        };
        let f_han = {
            let mut s = String::new();
            s.push('\u{2D2D}');
            push_chunked_range(&mut s, 0x2D2E, 0x4E00);
            s.push_str(r"\p{Han}");
            push_chunked_range(&mut s, 0xA000, 0xA640);
            s.push('\u{ABBF}');
            push_chunked_range(&mut s, 0xABC0, 0xD7FF);
            push_chunked_range(&mut s, 0xE000, 0xFB04);
            s.push('\u{FB05}');
            s.push('\u{118DF}');
            push_chunked_range(&mut s, 0x118E0, 0x158E3);
            assert!(s.len() <= MAX_FANCY_CHAR_CLASS_BYTES - 2);
            s
        };
        let cls8 = {
            let mut s = String::new();
            for (lo, hi) in [
                (0x0041u32, 0x103bu32),
                (0x103d, 0x2037),
                (0x2d2d, 0x3d27),
                (0x9646, 0xa640),
                (0xabbf, 0xbbb9),
                (0xeb0b, 0xfb05),
                (0x118df, 0x128d9),
                (0x15e46, 0x16e40),
            ] {
                s.push(char::from_u32(lo).expect("valid lo"));
                s.push('-');
                s.push(char::from_u32(hi).expect("valid hi"));
            }
            assert!(s.len() <= MAX_FANCY_CHAR_CLASS_BYTES - 2);
            s
        };
        let h1k_only_a = props_of("a".repeat(1_024));
        let lin_all4_nest3 = format!("(?i:[a[a[a[{all4}]]]])");
        let lin_all4_flat = format!("(?i:[{all4}])");
        let fancy_lb_cap_gaps_nest1 = format!("(?<=((?i:[a[{fancy_gaps}]])?))");
        let fancy_lb_cap_gaps_flat = format!("(?<=((?i:[{fancy_gaps}])?))");
        let fancy_lb_cap_han_gaps = format!("(?<=((?i:[{f_han}])?))");
        let fancy_alt_fallthrough = format!("(?!X)(?:(?i:[a[{fancy_gaps}]])|b)");
        let d30_a12 = format!("(?<=((?i:[{cls8}])a{{0,12}}))Z");
        let d30_a8 = format!("(?<=((?i:[{cls8}])a{{0,8}}))Z");
        let d19c = format!("(?<=((?i:[{cls8}])a{{0,8}}))aZ");
        let d17 = format!("(?<=((?i:[{cls8}]){{1,8}}))(?<=([a-z\u{00c0}-\u{024f}]{{1,20}}))Z");
        let d13_rep8 = format!("(?<=((?i:[{cls8}]){{1,8}}))Z");
        let d1_1k = format!("(?<=((?i:[{cls8}])a{{0,32}}))Z");

        // Master adversarial table: EVERY SINGLE entry MUST finish `< 50 ms` (in BOTH debug AND release!)
        // and fail closed `(false, false)` whenever `expect_fail_closed == true`.
        let attack_matrix: Vec<(&str, String, &PropertyMap, bool)> = vec![
            // Iter 4 Challenger 1 & 2 Fancy Counterexamples (CX1–CX4, C1–C5)
            ("CX1", r"(?!X)(?i:[ks]*k[ks]{0,32}[ks]{0,24}Z)".into(), &h1k_ks_80, true),
            ("CX2", "(?!X)(?i:[ks\u{03c3}]*k[ks\u{03c3}]{0,32}[ks\u{03c3}]{0,24}Z)".into(), &h1k_ks_80, true),
            ("CX3", r"(?=k)(?i:[ks]*k[ks]{0,32}[ks]{0,25}Z)".into(), &h1k_ks_80, true),
            ("CX4", r"(?!X)[ab]*a[ab]{0,32}[ab]{0,24}Z".into(), &h1k_ab_80, true),
            ("C1", "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{1,24}Z".into(), &utf8_1k_a90_2b, true),
            ("C2", "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{25}Z".into(), &utf8_1k_a90_2b, true),
            ("C3", "^(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{03ff}]*a[a-z\u{00c0}-\u{03ff}]{19}Z".into(), &utf8_1k_a90_2b, true),
            ("C4", r"^(a+?)(a+?)\1[ab\p{Greek}]*a[ab\p{Greek}]{13}Z".into(), &utf8_1k_a90_greek, true),
            ("C5", "(a+?)(a+?)\\1(?i)[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{24}Z".into(), &utf8_1k_a90_2b, true),
            // Iter 4 Challenger 1 & 2 Linear De Bruijn Counterexamples (CX5–CX8, C7–C14)
            ("CX5_ab50", r"([ab]{0,125})+a([ab]{0,124})+Z".into(), &h16k_ab_50, true),
            ("CX5_db", r"([ab]{0,125})+a([ab]{0,124})+Z".into(), &db16k, true),
            ("CX6_C12_ab80", r"[ab]*a[ab]{1,128}[ab]{1,123}Z".into(), &h16k_ab_80, true),
            ("CX6_C12_db", r"[ab]*a[ab]{1,128}[ab]{1,123}Z".into(), &db16k, true),
            ("CX7_ab50", r"[ab]*a[ab]{128}[ab]{123}Z".into(), &h16k_ab_50, true),
            ("CX7_db", r"[ab]*a[ab]{128}[ab]{123}Z".into(), &db16k, true),
            ("CX8", r"(?i:[ks]*k[ks]{1,60}[ks]{1,60}Z)".into(), &h16k_ks_50, true),
            ("C7", r"[ab]*a([ab]{1,16}){1,15}Z".into(), &db16k, true),
            ("C8", r"[ab]*a([ab]{0,16}){1,15}Z".into(), &db16k, true),
            ("C9", r"[ab]*a([ab]{1,125}){1,2}Z".into(), &db16k, true),
            ("C10", "[\u{0000}-\u{07ff}]*a([\u{0000}-\u{07ff}]{1,16}){1,15}Z".into(), &utf8_16k_2b_nomatch, true),
            ("C11", r"[ab]*a[ab]{125}[ab]{125}Z".into(), &db16k, true),
            ("C13", r"[ab]*a[ab]{63}[ab]{63}[ab]{63}[ab]{62}Z".into(), &db16k, true),
            ("C14", r"[ab]*a[ab]{128}Z".into(), &db16k, true),
            // Explorer 1 Linear Red-Team Attacks (E1–E4)
            ("E1", e1_pat, &e1_haystack, true),
            ("E2", e2_pat, &e1_haystack, true),
            ("E3", r"\b[ab]*a[ab]{1,128}[ab]{1,123}Z".into(), &quit_bypass_16k, true),
            ("E4_repeat", e4_pat_repeat, &h16k_ab_50, true),
            ("E4_class", e4_pat_huge_class, &h16k_ab_50, true),
            ("E4_distinct_unicode", e4_pat_distinct_unicode, &h16k_ab_50, true),
            // Explorer 2 Newly Discovered Fancy Bombs (NEW-1..NEW-7)
            ("NEW1_CapSlots", "^(a+?)(a+?)\\1([a-z\u{00c0}-\u{024f}]+)([a-z\u{00c0}-\u{024f}]+)([a-z\u{00c0}-\u{024f}]+)([a-z\u{00c0}-\u{024f}]+)Y".into(), &utf8_1k_a90_2b, true),
            ("NEW2_UnicodeWB", "^(a+?)(a+?)\\1\\b[a-z\u{00c0}-\u{024f}]+a[a-z\u{00c0}-\u{024f}]{1,16}Y".into(), &utf8_1k_a90_2b, true),
            ("NEW3_CaseiBR", r"(?i)^(.+?)(.+?)\1\1\1\1Z".into(), &h1k_casei_br, true),
            ("NEW4_ClassSeq", r"^(a+?)(a+?)\1(é)?(é)?(é)?(é)?\w+Z".into(), &h1k_class_seq, true),
            ("NEW5_AtomicRep", r"^(a+?)(a+?)\1(?>(\w+)(?=.))Z".into(), &h1k_atomic_rep, true),
            ("NEW6a_VarLB", r"(?<=(?i:[ks]{0,16}k[ks]{0,16}))Z".into(), &h1k_ks_80, true),
            ("NEW6b_HardVarLB", r"(?<=\b(?i:[ks]{0,16}k[ks]{0,16}))Z".into(), &h1k_ks_80, true),
            ("NEW7_ClassSeqScan", r"^(a+?)(a+?)\1\w+!".into(), &h1k_class_seq, true),
            // Explorer 3 N1–N3 + R1–R6
            ("N1_CJK", "^(a+?)(a+?)\\1[\u{4e00}-\u{9fff}a]*a[\u{4e00}-\u{9fff}a]{1,16}Z".into(), &utf8_1k_3b_cjk, true),
            ("N2_Deseret", "(?!X)(?i:[\u{10400}-\u{10427}a]*a[\u{10400}-\u{10427}a]{0,16}Z)".into(), &utf8_1k_4b_deseret, true),
            ("N3_UnicodeL", r"(?!X)\p{L}*a\p{L}{1,16}Z".into(), &utf8_1k_a90_2b, true),
            ("R1_HighStride", r"[a-zA-Z0-9]*a[a-zA-Z0-9]{0,60}Z".into(), &high_stride_16k, true),
            ("R2a_QuitBypass", r"\b[ab]*a([ab]{1,16}){1,15}Z".into(), &quit_bypass_16k, true),
            ("R2b_QuitUnicodeL", r"\b\p{L}*a\p{L}{1,20}Z".into(), &quit_bypass_16k, true),
            ("R3a_CapDelegate", r"^(a+?)(a+?)(?:([ab]*a[ab]{1,20}))\1Z".into(), &h1k_a90_ab_80, true),
            ("R3b_CapDelegateCasei", r"^(a+?)(a+?)(?:(?i:[ks]*k[ks]{0,16}))(k)\1Z".into(), &h1k_a90_ks_80, true),
            ("R4_VarLB_AB", r"(?<=[ab]{0,16}a[ab]{0,16})Z".into(), &h1k_ab_80, true),
            ("R5a_PureVM_Dot", r"^(a+?)(a+?)\1.*Z".into(), &h1k_a, true),
            ("R5b_PureVM_Casei", r"(?i)^([ks]+?)([ks]+?)\1[ks]*Z".into(), &h1k_ks_80_bang, true),
            ("R5c_PureVM_Word", r"^(a+?)(a+?)\1\w*Z".into(), &utf8_1k_a90_2b_bang, true),
            ("R6_HighDegUnion", r"(a|a|a|a|a|a|a|a)*a(a|a|a|a){20}Z".into(), &db16k, false),
            // Iter 6 Fix #1: BackrefExistsCondition hard-divergence regression suite
            ("BEX1", r"(?(1)W|)((?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))".into(), &h1k_ks_80, true),
            ("BEX2", "(?(1)W|)((?i:[ks\u{03c3}]*k[ks\u{03c3}]{0,32}[ks\u{03c3}]{0,24}Z))".into(), &h1k_ks_80, true),
            ("BEX6", r"(?(1)W|)((?i:[ks]*k[ks]{0,32}[ks]{0,24}))Z".into(), &h1k_ks_80, true),
            ("BEX8", r"(?(<g>)W|)(?<g>(?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))".into(), &h1k_ks_80, true),
            ("BEX9", r"(?(1)W|)([ab]*a[ab]{0,32}[ab]{0,24}Z)".into(), &h1k_ab_80, true),
            ("BEX_C1", "(?(1)W|)((?i:[a-z\u{00c0}-\u{024f}]*a[a-z\u{00c0}-\u{024f}]{1,24}Z))".into(), &h1k_ab_80, true),
            ("BX1", r"(?(1)x|)([ab]*a[ab]{0,32}[ab]{0,24}Z)".into(), &h1k_ab_80, true),
            ("BX2", r"(?(1)x|)((?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))".into(), &h1k_ks_80, true),
            ("BX12", "(?(1)x|)((?i:[ks\u{03c3}]*k[ks\u{03c3}]{0,32}[ks\u{03c3}]{0,24}Z))".into(), &h1k_ks_80, true),
            ("BX14", r"(?(<g>)x|)(?<g>(?i:[ks]*k[ks]{0,32}[ks]{0,24}Z))".into(), &h1k_ks_80, true),
            // Iter 6 Fix #2: Pre-HIR Unicode case-fold & fancy hard-delegate compile bombs
            ("A1", a1_pat.clone(), &h16k_ab_50, true),
            ("A1b_None", a1_pat, &empty_props, true),
            ("P1b", p1b_pat, &h16k_ab_50, true),
            ("P1c", p1c_pat, &h16k_ab_50, true),
            ("P1d", p1d_pat, &h16k_ab_50, true),
            ("A5", a5_pat, &utf8_1k_a90_2b, true),
            ("A6", a6_pat, &utf8_1k_a90_2b, true),
            ("P2a", p2a_pat, &utf8_1k_a90_2b, true),
            ("P2e", p2e_pat, &utf8_1k_a90_2b, true),
            ("E4_cancel_any_48", e4_cancel_any_48, &h1_a, true),
            ("E4_cancel_64", e4_cancel_64, &h1_a, true),
            ("PLAIN_casei_Any_x140", plain_casei_any_140, &h1_a, true),
            ("PLAIN_Any_x10", plain_any_10, &h1_a, true),
            ("PLAIN_Any_64_lin", plain_any_64_lin, &h1_a, true),
            ("LIN_D_symdiff_55", lin_d_symdiff_55.clone(), &h1_a, true),
            ("LIN_D_symdiff_55_None", lin_d_symdiff_55, &empty_props, true),
            ("LIN_D_cancel_64", lin_d_cancel_64, &h1_a, true),
            ("NEG_Cc_64_lin", neg_cc_64_lin, &h1_a, true),
            ("1x_casei_pAny", r"(?i:\p{Any})".into(), &h1_a, true),
            ("1x_casei_range_all", r"(?i:[\x00-\u{10ffff}])".into(), &h1_a, true),
            ("20x_casei_range_all", range_all_20, &h1_a, true),
            ("FCOMP3", fcomp3_pat, &h1k_a, true),
            ("FANCY_Any_x60_easy", fancy_any_60_easy, &h1_a, true),
            ("H_F1", h_f1_pat.clone(), &h1_a, true),
            ("H_F1_None", h_f1_pat, &empty_props, true),
            ("H_F2", h_f2_pat, &h1_a, true),
            ("H_F3", h_f3_pat, &h1_a, true),
            ("H_F4", h_f4_pat, &h1_a, true),
            ("H_F5", h_f5_pat, &h1_a, true),
            ("H_L1", h_l1_pat, &h1_a, true),
            ("H_L2", h_l2_pat, &h1_a, true),
            ("H_L3", h_l3_pat, &h1_a, true),
            // Additional Iter 6 red-team Pre-HIR edge vectors
            ("RT_nested_neg", r"(?i:[[^a]])".into(), &h1_a, true),
            ("RT_neg_ascii", r"(?i:[[:^digit:]])".into(), &h1_a, true),
            ("RT_wb_other", r"(?i:\p{wb=Other})".into(), &h1_a, true),
            ("RT_gcb_xx", r"(?i:\p{gcb=XX})".into(), &h1_a, true),
            ("RT_age_16", r"(?i:\p{Age:16.0})".into(), &h1_a, true),
            ("RT_print", r"(?i:\p{Print})".into(), &h1_a, true),
            ("RT_fancy_repeat_pL", rt_fancy_repeat_pl, &h1_a, true),
            ("RT_fancy_zero_rep", rt_fancy_zero_rep, &h1_a, true),
            ("RT_fancy_hard_varlb_w", r"(?<=\b((?i:[\w])?))".into(), &h1_a, true),
            ("RT_casei_inline_flag", r"(?i)[\p{Any}]".into(), &h1_a, true),
            ("RT_casei_alt_bleed", r"(?i)a|[\p{Any}]".into(), &h1_a, true),
            ("RT_unicode_not_eq", r"(?i:[\p{scx!=Katakana}])".into(), &h1_a, true),
            // Iter 6 Fix #3: Debug headroom boundary cases (incl. small-NFA De Bruijn k=11..16)
            ("L_DB_k11", r"[ab]*a[ab]{11}Z".into(), &db16k, true),
            ("L_DB_k12", r"[ab]*a[ab]{12}Z".into(), &db16k, true),
            ("E3_quit_end_k16", r"\b[ab]*a[ab]{16}Z".into(), &quit_end_16k, true),
            ("FCAP1_nononepass", r"^(a+?)(a+?)\1([ab]*a[ab]{1,20})([ab]*a[ab]{1,20})Z".into(), &h1k_a90_ab_80, true),
            ("FCAP_tuned_10", r"^(a+?)(a+?)\1([ab]*a[ab]{1,10})([ab]*a[ab]{1,10})Z".into(), &h1k_a90_ab_80, true),
            // Iter 7: Interior-gap bridge range-merging, nested-bracket re-unfolding & BackwardsDelegate multi-parse
            ("LIN_ALL4_NEST3_1B", lin_all4_nest3.clone(), &h1_a, true),
            ("LIN_ALL4_NEST3_NONE", lin_all4_nest3, &empty_props, true),
            ("LIN_ALL4_FLAT_1B", lin_all4_flat, &h1_a, true),
            ("FANCY_LB_CAP_GAPS_NEST1_1B", fancy_lb_cap_gaps_nest1.clone(), &h1_a, true),
            ("FANCY_LB_CAP_GAPS_NEST1_NONE", fancy_lb_cap_gaps_nest1, &empty_props, true),
            ("FANCY_LB_CAP_GAPS_FLAT_1B", fancy_lb_cap_gaps_flat, &h1_a, true),
            ("FANCY_LB_CAP_HAN_GAPS_1B", fancy_lb_cap_han_gaps, &h1_a, true),
            ("FANCY_ALT_FALLTHROUGH_1B", fancy_alt_fallthrough, &h1_a, true),
            ("D30_a12", d30_a12, &h1k_only_a, true),
            ("D30_a8", d30_a8, &h1k_only_a, true),
            ("D19c", d19c, &h1k_only_a, true),
            ("D17_1B", d17.clone(), &h1_a, true),
            ("D17_None", d17, &empty_props, true),
            ("D13_rep8_1B", d13_rep8, &h1_a, true),
            ("D1_1k", d1_1k, &h1k_only_a, true),
            ("LATIN_CI_A17_1K", "(?<=((?i:[a-z\u{00c0}-\u{024f}])a{0,17}))Z".into(), &h1k_only_a, false),
        ];

        let mut worst: (&str, std::time::Duration) = ("none", std::time::Duration::ZERO);
        let mut iter7_worst: (&str, std::time::Duration) = ("none", std::time::Duration::ZERO);
        for (id, pat, props, expect_fail_closed) in &attack_matrix {
            let start_re = Instant::now();
            let r_match = match_property_filter(&mk("s", pat, PropertyOperator::Regex), props, now);
            let elapsed_re = start_re.elapsed();

            let start_nre = Instant::now();
            let nr_match =
                match_property_filter(&mk("s", pat, PropertyOperator::NotRegex), props, now);
            let elapsed_nre = start_nre.elapsed();

            let pair_max = elapsed_re.max(elapsed_nre);
            if pair_max > worst.1 {
                worst = (id, pair_max);
            }
            if (id.starts_with("LIN_ALL4_")
                || id.starts_with("FANCY_LB_CAP_")
                || *id == "FANCY_ALT_FALLTHROUGH_1B"
                || id.starts_with("D30_")
                || *id == "D19c"
                || id.starts_with("D17_")
                || *id == "D13_rep8_1B"
                || *id == "D1_1k")
                && pair_max > iter7_worst.1
            {
                iter7_worst = (id, pair_max);
            }

            let limit_ms: u128 = if cfg!(debug_assertions) { 50 } else { 10 };
            assert!(
                elapsed_re.as_millis() < limit_ms,
                "Attack {id} (Regex) took {elapsed_re:?} (>= {limit_ms}ms)"
            );
            assert!(
                elapsed_nre.as_millis() < limit_ms,
                "Attack {id} (NotRegex) took {elapsed_nre:?} (>= {limit_ms}ms)"
            );
            assert!(!(r_match && nr_match), "Attack {id} returned (true, true)!");
            if *expect_fail_closed {
                assert!(
                    !r_match && !nr_match,
                    "Attack {id} expected fail-closed (false, false), got ({r_match}, {nr_match})"
                );
            }
        }
        println!(
            "attack_matrix_peak: count={} worst_id={} worst={:?} iter7_pre_hir_worst_id={} iter7_pre_hir_worst={:?}",
            attack_matrix.len(),
            worst.0,
            worst.1,
            iter7_worst.0,
            iter7_worst.1
        );

        // --- Deep Nesting / Stack Overflow Suite on a 2 MiB Stack Thread ---
        let nesting_cases = vec![
            format!("{}a{}", "(".repeat(2_048), ")".repeat(2_048)),
            "(?:".repeat(1_000),
            "(|".repeat(1_000),
            "[".repeat(2_000),
            "(?=".repeat(500),
            "(?>".repeat(500),
        ];
        let h_small = props_of("a".repeat(64));
        let handle = std::thread::Builder::new()
            .stack_size(2 * 1024 * 1024)
            .spawn(move || {
                for pat in nesting_cases {
                    for op in [PropertyOperator::Regex, PropertyOperator::NotRegex] {
                        let start = Instant::now();
                        let matched = match_property_filter(
                            &PropertyFilter {
                                key: "s".into(),
                                value: Some(json!(pat)),
                                operator: op,
                                filter_type: PropertyFilterType::Person,
                                negation: false,
                                group_type_index: None,
                            },
                            &h_small,
                            now,
                        );
                        let elapsed = start.elapsed();
                        assert!(elapsed.as_millis() < 50, "nesting {op:?} took {elapsed:?}");
                        assert!(
                            !matched,
                            "deeply nested pattern must fail closed for {op:?}"
                        );
                    }
                }
            })
            .expect("spawn 2 MiB stack thread");
        handle
            .join()
            .expect("nesting thread must not stack overflow");

        // --- Complete Legitimate Compatibility Matrix (L1–L14 + F1–F8) ---
        let unicode_16k_words = "Привет мир Ελληνικά 日本語_42 ".repeat(300);
        assert!(unicode_16k_words.len() <= MAX_REGEX_HAYSTACK_LEN);
        let legit_pairs: Vec<(&str, &str, serde_json::Value, bool)> = vec![
            // Linear L1–L13
            ("L1_pos", r"^\w+$", json!("hello_мир_42"), true),
            ("L1_neg", r"^\w+$", json!("hello world"), false),
            ("L2_pos", r"^\p{L}+\d+$", json!("Ελληνικά2026"), true),
            ("L2_pos_cjk", r"^\p{L}+\d+$", json!("日本語1"), true),
            ("L2_neg", r"^\p{L}+\d+$", json!("123abc"), false),
            (
                "L3_pos",
                r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
                json!("550e8400-e29b-41d4-a716-446655440000"),
                true,
            ),
            (
                "L3_neg",
                r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
                json!("550e8400-e29b-41d4-a716-44665544000g"),
                false,
            ),
            (
                "L4_pos",
                r"^[0-9a-f]{64}$",
                json!("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
                true,
            ),
            (
                "L4_neg",
                r"^[0-9a-f]{64}$",
                json!("e3b0c44298fc1c14"),
                false,
            ),
            (
                "L5_pos",
                r"^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$",
                json!("alice+tag@sub.example.com"),
                true,
            ),
            (
                "L5_neg",
                r"^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$",
                json!("alice@localhost"),
                false,
            ),
            ("L6_pos", r"(?i:pro|enterprise)", json!("ENTERPRISE"), true),
            ("L6_neg", r"(?i:pro|enterprise)", json!("starter"), false),
            (
                "L7_pos",
                r"^/api/v[0-9]+/.*$",
                json!("/api/v2/flags/evaluate"),
                true,
            ),
            (
                "L7_neg",
                r"^/api/v[0-9]+/.*$",
                json!("/api/vx/flags"),
                false,
            ),
            ("L8_eoi_pos", r"\.com$", json!("value.com"), true),
            ("L8_eoi_neg", r"\.com$", json!("value.org"), false),
            ("L8_empty_pos", r"^$", json!(""), true),
            ("L8_empty_neg", r"^$", json!("x"), false),
            ("L8_bare_dollar", r"$", json!("abc"), true),
            ("L9_num_coerce", r"3", json!(123), true),
            ("L9_exact_num", r"4", json!(4), true),
            ("L10_wb_unicode_pos", r"\b\w+\b", json!("!!мир_42!!"), true),
            ("L10_wb_unicode_neg", r"\b\w+\b", json!("---"), false),
            ("L10_wb_cyr_pos", r"\bмир\b", json!("привет мир!"), true),
            ("L10_wb_cyr_neg", r"\bмир\b", json!("мирный"), false),
            (
                "L10_wb_16k_unicode",
                r"\b\w+\b",
                json!(unicode_16k_words),
                true,
            ),
            ("L11_emoji_pos", r"🚀.*🎉", json!("🚀flag🎉"), true),
            ("L11_emoji_neg", r"🚀.*🎉", json!("🚀flag"), false),
            (
                "L12_posthog_email",
                r"^[\w.+-]+@[\w.-]+\.(com|org)$",
                json!("u@posthog.org"),
                true,
            ),
            (
                "L12_posthog_region",
                r"^(us|eu|ap)-(east|west)-[0-9]+$",
                json!("eu-west-1"),
                true,
            ),
            (
                "L13_exact_16k_pos",
                r"^a+$",
                json!("a".repeat(MAX_REGEX_HAYSTACK_LEN)),
                true,
            ),
            (
                "L13_exact_16k_neg",
                r"^a+$",
                json!(format!("{}b", "a".repeat(MAX_REGEX_HAYSTACK_LEN - 1))),
                false,
            ),
            // Fancy F1–F8
            (
                "F1_pos_1k",
                r"^(?!admin).*$",
                json!("a".repeat(MAX_FANCY_HAYSTACK_LEN)),
                true,
            ),
            (
                "F1_neg_1k",
                r"^(?!admin).*$",
                json!(format!("admin{}", "a".repeat(MAX_FANCY_HAYSTACK_LEN - 5))),
                false,
            ),
            (
                "F2_pos_900",
                r"(?<=v)\d+",
                json!(format!("{}v42", "x".repeat(900))),
                true,
            ),
            (
                "F2_pos_1020",
                r"(?<=v)\d+",
                json!(format!("{}v42", "a".repeat(1_020))),
                true,
            ),
            (
                "F2_pos_unicode_510",
                r"(?<=v)\d+",
                json!(format!("{}v42", "é".repeat(510))),
                true,
            ),
            (
                "F2_neg_1k",
                r"(?<=v)\d+",
                json!("x".repeat(MAX_FANCY_HAYSTACK_LEN)),
                false,
            ),
            (
                "F3_pos_1k",
                r"(?<=a{1,10})X",
                json!(format!("{}aaaaaaaaaaX", "b".repeat(1_013))),
                true,
            ),
            ("F3_neg", r"(?<=a{1,10})X", json!("bX"), false),
            ("F4_ascii_pos", r"^(\w+)-\1$", json!("foo-foo"), true),
            ("F4_ascii_neg", r"^(\w+)-\1$", json!("foo-bar"), false),
            (
                "F4_unicode_pos",
                r"^(\w+)-\1$",
                json!("мир_42-мир_42"),
                true,
            ),
            (
                "F4_unicode_neg",
                r"^(\w+)-\1$",
                json!("мир_42-мир_43"),
                false,
            ),
            (
                "F4_casei_unicode_pos",
                r"(?i)^(\w+)-\1$",
                json!("Привет-ПРИВЕТ"),
                true,
            ),
            (
                "F4_casei_unicode_neg",
                r"(?i)^(\w+)-\1$",
                json!("Привет-МИР"),
                false,
            ),
            ("F5_pos_la", r"foo(?=bar)", json!("foobar123"), true),
            ("F5_neg_la", r"foo(?=bar)", json!("foobaz"), false),
            ("F5_pos_nla", r"foo(?!bar)", json!("foobaz"), true),
            ("F5_neg_nla", r"foo(?!bar)", json!("foobar"), false),
            ("F6_pos_lb", r"(?<=foo)bar", json!("123foobar456"), true),
            ("F6_neg_lb", r"(?<=foo)bar", json!("bazbar"), false),
            ("F6_pos_nlb", r"(?<!foo)bar", json!("bazbar"), true),
            ("F6_neg_nlb", r"(?<!foo)bar", json!("foobar"), false),
            (
                "F7_posthog_br_pos",
                r"\b(\w+)\s+\1\b",
                json!("this is is a test"),
                true,
            ),
            (
                "F7_posthog_br_neg",
                r"\b(\w+)\s+\1\b",
                json!("hello world"),
                false,
            ),
            (
                "F7_posthog_tag_pos",
                r"<(\w+)>.*</\1>",
                json!("<div>content</div>"),
                true,
            ),
            (
                "F7_posthog_tag_neg",
                r"<(\w+)>.*</\1>",
                json!("<div>content</span>"),
                false,
            ),
            (
                "F8_deny_list_pos",
                r"^(?!admin|root|sys)[a-z0-9_-]{3,32}$",
                json!("alice_01"),
                true,
            ),
            (
                "F8_deny_list_neg",
                r"^(?!admin|root|sys)[a-z0-9_-]{3,32}$",
                json!("root_01"),
                false,
            ),
            (
                "F8_multi_la_pos",
                r"^(?!test_)(?=.*_prod$)[a-z0-9_]+$",
                json!("app_prod"),
                false,
            ),
            // Additional Iter 6 legitimate compatibility cases (casei classes, set ops, POSIX, atomic, conditionals)
            (
                "L6_class_pos",
                r"(?i:[a-z0-9_-]+)",
                json!("Pro_Tier-2"),
                true,
            ),
            ("L6_class_neg", r"(?i:[a-z0-9_-]+)", json!("!!!"), false),
            ("L6_pL_pos", r"(?i:\p{L}+)", json!("Ελληνικά"), true),
            ("L6_pL_neg", r"(?i:\p{L}+)", json!("12345"), false),
            ("L6_w_class_pos", r"(?i:[\w.+-]+)", json!("alice+1"), true),
            ("L6_w_class_neg", r"(?i:[\w.+-]+)", json!("   "), false),
            ("L6_neg_ascii_pos", r"(?i:[^a]+)", json!("bcd"), true),
            ("L6_neg_ascii_neg", r"(?i:[^a]+)", json!("AAA"), false),
            (
                "L6_standalone_S_pos",
                r"(?i)^prefix\S+$",
                json!("PREFIX_123"),
                true,
            ),
            (
                "L6_standalone_S_neg",
                r"(?i)^prefix\S+$",
                json!("PREFIX 123"),
                false,
            ),
            ("L12_set_op_pos", r"[a-z&&[^aeiou]]", json!("b"), true),
            ("L12_set_op_neg", r"[a-z&&[^aeiou]]", json!("a"), false),
            ("L12_posix_pos", r"^[[:alpha:]]+$", json!("Hello"), true),
            ("L12_posix_neg", r"^[[:alpha:]]+$", json!("Hello1"), false),
            (
                "L12_iso_date_pos",
                r"^\d\d\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ$",
                json!("2026-12-21T08:00:00.123Z"),
                true,
            ),
            (
                "L12_iso_date_neg",
                r"^\d\d\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ$",
                json!("2026-12-21"),
                false,
            ),
            ("F8_atomic_pos", r"(?>ab|a)c", json!("abc"), true),
            ("F8_atomic_pos2", r"(?>ab|a)c", json!("ac"), true),
            ("F8_cond_pos1", r"(a)?(?(1)b|c)", json!("ab"), true),
            ("F8_cond_pos2", r"(a)?(?(1)b|c)", json!("c"), true),
            (
                "F8_cond_neg_unanchored",
                r"(a)?(?(1)b|c)",
                json!("ad"),
                false,
            ),
            (
                "F8_cond_neg_anchored",
                r"^(a)?(?(1)b|c)$",
                json!("ac"),
                false,
            ),
            // Iter 7 legitimate compatibility checks (BackwardsDelegate casei + single-scalar non-ASCII brackets)
            (
                "F8_lb_fixed_casei_pL_pos",
                r"(?<=(?i:\p{L}))\d+",
                json!("Привет42"),
                true,
            ),
            (
                "F8_vlb_casei_cyrillic_pos",
                r"(?<=(?i:\p{Cyrillic})a?)\d+",
                json!("Привет42"),
                true,
            ),
            (
                "F8_vlb_casei_cyrillic_neg",
                r"(?<=(?i:\p{Cyrillic})a?)\d+",
                json!("---42"),
                false,
            ),
            (
                "F8_vlb_cap_latin_pos",
                "(?<=((?i:[a-z\u{00c0}-\u{024f}])a{0,8}))Z",
                json!("ÉaaaZ"),
                true,
            ),
            (
                "F8_vlb_cap_latin_neg",
                "(?<=((?i:[a-z\u{00c0}-\u{024f}])a{0,8}))Z",
                json!("123Z"),
                false,
            ),
            (
                "F8_fwd_casei_pL_bracket_pos",
                r"(?!X)(?i:[\p{L}])",
                json!("Ελληνικά"),
                true,
            ),
            (
                "F8_fwd_casei_w_bracket_pos",
                r"(?!X)(?i:[\w.+-])",
                json!("alice+1"),
                true,
            ),
            (
                "L6_single_nonascii_bracket_pos",
                "(?i:[é]+)",
                json!("Éé"),
                true,
            ),
            (
                "L6_single_nonascii_bracket_neg",
                "(?i:[é]+)",
                json!("abc"),
                false,
            ),
            (
                "L6_neg_single_nonascii_bracket_pos",
                "(?i:[^é]+)",
                json!("abc"),
                true,
            ),
            (
                "L6_neg_single_nonascii_bracket_neg",
                "(?i:[^é]+)",
                json!("Éé"),
                false,
            ),
        ];

        for (id, pat, val, expected_match) in legit_pairs {
            // Note: `F8_multi_la_pos` uses unbounded `.*` inside a lookahead, which Ratata intentionally
            // disallows for ReDoS safety -> verify fail-closed `(false, false)` for it!
            let mut props = PropertyMap::new();
            props.insert("v".into(), val);
            let r = match_property_filter(&mk("v", pat, PropertyOperator::Regex), &props, now);
            let nr = match_property_filter(&mk("v", pat, PropertyOperator::NotRegex), &props, now);
            if id == "F8_multi_la_pos" {
                assert!(
                    !r && !nr,
                    "{id} has unbounded lookahead and must fail closed"
                );
            } else {
                assert_eq!(r, expected_match, "Regex mismatch on {id} ({pat})");
                assert_eq!(nr, !expected_match, "NotRegex mismatch on {id} ({pat})");
            }
        }

        // L14: Missing / null / object property matrix (valid vs invalid/over-limit patterns)
        let mut missing_props = PropertyMap::new();
        missing_props.insert("null_prop".into(), serde_json::Value::Null);
        missing_props.insert("obj_prop".into(), json!({"nested": 1}));
        for key in ["absent", "null_prop", "obj_prop"] {
            assert!(!match_property_filter(
                &mk(key, r"^a+$", PropertyOperator::Regex),
                &missing_props,
                now
            ));
            assert!(match_property_filter(
                &mk(key, r"^a+$", PropertyOperator::NotRegex),
                &missing_props,
                now
            ));
            assert!(!match_property_filter(
                &mk(key, r"^(?!admin).*$", PropertyOperator::Regex),
                &missing_props,
                now
            ));
            assert!(match_property_filter(
                &mk(key, r"^(?!admin).*$", PropertyOperator::NotRegex),
                &missing_props,
                now
            ));
            // Invalid / over-NFA-limit patterns MUST fail closed (false, false) even when property is missing!
            for bad_pat in ["[unclosed", "a{8000}X", r"(?!X)\p{L}*a\p{L}{1,16}Z"] {
                assert!(!match_property_filter(
                    &mk(key, bad_pat, PropertyOperator::Regex),
                    &missing_props,
                    now
                ));
                assert!(!match_property_filter(
                    &mk(key, bad_pat, PropertyOperator::NotRegex),
                    &missing_props,
                    now
                ));
            }
        }

        // Direct `nfa_is_match_bounded` vs `PikeVM::is_match` edge-case parity check
        let edge_cases = [
            ("", ""),
            ("^$", ""),
            ("^$", "a"),
            ("a*", "☃"),
            (r"a\b", "a"),
            (r"a\b", "a!"),
            (r"a\b", "aé"),
            (r"a\b", "a☃"),
            (r"\B", "☃"),
            (r"\B", "a☃"),
            (r"(?m)^a$", "x\na\ny"),
            (r"(?m)^a$", "x\nba\ny"),
            (r"[a&&b]", "abc"),
            (r"\bмир\b", "Привет мир!"),
            (r"\bмир\b", "мирный"),
        ];
        for (pat, hay) in edge_cases {
            let tree = Expr::parse_tree(pat).expect("parse edge pattern");
            let nfa = compile_linear_nfa(&tree.expr).expect("compile linear nfa");
            let vm = PikeVM::new_from_nfa(nfa.clone()).expect("build pikevm");
            let mut cache = vm.create_cache();
            let expected = vm.is_match(&mut cache, hay);
            let got = nfa_is_match_bounded(&nfa, hay, MAX_NFA_RUNTIME_STEPS)
                .expect("edge case within step budget");
            assert_eq!(
                got, expected,
                "nfa_is_match_bounded disagreed with PikeVM on pat={pat:?} hay={hay:?}"
            );
        }
    }

    #[test]
    fn holdout_and_cycle_detection_work() {
        let flag = FeatureFlag {
            id: 1,
            project_id: 1,
            key: "flag_a".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                holdout: Some(HoldoutConfig {
                    id: 7,
                    exclusion_percentage: 100.0,
                }),
                ..Default::default()
            },
        };
        let ctx = FlagEvalContext {
            distinct_id: "u1".into(),
            now: Utc::now(),
            ..Default::default()
        };
        let res = evaluate_flag(&flag, &BTreeMap::new(), &ctx);
        assert_eq!(res.value, FlagValue::Variant("holdout-7".into()));
        assert_eq!(res.reason, FlagMatchReason::HoldoutConditionValue);

        // Self-cycle A -> A
        let cyclic = FeatureFlag {
            id: 2,
            project_id: 1,
            key: "self_loop".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: "self_loop".into(),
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
                ..Default::default()
            },
        };
        let batch = evaluate_all_flags(&[cyclic], &ctx, None);
        assert!(batch.errors_while_computing_flags);
        assert_eq!(
            batch.results.get("self_loop").map(|r| r.reason),
            Some(FlagMatchReason::CycleDetected)
        );
    }

    #[test]
    fn super_groups_and_negated_cycles_or_missing_deps_fail_closed() {
        let ctx = FlagEvalContext {
            distinct_id: "u1".into(),
            now: Utc::now(),
            ..Default::default()
        };

        // 1. Self-cycle in super_groups with negation=true MUST return CycleDetected (never Bool(true))
        let super_neg_cycle = FeatureFlag {
            id: 10,
            project_id: 1,
            key: "s_cycle_neg".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                super_groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: "s_cycle_neg".into(),
                        value: Some(json!(true)),
                        operator: PropertyOperator::FlagEvaluatesTo,
                        filter_type: PropertyFilterType::Flag,
                        negation: true,
                        group_type_index: None,
                    }],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                ..Default::default()
            },
        };
        let b1 = evaluate_all_flags(&[super_neg_cycle], &ctx, None);
        assert!(b1.errors_while_computing_flags);
        let r1 = b1.results.get("s_cycle_neg").unwrap();
        assert_eq!(r1.value, FlagValue::Bool(false));
        assert!(!r1.matched);
        assert_eq!(r1.reason, FlagMatchReason::CycleDetected);

        // 2. Self-cycle in super_groups with negation=false + 100% fallback group MUST abort immediately
        let super_fallthrough = FeatureFlag {
            id: 11,
            project_id: 1,
            key: "s_cycle_fall".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                super_groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: "s_cycle_fall".into(),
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
                groups: vec![FlagCondition {
                    properties: vec![],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                ..Default::default()
            },
        };
        let b2 = evaluate_all_flags(&[super_fallthrough], &ctx, None);
        assert!(b2.errors_while_computing_flags);
        let r2 = b2.results.get("s_cycle_fall").unwrap();
        assert_eq!(r2.value, FlagValue::Bool(false));
        assert_eq!(r2.reason, FlagMatchReason::CycleDetected);

        // 3. Missing dependency in super_groups with negation=true MUST NOT invert to true
        let super_neg_missing = FeatureFlag {
            id: 12,
            project_id: 1,
            key: "s_missing_neg".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                super_groups: vec![FlagCondition {
                    properties: vec![PropertyFilter {
                        key: "does_not_exist".into(),
                        value: Some(json!(true)),
                        operator: PropertyOperator::FlagEvaluatesTo,
                        filter_type: PropertyFilterType::Flag,
                        negation: true,
                        group_type_index: None,
                    }],
                    rollout_percentage: Some(100.0),
                    variant: None,
                    aggregation_group_type_index: None,
                }],
                ..Default::default()
            },
        };
        let b3 = evaluate_all_flags(&[super_neg_missing], &ctx, None);
        assert!(b3.errors_while_computing_flags);
        let r3 = b3.results.get("s_missing_neg").unwrap();
        assert_eq!(r3.value, FlagValue::Bool(false));
        assert_eq!(r3.reason, FlagMatchReason::MissingDependency);

        // 4. Negated cycle followed by missing dependency in groups MUST NOT let MissingDependency overwrite CycleDetected
        let group_overwrite = FeatureFlag {
            id: 13,
            project_id: 1,
            key: "g_cycle_then_missing".into(),
            name: None,
            active: true,
            deleted: false,
            ensure_experience_continuity: false,
            filters: FlagFilters {
                groups: vec![
                    FlagCondition {
                        properties: vec![
                            PropertyFilter {
                                key: "g_cycle_then_missing".into(),
                                value: Some(json!(true)),
                                operator: PropertyOperator::FlagEvaluatesTo,
                                filter_type: PropertyFilterType::Flag,
                                negation: true,
                                group_type_index: None,
                            },
                            PropertyFilter {
                                key: "missing_flag".into(),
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
                    },
                    FlagCondition {
                        properties: vec![],
                        rollout_percentage: Some(100.0),
                        variant: None,
                        aggregation_group_type_index: None,
                    },
                ],
                ..Default::default()
            },
        };
        let b4 = evaluate_all_flags(&[group_overwrite], &ctx, None);
        assert!(b4.errors_while_computing_flags);
        let r4 = b4.results.get("g_cycle_then_missing").unwrap();
        assert_eq!(r4.value, FlagValue::Bool(false));
        assert_eq!(r4.reason, FlagMatchReason::CycleDetected);
    }

    #[test]
    fn semver_build_metadata_precedence_and_bare_wildcard_exact_match() {
        let now = Utc::now();
        let mut props = PropertyMap::new();
        props.insert("ver".into(), json!("1.2.3+build.1"));

        let mk = |op: PropertyOperator, expected: &str| PropertyFilter {
            key: "ver".into(),
            value: Some(json!(expected)),
            operator: op,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };

        // SemVer 2.0.0 §10: build metadata MUST be ignored for precedence!
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverEq, "1.2.3+build.2"),
            &props,
            now
        ));
        assert!(!match_property_filter(
            &mk(PropertyOperator::SemverNeq, "1.2.3+build.2"),
            &props,
            now
        ));
        assert!(!match_property_filter(
            &mk(PropertyOperator::SemverLt, "1.2.3+build.2"),
            &props,
            now
        ));
        assert!(!match_property_filter(
            &mk(PropertyOperator::SemverGt, "1.2.3+build.2"),
            &props,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverLte, "1.2.3+build.2"),
            &props,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverGte, "1.2.3+build.2"),
            &props,
            now
        ));

        // SemverWildcard with bare version MUST NOT default to caret ^1.2.3!
        let mut props_higher = PropertyMap::new();
        props_higher.insert("ver".into(), json!("1.9.0"));
        assert!(!match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.2.3"),
            &props_higher,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.2.3"),
            &props,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.*"),
            &props_higher,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.x"),
            &props_higher,
            now
        ));
        assert!(match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.2.*"),
            &props,
            now
        ));
        assert!(!match_property_filter(
            &mk(PropertyOperator::SemverWildcard, "1.2.*"),
            &props_higher,
            now
        ));
    }

    #[test]
    fn exact_match_preserves_64bit_integer_precision_and_select_variant_boundary() {
        let now = Utc::now();
        let mut props = PropertyMap::new();
        props.insert("big_i64".into(), json!(9_007_199_254_740_992_i64)); // 2^53
        props.insert("big_u64".into(), json!(u64::MAX));
        props.insert("one".into(), json!(1_i64));

        let f_diff_i64 = PropertyFilter {
            key: "big_i64".into(),
            value: Some(json!(9_007_199_254_740_993_i64)), // 2^53 + 1
            operator: PropertyOperator::Exact,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        assert!(!match_property_filter(&f_diff_i64, &props, now));

        let f_same_i64 = PropertyFilter {
            value: Some(json!(9_007_199_254_740_992_i64)),
            ..f_diff_i64.clone()
        };
        assert!(match_property_filter(&f_same_i64, &props, now));

        let f_diff_u64 = PropertyFilter {
            key: "big_u64".into(),
            value: Some(json!(u64::MAX - 1)),
            operator: PropertyOperator::Exact,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        assert!(!match_property_filter(&f_diff_u64, &props, now));

        // 1 == 1.0 remains true, while (2^53 + 1) != 2^53.0
        let f_one_float = PropertyFilter {
            key: "one".into(),
            value: Some(json!(1.0)),
            operator: PropertyOperator::Exact,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        assert!(match_property_filter(&f_one_float, &props, now));

        let mut props_odd = PropertyMap::new();
        props_odd.insert("big_i64".into(), json!(9_007_199_254_740_993_i64));
        let f_float_2p53 = PropertyFilter {
            key: "big_i64".into(),
            value: Some(json!(9_007_199_254_740_992.0_f64)),
            operator: PropertyOperator::Exact,
            filter_type: PropertyFilterType::Person,
            negation: false,
            group_type_index: None,
        };
        assert!(!match_property_filter(&f_float_2p53, &props_odd, now));

        // 10 x 10% variants MUST cover hash == 1.0 cleanly without 1-ULP drop
        let ten_variants: Vec<MultivariateVariant> = (0..10)
            .map(|i| MultivariateVariant {
                key: format!("v{i}"),
                name: None,
                rollout_percentage: 10.0,
            })
            .collect();
        assert_eq!(select_variant(1.0, &ten_variants), Some("v9"));
        assert_eq!(select_variant(0.0, &ten_variants), Some("v0"));
    }
}
