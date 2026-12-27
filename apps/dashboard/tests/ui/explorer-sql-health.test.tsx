// @vitest-environment jsdom
import { StrictMode, act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import { ApiError } from '../../src/api'
import type {
  BackupRecord,
  EventRecord,
  GroupRecord,
  PersonDetail,
  PersonRecord,
  ProjectRecord,
  SourceSyncReport,
  SqlQueryResponse,
  SqlSchemaResponse,
  SyncedWarehouseTableInfo,
  WarehouseSourceView,
  WarehouseSyncRunRecord,
} from '../../src/api'
import { DashboardApp } from '../../src/components/dashboard-app'
import { createDashboardQueryClient, queryKeys } from '../../src/state'
import {
  DEFAULT_HEALTH_SNAPSHOT,
  DEFAULT_PROJECT,
  clickElement,
  createMockApiClient,
  findButtonByText,
  mountDashboard,
  setInputValue,
  setSelectValue,
  submitForm,
  waitFor,
} from './test-utils'

const SAMPLE_EVENTS_PAGE_1: readonly EventRecord[] = [
  {
    uuid: 'ev-001',
    project_id: 1,
    event: 'checkout_completed',
    distinct_id: 'user_alice',
    person_id: 42,
    timestamp: '2026-06-01T10:15:00.000Z',
    ts_ms: 1780308900000,
    seq: 1,
    properties: {
      $session_id: 'sess-web-999',
      plan: 'pro',
      amount: 49,
    },
    groups: { company: 'acme_corp' },
  },
  {
    uuid: 'ev-002',
    project_id: 1,
    event: '$pageview',
    distinct_id: 'user_bob',
    person_id: 43,
    timestamp: '2026-06-01T10:10:00.000Z',
    ts_ms: 1780308600000,
    seq: 2,
    properties: { $current_url: 'https://app.acme.test/pricing' },
    groups: {},
  },
]

const SAMPLE_EVENTS_PAGE_2: readonly EventRecord[] = [
  {
    uuid: 'ev-003',
    project_id: 1,
    event: 'signup_started',
    distinct_id: 'user_carol',
    person_id: 44,
    timestamp: '2026-06-01T09:50:00.000Z',
    ts_ms: 1780307400000,
    seq: 3,
    properties: { channel: 'organic' },
    groups: {},
  },
]

const SAMPLE_PERSONS: readonly PersonRecord[] = [
  {
    id: 42,
    project_id: 1,
    uuid: 'person-uuid-42',
    is_identified: true,
    distinct_ids: ['user_alice', 'anon_alice_001'],
    properties: { email: 'alice@acme.test', plan: 'pro' },
    created_at: '2026-05-01T00:00:00Z',
    updated_at: '2026-06-01T10:15:00Z',
  },
]

const SAMPLE_PERSON_DETAIL: PersonDetail = {
  person: SAMPLE_PERSONS[0]!,
  cohorts: [10, 24],
  recent_events: [SAMPLE_EVENTS_PAGE_1[0]!],
}

const SAMPLE_GROUPS: readonly GroupRecord[] = [
  {
    id: 7,
    project_id: 1,
    group_type_index: 0,
    group_type: 'company',
    group_key: 'acme_corp',
    properties: { seats: 25, mrr: 1250 },
    created_at: '2026-04-01T00:00:00Z',
    updated_at: '2026-06-01T08:00:00Z',
  },
]

const SAMPLE_SQL_SCHEMA: SqlSchemaResponse = {
  project_id: 1,
  tables: [
    {
      name: 'events_v',
      schema: 'main',
      qualified_name: 'events_v',
      table_type: 'view',
      category: 'analytics',
      columns: [
        { name: 'uuid', column_type: 'TEXT', not_null: true, primary_key: true },
        { name: 'event', column_type: 'TEXT', not_null: true, primary_key: false },
        { name: 'properties', column_type: 'TEXT', not_null: false, primary_key: false },
      ],
      row_count_approx: 125_000,
      row_count_truncated: false,
    },
    {
      name: 'wh_billing_subscriptions',
      schema: 'main',
      qualified_name: 'wh_billing_subscriptions',
      table_type: 'table',
      category: 'warehouse',
      source_name: 'billing_pg',
      pg_schema: 'public',
      pg_table: 'subscriptions',
      columns: [
        { name: 'sub_id', column_type: 'TEXT', not_null: true, primary_key: true },
        { name: 'plan_tier', column_type: 'TEXT', not_null: false, primary_key: false },
      ],
      row_count_approx: 840,
      row_count_truncated: false,
    },
  ],
}

const SAMPLE_WAREHOUSE_SOURCE: WarehouseSourceView = {
  id: 5,
  project_id: 1,
  name: 'billing_pg',
  host: 'db.billing.internal',
  port: 5432,
  database_name: 'billing',
  username: 'ro_analytics',
  ssl_mode: 'require',
  schema_name: 'public',
  tables: [
    {
      table: 'subscriptions',
      sync_mode: 'incremental',
      cursor_column: 'updated_at',
      primary_key: ['sub_id'],
    },
  ],
  sync_interval_secs: 900,
  enabled: true,
  last_synced_at: '2026-06-01T11:30:00Z',
  last_sync_status: 'ok',
  created_at: '2026-05-15T00:00:00Z',
  updated_at: '2026-06-01T11:30:00Z',
}

const SAMPLE_SYNC_RUNS: readonly WarehouseSyncRunRecord[] = [
  {
    id: 91,
    source_id: 5,
    project_id: 1,
    table_name: 'subscriptions',
    target_sqlite_table: 'wh_billing_subscriptions',
    sync_mode: 'incremental',
    status: 'succeeded',
    rows_synced: 42,
    cursor_value: '2026-06-01T11:29:59Z',
    started_at: '2026-06-01T11:30:00Z',
    finished_at: '2026-06-01T11:30:02Z',
  },
]

const SAMPLE_WAREHOUSE_TABLES: readonly SyncedWarehouseTableInfo[] = [
  {
    source_id: 5,
    source_name: 'billing_pg',
    pg_schema: 'public',
    pg_table: 'subscriptions',
    sqlite_table: 'wh_billing_subscriptions',
    relation_type: 'table',
    sync_mode: 'incremental',
    cursor_column: 'updated_at',
    last_cursor_value: '2026-06-01T11:29:59Z',
    row_count: 840,
    columns: [
      { name: 'sub_id', pg_type: 'text', sqlite_type: 'TEXT', nullable: false, primary_key: true },
      { name: 'plan_tier', pg_type: 'text', sqlite_type: 'TEXT', nullable: true, primary_key: false },
    ],
    last_synced_at: '2026-06-01T11:30:02Z',
    last_status: 'ok',
  },
]

const SAMPLE_BACKUPS: readonly BackupRecord[] = [
  {
    id: 301,
    backup_type: 'core',
    object_key: 'backups/core/2026-06-01T00-00-00Z.sqlite.zst',
    size_bytes: 14_680_064,
    status: 'succeeded',
    started_at: '2026-06-01T00:00:00Z',
    finished_at: '2026-06-01T00:00:04Z',
  },
  {
    id: 302,
    backup_type: 'events',
    object_key: 'backups/events/2026-05-31.ndjson.zst',
    size_bytes: 52_428_800,
    status: 'succeeded',
    started_at: '2026-06-01T00:00:05Z',
    finished_at: '2026-06-01T00:00:18Z',
  },
]

function readBlobAsText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
    reader.readAsText(blob)
  })
}

