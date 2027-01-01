// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../src/api'
import { createDefaultDateRange } from '../../src/components'
import { initialSettings } from '../../src/features/overview/trend-query'
import {
  addToBoard,
  boardsForReport,
  newBoard,
  removeFromBoard,
} from '../../src/features/reports/report-library'
import type { ReportLibrary, SavedReport } from '../../src/features/reports/report-library'
import {
  clickElement,
  createMockApiClient,
  findButtonByText,
  mountDashboard,
  setInputValue,
  setSelectValue,
  submitForm,
  waitFor,
} from './test-utils'
import type { MountedDashboard } from './test-utils'

const range = createDefaultDateRange('-14d')
const filter = {
  id: 'flt-1',
  type: 'event',
  key: 'country',
  value: 'Canada',
  operator: 'exact',
} as const
const insight: SavedReport = {
  id: 'a',
  title: 'Sales',
  updatedAt: '2026-10-01',
  kind: 'insights',
  settings: {
    ...initialSettings(),
    dateRange: range,
    metrics: [
      { id: 'sales', event: 'purchase', math: 'sum', mathProperty: 'amount', groupIndex: '0' },
    ],
  },
}
const funnel: SavedReport = {
  id: 'b',
  title: 'Activation',
  updatedAt: '2026-10-01',
  kind: 'funnel',
  settings: {
    dateRange: range,
    steps: [
      { event: 'signup', name: 'Register', filters: [] },
      { event: 'purchase', name: 'Buy', filters: [filter] },
    ],
    orderType: 'ordered',
    windowSeconds: '3900',
    breakdown: '',
    breakdownType: 'event',
    filters: [],
    groupAggregation: '2',
  },
}
const retention: SavedReport = {
  id: 'c',
  title: 'Returns',
  updatedAt: '2026-10-01',
  kind: 'retention',
  settings: {
    dateRange: range,
    targetEvent: 'signup',
    returningEvent: 'purchase',
    period: 'week',
    periodsCount: '6',
    retentionType: 'recurring',
    windowType: 'rolling',
    filters: [filter],
  },
}
const library: ReportLibrary = {
  boards: [
    {
      id: 'onboarding',
      name: 'Onboarding',
      color: 'teal',
      items: [{ reportId: 'a' }, { reportId: 'b' }, { reportId: 'c' }],
    },
  ],
  reports: [insight, funnel, retention],
}

