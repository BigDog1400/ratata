import type {
  CreateApiKeyRequest,
  CreateCohortInput,
  CreateExperimentInput,
  CreateFlagInput,
  CreateProjectRequest,
  CreateWarehouseSourceBody,
  FlagCondition,
  FunnelPostRequest,
  LoginRequest,
  PropertyOperator,
  RetentionPostRequest,
  SetupRequest,
  SqlParams,
  SqlQueryRequest,
} from '../api/types.js'

export const PROPERTY_OPERATORS: readonly PropertyOperator[] = [
  'exact',
  'is_not',
  'icontains',
  'not_icontains',
  'starts_with',
  'not_starts_with',
  'ends_with',
  'not_ends_with',
  'regex',
  'not_regex',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not_between',
  'semver_eq',
  'semver_neq',
  'semver_gt',
  'semver_gte',
  'semver_lt',
  'semver_lte',
  'semver_tilde',
  'semver_caret',
  'semver_wildcard',
  'is_set',
  'is_not_set',
  'is_date_exact',
  'is_date_before',
  'is_date_after',
  'in',
  'not_in',
  'cohort',
  'flag_evaluates_to',
] as const

const PROPERTY_OPERATOR_SET: ReadonlySet<string> = new Set(PROPERTY_OPERATORS)

export const MIN_VALID_TS_MS = 0
export const MAX_VALID_TS_MS = 253_370_764_799_999
export const MAX_ANALYTICS_RANGE_DAYS = 3_660
export const MAX_ANALYTICS_RANGE_MS = MAX_ANALYTICS_RANGE_DAYS * 86_400_000
export const MAX_COHORT_WINDOW_DAYS = 4_294_967_295
export const MAX_SQL_QUERY_BYTES = 65_536
export const MAX_SQL_PARAMS_ENTRIES = 256

const UTF8_ENCODER = new TextEncoder()
const EMAIL_DISALLOWED_RE = /[\s\p{Cc}]/u
const FLAG_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/
const WAREHOUSE_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
const PG_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/
const API_KEY_TYPES: ReadonlySet<string> = new Set(['public', 'admin', 'mcp'])

export interface ValidationIssue {
  readonly field: string
  readonly message: string
}

export type ValidationResult =
  | { readonly valid: true; readonly errors: readonly [] }
  | { readonly valid: false; readonly errors: readonly ValidationIssue[] }

function makeResult(errors: readonly ValidationIssue[]): ValidationResult {
  return errors.length === 0 ? { valid: true, errors: [] } : { valid: false, errors }
}

export function isValidPropertyOperator(value: string): value is PropertyOperator {
  return PROPERTY_OPERATOR_SET.has(value)
}

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength
}

export function codePointLength(value: string): number {
  return Array.from(value).length
}

export function validateEmail(email: string): ValidationResult {
  const errors: ValidationIssue[] = []
  const trimmed = email.trim()
  const byteLen = utf8ByteLength(trimmed)
  if (byteLen === 0 || byteLen > 254 || utf8ByteLength(trimmed.toLowerCase()) > 254) {
    errors.push({ field: 'email', message: 'Email must be 1..=254 bytes' })
  } else if (EMAIL_DISALLOWED_RE.test(trimmed)) {
    errors.push({ field: 'email', message: 'Email must not contain whitespace or control chars' })
  } else {
    const atIndex = trimmed.indexOf('@')
    if (
      atIndex <= 0 ||
      atIndex !== trimmed.lastIndexOf('@') ||
      atIndex === trimmed.length - 1
    ) {
      errors.push({
        field: 'email',
        message: 'Email must contain a single @ with local and domain',
      })
    }
  }
  return makeResult(errors)
}

export function validatePassword(password: string): ValidationResult {
  const errors: ValidationIssue[] = []
  const byteLen = utf8ByteLength(password)
  if (byteLen < 8 || byteLen > 1024) {
    errors.push({ field: 'password', message: 'Password must be 8..=1024 UTF-8 bytes' })
  }
  return makeResult(errors)
}

export function validateAuthSetup(input: SetupRequest): ValidationResult {
  const errors: ValidationIssue[] = [
    ...validateEmail(input.email).errors,
    ...validatePassword(input.password).errors,
  ]
  if (input.name !== undefined && codePointLength(input.name.trim()) > 128) {
    errors.push({ field: 'name', message: 'Name must be <= 128 characters' })
  }
  return makeResult(errors)
}

