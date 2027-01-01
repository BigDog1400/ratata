//! Split SQLite WAL storage engine (`core.db` + `events.db`), static-dictionary Zstd property
//! codec, event ingestion, identity resolution, B2B groups, product analytics, feature flags,
//! A/B experiments, cohorts, auth, retention pruning, and data warehouse metadata for Ratata.

#![forbid(unsafe_code)]

pub mod analytics;
pub mod auth;
pub mod backups;
pub mod codec;
pub mod cohorts;
pub mod dashboard;
pub mod error;
pub mod experiments;
pub mod explorer;
pub mod flags;
pub mod ingest;
pub mod migrations;
pub mod pool;
pub mod prune;
pub mod replays;
pub mod sql_console;
pub mod time;
pub mod warehouse;

pub use analytics::acquisition::{
    AcquisitionDimension, AcquisitionQuery, AcquisitionResponse, AcquisitionRow,
};
pub use analytics::funnels::{
    FunnelBreakdownResult, FunnelOrderType, FunnelQuery, FunnelResponse, FunnelStepResult,
    FunnelStepSpec,
};
pub use analytics::overview::{DauPoint, OverviewQuery, OverviewResponse, TopEventRow};
pub use analytics::retention::{
    RetentionCohortRow, RetentionQuery, RetentionResponse, RetentionType, RetentionWindowType,
};
pub use analytics::trends::{TrendSeries, TrendsMath, TrendsQuery, TrendsResponse};
pub use analytics::{
    bucket_end_ms, bucket_for_ts, bucket_label, day_str_from_epoch, day_str_from_ms,
    enumerate_buckets, percentile_r7, AnalyticsFilterScope, AnalyticsPropertyFilter, BreakdownType,
    DateRange, TimeInterval,
};
pub use auth::{
    constant_time_hash_eq, generate_api_key, sha256_token, AdminSessionLookup, AdminUserRecord,
    ApiKeyRecord, ApiKeyType, CreateApiKeyInput, CreateProjectInput, GeneratedApiKey,
    ProjectRecord,
};
pub use backups::{
    decode_rbin_stream, finalize_staged_restore_db, import_rbin_stream_into_events_db,
    open_staged_events_db_for_restore, reconcile_restored_backup_metadata, remove_sqlite_sidecars,
    verify_and_prepare_restored_core_db, BackupHealthSummary, BackupRecord, BackupStatus,
    BackupType, RbinDecoder, RbinEncoder, RbinEventRow, RbinRestoreStats, RbinSummary, RBIN_MAGIC,
    RBIN_MAX_PROPS_LEN, RBIN_MAX_UUID_LEN, RBIN_TAG_EOF, RBIN_TAG_EVENT_ROW, RBIN_TAIL_MAGIC,
    RBIN_VERSION, RESTORE_IMPORT_BATCH_SIZE,
};
pub use codec::{
    compress_props_map, decompress_props_to_map, decompress_props_to_string, register_udfs,
    PropsCodec, DEFAULT_PROPS_COMPRESSION_LEVEL, MAX_PROPS_DECOMPRESSED_BYTES,
    RATATA_PROPS_DICT_V1, TAG_RAW, TAG_ZSTD_DICT_V1, TAG_ZSTD_PLAIN, ZSTD_WINDOW_LOG_MAX,
};
pub use cohorts::{
    CohortDefinition, CohortLogic, CohortRecord, CohortRule, CountOp, CreateCohortInput,
};
pub use dashboard::{ReportLibrary, ReportLibraryChange};
pub use error::StorageError;
pub use experiments::{
    CreateExperimentInput, ExperimentContinuousAggregation, ExperimentResultsQuery,
    ExperimentResultsResponse, ExperimentStatsPayload, UpdateExperimentInput,
};
pub use explorer::{
    decode_cursor, encode_cursor, CursorPage, EventsExplorerQuery, GroupsExplorerQuery,
    PersonDetail, PersonsExplorerQuery,
};
pub use flags::{CreateFlagInput, UpdateFlagInput};
pub use ingest::{AcquisitionDimensions, PrecompressedEventRow, SeedGroupRow, SeedPersonRow};
pub use migrations::{
    CORE_DASHBOARD_VERSION, CORE_M4_REPLAY_VERSION, CORE_SCHEMA_VERSION, EVENTS_SCHEMA_VERSION,
};
pub use pool::{
    configure_readonly_attached_conn, DbFileSizes, Storage, StorageConfig, DEFAULT_BUSY_TIMEOUT_MS,
    DEFAULT_CORE_WRITER_CACHE_KIB, DEFAULT_EVENTS_WRITER_CACHE_KIB,
    DEFAULT_JOURNAL_SIZE_LIMIT_BYTES, DEFAULT_READER_CORE_CACHE_KIB,
    DEFAULT_READER_EVENTS_CACHE_KIB, DEFAULT_READER_POOL_SIZE,
};
pub use prune::PruneStats;
pub use replays::{
    decode_replay_cursor, encode_replay_cursor, normalize_session_id_str, CompactedSegmentUpdate,
    RecordReplayChunkOutcome, ReplayPruneStats, ReplaySegmentMeta, ReplaySegmentRow,
    ReplaySessionMeta, ReplaySessionSummary, ReplaysListQuery, StagedReplayChunkInput,
    StagedReplaySegmentRow, MAX_SESSION_ID_LEN, STAGING_KEY_PREFIX,
};
pub use sql_console::{
    is_blocked_sql_table, SqlColumnSchema, SqlConsoleError, SqlConsolePool, SqlParams,
    SqlQueryCancelToken, SqlQueryRequest, SqlQueryResponse, SqlSchemaResponse, SqlTableSchema,
    DEFAULT_SQL_CHECKOUT_TIMEOUT_MS, DEFAULT_SQL_CONSOLE_BUSY_TIMEOUT_MS,
    DEFAULT_SQL_CONSOLE_EVENTS_CACHE_KIB, DEFAULT_SQL_CONSOLE_MAIN_CACHE_KIB,
    DEFAULT_SQL_CONSOLE_POOL_SIZE, DEFAULT_SQL_ROW_LIMIT, DEFAULT_SQL_TIMEOUT_MS,
    MAX_SQL_LENGTH_BYTES, MAX_SQL_PARAMS, MAX_SQL_RESULT_BYTES, MAX_SQL_ROW_LIMIT,
    SCHEMA_COUNT_TIMEOUT_MS, SCHEMA_ROW_COUNT_CAP,
};
pub use time::{
    parse_flexible_timestamp_ms, resolve_date_range, validate_analytics_date_range,
    validate_timestamp_ms, FlexibleTimestamp, FlexibleTimestampRef, MAX_ANALYTICS_RANGE_DAYS,
    MAX_ANALYTICS_RANGE_MS, MAX_VALID_TS_MS, MIN_VALID_TS_MS,
};
pub use warehouse::{
    CreateWarehouseSourceInput, SanitizedWarehouseSource, SyncedWarehouseTableInfo,
    UpdateWarehouseSourceInput, WarehouseSourceWithCiphertext, WarehouseSyncRunRecord,
    WarehouseTableSyncState,
};