describe('Boards and saved reports', () => {
  let mounted: MountedDashboard | undefined
  afterEach(async () => {
    await mounted?.unmount()
    mounted = undefined
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('starts on Home, creates a board, and saves a new insight in that board', async () => {
    const client = createMockApiClient()
    mounted = await mountDashboard({ client })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Home'))
    expect(host.querySelector('header [aria-label="New Report"]')).not.toBeNull()
    expect(
      host.querySelector(
        'nav a[href="/funnels"], nav a[href="/overview"], nav a[href="/retention"]',
      ),
    ).toBeNull()
    await waitFor(() => expect(host.textContent).toContain('Create your first board'))
    await clickElement(findButtonByText(host.querySelector('main')!, 'Create board'))
    await setInputValue(host.querySelector('#board-name')!, 'Growth')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Growth'))
    expect(host.querySelector('nav a[title="Growth"]')).not.toBeNull()
    await clickElement(host.querySelector('main a[href^="/overview?"]')!)
    await waitFor(() => expect(host.querySelector('#trend-event')).not.toBeNull())
    await setInputValue(host.querySelector('#trend-event')!, 'signup')
    await clickElement(findButtonByText(host, 'Save report'))
    expect(
      host.querySelector<HTMLInputElement>('[role="dialog"] input[type="checkbox"]')?.checked,
    ).toBe(true)
    await setInputValue(host.querySelector('#report-name')!, 'Total registrations')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() =>
      expect(host.querySelector('article[aria-label="Total registrations"]')).not.toBeNull(),
    )
    const saved = await client.getReportLibrary(1)
    expect(saved.boards[0]?.items).toEqual([{ reportId: saved.reports[0]?.id }])
    expect(saved.reports[0]).toMatchObject({
      kind: 'insights',
      settings: { metrics: [{ event: 'signup', math: 'total' }] },
    })
    expect(await client.getReportLibrary(2)).toEqual({ boards: [], reports: [] })
    expect(localStorage.getItem('ratata:report-library:1')).toBeNull()
    expect(localStorage.getItem('ratata:saved-trends:1')).toBeNull()
    expect(client.changeReportLibrary).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({
        action: 'save_report',
        boardIds: [saved.boards[0]!.id],
      }),
    )
    await mounted.unmount()
    localStorage.clear()
    mounted = await mountDashboard({ client, initialPath: '/boards/' + saved.boards[0]!.id })
    await waitFor(() =>
      expect(
        mounted?.container.querySelector('article[aria-label="Total registrations"]'),
      ).not.toBeNull(),
    )
  })

  it('offers all report types from one menu and starts fresh on repeated Insights drafts', async () => {
    mounted = await mountDashboard({ initialPath: '/overview?event=signup&project=1' })
    const host = mounted.container
    const metric = () => host.querySelector<HTMLInputElement>('#trend-event')
    await waitFor(() => expect(metric()?.value).toBe('signup'))
    for (const next of ['purchase', 'login']) {
      await clickElement(host.querySelector('header [aria-label="New Report"]')!)
      const menu = document.querySelector('[aria-label="Choose a report type"]')!
      expect(
        Array.from(menu.querySelectorAll('a'), (link) => link.getAttribute('aria-label')),
      ).toEqual(['Insights', 'Funnel', 'Retention'])
      await clickElement(menu.querySelector('a[aria-label="Insights"]')!)
      await waitFor(() => expect(metric()?.value).toBe(''))
      await setInputValue(metric()!, next)
      expect(metric()?.value).toBe(next)
    }
  })

  it('queries all three report types with the saved settings and refreshes relative dates', async () => {
    const client = createMockApiClient()
    await client.changeReportLibrary(1, { action: 'import', library })
    mounted = await mountDashboard({ client, initialPath: '/boards/onboarding' })
    const host = mounted.container
    await waitFor(() => expect(host.querySelectorAll('article')).toHaveLength(3))
    await waitFor(() => expect(host.textContent).toContain('converted'))
    expect(client.postTrends).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        event: 'purchase',
        math: 'sum',
        math_property: 'amount',
        from: range.from,
      }),
      expect.anything(),
    )
    expect(client.queryFunnel).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        window_seconds: 3900,
        aggregation_group_type_index: 2,
        steps: [
          { event: 'signup', name: 'Register' },
          {
            event: 'purchase',
            name: 'Buy',
            filters: [{ type: 'event', key: 'country', value: 'Canada', operator: 'exact' }],
          },
        ],
      }),
      expect.anything(),
    )
    expect(client.queryRetention).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        target_event: 'signup',
        returning_event: 'purchase',
        period: 'week',
        periods_count: 6,
        retention_type: 'recurring',
        window_type: 'rolling',
        filters: [{ type: 'event', key: 'country', value: 'Canada', operator: 'exact' }],
      }),
      expect.anything(),
    )
    expect(host.querySelector('article[aria-label="Sales"]')?.textContent).toContain('1,560')
    expect(client.getOverview).not.toHaveBeenCalled()
  })

  it('applies a board date range without changing reports and isolates a failed card', async () => {
    const lastWeek = createDefaultDateRange('-7d')
    const client = createMockApiClient({
      queryFunnel: vi.fn(async () => {
        throw new Error('Funnel timeout')
      }),
    })
    await client.changeReportLibrary(1, {
      action: 'import',
      library: {
        ...library,
        boards: [{ ...library.boards[0]!, dateRange: lastWeek }],
      },
    })
    mounted = await mountDashboard({ client, initialPath: '/boards/onboarding' })
    const host = mounted.container
    await waitFor(() => {
      expect(
        host.querySelector('article[aria-label="Activation"] [role="alert"]')?.textContent,
      ).toContain('Funnel timeout')
      expect(host.querySelector('article[aria-label="Sales"]')?.textContent).toContain('1,560')
      expect(host.querySelector('article[aria-label="Returns"]')?.textContent).toContain(
        'Day 1 retention',
      )
    })
    for (const query of [client.postTrends, client.queryFunnel, client.queryRetention]) {
      expect(query).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ from: lastWeek.from }),
        expect.anything(),
      )
    }
    expect(
      (await client.getReportLibrary(1)).reports.map((item) => item.settings.dateRange),
    ).toEqual([range, range, range])
  })

  it('keeps unsaved input on server failure and retries without using local storage', async () => {
    const client = createMockApiClient()
    await client.changeReportLibrary(1, { action: 'import', library })
    vi.mocked(client.changeReportLibrary).mockRejectedValueOnce(new Error('Server unavailable'))
    mounted = await mountDashboard({ client, initialPath: '/boards' })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Boards'))
    await clickElement(findButtonByText(host.querySelector('main')!, 'New board'))
    await setInputValue(host.querySelector('#board-name')!, 'Growth')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() =>
      expect(host.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
        'Server unavailable',
      ),
    )
    expect(host.querySelector<HTMLInputElement>('#board-name')?.value).toBe('Growth')
    expect(await client.getReportLibrary(1)).toEqual(library)
    const write = vi.spyOn(Storage.prototype, 'setItem')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Growth'))
    expect((await client.getReportLibrary(1)).boards).toHaveLength(2)
    expect(write).not.toHaveBeenCalledWith('ratata:report-library:1', expect.anything())
  })

  it('retries a failed read without mistaking an unavailable library for a missing board', async () => {
    const client = createMockApiClient()
    await client.changeReportLibrary(1, { action: 'import', library })
    vi.mocked(client.getReportLibrary).mockRejectedValueOnce(
      new ApiError({
        status: 403,
        code: 'forbidden',
        message: 'Library unavailable',
      }),
    )
    mounted = await mountDashboard({ client, initialPath: '/boards/onboarding' })
    const host = mounted.container
    await waitFor(() => expect(host.textContent).toContain('Could not load boards and reports'))
    expect(host.textContent).not.toContain('Board not found')
    await clickElement(findButtonByText(host, 'Retry'))
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Onboarding'))
    expect(host.querySelectorAll('article')).toHaveLength(3)
  })

  it('does not claim a saved report or inline board until the server confirms both', async () => {
    const client = createMockApiClient()
    vi.mocked(client.changeReportLibrary).mockRejectedValueOnce(new Error('Database unavailable'))
    mounted = await mountDashboard({ client, initialPath: '/overview?create=true' })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('#trend-event')).not.toBeNull())
    await setInputValue(host.querySelector('#trend-event')!, 'signup')
    await clickElement(findButtonByText(host, 'Save report'))
    const dialog = host.querySelector('[role="dialog"]')!
    await setInputValue(dialog.querySelector('#report-name')!, 'New customers')
    await clickElement(findButtonByText(dialog, 'New board'))
    await setInputValue(dialog.querySelector('[aria-label="New board name"]')!, 'Acquisition')
    await submitForm(dialog.querySelector('form')!)
    await waitFor(() => expect(dialog.textContent).toContain('Database unavailable'))
    expect(dialog.querySelector<HTMLInputElement>('#report-name')?.value).toBe('New customers')
    expect(dialog.querySelector<HTMLInputElement>('[aria-label="New board name"]')?.value).toBe(
      'Acquisition',
    )
    expect(await client.getReportLibrary(1)).toEqual({ boards: [], reports: [] })
    expect(localStorage.getItem('ratata:report-library:1')).toBeNull()
    await submitForm(dialog.querySelector('form')!)
    await waitFor(() =>
      expect(host.querySelector('article[aria-label="New customers"]')).not.toBeNull(),
    )
    const saved = await client.getReportLibrary(1)
    expect(saved.boards[0]?.name).toBe('Acquisition')
    expect(saved.boards[0]?.items[0]?.reportId).toBe(saved.reports[0]?.id)
  })

  it('reopens a funnel with custom seconds and filters and updates every board using it', async () => {
    const second = addToBoard(newBoard('Revenue', 'orange'), ['b'])
    const client = createMockApiClient()
    await client.changeReportLibrary(1, {
      action: 'import',
      library: { ...library, boards: [second, ...library.boards] },
    })
    mounted = await mountDashboard({ client, initialPath: '/funnels?report=b&board=onboarding' })
    const host = mounted.container
    await waitFor(() => expect(host.textContent).toContain('Step conversion'))
    expect(host.querySelector<HTMLInputElement>('#funnel-window-seconds')?.value).toBe('3900')
    expect(
      host.querySelector<HTMLInputElement>('[aria-label="Step 2 filter 1 value"]')?.value,
    ).toBe('Canada')
    await setInputValue(host.querySelector('#funnel-window-seconds')!, '4100')
    expect(host.textContent).not.toContain('Step conversion')
    await submitForm(host.querySelector('main form')!)
    await waitFor(() => expect(host.textContent).toContain('Step conversion'))
    await clickElement(findButtonByText(host, 'Save changes'))
    expect(host.querySelectorAll('[role="dialog"] input:checked')).toHaveLength(2)
    await setInputValue(host.querySelector('#report-name')!, 'Activated')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Onboarding'))
    const saved = await client.getReportLibrary(1)
    expect(saved.reports).toHaveLength(3)
    expect(saved.reports[0]).toMatchObject({
      id: 'b',
      title: 'Activated',
      settings: { windowSeconds: '4100' },
    })
    expect(boardsForReport(saved, 'b')).toHaveLength(2)
  })

  it('can save a retention analysis into a new board from the save dialog', async () => {
    const client = createMockApiClient()
    mounted = await mountDashboard({ client, initialPath: '/retention?create=true' })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('#ret-target-event')).not.toBeNull())
    await setInputValue(host.querySelector('#ret-target-event')!, 'signup')
    await setInputValue(host.querySelector('#ret-return-event')!, 'login')
    await setSelectValue(host.querySelector('#ret-period')!, 'week')
    await submitForm(host.querySelector('main form')!)
    await waitFor(() => expect(host.textContent).toContain('Retention Curve'))
    await clickElement(findButtonByText(host, 'Save report'))
    const dialog = host.querySelector('[role="dialog"]')!
    await clickElement(findButtonByText(dialog, 'New board'))
    await setInputValue(dialog.querySelector('[aria-label="New board name"]')!, 'Engagement')
    await submitForm(dialog.querySelector('form')!)
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Engagement'))
    expect((await client.getReportLibrary(1)).reports[0]).toMatchObject({
      kind: 'retention',
      settings: { targetEvent: 'signup', returningEvent: 'login', period: 'week' },
    })
  })

  it('adds and removes cards without modifying the saved board', () => {
    const board = library.boards[0]!
    expect(addToBoard(board, ['a']).items).toHaveLength(3)
    const unpinned = removeFromBoard(board, 'b')
    expect(unpinned.items).toHaveLength(2)
    expect(addToBoard(unpinned, ['b']).items.at(-1)?.reportId).toBe('b')
    expect(board.items[1]?.reportId).toBe('b')
  })

  it('migrates only the active project, preserves links and keeps local data until success', async () => {
    const client = createMockApiClient()
    const old = JSON.stringify([
      {
        ...insight.settings,
        title: 'Deleted before migration',
        id: 'trend-1',
        updatedAt: '2026-10-01',
      },
    ])
    localStorage.setItem('ratata:saved-trends:1', old)
    localStorage.setItem('ratata:report-library:1', JSON.stringify(library))
    localStorage.setItem('ratata:saved-trends:2', old)
    vi.mocked(client.changeReportLibrary).mockRejectedValueOnce(new Error('Import unavailable'))
    mounted = await mountDashboard({ client, initialPath: '/boards/onboarding' })
    const host = mounted.container
    await waitFor(() => expect(host.textContent).toContain('Could not import browser reports'))
    expect(localStorage.getItem('ratata:report-library:1')).toBe(JSON.stringify(library))
    expect(localStorage.getItem('ratata:saved-trends:1')).toBe(old)
    await clickElement(findButtonByText(host, 'Retry'))
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Onboarding'))
    expect(await client.getReportLibrary(1)).toEqual(library)
    expect(localStorage.getItem('ratata:report-library:1')).toBeNull()
    expect(localStorage.getItem('ratata:saved-trends:1')).toBeNull()
    expect(localStorage.getItem('ratata:saved-trends:2')).toBe(old)
    expect(client.changeReportLibrary).toHaveBeenCalledTimes(2)
  })

  it('can read and save when the browser blocks report storage', async () => {
    const client = createMockApiClient()
    const read = Storage.prototype.getItem
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (key.startsWith('ratata:report-library') || key.startsWith('ratata:saved-trends'))
        throw new Error('Storage blocked')
      return read.call(this, key)
    })
    mounted = await mountDashboard({ client, initialPath: '/boards' })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Boards'))
    await clickElement(findButtonByText(host.querySelector('main')!, 'New board'))
    await setInputValue(host.querySelector('#board-name')!, 'Cloud')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() => expect(host.querySelector('main h1')?.textContent).toBe('Cloud'))
    expect((await client.getReportLibrary(1)).boards[0]?.name).toBe('Cloud')
  })
})