export function validateAuthLogin(input: LoginRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  const trimmedEmail = input.email.trim()
  const emailBytes = utf8ByteLength(trimmedEmail)
  if (emailBytes === 0 || emailBytes > 254 || utf8ByteLength(trimmedEmail.toLowerCase()) > 254) {
    errors.push({ field: 'email', message: 'Email is required (<= 254 bytes)' })
  }
  const pwBytes = utf8ByteLength(input.password)
  if (pwBytes === 0 || pwBytes > 1024) {
    errors.push({ field: 'password', message: 'Password is required (<= 1024 bytes)' })
  }
  return makeResult(errors)
}

export function validateProjectInput(input: CreateProjectRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  const nameLen = codePointLength(input.name.trim())
  if (nameLen === 0 || nameLen > 128) {
    errors.push({ field: 'name', message: 'Project name must be 1..=128 characters' })
  }
  if (input.timezone !== undefined && input.timezone.trim().length === 0) {
    errors.push({ field: 'timezone', message: 'Timezone must not be empty' })
  }
  if (
    input.retention_days !== undefined &&
    (!Number.isInteger(input.retention_days) ||
      input.retention_days < 1 ||
      input.retention_days > 3650)
  ) {
    errors.push({
      field: 'retention_days',
      message: 'retention_days must be an integer in 1..=3650',
    })
  }
  if (
    input.replay_ttl_days !== undefined &&
    (!Number.isInteger(input.replay_ttl_days) ||
      input.replay_ttl_days < 1 ||
      input.replay_ttl_days > 365)
  ) {
    errors.push({
      field: 'replay_ttl_days',
      message: 'replay_ttl_days must be an integer in 1..=365',
    })
  }
  return makeResult(errors)
}

export function validateApiKeyInput(input: CreateApiKeyRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  const nameLen = codePointLength(input.name.trim())
  if (nameLen === 0 || nameLen > 128) {
    errors.push({ field: 'name', message: 'API key name must be 1..=128 characters' })
  }
  if (!API_KEY_TYPES.has(input.key_type)) {
    errors.push({ field: 'key_type', message: 'key_type must be public, admin, or mcp' })
  }
  return makeResult(errors)
}

export function validateFlagKey(key: string): ValidationResult {
  const errors: ValidationIssue[] = []
  if (!FLAG_KEY_RE.test(key) || key === '.' || key === '..') {
    errors.push({
      field: 'key',
      message: 'Flag key must match ^[a-zA-Z0-9._-]{1,128}$ and must not be . or ..',
    })
  }
  return makeResult(errors)
}

export function parseJsonPayload(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string } {
  try {
    return { ok: true, value: JSON.parse(raw.trim()) as unknown }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}

function isValidGroupIndex(idx: number): boolean {
  return Number.isInteger(idx) && idx >= 0 && idx <= 4
}

function validateFlagConditionGroups(
  groups: readonly FlagCondition[] | undefined,
  prefix: 'filters.groups' | 'filters.super_groups',
  errors: ValidationIssue[],
): void {
  if (groups === undefined) {
    return
  }
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]!
    if (
      group.rollout_percentage !== undefined &&
      (!Number.isFinite(group.rollout_percentage) ||
        group.rollout_percentage < 0 ||
        group.rollout_percentage > 100)
    ) {
      errors.push({
        field: `${prefix}[${i}].rollout_percentage`,
        message: 'rollout_percentage must be finite in 0..=100',
      })
    }
    if (
      group.aggregation_group_type_index !== undefined &&
      !isValidGroupIndex(group.aggregation_group_type_index)
    ) {
      errors.push({
        field: `${prefix}[${i}].aggregation_group_type_index`,
        message: 'aggregation_group_type_index must be an integer in 0..=4',
      })
    }
  }
}

