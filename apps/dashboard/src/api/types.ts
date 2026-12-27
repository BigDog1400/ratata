// Typed DTOs matching live `ratata-server` HTTP JSON contracts 1:1.

// ============================================================================
// Health & Cost Telemetry
// ============================================================================

export interface HealthzResponse {
  readonly status: string
}

export interface MemoryTelemetry {
  readonly rss_bytes: number
  readonly peak_rss_bytes: number
  readonly target_bytes: number
  readonly limit_bytes: number
  readonly rss_mb: number
  readonly peak_rss_mb: number
  readonly utilization_pct: number
  readonly within_target: boolean
}

export interface DiskTelemetry {
  readonly core_db_bytes: number
  readonly core_wal_bytes: number
  readonly core_shm_bytes: number
  readonly events_db_bytes: number
  readonly events_wal_bytes: number
  readonly events_shm_bytes: number
  readonly sqlite_total_bytes: number
  readonly replay_staging_bytes: number
  readonly tmp_bytes: number
  readonly total_bytes: number
  readonly budget_bytes: number
  readonly used_pct: number
}

export interface IngestTelemetry {
  readonly events_per_sec: number
  readonly events_per_sec_10s: number
  readonly events_per_sec_1m: number
  readonly queue_depth_events: number
  readonly queue_depth_bytes: number
  readonly max_queue_events: number
  readonly max_queue_bytes: number
  readonly total_accepted: number
  readonly total_deduplicated: number
  readonly total_rejected_backpressure: number
  readonly total_flushes: number
  readonly total_errors: number
}

export interface QueryLatencySnapshot {
  readonly sample_count: number
  readonly total_queries: number
  readonly over_sla_count: number
  readonly sla_ms: number
  readonly p50_ms: number
  readonly p95_ms: number
  readonly p99_ms: number
  readonly max_ms: number
  readonly mean_ms: number
}

export interface ObjectStorageTelemetry {
  readonly backend: string
  readonly bucket?: string
  readonly put_count: number
  readonly list_count: number
  readonly get_count: number
  readonly head_count: number
  readonly delete_count: number
  readonly multipart_requests: number
  readonly bytes_uploaded: number
  readonly bytes_downloaded: number
  readonly estimated_storage_bytes: number
}

export interface BackupHealthSummary {
  readonly total_count: number
  readonly succeeded_count: number
  readonly failed_count: number
  readonly total_succeeded_bytes: number
  readonly last_core_backup?: BackupRecord
  readonly last_events_backup?: BackupRecord
}

export interface CostProjection {
  readonly region: string
  readonly budget_usd: number
  readonly within_budget: boolean
  readonly extrapolation_window_secs: number
  readonly fly_machine_usd: number
  readonly fly_volume_usd: number
  readonly fly_egress_usd: number
  readonly tigris_storage_usd: number
  readonly tigris_class_a_usd: number
  readonly tigris_class_b_usd: number
  readonly projected_monthly_usd: number
}

export interface ServerHealthSnapshot {
  readonly status: string
  readonly version: string
  readonly uptime_secs: number
  readonly timestamp: string
  readonly memory: MemoryTelemetry
  readonly disk: DiskTelemetry
  readonly ingest: IngestTelemetry
  readonly query_latency: QueryLatencySnapshot
  readonly object_storage: ObjectStorageTelemetry
  readonly backups: BackupHealthSummary
  readonly cost: CostProjection
}

// ============================================================================
// Authentication
// ============================================================================

export interface AuthUserView {
  readonly id: number
  readonly email: string
  readonly name: string | null
  readonly role: string
}

export interface AuthUserEnvelope {
  readonly user: AuthUserView
}

export interface AuthStatusResponse {
  readonly setup_required: boolean
}

export interface SetupRequest {
  readonly email: string
  readonly password: string
  readonly name?: string
}

export interface LoginRequest {
  readonly email: string
  readonly password: string
}

export interface LogoutResponse {
  readonly ok: boolean
}

export type AuthMeResponse =
  | {
      readonly auth_type: 'session'
      readonly authenticated: boolean
      readonly user: AuthUserView
    }
  | {
      readonly auth_type: 'api_key'
      readonly authenticated: boolean
      readonly key_id: number
      readonly key_prefix: string
      readonly project_id?: number
    }

// ============================================================================
// Projects & API Keys
// ============================================================================

