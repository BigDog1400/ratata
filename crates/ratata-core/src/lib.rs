//! Pure Rust domain engines and binary wire protocols for Ratata.
//!
//! Modules:
//! - [`models`]: Core domain and HTTP contract structs (events, persons, groups, flags, experiments).
//! - [`timestamp`]: Clock-skew timestamp resolver with 5-second transit-delay deadband and ordering keys.
//! - [`identity`]: PostHog-compatible illegal `distinct_id` blocklist, person-merge policy, and `$initial_*` rules.
//! - [`flags`]: Deterministic 60-bit SHA-1 feature flag evaluator with ReDoS-bounded regex and cycle detection.
//! - [`stats`]: Pure-Rust A/B statistical significance engine (Frequentist, SRM, Holm-Bonferroni, Bayesian Beta).
//! - [`rtrp`]: Unified `RTRP` v1 binary session replay encoder/decoder with streaming zip-bomb and privacy guards.
//! - [`rpack`]: Multi-session `.rpack` Tigris packfile streaming writer and `Range`-sliceable reader.

pub mod flags;
pub mod identity;
pub mod models;
pub mod rpack;
pub mod rtrp;
pub mod stats;
pub mod timestamp;

pub use flags::{
    evaluate_all_flags, evaluate_flag, flag_hash, holdout_hash, is_in_rollout,
    match_property_filter, select_variant, BatchFlagEvaluation, FlagEvalContext,
    FlagEvaluationResult, FlagMatchReason, LONG_SCALE,
};
pub use identity::{
    apply_person_property_updates, evaluate_person_merge, extract_initial_properties,
    initial_property_key, is_distinct_id_illegal, is_distinct_id_unmergeable,
    merge_person_properties, populate_missing_initial_properties, populate_os_aliases,
    ExistingPersonRef, MergeDecision,
};
pub use models::{
    CohortId, Event, Experiment, ExperimentId, ExperimentMetricType, ExperimentStatus,
    ExperimentVariantSpec, FeatureFlag, FeatureFlagId, FlagCondition, FlagFilters, FlagValue,
    FlagsEvaluateRequest, FlagsEvaluateResponse, Group, GroupId, GroupTypeIndex, GroupTypeMapping,
    HoldoutConfig, IngestBatch, IngestEvent, IngestResponse, MultivariateConfig,
    MultivariateVariant, Person, PersonId, ProjectId, PropertyFilter, PropertyFilterType,
    PropertyMap, PropertyOperator,
};
pub use rpack::{
    extract_entry_chunk, extract_entry_slice, pack_chunks_grouped, read_index,
    read_index_from_reader, RpackError, RpackIndexEntry, RpackManifest, RpackWriter,
    SessionByteRange,
};
pub use rtrp::{
    decode_chunk, decode_chunk_detailed, decode_chunk_prefix, decode_stream, decode_svarint,
    decode_uvarint, encode_chunk, encode_payload_raw, encode_svarint, encode_uvarint, parse_header,
    transcode_compression, validate_header_and_crc, zigzag_decode, zigzag_encode, CaptureMode,
    Compression, Orientation, Platform, RecordPayload, RtrpChunk, RtrpChunkHeader, RtrpError,
    RtrpPayload, RtrpRecord, RtrpWireHeader,
};
pub use stats::{
    analyze_continuous_experiment, analyze_conversion_experiment, bayesian_prob_beat_control,
    check_srm, holm_bonferroni_adjust, newcombe_wilson_ci, ConfidenceInterval,
    ContinuousExperimentResult, ContinuousVariantInput, ContinuousVariantStats,
    ConversionExperimentResult, ConversionVariantInput, ConversionVariantStats,
    OmnibusChiSquaredResult, SignificanceStatus, SrmResult, StatsConfig, StatsError,
};
pub use timestamp::{
    compare_event_order, parse_timestamp_str, resolve_event_timestamp,
    resolve_event_timestamp_default, should_ignore_sent_at, EventOrderKey, ResolvedTimestamp,
    TimestampConfig, TimestampSource,
};
