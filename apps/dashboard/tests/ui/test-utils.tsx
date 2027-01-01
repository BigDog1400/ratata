import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { vi } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import type { QueryClient } from '@tanstack/react-query'
import type {
  AcquisitionResponse,
  AuthMeResponse,
  CohortRecord,
  ConversionExperimentResultsResponse,
  Experiment,
  FeatureFlag,
  FunnelResponse,
  OverviewResponse,
  ProjectRecord,
  RatataApiClient,
  ReportLibrary,
  RetentionResponse,
  ServerHealthSnapshot,
  TrendsResponse,
} from '../../src/api'
import { DashboardApp } from '../../src/components/dashboard-app'
import { createDashboardQueryClient } from '../../src/state'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

export const DEFAULT_PROJECT: ProjectRecord = {
  id: 1,
  name: 'Acme Production',
  slug: 'acme-prod',
  timezone: 'UTC',
  retention_days: 90,
  replay_ttl_days: 7,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

export const DEFAULT_AUTH_ME: AuthMeResponse = {
  auth_type: 'session',
  authenticated: true,
  user: {
    id: 1,
    email: 'admin@acme.test',
    name: 'Acme Admin',
    role: 'owner',
  },
}

export const DEFAULT_HEALTH_SNAPSHOT: ServerHealthSnapshot = {
  status: 'ok',
  version: '0.1.0',
  uptime_secs: 86_400,
  timestamp: '2026-06-01T12:00:00Z',
  memory: {
    rss_bytes: 96 * 1024 * 1024,
    peak_rss_bytes: 112 * 1024 * 1024,
    target_bytes: 150 * 1024 * 1024,
    limit_bytes: 256 * 1024 * 1024,
    rss_mb: 96,
    peak_rss_mb: 112,
    utilization_pct: 37.5,
    within_target: true,
  },
  disk: {
    core_db_bytes: 12 * 1024 * 1024,
    core_wal_bytes: 1 * 1024 * 1024,
    core_shm_bytes: 32 * 1024,
    events_db_bytes: 420 * 1024 * 1024,
    events_wal_bytes: 8 * 1024 * 1024,
    events_shm_bytes: 32 * 1024,
    sqlite_total_bytes: 441 * 1024 * 1024,
    replay_staging_bytes: 4 * 1024 * 1024,
    tmp_bytes: 0,
    total_bytes: 445 * 1024 * 1024,
    budget_bytes: 5 * 1024 * 1024 * 1024,
    used_pct: 8.7,
  },
  ingest: {
    events_per_sec: 42.5,
    events_per_sec_10s: 40.1,
    events_per_sec_1m: 38.0,
    queue_depth_events: 12,
    queue_depth_bytes: 8192,
    max_queue_events: 10_000,
    max_queue_bytes: 16 * 1024 * 1024,
    total_accepted: 1_250_000,
    total_deduplicated: 4_200,
    total_rejected_backpressure: 0,
    total_flushes: 9_800,
    total_errors: 0,
  },
  query_latency: {
    sample_count: 512,
    total_queries: 4_200,
    over_sla_count: 2,
    sla_ms: 300,
    p50_ms: 14.2,
    p95_ms: 48.6,
    p99_ms: 112.4,
    max_ms: 210.0,
    mean_ms: 21.3,
  },
  object_storage: {
    backend: 'tigris',
    bucket: 'ratata-replays',
    put_count: 1400,
    list_count: 20,
    get_count: 300,
    head_count: 50,
    delete_count: 100,
    multipart_requests: 0,
    bytes_uploaded: 180 * 1024 * 1024,
    bytes_downloaded: 32 * 1024 * 1024,
    estimated_storage_bytes: 210 * 1024 * 1024,
  },
  backups: {
    total_count: 12,
    succeeded_count: 12,
    failed_count: 0,
    total_succeeded_bytes: 340 * 1024 * 1024,
  },
  cost: {
    region: 'iad',
    budget_usd: 5.0,
    within_budget: true,
    extrapolation_window_secs: 86_400,
    fly_machine_usd: 2.02,
    fly_volume_usd: 0.75,
    fly_egress_usd: 0.15,
    tigris_storage_usd: 0.45,
    tigris_class_a_usd: 0.58,
    tigris_class_b_usd: 0.15,
    projected_monthly_usd: 4.1,
  },
}

export const DEFAULT_OVERVIEW: OverviewResponse = {
  from: '2026-05-01',
  to: '2026-05-30',
  total_events: 125_000,
  total_persons: 4_800,
  total_groups: 310,
  dau: 1_200,
  wau: 2_900,
  mau: 4_000,
  dau_series: [
    { date: '2026-05-28', count: 1_050 },
    { date: '2026-05-29', count: 1_140 },
    { date: '2026-05-30', count: 1_200 },
  ],
  top_events: [
    { event: '$pageview', count: 75_000 },
    { event: 'feature_used', count: 32_500 },
    { event: 'checkout_completed', count: 4_200 },
  ],
}

export const DEFAULT_TRENDS: TrendsResponse = {
  event: 'checkout_completed',
  interval: 'day',
  math: 'sum',
  labels: ['2026-05-28', '2026-05-29', '2026-05-30'],
  series: [
    { breakdown_value: 'pro', data: [420, 510, 630], total: 1560 },
    { breakdown_value: 'starter', data: [120, 180, 210], total: 510 },
  ],
}

export const DEFAULT_ACQUISITION: AcquisitionResponse = {
  from: '2026-05-01',
  to: '2026-05-30',
  utm_sources: [
    { value: 'github', events: 2_400, new_persons: 620, share_pct: 48.0 },
    { value: 'newsletter', events: 1_800, new_persons: 410, share_pct: 36.0 },
    { value: 'hackernews', events: 800, new_persons: 220, share_pct: 16.0 },
  ],
  utm_mediums: [{ value: 'organic', events: 4_200, new_persons: 1_050, share_pct: 84.0 }],
  utm_campaigns: [{ value: 'launch_v1', events: 1_900, new_persons: 500, share_pct: 38.0 }],
  referrers: [
    { value: 'news.ycombinator.com', events: 1_500, new_persons: 390, share_pct: 55.0 },
    { value: 'github.com', events: 1_200, new_persons: 310, share_pct: 45.0 },
  ],
  landing_pages: [
    { value: '/pricing', events: 3_100, new_persons: 780, share_pct: 62.0 },
    { value: '/docs', events: 1_900, new_persons: 420, share_pct: 38.0 },
  ],
}

export const DEFAULT_FUNNEL: FunnelResponse = {
  order_type: 'ordered',
  window_seconds: 604_800,
  steps: [
    {
      step_index: 0,
      event: '$pageview',
      name: 'Visited App',
      count: 1_000,
      conversion_rate_from_start: 1.0,
      conversion_rate_from_previous: 1.0,
    },
    {
      step_index: 1,
      event: 'signup',
      name: 'Signed Up',
      count: 400,
      conversion_rate_from_start: 0.4,
      conversion_rate_from_previous: 0.4,
      avg_time_to_convert_ms: 45_000,
      median_time_to_convert_ms: 30_000,
      p90_time_to_convert_ms: 120_000,
    },
    {
      step_index: 2,
      event: 'purchase',
      name: 'Purchased',
      count: 150,
      conversion_rate_from_start: 0.15,
      conversion_rate_from_previous: 0.375,
      avg_time_to_convert_ms: 90_000,
      median_time_to_convert_ms: 60_000,
      p90_time_to_convert_ms: 240_000,
    },
  ],
  breakdowns: [
    {
      breakdown_value: 'web',
      steps: [
        {
          step_index: 0,
          event: '$pageview',
          name: 'Visited App',
          count: 700,
          conversion_rate_from_start: 1.0,
          conversion_rate_from_previous: 1.0,
        },
        {
          step_index: 1,
          event: 'signup',
          name: 'Signed Up',
          count: 300,
          conversion_rate_from_start: 0.428,
          conversion_rate_from_previous: 0.428,
        },
        {
          step_index: 2,
          event: 'purchase',
          name: 'Purchased',
          count: 120,
          conversion_rate_from_start: 0.171,
          conversion_rate_from_previous: 0.4,
        },
      ],
    },
    {
      breakdown_value: 'mobile',
      steps: [
        {
          step_index: 0,
          event: '$pageview',
          name: 'Visited App',
          count: 300,
          conversion_rate_from_start: 1.0,
          conversion_rate_from_previous: 1.0,
        },
        {
          step_index: 1,
          event: 'signup',
          name: 'Signed Up',
          count: 100,
          conversion_rate_from_start: 0.333,
          conversion_rate_from_previous: 0.333,
        },
        {
          step_index: 2,
          event: 'purchase',
          name: 'Purchased',
          count: 30,
          conversion_rate_from_start: 0.1,
          conversion_rate_from_previous: 0.3,
        },
      ],
    },
  ],
}

export const DEFAULT_RETENTION: RetentionResponse = {
  target_event: '$pageview',
  returning_event: '$pageview',
  period: 'day',
  retention_type: 'first_time',
  window_type: 'fixed',
  cohorts: [
    { date: '2026-05-25', size: 200, counts: [200, 120, 80], percentages: [100, 60, 40] },
    { date: '2026-05-26', size: 100, counts: [100, 30, 10], percentages: [100, 30, 10] },
  ],
}

export const DEFAULT_COHORTS: readonly CohortRecord[] = [
  {
    id: 10,
    project_id: 1,
    name: 'Power Users',
    description: 'Active weekly purchasers',
    is_static: false,
    definition: {
      logic: 'and',
      rules: [{ type: 'performed_event', event: 'purchase', count_op: 'gte', count: 3, window_days: 30 }],
    },
    member_count: 342,
    last_computed_at: '2026-05-30T10:00:00Z',
    created_at: '2026-05-01T00:00:00Z',
    updated_at: '2026-05-30T10:00:00Z',
  },
]

export const DEFAULT_EXPERIMENTS: readonly Experiment[] = [
  {
    id: 101,
    project_id: 1,
    name: 'Checkout Button Copy',
    description: 'Test streamlined checkout copy',
    feature_flag_key: 'checkout_cta_exp',
    metric_type: 'conversion',
    goal_event: 'purchase_completed',
    control_variant: 'control',
    variants: [
      { key: 'control', weight: 50 },
      { key: 'treatment', weight: 50 },
    ],
    status: 'running',
    alpha: 0.05,
    min_sample_size: 100,
  },
]

export const DEFAULT_EXPERIMENT_RESULTS: ConversionExperimentResultsResponse = {
  experiment_id: 101,
  name: 'Checkout Button Copy',
  feature_flag_key: 'checkout_cta_exp',
  status: 'running',
  metric_type: 'conversion',
  goal_event: 'purchase_completed',
  total_exposures: 2_000,
  multiple_variant_exposures: 4,
  control_key: 'control',
  srm: {
    chi_squared: 18.42,
    degrees_of_freedom: 1,
    p_value: 0.000018,
    srm_detected: true,
    expected_counts: [1000, 1000],
  },
  omnibus: {
    chi_squared: 9.84,
    degrees_of_freedom: 1,
    p_value: 0.0017,
  },
  alpha: 0.05,
  min_sample_size: 100,
  variants: [
    {
      key: 'control',
      is_control: true,
      exposures: 1_120,
      conversions: 112,
      conversion_rate: 0.1,
      absolute_lift: null,
      relative_lift: null,
      z_score: null,
      p_value: null,
      adjusted_p_value: null,
      confidence_interval: null,
      bayesian_prob_beat_control: null,
      status: 'not_significant',
    },
    {
      key: 'treatment',
      is_control: false,
      exposures: 880,
      conversions: 132,
      conversion_rate: 0.15,
      absolute_lift: 0.05,
      relative_lift: 0.5,
      z_score: 3.38,
      p_value: 0.0007,
      adjusted_p_value: 0.0014,
      confidence_interval: { lower: 0.021, upper: 0.079, level: 0.95 },
      bayesian_prob_beat_control: 0.985,
      status: 'significant_positive',
    },
  ],
}

export const DEFAULT_FLAGS: readonly FeatureFlag[] = [
  {
    id: 1,
    project_id: 1,
    key: 'checkout_v2',
    name: 'Checkout Flow v2',
    active: true,
    deleted: false,
    ensure_experience_continuity: true,
    filters: {
      groups: [{ rollout_percentage: 50, properties: [] }],
      payloads: { true: { theme: 'compact' } },
    },
  },
]

// An independent server snapshot for each test, shared across remounts of that test's client.
function mockLibraryApi(): Pick<RatataApiClient, 'getReportLibrary' | 'changeReportLibrary'> {
  const projects = new Map<number, ReportLibrary>()
  const read = (id: number): ReportLibrary => projects.get(id) ?? { boards: [], reports: [] }
  return {
    getReportLibrary: vi.fn(async (id) => read(id)),
    changeReportLibrary: vi.fn<RatataApiClient['changeReportLibrary']>(async (id, change) => {
      const current = read(id)
      let { boards, reports } = current
      switch (change.action) {
        case 'import':
          projects.set(id, change.library)
          return change.library
        case 'save_board':
          boards = [change.board, ...boards.filter((b) => b.id !== change.board.id)]
          break
        case 'delete_board':
          boards = boards.filter((b) => b.id !== change.id)
          break
        case 'save_report': {
          const report = { ...change.report, updatedAt: new Date().toISOString() }
          reports = [report, ...reports.filter((r) => r.id !== report.id)]
          if (change.newBoard) boards = [change.newBoard, ...boards]
          boards = boards.map((b) => {
            if (!change.boardIds.includes(b.id))
              return { ...b, items: b.items.filter((item) => item.reportId !== report.id) }
            if (b.items.some((item) => item.reportId === report.id)) return b
            return { ...b, items: [...b.items, { reportId: report.id }] }
          })
          break
        }
        case 'delete_report':
          reports = reports.filter((r) => r.id !== change.id)
          boards = boards.map((b) => ({
            ...b,
            items: b.items.filter((item) => item.reportId !== change.id),
          }))
          break
      }
      projects.set(id, { boards, reports })
      return { boards, reports }
    }),
  }
}

export function createMockApiClient(
  overrides: Partial<RatataApiClient> = {},
): RatataApiClient {
  const base: RatataApiClient = {
    getHealthz: vi.fn(async () => ({ status: 'ok' })),
    getAdminHealth: vi.fn(async () => DEFAULT_HEALTH_SNAPSHOT),

    getAuthStatus: vi.fn(async () => ({ setup_required: false })),
    setupAdmin: vi.fn(async (input) => ({
      user: { id: 1, email: input.email, name: input.name ?? null, role: 'owner' },
    })),
    login: vi.fn(async (input) => ({
      user: { id: 1, email: input.email, name: 'Admin', role: 'owner' },
    })),
    logout: vi.fn(async () => ({ ok: true })),
    getMe: vi.fn(async () => DEFAULT_AUTH_ME),

    listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT] })),
    createProject: vi.fn(async (input) => ({
      id: 2,
      name: input.name,
      timezone: input.timezone ?? 'UTC',
      retention_days: input.retention_days ?? 90,
      replay_ttl_days: input.replay_ttl_days ?? 7,
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z',
    })),
    listApiKeys: vi.fn(async () => ({ keys: [] })),
    createApiKey: vi.fn(async (_projectId, input) => ({
      id: 99,
      project_id: 1,
      key_type: input.key_type,
      name: input.name,
      key_prefix:
        input.key_type === 'admin'
          ? 'rat_sk_'
          : input.key_type === 'mcp'
            ? 'rat_mcp_'
            : 'rat_pk_',
      key_last4: '9z8y',
      key: `${input.key_type === 'admin' ? 'rat_sk_' : input.key_type === 'mcp' ? 'rat_mcp_' : 'rat_pk_'}secret_once_9z8y`,
      created_at: '2026-06-01T00:00:00Z',
    })),
    revokeApiKey: vi.fn(async () => ({ deleted: true })),

    ...mockLibraryApi(),
    getOverview: vi.fn(async () => DEFAULT_OVERVIEW),
    getTrends: vi.fn(async () => DEFAULT_TRENDS),
    postTrends: vi.fn(async () => DEFAULT_TRENDS),
    getAcquisition: vi.fn(async () => DEFAULT_ACQUISITION),
    queryFunnel: vi.fn(async () => DEFAULT_FUNNEL),
    queryRetention: vi.fn(async () => DEFAULT_RETENTION),
    listCohorts: vi.fn(async () => ({ cohorts: DEFAULT_COHORTS })),
    createCohort: vi.fn(async (_projectId, input) => ({
      id: 11,
      project_id: 1,
      name: input.name,
      description: input.description,
      is_static: input.is_static ?? false,
      definition: input.definition ?? { logic: 'and', rules: [] },
      member_count: input.static_person_ids?.length ?? 0,
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z',
    })),
    deleteCohort: vi.fn(async () => ({ deleted: true })),
    recomputeCohort: vi.fn(async (_projectId, cohortId) => ({
      cohort_id: cohortId,
      member_count: 512,
    })),

    listExperiments: vi.fn(async () => ({ experiments: DEFAULT_EXPERIMENTS })),
    createExperiment: vi.fn(async (_projectId, input) => ({
      id: 102,
      project_id: 1,
      name: input.name,
      description: input.description,
      feature_flag_key: input.feature_flag_key,
      metric_type: input.metric_type ?? 'conversion',
      goal_event: input.goal_event,
      goal_property: input.goal_property,
      control_variant: input.control_variant ?? 'control',
      variants: input.variants ?? [
        { key: 'control', weight: 50 },
        { key: 'test', weight: 50 },
      ],
      status: input.status ?? 'draft',
      alpha: input.alpha ?? 0.05,
      min_sample_size: input.min_sample_size ?? 100,
    })),
    getExperiment: vi.fn(async () => DEFAULT_EXPERIMENTS[0]!),
    patchExperiment: vi.fn(async (_projectId, experimentId, input) => ({
      ...DEFAULT_EXPERIMENTS[0]!,
      id: experimentId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
    })),
    deleteExperiment: vi.fn(async () => ({ deleted: true })),
    getExperimentResults: vi.fn(async () => DEFAULT_EXPERIMENT_RESULTS),

    listFlags: vi.fn(async () => ({ flags: DEFAULT_FLAGS })),
    createFlag: vi.fn(async (_projectId, input) => ({
      id: 2,
      project_id: 1,
      key: input.key,
      name: input.name,
      active: input.active ?? true,
      deleted: false,
      ensure_experience_continuity: input.ensure_experience_continuity ?? false,
      filters: input.filters ?? {},
    })),
    getFlag: vi.fn(async () => DEFAULT_FLAGS[0]!),
    patchFlag: vi.fn(async (_projectId, flagKey, input) => ({
      ...DEFAULT_FLAGS[0]!,
      key: flagKey,
      ...(input.active !== undefined ? { active: input.active } : {}),
    })),
    deleteFlag: vi.fn(async () => ({ deleted: true })),

    listEvents: vi.fn(async () => ({ items: [], has_more: false })),
    listPersons: vi.fn(async () => ({ items: [], has_more: false })),
    getPersonDetail: vi.fn(async () => ({
      person: {
        id: 1,
        project_id: 1,
        uuid: 'p-1',
        is_identified: true,
        distinct_ids: ['u1'],
        properties: {},
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      },
      cohorts: [],
      recent_events: [],
    })),
    listGroups: vi.fn(async () => ({ items: [], has_more: false })),

    listReplays: vi.fn(async () => ({ items: [], has_more: false })),
    getReplayMeta: vi.fn(async () => {
      throw new Error('Not mocked')
    }),
    getReplayStream: vi.fn(async () => new Uint8Array()),
    getReplayStreamDetailed: vi.fn(async () => ({ bytes: new Uint8Array(), status: 200 })),
    getReplayEvents: vi.fn(async () => ({ session_id: 's1', events: [] })),

    runSqlQuery: vi.fn(async () => ({
      columns: [],
      rows: [],
      row_count: 0,
      truncated: false,
      elapsed_ms: 1,
    })),
    getSqlSchema: vi.fn(async () => ({ project_id: 1, tables: [] })),
    listWarehouseSources: vi.fn(async () => ({ sources: [] })),
    createWarehouseSource: vi.fn(async () => {
      throw new Error('Not mocked')
    }),
    getWarehouseSource: vi.fn(async () => {
      throw new Error('Not mocked')
    }),
    patchWarehouseSource: vi.fn(async () => {
      throw new Error('Not mocked')
    }),
    deleteWarehouseSource: vi.fn(async () => ({ deleted: true })),
    triggerWarehouseSync: vi.fn(async () => {
      throw new Error('Not mocked')
    }),
    listWarehouseSyncRuns: vi.fn(async () => ({ runs: [] })),
    listWarehouseTables: vi.fn(async () => ({ tables: [] })),
    listBackups: vi.fn(async () => ({ backups: [], total: 0 })),
    runBackup: vi.fn(async () => ({
      status: 'ok',
      backups: [],
      events: [],
      events_exported: 0,
      elapsed_ms: 1,
    })),
  }

  return { ...base, ...overrides }
}