export function validateFlagInput(input: CreateFlagInput): ValidationResult {
  const errors: ValidationIssue[] = [...validateFlagKey(input.key).errors]
  const filters = input.filters
  if (filters === undefined) {
    return makeResult(errors)
  }

  if (
    filters.aggregation_group_type_index !== undefined &&
    !isValidGroupIndex(filters.aggregation_group_type_index)
  ) {
    errors.push({
      field: 'filters.aggregation_group_type_index',
      message: 'aggregation_group_type_index must be an integer in 0..=4',
    })
  }

  if (filters.holdout !== undefined) {
    const pct = filters.holdout.exclusion_percentage
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      errors.push({
        field: 'filters.holdout.exclusion_percentage',
        message: 'Holdout exclusion_percentage must be finite in 0..=100',
      })
    }
  }

  validateFlagConditionGroups(filters.groups, 'filters.groups', errors)
  validateFlagConditionGroups(filters.super_groups, 'filters.super_groups', errors)

  if (filters.multivariate !== undefined) {
    const seenKeys = new Set<string>()
    let sum = 0
    for (let i = 0; i < filters.multivariate.variants.length; i++) {
      const variant = filters.multivariate.variants[i]!
      const key = variant.key.trim()
      if (key.length === 0) {
        errors.push({
          field: `filters.multivariate.variants[${i}].key`,
          message: 'Variant key must not be empty',
        })
      } else if (seenKeys.has(key)) {
        errors.push({
          field: `filters.multivariate.variants[${i}].key`,
          message: `Duplicate variant key '${key}'`,
        })
      } else {
        seenKeys.add(key)
      }
      if (!Number.isFinite(variant.rollout_percentage) || variant.rollout_percentage < 0) {
        errors.push({
          field: `filters.multivariate.variants[${i}].rollout_percentage`,
          message: 'Variant rollout_percentage must be finite and >= 0',
        })
      } else {
        sum += variant.rollout_percentage
      }
    }
    if (sum > 100 + 1e-6) {
      errors.push({
        field: 'filters.multivariate.variants',
        message: 'Sum of multivariate rollout percentages must be <= 100',
      })
    }
  }

  return makeResult(errors)
}

export function validateFunnelRequest(input: FunnelPostRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  if (input.steps.length < 2 || input.steps.length > 16) {
    errors.push({ field: 'steps', message: 'Funnel must have between 2 and 16 steps' })
  }
  for (let i = 0; i < input.steps.length; i++) {
    if (input.steps[i]!.event.trim().length === 0) {
      errors.push({ field: `steps[${i}].event`, message: 'Step event must not be empty' })
    }
  }
  if (
    input.window_seconds !== undefined &&
    (!Number.isSafeInteger(input.window_seconds) || input.window_seconds < 1)
  ) {
    errors.push({ field: 'window_seconds', message: 'window_seconds must be an integer >= 1' })
  }
  if (
    input.aggregation_group_type_index !== undefined &&
    !isValidGroupIndex(input.aggregation_group_type_index)
  ) {
    errors.push({
      field: 'aggregation_group_type_index',
      message: 'aggregation_group_type_index must be an integer in 0..=4',
    })
  }
  if (
    input.breakdown_group_type_index !== undefined &&
    !isValidGroupIndex(input.breakdown_group_type_index)
  ) {
    errors.push({
      field: 'breakdown_group_type_index',
      message: 'breakdown_group_type_index must be an integer in 0..=4',
    })
  }
  return makeResult(errors)
}

export function validateRetentionRequest(input: RetentionPostRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  if (input.target_event.trim().length === 0) {
    errors.push({ field: 'target_event', message: 'target_event must not be empty' })
  }
  if (
    input.periods_count !== undefined &&
    (!Number.isInteger(input.periods_count) ||
      input.periods_count < 1 ||
      input.periods_count > 60)
  ) {
    errors.push({ field: 'periods_count', message: 'periods_count must be an integer in 1..=60' })
  }
  return makeResult(errors)
}

export function validateCohortInput(input: CreateCohortInput): ValidationResult {
  const errors: ValidationIssue[] = []
  const nameLen = codePointLength(input.name.trim())
  if (nameLen === 0 || nameLen > 128) {
    errors.push({ field: 'name', message: 'Cohort name must be 1..=128 characters' })
  }
  const rules = input.definition?.rules ?? []
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]!
    if (rule.type === 'performed_event' || rule.type === 'did_not_perform_event') {
      if (rule.event.trim().length === 0) {
        errors.push({
          field: `definition.rules[${i}].event`,
          message: 'Rule event must not be empty',
        })
      }
      if (
        rule.window_days !== undefined &&
        (!Number.isSafeInteger(rule.window_days) ||
          rule.window_days < 1 ||
          rule.window_days > MAX_COHORT_WINDOW_DAYS)
      ) {
        errors.push({
          field: `definition.rules[${i}].window_days`,
          message: `window_days must be an integer in 1..=${MAX_COHORT_WINDOW_DAYS}`,
        })
      }
      if (
        rule.type === 'performed_event' &&
        rule.count !== undefined &&
        (!Number.isSafeInteger(rule.count) || rule.count < 0)
      ) {
        errors.push({
          field: `definition.rules[${i}].count`,
          message: 'count must be a finite non-negative integer',
        })
      }
    } else if (rule.type === 'person_property') {
      if (rule.filter.key.trim().length === 0) {
        errors.push({
          field: `definition.rules[${i}].filter.key`,
          message: 'Property filter key must not be empty',
        })
      }
    } else if (!Number.isSafeInteger(rule.cohort_id) || rule.cohort_id <= 0) {
      errors.push({
        field: `definition.rules[${i}].cohort_id`,
        message: 'cohort_id must be a positive integer',
      })
    }
  }
  return makeResult(errors)
}

