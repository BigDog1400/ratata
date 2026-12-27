/*
 * Contract — Client-Side Validation Rules Matching Live `ratata-server` Bounds
 *
 * Owns:
 *   - src/lib/validation.ts
 *
 * Laws verified:
 *   1. validation-unicode-auth-project-key-flag: utf8ByteLength, codePointLength,
 *      isValidPropertyOperator, validateEmail, validatePassword, validateAuthSetup,
 *      validateAuthLogin, validateProjectInput, validateApiKeyInput, validateFlagKey,
 *      parseJsonPayload, and validateFlagInput match an independent reference oracle
 *      (including exact field names, error messages, and boundary inclusivity).
 *   2. validation-analytics-sql-warehouse-range: validateFunnelRequest, validateRetentionRequest,
 *      validateCohortInput, validateExperimentInput, parseSqlParamsJson, validateSqlQueryInput,
 *      validatePgIdentifier, validateWarehouseSourceInput, and validateDateRangeMs match exact
 *      Rust server bounds, field names, and non-empty messages across random and boundary inputs.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import type {
  ApiKeyType,
  CohortRule,
  CreateApiKeyRequest,
  CreateCohortInput,
  CreateExperimentInput,
  CreateFlagInput,
  CreateProjectRequest,
  CreateWarehouseSourceBody,
  FunnelPostRequest,
  LoginRequest,
  RetentionPostRequest,
  SetupRequest,
  SqlParams,
  SqlQueryRequest,
} from '../src/api/types.js'
import {
  PROPERTY_OPERATORS,
  codePointLength,
  isValidPropertyOperator,
  parseJsonPayload,
  parseSqlParamsJson,
  utf8ByteLength,
  validateApiKeyInput,
  validateAuthLogin,
  validateAuthSetup,
  validateCohortInput,
  validateDateRangeMs,
  validateEmail,
  validateExperimentInput,
  validateFlagInput,
  validateFlagKey,
  validateFunnelRequest,
  validatePassword,
  validatePgIdentifier,
  validateProjectInput,
  validateRetentionRequest,
  validateSqlQueryInput,
  validateWarehouseSourceInput,
} from '../src/lib/validation.js'
import type { ValidationIssue, ValidationResult } from '../src/lib/validation.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

function summarizeValidation(res: ValidationResult) {
  return {
    valid: res.valid,
    errors: res.errors.map((e) => ({
      field: e.field,
      hasMsg: typeof e.message === 'string' && e.message.length > 0,
      message: e.message,
    })),
  }
}

const SPEC_MAX_COHORT_WINDOW_DAYS = 4_294_967_295
const SPEC_MIN_VALID_TS_MS = 0
const SPEC_MAX_VALID_TS_MS = 253_370_764_799_999

const REF_OPERATORS = [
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

function refUtf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

function refCodePoints(s: string): number {
  return [...s].length
}

function refResult(errors: readonly ValidationIssue[]) {
  return {
    valid: errors.length === 0,
    errors: errors.map((e) => ({ field: e.field, hasMsg: true, message: e.message })),
  }
}

function refValidateEmail(email: string): ValidationIssue[] {
  const t = email.trim()
  const b = refUtf8Bytes(t)
  if (b === 0 || b > 254 || refUtf8Bytes(t.toLowerCase()) > 254) {
    return [{ field: 'email', message: 'Email must be 1..=254 bytes' }]
  }
  if (/[\s\p{Cc}]/u.test(t)) {
    return [{ field: 'email', message: 'Email must not contain whitespace or control chars' }]
  }
  const idx = t.indexOf('@')
  if (idx <= 0 || idx !== t.lastIndexOf('@') || idx === t.length - 1) {
    return [{ field: 'email', message: 'Email must contain a single @ with local and domain' }]
  }
  return []
}

function refValidatePassword(pw: string): ValidationIssue[] {
  const b = refUtf8Bytes(pw)
  if (b < 8 || b > 1024) {
    return [{ field: 'password', message: 'Password must be 8..=1024 UTF-8 bytes' }]
  }
  return []
}

function refGroupIdxOk(idx: number): boolean {
  return Number.isInteger(idx) && idx >= 0 && idx <= 4
}

// ---------------------------------------------------------------------------
// Property 1: Unicode, Operators, Auth, Projects, Keys, Flags
// ---------------------------------------------------------------------------

interface AuthFlagHistory {
  readonly preset:
    | 'generated'
    | 'lone-surrogate-and-exact-boundaries'
    | 'all-invalid-branches'
    | 'flag-exact-rollout-boundaries'
  readonly sampleStr: string
  readonly operatorCandidate: string
  readonly setupEmail: string
  readonly setupPassword: string
  readonly setupName: string | undefined
  readonly loginEmail: string
  readonly loginPassword: string
  readonly projectName: string
  readonly projectTz: string | undefined
  readonly retentionDays: number | undefined
  readonly replayTtlDays: number | undefined
  readonly apiKeyName: string
  readonly apiKeyType: string
  readonly rawJson: string
  readonly flagKey: string
  readonly flagFilterShape: number
}

interface AuthFlagPlan {
  readonly sampleStr: string
  readonly operatorCandidate: string
  readonly setup: SetupRequest
  readonly login: LoginRequest
  readonly project: CreateProjectRequest
  readonly apiKey: CreateApiKeyRequest
  readonly rawJson: string
  readonly flag: CreateFlagInput
}

const authFlagHistoryArb: fc.Arbitrary<AuthFlagHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'lone-surrogate-and-exact-boundaries',
    'all-invalid-branches',
    'flag-exact-rollout-boundaries',
  ),
  sampleStr: fc.oneof(
    fc.string({ maxLength: 30 }),
    fc.constantFrom('abc', 'éé', '🚀🎉', '你好世界', '\uD800x', 'a\u007fb'),
  ),
  operatorCandidate: fc.oneof(
    fc.constantFrom(...REF_OPERATORS),
    fc.constantFrom('', 'min', 'max', 'flag', 'unknown_op'),
  ),
  setupEmail: fc.constantFrom(
    'admin@example.com',
    '  user@test.io  ',
    '',
    'noat.com',
    '@domain.com',
    'local@',
    'a@b@c.com',
    'bad space@x.com',
    'bad\x01@x.com',
    'bad\x7f@x.com',
    'a\u00A0b@example.com',
    'a\u0085b@example.com',
    'a\u009Bb@example.com',
    'a\u2003b@example.com',
    'a\u2028b@example.com',
    'a\u3000b@example.com',
    `${'a'.repeat(248)}@b.com`,
    `${'a'.repeat(250)}@b.com`,
    `${'İ'.repeat(124)}@b.com`,
    `${'ẞ'.repeat(83)}@b.com`,
  ),
  setupPassword: fc.constantFrom(
    '1234567',
    '12345678',
    'éééé',
    'a'.repeat(1024),
    'a'.repeat(1025),
  ),
  setupName: fc.constantFrom(undefined, 'Admin', '🚀'.repeat(128), '🚀'.repeat(129)),
  loginEmail: fc.constantFrom(
    'a@b.co',
    '',
    '   ',
    'x'.repeat(254),
    'x'.repeat(255),
    `${'İ'.repeat(124)}@b.com`,
    `${'ẞ'.repeat(83)}@b.com`,
  ),
  loginPassword: fc.constantFrom('', 'x', 'p'.repeat(1024), 'p'.repeat(1025)),
  projectName: fc.constantFrom('My App', '  ', 'x'.repeat(128), 'x'.repeat(129)),
  projectTz: fc.constantFrom(undefined, 'UTC', '', '   '),
  retentionDays: fc.constantFrom(undefined, 0, 1, 90, 3650, 3651, 1.5),
  replayTtlDays: fc.constantFrom(undefined, 0, 1, 7, 365, 366, 2.5),
  apiKeyName: fc.constantFrom('Key 1', '', 'k'.repeat(128), 'k'.repeat(129)),
  apiKeyType: fc.constantFrom('public', 'admin', 'mcp', 'invalid'),
  rawJson: fc.constantFrom('', '   ', '{"a":1}', '[1,2]', 'true', '{bad'),
  flagKey: fc.constantFrom('valid_key-1.0', 'a..b', '.', '..', '', 'bad key', 'a'.repeat(128), 'a'.repeat(129)),
  flagFilterShape: fc.integer({ min: 0, max: 12 }),
})

function resolveAuthFlagPlan(h: AuthFlagHistory): AuthFlagPlan {
  if (h.preset === 'lone-surrogate-and-exact-boundaries') {
    return {
      sampleStr: '\uD800a\u00e9\u4e2d🚀',
      operatorCandidate: 'flag_evaluates_to',
      setup: { email: `${'a'.repeat(248)}@b.com`, password: '12345678', name: 'a'.repeat(128) },
      login: { email: 'x'.repeat(254), password: 'p'.repeat(1024) },
      project: { name: 'P', timezone: 'UTC', retention_days: 3650, replay_ttl_days: 365 },
      apiKey: { name: 'k'.repeat(128), key_type: 'mcp' },
      rawJson: '{"ok":true}',
      flag: {
        key: 'flag_1.2-a',
        filters: {
          aggregation_group_type_index: 4,
          holdout: { id: 1, exclusion_percentage: 100 },
          groups: [{ rollout_percentage: 0, aggregation_group_type_index: 0 }],
          multivariate: {
            variants: [
              { key: 'a', rollout_percentage: 0 },
              { key: 'b', rollout_percentage: 100 + 1e-6 },
            ],
          },
        },
      },
    }
  }
  if (h.preset === 'flag-exact-rollout-boundaries') {
    return {
      sampleStr: 'hello',
      operatorCandidate: 'exact',
      setup: { email: 'a!@b.com', password: 'a'.repeat(1024), name: 'Ok' },
      login: { email: 'a@b.c', password: '1' },
      project: { name: 'a'.repeat(128), timezone: 'UTC', retention_days: 1, replay_ttl_days: 1 },
      apiKey: { name: 'Key', key_type: 'admin' },
      rawJson: '[1]',
      flag: {
        key: 'flag_bounds',
        filters: {
          aggregation_group_type_index: 0,
          holdout: { id: 1, exclusion_percentage: 0 },
          groups: [{ rollout_percentage: 100, aggregation_group_type_index: 4 }],
          multivariate: {
            variants: [
              { key: 'a', rollout_percentage: 50 },
              { key: 'b', rollout_percentage: 50 },
            ],
          },
        },
      },
    }
  }
  if (h.preset === 'all-invalid-branches') {
    return {
      sampleStr: '\uD800\u0041',
      operatorCandidate: 'not_real',
      setup: { email: 'a\x7f@b.com', password: 'short', name: 'x'.repeat(129) },
      login: { email: '   ', password: '' },
      project: { name: '   ', timezone: '   ', retention_days: 0, replay_ttl_days: 366 },
      apiKey: { name: '', key_type: 'bad' as ApiKeyType },
      rawJson: '   ',
      flag: {
        key: 'bad key!',
        filters: {
          aggregation_group_type_index: -1,
          holdout: { id: 1, exclusion_percentage: 101 },
          groups: [{ rollout_percentage: 101, aggregation_group_type_index: 5 }],
          super_groups: [{ rollout_percentage: 101, aggregation_group_type_index: 5 }],
          multivariate: {
            variants: [
              { key: '', rollout_percentage: -1 },
              { key: 'x', rollout_percentage: 60 },
              { key: 'x', rollout_percentage: 60 },
            ],
          },
        },
      },
    }
  }

  const filtersByShape: (CreateFlagInput['filters'])[] = [
    undefined,
    {
      aggregation_group_type_index: 2,
      holdout: { id: 1, exclusion_percentage: 10 },
      groups: [{ rollout_percentage: 50, aggregation_group_type_index: 2 }],
      super_groups: [{ rollout_percentage: 100, aggregation_group_type_index: 1 }],
      multivariate: {
        variants: [
          { key: 'control', rollout_percentage: 50 },
          { key: 'test', rollout_percentage: 50 },
        ],
      },
    },
    { aggregation_group_type_index: 5 },
    { aggregation_group_type_index: 1.5 },
    { holdout: { id: 1, exclusion_percentage: -1 } },
    { holdout: { id: 1, exclusion_percentage: Number.NaN } },
    { groups: [{ rollout_percentage: -0.1 }] },
    { groups: [{ rollout_percentage: Number.NaN }] },
    { groups: [{ rollout_percentage: 50 }], super_groups: [{ rollout_percentage: 101 }] },
    { super_groups: [{ aggregation_group_type_index: 5 }] },
    {
      multivariate: {
        variants: [
          { key: 'control', rollout_percentage: 60 },
          { key: 'test', rollout_percentage: 50 },
        ],
      },
    },
    {
      multivariate: {
        variants: [
          { key: 'dup', rollout_percentage: 25 },
          { key: 'dup', rollout_percentage: 25 },
        ],
      },
    },
    {
      multivariate: {
        variants: [{ key: 'nan', rollout_percentage: Number.NaN }],
      },
    },
  ]

  return {
    sampleStr: h.sampleStr,
    operatorCandidate: h.operatorCandidate,
    setup: {
      email: h.setupEmail,
      password: h.setupPassword,
      ...(h.setupName !== undefined ? { name: h.setupName } : {}),
    },
    login: { email: h.loginEmail, password: h.loginPassword },
    project: {
      name: h.projectName,
      ...(h.projectTz !== undefined ? { timezone: h.projectTz } : {}),
      ...(h.retentionDays !== undefined ? { retention_days: h.retentionDays } : {}),
      ...(h.replayTtlDays !== undefined ? { replay_ttl_days: h.replayTtlDays } : {}),
    },
    apiKey: { name: h.apiKeyName, key_type: h.apiKeyType as ApiKeyType },
    rawJson: h.rawJson,
    flag: {
      key: h.flagKey,
      ...(filtersByShape[h.flagFilterShape] !== undefined
        ? { filters: filtersByShape[h.flagFilterShape] }
        : {}),
    },
  }
}

function refAuthFlagModel(c: AuthFlagPlan) {
  const emailErrs = refValidateEmail(c.setup.email)
  const pwErrs = refValidatePassword(c.setup.password)
  const setupErrs: ValidationIssue[] = [...emailErrs, ...pwErrs]
  if (c.setup.name !== undefined && refCodePoints(c.setup.name.trim()) > 128) {
    setupErrs.push({ field: 'name', message: 'Name must be <= 128 characters' })
  }

  const loginErrs: ValidationIssue[] = []
  const lEmailTrim = c.login.email.trim()
  const lEmailBytes = refUtf8Bytes(lEmailTrim)
  if (lEmailBytes === 0 || lEmailBytes > 254 || refUtf8Bytes(lEmailTrim.toLowerCase()) > 254) {
    loginErrs.push({ field: 'email', message: 'Email is required (<= 254 bytes)' })
  }
  const lPwBytes = refUtf8Bytes(c.login.password)
  if (lPwBytes === 0 || lPwBytes > 1024) {
    loginErrs.push({ field: 'password', message: 'Password is required (<= 1024 bytes)' })
  }

  const projErrs: ValidationIssue[] = []
  const projNameLen = refCodePoints(c.project.name.trim())
  if (projNameLen === 0 || projNameLen > 128) {
    projErrs.push({ field: 'name', message: 'Project name must be 1..=128 characters' })
  }
  if (c.project.timezone !== undefined && c.project.timezone.trim().length === 0) {
    projErrs.push({ field: 'timezone', message: 'Timezone must not be empty' })
  }
  if (
    c.project.retention_days !== undefined &&
    (!Number.isInteger(c.project.retention_days) ||
      c.project.retention_days < 1 ||
      c.project.retention_days > 3650)
  ) {
    projErrs.push({
      field: 'retention_days',
      message: 'retention_days must be an integer in 1..=3650',
    })
  }
  if (
    c.project.replay_ttl_days !== undefined &&
    (!Number.isInteger(c.project.replay_ttl_days) ||
      c.project.replay_ttl_days < 1 ||
      c.project.replay_ttl_days > 365)
  ) {
    projErrs.push({
      field: 'replay_ttl_days',
      message: 'replay_ttl_days must be an integer in 1..=365',
    })
  }

  const keyErrs: ValidationIssue[] = []
  const keyNameLen = refCodePoints(c.apiKey.name.trim())
  if (keyNameLen === 0 || keyNameLen > 128) {
    keyErrs.push({ field: 'name', message: 'API key name must be 1..=128 characters' })
  }
  if (!['public', 'admin', 'mcp'].includes(c.apiKey.key_type)) {
    keyErrs.push({ field: 'key_type', message: 'key_type must be public, admin, or mcp' })
  }

  const flagKeyErrs: ValidationIssue[] =
    /^[a-zA-Z0-9._-]{1,128}$/.test(c.flag.key) && c.flag.key !== '.' && c.flag.key !== '..'
      ? []
      : [
          {
            field: 'key',
            message: 'Flag key must match ^[a-zA-Z0-9._-]{1,128}$ and must not be . or ..',
          },
        ]

  let jsonRes: { ok: true; value: unknown } | { ok: false; hasError: boolean }
  try {
    jsonRes = { ok: true, value: JSON.parse(c.rawJson.trim()) as unknown }
  } catch {
    jsonRes = { ok: false, hasError: true }
  }

  const flagErrs: ValidationIssue[] = [...flagKeyErrs]
  const f = c.flag.filters
  if (f !== undefined) {
    if (f.aggregation_group_type_index !== undefined && !refGroupIdxOk(f.aggregation_group_type_index)) {
      flagErrs.push({
        field: 'filters.aggregation_group_type_index',
        message: 'aggregation_group_type_index must be an integer in 0..=4',
      })
    }
    if (f.holdout !== undefined) {
      const p = f.holdout.exclusion_percentage
      if (!Number.isFinite(p) || p < 0 || p > 100) {
        flagErrs.push({
          field: 'filters.holdout.exclusion_percentage',
          message: 'Holdout exclusion_percentage must be finite in 0..=100',
        })
      }
    }
    const checkGroupList = (
      list: readonly { rollout_percentage?: number; aggregation_group_type_index?: number }[] | undefined,
      prefix: string,
    ) => {
      if (list === undefined) return
      for (let i = 0; i < list.length; i++) {
        const g = list[i]!
        if (
          g.rollout_percentage !== undefined &&
          (!Number.isFinite(g.rollout_percentage) ||
            g.rollout_percentage < 0 ||
            g.rollout_percentage > 100)
        ) {
          flagErrs.push({
            field: `${prefix}[${i}].rollout_percentage`,
            message: 'rollout_percentage must be finite in 0..=100',
          })
        }
        if (
          g.aggregation_group_type_index !== undefined &&
          !refGroupIdxOk(g.aggregation_group_type_index)
        ) {
          flagErrs.push({
            field: `${prefix}[${i}].aggregation_group_type_index`,
            message: 'aggregation_group_type_index must be an integer in 0..=4',
          })
        }
      }
    }
    checkGroupList(f.groups, 'filters.groups')
    checkGroupList(f.super_groups, 'filters.super_groups')
    if (f.multivariate !== undefined) {
      const seen = new Set<string>()
      let sum = 0
      for (let i = 0; i < f.multivariate.variants.length; i++) {
        const v = f.multivariate.variants[i]!
        const k = v.key.trim()
        if (k.length === 0) {
          flagErrs.push({
            field: `filters.multivariate.variants[${i}].key`,
            message: 'Variant key must not be empty',
          })
        } else if (seen.has(k)) {
          flagErrs.push({
            field: `filters.multivariate.variants[${i}].key`,
            message: `Duplicate variant key '${k}'`,
          })
        } else {
          seen.add(k)
        }
        if (!Number.isFinite(v.rollout_percentage) || v.rollout_percentage < 0) {
          flagErrs.push({
            field: `filters.multivariate.variants[${i}].rollout_percentage`,
            message: 'Variant rollout_percentage must be finite and >= 0',
          })
        } else {
          sum += v.rollout_percentage
        }
      }
      if (sum > 100 + 1e-6) {
        flagErrs.push({
          field: 'filters.multivariate.variants',
          message: 'Sum of multivariate rollout percentages must be <= 100',
        })
      }
    }
  }

  return {
    ok: true as const,
    value: {
      opCount: REF_OPERATORS.length,
      utf8: refUtf8Bytes(c.sampleStr),
      cps: refCodePoints(c.sampleStr),
      opValid: (REF_OPERATORS as readonly string[]).includes(c.operatorCandidate),
      email: refResult(emailErrs),
      password: refResult(pwErrs),
      setup: refResult(setupErrs),
      login: refResult(loginErrs),
      project: refResult(projErrs),
      apiKey: refResult(keyErrs),
      flagKey: refResult(flagKeyErrs),
      json: jsonRes,
      flag: refResult(flagErrs),
    },
  }
}

const AUTH_FLAG_STUB: Omit<AuthFlagHistory, 'preset'> = {
  sampleStr: 'abc',
  operatorCandidate: 'exact',
  setupEmail: 'admin@example.com',
  setupPassword: '12345678',
  setupName: undefined,
  loginEmail: 'a@b.co',
  loginPassword: 'x',
  projectName: 'My App',
  projectTz: undefined,
  retentionDays: undefined,
  replayTtlDays: undefined,
  apiKeyName: 'Key 1',
  apiKeyType: 'public',
  rawJson: '{"a":1}',
  flagKey: 'valid_key-1.0',
  flagFilterShape: 0,
}

oracleProperty({
  id: 'validation-unicode-auth-project-key-flag',
  owns: ['src/lib/validation.ts'],
  law: {
    statement:
      'UTF-8 byte length, Unicode codepoint count, 34 canonical PropertyOperators, auth/project/API key/flag validators (including exact field names and messages), and JSON payload parser match live ratata-server Rust validation bounds.',
    authority: 'crates/ratata-server/src/routes/{auth,projects,flags_admin}.rs',
    limits: 'Client-side pre-flight validation covering exact server boundaries.',
  },
  histories: {
    arbitrary: authFlagHistoryArb,
    runs: 100,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'lone-surrogate-and-exact-boundaries',
        enters: ['valid-setup', 'valid-flag'],
        build: (): AuthFlagHistory => ({
          ...AUTH_FLAG_STUB,
          preset: 'lone-surrogate-and-exact-boundaries',
        }),
      },
      {
        name: 'flag-exact-rollout-boundaries',
        enters: ['valid-setup', 'valid-flag'],
        build: (): AuthFlagHistory => ({
          ...AUTH_FLAG_STUB,
          preset: 'flag-exact-rollout-boundaries',
        }),
      },
      {
        name: 'all-invalid-branches',
        enters: ['invalid-setup', 'invalid-flag'],
        build: (): AuthFlagHistory => ({
          ...AUTH_FLAG_STUB,
          preset: 'all-invalid-branches',
        }),
      },
    ],
    states: ['valid-setup', 'invalid-setup', 'valid-flag', 'invalid-flag'],
  },
  resolve: resolveAuthFlagPlan,
  label: (h) => `${h.preset}:flag=${h.flagKey}`,
  reached: (c) => {
    const m = refAuthFlagModel(c).value
    return [
      m.setup.valid ? 'valid-setup' : 'invalid-setup',
      m.flag.valid ? 'valid-flag' : 'invalid-flag',
    ]
  },
  model: (c) => refAuthFlagModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const parsedJson = parseJsonPayload(c.rawJson)
        return {
          opCount: PROPERTY_OPERATORS.length,
          utf8: utf8ByteLength(c.sampleStr),
          cps: codePointLength(c.sampleStr),
          opValid: isValidPropertyOperator(c.operatorCandidate),
          email: summarizeValidation(validateEmail(c.setup.email)),
          password: summarizeValidation(validatePassword(c.setup.password)),
          setup: summarizeValidation(validateAuthSetup(c.setup)),
          login: summarizeValidation(validateAuthLogin(c.login)),
          project: summarizeValidation(validateProjectInput(c.project)),
          apiKey: summarizeValidation(validateApiKeyInput(c.apiKey)),
          flagKey: summarizeValidation(validateFlagKey(c.flag.key)),
          json: parsedJson.ok
            ? { ok: parsedJson.ok, value: parsedJson.value }
            : {
                ok: parsedJson.ok,
                hasError: typeof parsedJson.error === 'string' && parsedJson.error.length > 0,
              },
          flag: summarizeValidation(validateFlagInput(c.flag)),
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'validation-unicode-auth-project-key-flag', getObs(trace, 'result'), expected) ??
    pass,
  calibrations: [
    {
      name: 'wrong-operator-count',
      law: 'validation-unicode-auth-project-key-flag',
      history: { constructed: 'lone-surrogate-and-exact-boundaries' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    opCount: 33,
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: Funnels, Retention, Cohorts, Experiments, SQL, Warehouse, DateRange
// ---------------------------------------------------------------------------

interface AnalyticsSqlWhHistory {
  readonly preset:
    | 'generated'
    | 'sql-params-obj-over-limit-and-exact-range'
    | 'all-bounds-exceeded'
    | 'valid-all-domains'
    | 'sparse-params-and-rust-parity-edges'
  readonly funnelShape: number
  readonly funnelWindowSecs: number | undefined
  readonly funnelAggIdx: number | undefined
  readonly funnelBreakdownIdx: number | undefined
  readonly retentionEvent: string
  readonly retentionPeriods: number | undefined
  readonly cohortName: string
  readonly cohortRuleShape: number
  readonly expName: string
  readonly expFlag: string
  readonly expGoal: string
  readonly expAlpha: number | undefined
  readonly expMinSample: number | undefined
  readonly expControl: string | undefined
  readonly expVariantsShape: number
  readonly sqlParamsShape: number
  readonly sqlText: string
  readonly sqlLimit: number | undefined
  readonly sqlReqParamsShape: number
  readonly pgIdent: string
  readonly whName: string
  readonly whDsn: string
  readonly whSchema: string | undefined
  readonly whInterval: number | undefined
  readonly whTablesShape: number
  readonly fromMs: number
  readonly toMs: number
}

interface AnalyticsSqlWhPlan {
  readonly funnel: FunnelPostRequest
  readonly retention: RetentionPostRequest
  readonly cohort: CreateCohortInput
  readonly experiment: CreateExperimentInput
  readonly sqlParamsRaw: string
  readonly sqlReq: SqlQueryRequest
  readonly pgIdent: string
  readonly warehouse: CreateWarehouseSourceBody
  readonly fromMs: number
  readonly toMs: number
}

const analyticsSqlWhHistoryArb: fc.Arbitrary<AnalyticsSqlWhHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'sql-params-obj-over-limit-and-exact-range',
    'all-bounds-exceeded',
    'valid-all-domains',
    'sparse-params-and-rust-parity-edges',
  ),
  funnelShape: fc.integer({ min: 0, max: 4 }),
  funnelWindowSecs: fc.constantFrom(undefined, 0, 1, 3600, 1.5),
  funnelAggIdx: fc.constantFrom(undefined, -1, 0, 4, 5),
  funnelBreakdownIdx: fc.constantFrom(undefined, -1, 0, 4, 5),
  retentionEvent: fc.constantFrom('signup', '', '  '),
  retentionPeriods: fc.constantFrom(undefined, 0, 1, 8, 60, 61, 2.5),
  cohortName: fc.constantFrom('VIP', '', 'c'.repeat(128), 'c'.repeat(129)),
  cohortRuleShape: fc.integer({ min: 0, max: 13 }),
  expName: fc.constantFrom('Exp 1', '', '  '),
  expFlag: fc.constantFrom('exp_flag', ''),
  expGoal: fc.constantFrom('purchase', ''),
  expAlpha: fc.constantFrom(undefined, 0, 0.05, 1, -0.1, Number.NaN),
  expMinSample: fc.constantFrom(undefined, -1, 0, 100, 1.5),
  expControl: fc.constantFrom(undefined, 'control', 'missing'),
  expVariantsShape: fc.integer({ min: 0, max: 7 }),
  sqlParamsShape: fc.integer({ min: 0, max: 9 }),
  sqlText: fc.constantFrom(
    'SELECT 1',
    '   ',
    'SELECT \0',
    'a'.repeat(65_536),
    'a'.repeat(65_537),
    '🚀'.repeat(16_384),
    `${'🚀'.repeat(16_384)}a`,
  ),
  sqlLimit: fc.constantFrom(undefined, 0, 1, 1000, 1001, 2.5),
  sqlReqParamsShape: fc.integer({ min: 0, max: 9 }),
  pgIdent: fc.constantFrom(
    'public',
    'orders_v1',
    'bad--ident',
    '1bad',
    '',
    'a'.repeat(63),
    'a'.repeat(64),
  ),
  whName: fc.constantFrom('pg_main', 'A_bad', '1bad', '', 'a'.repeat(32), 'a'.repeat(33)),
  whDsn: fc.constantFrom('postgres://u:p@host/db', '', '  ', 'postgres://a\0b'),
  whSchema: fc.constantFrom(undefined, 'public', 'bad--sch'),
  whInterval: fc.constantFrom(undefined, -1, 0, 3600, 1.5),
  whTablesShape: fc.integer({ min: 0, max: 8 }),
  fromMs: fc.constantFrom(-1_000, 0, 1_000, 100_000, SPEC_MAX_VALID_TS_MS, SPEC_MAX_VALID_TS_MS + 1, Number.NaN, 1.5),
  toMs: fc.constantFrom(
    -1,
    0,
    1_000,
    3_660 * 86_400_000,
    3_660 * 86_400_000 + 1,
    SPEC_MAX_VALID_TS_MS,
    SPEC_MAX_VALID_TS_MS + 1,
    Number.NaN,
  ),
})

function resolveAnalyticsSqlWhPlan(h: AnalyticsSqlWhHistory): AnalyticsSqlWhPlan {
  if (h.preset === 'sql-params-obj-over-limit-and-exact-range') {
    return {
      funnel: { steps: [{ event: 'a' }, { event: 'b' }], window_seconds: 1 },
      retention: { target_event: 'a', periods_count: 60 },
      cohort: { name: 'Valid Cohort' },
      experiment: {
        name: 'E',
        feature_flag_key: 'f',
        goal_event: 'g',
        alpha: 0.05,
        min_sample_size: 0,
        variants: [
          { key: 'control', weight: 0 },
          { key: 'treatment', weight: 1 },
        ],
      },
      sqlParamsRaw: JSON.stringify(
        Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, i])),
      ),
      sqlReq: {
        sql: 'SELECT 1',
        limit: 1000,
        params: Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`k${i}`, i])),
      },
      pgIdent: 'good_ident-1',
      warehouse: {
        name: 'pg_prod',
        dsn: 'postgres://u:p@h/d',
        sync_interval_secs: 0,
        tables: [
          { table: 't1', sync_mode: 'incremental', cursor_column: 'updated_at', primary_key: ['id'] },
        ],
      },
      fromMs: 0,
      toMs: 3_660 * 86_400_000,
    }
  }
  if (h.preset === 'all-bounds-exceeded') {
    return {
      funnel: { steps: [{ event: 'a' }], window_seconds: 0 },
      retention: { target_event: '', periods_count: 61 },
      cohort: {
        name: 'c',
        definition: {
          logic: 'and',
          rules: [
            { type: 'person_property', filter: { key: '' } },
            { type: 'performed_event', event: '', window_days: 0 },
            { type: 'did_not_perform_event', event: '', window_days: 0 },
            { type: 'in_cohort', cohort_id: 0 },
          ],
        },
      },
      experiment: {
        name: '',
        feature_flag_key: '',
        goal_event: '',
        alpha: 1,
        min_sample_size: -1,
        variants: [{ key: 'other', weight: 0 }],
      },
      sqlParamsRaw: JSON.stringify(
        Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`k${i}`, i])),
      ),
      sqlReq: { sql: 'SELECT \0', limit: 1001 },
      pgIdent: 'x--y',
      warehouse: {
        name: 'BadName',
        dsn: '   ',
        schema_name: 'x--y',
        sync_interval_secs: -1,
        tables: [{ table: 't1', sync_mode: 'incremental', cursor_column: '   ' }],
      },
      fromMs: 10,
      toMs: 5,
    }
  }
  if (h.preset === 'valid-all-domains') {
    return {
      funnel: { steps: [{ event: 'visit' }, { event: 'signup' }], window_seconds: 86_400 },
      retention: { target_event: 'signup', periods_count: 8 },
      cohort: {
        name: 'Active Buyers',
        definition: {
          logic: 'and',
          rules: [
            { type: 'person_property', filter: { key: 'plan' } },
            { type: 'performed_event', event: 'purchase', window_days: 1 },
            { type: 'did_not_perform_event', event: 'cancel', window_days: 7 },
            { type: 'in_cohort', cohort_id: 1 },
          ],
        },
      },
      experiment: {
        name: 'Checkout Copy',
        feature_flag_key: 'checkout_copy',
        goal_event: 'purchase',
        alpha: 0.05,
        min_sample_size: 100,
        control_variant: 'control',
        variants: [
          { key: 'control', weight: 50 },
          { key: 'variant_a', weight: 50 },
        ],
      },
      sqlParamsRaw: '{"plan":"pro"}',
      sqlReq: {
        sql: 'SELECT count(*) FROM events WHERE plan = :plan',
        params: Array.from({ length: 256 }, (_, i) => i),
        limit: 100,
      },
      pgIdent: 'orders_2026',
      warehouse: {
        name: 'pg_billing',
        dsn: 'postgres://readonly:pass@db.example.com/app',
        schema_name: 'public',
        sync_interval_secs: 3600,
        tables: [{ table: 'orders', schema: 'app', sync_mode: 'full', primary_key: ['id'] }],
      },
      fromMs: 1_000,
      toMs: 86_401_000,
    }
  }
  if (h.preset === 'sparse-params-and-rust-parity-edges') {
    const sparseOver = new Array<unknown>(257)
    sparseOver[0] = 1
    return {
      funnel: { steps: [{ event: 'a' }, { event: 'b' }], window_seconds: 1 },
      retention: { target_event: 'a', periods_count: 1 },
      cohort: {
        name: 'Parity Edges',
        definition: {
          logic: 'and',
          rules: [
            {
              type: 'performed_event',
              event: 'buy',
              count: -1,
              window_days: SPEC_MAX_COHORT_WINDOW_DAYS + 1,
            },
          ],
        },
      },
      experiment: {
        name: 'Raw Control Match',
        feature_flag_key: 'f',
        goal_event: 'g',
        control_variant: 'control',
        variants: [
          { key: ' control ', weight: 50 },
          { key: 'treatment', weight: 50 },
        ],
      },
      sqlParamsRaw: '42',
      sqlReq: {
        sql: 'SELECT 1',
        params: sparseOver,
      },
      pgIdent: 'public',
      warehouse: { name: 'pg_main', dsn: 'postgres://u:p@h/d' },
      fromMs: -1_000,
      toMs: 0,
    }
  }

  const funnelStepsList = [
    [{ event: 'a' }],
    [{ event: 'a' }, { event: 'b' }],
    [{ event: 'a' }, { event: '   ' }],
    Array.from({ length: 16 }, (_, i) => ({ event: `e${i}` })),
    Array.from({ length: 17 }, (_, i) => ({ event: `e${i}` })),
  ]
  const cohortRulesList: readonly (readonly CohortRule[])[] = [
    [],
    [{ type: 'person_property', filter: { key: 'plan' } }],
    [{ type: 'person_property', filter: { key: '' } }],
    [{ type: 'performed_event', event: 'purchase', window_days: 30, count: 0 }],
    [{ type: 'performed_event', event: 'purchase', window_days: SPEC_MAX_COHORT_WINDOW_DAYS, count: Number.MAX_SAFE_INTEGER }],
    [{ type: 'performed_event', event: 'purchase', window_days: SPEC_MAX_COHORT_WINDOW_DAYS + 1 }],
    [{ type: 'performed_event', event: 'purchase', window_days: 1.5 }],
    [{ type: 'performed_event', event: 'purchase', count: -1 }],
    [{ type: 'performed_event', event: 'purchase', count: 1.5 }],
    [{ type: 'performed_event', event: 'purchase', count: Number.MAX_SAFE_INTEGER + 1 }],
    [{ type: 'performed_event', event: '', window_days: 0 }],
    [{ type: 'did_not_perform_event', event: 'churn', window_days: SPEC_MAX_COHORT_WINDOW_DAYS }],
    [{ type: 'did_not_perform_event', event: 'churn', window_days: SPEC_MAX_COHORT_WINDOW_DAYS + 1 }],
    [{ type: 'in_cohort', cohort_id: 42 }],
  ]
  const expVariantsList: (CreateExperimentInput['variants'])[] = [
    undefined,
    [],
    [
      { key: 'control', weight: 50 },
      { key: 'treatment', weight: 50 },
    ],
    [
      { key: ' control ', weight: 50 },
      { key: 'treatment', weight: 50 },
    ],
    [
      { key: 'control', weight: 0 },
      { key: 'treatment', weight: 0 },
    ],
    [
      { key: 'control', weight: 50 },
      { key: 'control', weight: 50 },
    ],
    [
      { key: '', weight: 50 },
      { key: 'control', weight: -1 },
    ],
    [{ key: 'control', weight: Number.NaN }],
  ]
  const sqlParamsRawList = [
    '',
    '  ',
    '[1, "a"]',
    '{"x": 1}',
    '42',
    '"str"',
    'null',
    '{bad',
    JSON.stringify(Array.from({ length: 256 }, (_, i) => i)),
    JSON.stringify(Array.from({ length: 257 }, (_, i) => i)),
  ]
  const sparse256 = new Array<unknown>(256)
  sparse256[0] = 1
  const sparse257 = new Array<unknown>(257)
  sparse257[0] = 1
  const sqlReqParamsList: (SqlQueryRequest['params'])[] = [
    undefined,
    [1, 2],
    { a: 1 },
    Array.from({ length: 256 }, (_, i) => i),
    Array.from({ length: 257 }, (_, i) => i),
    sparse256,
    sparse257,
    null as unknown as SqlParams,
    42 as unknown as SqlParams,
    'str' as unknown as SqlParams,
  ]
  const whTablesList: (CreateWarehouseSourceBody['tables'])[] = [
    undefined,
    [{ table: 'orders', sync_mode: 'full' }],
    [{ table: 'orders', sync_mode: 'incremental', cursor_column: 'updated_at', primary_key: ['id'] }],
    [{ table: 'orders', sync_mode: 'incremental' }],
    [{ table: 'orders', sync_mode: 'incremental', cursor_column: 'bad--col' }],
    [{ table: 'orders', sync_mode: 'full', cursor_column: 'bad--col' }],
    [
      { table: 'orders', schema: 'app', sync_mode: 'full' },
      { table: 'orders', schema: 'app', sync_mode: 'full' },
    ],
    [{ table: 'orders', schema: 'bad--s', primary_key: ['id', 'id'] }],
    [{ table: 'bad--t', primary_key: ['bad--pk'] }],
  ]

  return {
    funnel: {
      steps: funnelStepsList[h.funnelShape]!,
      ...(h.funnelWindowSecs !== undefined ? { window_seconds: h.funnelWindowSecs } : {}),
      ...(h.funnelAggIdx !== undefined ? { aggregation_group_type_index: h.funnelAggIdx } : {}),
      ...(h.funnelBreakdownIdx !== undefined
        ? { breakdown_group_type_index: h.funnelBreakdownIdx }
        : {}),
    },
    retention: {
      target_event: h.retentionEvent,
      ...(h.retentionPeriods !== undefined ? { periods_count: h.retentionPeriods } : {}),
    },
    cohort: {
      name: h.cohortName,
      definition: {
        logic: 'and',
        rules: cohortRulesList[h.cohortRuleShape]!,
      },
    },
    experiment: {
      name: h.expName,
      feature_flag_key: h.expFlag,
      goal_event: h.expGoal,
      ...(h.expAlpha !== undefined ? { alpha: h.expAlpha } : {}),
      ...(h.expMinSample !== undefined ? { min_sample_size: h.expMinSample } : {}),
      ...(h.expControl !== undefined ? { control_variant: h.expControl } : {}),
      ...(expVariantsList[h.expVariantsShape] !== undefined
        ? { variants: expVariantsList[h.expVariantsShape] }
        : {}),
    },
    sqlParamsRaw: sqlParamsRawList[h.sqlParamsShape]!,
    sqlReq: {
      sql: h.sqlText,
      ...(h.sqlLimit !== undefined ? { limit: h.sqlLimit } : {}),
      ...(sqlReqParamsList[h.sqlReqParamsShape] !== undefined
        ? { params: sqlReqParamsList[h.sqlReqParamsShape] }
        : {}),
    },
    pgIdent: h.pgIdent,
    warehouse: {
      name: h.whName,
      dsn: h.whDsn,
      ...(h.whSchema !== undefined ? { schema_name: h.whSchema } : {}),
      ...(h.whInterval !== undefined ? { sync_interval_secs: h.whInterval } : {}),
      ...(whTablesList[h.whTablesShape] !== undefined
        ? { tables: whTablesList[h.whTablesShape] }
        : {}),
    },
    fromMs: h.fromMs,
    toMs: h.toMs,
  }
}

function refPgId(ident: string, field: string): ValidationIssue | null {
  if (!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(ident) || ident.includes('--')) {
    return { field, message: `Invalid PostgreSQL identifier '${ident}'` }
  }
  return null
}

function refAnalyticsSqlWhModel(c: AnalyticsSqlWhPlan) {
  const funnelErrs: ValidationIssue[] = []
  if (c.funnel.steps.length < 2 || c.funnel.steps.length > 16) {
    funnelErrs.push({ field: 'steps', message: 'Funnel must have between 2 and 16 steps' })
  }
  for (let i = 0; i < c.funnel.steps.length; i++) {
    if (c.funnel.steps[i]!.event.trim().length === 0) {
      funnelErrs.push({ field: `steps[${i}].event`, message: 'Step event must not be empty' })
    }
  }
  if (
    c.funnel.window_seconds !== undefined &&
    (!Number.isSafeInteger(c.funnel.window_seconds) || c.funnel.window_seconds < 1)
  ) {
    funnelErrs.push({ field: 'window_seconds', message: 'window_seconds must be an integer >= 1' })
  }
  if (
    c.funnel.aggregation_group_type_index !== undefined &&
    !refGroupIdxOk(c.funnel.aggregation_group_type_index)
  ) {
    funnelErrs.push({
      field: 'aggregation_group_type_index',
      message: 'aggregation_group_type_index must be an integer in 0..=4',
    })
  }
  if (
    c.funnel.breakdown_group_type_index !== undefined &&
    !refGroupIdxOk(c.funnel.breakdown_group_type_index)
  ) {
    funnelErrs.push({
      field: 'breakdown_group_type_index',
      message: 'breakdown_group_type_index must be an integer in 0..=4',
    })
  }

  const retentionErrs: ValidationIssue[] = []
  if (c.retention.target_event.trim().length === 0) {
    retentionErrs.push({ field: 'target_event', message: 'target_event must not be empty' })
  }
  if (
    c.retention.periods_count !== undefined &&
    (!Number.isInteger(c.retention.periods_count) ||
      c.retention.periods_count < 1 ||
      c.retention.periods_count > 60)
  ) {
    retentionErrs.push({
      field: 'periods_count',
      message: 'periods_count must be an integer in 1..=60',
    })
  }

  const cohortErrs: ValidationIssue[] = []
  const cNameLen = refCodePoints(c.cohort.name.trim())
  if (cNameLen === 0 || cNameLen > 128) {
    cohortErrs.push({ field: 'name', message: 'Cohort name must be 1..=128 characters' })
  }
  const rules = c.cohort.definition?.rules ?? []
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]!
    if (r.type === 'performed_event' || r.type === 'did_not_perform_event') {
      if (r.event.trim().length === 0) {
        cohortErrs.push({
          field: `definition.rules[${i}].event`,
          message: 'Rule event must not be empty',
        })
      }
      if (
        r.window_days !== undefined &&
        (!Number.isSafeInteger(r.window_days) ||
          r.window_days < 1 ||
          r.window_days > SPEC_MAX_COHORT_WINDOW_DAYS)
      ) {
        cohortErrs.push({
          field: `definition.rules[${i}].window_days`,
          message: `window_days must be an integer in 1..=${SPEC_MAX_COHORT_WINDOW_DAYS}`,
        })
      }
      if (
        r.type === 'performed_event' &&
        r.count !== undefined &&
        (!Number.isSafeInteger(r.count) || r.count < 0)
      ) {
        cohortErrs.push({
          field: `definition.rules[${i}].count`,
          message: 'count must be a finite non-negative integer',
        })
      }
    } else if (r.type === 'person_property') {
      if (r.filter.key.trim().length === 0) {
        cohortErrs.push({
          field: `definition.rules[${i}].filter.key`,
          message: 'Property filter key must not be empty',
        })
      }
    } else if (!Number.isSafeInteger(r.cohort_id) || r.cohort_id <= 0) {
      cohortErrs.push({
        field: `definition.rules[${i}].cohort_id`,
        message: 'cohort_id must be a positive integer',
      })
    }
  }

  const expErrs: ValidationIssue[] = []
  if (c.experiment.name.trim().length === 0) {
    expErrs.push({ field: 'name', message: 'Experiment name must not be empty' })
  }
  if (c.experiment.feature_flag_key.trim().length === 0) {
    expErrs.push({ field: 'feature_flag_key', message: 'feature_flag_key must not be empty' })
  }
  if (c.experiment.goal_event.trim().length === 0) {
    expErrs.push({ field: 'goal_event', message: 'goal_event must not be empty' })
  }
  if (
    c.experiment.alpha !== undefined &&
    (!Number.isFinite(c.experiment.alpha) || c.experiment.alpha <= 0 || c.experiment.alpha >= 1)
  ) {
    expErrs.push({ field: 'alpha', message: 'alpha must be finite strictly between 0 and 1' })
  }
  if (
    c.experiment.min_sample_size !== undefined &&
    (!Number.isSafeInteger(c.experiment.min_sample_size) || c.experiment.min_sample_size < 0)
  ) {
    expErrs.push({
      field: 'min_sample_size',
      message: 'min_sample_size must be a non-negative integer',
    })
  }
  if (c.experiment.variants !== undefined && c.experiment.variants.length > 0) {
    const seen = new Set<string>()
    let pos = 0
    for (let i = 0; i < c.experiment.variants.length; i++) {
      const v = c.experiment.variants[i]!
      const k = v.key.trim()
      if (k.length === 0) {
        expErrs.push({ field: `variants[${i}].key`, message: 'Variant key must not be empty' })
      } else if (seen.has(k)) {
        expErrs.push({ field: `variants[${i}].key`, message: `Duplicate variant key '${k}'` })
      } else {
        seen.add(k)
      }
      if (!Number.isFinite(v.weight) || v.weight < 0) {
        expErrs.push({
          field: `variants[${i}].weight`,
          message: 'Variant weight must be finite and >= 0',
        })
      } else if (v.weight > 0) {
        pos += 1
      }
    }
    if (pos === 0) {
      expErrs.push({ field: 'variants', message: 'At least one variant must have weight > 0' })
    }
    const ctrl = (c.experiment.control_variant ?? 'control').trim()
    if (!c.experiment.variants.some((v) => v.key === ctrl)) {
      expErrs.push({
        field: 'control_variant',
        message: `control_variant '${ctrl}' must match one of the configured variants`,
      })
    }
  }

  let sqlParamsRes: { ok: true; value: unknown } | { ok: false; hasError: boolean }
  const spTrim = c.sqlParamsRaw.trim()
  if (spTrim.length === 0) {
    sqlParamsRes = { ok: true, value: [] }
  } else {
    try {
      const p: unknown = JSON.parse(spTrim)
      if (p === null || typeof p !== 'object') {
        sqlParamsRes = { ok: false, hasError: true }
      } else if ((Array.isArray(p) ? p.length : Object.keys(p).length) > 256) {
        sqlParamsRes = { ok: false, hasError: true }
      } else {
        sqlParamsRes = { ok: true, value: p }
      }
    } catch {
      sqlParamsRes = { ok: false, hasError: true }
    }
  }

  const sqlErrs: ValidationIssue[] = []
  if (c.sqlReq.sql.trim().length === 0) {
    sqlErrs.push({ field: 'sql', message: 'SQL query must not be empty' })
  } else if (c.sqlReq.sql.includes('\0')) {
    sqlErrs.push({ field: 'sql', message: 'SQL query must not contain NUL bytes' })
  } else if (refUtf8Bytes(c.sqlReq.sql) > 65_536) {
    sqlErrs.push({ field: 'sql', message: 'SQL query exceeds 65536 UTF-8 bytes' })
  }
  if (
    c.sqlReq.limit !== undefined &&
    (!Number.isInteger(c.sqlReq.limit) || c.sqlReq.limit < 1 || c.sqlReq.limit > 1000)
  ) {
    sqlErrs.push({ field: 'limit', message: 'SQL limit must be an integer in 1..=1000' })
  }
  if (c.sqlReq.params !== undefined) {
    const p: unknown = c.sqlReq.params
    if (p === null || typeof p !== 'object') {
      sqlErrs.push({ field: 'params', message: 'SQL params must be a JSON array or object' })
    } else if ((Array.isArray(p) ? p.length : Object.keys(p).length) > 256) {
      sqlErrs.push({ field: 'params', message: 'SQL params must have <= 256 entries' })
    }
  }

  const pgIdentIssue = refPgId(c.pgIdent, 'id')

  const whErrs: ValidationIssue[] = []
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(c.warehouse.name)) {
    whErrs.push({
      field: 'name',
      message: 'Warehouse source name must match ^[a-z][a-z0-9_]{0,31}$',
    })
  }
  if (c.warehouse.dsn.trim().length === 0 || c.warehouse.dsn.includes('\0')) {
    whErrs.push({ field: 'dsn', message: 'DSN must be non-empty and contain no NUL bytes' })
  }
  const defSch = c.warehouse.schema_name ?? 'public'
  const schIssue = refPgId(defSch, 'schema_name')
  if (schIssue !== null) whErrs.push(schIssue)
  if (
    c.warehouse.sync_interval_secs !== undefined &&
    (!Number.isSafeInteger(c.warehouse.sync_interval_secs) || c.warehouse.sync_interval_secs < 0)
  ) {
    whErrs.push({
      field: 'sync_interval_secs',
      message: 'sync_interval_secs must be an integer >= 0',
    })
  }
  const seenRels = new Set<string>()
  const whTables = c.warehouse.tables ?? []
  for (let i = 0; i < whTables.length; i++) {
    const t = whTables[i]!
    const sch = t.schema ?? defSch
    if (t.schema !== undefined) {
      const se = refPgId(t.schema, `tables[${i}].schema`)
      if (se !== null) whErrs.push(se)
    }
    const te = refPgId(t.table, `tables[${i}].table`)
    if (te !== null) whErrs.push(te)
    const rel = `${sch}.${t.table}`
    if (seenRels.has(rel)) {
      whErrs.push({ field: `tables[${i}].table`, message: `Duplicate table entry '${rel}'` })
    } else {
      seenRels.add(rel)
    }
    if (
      t.sync_mode === 'incremental' &&
      (t.cursor_column === undefined || t.cursor_column.trim().length === 0)
    ) {
      whErrs.push({
        field: `tables[${i}].cursor_column`,
        message: 'Incremental sync requires cursor_column',
      })
    } else if (t.cursor_column !== undefined) {
      const ce = refPgId(t.cursor_column, `tables[${i}].cursor_column`)
      if (ce !== null) whErrs.push(ce)
    }
    const seenPk = new Set<string>()
    const pks = t.primary_key ?? []
    for (let j = 0; j < pks.length; j++) {
      const pk = pks[j]!
      const pe = refPgId(pk, `tables[${i}].primary_key[${j}]`)
      if (pe !== null) whErrs.push(pe)
      if (seenPk.has(pk)) {
        whErrs.push({
          field: `tables[${i}].primary_key[${j}]`,
          message: `Duplicate primary key column '${pk}'`,
        })
      } else {
        seenPk.add(pk)
      }
    }
  }

  const rangeErrs: ValidationIssue[] = []
  if (!Number.isSafeInteger(c.fromMs) || !Number.isSafeInteger(c.toMs)) {
    rangeErrs.push({ field: 'range', message: 'Timestamps must be finite safe integers' })
  } else if (c.fromMs > c.toMs) {
    rangeErrs.push({ field: 'range', message: 'fromMs must be <= toMs' })
  } else if (c.fromMs < SPEC_MIN_VALID_TS_MS || c.toMs > SPEC_MAX_VALID_TS_MS) {
    rangeErrs.push({
      field: 'range',
      message: `Timestamps must be in ${SPEC_MIN_VALID_TS_MS}..=${SPEC_MAX_VALID_TS_MS}`,
    })
  } else if (c.toMs - c.fromMs > 3_660 * 86_400_000) {
    rangeErrs.push({ field: 'range', message: 'Date range must not exceed 3660 days' })
  }

  return {
    ok: true as const,
    value: {
      funnel: refResult(funnelErrs),
      retention: refResult(retentionErrs),
      cohort: refResult(cohortErrs),
      experiment: refResult(expErrs),
      sqlParams: sqlParamsRes,
      sql: refResult(sqlErrs),
      pgIdent: pgIdentIssue,
      warehouse: refResult(whErrs),
      range: refResult(rangeErrs),
    },
  }
}

const SQL_WH_STUB: Omit<AnalyticsSqlWhHistory, 'preset'> = {
  funnelShape: 1,
  funnelWindowSecs: undefined,
  funnelAggIdx: undefined,
  funnelBreakdownIdx: undefined,
  retentionEvent: 'signup',
  retentionPeriods: undefined,
  cohortName: 'VIP',
  cohortRuleShape: 0,
  expName: 'Exp 1',
  expFlag: 'exp_flag',
  expGoal: 'purchase',
  expAlpha: undefined,
  expMinSample: undefined,
  expControl: undefined,
  expVariantsShape: 0,
  sqlParamsShape: 0,
  sqlText: 'SELECT 1',
  sqlLimit: undefined,
  sqlReqParamsShape: 0,
  pgIdent: 'public',
  whName: 'pg_main',
  whDsn: 'postgres://u:p@host/db',
  whSchema: undefined,
  whInterval: undefined,
  whTablesShape: 0,
  fromMs: 0,
  toMs: 1_000,
}

oracleProperty({
  id: 'validation-analytics-sql-warehouse-range',
  owns: ['src/lib/validation.ts'],
  law: {
    statement:
      'Funnel, retention, cohort, experiment, SQL query/params, PostgreSQL identifier, warehouse source, and analytics date-range validators match exact Rust server validation rules, field names, and error messages.',
    authority: 'crates/ratata-server/src/routes/{analytics,flags_admin,sql_console,warehouse}.rs',
    limits: 'Client-side pre-flight validation covering exact server boundaries.',
  },
  histories: {
    arbitrary: analyticsSqlWhHistoryArb,
    runs: 100,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'sql-params-obj-over-limit-and-exact-range',
        enters: ['valid-wh', 'invalid-sql', 'valid-range'],
        build: (): AnalyticsSqlWhHistory => ({
          ...SQL_WH_STUB,
          preset: 'sql-params-obj-over-limit-and-exact-range',
        }),
      },
      {
        name: 'all-bounds-exceeded',
        enters: ['invalid-wh', 'invalid-sql', 'invalid-range'],
        build: (): AnalyticsSqlWhHistory => ({
          ...SQL_WH_STUB,
          preset: 'all-bounds-exceeded',
        }),
      },
      {
        name: 'valid-all-domains',
        enters: ['valid-wh', 'valid-sql', 'valid-range'],
        build: (): AnalyticsSqlWhHistory => ({
          ...SQL_WH_STUB,
          preset: 'valid-all-domains',
        }),
      },
      {
        name: 'sparse-params-and-rust-parity-edges',
        enters: ['valid-wh', 'invalid-sql', 'invalid-range'],
        build: (): AnalyticsSqlWhHistory => ({
          ...SQL_WH_STUB,
          preset: 'sparse-params-and-rust-parity-edges',
        }),
      },
    ],
    states: ['valid-wh', 'invalid-wh', 'valid-sql', 'invalid-sql', 'valid-range', 'invalid-range'],
  },
  resolve: resolveAnalyticsSqlWhPlan,
  label: (h) => `${h.preset}:wh=${h.whName}`,
  reached: (c) => {
    const m = refAnalyticsSqlWhModel(c).value
    return [
      m.warehouse.valid ? 'valid-wh' : 'invalid-wh',
      m.sql.valid ? 'valid-sql' : 'invalid-sql',
      m.range.valid ? 'valid-range' : 'invalid-range',
    ]
  },
  model: (c) => refAnalyticsSqlWhModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const parsedParams = parseSqlParamsJson(c.sqlParamsRaw)
        return {
          funnel: summarizeValidation(validateFunnelRequest(c.funnel)),
          retention: summarizeValidation(validateRetentionRequest(c.retention)),
          cohort: summarizeValidation(validateCohortInput(c.cohort)),
          experiment: summarizeValidation(validateExperimentInput(c.experiment)),
          sqlParams: parsedParams.ok
            ? { ok: parsedParams.ok, value: parsedParams.value }
            : {
                ok: parsedParams.ok,
                hasError: typeof parsedParams.error === 'string' && parsedParams.error.length > 0,
              },
          sql: summarizeValidation(validateSqlQueryInput(c.sqlReq)),
          pgIdent: validatePgIdentifier(c.pgIdent, 'id'),
          warehouse: summarizeValidation(validateWarehouseSourceInput(c.warehouse)),
          range: summarizeValidation(validateDateRangeMs(c.fromMs, c.toMs)),
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'validation-analytics-sql-warehouse-range', getObs(trace, 'result'), expected) ??
    pass,
  calibrations: [
    {
      name: 'allows-over-max-range',
      law: 'validation-analytics-sql-warehouse-range',
      history: { constructed: 'all-bounds-exceeded' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    range: { valid: true, errors: [] },
                  },
                },
              }
            : obs,
        ),
    },
  ],
})