export type ApiKeyType = 'public' | 'admin' | 'mcp'

export interface ProjectRecord {
  readonly id: number
  readonly name: string
  readonly slug?: string
  readonly timezone: string
  readonly retention_days: number
  readonly replay_ttl_days: number
  readonly created_at: string
  readonly updated_at: string
}

export interface ProjectsListResponse {
  readonly projects: readonly ProjectRecord[]
}

export interface CreateProjectRequest {
  readonly name: string
  readonly slug?: string
  readonly timezone?: string
  readonly retention_days?: number
  readonly replay_ttl_days?: number
}

export interface ListKeysQueryParams {
  readonly include_revoked?: boolean
}

export interface ApiKeyRecord {
  readonly id: number
  readonly project_id: number | null
  readonly key_type: ApiKeyType
  readonly name: string
  readonly key_prefix: string
  readonly key_last4: string
  readonly created_at: string
  readonly last_used_at?: string
  readonly revoked_at?: string
}

export interface KeysListResponse {
  readonly keys: readonly ApiKeyRecord[]
}

export interface CreatedApiKeyRecord {
  readonly id: number
  readonly project_id: number | null
  readonly key_type: ApiKeyType
  readonly name: string
  readonly key_prefix: string
  readonly key_last4: string
  readonly key: string
  readonly created_at: string
}

export interface CreateApiKeyRequest {
  readonly name: string
  readonly key_type: ApiKeyType
}

export interface DeletedResponse {
  readonly deleted: boolean
}

// ============================================================================
// Product Analytics & Cohorts
// ============================================================================

export interface DateRange {
  readonly from_ms: number
  readonly to_ms: number
}

export type FlexibleTimestamp = number | string

export type TimeInterval = 'day' | 'week' | 'month'

export type AnalyticsFilterScope = 'event' | 'person' | 'group' | 'cohort'

export type BreakdownType = 'event' | 'person' | 'group' | 'cohort'

export interface AnalyticsPropertyFilter {
  readonly key: string
  readonly value?: unknown
  readonly operator?: PropertyOperator
  readonly type?: AnalyticsFilterScope
  readonly negation?: boolean
  readonly group_type_index?: number
}

export interface OverviewQueryParams {
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
  readonly top_events_limit?: number
}

export interface DauPoint {
  readonly date: string
  readonly count: number
}

export interface TopEventRow {
  readonly event: string
  readonly count: number
}

export interface OverviewResponse {
  readonly from: string
  readonly to: string
  readonly total_events: number
  readonly total_persons: number
  readonly total_groups: number
  readonly dau: number
  readonly wau: number
  readonly mau: number
  readonly dau_series: readonly DauPoint[]
  readonly top_events: readonly TopEventRow[]
}

export type TrendsMath =
  | 'total'
  | 'unique_users'
  | 'unique_groups'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'p50'
  | 'p90'
  | 'p99'

export interface TrendsQueryParams {
  readonly event?: string
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
  readonly interval?: TimeInterval
  readonly math?: TrendsMath
  readonly math_group_type_index?: number
  readonly math_property?: string
  readonly breakdown?: string
  readonly breakdown_type?: BreakdownType
  readonly breakdown_group_type_index?: number
  readonly breakdown_limit?: number
  readonly filters?: string
}

export interface TrendsPostRequest {
  readonly event?: string
  readonly range?: DateRange
  readonly from?: FlexibleTimestamp
  readonly to?: FlexibleTimestamp
  readonly from_ms?: number
  readonly to_ms?: number
  readonly interval?: TimeInterval
  readonly math?: TrendsMath
  readonly math_group_type_index?: number
  readonly math_property?: string
  readonly breakdown?: string
  readonly breakdown_type?: BreakdownType
  readonly breakdown_group_type_index?: number
  readonly breakdown_limit?: number
  readonly filters?: readonly AnalyticsPropertyFilter[]
}

export interface TrendSeries {
  readonly breakdown_value?: string
  readonly data: readonly number[]
  readonly total: number
}

export interface TrendsResponse {
  readonly event: string | null
  readonly interval: TimeInterval
  readonly math: TrendsMath
  readonly labels: readonly string[]
  readonly series: readonly TrendSeries[]
}

export type AcquisitionDimension =
  | 'all'
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  | 'referring_domain'
  | 'landing_path'

export interface AcquisitionQueryParams {
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
  readonly dimension?: AcquisitionDimension
  readonly limit?: number
}

