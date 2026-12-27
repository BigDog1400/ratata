//! Core domain and HTTP contract models for Ratata.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::BTreeMap;
use uuid::Uuid;

pub type ProjectId = i64;
pub type PersonId = i64;
pub type GroupId = i64;
/// Valid B2B group type index (`0..=4`).
pub type GroupTypeIndex = u8;
pub type CohortId = i64;
pub type FeatureFlagId = i64;
pub type ExperimentId = i64;
/// Deterministic JSON object map (backed by `BTreeMap` in `serde_json`).
pub type PropertyMap = serde_json::Map<String, serde_json::Value>;

pub const MAX_GROUP_TYPES: usize = 5;
pub const DEFAULT_EXPERIMENT_ALPHA: f64 = 0.05;
pub const DEFAULT_MIN_SAMPLE_SIZE: u64 = 100;

fn deserialize_key_string_or_number<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum KeyValue {
        String(String),
        Int(i64),
        Uint(u64),
        Float(f64),
    }

    match KeyValue::deserialize(deserializer)? {
        KeyValue::String(s) => Ok(s),
        KeyValue::Int(i) => Ok(i.to_string()),
        KeyValue::Uint(u) => Ok(u.to_string()),
        KeyValue::Float(f) => Ok(f.to_string()),
    }
}

/// Raw event payload sent to `POST /api/v1/capture` or `POST /api/v1/batch`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IngestEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uuid: Option<Uuid>,
    pub event: String,
    pub distinct_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    #[serde(default)]
    pub properties: PropertyMap,
    #[serde(rename = "$set", default, skip_serializing_if = "Option::is_none")]
    pub set: Option<PropertyMap>,
    #[serde(rename = "$set_once", default, skip_serializing_if = "Option::is_none")]
    pub set_once: Option<PropertyMap>,
}

/// Batch envelope for `POST /api/v1/batch` and `POST /api/v1/capture`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IngestBatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<String>,
    #[serde(default)]
    pub batch: Vec<IngestEvent>,
}

/// HTTP `202 Accepted` response returned by ingestion endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IngestResponse {
    pub accepted: usize,
    pub deduplicated: usize,
    #[serde(default)]
    pub warnings: Vec<String>,
}

/// Normalized, validated event ready for storage and analytics queries.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub uuid: Uuid,
    pub project_id: ProjectId,
    pub event: String,
    pub distinct_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_id: Option<PersonId>,
    pub timestamp: DateTime<Utc>,
    pub ts_ms: i64,
    pub seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
    #[serde(default)]
    pub properties: PropertyMap,
    #[serde(default)]
    pub groups: BTreeMap<String, String>,
}

/// Stored person record with merged distinct IDs and JSON properties.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Person {
    pub id: PersonId,
    pub project_id: ProjectId,
    pub uuid: Uuid,
    pub is_identified: bool,
    #[serde(default)]
    pub distinct_ids: Vec<String>,
    #[serde(default)]
    pub properties: PropertyMap,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Project-scoped B2B group type mapping (`0..=4`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupTypeMapping {
    pub project_id: ProjectId,
    pub group_type: String,
    pub group_type_index: GroupTypeIndex,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_singular: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_plural: Option<String>,
}

/// B2B group entity (e.g. company/organization).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub id: GroupId,
    pub project_id: ProjectId,
    pub group_type_index: GroupTypeIndex,
    pub group_type: String,
    pub group_key: String,
    #[serde(default)]
    pub properties: PropertyMap,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Property filter target scope.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PropertyFilterType {
    #[default]
    Person,
    Group,
    Cohort,
    Flag,
}

/// Property filter comparison operators.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PropertyOperator {
    #[default]
    Exact,
    IsNot,
    Icontains,
    NotIcontains,
    StartsWith,
    NotStartsWith,
    EndsWith,
    NotEndsWith,
    Regex,
    NotRegex,
    Gt,
    #[serde(alias = "min")]
    Gte,
    Lt,
    #[serde(alias = "max")]
    Lte,
    Between,
    NotBetween,
    SemverEq,
    SemverNeq,
    SemverGt,
    SemverGte,
    SemverLt,
    SemverLte,
    SemverTilde,
    SemverCaret,
    SemverWildcard,
    IsSet,
    IsNotSet,
    IsDateExact,
    IsDateBefore,
    IsDateAfter,
    In,
    NotIn,
    Cohort,
    #[serde(alias = "flag")]
    FlagEvaluatesTo,
}

/// Single targeting predicate inside a feature flag release condition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PropertyFilter {
    #[serde(deserialize_with = "deserialize_key_string_or_number")]
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
    #[serde(default)]
    pub operator: PropertyOperator,
    #[serde(rename = "type", default)]
    pub filter_type: PropertyFilterType,
    #[serde(default)]
    pub negation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_type_index: Option<GroupTypeIndex>,
}