export interface MountedDashboard {
  readonly container: HTMLDivElement
  readonly queryClient: QueryClient
  readonly unmount: () => Promise<void>
}

export async function mountDashboard(options?: {
  readonly client?: RatataApiClient
  readonly initialPath?: string
  readonly queryClient?: QueryClient
}): Promise<MountedDashboard> {
  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'scrollTo', {
      value: () => {},
      writable: true,
      configurable: true,
    })
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root: Root = createRoot(container)
  const history = createMemoryHistory({
    initialEntries: [options?.initialPath ?? '/'],
  })
  const client = options?.client ?? createMockApiClient()
  let resolvedQueryClient = options?.queryClient

  await act(async () => {
    root.render(
      <DashboardApp
        client={client}
        history={history}
        {...(resolvedQueryClient !== undefined ? { queryClient: resolvedQueryClient } : {})}
      />,
    )
  })

  if (resolvedQueryClient === undefined) {
    resolvedQueryClient = createDashboardQueryClient()
  }

  return {
    container,
    queryClient: resolvedQueryClient,
    unmount: async () => {
      await act(async () => {
        root.unmount()
      })
      container.remove()
    },
  }
}

export async function waitFor(
  assertion: () => void,
  timeoutMs = 2_500,
): Promise<void> {
  const start = Date.now()
  let lastError: unknown = null
  while (Date.now() - start < timeoutMs) {
    try {
      await act(async () => {
        await Promise.resolve()
      })
      assertion()
      return
    } catch (err) {
      lastError = err
      await act(async () => {
        await new Promise((resolve) => globalThis.setTimeout(resolve, 15))
      })
    }
  }
  throw lastError instanceof Error ? lastError : new Error('waitFor timed out')
}

export async function clickElement(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
  })
}

export async function setInputValue(
  input: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): Promise<void> {
  const proto =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

export async function setSelectValue(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(select, value)
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
}

export async function submitForm(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}

export function findButtonByText(container: ParentNode, text: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'))
  const found = buttons.find((btn) => btn.textContent?.trim().includes(text))
  if (found === undefined) {
    throw new Error(`Button containing "${text}" not found`)
  }
  return found
}
