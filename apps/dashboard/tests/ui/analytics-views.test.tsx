// @vitest-environment jsdom
import { StrictMode, act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from '@tanstack/react-router'
import { ApiError } from '../../src/api'
import type {
  AcquisitionResponse,
  CohortRecord,
  ContinuousExperimentResultsResponse,
  ConversionExperimentResultsResponse,
  Experiment,
  ExperimentResultsQueryParams,
  ExperimentsListResponse,
  FeatureFlag,
  FunnelResponse,
  OverviewResponse,
  ProjectRecord,
  RetentionResponse,
} from '../../src/api'
import {
  CursorPaginationBar,
  VirtualDataTable,
  createV9ColumnHelper,
} from '../../src/components'
import { DashboardApp } from '../../src/components/dashboard-app'
import {
  createCursorStack,
  cursorStackPopPrev,
  cursorStackPushNext,
  cursorStackReset,
} from '../../src/lib'
import { createDashboardQueryClient, queryKeys } from '../../src/state'
import {
  DEFAULT_ACQUISITION,
  DEFAULT_COHORTS,
  DEFAULT_EXPERIMENT_RESULTS,
  DEFAULT_EXPERIMENTS,
  DEFAULT_FLAGS,
  DEFAULT_HEALTH_SNAPSHOT,
  DEFAULT_OVERVIEW,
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
import type { MountedDashboard } from './test-utils'

describe('Analytics Views 1-6 & Virtual Table UI', () => {
  let mounted: MountedDashboard | null = null

  beforeEach(() => {
    globalThis.localStorage.clear()
  })

  afterEach(async () => {
    if (mounted !== null) {
      await mounted.unmount()
      mounted = null
    }
    vi.restoreAllMocks()
  })

  it('View 1 (Overview): displays KPIs, stickiness, Health summary banner, Top Events V9 table, and submits Trends query', async () => {
    const postTrends = vi.fn(async () => ({
      event: 'checkout_completed',
      interval: 'day' as const,
      math: 'sum' as const,
      labels: ['2026-05-28', '2026-05-29', '2026-05-30'],
      series: [{ breakdown_value: 'enterprise', data: [100, 200, 300], total: 600 }],
    }))
    const client = createMockApiClient({ postTrends })

    mounted = await mountDashboard({ client, initialPath: '/overview' })

    await waitFor(() => {
      const text = mounted!.container.textContent ?? ''
      expect(text).toContain('1.2K') // DAU
      expect(text).toContain('30.0%') // DAU/MAU stickiness = 1200/4000
      expect(text).toContain('125.0K') // Total Events
      expect(text).toContain('Server healthy')
      expect(text).toContain('$4.10/mo')
      expect(text).toContain('$pageview')
      expect(text).toContain('checkout_completed')
    })

    // Configure Trends Explorer with sum + math_property + breakdown
    const eventInput = mounted.container.querySelector('#trend-event') as HTMLInputElement
    const mathSelect = mounted.container.querySelector('#trend-math') as HTMLSelectElement
    await clickElement(findButtonByText(mounted.container, 'Breakdown'))
    const breakdownInput = mounted.container.querySelector('#trend-breakdown') as HTMLInputElement

    await setInputValue(eventInput, 'checkout_completed')
    await setSelectValue(mathSelect, 'sum')

    await waitFor(() => {
      expect(mounted!.container.querySelector('#trend-math-prop')).not.toBeNull()
    })
    const mathPropInput = mounted.container.querySelector('#trend-math-prop') as HTMLInputElement
    await setInputValue(mathPropInput, 'amount_usd')
    await setInputValue(breakdownInput, 'plan')

    const trendsForm = eventInput.closest('form') as HTMLFormElement
    await submitForm(trendsForm)

    await waitFor(() => {
      expect(postTrends).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          event: 'checkout_completed',
          math: 'sum',
          math_property: 'amount_usd',
          breakdown: 'plan',
          breakdown_type: 'event',
        }),
        expect.objectContaining({ signal: expect.anything() }),
      )
      expect(mounted!.container.textContent).toContain('enterprise')
    })
  })

  it('View 2 (Acquisition): switches attribution tabs and sorts rows using TanStack Table V9', async () => {
    const client = createMockApiClient()
    mounted = await mountDashboard({ client, initialPath: '/acquisition' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('github')
      expect(mounted!.container.textContent).toContain('newsletter')
    })

    // Initial sort is Events desc -> first row is github (2400)
    const getFirstTableValue = (): string => {
      const firstCell = mounted!.container.querySelector('tbody tr td')
      return firstCell?.textContent?.trim() ?? ''
    }
    expect(getFirstTableValue()).toBe('github')

    // Click Events header button to toggle to ascending -> hackernews (800) becomes first
    const eventsSortBtn = findButtonByText(mounted.container.querySelector('thead')!, 'Events')
    await clickElement(eventsSortBtn)
    expect(getFirstTableValue()).toBe('hackernews')

    // Switch tab to Referrers
    const referrersTab = findButtonByText(mounted.container, 'Referrers')
    await clickElement(referrersTab)

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('news.ycombinator.com')
    })
  })

  it('View 3 (Funnels): adds/reorders steps via TanStack Form, submits queryFunnel, renders drop-off, timing & breakdowns', async () => {
    const queryFunnel = vi.fn(async () => ({
      order_type: 'ordered' as const,
      window_seconds: 604_800,
      steps: [
        {
          step_index: 0,
          event: 'signup',
          name: 'Signed Up',
          count: 1000,
          conversion_rate_from_start: 1,
          conversion_rate_from_previous: 1,
        },
        {
          step_index: 1,
          event: '$pageview',
          name: 'Visited App',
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
              event: 'signup',
              name: 'Signed Up',
              count: 700,
              conversion_rate_from_start: 1,
              conversion_rate_from_previous: 1,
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
      ],
    }))
    const client = createMockApiClient({ queryFunnel })

    mounted = await mountDashboard({ client, initialPath: '/funnels' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Funnel Builder')
    })

    // The suggested steps are real project events. Users can also enter a custom event.
    const secondStep = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Step 2 event"]')!
    expect(secondStep.value).toBe('feature_used')
    await setInputValue(secondStep, 'signup')

    // Add 3rd step
    const addStepBtn = findButtonByText(mounted.container, '+ Add Step')
    await clickElement(addStepBtn)

    const step3Input = mounted.container.querySelector(
      'input[aria-label="Step 3 event"]',
    ) as HTMLInputElement
    expect(step3Input).not.toBeNull()
    await setInputValue(step3Input, 'purchase')

    // Move step 2 up (swaps step 1 & step 2)
    const moveStep2Up = mounted.container.querySelector(
      'button[aria-label="Move step 2 up"]',
    ) as HTMLButtonElement
    await clickElement(moveStep2Up)

    const breakdownInput = mounted.container.querySelector('#funnel-breakdown') as HTMLInputElement
    await setInputValue(breakdownInput, 'platform')

    const form = mounted.container.querySelector('form') as HTMLFormElement
    await submitForm(form)

    await waitFor(() => {
      expect(queryFunnel).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          breakdown: 'platform',
          steps: expect.arrayContaining([
            expect.objectContaining({ event: 'signup' }),
            expect.objectContaining({ event: '$pageview' }),
            expect.objectContaining({ event: 'purchase' }),
          ]),
        }),
        expect.objectContaining({signal:expect.anything()}),
      )
      const text = mounted!.container.textContent ?? ''
      expect(text).toContain('15.0%') // overall conversion
      expect(text).toContain('Biggest drop-off')
      expect(text).toContain('45.0 s') // avg time
      expect(text).toContain('Breakdown Comparison')
      expect(text).toContain('web')
    })
  })

  it('View 4 (Retention & Cohorts): renders heatmap buckets + weighted averages and manages dynamic/static cohorts', async () => {
    const queryRetention = vi.fn(async () => ({
      target_event: '$pageview',
      returning_event: '$pageview',
      period: 'day' as const,
      retention_type: 'first_time' as const,
      window_type: 'fixed' as const,
      cohorts: [
        { date: '2026-05-25', size: 200, counts: [200, 120, 80], percentages: [100, 60, 40] },
        { date: '2026-05-26', size: 100, counts: [100, 30, 10], percentages: [100, 30, 10] },
      ],
    }))
    const createCohort = vi.fn(async (_pid, input) => ({
      id: 42,
      project_id: 1,
      name: input.name,
      is_static: input.is_static ?? false,
      definition: input.definition ?? { logic: 'and' as const, rules: [] },
      member_count: 5,
      created_at: '2026-06-01T00:00:00Z',
      updated_at: '2026-06-01T00:00:00Z',
    }))
    const recomputeCohort = vi.fn(async (_pid, id) => ({ cohort_id: id, member_count: 777 }))
    const deleteCohort = vi.fn(async () => ({ deleted: true }))
    const client = createMockApiClient({
      queryRetention,
      createCohort,
      recomputeCohort,
      deleteCohort,
    })

    mounted = await mountDashboard({ client, initialPath: '/retention' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Retention Query')
    })

    const retForm = mounted.container.querySelector('form') as HTMLFormElement
    await submitForm(retForm)

    await waitFor(() => {
      expect(queryRetention).toHaveBeenCalledTimes(1)
      // Weighted avg at period 1 = (60*200 + 30*100) / 300 = 50.0%
      const avgRow = mounted!.container.querySelector('[data-testid="retention-weighted-avg-row"]')
      expect(avgRow?.textContent).toContain('50.0%')
      const cells = mounted!.container.querySelectorAll('td[data-bucket]')
      expect(cells.length).toBe(6)
    })

    // Switch to Cohorts Manager tab
    const cohortsTab = findButtonByText(mounted.container, 'Cohorts Manager')
    await clickElement(cohortsTab)

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Power Users')
    })

    // Recompute existing cohort
    const recomputeBtn = findButtonByText(mounted.container, 'Recompute')
    await clickElement(recomputeBtn)
    await waitFor(() => {
      expect(recomputeCohort).toHaveBeenCalledWith(1, 10)
      expect(mounted!.container.textContent).toContain('777 members')
    })

    // Create a Dynamic Cohort with a performed_event rule
    const newCohortBtn = findButtonByText(mounted.container, '+ New Cohort')
    await clickElement(newCohortBtn)

    const dynNameInput = mounted.container.querySelector('#cohort-name') as HTMLInputElement
    await setInputValue(dynNameInput, 'Active Buyers')
    const dynEventInput = mounted.container.querySelector(
      'input[placeholder="Event name (e.g. purchase)"]',
    ) as HTMLInputElement
    await setInputValue(dynEventInput, 'checkout_completed')
    const dynModalForm = dynNameInput.closest('form') as HTMLFormElement
    await submitForm(dynModalForm)

    await waitFor(() => {
      expect(createCohort).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          name: 'Active Buyers',
          is_static: false,
          definition: expect.objectContaining({
            logic: 'and',
            rules: [
              expect.objectContaining({
                type: 'performed_event',
                event: 'checkout_completed',
              }),
            ],
          }),
        }),
      )
    })

    // Create a Static Cohort
    const newCohortBtn2 = findButtonByText(mounted.container, '+ New Cohort')
    await clickElement(newCohortBtn2)

    const cohortNameInput = mounted.container.querySelector('#cohort-name') as HTMLInputElement
    await setInputValue(cohortNameInput, 'VIP Beta Testers')
    const staticModeBtn = findButtonByText(mounted.container, 'Static Person IDs')
    await clickElement(staticModeBtn)

    const staticIdsArea = mounted.container.querySelector('#cohort-static-ids') as HTMLTextAreaElement
    await setInputValue(staticIdsArea, '101, 102, 103')
    const modalForm = cohortNameInput.closest('form') as HTMLFormElement
    await submitForm(modalForm)

    await waitFor(() => {
      expect(createCohort).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          name: 'VIP Beta Testers',
          is_static: true,
          static_person_ids: [101, 102, 103],
        }),
      )
    })

    // Delete cohort
    const deleteBtn = findButtonByText(mounted.container, 'Delete')
    await clickElement(deleteBtn)
    await waitFor(() => {
      expect(deleteCohort).toHaveBeenCalledWith(1, 10)
    })
  })

  it('View 5 (Experiments): renders SRM alert banner, Holm-Bonferroni, Newcombe-Wilson CI, Bayesian P(beat), Omnibus chi-squared, and Continuous Welch t-test', async () => {
    const continuousExp: Experiment = {
      id: 202,
      project_id: 1,
      name: 'Order Value Pricing',
      feature_flag_key: 'pricing_v2',
      metric_type: 'continuous',
      goal_event: 'order_placed',
      goal_property: 'order_usd',
      control_variant: 'control',
      variants: [
        { key: 'control', weight: 50 },
        { key: 'high_tier', weight: 50 },
      ],
      status: 'running',
      alpha: 0.05,
      min_sample_size: 50,
    }

    const continuousResults: ContinuousExperimentResultsResponse = {
      experiment_id: 202,
      name: 'Order Value Pricing',
      feature_flag_key: 'pricing_v2',
      status: 'running',
      metric_type: 'continuous',
      goal_event: 'order_placed',
      goal_property: 'order_usd',
      total_exposures: 600,
      multiple_variant_exposures: 0,
      control_key: 'control',
      srm: {
        chi_squared: 0.12,
        degrees_of_freedom: 1,
        p_value: 0.729,
        srm_detected: false,
        expected_counts: [300, 300],
      },
      alpha: 0.05,
      min_sample_size: 50,
      variants: [
        {
          key: 'control',
          is_control: true,
          count: 303,
          mean: 42.5,
          variance: 100,
          absolute_lift: null,
          relative_lift: null,
          t_statistic: null,
          degrees_of_freedom: null,
          p_value: null,
          adjusted_p_value: null,
          confidence_interval: null,
          status: 'not_significant',
        },
        {
          key: 'high_tier',
          is_control: false,
          count: 297,
          mean: 49.2,
          variance: 144,
          absolute_lift: 6.7,
          relative_lift: 0.1576,
          t_statistic: 4.12,
          degrees_of_freedom: 582.4,
          p_value: 0.00004,
          adjusted_p_value: 0.00008,
          confidence_interval: { lower: 3.51, upper: 9.89, level: 0.95 },
          status: 'significant_positive',
        },
      ],
    }

    const getExperimentResults = vi.fn(async (_pid: number, expId: number) =>
      expId === 202 ? continuousResults : DEFAULT_EXPERIMENT_RESULTS,
    )

    const client = createMockApiClient({
      listExperiments: vi.fn(async () => ({
        experiments: [DEFAULT_EXPERIMENTS[0]!, continuousExp],
      })),
      getExperimentResults,
    })

    mounted = await mountDashboard({ client, initialPath: '/experiments' })

    // Verify Conversion experiment + PROMINENT SRM Alert Banner
    await waitFor(() => {
      const srmBanner = mounted!.container.querySelector('[data-testid="srm-alert-banner"]')
      expect(srmBanner).not.toBeNull()
      expect(srmBanner?.getAttribute('role')).toBe('alert')
      expect(srmBanner?.textContent).toContain('Sample Ratio Mismatch (SRM) Detected')
      expect(srmBanner?.textContent).toContain('18.42')
      expect(srmBanner?.textContent).toContain('< 0.0001')

      const fullText = mounted!.container.textContent ?? ''
      expect(fullText).toContain('Omnibus χ² = 9.84')
      expect(fullText).toContain('0.0014') // Holm-Bonferroni adjusted_p_value
      expect(fullText).toContain('[+2.10%, +7.90%] (95% CI)') // Newcombe-Wilson CI
      expect(fullText).toContain('98.5%') // Bayesian P(beat control)
      expect(fullText).toContain('Strong Win')
    })

    // Select Continuous experiment and verify Welch t-test table
    const continuousCard = Array.from(mounted.container.querySelectorAll('div')).find(
      (el) => el.textContent?.includes('Order Value Pricing') && el.className.includes('cursor-pointer'),
    )
    expect(continuousCard).toBeDefined()
    await clickElement(continuousCard!)

    await waitFor(() => {
      const text = mounted!.container.textContent ?? ''
      expect(text).toContain('SRM Check Passed')
      expect(text).toContain('t=4.12 (582.4)')
      expect(text).toContain('12.00') // std dev sqrt(144)
      expect(text).toContain('Welch CI')
      expect(text).toContain('[+3.51, +9.89] (95% CI)')
      expect(text).not.toContain('[+3.51%, +9.89%]')
      expect(text).toContain('high_tier')
    })

    // Switch continuous aggregation to avg_per_user
    const aggSelect = mounted.container.querySelector(
      'select[aria-label="Continuous aggregation"]',
    ) as HTMLSelectElement
    await setSelectValue(aggSelect, 'avg_per_user')

    await waitFor(() => {
      expect(getExperimentResults).toHaveBeenCalledWith(
        1,
        202,
        expect.objectContaining({ aggregation: 'avg_per_user' }),
        expect.anything(),
      )
    })
  })

  it('View 6 (Feature Flags): exercises instant kill switch, multivariate rollout validation, and live JSON payload validation', async () => {
    const patchFlag = vi.fn(async (_pid, key, input) => ({
      id: 1,
      project_id: 1,
      key,
      name: 'Checkout Flow v2',
      active: input.active ?? false,
      deleted: false,
      ensure_experience_continuity: true,
      filters: {},
    }))
    const createFlag = vi.fn(async (_pid, input) => ({
      id: 2,
      project_id: 1,
      key: input.key,
      name: input.name,
      active: input.active ?? true,
      deleted: false,
      ensure_experience_continuity: false,
      filters: input.filters ?? {},
    }))
    const client = createMockApiClient({ patchFlag, createFlag })

    mounted = await mountDashboard({ client, initialPath: '/flags' })

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('checkout_v2')
    })

    // Click instant kill switch -> immediately calls patchFlag with active: false
    const killSwitch = mounted.container.querySelector(
      'button[aria-label="Toggle feature flag checkout_v2"]',
    ) as HTMLButtonElement
    expect(killSwitch.getAttribute('aria-checked')).toBe('true')
    await clickElement(killSwitch)

    await waitFor(() => {
      expect(patchFlag).toHaveBeenCalledWith(1, 'checkout_v2', { active: false })
    })

    // Open New Flag modal to test multivariate sum > 100% + invalid JSON payload blocking
    const newFlagBtn = findButtonByText(mounted.container, '+ New Flag')
    await clickElement(newFlagBtn)

    const keyInput = mounted.container.querySelector('#flag-key') as HTMLInputElement
    await setInputValue(keyInput, 'pricing_banner')

    // Switch to Multivariate mode
    const mvBtn = findButtonByText(mounted.container, 'Multivariate Flag')
    await clickElement(mvBtn)

    const v1Rollout = mounted.container.querySelector(
      'input[aria-label="Multivariate variant 1 rollout"]',
    ) as HTMLInputElement
    const v2Rollout = mounted.container.querySelector(
      'input[aria-label="Multivariate variant 2 rollout"]',
    ) as HTMLInputElement
    await setInputValue(v1Rollout, '70')
    await setInputValue(v2Rollout, '50')

    // Enter invalid JSON payload for control variant
    const controlPayload = mounted.container.querySelector(
      '#flag-payload-control',
    ) as HTMLTextAreaElement
    await setInputValue(controlPayload, '{broken json')

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Invalid JSON')
      expect(mounted!.container.textContent).toContain('Total: 120% / 100%')
    })

    const modalForm = keyInput.closest('form') as HTMLFormElement
    await submitForm(modalForm)

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Sum of multivariate rollout percentages')
      expect(mounted!.container.textContent).toContain('invalid JSON')
    })
    expect(createFlag).not.toHaveBeenCalled()

    // Fix rollout percentages and JSON payload -> submits cleanly
    await setInputValue(v1Rollout, '50')
    await setInputValue(v2Rollout, '50')
    await setInputValue(controlPayload, '{"cta":"Start Free"}')

    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Valid JSON')
    })

    await submitForm(modalForm)

    await waitFor(() => {
      expect(createFlag).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          key: 'pricing_banner',
          filters: expect.objectContaining({
            payloads: { control: { cta: 'Start Free' } },
            multivariate: {
              variants: expect.arrayContaining([
                expect.objectContaining({ key: 'control', rollout_percentage: 50 }),
                expect.objectContaining({ key: 'treatment', rollout_percentage: 50 }),
              ]),
            },
          }),
        }),
      )
    })
  })

  it('renders VirtualDataTable (V9 + Virtual v3) with initialRect windowing and CursorPaginationBar navigation', async () => {
    interface SampleRow {
      readonly id: number
      readonly label: string
    }
    const helper = createV9ColumnHelper<SampleRow>()
    const cols = helper.columns([
      helper.accessor('id', { header: 'ID' }),
      helper.accessor('label', { header: 'Label' }),
    ])
    const rows: SampleRow[] = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      label: `Event Row ${i + 1}`,
    }))

    function Harness() {
      const [stack, setStack] = useState(() => createCursorStack())
      return (
        <div>
          <VirtualDataTable
            data={rows}
            columns={cols}
            height={320}
            estimateRowHeight={40}
            getRowId={(r) => String(r.id)}
          />
          <CursorPaginationBar
            stack={stack}
            hasMore
            nextCursor={`cursor_page_${stack.pageIndex + 2}`}
            itemCount={rows.length}
            onPrev={() => setStack((s) => cursorStackPopPrev(s))}
            onNext={() =>
              setStack((s) => cursorStackPushNext(s, `cursor_page_${s.pageIndex + 2}`))
            }
            onReset={() => setStack(cursorStackReset())}
          />
        </div>
      )
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(<Harness />)
      })

      // Virtualized: renders visible rows (~8 + overscan) instead of all 200 DOM rows
      const renderedDataRows = host.querySelectorAll('tbody tr[data-index]')
      expect(renderedDataRows.length).toBeGreaterThan(0)
      expect(renderedDataRows.length).toBeLessThan(40)
      expect(host.textContent).toContain('Event Row 1')
      expect(host.textContent).toContain('Page 1')

      // Navigate Next -> Page 2 -> Previous -> Page 1
      await clickElement(findButtonByText(host, 'Next'))
      expect(host.textContent).toContain('Page 2')
      await clickElement(findButtonByText(host, 'Previous'))
      expect(host.textContent).toContain('Page 1')
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-5: Funnels and Retention forms handle rejected API errors cleanly with zero unhandled Promise rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const client = createMockApiClient({
        queryFunnel: vi.fn(async () => {
          throw new ApiError({ status: 500, code: 'internal_error', message: 'Funnel engine error' })
        }),
        queryRetention: vi.fn(async () => {
          throw new ApiError({ status: 500, code: 'internal_error', message: 'Retention engine error' })
        }),
      })

      mounted = await mountDashboard({ client, initialPath: '/funnels' })
      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Funnel Builder')
      })
      await submitForm(mounted.container.querySelector('form') as HTMLFormElement)
      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Funnel engine error')
      })

      await mounted.unmount()
      mounted = await mountDashboard({ client, initialPath: '/retention' })
      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Retention Query')
      })
      await submitForm(mounted.container.querySelector('form') as HTMLFormElement)
      await waitFor(() => {
        expect(mounted!.container.textContent).toContain('Retention engine error')
      })

      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(unhandled).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('FIX-6: Switching projects resets Overview trends, Funnel results, and Retention heatmap/notices', async () => {
    const secondProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Project Two' }
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, secondProject] })),
      postTrends: vi.fn(async () => ({
        event: 'p1_only_trend',
        interval: 'day' as const,
        math: 'total' as const,
        labels: ['2026-05-30'],
        series: [{ breakdown_value: 'p1_segment_alpha', data: [42], total: 42 }],
      })),
      queryFunnel: vi.fn(async () => ({
        order_type: 'ordered' as const,
        window_seconds: 604_800,
        steps: [
          {
            step_index: 0,
            event: '$pageview',
            name: 'P1 Funnel Step',
            count: 500,
            conversion_rate_from_start: 1,
            conversion_rate_from_previous: 1,
          },
          {
            step_index: 1,
            event: 'signup',
            name: 'P1 Converted',
            count: 250,
            conversion_rate_from_start: 0.5,
            conversion_rate_from_previous: 0.5,
          },
        ],
        breakdowns: [],
      })),
      queryRetention: vi.fn(async () => ({
        target_event: '$pageview',
        returning_event: '$pageview',
        period: 'day' as const,
        retention_type: 'first_time' as const,
        window_type: 'fixed' as const,
        cohorts: [{ date: '2026-05-25', size: 123, counts: [123, 60], percentages: [100, 48.8] }],
      })),
    })

    // Overview Trends reset
    mounted = await mountDashboard({ client, initialPath: '/overview' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Event trends')
    })
    const trendEventInput = mounted.container.querySelector('#trend-event') as HTMLInputElement
    await setInputValue(trendEventInput, 'feature_used')
    await submitForm(trendEventInput.closest('form') as HTMLFormElement)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('p1_segment_alpha')
    })
    await setSelectValue(mounted.container.querySelector('#project-switcher') as HTMLSelectElement, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).not.toContain('p1_segment_alpha')
    })

    // Funnels reset
    await mounted.unmount()
    globalThis.localStorage.clear()
    mounted = await mountDashboard({ client, initialPath: '/funnels' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Funnel Builder')
    })
    await submitForm(mounted.container.querySelector('form') as HTMLFormElement)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('P1 Funnel Step')
    })
    await setSelectValue(mounted.container.querySelector('#project-switcher') as HTMLSelectElement, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).not.toContain('P1 Funnel Step')
    })

    // Retention reset
    await mounted.unmount()
    globalThis.localStorage.clear()
    mounted = await mountDashboard({ client, initialPath: '/retention' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Retention Query')
    })
    await submitForm(mounted.container.querySelector('form') as HTMLFormElement)
    await waitFor(() => {
      expect(mounted!.container.querySelector('[data-testid="retention-weighted-avg-row"]')).not.toBeNull()
    })
    await setSelectValue(mounted.container.querySelector('#project-switcher') as HTMLSelectElement, '2')
    await waitFor(() => {
      expect(mounted!.container.querySelector('[data-testid="retention-weighted-avg-row"]')).toBeNull()
    })
  })

  it('FIX-12: Overview and Experiments render zero NaN/Infinity strings when server returns non-finite telemetry or statistics', async () => {
    const poisonedConversion: ConversionExperimentResultsResponse = {
      ...DEFAULT_EXPERIMENT_RESULTS,
      alpha: Number.NaN,
      srm: {
        chi_squared: Number.NaN,
        degrees_of_freedom: Number.POSITIVE_INFINITY,
        p_value: Number.NaN,
        srm_detected: true,
        expected_counts: [Number.NaN, Number.POSITIVE_INFINITY],
      },
      omnibus: {
        chi_squared: Number.POSITIVE_INFINITY,
        degrees_of_freedom: Number.NaN,
        p_value: Number.NaN,
      },
      variants: [
        {
          ...DEFAULT_EXPERIMENT_RESULTS.variants[0]!,
          z_score: Number.NaN,
        },
        {
          ...DEFAULT_EXPERIMENT_RESULTS.variants[1]!,
          z_score: Number.POSITIVE_INFINITY,
          confidence_interval: { lower: Number.NaN, upper: Number.POSITIVE_INFINITY, level: 0.95 },
        },
      ],
    }

    const poisonedContinuousExp: Experiment = {
      ...DEFAULT_EXPERIMENTS[0]!,
      id: 303,
      name: 'Poisoned Continuous',
      metric_type: 'continuous',
      goal_property: 'rev',
    }

    const poisonedContinuous: ContinuousExperimentResultsResponse = {
      experiment_id: 303,
      name: 'Poisoned Continuous',
      feature_flag_key: 'checkout_v2',
      status: 'running',
      metric_type: 'continuous',
      goal_event: 'purchase',
      goal_property: 'rev',
      total_exposures: 100,
      multiple_variant_exposures: 0,
      control_key: 'control',
      srm: {
        chi_squared: Number.NaN,
        degrees_of_freedom: 1,
        p_value: 0.5,
        srm_detected: false,
        expected_counts: [50, 50],
      },
      alpha: Number.POSITIVE_INFINITY,
      min_sample_size: 50,
      variants: [
        {
          key: 'control',
          is_control: true,
          count: 50,
          mean: Number.NaN,
          variance: Number.NaN,
          absolute_lift: null,
          relative_lift: null,
          t_statistic: null,
          degrees_of_freedom: null,
          p_value: null,
          adjusted_p_value: null,
          confidence_interval: null,
          status: 'not_significant',
        },
        {
          key: 'treatment',
          is_control: false,
          count: 50,
          mean: Number.POSITIVE_INFINITY,
          variance: Number.NEGATIVE_INFINITY,
          absolute_lift: Number.POSITIVE_INFINITY,
          relative_lift: Number.NaN,
          t_statistic: Number.NaN,
          degrees_of_freedom: Number.POSITIVE_INFINITY,
          p_value: Number.NaN,
          adjusted_p_value: Number.NaN,
          confidence_interval: { lower: Number.NaN, upper: Number.POSITIVE_INFINITY, level: 0.95 },
          status: 'not_significant',
        },
      ],
    }

    const client = createMockApiClient({
      getAdminHealth: vi.fn(async () => ({
        ...DEFAULT_HEALTH_SNAPSHOT,
        query_latency: { ...DEFAULT_HEALTH_SNAPSHOT.query_latency, p95_ms: Number.NaN },
      })),
      listExperiments: vi.fn(async () => ({
        experiments: [DEFAULT_EXPERIMENTS[0]!, poisonedContinuousExp],
      })),
      getExperimentResults: vi.fn(async (_pid: number, expId: number) =>
        expId === 303 ? poisonedContinuous : poisonedConversion,
      ),
    })

    // Overview health strip with NaN p95
    mounted = await mountDashboard({ client, initialPath: '/overview' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Query P95:')
    })
    expect(mounted.container.textContent).not.toContain('NaN')
    expect(mounted.container.textContent).not.toContain('Infinity')

    // ExperimentsView conversion + continuous with NaN/Infinity
    await mounted.unmount()
    mounted = await mountDashboard({ client, initialPath: '/experiments' })
    await waitFor(() => {
      expect(mounted!.container.querySelector('[data-testid="srm-alert-banner"]')).not.toBeNull()
    })
    expect(mounted.container.textContent).not.toContain('NaN')
    expect(mounted.container.textContent).not.toContain('Infinity')

    const contCard = Array.from(mounted.container.querySelectorAll('div')).find(
      (el) => el.textContent?.includes('Poisoned Continuous') && el.className.includes('cursor-pointer'),
    )!
    await clickElement(contCard)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Welch CI')
    })
    expect(mounted.container.textContent).not.toContain('NaN')
    expect(mounted.container.textContent).not.toContain('Infinity')
  })

  it('FIX-13: ExperimentsView preserves newly created experiment selection, keeps #exp-status visible for continuous, and shows inline patch/delete errors', async () => {
    const store: Experiment[] = [DEFAULT_EXPERIMENTS[0]!]
    const createExperiment = vi.fn(async (_pid, input) => {
      const created: Experiment = {
        id: 205,
        project_id: 1,
        name: input.name,
        feature_flag_key: input.feature_flag_key,
        metric_type: input.metric_type,
        goal_event: input.goal_event,
        ...(input.goal_property !== undefined ? { goal_property: input.goal_property } : {}),
        control_variant: input.control_variant,
        variants: input.variants,
        status: input.status ?? 'draft',
        alpha: input.alpha ?? 0.05,
        min_sample_size: input.min_sample_size ?? 100,
      }
      store.push(created)
      return created
    })
    const patchExperiment = vi.fn(async () => {
      throw new ApiError({ status: 500, code: 'patch_fail', message: 'Status update failed' })
    })
    const deleteExperiment = vi.fn(async () => {
      throw new ApiError({ status: 500, code: 'del_fail', message: 'Delete experiment failed' })
    })

    const client = createMockApiClient({
      listExperiments: vi.fn(async () => ({ experiments: [...store] })),
      createExperiment,
      patchExperiment,
      deleteExperiment,
    })

    mounted = await mountDashboard({ client, initialPath: '/experiments' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain(DEFAULT_EXPERIMENTS[0]!.name)
    })

    // Open New Experiment modal, choose continuous, verify BOTH #exp-status and #exp-goal-prop exist
    await clickElement(findButtonByText(mounted.container, '+ New Experiment'))
    const metricSelect = mounted.container.querySelector('#exp-metric-type') as HTMLSelectElement
    await setSelectValue(metricSelect, 'continuous')

    await waitFor(() => {
      expect(mounted!.container.querySelector('#exp-status')).not.toBeNull()
      expect(mounted!.container.querySelector('#exp-goal-prop')).not.toBeNull()
    })

    await setInputValue(mounted.container.querySelector('#exp-name') as HTMLInputElement, 'Revenue Test #2')
    await setInputValue(mounted.container.querySelector('#exp-flag-key') as HTMLInputElement, 'rev_flag_2')
    await setInputValue(mounted.container.querySelector('#exp-goal-event') as HTMLInputElement, 'order_paid')
    await setInputValue(mounted.container.querySelector('#exp-goal-prop') as HTMLInputElement, 'order_usd')
    await setSelectValue(mounted.container.querySelector('#exp-status') as HTMLSelectElement, 'running')

    const form = mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement
    await submitForm(form)

    // Newly created experiment MUST stay selected (no snap-back to Exp #1!)
    await waitFor(() => {
      expect(createExperiment).toHaveBeenCalledTimes(1)
      const detailHeading = mounted!.container.querySelector('.xl\\:col-span-8 h2')
      expect(detailHeading?.textContent).toBe('Revenue Test #2')
    })

    // Inline status patch error renders ErrorBanner
    const statusSelect = mounted.container.querySelector(
      `select[aria-label="Status for ${DEFAULT_EXPERIMENTS[0]!.name}"]`,
    ) as HTMLSelectElement
    await setSelectValue(statusSelect, 'paused')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Status update failed')
    })

    // Inline delete error renders ErrorBanner
    const deleteBtns = Array.from(mounted.container.querySelectorAll('button')).filter(
      (b) => b.textContent?.trim() === 'Delete',
    )
    await clickElement(deleteBtns[0]!)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Delete experiment failed')
    })
  })

  it('FIX-D (N3): FlagsView toggle/delete errors and RetentionView cohort delete/recompute errors clear completely on project switch', async () => {
    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Project Two' }
    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listFlags: vi.fn(async (pid: number) => ({
        flags: pid === 1 ? [...DEFAULT_FLAGS] : [],
      })),
      patchFlag: vi.fn(async () => {
        throw new ApiError({ status: 500, code: 'err', message: 'Proj1 toggle flag exploded' })
      }),
      deleteFlag: vi.fn(async () => {
        throw new ApiError({ status: 500, code: 'err', message: 'Proj1 delete flag exploded' })
      }),
      listCohorts: vi.fn(async (pid: number) => ({
        cohorts: pid === 1 ? [...DEFAULT_COHORTS] : [],
      })),
      deleteCohort: vi.fn(async () => {
        throw new ApiError({ status: 500, code: 'err', message: 'Proj1 delete cohort exploded' })
      }),
      recomputeCohort: vi.fn(async () => {
        throw new ApiError({ status: 500, code: 'err', message: 'Proj1 recompute cohort exploded' })
      }),
    })

    // Part 1: FlagsView toggle + delete error banners clear on Project 1 -> Project 2 switch
    mounted = await mountDashboard({ client, initialPath: '/flags' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('checkout_v2')
    })

    const toggleSwitch = mounted.container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Toggle feature flag checkout_v2"]',
    )!
    await clickElement(toggleSwitch)
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Proj1 toggle flag exploded')
    })

    await clickElement(findButtonByText(mounted.container, 'Delete'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Proj1 delete flag exploded')
    })

    await setSelectValue(mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('No feature flags found')
      expect(mounted!.container.textContent).not.toContain('Proj1 toggle flag exploded')
      expect(mounted!.container.textContent).not.toContain('Proj1 delete flag exploded')
    })

    // Part 2: RetentionView cohort delete + recompute error banners clear on Project 1 -> Project 2 switch
    await mounted.unmount()
    globalThis.localStorage.clear()
    mounted = await mountDashboard({ client, initialPath: '/retention' })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Cohorts Manager')
    })

    await clickElement(findButtonByText(mounted.container, 'Cohorts Manager'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Power Users')
    })

    await clickElement(findButtonByText(mounted.container, 'Recompute'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Proj1 recompute cohort exploded')
    })

    await clickElement(findButtonByText(mounted.container, 'Delete'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Proj1 delete cohort exploded')
    })

    await setSelectValue(mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('No cohorts defined yet')
      expect(mounted!.container.textContent).not.toContain('Proj1 delete cohort exploded')
      expect(mounted!.container.textContent).not.toContain('Proj1 recompute cohort exploded')
    })
  })

  it('FIX-E1: ExperimentsView isolates in-flight create/delete across project switches and closes Edit modal immediately on project switch', async () => {
    const alphaProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 1, name: 'Alpha Prod' }
    const betaProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Staging' }

    const alphaExp: Experiment = {
      ...DEFAULT_EXPERIMENTS[0]!,
      id: 10,
      project_id: 1,
      name: 'Alpha Checkout Exp',
      feature_flag_key: 'alpha_flag',
    }
    const betaExp: Experiment = {
      ...DEFAULT_EXPERIMENTS[0]!,
      id: 20,
      project_id: 2,
      name: 'Beta Pricing Exp',
      feature_flag_key: 'beta_flag',
    }

    const listCallsByProject = new Map<number, number>()
    const listExperiments = vi.fn(async (projectId: number) => {
      listCallsByProject.set(projectId, (listCallsByProject.get(projectId) ?? 0) + 1)
      return { experiments: projectId === 1 ? [alphaExp] : [betaExp] }
    })

    const getExperimentResults = vi.fn(async (_projectId: number, expId: number) => ({
      ...DEFAULT_EXPERIMENT_RESULTS,
      experiment_id: expId,
      name: expId === 20 ? betaExp.name : alphaExp.name,
    }))

    let resolveCreate: ((exp: Experiment) => void) | null = null
    const createExperiment = vi.fn(
      (_projectId: number, _input: unknown) =>
        new Promise<Experiment>((resolve) => {
          resolveCreate = resolve
        }),
    )

    const patchExperiment = vi.fn(async () => alphaExp)

    let resolveDelete: ((res: { deleted: boolean }) => void) | null = null
    const deleteExperiment = vi.fn(
      (_projectId: number, _id: number) =>
        new Promise<{ deleted: boolean }>((resolve) => {
          resolveDelete = resolve
        }),
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [alphaProject, betaProject] })),
      listExperiments,
      getExperimentResults,
      createExperiment,
      patchExperiment,
      deleteExperiment,
    })

    const queryClient = createDashboardQueryClient()
    mounted = await mountDashboard({ client, initialPath: '/experiments', queryClient })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Alpha Checkout Exp')
    })

    // (a) Start in-flight createExperiment on Project #1, switch to Project #2, then resolve Project #1's create
    await clickElement(findButtonByText(mounted.container, '+ New Experiment'))
    await setInputValue(mounted.container.querySelector('#exp-name') as HTMLInputElement, 'Proj1 InFlight Exp')
    await setInputValue(mounted.container.querySelector('#exp-flag-key') as HTMLInputElement, 'proj1_inflight_flag')
    await setInputValue(mounted.container.querySelector('#exp-goal-event') as HTMLInputElement, 'checkout_done')
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)

    await waitFor(() => {
      expect(createExperiment).toHaveBeenCalledWith(
        1,
        expect.objectContaining({ name: 'Proj1 InFlight Exp', feature_flag_key: 'proj1_inflight_flag' }),
      )
      expect(resolveCreate).not.toBeNull()
    })

    const switcher = mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!
    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Beta Pricing Exp')
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    // Open Project #2's own New Experiment modal before Project #1's in-flight create resolves
    await clickElement(findButtonByText(mounted.container, '+ New Experiment'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).not.toBeNull()
    })

    const p2ListCallsBeforeCreateResolve = listCallsByProject.get(2) ?? 0
    await act(async () => {
      resolveCreate!({
        ...alphaExp,
        id: 99,
        project_id: 1,
        name: 'Proj1 InFlight Exp',
        feature_flag_key: 'proj1_inflight_flag',
      })
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    // Project #2's open modal MUST NOT be closed by Project #1's settled submission
    expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull()
    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    // Project #1's experiment #99 MUST NOT leak into Project #2 UI or cache, nor trigger getExperimentResults(2, 99)
    expect(mounted.container.textContent).not.toContain('Proj1 InFlight Exp')
    const p2Cache = queryClient.getQueryData<ExperimentsListResponse>(queryKeys.experiments(2))
    expect(p2Cache?.experiments.map((e) => e.id)).toEqual([20])
    expect(
      getExperimentResults.mock.calls.some(([pid, expId]) => pid === 2 && expId === 99),
    ).toBe(false)
    expect(listCallsByProject.get(2)).toBe(p2ListCallsBeforeCreateResolve)

    // Project #1's cache WAS updated with id 99 and invalidated
    const p1Cache = queryClient.getQueryData<ExperimentsListResponse>(queryKeys.experiments(1))
    expect(p1Cache?.experiments.some((e) => e.id === 99)).toBe(true)
    expect(queryClient.getQueryState(queryKeys.experiments(1))?.isInvalidated).toBe(true)

    // (b) Open Edit Experiment modal on Project #1, switch to Project #2 -> modal closes immediately
    await setSelectValue(switcher, '1')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Alpha Checkout Exp')
    })
    await clickElement(findButtonByText(mounted.container, 'Edit'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit Experiment: Alpha Checkout Exp',
      )
    })

    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Beta Pricing Exp')
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })
    expect(patchExperiment).not.toHaveBeenCalled()

    // (c) Start in-flight deleteExperiment(1, 10) on Project #1, switch to Project #2, resolve -> invalidates ONLY Project #1
    await setSelectValue(switcher, '1')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Alpha Checkout Exp')
    })
    await clickElement(findButtonByText(mounted.container, 'Delete'))
    await waitFor(() => {
      expect(deleteExperiment).toHaveBeenCalledWith(1, 10)
      expect(resolveDelete).not.toBeNull()
    })

    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Beta Pricing Exp')
    })
    const p2ListCallsBeforeDeleteResolve = listCallsByProject.get(2) ?? 0

    await act(async () => {
      resolveDelete!({ deleted: true })
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    expect(queryClient.getQueryState(queryKeys.experiments(1))?.isInvalidated).toBe(true)
    expect(listCallsByProject.get(2)).toBe(p2ListCallsBeforeDeleteResolve)
    expect(mounted.container.textContent).toContain('Beta Pricing Exp')
  })

  it('FIX-F1 (FlagsView): Isolates in-flight createFlag/patchFlag modal closure across project switches and submits cleanly under React StrictMode', async () => {
    const alphaProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 1, name: 'Alpha Prod' }
    const betaProject: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Staging' }

    const alphaFlag: FeatureFlag = {
      ...DEFAULT_FLAGS[0]!,
      id: 11,
      project_id: 1,
      key: 'alpha_checkout',
      name: 'Alpha Checkout',
    }
    const betaFlag: FeatureFlag = {
      ...DEFAULT_FLAGS[0]!,
      id: 22,
      project_id: 2,
      key: 'beta_pricing',
      name: 'Beta Pricing',
    }

    const listCallsByProject = new Map<number, number>()
    const listFlags = vi.fn(async (projectId: number) => {
      listCallsByProject.set(projectId, (listCallsByProject.get(projectId) ?? 0) + 1)
      return { flags: projectId === 1 ? [alphaFlag] : [betaFlag] }
    })

    let resolveCreate: ((flag: FeatureFlag) => void) | null = null
    const createFlag = vi.fn(
      (_projectId: number, _input: unknown) =>
        new Promise<FeatureFlag>((resolve) => {
          resolveCreate = resolve
        }),
    )

    let resolvePatch: ((flag: FeatureFlag) => void) | null = null
    const patchFlag = vi.fn(
      (_projectId: number, _flagKey: string, _input: unknown) =>
        new Promise<FeatureFlag>((resolve) => {
          resolvePatch = resolve
        }),
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [alphaProject, betaProject] })),
      listFlags,
      createFlag,
      patchFlag,
    })

    const queryClient = createDashboardQueryClient()
    mounted = await mountDashboard({ client, initialPath: '/flags', queryClient })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('alpha_checkout')
    })

    // (a) Slow createFlag(1, ...) -> switch P1 -> P2 -> open + New Flag & type draft -> resolve P1 create
    await clickElement(findButtonByText(mounted.container, '+ New Flag'))
    await setInputValue(mounted.container.querySelector('#flag-key') as HTMLInputElement, 'p1_slow_flag')
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(createFlag).toHaveBeenCalledWith(1, expect.objectContaining({ key: 'p1_slow_flag' }))
      expect(resolveCreate).not.toBeNull()
    })

    const switcher = mounted.container.querySelector<HTMLSelectElement>('#project-switcher')!
    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('beta_pricing')
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Flag'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#flag-key')).not.toBeNull()
    })
    await setInputValue(
      mounted.container.querySelector('#flag-key') as HTMLInputElement,
      'beta_unsaved_draft',
    )

    const p2CallsBeforeCreateResolve = listCallsByProject.get(2) ?? 0
    await act(async () => {
      resolveCreate!({
        ...alphaFlag,
        id: 99,
        project_id: 1,
        key: 'p1_slow_flag',
      })
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    // Project #2's modal MUST remain open with draft preserved; ONLY Project #1 flags cache invalidated
    const openCreateDialog = mounted.container.querySelector('[role="dialog"]')
    expect(openCreateDialog).not.toBeNull()
    expect((mounted.container.querySelector('#flag-key') as HTMLInputElement).value).toBe(
      'beta_unsaved_draft',
    )
    expect(queryClient.getQueryState(queryKeys.flags(1, false))?.isInvalidated).toBe(true)
    expect(listCallsByProject.get(2)).toBe(p2CallsBeforeCreateResolve)

    await clickElement(findButtonByText(openCreateDialog!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    // (b) Slow patchFlag(1, ...) -> switch P1 -> P2 -> open Edit on P2 -> resolve P1 patch
    await setSelectValue(switcher, '1')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('alpha_checkout')
    })

    await clickElement(findButtonByText(mounted.container, 'Edit'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit Feature Flag: alpha_checkout',
      )
    })
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(patchFlag).toHaveBeenCalledWith(1, 'alpha_checkout', expect.anything())
      expect(resolvePatch).not.toBeNull()
    })

    await setSelectValue(switcher, '2')
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('beta_pricing')
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, 'Edit'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')?.textContent).toContain(
        'Edit Feature Flag: beta_pricing',
      )
    })

    const p2CallsBeforePatchResolve = listCallsByProject.get(2) ?? 0
    await act(async () => {
      resolvePatch!({ ...alphaFlag, name: 'Alpha Checkout Updated' })
      await Promise.resolve()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25))
    })

    const openEditDialog = mounted.container.querySelector('[role="dialog"]')
    expect(openEditDialog).not.toBeNull()
    expect(openEditDialog?.textContent).toContain('Edit Feature Flag: beta_pricing')
    expect(queryClient.getQueryState(queryKeys.flags(1, false))?.isInvalidated).toBe(true)
    expect(listCallsByProject.get(2)).toBe(p2CallsBeforePatchResolve)

    await mounted.unmount()
    mounted = null

    // (c) React <StrictMode>: Create Flag AND Edit Flag both close cleanly on submit
    globalThis.localStorage.clear()
    const strictFlags: FeatureFlag[] = [alphaFlag]
    const strictCreate = vi.fn(async (_pid: number, input: { readonly key: string }) => {
      const created: FeatureFlag = {
        ...alphaFlag,
        id: 101,
        key: input.key,
        name: 'Strict Created',
      }
      strictFlags.push(created)
      return created
    })
    const strictPatch = vi.fn(async (_pid: number, key: string) => ({
      ...alphaFlag,
      key,
      name: 'Strict Edited',
    }))
    const strictClient = createMockApiClient({
      listFlags: vi.fn(async () => ({ flags: [...strictFlags] })),
      createFlag: strictCreate,
      patchFlag: strictPatch,
    })

    const strictHost = document.createElement('div')
    document.body.appendChild(strictHost)
    const strictRoot = createRoot(strictHost)
    const strictHistory = createMemoryHistory({ initialEntries: ['/flags'] })
    try {
      await act(async () => {
        strictRoot.render(
          <StrictMode>
            <DashboardApp client={strictClient} history={strictHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(strictHost.textContent).toContain('alpha_checkout')
      })

      // StrictMode Create submit
      await clickElement(findButtonByText(strictHost, '+ New Flag'))
      await setInputValue(strictHost.querySelector('#flag-key') as HTMLInputElement, 'strict_new_flag')
      await submitForm(strictHost.querySelector('[role="dialog"] form') as HTMLFormElement)
      await waitFor(() => {
        expect(strictCreate).toHaveBeenCalledTimes(1)
        expect(strictHost.querySelector('[role="dialog"]')).toBeNull()
      })

      // StrictMode Edit submit
      await clickElement(findButtonByText(strictHost, 'Edit'))
      await waitFor(() => {
        expect(strictHost.querySelector('[role="dialog"]')).not.toBeNull()
      })
      await submitForm(strictHost.querySelector('[role="dialog"] form') as HTMLFormElement)
      await waitFor(() => {
        expect(strictPatch).toHaveBeenCalledTimes(1)
        expect(strictHost.querySelector('[role="dialog"]')).toBeNull()
      })
    } finally {
      await act(async () => {
        strictRoot.unmount()
      })
      strictHost.remove()
    }
  })

  it('FIX-F1 (RetentionView CreateCohortModal): Cancelling slow createCohort and reopening preserves draft and submits cleanly under StrictMode', async () => {
    let cohorts: CohortRecord[] = [...DEFAULT_COHORTS]
    let resolveCreate: ((cohort: CohortRecord) => void) | null = null

    const listCohorts = vi.fn(async () => ({ cohorts: [...cohorts] }))
    const createCohort = vi.fn(
      (_projectId: number, _input: unknown) =>
        new Promise<CohortRecord>((resolve) => {
          resolveCreate = resolve
        }),
    )

    const client = createMockApiClient({
      listCohorts,
      createCohort,
    })

    const queryClient = createDashboardQueryClient()
    mounted = await mountDashboard({ client, initialPath: '/retention', queryClient })
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Cohorts Manager')
    })

    await clickElement(findButtonByText(mounted.container, 'Cohorts Manager'))
    await waitFor(() => {
      expect(mounted!.container.textContent).toContain('Power Users')
    })

    // Start slow createCohort, Cancel, immediately reopen + New Cohort and type new draft
    await clickElement(findButtonByText(mounted.container, '+ New Cohort'))
    await setInputValue(mounted.container.querySelector('#cohort-name') as HTMLInputElement, 'Slow Cohort')
    await setInputValue(
      mounted.container.querySelector('input[placeholder="Event name (e.g. purchase)"]') as HTMLInputElement,
      'purchase',
    )
    await submitForm(mounted.container.querySelector('[role="dialog"] form') as HTMLFormElement)
    await waitFor(() => {
      expect(createCohort).toHaveBeenCalledTimes(1)
      expect(resolveCreate).not.toBeNull()
    })

    await clickElement(findButtonByText(mounted.container.querySelector('[role="dialog"]')!, 'Cancel'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
    })

    await clickElement(findButtonByText(mounted.container, '+ New Cohort'))
    await waitFor(() => {
      expect(mounted!.container.querySelector('#cohort-name')).not.toBeNull()
    })
    await setInputValue(
      mounted.container.querySelector('#cohort-name') as HTMLInputElement,
      'Fresh VIP Draft',
    )

    const createdSlowCohort: CohortRecord = {
      ...DEFAULT_COHORTS[0]!,
      id: 77,
      name: 'Slow Cohort',
    }
    cohorts = [...DEFAULT_COHORTS, createdSlowCohort]
    const listCallsBeforeResolve = listCohorts.mock.calls.length

    await act(async () => {
      resolveCreate!(createdSlowCohort)
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(listCohorts.mock.calls.length).toBeGreaterThan(listCallsBeforeResolve)
    })

    // Newly opened modal MUST remain open with its draft intact
    expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull()
    expect((mounted.container.querySelector('#cohort-name') as HTMLInputElement).value).toBe(
      'Fresh VIP Draft',
    )

    await mounted.unmount()
    mounted = null

    // React <StrictMode> Create Cohort submit closes cleanly
    globalThis.localStorage.clear()
    const strictCreateCohort = vi.fn(async (_pid: number, input: { readonly name: string }) => ({
      ...DEFAULT_COHORTS[0]!,
      id: 88,
      name: input.name,
    }))
    const strictClient = createMockApiClient({
      listCohorts: vi.fn(async () => ({ cohorts: [...DEFAULT_COHORTS] })),
      createCohort: strictCreateCohort,
    })

    const strictHost = document.createElement('div')
    document.body.appendChild(strictHost)
    const strictRoot = createRoot(strictHost)
    const strictHistory = createMemoryHistory({ initialEntries: ['/retention'] })
    try {
      await act(async () => {
        strictRoot.render(
          <StrictMode>
            <DashboardApp client={strictClient} history={strictHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(strictHost.textContent).toContain('Cohorts Manager')
      })
      await clickElement(findButtonByText(strictHost, 'Cohorts Manager'))
      await waitFor(() => {
        expect(strictHost.textContent).toContain('+ New Cohort')
      })
      await clickElement(findButtonByText(strictHost, '+ New Cohort'))
      await setInputValue(strictHost.querySelector('#cohort-name') as HTMLInputElement, 'Strict Cohort')
      await setInputValue(
        strictHost.querySelector('input[placeholder="Event name (e.g. purchase)"]') as HTMLInputElement,
        'signup',
      )
      await submitForm(strictHost.querySelector('[role="dialog"] form') as HTMLFormElement)
      await waitFor(() => {
        expect(strictCreateCohort).toHaveBeenCalledTimes(1)
        expect(strictHost.querySelector('[role="dialog"]')).toBeNull()
      })
    } finally {
      await act(async () => {
        strictRoot.unmount()
      })
      strictHost.remove()
    }
  })

  it('FIX-C1 (ExperimentsView): Switching projects resets alpha, min_sample_size, and aggregation overrides synchronously under StrictMode', async () => {
    const consoleErrorCalls: unknown[][] = []
    const origConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args)
      origConsoleError(...args)
    })

    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Revenue' }
    const p1Exp: Experiment = {
      id: 101,
      project_id: 1,
      name: 'P1 Checkout Pricing',
      feature_flag_key: 'p1_pricing',
      metric_type: 'continuous',
      goal_event: 'order_completed',
      goal_property: 'revenue',
      control_variant: 'control',
      variants: [
        { key: 'control', weight: 50 },
        { key: 'treatment', weight: 50 },
      ],
      status: 'running',
      alpha: 0.05,
      min_sample_size: 10,
    }
    const p2Exp: Experiment = {
      ...p1Exp,
      id: 202,
      project_id: 2,
      name: 'P2 Upsell Revenue',
      feature_flag_key: 'p2_upsell',
    }

    const p2ResultsCalls: Array<{
      readonly projectId: number
      readonly experimentId: number
      readonly params: ExperimentResultsQueryParams | undefined
    }> = []

    const getExperimentResults = vi.fn(
      async (
        projectId: number,
        experimentId: number,
        params?: ExperimentResultsQueryParams,
      ): Promise<ContinuousExperimentResultsResponse> => {
        if (projectId === 2) {
          p2ResultsCalls.push({ projectId, experimentId, params })
        }
        const effectiveMinSample = params?.min_sample_size ?? 10
        const effectiveAlpha = params?.alpha ?? 0.05
        const isInsufficient = effectiveMinSample > 100 || effectiveAlpha < 0.01
        return {
          experiment_id: experimentId,
          name: projectId === 1 ? p1Exp.name : p2Exp.name,
          feature_flag_key: projectId === 1 ? p1Exp.feature_flag_key : p2Exp.feature_flag_key,
          status: 'running',
          metric_type: 'continuous',
          goal_event: 'order_completed',
          goal_property: 'revenue',
          total_exposures: 200,
          multiple_variant_exposures: 0,
          control_key: 'control',
          srm: {
            chi_squared: 0.05,
            degrees_of_freedom: 1,
            p_value: 0.82,
            srm_detected: false,
            expected_counts: [100, 100],
          },
          alpha: effectiveAlpha,
          min_sample_size: effectiveMinSample,
          variants: [
            {
              key: 'control',
              is_control: true,
              count: 100,
              mean: 50.0,
              variance: 25,
              absolute_lift: null,
              relative_lift: null,
              t_statistic: null,
              degrees_of_freedom: null,
              p_value: null,
              adjusted_p_value: null,
              confidence_interval: null,
              status: 'not_significant',
            },
            {
              key: 'treatment',
              is_control: false,
              count: 100,
              mean: 120.0,
              variance: 25,
              absolute_lift: 70.0,
              relative_lift: 1.4,
              t_statistic: 9.9,
              degrees_of_freedom: 198,
              p_value: 0.002,
              adjusted_p_value: 0.002,
              confidence_interval: { lower: 68.5, upper: 71.5, level: 0.95 },
              status: isInsufficient ? 'insufficient_data' : 'significant_positive',
            },
          ],
        }
      },
    )

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listExperiments: vi.fn(async (pid: number) => ({
        experiments: pid === 1 ? [p1Exp] : [p2Exp],
      })),
      getExperimentResults,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    const history = createMemoryHistory({ initialEntries: ['/experiments'] })
    try {
      await act(async () => {
        root.render(
          <StrictMode>
            <DashboardApp client={client} history={history} />
          </StrictMode>,
        )
      })

      await waitFor(() => {
        expect(host.textContent).toContain('P1 Checkout Pricing')
        expect(host.textContent).toContain('Significant +')
      })

      // Apply strict P1 statistical overrides
      const p1Alpha = host.querySelector<HTMLInputElement>(
        'input[aria-label="Analysis alpha override"]',
      )!
      const p1MinSample = host.querySelector<HTMLInputElement>(
        'input[aria-label="Min sample size override"]',
      )!
      const p1Agg = host.querySelector<HTMLSelectElement>(
        'select[aria-label="Continuous aggregation"]',
      )!

      await setInputValue(p1Alpha, '0.001')
      await setInputValue(p1MinSample, '5000')
      await setSelectValue(p1Agg, 'avg_per_user')

      await waitFor(() => {
        expect(getExperimentResults).toHaveBeenCalledWith(
          1,
          101,
          { alpha: 0.001, min_sample_size: 5000, aggregation: 'avg_per_user' },
          expect.anything(),
        )
        expect(host.textContent).toContain('Insufficient Data')
      })

      // Switch to Project #2 -> overrides MUST reset synchronously on render #1
      await setSelectValue(host.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

      await waitFor(() => {
        expect(host.textContent).toContain('P2 Upsell Revenue')
        expect(host.textContent).toContain('Significant +')
        expect(p2ResultsCalls.length).toBeGreaterThanOrEqual(1)
      })

      // EVERY Project #2 results request must have clean default params (ZERO P1 override leaks)
      for (const call of p2ResultsCalls) {
        expect(call.experimentId).toBe(202)
        expect(call.params?.alpha).toBeUndefined()
        expect(call.params?.min_sample_size).toBeUndefined()
        expect(call.params?.aggregation).toBe('sum_per_user')
      }

      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Analysis alpha override"]')!.value,
      ).toBe('')
      expect(
        host.querySelector<HTMLInputElement>('input[aria-label="Min sample size override"]')!.value,
      ).toBe('')
      expect(
        host.querySelector<HTMLSelectElement>('select[aria-label="Continuous aggregation"]')!.value,
      ).toBe('sum_per_user')
      expect(host.textContent).not.toContain('Insufficient Data')
      expect(consoleErrorCalls).toEqual([])
    } finally {
      await act(async () => {
        root.unmount()
      })
      host.remove()
    }
  })

  it('FIX-C2 (FunnelsView & RetentionView): Switching projects mid-submit releases TanStack Form isSubmitting immediately and isolates late P1 resolutions/rejections under StrictMode', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    const consoleErrorCalls: unknown[][] = []
    const origConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args)
      origConsoleError(...args)
    })

    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Analytics' }

    // --- Part A: FunnelsView mid-submit deadlock & late resolve/reject isolation ---
    let resolveP1Funnel: ((res: FunnelResponse) => void) | null = null
    let rejectP1Funnel: ((err: Error) => void) | null = null
    let p1FunnelCount = 0

    const queryFunnel = vi.fn((projectId: number): Promise<FunnelResponse> => {
      if (projectId === 1) {
        p1FunnelCount += 1
        if (p1FunnelCount === 1) {
          return new Promise<FunnelResponse>((resolve) => {
            resolveP1Funnel = resolve
          })
        }
        return new Promise<FunnelResponse>((_resolve, reject) => {
          rejectP1Funnel = reject
        })
      }
      return Promise.resolve({
        order_type: 'ordered',
        window_seconds: 604_800,
        steps: [
          {
            step_index: 0,
            event: '$pageview',
            name: 'P2 Visited',
            count: 500,
            conversion_rate_from_start: 1,
            conversion_rate_from_previous: 1,
          },
          {
            step_index: 1,
            event: 'signup',
            name: 'P2 Activated',
            count: 400,
            conversion_rate_from_start: 0.8,
            conversion_rate_from_previous: 0.8,
          },
        ],
        breakdowns: [],
      })
    })

    // --- Part B: RetentionView mid-submit deadlock & late resolve/reject isolation ---
    let resolveP1Retention: ((res: RetentionResponse) => void) | null = null
    let rejectP1Retention: ((err: Error) => void) | null = null
    let p1RetentionCount = 0

    const queryRetention = vi.fn((projectId: number): Promise<RetentionResponse> => {
      if (projectId === 1) {
        p1RetentionCount += 1
        if (p1RetentionCount === 1) {
          return new Promise<RetentionResponse>((resolve) => {
            resolveP1Retention = resolve
          })
        }
        return new Promise<RetentionResponse>((_resolve, reject) => {
          rejectP1Retention = reject
        })
      }
      return Promise.resolve({
        target_event: '$pageview',
        returning_event: '$pageview',
        period: 'day',
        retention_type: 'first_time',
        window_type: 'fixed',
        cohorts: [{ date: '2026-06-02', size: 200, counts: [200, 150], percentages: [100, 75] }],
      })
    })

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      queryFunnel,
      queryRetention,
    })

    try {
      // Mount FunnelsView under StrictMode
      const funnelHost = document.createElement('div')
      document.body.appendChild(funnelHost)
      const funnelRoot = createRoot(funnelHost)
      const funnelHistory = createMemoryHistory({ initialEntries: ['/funnels'] })
      try {
        await act(async () => {
          funnelRoot.render(
            <StrictMode>
              <DashboardApp client={client} history={funnelHistory} />
            </StrictMode>,
          )
        })
        await waitFor(() => {
          expect(funnelHost.textContent).toContain('Funnel Builder')
        })

        // Edit draft on P1 and submit slow deferred queryFunnel(1)
        await setInputValue(
          funnelHost.querySelector<HTMLInputElement>('#funnel-breakdown')!,
          'p1_secret_segment',
        )
        await submitForm(funnelHost.querySelector<HTMLFormElement>('form')!)

        await waitFor(() => {
          expect(resolveP1Funnel).not.toBeNull()
          expect(findButtonByText(funnelHost, 'Run Funnel').disabled).toBe(true)
        })

        // Switch P1 -> P2 while P1 funnel submission is STILL pending
        await setSelectValue(funnelHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

        await waitFor(() => {
          const p2Btn = findButtonByText(funnelHost, 'Run Funnel')
          expect(p2Btn.disabled).toBe(false)
          expect(funnelHost.querySelector<HTMLInputElement>('#funnel-breakdown')!.value).toBe('')
        })

        // Submit P2 funnel immediately while P1 is still in flight
        await submitForm(funnelHost.querySelector<HTMLFormElement>('form')!)
        await waitFor(() => {
          expect(queryFunnel).toHaveBeenCalledWith(2, expect.anything(), expect.objectContaining({signal:expect.anything()}))
          expect(funnelHost.textContent).toContain('P2 Activated')
          expect(funnelHost.textContent).toContain('80.0%')
        })

        // Resolve P1's stale promise while P2 is active -> must NOT pollute P2
        await act(async () => {
          resolveP1Funnel!({
            order_type: 'ordered',
            window_seconds: 604_800,
            steps: [
              {
                step_index: 0,
                event: '$pageview',
                name: 'P1_STALE_STEP_DO_NOT_LEAK',
                count: 100,
                conversion_rate_from_start: 1,
                conversion_rate_from_previous: 1,
              },
              {
                step_index: 1,
                event: 'signup',
                name: 'P1_STALE_CONVERTED',
                count: 10,
                conversion_rate_from_start: 0.1,
                conversion_rate_from_previous: 0.1,
              },
            ],
            breakdowns: [],
          })
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })

        expect(funnelHost.textContent).toContain('P2 Activated')
        expect(funnelHost.textContent).not.toContain('P1_STALE_STEP_DO_NOT_LEAK')

        // Trigger a slow rejecting P1 funnel, switch to P2, then reject P1
        await setSelectValue(funnelHost.querySelector<HTMLSelectElement>('#project-switcher')!, '1')
        await submitForm(funnelHost.querySelector<HTMLFormElement>('form')!)
        await waitFor(() => {
          expect(rejectP1Funnel).not.toBeNull()
        })

        await setSelectValue(funnelHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')
        expect(findButtonByText(funnelHost, 'Run Funnel').disabled).toBe(false)

        await act(async () => {
          rejectP1Funnel!(
            new ApiError({ status: 500, code: 'err', message: 'P1 Delayed Funnel Crash' }),
          )
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        expect(funnelHost.textContent).not.toContain('P1 Delayed Funnel Crash')
      } finally {
        await act(async () => {
          funnelRoot.unmount()
        })
        funnelHost.remove()
      }

      // Mount RetentionView under StrictMode
      globalThis.localStorage.clear()
      const retHost = document.createElement('div')
      document.body.appendChild(retHost)
      const retRoot = createRoot(retHost)
      const retHistory = createMemoryHistory({ initialEntries: ['/retention'] })
      try {
        await act(async () => {
          retRoot.render(
            <StrictMode>
              <DashboardApp client={client} history={retHistory} />
            </StrictMode>,
          )
        })
        await waitFor(() => {
          expect(retHost.textContent).toContain('Retention Query')
        })

        await setInputValue(
          retHost.querySelector<HTMLInputElement>('#ret-target-event')!,
          'p1_secret_entry',
        )
        await submitForm(retHost.querySelector<HTMLFormElement>('form')!)

        await waitFor(() => {
          expect(resolveP1Retention).not.toBeNull()
          expect(findButtonByText(retHost, 'Compute Retention').disabled).toBe(true)
        })

        // Switch P1 -> P2 while P1 retention query is STILL pending
        await setSelectValue(retHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

        await waitFor(() => {
          const p2Btn = findButtonByText(retHost, 'Compute Retention')
          expect(p2Btn.disabled).toBe(false)
          expect(retHost.querySelector<HTMLInputElement>('#ret-target-event')!.value).toBe(
            '$pageview',
          )
        })

        // Submit P2 retention immediately while P1 is still in flight
        await submitForm(retHost.querySelector<HTMLFormElement>('form')!)
        await waitFor(() => {
          expect(queryRetention).toHaveBeenCalledWith(2, expect.anything(), expect.objectContaining({signal:expect.anything()}))
          expect(retHost.textContent).toContain('2026-06-02')
          expect(retHost.textContent).toContain('75.0%')
        })

        // Resolve P1's stale retention promise -> must NOT pollute P2
        await act(async () => {
          resolveP1Retention!({
            target_event: 'p1_secret_entry',
            returning_event: 'p1_secret_entry',
            period: 'day',
            retention_type: 'first_time',
            window_type: 'fixed',
            cohorts: [{ date: '2026-01-01', size: 999, counts: [999, 10], percentages: [100, 1] }],
          })
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })

        expect(retHost.textContent).toContain('2026-06-02')
        expect(retHost.textContent).not.toContain('2026-01-01')

        // Trigger a slow rejecting P1 retention query, switch to P2, then reject P1
        await setSelectValue(retHost.querySelector<HTMLSelectElement>('#project-switcher')!, '1')
        await submitForm(retHost.querySelector<HTMLFormElement>('form')!)
        await waitFor(() => {
          expect(rejectP1Retention).not.toBeNull()
        })

        await setSelectValue(retHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')
        expect(findButtonByText(retHost, 'Compute Retention').disabled).toBe(false)

        await act(async () => {
          rejectP1Retention!(
            new ApiError({ status: 500, code: 'err', message: 'P1 Delayed Retention Crash' }),
          )
          await Promise.resolve()
        })
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
        })
        expect(retHost.textContent).not.toContain('P1 Delayed Retention Crash')
      } finally {
        await act(async () => {
          retRoot.unmount()
        })
        retHost.remove()
      }

      expect(unhandled).toHaveLength(0)
      expect(consoleErrorCalls).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('FIX-C3 (FlagsView) & OverviewView/AcquisitionView: Switching projects resets flag filters/include_deleted, Overview trends/search, and Acquisition tab/search under StrictMode', async () => {
    const consoleErrorCalls: unknown[][] = []
    const origConsoleError = console.error.bind(console)
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleErrorCalls.push(args)
      origConsoleError(...args)
    })

    const projectTwo: ProjectRecord = { ...DEFAULT_PROJECT, id: 2, name: 'Beta Growth' }
    const p1Flag: FeatureFlag = {
      ...DEFAULT_FLAGS[0]!,
      id: 11,
      project_id: 1,
      key: 'p1_secret_checkout',
      name: 'P1 Secret Checkout',
    }
    const p2Flag: FeatureFlag = {
      ...DEFAULT_FLAGS[0]!,
      id: 22,
      project_id: 2,
      key: 'p2_billing_rollout',
      name: 'P2 Billing Rollout',
    }

    const p2FlagsCalls: Array<{ readonly include_deleted: boolean | undefined }> = []
    const listFlags = vi.fn(async (pid: number, params?: { readonly include_deleted?: boolean }) => {
      if (pid === 2) {
        p2FlagsCalls.push({ include_deleted: params?.include_deleted })
      }
      return { flags: pid === 1 ? [p1Flag] : [p2Flag] }
    })

    const getOverview = vi.fn(async (pid: number): Promise<OverviewResponse> => ({
      ...DEFAULT_OVERVIEW,
      top_events:
        pid === 1
          ? [{ event: 'p1_exclusive_click', count: 500 }]
          : [{ event: 'p2_upgrade_completed', count: 900 }],
    }))

    const postTrends = vi.fn(async () => ({
      event: 'p1_exclusive_click',
      interval: 'day' as const,
      math: 'total' as const,
      labels: ['2026-05-30'],
      series: [{ breakdown_value: 'p1_trend_series', data: [42], total: 42 }],
    }))

    const getAcquisition = vi.fn(async (pid: number): Promise<AcquisitionResponse> => ({
      ...DEFAULT_ACQUISITION,
      utm_sources:
        pid === 1
          ? [{ value: 'p1_partner_campaign', events: 400, new_persons: 120, share_pct: 100 }]
          : [{ value: 'p2_organic_search', events: 700, new_persons: 310, share_pct: 100 }],
      referrers:
        pid === 1
          ? [{ value: 'p1_only_referrer.test', events: 200, new_persons: 80, share_pct: 100 }]
          : [{ value: 'p2_docs_referrer.test', events: 350, new_persons: 140, share_pct: 100 }],
    }))

    const client = createMockApiClient({
      listProjects: vi.fn(async () => ({ projects: [DEFAULT_PROJECT, projectTwo] })),
      listFlags,
      getOverview,
      postTrends,
      getAcquisition,
    })

    // --- Part A: FlagsView search + include_deleted reset ---
    const flagsHost = document.createElement('div')
    document.body.appendChild(flagsHost)
    const flagsRoot = createRoot(flagsHost)
    const flagsHistory = createMemoryHistory({ initialEntries: ['/flags'] })
    try {
      await act(async () => {
        flagsRoot.render(
          <StrictMode>
            <DashboardApp client={client} history={flagsHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(flagsHost.textContent).toContain('p1_secret_checkout')
      })

      await setInputValue(
        flagsHost.querySelector<HTMLInputElement>('#flags-search')!,
        'p1_secret_checkout',
      )
      const includeDeletedCheckbox = flagsHost.querySelector<HTMLInputElement>(
        'input[type="checkbox"]',
      )!
      await clickElement(includeDeletedCheckbox)

      await waitFor(() => {
        expect(listFlags).toHaveBeenCalledWith(
          1,
          { include_deleted: true },
          expect.anything(),
        )
      })

      await setSelectValue(flagsHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

      await waitFor(() => {
        expect(flagsHost.textContent).toContain('p2_billing_rollout')
        expect(p2FlagsCalls.length).toBeGreaterThanOrEqual(1)
      })

      for (const call of p2FlagsCalls) {
        expect(call.include_deleted).toBe(false)
      }
      expect(flagsHost.querySelector<HTMLInputElement>('#flags-search')!.value).toBe('')
      expect(flagsHost.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(
        false,
      )
      expect(flagsHost.textContent).not.toContain('No feature flags found')
    } finally {
      await act(async () => {
        flagsRoot.unmount()
      })
      flagsHost.remove()
    }

    // --- Part B: OverviewView Top Event click + Trends + DataTable search reset ---
    globalThis.localStorage.clear()
    const overviewHost = document.createElement('div')
    document.body.appendChild(overviewHost)
    const overviewRoot = createRoot(overviewHost)
    const overviewHistory = createMemoryHistory({ initialEntries: ['/overview'] })
    try {
      await act(async () => {
        overviewRoot.render(
          <StrictMode>
            <DashboardApp client={client} history={overviewHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(overviewHost.textContent).toContain('p1_exclusive_click')
      })

      await clickElement(findButtonByText(overviewHost, 'p1_exclusive_click'))
      expect(overviewHost.querySelector<HTMLInputElement>('#trend-event')!.value).toBe(
        'p1_exclusive_click',
      )

      await submitForm(
        overviewHost.querySelector<HTMLInputElement>('#trend-event')!.closest('form')!,
      )
      await waitFor(() => {
        expect(overviewHost.textContent).toContain('p1_trend_series')
      })

      const topEventsSearch = overviewHost.querySelector<HTMLInputElement>(
        'input[placeholder="Filter events…"]',
      )!
      await setInputValue(topEventsSearch, 'p1_exclusive')

      await setSelectValue(
        overviewHost.querySelector<HTMLSelectElement>('#project-switcher')!,
        '2',
      )

      await waitFor(() => {
        expect(overviewHost.textContent).toContain('p2_upgrade_completed')
      })

      expect(overviewHost.querySelector<HTMLInputElement>('#trend-event')!.value).toBe('')
      expect(overviewHost.textContent).not.toContain('p1_trend_series')
      expect(
        overviewHost.querySelector<HTMLInputElement>('input[placeholder="Filter events…"]')!.value,
      ).toBe('')
    } finally {
      await act(async () => {
        overviewRoot.unmount()
      })
      overviewHost.remove()
    }

    // --- Part C: AcquisitionView activeTab + DataTable search reset ---
    globalThis.localStorage.clear()
    const acqHost = document.createElement('div')
    document.body.appendChild(acqHost)
    const acqRoot = createRoot(acqHost)
    const acqHistory = createMemoryHistory({ initialEntries: ['/acquisition'] })
    try {
      await act(async () => {
        acqRoot.render(
          <StrictMode>
            <DashboardApp client={client} history={acqHistory} />
          </StrictMode>,
        )
      })
      await waitFor(() => {
        expect(acqHost.textContent).toContain('p1_partner_campaign')
      })

      await clickElement(findButtonByText(acqHost, 'Referrers'))
      await waitFor(() => {
        expect(acqHost.textContent).toContain('p1_only_referrer.test')
      })

      const acqSearch = acqHost.querySelector<HTMLInputElement>(
        'input[placeholder="Filter values…"]',
      )!
      await setInputValue(acqSearch, 'p1_only_referrer')

      await setSelectValue(acqHost.querySelector<HTMLSelectElement>('#project-switcher')!, '2')

      await waitFor(() => {
        expect(acqHost.textContent).toContain('p2_organic_search')
      })

      expect(
        acqHost.querySelector<HTMLInputElement>('input[placeholder="Filter values…"]')!.value,
      ).toBe('')
      expect(findButtonByText(acqHost, 'UTM Sources').getAttribute('aria-selected')).toBe('true')
    } finally {
      await act(async () => {
        acqRoot.unmount()
      })
      acqHost.remove()
    }

    expect(consoleErrorCalls).toEqual([])
  })
})