describe('Views 7, 9 & 10 UI integration tests', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.clear()
    document.body.innerHTML = ''
  })

  it('View 7 Explorer: Events virtual table, cursor pagination, inspector, Person detail deep link, and Groups tab', async () => {
    const listEvents = vi.fn(async (_projectId: number, params?: { cursor?: string; event?: string }) => {
      if (params?.cursor === 'cursor_page_2') {
        return { items: SAMPLE_EVENTS_PAGE_2, has_more: false }
      }
      return {
        items: SAMPLE_EVENTS_PAGE_1,
        has_more: true,
        next_cursor: 'cursor_page_2',
      }
    })
    const listPersons = vi.fn(async () => ({ items: SAMPLE_PERSONS, has_more: false }))
    const getPersonDetail = vi.fn(async () => SAMPLE_PERSON_DETAIL)
    const listGroups = vi.fn(async () => ({ items: SAMPLE_GROUPS, has_more: false }))

    const client = createMockApiClient({
      listEvents,
      listPersons,
      getPersonDetail,
      listGroups,
    })

    const mounted = await mountDashboard({ client, initialPath: '/explorer' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('checkout_completed')
        expect(mounted.container.textContent).toContain('user_alice')
        expect(mounted.container.textContent).toContain('Page 1')
      })

      // Cursor pagination: Next -> Page 2 -> Previous -> Page 1
      await clickElement(findButtonByText(mounted.container, 'Next'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('signup_started')
        expect(mounted.container.textContent).toContain('Page 2')
      })

      // Filter change resets cursor back to Page 1
      const eventInput = mounted.container.querySelector<HTMLInputElement>('#explorer-event-name')!
      await setInputValue(eventInput, 'checkout_completed')
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Page 1')
        expect(mounted.container.textContent).toContain('checkout_completed')
      })

      // Click event row -> opens Event Property Inspector with $session_id Watch Replay + View Person
      const firstRow = mounted.container.querySelector('tbody tr')!
      await clickElement(firstRow)
      await waitFor(() => {
        const inspector = mounted.container.querySelector('[data-testid="event-inspector"]')
        expect(inspector).not.toBeNull()
        expect(inspector?.textContent).toContain('ev-001')
        expect(inspector?.textContent).toContain('sess-web-999')
        expect(inspector?.textContent).toContain('acme_corp')
        const replayLink = inspector?.querySelector('a[href="/replays/sess-web-999"]')
        expect(replayLink).not.toBeNull()
      })

      // Deep link "View Person #42" switches to Persons tab and loads Person Detail
      await clickElement(findButtonByText(mounted.container, 'View Person #42'))
      await waitFor(() => {
        expect(getPersonDetail).toHaveBeenCalledWith(
          1,
          42,
          { recent_events_limit: 50 },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        )
        const detail = mounted.container.querySelector('[data-testid="person-detail-panel"]')
        expect(detail).not.toBeNull()
        expect(detail?.textContent).toContain('anon_alice_001')
        expect(detail?.textContent).toContain('Cohort #10')
        expect(detail?.textContent).toContain('Cohort #24')
        expect(detail?.textContent).toContain('checkout_completed')
      })

      // Switch to Groups tab and open Group Property Inspector
      await clickElement(findButtonByText(mounted.container, 'Groups'))
      await waitFor(() => {
        expect(listGroups).toHaveBeenCalled()
        expect(mounted.container.textContent).toContain('acme_corp')
      })

      const groupRow = mounted.container.querySelector('tbody tr')!
      await clickElement(groupRow)
      await waitFor(() => {
        const gInspector = mounted.container.querySelector('[data-testid="group-inspector"]')
        expect(gInspector).not.toBeNull()
        expect(gInspector?.textContent).toContain('company')
        expect(gInspector?.textContent).toContain('1250')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('View 9 SQL Console: Schema Explorer grouping/filter/insert, query run, Truncated badge, CSV formula neutralization, JSON export & AbortController cancel', async () => {
    const capturedBlobs: Blob[] = []
    const createdUrls: string[] = []
    const revokedUrls: string[] = []

    const createObjUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      if (obj instanceof Blob) {
        capturedBlobs.push(obj)
      }
      const url = `blob:mock-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    })
    const revokeObjUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
      revokedUrls.push(url)
    })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    let abortedSignals = 0
    let callCount = 0
    const runSqlQuery = vi.fn(
      async (_projectId: number, _input: unknown, opts?: { signal?: AbortSignal }) => {
        callCount += 1
        if (callCount === 1) {
          return {
            columns: ['event', 'formula_val', 'cnt'],
            rows: [
              ['checkout', '=SUM(A1:A2)', 12],
              ['signup', 'ok', 8],
            ],
            row_count: 2,
            truncated: true,
            elapsed_ms: 17,
          }
        }
        return new Promise<never>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            abortedSignals += 1
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      },
    )

    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      runSqlQuery,
    })

    const mounted = await mountDashboard({ client, initialPath: '/sql' })
    try {
      await waitFor(() => {
        const analyticsGroup = mounted.container.querySelector('[data-testid="schema-group-analytics"]')
        const warehouseGroup = mounted.container.querySelector('[data-testid="schema-group-warehouse"]')
        expect(analyticsGroup?.textContent).toContain('events_v')
        expect(warehouseGroup?.textContent).toContain('wh_billing_subscriptions')
      })

      // Filter schema by column name and click to insert into SQL editor
      const schemaFilter = mounted.container.querySelector<HTMLInputElement>(
        'input[aria-label="Filter schema tables and columns"]',
      )!
      await setInputValue(schemaFilter, 'plan_tier')
      await waitFor(() => {
        expect(
          mounted.container.querySelector('[data-testid="schema-group-warehouse"]')?.textContent,
        ).toContain('plan_tier')
        expect(
          mounted.container.querySelector('[data-testid="schema-group-analytics"]')?.textContent,
        ).toContain('No matching tables')
      })

      await clickElement(findButtonByText(mounted.container, 'plan_tier'))
      const sqlEditor = mounted.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="SQL query editor"]',
      )!
      expect(sqlEditor.value).toContain('plan_tier')

      // Execute query -> virtualized V9 results + Truncated badge + elapsed_ms
      await setInputValue(sqlEditor, 'SELECT event, formula_val, cnt FROM events_v LIMIT 2')
      await clickElement(findButtonByText(mounted.container, 'Run Query'))

      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Truncated')
        expect(mounted.container.textContent).toContain('17 ms')
        expect(mounted.container.textContent).toContain('=SUM(A1:A2)')
        expect(mounted.container.textContent).toContain('checkout')
      })

      // Export CSV (neutralizes formula cells) & Export JSON, both revoking Blob URLs
      await clickElement(findButtonByText(mounted.container, 'Export CSV'))
      await clickElement(findButtonByText(mounted.container, 'Export JSON'))

      expect(createObjUrlSpy).toHaveBeenCalledTimes(2)
      expect(revokeObjUrlSpy).toHaveBeenCalledTimes(2)
      expect(revokedUrls).toEqual(createdUrls)

      const csvText = await readBlobAsText(capturedBlobs[0]!)
      expect(csvText).toContain("'=SUM(A1:A2)")
      const jsonText = await readBlobAsText(capturedBlobs[1]!)
      expect(JSON.parse(jsonText)).toEqual([
        { event: 'checkout', formula_val: '=SUM(A1:A2)', cnt: 12 },
        { event: 'signup', formula_val: 'ok', cnt: 8 },
      ])

      // Cancel in-flight query via AbortController
      await clickElement(findButtonByText(mounted.container, 'Run Query'))
      await waitFor(() => {
        expect(findButtonByText(mounted.container, 'Cancel Query')).toBeTruthy()
      })
      await clickElement(findButtonByText(mounted.container, 'Cancel Query'))
      await waitFor(() => {
        expect(abortedSignals).toBe(1)
        expect(mounted.container.textContent).toContain('Query cancelled.')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('View 9 Warehouse Sync: create source with write-only DSN, manual Sync Now report, runs history, and Query Table jump', async () => {
    let sources: WarehouseSourceView[] = [SAMPLE_WAREHOUSE_SOURCE]
    const createWarehouseSource = vi.fn(async (_projectId, input) => {
      const created: WarehouseSourceView = {
        ...SAMPLE_WAREHOUSE_SOURCE,
        id: 6,
        name: input.name,
        host: 'neon.example.com',
      }
      sources = [...sources, created]
      return created
    })
    const triggerWarehouseSync = vi.fn(async () => ({
      source_id: 5,
      source_name: 'billing_pg',
      status: 'ok',
      elapsed_ms: 340,
      tables: [
        {
          pg_schema: 'public',
          pg_table: 'subscriptions',
          sqlite_table: 'wh_billing_subscriptions',
          relation_type: 'table' as const,
          sync_mode: 'incremental' as const,
          rows_synced: 15,
          total_rows: 855,
          status: 'ok',
        },
      ],
    }))

    const deleteWarehouseSource = vi.fn(async (_projectId: number, sourceId: number) => {
      sources = sources.filter((s) => s.id !== sourceId)
      return { deleted: true }
    })

    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      listWarehouseSources: vi.fn(async () => ({ sources })),
      createWarehouseSource,
      deleteWarehouseSource,
      triggerWarehouseSync,
      listWarehouseSyncRuns: vi.fn(async () => ({ runs: SAMPLE_SYNC_RUNS })),
      listWarehouseTables: vi.fn(async () => ({ tables: SAMPLE_WAREHOUSE_TABLES })),
    })

    const mounted = await mountDashboard({ client, initialPath: '/sql?tab=warehouse' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('billing_pg')
        expect(mounted.container.textContent).toContain('ro_analytics@db.billing.internal:5432/billing')
        expect(mounted.container.textContent).toContain('wh_billing_subscriptions')
      })

      // Open Create Source modal and verify write-only password DSN input
      await clickElement(findButtonByText(mounted.container, '+ Add Postgres Source'))
      await waitFor(() => {
        const dsnInput = mounted.container.querySelector<HTMLInputElement>('#wh-source-dsn')
        expect(dsnInput).not.toBeNull()
        expect(dsnInput?.type).toBe('password')
        expect(mounted.container.textContent).toContain('Write-only credential')
      })

      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-source-name')!,
        'crm_pg',
      )
      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-source-dsn')!,
        'postgres://ro:supersecret@neon.example.com:5432/crm?sslmode=require',
      )
      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-table-0')!,
        'accounts',
      )
      const modalForm = mounted.container.querySelector<HTMLFormElement>('[role="dialog"] form')!
      await submitForm(modalForm)

      await waitFor(() => {
        expect(createWarehouseSource).toHaveBeenCalledTimes(1)
        expect(mounted.container.textContent).toContain('crm_pg')
        // Ensure raw DSN secret is never rendered in DOM
        expect(mounted.container.textContent).not.toContain('supersecret')
      })

      // Delete crm_pg with drop_tables checked
      const crmCard = mounted.container.querySelector('[data-testid="warehouse-source-crm_pg"]')!
      await clickElement(findButtonByText(crmCard, 'Delete'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull()
      })
      const dialog = mounted.container.querySelector('[role="dialog"]')!
      const dropCheckbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      await clickElement(dropCheckbox)
      await clickElement(findButtonByText(dialog, 'Delete Source'))
      await waitFor(() => {
        expect(deleteWarehouseSource).toHaveBeenCalledWith(1, 6, { drop_tables: true })
        expect(mounted.container.querySelector('[data-testid="warehouse-source-crm_pg"]')).toBeNull()
      })

      // Trigger manual sync and verify SourceSyncReport
      await clickElement(findButtonByText(mounted.container, 'Sync Now'))
      await waitFor(() => {
        const report = mounted.container.querySelector('[data-testid="sync-report-panel"]')
        expect(report).not.toBeNull()
        expect(report?.textContent).toContain('+15 synced')
        expect(report?.textContent).toContain('wh_billing_subscriptions')
      })

      // View Sync Runs History
      await clickElement(findButtonByText(mounted.container, 'Sync Runs'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Sync Runs History: billing_pg')
        expect(mounted.container.textContent).toContain('succeeded')
      })

      // Click "Query Table" -> switches to SQL Console with SELECT * FROM wh_billing_subscriptions LIMIT 100
      await clickElement(findButtonByText(mounted.container, 'Query Table'))
      await waitFor(() => {
        const editor = mounted.container.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="SQL query editor"]',
        )
        expect(editor).not.toBeNull()
        expect(editor?.value).toBe('SELECT * FROM wh_billing_subscriptions LIMIT 100')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('View 10 Server Health & Backups: accessible with 0 projects, displays all telemetry/cost budgets, and handles backup success + 409 Conflict', async () => {
    let runCount = 0
    const runBackup = vi.fn(async () => {
      runCount += 1
      if (runCount === 1) {
        return {
          status: 'succeeded',
          backups: [SAMPLE_BACKUPS[0]!],
          core: SAMPLE_BACKUPS[0],
          events: [],
          events_exported: 1200,
          elapsed_ms: 820,
        }
      }
      throw new ApiError({
        status: 409,
        code: 'conflict',
        message: 'backup already in progress',
      })
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [] })),
      getAdminHealth: vi.fn(async () => DEFAULT_HEALTH_SNAPSHOT),
      listBackups: vi.fn(async () => ({ backups: SAMPLE_BACKUPS, total: SAMPLE_BACKUPS.length })),
      runBackup,
    })

    const mounted = await mountDashboard({ client, initialPath: '/health' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Server Health, Backups & Cost Monitor')
        // Memory vs 150 MiB target / 256 MiB ceiling
        expect(mounted.container.textContent).toContain('96.0 MiB')
        expect(mounted.container.textContent).toContain('Within 150 MiB Target')
        // Disk vs 5 GB
        expect(mounted.container.textContent).toContain('Disk Budget')
        expect(mounted.container.textContent).toContain('420.0 MiB')
        // Ingest telemetry
        expect(mounted.container.textContent).toContain('42.5/s')
        // Query latency vs 300 ms SLA (formatDurationMs rounds 48.6 ms -> 49 ms)
        expect(mounted.container.textContent).toContain('49 ms')
        expect(mounted.container.textContent).toContain('300 ms')
        // Tigris storage
        expect(mounted.container.textContent).toContain('ratata-replays')
        // Projected monthly cost < $5.00/mo + itemized breakdown
        expect(mounted.container.textContent).toContain('$4.10')
        expect(mounted.container.textContent).toContain('$5.00')
        expect(mounted.container.textContent).toContain('$2.02')
        expect(mounted.container.textContent).toContain('Within Budget')
        // Backup history V9 table
        expect(mounted.container.textContent).toContain('backups/core/2026-06-01T00-00-00Z.sqlite.zst')
      })

      // Change scope to 'core' and trigger successful backup
      const scopeSelect = mounted.container.querySelector<HTMLSelectElement>(
        'select[aria-label="Backup scope"]',
      )!
      await setSelectValue(scopeSelect, 'core')
      await clickElement(findButtonByText(mounted.container, 'Run Backup Now'))

      await waitFor(() => {
        expect(runBackup).toHaveBeenCalledWith({ scope: 'core' })
        const successBanner = mounted.container.querySelector('[data-testid="backup-success-banner"]')
        expect(successBanner).not.toBeNull()
        expect(successBanner?.textContent).toContain('1.2K events exported')
      })

      // Trigger backup again -> 409 Conflict renders friendly amber warning banner
      await clickElement(findButtonByText(mounted.container, 'Run Backup Now'))
      await waitFor(() => {
        const conflictBanner = mounted.container.querySelector('[data-testid="backup-conflict-banner"]')
        expect(conflictBanner).not.toBeNull()
        expect(conflictBanner?.textContent).toContain('A backup run is already in progress')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-1: SQL Console default query, Sample #3 fallback, and Warehouse copy match live ratata-server schema', async () => {
    const analyticsOnlySchema: SqlSchemaResponse = {
      project_id: 1,
      tables: [SAMPLE_SQL_SCHEMA.tables[0]!],
    }
    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => analyticsOnlySchema),
      listWarehouseSources: vi.fn(async () => ({ sources: [] })),
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
    })

    const mounted = await mountDashboard({ client, initialPath: '/sql' })
    try {
      await waitFor(() => {
        const editor = mounted.container.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="SQL query editor"]',
        )
        expect(editor).not.toBeNull()
        expect(editor?.value).toBe(
          'SELECT id, ts_ms, event, person_id, uuid, properties FROM events_v ORDER BY ts_ms DESC LIMIT 50',
        )
        expect(editor?.value).not.toContain('timestamp')
        expect(editor?.value).not.toContain('distinct_id')
      })

      // Click Sample #3 ("Synced Warehouse Join") with no wh_* tables -> queries `persons`, NOT `persons_v`
      await clickElement(findButtonByText(mounted.container, 'Synced Warehouse Join'))
      const editor = mounted.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="SQL query editor"]',
      )!
      expect(editor.value).toContain('FROM persons p')
      expect(editor.value).not.toContain('persons_v')

      // Switch to Warehouse tab -> subtitle cites real tables events_v, persons, and groups
      await clickElement(findButtonByText(mounted.container, 'External Postgres Warehouse'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('events_v, persons, and groups')
        expect(mounted.container.textContent).not.toContain('persons_v')
        expect(mounted.container.textContent).not.toContain('groups_v')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-3: ApiError(401) from runSqlQuery and createWarehouseSource immediately returns user to Login', async () => {
    const client1 = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      runSqlQuery: vi.fn(async () => {
        throw new ApiError({ status: 401, code: 'unauthorized', message: 'SQL session expired' })
      }),
    })

    const mounted1 = await mountDashboard({ client: client1, initialPath: '/sql' })
    try {
      await waitFor(() => {
        expect(mounted1.container.textContent).toContain('SQL Query Editor')
      })
      await clickElement(findButtonByText(mounted1.container, 'Run Query'))
      await waitFor(() => {
        expect(mounted1.container.textContent).toContain('Sign in to Ratata')
      })
    } finally {
      await mounted1.unmount()
    }

    const client2 = createMockApiClient({
      listWarehouseSources: vi.fn(async () => ({ sources: [] })),
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
      createWarehouseSource: vi.fn(async () => {
        throw new ApiError({ status: 401, code: 'unauthorized', message: 'Warehouse session expired' })
      }),
    })

    const mounted2 = await mountDashboard({ client: client2, initialPath: '/sql?tab=warehouse' })
    try {
      await waitFor(() => {
        expect(mounted2.container.textContent).toContain('+ Add Postgres Source')
      })
      await clickElement(findButtonByText(mounted2.container, '+ Add Postgres Source'))
      await setInputValue(
        mounted2.container.querySelector<HTMLInputElement>('#wh-source-name')!,
        'billing_pg',
      )
      await setInputValue(
        mounted2.container.querySelector<HTMLInputElement>('#wh-source-dsn')!,
        'postgres://ro:pw@db.example.com:5432/app?sslmode=require',
      )
      await setInputValue(
        mounted2.container.querySelector<HTMLInputElement>('#wh-table-0')!,
        'orders',
      )
      await submitForm(mounted2.container.querySelector<HTMLFormElement>('[role="dialog"] form')!)
      await waitFor(() => {
        expect(mounted2.container.textContent).toContain('Sign in to Ratata')
      })
    } finally {
      await mounted2.unmount()
    }
  })

  it('FIX-6 & FIX-14: Switching projects remounts WarehousePanel without cross-project runs query, and overlapping SQL queries do not flash Query cancelled', async () => {
    const secondProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Second Project' }
    const listWarehouseSyncRuns = vi.fn(async () => ({ runs: SAMPLE_SYNC_RUNS }))
    let sqlCall = 0
    const runSqlQuery = vi.fn(
      async (_projectId: number, _input: unknown, opts?: { signal?: AbortSignal }) => {
        sqlCall += 1
        if (sqlCall === 1) {
          return new Promise<never>((_resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'))
            })
          })
        }
        return {
          columns: ['ok'],
          rows: [[1]],
          row_count: 1,
          truncated: false,
          elapsed_ms: 4,
        }
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, secondProject] })),
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      runSqlQuery,
      listWarehouseSources: vi.fn(async (pid: number) => ({
        sources: pid === 1 ? [SAMPLE_WAREHOUSE_SOURCE] : [],
      })),
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
      listWarehouseSyncRuns,
    })

    // Part A: WarehousePanel remounts cleanly on project switch
    const mountedWh = await mountDashboard({ client, initialPath: '/sql?tab=warehouse' })
    try {
      await waitFor(() => {
        expect(mountedWh.container.textContent).toContain('billing_pg')
      })
      await clickElement(findButtonByText(mountedWh.container, 'Sync Runs'))
      await waitFor(() => {
        expect(listWarehouseSyncRuns).toHaveBeenCalledWith(
          1,
          5,
          { limit: 50 },
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        )
      })

      await setSelectValue(
        mountedWh.container.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )
      await waitFor(() => {
        expect(mountedWh.container.textContent).not.toContain('Sync Runs History: billing_pg')
      })
      // Must NEVER request Project 2 with Project 1's sourceId 5
      expect(listWarehouseSyncRuns).toHaveBeenCalledTimes(1)
    } finally {
      await mountedWh.unmount()
    }

    // Part B: Starting query #2 while query #1 is in flight does NOT flash "Query cancelled."
    window.localStorage.clear()
    const mountedSql = await mountDashboard({ client, initialPath: '/sql' })
    try {
      await waitFor(() => {
        expect(mountedSql.container.textContent).toContain('SQL Query Editor')
      })
      await clickElement(findButtonByText(mountedSql.container, 'Run Query'))
      await waitFor(() => {
        expect(sqlCall).toBe(1)
      })
      // Trigger second run via Ctrl+Enter while query #1 is pending
      const editor = mountedSql.container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="SQL query editor"]',
      )!
      await act(async () => {
        editor.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }),
        )
      })
      await waitFor(() => {
        expect(sqlCall).toBe(2)
        expect(mountedSql.container.textContent).toContain('1 row')
      })
      expect(mountedSql.container.textContent).not.toContain('Query cancelled.')
    } finally {
      await mountedSql.unmount()
    }
  })

  it('FIX-12: HealthView eliminates NaN/Infinity leaks and renders fail-closed Memory and Cost badges even when server booleans contradict thresholds', async () => {
    const poisonedHealth = {
      ...DEFAULT_HEALTH_SNAPSHOT,
      memory: {
        ...DEFAULT_HEALTH_SNAPSHOT.memory,
        rss_bytes: 280 * 1024 * 1024,
        rss_mb: Number.NaN,
        peak_rss_mb: Number.POSITIVE_INFINITY,
        within_target: true, // Contradictory server flag!
      },
      ingest: {
        ...DEFAULT_HEALTH_SNAPSHOT.ingest,
        events_per_sec: Number.NaN,
        events_per_sec_10s: Number.POSITIVE_INFINITY,
        events_per_sec_1m: Number.NEGATIVE_INFINITY,
      },
      cost: {
        ...DEFAULT_HEALTH_SNAPSHOT.cost,
        projected_monthly_usd: 6.9,
        within_budget: true, // Contradictory server flag!
      },
    }

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [] })),
      getAdminHealth: vi.fn(async () => poisonedHealth),
      listBackups: vi.fn(async () => ({ backups: [], total: 0 })),
    })

    const mounted = await mountDashboard({ client, initialPath: '/health' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Critical Memory')
        expect(mounted.container.textContent).toContain('Over Budget')
      })
      const text = mounted.container.textContent ?? ''
      expect(text).not.toContain('NaN')
      expect(text).not.toContain('Infinity')
      expect(text).not.toContain('Within 150 MiB Target')
      expect(text).not.toContain('Within Budget')
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-E (N4): Deleting a warehouse source clears its open Sync Runs History panel and Sync Report immediately', async () => {
    let sources: WarehouseSourceView[] = [
      {
        ...SAMPLE_WAREHOUSE_SOURCE,
        id: 10,
        name: 'ephemeral_pg',
      },
    ]

    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      listWarehouseSources: vi.fn(async () => ({ sources: [...sources] })),
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
      listWarehouseSyncRuns: vi.fn(async () => ({ runs: SAMPLE_SYNC_RUNS })),
      triggerWarehouseSync: vi.fn(async () => ({
        source_id: 10,
        source_name: 'ephemeral_pg',
        status: 'succeeded' as const,
        elapsed_ms: 42,
        tables: [
          {
            pg_schema: 'public',
            pg_table: 'invoices',
            relation_type: 'table' as const,
            sqlite_table: 'wh_ephemeral_pg_invoices',
            sync_mode: 'incremental' as const,
            status: 'succeeded' as const,
            rows_synced: 12,
            total_rows: 12,
            elapsed_ms: 42,
          },
        ],
      })),
      deleteWarehouseSource: vi.fn(async (_pid: number, sourceId: number) => {
        sources = sources.filter((src) => src.id !== sourceId)
        return { deleted: true }
      }),
    })

    const mounted = await mountDashboard({ client, initialPath: '/sql?tab=warehouse' })
    try {
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('ephemeral_pg')
      })

      // Trigger Sync Now -> renders Sync Report: ephemeral_pg
      await clickElement(findButtonByText(mounted.container, 'Sync Now'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Sync Report: ephemeral_pg')
      })

      // Open Sync Runs -> renders Sync Runs History: ephemeral_pg
      await clickElement(findButtonByText(mounted.container, 'Sync Runs'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Sync Runs History: ephemeral_pg')
      })

      // Delete source and confirm -> BOTH Sync Runs History and Sync Report MUST vanish
      await clickElement(findButtonByText(mounted.container, 'Delete'))
      await waitFor(() => {
        expect(mounted.container.textContent).toContain('Delete Warehouse Source: ephemeral_pg')
      })
      await clickElement(findButtonByText(mounted.container, 'Delete Source'))

      await waitFor(() => {
        expect(mounted.container.textContent).toContain('No external PostgreSQL sources configured')
        expect(mounted.container.textContent).not.toContain('Sync Runs History: ephemeral_pg')
        expect(mounted.container.textContent).not.toContain('Sync Report: ephemeral_pg')
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-W1: Failed delete on ephemeral_pg never leaks error into keeper_pg modal, and in-flight Sync Now resolving after delete never resurrects Sync Report', async () => {
    let sources: WarehouseSourceView[] = [
      { ...SAMPLE_WAREHOUSE_SOURCE, id: 10, name: 'ephemeral_pg' },
      { ...SAMPLE_WAREHOUSE_SOURCE, id: 20, name: 'keeper_pg' },
    ]
    let deleteAttempts = 0
    const deleteWarehouseSource = vi.fn(async (_pid: number, sourceId: number) => {
      deleteAttempts += 1
      if (deleteAttempts === 1) {
        throw new ApiError({
          status: 500,
          code: 'delete_failed',
          message: 'Cannot delete ephemeral_pg right now',
        })
      }
      sources = sources.filter((src) => src.id !== sourceId)
      return { deleted: true }
    })

    let resolveSync: ((report: SourceSyncReport) => void) | null = null
    const triggerWarehouseSync = vi.fn(
      (_pid: number, _sourceId: number) =>
        new Promise<SourceSyncReport>((resolve) => {
          resolveSync = resolve
        }),
    )

    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      listWarehouseSources: vi.fn(async () => ({ sources: [...sources] })),
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
      listWarehouseSyncRuns: vi.fn(async () => ({ runs: SAMPLE_SYNC_RUNS })),
      triggerWarehouseSync,
      deleteWarehouseSource,
    })

    const mounted = await mountDashboard({ client, initialPath: '/sql?tab=warehouse' })
    try {
      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="warehouse-source-ephemeral_pg"]')).not.toBeNull()
        expect(mounted.container.querySelector('[data-testid="warehouse-source-keeper_pg"]')).not.toBeNull()
      })

      // (a) Fail delete on ephemeral_pg -> Cancel -> open Delete modal on keeper_pg -> zero leaked error banner
      const ephemeralCard = mounted.container.querySelector('[data-testid="warehouse-source-ephemeral_pg"]')!
      await clickElement(findButtonByText(ephemeralCard, 'Delete'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')?.textContent).toContain(
          'Delete Warehouse Source: ephemeral_pg',
        )
      })
      await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Delete Source'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')?.textContent).toContain(
          'Cannot delete ephemeral_pg right now',
        )
      })
      await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')).toBeNull()
      })

      const keeperCard = mounted.container.querySelector('[data-testid="warehouse-source-keeper_pg"]')!
      await clickElement(findButtonByText(keeperCard, 'Delete'))
      await waitFor(() => {
        const dialogText = mounted.container.querySelector('[role="dialog"]')?.textContent ?? ''
        expect(dialogText).toContain('Delete Warehouse Source: keeper_pg')
        expect(dialogText).not.toContain('Cannot delete ephemeral_pg right now')
        expect(dialogText).not.toContain('Failed to delete source')
      })
      await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')).toBeNull()
      })

      // (b) Start in-flight Sync Now on ephemeral_pg, delete ephemeral_pg while sync is pending, then resolve sync
      await clickElement(findButtonByText(ephemeralCard, 'Sync Now'))
      await waitFor(() => {
        expect(triggerWarehouseSync).toHaveBeenCalledWith(1, 10)
        expect(resolveSync).not.toBeNull()
      })

      await clickElement(findButtonByText(ephemeralCard, 'Delete'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')?.textContent).toContain(
          'Delete Warehouse Source: ephemeral_pg',
        )
      })
      await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Delete Source'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="warehouse-source-ephemeral_pg"]')).toBeNull()
        expect(mounted.container.querySelector('[data-testid="warehouse-source-keeper_pg"]')).not.toBeNull()
      })

      // Resolve the stale in-flight Sync Now for deleted ephemeral_pg -> Sync Report MUST NOT resurrect
      await act(async () => {
        resolveSync!({
          source_id: 10,
          source_name: 'ephemeral_pg',
          status: 'succeeded',
          elapsed_ms: 55,
          tables: [
            {
              pg_schema: 'public',
              pg_table: 'invoices',
              relation_type: 'table',
              sqlite_table: 'wh_ephemeral_pg_invoices',
              sync_mode: 'incremental',
              status: 'succeeded',
              rows_synced: 12,
              total_rows: 12,
            },
          ],
        })
        await Promise.resolve()
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25))
      })

      expect(mounted.container.querySelector('[data-testid="sync-report-panel"]')).toBeNull()
      expect(mounted.container.textContent).not.toContain('Sync Report: ephemeral_pg')
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-X1: ExplorerView synchronously resets Person selection, Events/Persons/Groups cursors, personIdFilter, and URL personId on project switch', async () => {
    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Staging' }

    const p2Events: readonly EventRecord[] = [
      {
        ...SAMPLE_EVENTS_PAGE_1[0]!,
        uuid: 'ev-p2-001',
        project_id: 2,
        event: 'beta_event',
        distinct_id: 'beta_user',
        person_id: 201,
      },
    ]
    const p2Persons: readonly PersonRecord[] = [
      {
        ...SAMPLE_PERSONS[0]!,
        id: 201,
        project_id: 2,
        uuid: 'person-uuid-201',
        distinct_ids: ['beta_user'],
      },
    ]
    const p2Groups: readonly GroupRecord[] = [
      {
        ...SAMPLE_GROUPS[0]!,
        id: 207,
        project_id: 2,
        group_key: 'beta_org',
      },
    ]

    const listEvents = vi.fn(
      async (projectId: number, params?: { cursor?: string; person_id?: number }) => {
        if (projectId === 1) {
          if (params?.cursor === 'P1_EVENTS_CURSOR_PAGE2') {
            return { items: SAMPLE_EVENTS_PAGE_2, has_more: false }
          }
          return {
            items: SAMPLE_EVENTS_PAGE_1,
            has_more: true,
            next_cursor: 'P1_EVENTS_CURSOR_PAGE2',
          }
        }
        return { items: p2Events, has_more: false }
      },
    )
    const listPersons = vi.fn(async (projectId: number, params?: { cursor?: string }) => {
      if (projectId === 1) {
        if (params?.cursor === 'P1_PERSONS_CURSOR_PAGE2') {
          return { items: SAMPLE_PERSONS, has_more: false }
        }
        return {
          items: SAMPLE_PERSONS,
          has_more: true,
          next_cursor: 'P1_PERSONS_CURSOR_PAGE2',
        }
      }
      return { items: p2Persons, has_more: false }
    })
    const getPersonDetail = vi.fn(async (projectId: number, personId: number) => {
      if (projectId !== 1) {
        throw new ApiError({ status: 404, code: 'not_found', message: `Person ${personId} not found` })
      }
      return SAMPLE_PERSON_DETAIL
    })
    const listGroups = vi.fn(async (projectId: number, params?: { cursor?: string }) => {
      if (projectId === 1) {
        if (params?.cursor === 'P1_GROUPS_CURSOR_PAGE2') {
          return { items: SAMPLE_GROUPS, has_more: false }
        }
        return {
          items: SAMPLE_GROUPS,
          has_more: true,
          next_cursor: 'P1_GROUPS_CURSOR_PAGE2',
        }
      }
      return { items: p2Groups, has_more: false }
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listEvents,
      listPersons,
      getPersonDetail,
      listGroups,
    })

    // Part A: Paginate Events + set #explorer-person-id="42" on Project #1, then switch to Project #2
    const mountedEvents = await mountDashboard({ client, initialPath: '/explorer' })
    try {
      await waitFor(() => {
        expect(mountedEvents.container.textContent).toContain('checkout_completed')
      })

      const personIdInput = mountedEvents.container.querySelector<HTMLInputElement>('#explorer-person-id')!
      await setInputValue(personIdInput, '42')
      await waitFor(() => {
        expect(
          listEvents.mock.calls.some(([pid, p]) => pid === 1 && p?.person_id === 42),
        ).toBe(true)
        expect(mountedEvents.container.textContent).toContain('Page 1')
        expect(findButtonByText(mountedEvents.container, 'Next').disabled).toBe(false)
      })

      await clickElement(findButtonByText(mountedEvents.container, 'Next'))
      await waitFor(() => {
        expect(mountedEvents.container.textContent).toContain('Page 2')
      })

      await setSelectValue(
        mountedEvents.container.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )
      await waitFor(() => {
        expect(mountedEvents.container.textContent).toContain('beta_event')
        expect(mountedEvents.container.textContent).toContain('Page 1')
      })

      const p2PersonIdInput =
        mountedEvents.container.querySelector<HTMLInputElement>('#explorer-person-id')!
      expect(p2PersonIdInput.value).toBe('')
      expect(
        listEvents.mock.calls.some(([pid, p]) => pid === 2 && p?.cursor !== undefined),
      ).toBe(false)
      expect(
        listEvents.mock.calls.some(([pid, p]) => pid === 2 && p?.person_id === 42),
      ).toBe(false)
    } finally {
      await mountedEvents.unmount()
    }

    // Part B: Direct deep link /explorer?tab=persons&personId=42 loads on Project #1, paginate Persons to Page 2,
    // switch to Project #2 -> ZERO getPersonDetail(2, 42) and ZERO cross-project Persons cursor
    window.localStorage.clear()
    const mountedPersons = await mountDashboard({
      client,
      initialPath: '/explorer?tab=persons&personId=42',
    })
    try {
      await waitFor(() => {
        expect(mountedPersons.container.querySelector('[data-testid="person-detail-panel"]')).not.toBeNull()
        expect(getPersonDetail).toHaveBeenCalledWith(
          1,
          42,
          { recent_events_limit: 50 },
          expect.anything(),
        )
        expect(mountedPersons.container.textContent).toContain('Page 1')
        expect(findButtonByText(mountedPersons.container, 'Next').disabled).toBe(false)
      })

      await clickElement(findButtonByText(mountedPersons.container, 'Next'))
      await waitFor(() => {
        expect(mountedPersons.container.textContent).toContain('Page 2')
      })

      await setSelectValue(
        mountedPersons.container.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )
      await waitFor(() => {
        expect(mountedPersons.container.textContent).toContain('beta_user')
        expect(mountedPersons.container.textContent).toContain('Page 1')
      })

      expect(mountedPersons.container.querySelector('[data-testid="person-detail-panel"]')).toBeNull()
      expect(getPersonDetail.mock.calls.some(([pid]) => pid === 2)).toBe(false)
      expect(
        listPersons.mock.calls.some(([pid, p]) => pid === 2 && p?.cursor !== undefined),
      ).toBe(false)
    } finally {
      await mountedPersons.unmount()
    }

    // Part C: Paginate Groups to Page 2 on Project #1, switch to Project #2 -> ZERO cross-project Groups cursor
    window.localStorage.clear()
    const mountedGroups = await mountDashboard({ client, initialPath: '/explorer?tab=groups' })
    try {
      await waitFor(() => {
        expect(mountedGroups.container.textContent).toContain('acme_corp')
        expect(mountedGroups.container.textContent).toContain('Page 1')
        expect(findButtonByText(mountedGroups.container, 'Next').disabled).toBe(false)
      })

      await clickElement(findButtonByText(mountedGroups.container, 'Next'))
      await waitFor(() => {
        expect(mountedGroups.container.textContent).toContain('Page 2')
      })

      await setSelectValue(
        mountedGroups.container.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )
      await waitFor(() => {
        expect(mountedGroups.container.textContent).toContain('beta_org')
        expect(mountedGroups.container.textContent).toContain('Page 1')
      })

      expect(
        listGroups.mock.calls.some(([pid, p]) => pid === 2 && p?.cursor !== undefined),
      ).toBe(false)
    } finally {
      await mountedGroups.unmount()
    }
  })

  it('FIX-F1 (WarehouseSourceModal): Cancelling slow createWarehouseSource and opening Edit on keeper_pg preserves Edit modal and invalidates sources cache when create resolves', async () => {
    const keeperSource: WarehouseSourceView = {
      ...SAMPLE_WAREHOUSE_SOURCE,
      id: 20,
      name: 'keeper_pg',
    }
    let sources: WarehouseSourceView[] = [keeperSource]
    let resolveCreate: ((saved: WarehouseSourceView) => void) | null = null

    const listWarehouseSources = vi.fn(async () => ({ sources: [...sources] }))
    const createWarehouseSource = vi.fn(
      (_projectId: number, _input: unknown) =>
        new Promise<WarehouseSourceView>((resolve) => {
          resolveCreate = resolve
        }),
    )

    const client = createMockApiClient({
      getSqlSchema: vi.fn(async () => SAMPLE_SQL_SCHEMA),
      listWarehouseSources,
      listWarehouseTables: vi.fn(async () => ({ tables: [] })),
      createWarehouseSource,
    })

    const queryClient = createDashboardQueryClient()
    const mounted = await mountDashboard({
      client,
      initialPath: '/sql?tab=warehouse',
      queryClient,
    })
    try {
      await waitFor(() => {
        expect(mounted.container.querySelector('[data-testid="warehouse-source-keeper_pg"]')).not.toBeNull()
      })

      // Start a slow createWarehouseSource
      await clickElement(findButtonByText(mounted.container, '+ Add Postgres Source'))
      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-source-name')!,
        'slow_pg',
      )
      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-source-dsn')!,
        'postgres://ro:secret@db.slow.internal:5432/slow?sslmode=require',
      )
      await setInputValue(
        mounted.container.querySelector<HTMLInputElement>('#wh-table-0')!,
        'orders',
      )
      await submitForm(mounted.container.querySelector<HTMLFormElement>('[role="dialog"] form')!)
      await waitFor(() => {
        expect(createWarehouseSource).toHaveBeenCalledTimes(1)
        expect(resolveCreate).not.toBeNull()
      })

      // Click Cancel while create is in flight, then immediately click Edit on keeper_pg
      await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')).toBeNull()
      })

      const keeperCard = mounted.container.querySelector('[data-testid="warehouse-source-keeper_pg"]')!
      await clickElement(findButtonByText(keeperCard, 'Edit'))
      await waitFor(() => {
        expect(mounted.container.querySelector('[role="dialog"]')?.textContent).toContain(
          'Edit Warehouse Source: keeper_pg',
        )
      })

      const listCallsBeforeResolve = listWarehouseSources.mock.calls.length
      const createdSlowSource: WarehouseSourceView = {
        ...SAMPLE_WAREHOUSE_SOURCE,
        id: 21,
        name: 'slow_pg',
      }
      sources = [keeperSource, createdSlowSource]

      await act(async () => {
        resolveCreate!(createdSlowSource)
        await Promise.resolve()
      })
      await waitFor(() => {
        expect(listWarehouseSources.mock.calls.length).toBeGreaterThan(listCallsBeforeResolve)
        expect(mounted.container.querySelector('[data-testid="warehouse-source-slow_pg"]')).not.toBeNull()
      })

      // keeper_pg Edit modal MUST stay open and untouched
      const openDialog = mounted.container.querySelector('[role="dialog"]')
      expect(openDialog).not.toBeNull()
      expect(openDialog?.textContent).toContain('Edit Warehouse Source: keeper_pg')
      expect(queryClient.getQueryData(queryKeys.warehouseSources(1))).toEqual({
        sources: [keeperSource, createdSlowSource],
      })
    } finally {
      await mounted.unmount()
    }
  })

  it('FIX-SQL-ISOLATION (SqlView): Switching projects aborts in-flight query cleanly, strips ?sql= URL param, resets editor/schemaSearch/expandedTables, blocks late resolution, and preserves initial ?sql= deep link under StrictMode', async () => {
    const consoleErrorCalls: unknown[][] = []
    const origConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args)
      origConsoleError(...args)
    })

    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta SQL' }
    const p1Schema: SqlSchemaResponse = {
      project_id: 1,
      tables: [
        SAMPLE_SQL_SCHEMA.tables[0]!,
        {
          ...SAMPLE_SQL_SCHEMA.tables[1]!,
          name: 'wh_p1_orders',
          qualified_name: 'wh_p1_orders',
        },
      ],
    }
    const p2Schema: SqlSchemaResponse = {
      project_id: 2,
      tables: [
        SAMPLE_SQL_SCHEMA.tables[0]!,
        {
          ...SAMPLE_SQL_SCHEMA.tables[1]!,
          name: 'wh_p2_invoices',
          qualified_name: 'wh_p2_invoices',
        },
      ],
    }

    const p1WarehouseTable: SyncedWarehouseTableInfo = {
      ...SAMPLE_WAREHOUSE_TABLES[0]!,
      sqlite_table: 'wh_p1_orders',
      pg_table: 'orders',
    }

    let p1Signal: AbortSignal | undefined
    let resolveP1Sql: ((res: SqlQueryResponse) => void) | null = null

    const runSqlQuery = vi.fn(
      (_projectId: number, _input: unknown, opts?: { signal?: AbortSignal }) => {
        p1Signal = opts?.signal
        return new Promise<SqlQueryResponse>((resolve) => {
          resolveP1Sql = resolve
        })
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      getSqlSchema: vi.fn(async (pid: number) => (pid === 1 ? p1Schema : p2Schema)),
      listWarehouseSources: vi.fn(async (pid: number) => ({
        sources: pid === 1 ? [SAMPLE_WAREHOUSE_SOURCE] : [],
      })),
      listWarehouseTables: vi.fn(async (pid: number) => ({
        tables: pid === 1 ? [p1WarehouseTable] : [],
      })),
      runSqlQuery,
    })

    // Part A: Query Table on P1 -> schemaSearch + expand table + slow in-flight query -> switch P1 -> P2
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const history = createMemoryHistory({ initialEntries: ['/sql?tab=warehouse'] })
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <DashboardApp client={client} history={history} />
          </StrictMode>,
        )
      })

      await waitFor(() => {
        expect(host.textContent).toContain('wh_p1_orders')
      })

      // Click Query Table -> sets ?sql=SELECT * FROM wh_p1_orders LIMIT 100 in URL & editor
      await clickElement(findButtonByText(host, 'Query Table'))
      await waitFor(() => {
        const editor = host.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="SQL query editor"]',
        )
        expect(editor?.value).toBe('SELECT * FROM wh_p1_orders LIMIT 100')
        expect(history.location.href).toContain('wh_p1_orders')
      })

      // Expand events_v columns and type into schemaSearch
      await clickElement(
        host.querySelector<HTMLButtonElement>('button[aria-label="Toggle columns for events_v"]')!,
      )
      expect(
        host.querySelector<HTMLButtonElement>('button[aria-label="Toggle columns for events_v"]')!
          .textContent,
      ).toBe('▾')
      await setInputValue(
        host.querySelector<HTMLInputElement>(
          'input[aria-label="Filter schema tables and columns"]',
        )!,
        'wh_p1_orders',
      )

      // Start slow deferred SQL query on P1
      await clickElement(findButtonByText(host, 'Run Query'))
      await waitFor(() => {
        expect(resolveP1Sql).not.toBeNull()
        expect(p1Signal?.aborted).toBe(false)
        expect(findButtonByText(host, 'Cancel Query')).toBeTruthy()
      })

      // Switch #project-switcher P1 -> P2 while query is in flight
      await setSelectValue(host.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

      await waitFor(() => {
        expect(host.textContent).toContain('wh_p2_invoices')
        expect(history.location.search).not.toContain('sql=')
        expect(history.location.href).not.toContain('wh_p1_orders')
      })

      expect(p1Signal?.aborted).toBe(true)
      const p2Editor = host.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="SQL query editor"]',
      )!
      expect(p2Editor.value).not.toContain('wh_p1_orders')
      expect(p2Editor.value).toContain('FROM events_v')
      expect(
        host.querySelector<HTMLInputElement>(
          'input[aria-label="Filter schema tables and columns"]',
        )!.value,
      ).toBe('')
      expect(
        host.querySelector<HTMLButtonElement>('button[aria-label="Toggle columns for events_v"]')!
          .textContent,
      ).toBe('▸')
      expect(host.textContent).not.toContain('Query cancelled.')

      // Late resolution of P1 SQL query (even if transport ignored abort) MUST NOT pollute P2
      await act(async () => {
        resolveP1Sql!({
          columns: ['secret_col'],
          rows: [['P1_SQL_ROW_MUST_NOT_LEAK']],
          row_count: 1,
          truncated: false,
          elapsed_ms: 9,
        })
        await Promise.resolve()
      })
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20))
      })

      expect(host.textContent).not.toContain('P1_SQL_ROW_MUST_NOT_LEAK')
      expect(host.textContent).toContain('No results yet')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }

    // Part B: Direct deep-link /sql?sql=SELECT%201 loads into editor on initial mount under StrictMode
    window.localStorage.clear()
    const deepLinkHost = document.createElement('div')
    document.body.appendChild(deepLinkHost)
    const deepLinkRoot = createRoot(deepLinkHost)
    const deepLinkHistory = createMemoryHistory({ initialEntries: ['/sql?sql=SELECT%201'] })
    try {
      await act(async () => {
        deepLinkRoot.render(
          <StrictMode>
            <DashboardApp client={client} history={deepLinkHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        const editor = deepLinkHost.querySelector<HTMLTextAreaElement>(
          'textarea[aria-label="SQL query editor"]',
        )
        expect(editor?.value).toBe('SELECT 1')
      })
    } finally {
      await act(async () => {
        deepLinkRoot.unmount()
      })
      deepLinkHost.remove()
    }

    expect(consoleErrorCalls).toEqual([])
  })
})
