// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RatataApiClient, TrendsPostRequest, TrendsResponse } from '../../src/api'
import { createDefaultDateRange, dateRangeToQueryParams } from '../../src/components'
import { loadReportLibrary } from '../../src/features/reports/legacy-library'
import { initialSettings, trendRequests } from '../../src/features/overview/trend-query'
import {
  DEFAULT_OVERVIEW,
  DEFAULT_PROJECT,
  DEFAULT_TRENDS,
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

const response = (request: TrendsPostRequest): TrendsResponse => ({
  event: request.event ?? null,
  math: request.math ?? 'total',
  interval: request.interval ?? 'day',
  labels: DEFAULT_TRENDS.labels,
  series: [{ data: [10, 20, 30], total: 60 }],
})

describe('Insights workflow', () => {
  let mounted: MountedDashboard | undefined

  afterEach(async () => {
    await mounted?.unmount()
    mounted = undefined
    globalThis.localStorage.clear()
    vi.restoreAllMocks()
  })

  const open = async (client: RatataApiClient, initialPath = '/overview') => {
    mounted = await mountDashboard({ client, initialPath })
    const host = mounted.container
    await waitFor(() => expect(host.querySelector('#trend-event')).not.toBeNull())
    return host
  }

  it('uses the existing daily counts initially and charts a top event with no submit or setup', async () => {
    const postTrends = vi.fn(async (_id: number, query: TrendsPostRequest) => response(query))
    mounted = await mountDashboard({
      client: createMockApiClient({ postTrends }),
      initialPath: '/',
    })
    const host = mounted.container
    await waitFor(() =>
      expect(host.querySelector('section[aria-label="Active users"] dl')).not.toBeNull(),
    )
    expect(host.querySelector('h1')?.textContent).toBe('Home')
    expect(host.querySelector('#trend-event')).toBeNull()
    expect(postTrends).not.toHaveBeenCalled()
    const summary = host.querySelector('section[aria-label="Active users"] dl')!
    expect(summary.textContent).toContain('Latest1,200')
    expect(summary.textContent).toContain('Average1,130')
    expect(summary.textContent).not.toContain('Total')
    await clickElement(findButtonByText(host, 'checkout_completed'))
    await waitFor(() => expect(host.textContent).toContain('checkout_completed · Total events'))
    expect(postTrends).toHaveBeenCalledTimes(1)
    expect(postTrends.mock.calls[0]?.[1]).toMatchObject({
      event: 'checkout_completed',
      math: 'total',
    })
    expect(host.querySelector('section[aria-label="Trends Explorer"] dl')?.textContent).toContain(
      'Total60',
    )
    await clickElement(host.querySelector('[aria-label="Data table"]')!)
    expect(host.textContent).toContain('Period (UTC)')
    expect(host.textContent).toContain(DEFAULT_TRENDS.labels[0])
    expect(postTrends).toHaveBeenCalledTimes(1)
  })

  it('opens the picker on new Insights reports and lets the user find an event outside the top 50', async () => {
    const runSqlQuery = vi.fn(async () => ({
      columns: ['name'],
      rows: [['$pageview'], ['trial_renewal']],
      truncated: false,
      elapsed_ms: 2,
      row_count: 2,
    }))
    const client = createMockApiClient({ runSqlQuery })
    const host = await open(client, '/overview?create=true')
    await waitFor(() =>
      expect(host.querySelector('[role="listbox"]')?.textContent).toContain('trial_renewal'),
    )
    const input = host.querySelector<HTMLInputElement>('#trend-event')!
    expect(document.activeElement).toBe(input)
    expect(runSqlQuery).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ limit: 1000 }),
      expect.anything(),
    )
    expect(host.querySelectorAll('[role="option"][title="$pageview"]')).toHaveLength(1)
    await setInputValue(input, 'renew')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(input.value).toBe('trial_renewal')
    await waitFor(() =>
      expect(client.postTrends).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ event: 'trial_renewal', math: 'total' }),
        expect.anything(),
      ),
    )
  })

  it('reuses matching series while comparing events and editing one metric at a time', async () => {
    const postTrends = vi.fn(async (_id: number, query: TrendsPostRequest) => response(query))
    const host = await open(createMockApiClient({ postTrends }))
    await clickElement(findButtonByText(host, 'checkout_completed'))
    await waitFor(() => expect(host.textContent).toContain('checkout_completed · Total events'))
    await clickElement(findButtonByText(host, 'Add metric'))
    const second = host.querySelector<HTMLInputElement>('#trend-event-B')!
    expect(document.activeElement).toBe(second)
    await setInputValue(second, 'signup')
    await waitFor(() => expect(host.textContent).toContain('B · signup · Total events'))
    expect(postTrends.mock.calls.map(([, query]) => query.event)).toEqual([
      'checkout_completed',
      'signup',
    ])
    await setInputValue(second, 'checkout_completed')
    await waitFor(() => expect(host.textContent).toContain('B · checkout_completed · Total events'))
    expect(postTrends).toHaveBeenCalledTimes(2)
    await clickElement(host.querySelector('[aria-label="Remove metric A"]')!)
    await waitFor(() => expect(host.textContent).not.toContain('B · checkout_completed'))
    expect(host.querySelector<HTMLInputElement>('#trend-event')?.value).toBe('checkout_completed')
    expect(postTrends).toHaveBeenCalledTimes(2)
  })

  it('suggests numeric properties and actual filter values for the event selected in Explorer', async () => {
    const listEvents = vi.fn(async () => ({
      items: [
        {
          uuid: 'e-1',
          project_id: 1,
          event: 'purchase',
          distinct_id: 'user',
          timestamp: '2026-01-01T00:00:00Z',
          ts_ms: 1,
          seq: 1,
          groups: {},
          properties: { amount: '12.50', items: 2, plan: 'premium', paid: true },
        },
      ],
      has_more: false,
    }))
    const host = await open(
      createMockApiClient({ listEvents }),
      '/overview?event=purchase&project=1',
    )
    expect(host.querySelector<HTMLInputElement>('#trend-event')?.value).toBe('purchase')
    expect(listEvents).not.toHaveBeenCalled()
    await setSelectValue(host.querySelector('#trend-math')!, 'avg')
    const suggestions = (input: string) =>
      Array.from(
        host.querySelector<HTMLInputElement>(input)?.list?.options ?? [],
        (option) => option.value,
      )
    await waitFor(() => expect(suggestions('#trend-math-prop')).toEqual(['amount', 'items']))
    expect(listEvents).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ event: 'purchase', limit: 30 }),
      expect.anything(),
    )
    await clickElement(findButtonByText(host, 'Filter'))
    await setInputValue(host.querySelector('[aria-label="Filter 1 property"]')!, 'plan')
    expect(suggestions('[aria-label="Filter 1 value"]')).toEqual(['premium'])
    await setSelectValue(host.querySelector('[aria-label="Filter 1 scope"]')!, 'person')
    expect(suggestions('[aria-label="Filter 1 value"]')).toEqual([])
    expect(listEvents).toHaveBeenCalledTimes(1)
  })

  it('waits for a numeric property and a complete filter, then applies the breakdown automatically', async () => {
    const client = createMockApiClient()
    const host = await open(client)
    await setSelectValue(host.querySelector('#trend-math')!, 'sum')
    expect(host.textContent).toContain('Choose a numeric property')
    await clickElement(findButtonByText(host, 'Filter'))
    await setInputValue(host.querySelector('#trend-math-prop')!, 'amount')
    await setInputValue(host.querySelector('[aria-label="Filter 1 property"]')!, 'plan')
    expect(host.textContent).toContain('Enter a value')
    expect(client.postTrends).not.toHaveBeenCalled()
    await clickElement(findButtonByText(host, 'Breakdown'))
    await setInputValue(host.querySelector('#trend-breakdown')!, 'country')
    await setInputValue(host.querySelector('[aria-label="Filter 1 value"]')!, 'pro')
    await waitFor(() =>
      expect(client.postTrends).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          math: 'sum',
          math_property: 'amount',
          breakdown: 'country',
          breakdown_type: 'event',
          filters: [{ type: 'event', key: 'plan', operator: 'exact', value: 'pro' }],
        }),
        expect.anything(),
      ),
    )
    expect(client.postTrends).toHaveBeenCalledTimes(1)
  })

  it('keeps only the current query on screen if a previous request resolves late', async () => {
    let resolveSlow: (value: TrendsResponse) => void = () => {}
    const slow = new Promise<TrendsResponse>((resolve) => {
      resolveSlow = resolve
    })
    const postTrends = vi.fn(async (_id: number, request: TrendsPostRequest) =>
      request.event === 'slow' ? slow : response(request),
    )
    const host = await open(createMockApiClient({ postTrends }))
    const input = host.querySelector<HTMLInputElement>('#trend-event')!
    await setInputValue(input, 'slow')
    await submitForm(input.closest('form')!)
    await waitFor(() => expect(postTrends).toHaveBeenCalledTimes(1))
    await setInputValue(input, 'new_event')
    await waitFor(() => expect(host.textContent).toContain('new_event · Unique users'))
    await act(async () => resolveSlow(DEFAULT_TRENDS))
    expect(host.textContent).toContain('new_event · Unique users')
    expect(host.textContent).not.toContain('starter')
  })

  it('saves filters and presentation, reopens the report from Home and isolates projects', async () => {
    const client = createMockApiClient({
      listProjects: async () => ({
        projects: [DEFAULT_PROJECT, { ...DEFAULT_PROJECT, id: 2, name: 'Other' }],
      }),
    })
    const host = await open(client)
    await setInputValue(host.querySelector('#trend-event')!, 'purchase')
    await setSelectValue(host.querySelector('[aria-label="Time interval"]')!, 'week')
    await clickElement(host.querySelector('[aria-label="Bar chart"]')!)
    await clickElement(findButtonByText(host, 'Filter'))
    await setInputValue(host.querySelector('[aria-label="Filter 1 property"]')!, 'amount')
    await setInputValue(host.querySelector('[aria-label="Filter 1 value"]')!, '5')
    await clickElement(findButtonByText(host, 'Save report'))
    await setInputValue(host.querySelector('#report-name')!, 'Weekly purchases')
    await submitForm(host.querySelector('[role="dialog"] form')!)
    await waitFor(() => expect(host.querySelector('h1[title="Weekly purchases"]')).not.toBeNull())
    expect((await client.getReportLibrary(1)).reports[0]).toMatchObject({
      title: 'Weekly purchases',
      kind: 'insights',
      settings: {
        chartMode: 'bar',
        interval: 'week',
        dateRange: { preset: '-30d' },
        filters: [{ key: 'amount', value: '5' }],
      },
    })
    await clickElement(host.querySelector('nav a[href="/"]')!)
    await waitFor(() =>
      expect(host.querySelector('main a[title="Weekly purchases"]')).not.toBeNull(),
    )
    await clickElement(host.querySelector('main a[title="Weekly purchases"]')!)
    await waitFor(() =>
      expect(host.querySelector<HTMLInputElement>('#trend-event')?.value).toBe('purchase'),
    )
    expect(host.querySelector('[aria-label="Bar chart"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(host.querySelector<HTMLInputElement>('[aria-label="Filter 1 value"]')?.value).toBe('5')
    await setSelectValue(host.querySelector('#project-switcher')!, '2')
    await waitFor(() =>
      expect(host.querySelector<HTMLInputElement>('#trend-event')?.value).toBe(''),
    )
    expect(host.textContent).not.toContain('Weekly purchases')
    expect((await client.getReportLibrary(2)).reports).toHaveLength(0)
  })

  it('reads legacy saved trends and regenerates relative dates when opening a chart', async () => {
    const original = { ...createDefaultDateRange('-7d'), from: '2020-01-01' }
    const legacy = {
      id: 'trend-99',
      title: 'Trial starts',
      updatedAt: '2026-01-01',
      metrics: [
        {
          id: 'metric-A',
          letter: 'A',
          event: 'trial',
          math: 'total',
          mathProperty: '',
          groupIndex: '0',
        },
      ],
      interval: 'month',
      cumulative: true,
      breakdown: '',
      breakdownType: 'event',
      chartMode: 'line',
    }
    localStorage.setItem('ratata:saved-trends:1', JSON.stringify([legacy]))
    const client = createMockApiClient()
    const migrated = await loadReportLibrary(client, 1, new AbortController().signal)
    const report = migrated.reports[0]!
    expect(localStorage.getItem('ratata:saved-trends:1')).toBeNull()
    if (report.kind !== 'insights') throw Error('Expected a migrated insight')
    const saved = report.settings
    expect(initialSettings(saved)).toMatchObject({
      filters: [],
      interval: 'month',
      chartMode: 'line',
    })
    const current = initialSettings({ ...saved, dateRange: original })
    expect(trendRequests(current)[0]).toMatchObject({
      event: 'trial',
      from: createDefaultDateRange('-7d').from,
    })
    expect(Date.parse(current.dateRange.customEndDate) - Date.parse(current.dateRange.from)).toBe(
      6 * 86_400_000,
    )
    const today = createDefaultDateRange('-1d')
    expect(dateRangeToQueryParams(today)).toEqual({ from: today.customEndDate })
  })

  it('shows onboarding instead of inventing activity for an empty range', async () => {
    const host = await open(
      createMockApiClient({
        getOverview: async () => ({
          ...DEFAULT_OVERVIEW,
          total_events: 0,
          dau_series: [],
          top_events: [],
        }),
      }),
    )
    expect(host.textContent).toContain('No events in this period')
    expect(host.querySelector('a[href="/settings"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="Time series chart"]')).toBeNull()
  })
})