export interface AcquisitionRow {
  readonly value: string
  readonly events: number
  readonly new_persons: number
  readonly share_pct: number
}

export interface AcquisitionResponse {
  readonly from: string
  readonly to: string
  readonly utm_sources: readonly AcquisitionRow[]
  readonly utm_mediums: readonly AcquisitionRow[]
  readonly utm_campaigns: readonly AcquisitionRow[]
  readonly referrers: readonly AcquisitionRow[]
  readonly landing_pages: readonly AcquisitionRow[]
}

export type FunnelOrderType = 'ordered' | 'strict' | 'unordered'

export interface FunnelStepSpec {
  readonly event: string
  readonly name?: string
  readonly filters?: readonly AnalyticsPropertyFilter[]
}

export interface FunnelPostRequest {
  readonly steps: readonly FunnelStepSpec[]
  readonly range?: DateRange
  readonly from?: FlexibleTimestamp
  readonly to?: FlexibleTimestamp
  readonly from_ms?: number
  readonly to_ms?: number
  readonly order_type?: FunnelOrderType
  readonly window_seconds?: number
  readonly breakdown?: string
  readonly breakdown_type?: BreakdownType
  readonly breakdown_group_type_index?: number
  readonly breakdown_limit?: number
  readonly aggregation_group_type_index?: number
  readonly filters?: readonly AnalyticsPropertyFilter[]
}

export interface FunnelStepResult {
  readonly step_index: number
  readonly event: string
  readonly name: string
  readonly count: number
  readonly conversion_rate_from_start: number
  readonly conversion_rate_from_previous: number
  readonly avg_time_to_convert_ms?: number
  readonly median_time_to_convert_ms?: number
  readonly p90_time_to_convert_ms?: number
}

export interface FunnelBreakdownResult {
  readonly breakdown_value: string
  readonly steps: readonly FunnelStepResult[]
}

export interface FunnelResponse {
  readonly order_type: FunnelOrderType
  readonly window_seconds: number
  readonly steps: readonly FunnelStepResult[]
  readonly breakdowns: readonly FunnelBreakdownResult[]
}

export type RetentionType = 'first_time' | 'recurring'

export type RetentionWindowType = 'fixed' | 'rolling'

export interface RetentionPostRequest {
  readonly target_event: string
  readonly returning_event?: string
  readonly range?: DateRange
  readonly from?: FlexibleTimestamp
  readonly to?: FlexibleTimestamp
  readonly from_ms?: number
  readonly to_ms?: number
  readonly period?: TimeInterval
  readonly periods_count?: number
  readonly retention_type?: RetentionType
  readonly window_type?: RetentionWindowType
  readonly filters?: readonly AnalyticsPropertyFilter[]
}

export interface RetentionCohortRow {
  readonly date: string
  readonly size: number
  readonly counts: readonly number[]
  readonly percentages: readonly number[]
}

export interface RetentionResponse {
  readonly target_event: string
  readonly returning_event: string
  readonly period: TimeInterval
  readonly retention_type: RetentionType
  readonly window_type: RetentionWindowType
  readonly cohorts: readonly RetentionCohortRow[]
}

export type CohortLogic = 'and' | 'or'

export type CountOp = 'gte' | 'gt' | 'lte' | 'lt' | 'eq'

export type CohortRule =
  | {
      readonly type: 'person_property'
      readonly filter: PropertyFilter
    }
  | {
      readonly type: 'performed_event'
      readonly event: string
      readonly count_op?: CountOp
      readonly count?: number
      readonly window_days?: number
      readonly filters?: readonly PropertyFilter[]
    }
  | {
      readonly type: 'did_not_perform_event'
      readonly event: string
      readonly window_days?: number
      readonly filters?: readonly PropertyFilter[]
    }
  | {
      readonly type: 'in_cohort'
      readonly cohort_id: number
      readonly negated?: boolean
    }

export interface CohortDefinition {
  readonly logic: CohortLogic
  readonly rules: readonly CohortRule[]
}

export interface CohortRecord {
  readonly id: number
  readonly project_id: number
  readonly name: string
  readonly description?: string
  readonly is_static: boolean
  readonly definition: CohortDefinition
  readonly member_count: number
  readonly last_computed_at?: string
  readonly created_at: string
  readonly updated_at: string
}