/// Release condition group evaluated with logical AND across `properties`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FlagCondition {
    #[serde(default)]
    pub properties: Vec<PropertyFilter>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_percentage: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregation_group_type_index: Option<GroupTypeIndex>,
}

/// Variant allocation for a multivariate feature flag.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MultivariateVariant {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub rollout_percentage: f64,
}

/// Multivariate variant set.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct MultivariateConfig {
    #[serde(default)]
    pub variants: Vec<MultivariateVariant>,
}

/// Holdout group exclusion configuration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HoldoutConfig {
    pub id: i64,
    pub exclusion_percentage: f64,
}

/// Complete filter & payload configuration of a feature flag.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FlagFilters {
    #[serde(default)]
    pub groups: Vec<FlagCondition>,
    #[serde(default)]
    pub super_groups: Vec<FlagCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holdout: Option<HoldoutConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multivariate: Option<MultivariateConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aggregation_group_type_index: Option<GroupTypeIndex>,
    #[serde(default)]
    pub payloads: BTreeMap<String, serde_json::Value>,
}

/// Feature flag definition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FeatureFlag {
    pub id: FeatureFlagId,
    pub project_id: ProjectId,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub active: bool,
    #[serde(default)]
    pub deleted: bool,
    #[serde(default)]
    pub ensure_experience_continuity: bool,
    #[serde(default)]
    pub filters: FlagFilters,
}

/// Evaluated feature flag output (boolean or multivariate variant key).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FlagValue {
    Bool(bool),
    Variant(String),
}

impl FlagValue {
    /// Returns `true` for `Bool(true)` or any non-empty `Variant(_)`.
    pub fn is_enabled(&self) -> bool {
        match self {
            Self::Bool(b) => *b,
            Self::Variant(v) => !v.is_empty(),
        }
    }

    /// Returns the variant key if this is a multivariate `Variant`.
    pub fn as_variant(&self) -> Option<&str> {
        match self {
            Self::Bool(_) => None,
            Self::Variant(v) => Some(v.as_str()),
        }
    }
}

/// Request payload for `POST /api/v1/flags/evaluate`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct FlagsEvaluateRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    pub distinct_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anon_distinct_id: Option<String>,
    #[serde(default)]
    pub groups: BTreeMap<String, String>,
    #[serde(default)]
    pub person_properties: PropertyMap,
    #[serde(default)]
    pub group_properties: BTreeMap<String, PropertyMap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only_evaluate_flags: Option<Vec<String>>,
}

/// Response payload for `POST /api/v1/flags/evaluate`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FlagsEvaluateResponse {
    pub flags: BTreeMap<String, FlagValue>,
    pub payloads: BTreeMap<String, serde_json::Value>,
    pub errors_while_computing_flags: bool,
    pub request_id: String,
}

/// Lifecycle state of an A/B experiment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExperimentStatus {
    #[default]
    Draft,
    Running,
    Paused,
    Completed,
}

/// Primary metric type measured by an A/B experiment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExperimentMetricType {
    #[default]
    Conversion,
    Continuous,
}

/// Expected traffic split weight for a single experiment variant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExperimentVariantSpec {
    pub key: String,
    pub weight: f64,
}

/// Experiment definition linked to a multivariate feature flag.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Experiment {
    pub id: ExperimentId,
    pub project_id: ProjectId,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub feature_flag_key: String,
    #[serde(default)]
    pub metric_type: ExperimentMetricType,
    pub goal_event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_property: Option<String>,
    pub control_variant: String,
    #[serde(default)]
    pub variants: Vec<ExperimentVariantSpec>,
    #[serde(default)]
    pub status: ExperimentStatus,
    pub alpha: f64,
    pub min_sample_size: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_at: Option<DateTime<Utc>>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn property_filter_accepts_numeric_key() {
        let filter: PropertyFilter = serde_json::from_str(
            r#"{"key": 42, "value": 42, "operator": "cohort", "type": "cohort"}"#,
        )
        .expect("numeric key should deserialize");
        assert_eq!(filter.key, "42");
        assert_eq!(filter.filter_type, PropertyFilterType::Cohort);
        assert_eq!(filter.operator, PropertyOperator::Cohort);
    }

    #[test]
    fn flag_value_serialization_is_untagged() {
        assert_eq!(
            serde_json::to_string(&FlagValue::Bool(true)).unwrap(),
            "true"
        );
        assert_eq!(
            serde_json::to_string(&FlagValue::Variant("test".into())).unwrap(),
            "\"test\""
        );
        assert!(FlagValue::Bool(true).is_enabled());
        assert!(!FlagValue::Bool(false).is_enabled());
        assert!(FlagValue::Variant("v1".into()).is_enabled());
        assert!(!FlagValue::Variant(String::new()).is_enabled());
        assert_eq!(FlagValue::Variant("v1".into()).as_variant(), Some("v1"));
        assert_eq!(FlagValue::Bool(true).as_variant(), None);
    }
}