export function validateExperimentInput(input: CreateExperimentInput): ValidationResult {
  const errors: ValidationIssue[] = []
  if (input.name.trim().length === 0) {
    errors.push({ field: 'name', message: 'Experiment name must not be empty' })
  }
  if (input.feature_flag_key.trim().length === 0) {
    errors.push({ field: 'feature_flag_key', message: 'feature_flag_key must not be empty' })
  }
  if (input.goal_event.trim().length === 0) {
    errors.push({ field: 'goal_event', message: 'goal_event must not be empty' })
  }
  if (
    input.alpha !== undefined &&
    (!Number.isFinite(input.alpha) || input.alpha <= 0 || input.alpha >= 1)
  ) {
    errors.push({ field: 'alpha', message: 'alpha must be finite strictly between 0 and 1' })
  }
  if (
    input.min_sample_size !== undefined &&
    (!Number.isSafeInteger(input.min_sample_size) || input.min_sample_size < 0)
  ) {
    errors.push({
      field: 'min_sample_size',
      message: 'min_sample_size must be a non-negative integer',
    })
  }
  if (input.variants !== undefined && input.variants.length > 0) {
    const seenKeys = new Set<string>()
    let positiveWeightCount = 0
    for (let i = 0; i < input.variants.length; i++) {
      const v = input.variants[i]!
      const key = v.key.trim()
      if (key.length === 0) {
        errors.push({ field: `variants[${i}].key`, message: 'Variant key must not be empty' })
      } else if (seenKeys.has(key)) {
        errors.push({ field: `variants[${i}].key`, message: `Duplicate variant key '${key}'` })
      } else {
        seenKeys.add(key)
      }
      if (!Number.isFinite(v.weight) || v.weight < 0) {
        errors.push({
          field: `variants[${i}].weight`,
          message: 'Variant weight must be finite and >= 0',
        })
      } else if (v.weight > 0) {
        positiveWeightCount += 1
      }
    }
    if (positiveWeightCount === 0) {
      errors.push({ field: 'variants', message: 'At least one variant must have weight > 0' })
    }
    const control = (input.control_variant ?? 'control').trim()
    if (!input.variants.some((v) => v.key === control)) {
      errors.push({
        field: 'control_variant',
        message: `control_variant '${control}' must match one of the configured variants`,
      })
    }
  }
  return makeResult(errors)
}

function sqlParamsEntryCount(params: unknown): number | null {
  if (params === null || typeof params !== 'object') {
    return null
  }
  return Array.isArray(params) ? params.length : Object.keys(params).length
}

export function parseSqlParamsJson(
  raw: string,
): { readonly ok: true; readonly value: SqlParams } | { readonly ok: false; readonly error: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: true, value: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
  const entryCount = sqlParamsEntryCount(parsed)
  if (entryCount === null) {
    return { ok: false, error: 'SQL params must be a JSON array or object' }
  }
  if (entryCount > MAX_SQL_PARAMS_ENTRIES) {
    return {
      ok: false,
      error: `SQL params must have <= ${MAX_SQL_PARAMS_ENTRIES} entries`,
    }
  }
  return { ok: true, value: parsed as SqlParams }
}

export function validateSqlQueryInput(input: SqlQueryRequest): ValidationResult {
  const errors: ValidationIssue[] = []
  if (input.sql.trim().length === 0) {
    errors.push({ field: 'sql', message: 'SQL query must not be empty' })
  } else if (input.sql.includes('\0')) {
    errors.push({ field: 'sql', message: 'SQL query must not contain NUL bytes' })
  } else if (utf8ByteLength(input.sql) > MAX_SQL_QUERY_BYTES) {
    errors.push({
      field: 'sql',
      message: `SQL query exceeds ${MAX_SQL_QUERY_BYTES} UTF-8 bytes`,
    })
  }
  if (
    input.limit !== undefined &&
    (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)
  ) {
    errors.push({ field: 'limit', message: 'SQL limit must be an integer in 1..=1000' })
  }
  if (input.params !== undefined) {
    const entryCount = sqlParamsEntryCount(input.params)
    if (entryCount === null) {
      errors.push({
        field: 'params',
        message: 'SQL params must be a JSON array or object',
      })
    } else if (entryCount > MAX_SQL_PARAMS_ENTRIES) {
      errors.push({
        field: 'params',
        message: `SQL params must have <= ${MAX_SQL_PARAMS_ENTRIES} entries`,
      })
    }
  }
  return makeResult(errors)
}