export interface CohortsListResponse {
  readonly cohorts: readonly CohortRecord[]
}

export interface CreateCohortInput {
  readonly name: string
  readonly description?: string
  readonly is_static?: boolean
  readonly definition?: CohortDefinition
  readonly static_person_ids?: readonly number[]
}

export interface RecomputeCohortResponse {
  readonly cohort_id: number
  readonly member_count: number
}

// ============================================================================
// Feature Flags & A/B Experiments
// ============================================================================

export type PropertyOperator =
  | 'exact'
  | 'is_not'
  | 'icontains'
  | 'not_icontains'
  | 'starts_with'
  | 'not_starts_with'
  | 'ends_with'
  | 'not_ends_with'
  | 'regex'
  | 'not_regex'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'not_between'
  | 'semver_eq'
  | 'semver_neq'
  | 'semver_gt'
  | 'semver_gte'
  | 'semver_lt'
  | 'semver_lte'
  | 'semver_tilde'
  | 'semver_caret'
  | 'semver_wildcard'
  | 'is_set'
  | 'is_not_set'
  | 'is_date_exact'
  | 'is_date_before'
  | 'is_date_after'
  | 'in'
  | 'not_in'
  | 'cohort'
  | 'flag_evaluates_to'

export type PropertyFilterType = 'person' | 'group' | 'cohort' | 'flag'

export interface PropertyFilter {
  readonly key: string
  readonly value?: unknown
  readonly operator?: PropertyOperator
  readonly type?: PropertyFilterType
  readonly negation?: boolean
  readonly group_type_index?: number
}

export interface FlagCondition {
  readonly properties?: readonly PropertyFilter[]
  readonly rollout_percentage?: number
  readonly variant?: string
  readonly aggregation_group_type_index?: number
}

export interface MultivariateVariant {
  readonly key: string
  readonly name?: string
  readonly rollout_percentage: number
}

export interface MultivariateConfig {
  readonly variants: readonly MultivariateVariant[]
}

export interface HoldoutConfig {
  readonly id: number
  readonly exclusion_percentage: number
}

export interface FlagFilters {
  readonly groups?: readonly FlagCondition[]
  readonly super_groups?: readonly FlagCondition[]
  readonly holdout?: HoldoutConfig
  readonly multivariate?: MultivariateConfig
  readonly aggregation_group_type_index?: number
  readonly payloads?: Readonly<Record<string, unknown>>
}

export interface FeatureFlag {
  readonly id: number
  readonly project_id: number
  readonly key: string
  readonly name?: string
  readonly active: boolean
  readonly deleted: boolean
  readonly ensure_experience_continuity: boolean
  readonly filters: FlagFilters
}

export interface ListFlagsQueryParams {
  readonly include_deleted?: boolean
}

export interface FlagsListResponse {
  readonly flags: readonly FeatureFlag[]
}

export interface CreateFlagInput {
  readonly key: string
  readonly name?: string
  readonly active?: boolean
  readonly ensure_experience_continuity?: boolean
  readonly filters?: FlagFilters
}

export interface PatchFlagRequest {
  readonly name?: string | null
  readonly active?: boolean
  readonly ensure_experience_continuity?: boolean
  readonly filters?: FlagFilters
}

export type ExperimentStatus = 'draft' | 'running' | 'paused' | 'completed'

export type ExperimentMetricType = 'conversion' | 'continuous'

export type ExperimentContinuousAggregation = 'sum_per_user' | 'avg_per_user'

export type SignificanceStatus =
  | 'significant_positive'
  | 'significant_negative'
  | 'not_significant'
  | 'insufficient_data'

export interface ExperimentVariantSpec {
  readonly key: string
  readonly weight: number
}

export interface Experiment {
  readonly id: number
  readonly project_id: number
  readonly name: string
  readonly description?: string
  readonly feature_flag_key: string
  readonly metric_type: ExperimentMetricType
  readonly goal_event: string
  readonly goal_property?: string
  readonly control_variant: string
  readonly variants: readonly ExperimentVariantSpec[]
  readonly status: ExperimentStatus
  readonly alpha: number
  readonly min_sample_size: number
  readonly start_at?: string
  readonly end_at?: string
}

export interface ExperimentsListResponse {
  readonly experiments: readonly Experiment[]
}

export interface CreateExperimentInput {
  readonly name: string
  readonly description?: string
  readonly feature_flag_key: string
  readonly metric_type?: ExperimentMetricType
  readonly goal_event: string
  readonly goal_property?: string
  readonly control_variant?: string
  readonly variants?: readonly ExperimentVariantSpec[]
  readonly status?: ExperimentStatus
  readonly alpha?: number
  readonly min_sample_size?: number
  readonly start_at?: string
  readonly end_at?: string
}

export interface PatchExperimentRequest {
  readonly name?: string
  readonly description?: string | null
  readonly metric_type?: ExperimentMetricType
  readonly goal_event?: string
  readonly goal_property?: string | null
  readonly control_variant?: string
  readonly variants?: readonly ExperimentVariantSpec[]
  readonly status?: ExperimentStatus
  readonly alpha?: number
  readonly min_sample_size?: number
  readonly start_at?: string | null
  readonly end_at?: string | null
}

export interface ExperimentResultsQueryParams {
  readonly start_at?: string
  readonly end_at?: string
  readonly alpha?: number
  readonly min_sample_size?: number
  readonly aggregation?: ExperimentContinuousAggregation
}

export interface ConfidenceInterval {
  readonly lower: number
  readonly upper: number
  readonly level: number
}

export interface SrmResult {
  readonly chi_squared: number
  readonly degrees_of_freedom: number
  readonly p_value: number
  readonly srm_detected: boolean
  readonly expected_counts: readonly number[]
}

export interface OmnibusChiSquaredResult {
  readonly chi_squared: number
  readonly degrees_of_freedom: number
  readonly p_value: number
}

export interface ConversionVariantStats {
  readonly key: string
  readonly is_control: boolean
  readonly exposures: number
  readonly conversions: number
  readonly conversion_rate: number
  readonly absolute_lift: number | null
  readonly relative_lift: number | null
  readonly z_score: number | null
  readonly p_value: number | null
  readonly adjusted_p_value: number | null
  readonly confidence_interval: ConfidenceInterval | null
  readonly bayesian_prob_beat_control: number | null
  readonly status: SignificanceStatus
}

export interface ContinuousVariantStats {
  readonly key: string
  readonly is_control: boolean
  readonly count: number
  readonly mean: number
  readonly variance: number
  readonly absolute_lift: number | null
  readonly relative_lift: number | null
  readonly t_statistic: number | null
  readonly degrees_of_freedom: number | null
  readonly p_value: number | null
  readonly adjusted_p_value: number | null
  readonly confidence_interval: ConfidenceInterval | null
  readonly status: SignificanceStatus
}

interface ExperimentResultsBase {
  readonly experiment_id: number
  readonly name: string
  readonly feature_flag_key: string
  readonly status: ExperimentStatus
  readonly goal_event: string
  readonly goal_property?: string
  readonly total_exposures: number
  readonly multiple_variant_exposures: number
  readonly control_key: string
  readonly srm: SrmResult
  readonly alpha: number
  readonly min_sample_size: number
}

export interface ConversionExperimentResultsResponse extends ExperimentResultsBase {
  readonly metric_type: 'conversion'
  readonly variants: readonly ConversionVariantStats[]
  readonly omnibus: OmnibusChiSquaredResult | null
}

export interface ContinuousExperimentResultsResponse extends ExperimentResultsBase {
  readonly metric_type: 'continuous'
  readonly variants: readonly ContinuousVariantStats[]
}

export type ExperimentResultsResponse =
  | ConversionExperimentResultsResponse
  | ContinuousExperimentResultsResponse

// ============================================================================
// Cursor-Paginated Explorer
// ============================================================================

export interface CursorPage<T> {
  readonly items: readonly T[]
  readonly next_cursor?: string
  readonly has_more: boolean
}

export interface EventRecord {
  readonly uuid: string
  readonly project_id: number
  readonly event: string
  readonly distinct_id: string
  readonly person_id?: number
  readonly timestamp: string
  readonly ts_ms: number
  readonly seq: number
  readonly session_id?: string
  readonly window_id?: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly groups: Readonly<Record<string, string>>
}

export interface PersonRecord {
  readonly id: number
  readonly project_id: number
  readonly uuid: string
  readonly is_identified: boolean
  readonly distinct_ids: readonly string[]
  readonly properties: Readonly<Record<string, unknown>>
  readonly created_at: string
  readonly updated_at: string
}