export function validatePgIdentifier(ident: string, field: string): ValidationIssue | null {
  if (!PG_IDENT_RE.test(ident) || ident.includes('--')) {
    return {
      field,
      message: `Invalid PostgreSQL identifier '${ident}'`,
    }
  }
  return null
}

export function validateWarehouseSourceInput(input: CreateWarehouseSourceBody): ValidationResult {
  const errors: ValidationIssue[] = []
  if (!WAREHOUSE_NAME_RE.test(input.name)) {
    errors.push({
      field: 'name',
      message: 'Warehouse source name must match ^[a-z][a-z0-9_]{0,31}$',
    })
  }
  if (input.dsn.trim().length === 0 || input.dsn.includes('\0')) {
    errors.push({ field: 'dsn', message: 'DSN must be non-empty and contain no NUL bytes' })
  }
  const defaultSchema = input.schema_name ?? 'public'
  const schemaIssue = validatePgIdentifier(defaultSchema, 'schema_name')
  if (schemaIssue !== null) {
    errors.push(schemaIssue)
  }
  if (
    input.sync_interval_secs !== undefined &&
    (!Number.isSafeInteger(input.sync_interval_secs) || input.sync_interval_secs < 0)
  ) {
    errors.push({
      field: 'sync_interval_secs',
      message: 'sync_interval_secs must be an integer >= 0',
    })
  }

  const seenRelations = new Set<string>()
  const tables = input.tables ?? []
  for (let i = 0; i < tables.length; i++) {
    const tbl = tables[i]!
    const effectiveSchema = tbl.schema ?? defaultSchema
    if (tbl.schema !== undefined) {
      const sErr = validatePgIdentifier(tbl.schema, `tables[${i}].schema`)
      if (sErr !== null) errors.push(sErr)
    }
    const tErr = validatePgIdentifier(tbl.table, `tables[${i}].table`)
    if (tErr !== null) errors.push(tErr)

    const relKey = `${effectiveSchema}.${tbl.table}`
    if (seenRelations.has(relKey)) {
      errors.push({
        field: `tables[${i}].table`,
        message: `Duplicate table entry '${relKey}'`,
      })
    } else {
      seenRelations.add(relKey)
    }

    if (tbl.sync_mode === 'incremental' && (tbl.cursor_column === undefined || tbl.cursor_column.trim().length === 0)) {
      errors.push({
        field: `tables[${i}].cursor_column`,
        message: 'Incremental sync requires cursor_column',
      })
    } else if (tbl.cursor_column !== undefined) {
      const cErr = validatePgIdentifier(tbl.cursor_column, `tables[${i}].cursor_column`)
      if (cErr !== null) errors.push(cErr)
    }

    const seenPks = new Set<string>()
    const pks = tbl.primary_key ?? []
    for (let j = 0; j < pks.length; j++) {
      const pk = pks[j]!
      const pkErr = validatePgIdentifier(pk, `tables[${i}].primary_key[${j}]`)
      if (pkErr !== null) errors.push(pkErr)
      if (seenPks.has(pk)) {
        errors.push({
          field: `tables[${i}].primary_key[${j}]`,
          message: `Duplicate primary key column '${pk}'`,
        })
      } else {
        seenPks.add(pk)
      }
    }
  }

  return makeResult(errors)
}

export function validateDateRangeMs(fromMs: number, toMs: number): ValidationResult {
  const errors: ValidationIssue[] = []
  if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs)) {
    errors.push({ field: 'range', message: 'Timestamps must be finite safe integers' })
  } else if (fromMs > toMs) {
    errors.push({ field: 'range', message: 'fromMs must be <= toMs' })
  } else if (fromMs < MIN_VALID_TS_MS || toMs > MAX_VALID_TS_MS) {
    errors.push({
      field: 'range',
      message: `Timestamps must be in ${MIN_VALID_TS_MS}..=${MAX_VALID_TS_MS}`,
    })
  } else if (toMs - fromMs > MAX_ANALYTICS_RANGE_MS) {
    errors.push({
      field: 'range',
      message: `Date range must not exceed ${MAX_ANALYTICS_RANGE_DAYS} days`,
    })
  }
  return makeResult(errors)
}