export interface PersonDetail {
  readonly person: PersonRecord
  readonly cohorts: readonly number[]
  readonly recent_events: readonly EventRecord[]
}

export interface GroupRecord {
  readonly id: number
  readonly project_id: number
  readonly group_type_index: number
  readonly group_type: string
  readonly group_key: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly created_at: string
  readonly updated_at: string
}

export interface EventsQueryParams {
  readonly event?: string
  readonly person_id?: number
  readonly distinct_id?: string
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
  readonly limit?: number
  readonly cursor?: string
}

export interface PersonsQueryParams {
  readonly search?: string
  readonly is_identified?: boolean
  readonly limit?: number
  readonly cursor?: string
}

export interface PersonDetailQueryParams {
  readonly recent_events_limit?: number
}

export interface GroupsQueryParams {
  readonly group_type?: string
  readonly group_type_index?: number
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

// ============================================================================
// Session Replays
// ============================================================================

export interface ReplaySessionSummary {
  readonly session_id: string
  readonly project_id: number
  readonly person_id?: number
  readonly distinct_id?: string
  readonly platform: string
  readonly capture_mode: string
  readonly start_ts_ms: number
  readonly end_ts_ms: number
  readonly duration_ms: number
  readonly chunk_count: number
  readonly total_bytes: number
  readonly viewport_w: number
  readonly viewport_h: number
  readonly has_full_snapshot: boolean
  readonly expires_at_ms: number
}

export interface ReplaySegmentMeta {
  readonly window_id: string
  readonly chunk_seq: number
  readonly stream_offset: number
  readonly byte_len: number
  readonly start_ts_ms: number
  readonly end_ts_ms: number
  readonly capture_mode: string
  readonly has_full_snapshot: boolean
  readonly storage: string
  readonly expires_at_ms: number
}

export interface ReplaySessionMeta extends ReplaySessionSummary {
  readonly stream_total_bytes: number
  readonly windows: readonly string[]
  readonly segments: readonly ReplaySegmentMeta[]
}

export interface ReplayEventsResponse {
  readonly session_id: string
  readonly events: readonly EventRecord[]
}

export interface ListReplaysQueryParams {
  readonly platform?: string
  readonly capture_mode?: string
  readonly person_id?: number
  readonly distinct_id?: string
  readonly from?: string
  readonly to?: string
  readonly from_ms?: number
  readonly to_ms?: number
  readonly min_duration_ms?: number
  readonly limit?: number
  readonly cursor?: string
}

export interface ReplayEventsQueryParams {
  readonly limit?: number
}

export type ByteRangeSpec =
  | { readonly start: number; readonly end?: number; readonly suffix?: never }
  | { readonly suffix: number; readonly start?: never; readonly end?: never }

export interface ReplayStreamOptions {
  readonly window_id?: string
  readonly range?: ByteRangeSpec
  readonly signal?: AbortSignal
}

export interface ReplayStreamResult {
  readonly bytes: Uint8Array
  readonly status: number
  readonly contentRange?: string
  readonly totalBytes?: number
}

// ============================================================================
// Read-Only SQL Console & External PostgreSQL Warehouse Sync
// ============================================================================

export type SqlParams = readonly unknown[] | Readonly<Record<string, unknown>>

export interface SqlQueryRequest {
  readonly sql: string
  readonly params?: SqlParams
  readonly limit?: number
}

export interface SqlQueryResponse {
  readonly columns: readonly string[]
  readonly rows: readonly (readonly unknown[])[]
  readonly row_count: number
  readonly truncated: boolean
  readonly elapsed_ms: number
}

export interface SqlColumnSchema {
  readonly name: string
  readonly column_type: string
  readonly not_null: boolean
  readonly primary_key: boolean
}

export interface SqlTableSchema {
  readonly name: string
  readonly schema: string
  readonly qualified_name: string
  readonly table_type: string
  readonly category: string
  readonly source_name?: string
  readonly pg_schema?: string
  readonly pg_table?: string
  readonly columns: readonly SqlColumnSchema[]
  readonly row_count_approx: number | null
  readonly row_count_truncated: boolean
}

export interface SqlSchemaResponse {
  readonly project_id: number
  readonly tables: readonly SqlTableSchema[]
}

export type TableSyncMode = 'full' | 'incremental'

export type PgRelationType = 'table' | 'view' | 'materialized_view'

export interface TableSyncConfig {
  readonly table: string
  readonly schema?: string
  readonly sync_mode?: TableSyncMode
  readonly cursor_column?: string
  readonly primary_key?: readonly string[]
}

export interface CreateWarehouseSourceBody {
  readonly name: string
  readonly dsn: string
  readonly schema_name?: string
  readonly tables?: readonly TableSyncConfig[]
  readonly sync_interval_secs?: number
  readonly enabled?: boolean
}

export interface PatchWarehouseSourceBody {
  readonly dsn?: string
  readonly schema_name?: string
  readonly tables?: readonly TableSyncConfig[]
  readonly sync_interval_secs?: number
  readonly enabled?: boolean
}

export interface WarehouseSourceView {
  readonly id: number
  readonly project_id: number
  readonly name: string
  readonly host: string
  readonly port: number
  readonly database_name: string
  readonly username: string
  readonly ssl_mode: string
  readonly schema_name: string
  readonly tables: readonly TableSyncConfig[]
  readonly sync_interval_secs: number
  readonly enabled: boolean
  readonly last_synced_at?: string
  readonly last_sync_status?: string
  readonly last_sync_error?: string
  readonly created_at: string
  readonly updated_at: string
}

export interface WarehouseSourcesListResponse {
  readonly sources: readonly WarehouseSourceView[]
}

export interface TableSyncResult {
  readonly pg_schema: string
  readonly pg_table: string
  readonly sqlite_table: string
  readonly relation_type: PgRelationType
  readonly sync_mode: TableSyncMode
  readonly rows_synced: number
  readonly total_rows: number
  readonly last_cursor_value?: string
  readonly status: string
  readonly error?: string
}

export interface SourceSyncReport {
  readonly source_id: number
  readonly source_name: string
  readonly status: string
  readonly elapsed_ms: number
  readonly tables: readonly TableSyncResult[]
}

export interface WarehouseSyncRunRecord {
  readonly id: number
  readonly source_id: number
  readonly project_id: number
  readonly table_name: string
  readonly target_sqlite_table: string
  readonly sync_mode: string
  readonly status: string
  readonly rows_synced: number
  readonly cursor_value?: string
  readonly error_message?: string
  readonly started_at: string
  readonly finished_at?: string
}

export interface WarehouseRunsListResponse {
  readonly runs: readonly WarehouseSyncRunRecord[]
}

export interface SyncedColumnMeta {
  readonly name: string
  readonly pg_type: string
  readonly sqlite_type: string
  readonly nullable: boolean
  readonly primary_key: boolean
}

export interface SyncedWarehouseTableInfo {
  readonly source_id: number
  readonly source_name: string
  readonly pg_schema: string
  readonly pg_table: string
  readonly sqlite_table: string
  readonly relation_type: string
  readonly sync_mode: string
  readonly cursor_column?: string
  readonly last_cursor_value?: string
  readonly row_count: number
  readonly columns: unknown
  readonly last_synced_at?: string
  readonly last_status?: string
}

export interface WarehouseTablesListResponse {
  readonly tables: readonly SyncedWarehouseTableInfo[]
}

export interface DeleteWarehouseSourceOptions {
  readonly drop_tables?: boolean
  readonly signal?: AbortSignal
}

export interface ListWarehouseRunsQueryParams {
  readonly limit?: number
}

// ============================================================================
// Backups
// ============================================================================

export type BackupType = 'core' | 'events'

export type BackupScope = 'all' | 'core' | 'events'

export type BackupStatus = 'running' | 'succeeded' | 'failed'

export interface BackupRecord {
  readonly id: number
  readonly backup_type: BackupType
  readonly object_key: string
  readonly size_bytes: number
  readonly status: BackupStatus
  readonly error_message?: string
  readonly started_at: string
  readonly finished_at?: string
}

export interface ListBackupsQueryParams {
  readonly limit?: number
  readonly backup_type?: BackupType
}

export interface ListBackupsResponse {
  readonly backups: readonly BackupRecord[]
  readonly total: number
}

export interface BackupRunRequest {
  readonly scope?: BackupScope
  readonly backup_type?: BackupScope
  readonly date?: string
  readonly force?: boolean
}

export interface BackupRunResult {
  readonly status: string
  readonly backups: readonly BackupRecord[]
  readonly core?: BackupRecord
  readonly events: readonly BackupRecord[]
  readonly events_exported: number
  readonly elapsed_ms: number
}
