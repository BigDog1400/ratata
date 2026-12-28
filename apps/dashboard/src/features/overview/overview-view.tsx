import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type {
  BreakdownType,
  TimeInterval,
  TopEventRow,
  TrendsMath,
  TrendsPostRequest,
  TrendsResponse,
} from '../../api'
import {
  AreaLineChart,
  Badge,
  Button,
  CHART_SERIES_PALETTE,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type {
  ChartSeries,
  DateRangeValue,
  LegendSummaryMode,
  SemanticTone,
  SeriesChartMode,
} from '../../components'
import {
  computeDauMauStickiness,
  evaluateServerHealth,
  formatBytes,
  formatCompactNumber,
  formatPercent,
  formatUsd,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'
import {
  EventCombobox,
  PropertyFilterBuilder,
  WorkspaceSplitLayout,
  serializeAnalyticsFilters,
} from '../analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'

interface TopEventTableRow extends TopEventRow {
  readonly sharePct: number
}

interface TrendMetricDraft {
  readonly id: string
  readonly letter: string
  readonly event: string
  readonly math: TrendsMath
  readonly mathProperty: string
  readonly groupIndex: string
}

interface SavedTrendReport {
  readonly id: string
  readonly title: string
  readonly interval: TimeInterval
  readonly chartMode: SeriesChartMode
  readonly cumulative: boolean
  readonly metrics: readonly TrendMetricDraft[]
  readonly breakdown: string
  readonly breakdownType: BreakdownType
  readonly updatedAt: string
}

const topEventColumnHelper = createV9ColumnHelper<TopEventTableRow>()

const METRIC_LETTERS = ['A', 'B', 'C', 'D', 'E'] as const

const MATH_REQUIRES_PROPERTY = new Set<TrendsMath>(['sum', 'avg', 'min', 'max', 'p50', 'p90', 'p99'])

const TRENDS_MATH_OPTIONS: readonly { readonly value: TrendsMath; readonly label: string }[] = [
  { value: 'total', label: 'Total Events' },
  { value: 'unique_users', label: 'Unique Users (DAU)' },
  { value: 'unique_groups', label: 'Unique Groups' },
  { value: 'sum', label: 'Property Sum' },
  { value: 'avg', label: 'Property Average' },
  { value: 'min', label: 'Property Min' },
  { value: 'max', label: 'Property Max' },
  { value: 'p50', label: 'Property P50' },
  { value: 'p90', label: 'Property P90' },
  { value: 'p99', label: 'Property P99' },
]

function savedTrendsKey(projectId: number): string {
  return `ratata:saved-trends:${projectId}`
}

function loadSavedTrends(projectId: number): SavedTrendReport[] {
  try {
    const raw = globalThis.localStorage?.getItem(savedTrendsKey(projectId))
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.slice(0, 20) as SavedTrendReport[]
  } catch {
    return []
  }
}

function persistSavedTrends(projectId: number, items: readonly SavedTrendReport[]): void {
  try {
    globalThis.localStorage?.setItem(savedTrendsKey(projectId), JSON.stringify(items.slice(0, 20)))
    globalThis.dispatchEvent(new Event('ratata:favorites-updated'))
  } catch {
    // Ignore storage quota errors
  }
}

function healthTone(severity: 'healthy' | 'warning' | 'critical'): SemanticTone {
  if (severity === 'critical') return 'danger'
  if (severity === 'warning') return 'warning'
  return 'success'
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
}

function formatFiniteFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return '—'
  }
  const fixed = value.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed
}

function createInitialMetric(letter: string): TrendMetricDraft {
  return {
    id: `metric-${letter}`,
    letter,
    event: '',
    math: 'total',
    mathProperty: '',
    groupIndex: '0',
  }
}

interface CombinedTrendsResult {
  readonly projectId: number
  readonly labels: readonly string[]
  readonly series: readonly ChartSeries[]
  readonly responseCount: number
}

type InspectorTab = 'query' | 'chart' | 'saved'

export function OverviewView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) {
    return null
  }
  return <OverviewViewContent key={activeProjectId} projectId={activeProjectId} />
}

interface OverviewViewContentProps {
  readonly projectId: number
}

function OverviewViewContent({ projectId }: OverviewViewContentProps) {
  const api = useApiClient()
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createDefaultDateRange('-30d'))
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('query')

  const [metrics, setMetrics] = useState<readonly TrendMetricDraft[]>(() => [
    createInitialMetric('A'),
  ])
  const [trendInterval, setTrendInterval] = useState<TimeInterval>('day')
  const [trendBreakdown, setTrendBreakdown] = useState('')
  const [trendBreakdownType, setTrendBreakdownType] = useState<BreakdownType>('event')
  const [filters, setFilters] = useState<readonly PropertyFilterDraft[]>([])

  const [chartMode, setChartMode] = useState<SeriesChartMode>('area')
  const [cumulative, setCumulative] = useState(false)
  const [legendSummaryMode, setLegendSummaryMode] = useState<LegendSummaryMode>('total')
  const [enableZoom, setEnableZoom] = useState(true)

  const [isRunningTrends, setIsRunningTrends] = useState(false)
  const [trendsError, setTrendsError] = useState<unknown>(null)
  const [trendsResult, setTrendsResult] = useState<CombinedTrendsResult | null>(null)
  const [saveTitle, setSaveTitle] = useState('')
  const [savedReports, setSavedReports] = useState<readonly SavedTrendReport[]>(() =>
    loadSavedTrends(projectId),
  )

  const mountedRef = useRef(true)
  const runIdRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const rangeParams = useMemo(() => dateRangeToQueryParams(dateRange), [dateRange])

  const overviewQuery = useQuery({
    queryKey: queryKeys.overview(projectId, rangeParams),
    queryFn: ({ signal }) => api.getOverview(projectId, rangeParams, { signal }),
  })

  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => api.getAdminHealth({ signal }),
    staleTime: 15_000,
  })

  const topEventSuggestions = useMemo(
    () => (overviewQuery.data?.top_events ?? []).map((row) => row.event),
    [overviewQuery.data?.top_events],
  )

  const updateMetric = useCallback((idx: number, patch: Partial<TrendMetricDraft>) => {
    setMetrics((prev) => prev.map((m, i) => (i === idx ? { ...m, ...patch } : m)))
  }, [])

  const addMetric = () => {
    setMetrics((prev) => {
      if (prev.length >= METRIC_LETTERS.length) return prev
      const letter = METRIC_LETTERS[prev.length]!
      return [...prev, createInitialMetric(letter)]
    })
  }

  const removeMetric = (idx: number) => {
    setMetrics((prev) => {
      if (prev.length <= 1) return prev
      return prev
        .filter((_, i) => i !== idx)
        .map((m, i) => ({ ...m, letter: METRIC_LETTERS[i] ?? String(i + 1) }))
    })
  }

  const runMetrics = useCallback(
    async (targetMetrics: readonly TrendMetricDraft[], opts?: {
      readonly interval?: TimeInterval
      readonly breakdown?: string
      readonly breakdownType?: BreakdownType
      readonly filterDrafts?: readonly PropertyFilterDraft[]
    }) => {
      const currentRunId = runIdRef.current + 1
      runIdRef.current = currentRunId
      setIsRunningTrends(true)
      setTrendsError(null)

      const interval = opts?.interval ?? trendInterval
      const breakdown = (opts?.breakdown ?? trendBreakdown).trim()
      const breakdownType = opts?.breakdownType ?? trendBreakdownType
      const serializedFilters = serializeAnalyticsFilters(opts?.filterDrafts ?? filters)

      try {
        const responses: TrendsResponse[] = await Promise.all(
          targetMetrics.map((metric) => {
            const trimmedEvent = metric.event.trim()
            const trimmedMathProp = metric.mathProperty.trim()
            const payload: TrendsPostRequest = {
              ...rangeParams,
              interval,
              math: metric.math,
              ...(trimmedEvent.length > 0 ? { event: trimmedEvent } : {}),
              ...(MATH_REQUIRES_PROPERTY.has(metric.math) && trimmedMathProp.length > 0
                ? { math_property: trimmedMathProp }
                : {}),
              ...(metric.math === 'unique_groups'
                ? { math_group_type_index: Math.max(0, Math.min(4, Number(metric.groupIndex) || 0)) }
                : {}),
              ...(breakdown.length > 0
                ? { breakdown, breakdown_type: breakdownType }
                : {}),
              ...(serializedFilters.length > 0 ? { filters: serializedFilters } : {}),
            }
            return api.postTrends(projectId, payload)
          }),
        )

        if (!mountedRef.current || runIdRef.current !== currentRunId) {
          return
        }

        const mergedLabels = responses[0]?.labels ?? []
        const mergedSeries: ChartSeries[] = []
        let colorIdx = 0
        responses.forEach((resp, mIdx) => {
          const metric = targetMetrics[mIdx]
          const baseName =
            targetMetrics.length > 1
              ? `${metric?.letter ?? mIdx + 1}: ${resp.event ?? 'All events'}`
              : (resp.event ?? 'All events')
          resp.series.forEach((s) => {
            const label =
              s.breakdown_value !== undefined && s.breakdown_value.length > 0
                ? targetMetrics.length > 1
                  ? `${baseName} · ${s.breakdown_value}`
                  : s.breakdown_value
                : baseName
            mergedSeries.push({
              label,
              values: s.data,
              color: CHART_SERIES_PALETTE[colorIdx % CHART_SERIES_PALETTE.length],
            })
            colorIdx += 1
          })
        })

        setTrendsResult({
          projectId,
          labels: mergedLabels,
          series: mergedSeries,
          responseCount: responses.length,
        })
      } catch (err) {
        if (!mountedRef.current || runIdRef.current !== currentRunId) {
          return
        }
        setTrendsError(err)
      } finally {
        if (mountedRef.current && runIdRef.current === currentRunId) {
          setIsRunningTrends(false)
        }
      }
    },
    [api, projectId, rangeParams, trendInterval, trendBreakdown, trendBreakdownType, filters],
  )

  const handleSaveReport = () => {
    const firstEvent = metrics[0]?.event.trim() || 'All events'
    const title = saveTitle.trim() || `${firstEvent} (${trendInterval})`
    const nextReport: SavedTrendReport = {
      id: `trend-${Date.now()}`,
      title,
      interval: trendInterval,
      chartMode,
      cumulative,
      metrics,
      breakdown: trendBreakdown,
      breakdownType: trendBreakdownType,
      updatedAt: new Date().toISOString(),
    }
    const nextList = [nextReport, ...savedReports]
    setSavedReports(nextList)
    setSaveTitle('')
    persistSavedTrends(projectId, nextList)
  }

  const handleLoadReport = (report: SavedTrendReport) => {
    setMetrics(report.metrics)
    setTrendInterval(report.interval)
    setChartMode(report.chartMode)
    setCumulative(report.cumulative)
    setTrendBreakdown(report.breakdown)
    setTrendBreakdownType(report.breakdownType)
    setInspectorTab('query')
    void runMetrics(report.metrics, {
      interval: report.interval,
      breakdown: report.breakdown,
      breakdownType: report.breakdownType,
    })
  }

  const handleDeleteReport = (id: string) => {
    const nextList = savedReports.filter((item) => item.id !== id)
    setSavedReports(nextList)
    persistSavedTrends(projectId, nextList)
  }

  const topEventRows = useMemo<readonly TopEventTableRow[]>(() => {
    const overview = overviewQuery.data
    if (overview === undefined) return []
    const denom = Math.max(1, overview.total_events)
    return overview.top_events.map((row) => ({
      ...row,
      sharePct: overview.total_events > 0 ? (row.count / denom) * 100 : 0,
    }))
  }, [overviewQuery.data])

  const topEventColumns = useMemo(
    () =>
      topEventColumnHelper.columns([
        topEventColumnHelper.accessor('event', {
          header: 'Event Name',
          cell: (info) => (
            <button
              type="button"
              onClick={() => {
                updateMetric(0, { event: info.getValue() })
                setInspectorTab('query')
              }}
              title="Load event into Metric A"
              className="cursor-pointer font-mono text-xs font-medium hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]"
              style={{ color: 'var(--accent-fg)' }}
              translate="no"
            >
              {info.getValue()}
            </button>
          ),
        }),
        topEventColumnHelper.accessor('count', {
          header: 'Events',
          cell: (info) => (
            <span className="font-mono tabular-nums">{formatCompactNumber(info.getValue())}</span>
          ),
        }),
        topEventColumnHelper.accessor('sharePct', {
          header: 'Share',
          cell: (info) => (
            <div className="flex items-center gap-2">
              <div
                className="h-1.5 w-20 overflow-hidden rounded-full"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${clampPercent(info.getValue()).toFixed(1)}%`,
                    backgroundColor: 'var(--accent)',
                  }}
                />
              </div>
              <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                {formatPercent(info.getValue())}
              </span>
            </div>
          ),
        }),
      ]),
    [updateMetric],
  )

  const dauLabels = useMemo(
    () => (overviewQuery.data?.dau_series ?? []).map((pt) => pt.date),
    [overviewQuery.data?.dau_series],
  )

  const dauSeries = useMemo<readonly ChartSeries[]>(
    () =>
      overviewQuery.data !== undefined
        ? [
            {
              label: 'Daily Active Users',
              values: overviewQuery.data.dau_series.map((pt) => pt.count),
              color: CHART_SERIES_PALETTE[0],
            },
          ]
        : [],
    [overviewQuery.data],
  )

  const activeTrendsData =
    trendsResult !== null && trendsResult.projectId === projectId ? trendsResult : null

  const healthAssessment =
    healthQuery.data !== undefined ? evaluateServerHealth(healthQuery.data) : null

  const inspectorPanel = (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void runMetrics(metrics)
      }}
      className="flex h-full min-h-0 flex-col"
    >
      <div
        className="flex shrink-0 flex-col gap-2 border-b px-3 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <h2
          className="px-0.5 text-[11px] font-semibold tracking-wider uppercase"
          style={{ color: 'var(--text-muted)' }}
        >
          Trends Explorer
        </h2>
        <div className="rt-segmented w-full" role="tablist" aria-label="Trends inspector tabs">
          {(
            [
              { id: 'query', label: 'Query' },
              { id: 'chart', label: 'Chart' },
              { id: 'saved', label: `Saved (${savedReports.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={inspectorTab === tab.id}
              data-active={inspectorTab === tab.id ? 'true' : undefined}
              onClick={() => setInspectorTab(tab.id)}
              className="rt-segmented-btn flex-1 text-center"
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="rt-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-4">
        {inspectorTab === 'query' ? (
          <>
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span
                  className="text-[11px] font-semibold tracking-wider uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  Metrics ({metrics.length}/{METRIC_LETTERS.length})
                </span>
                <button
                  type="button"
                  disabled={metrics.length >= METRIC_LETTERS.length}
                  onClick={addMetric}
                  className="rt-btn-ghost rounded-md px-2 py-1 text-xs font-medium disabled:opacity-40"
                >
                  + Metric
                </button>
              </div>

              <div className="space-y-2">
                {metrics.map((metric, idx) => {
                  const isFirst = idx === 0
                  const color = CHART_SERIES_PALETTE[idx % CHART_SERIES_PALETTE.length]!
                  return (
                    <div
                      key={metric.id}
                      className="space-y-2 rounded-md p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span
                            className="inline-flex h-4 w-4 items-center justify-center rounded text-[10px] font-semibold"
                            style={{
                              backgroundColor: color,
                              color: '#ffffff',
                            }}
                          >
                            {metric.letter}
                          </span>
                          <label
                            htmlFor={isFirst ? 'trend-event' : `trend-event-${metric.letter}`}
                            className="text-xs font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            Event
                          </label>
                        </div>
                        {metrics.length > 1 ? (
                          <button
                            type="button"
                            aria-label={`Remove metric ${metric.letter}`}
                            onClick={() => removeMetric(idx)}
                            className="rt-btn-ghost rounded p-1"
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              aria-hidden="true"
                            >
                              <path d="M4 4l8 8M12 4l-8 8" />
                            </svg>
                          </button>
                        ) : null}
                      </div>

                      <EventCombobox
                        id={isFirst ? 'trend-event' : `trend-event-${metric.letter}`}
                        name={isFirst ? 'trend-event' : `trend-event-${metric.letter}`}
                        ariaLabel={isFirst ? 'Event Name' : `Metric ${metric.letter} event`}
                        value={metric.event}
                        onChange={(val) => updateMetric(idx, { event: val })}
                        suggestions={topEventSuggestions}
                        placeholder="All events (or select…)"
                        allowEmpty
                        emptyLabel="All events"
                      />

                      <FieldLabel
                        htmlFor={isFirst ? 'trend-math' : `trend-math-${metric.letter}`}
                        label="Aggregation"
                      >
                        <select
                          id={isFirst ? 'trend-math' : `trend-math-${metric.letter}`}
                          className="rt-input w-full py-1 text-xs"
                          value={metric.math}
                          onChange={(event) =>
                            updateMetric(idx, { math: event.target.value as TrendsMath })
                          }
                        >
                          {TRENDS_MATH_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </FieldLabel>

                      {MATH_REQUIRES_PROPERTY.has(metric.math) ? (
                        <FieldLabel
                          htmlFor={isFirst ? 'trend-math-prop' : `trend-math-prop-${metric.letter}`}
                          label="Math Property"
                        >
                          <input
                            id={isFirst ? 'trend-math-prop' : `trend-math-prop-${metric.letter}`}
                            name={isFirst ? 'trend-math-prop' : `trend-math-prop-${metric.letter}`}
                            type="text"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder="e.g. amount_usd…"
                            className="rt-input w-full py-1 font-mono text-xs"
                            value={metric.mathProperty}
                            onChange={(event) =>
                              updateMetric(idx, { mathProperty: event.target.value })
                            }
                          />
                        </FieldLabel>
                      ) : metric.math === 'unique_groups' ? (
                        <FieldLabel
                          htmlFor={isFirst ? 'trend-group-idx' : `trend-group-idx-${metric.letter}`}
                          label="Group Type Index"
                        >
                          <select
                            id={isFirst ? 'trend-group-idx' : `trend-group-idx-${metric.letter}`}
                            className="rt-input w-full py-1 text-xs"
                            value={metric.groupIndex}
                            onChange={(event) =>
                              updateMetric(idx, { groupIndex: event.target.value })
                            }
                          >
                            {[0, 1, 2, 3, 4].map((groupIdx) => (
                              <option key={groupIdx} value={String(groupIdx)}>
                                Group {groupIdx}
                              </option>
                            ))}
                          </select>
                        </FieldLabel>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
              <PropertyFilterBuilder
                projectId={projectId}
                filters={filters}
                onChange={setFilters}
                emptyHint="Narrow results by event, person, group, or cohort."
              />
            </div>

            <div
              className="space-y-2.5 border-t pt-4"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              <span
                className="block text-[11px] font-semibold tracking-wider uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Breakdown
              </span>
              <FieldLabel htmlFor="trend-breakdown" label="Property">
                <input
                  id="trend-breakdown"
                  name="trend-breakdown"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Optional (e.g. plan)…"
                  className="rt-input w-full py-1 font-mono text-xs"
                  value={trendBreakdown}
                  onChange={(event) => setTrendBreakdown(event.target.value)}
                />
              </FieldLabel>
              <FieldLabel htmlFor="trend-breakdown-type" label="Scope">
                <select
                  id="trend-breakdown-type"
                  className="rt-input w-full py-1 text-xs"
                  value={trendBreakdownType}
                  onChange={(event) => setTrendBreakdownType(event.target.value as BreakdownType)}
                >
                  <option value="event">Event property</option>
                  <option value="person">Person property</option>
                  <option value="group">Group property</option>
                  <option value="cohort">Cohort</option>
                </select>
              </FieldLabel>
            </div>
          </>
        ) : inspectorTab === 'chart' ? (
          <div className="space-y-4">
            <FieldLabel htmlFor="trend-chart-mode-inspector" label="Visualization">
              <select
                id="trend-chart-mode-inspector"
                className="rt-input w-full text-xs"
                value={chartMode}
                onChange={(event) => setChartMode(event.target.value as SeriesChartMode)}
              >
                <option value="area">Area chart</option>
                <option value="line">Line chart</option>
                <option value="bar">Bar chart</option>
                <option value="stacked_bar">Stacked bar</option>
              </select>
            </FieldLabel>

            <FieldLabel htmlFor="trend-legend-summary" label="Legend Summary">
              <select
                id="trend-legend-summary"
                className="rt-input w-full text-xs"
                value={legendSummaryMode}
                onChange={(event) => setLegendSummaryMode(event.target.value as LegendSummaryMode)}
              >
                <option value="total">Sum across range</option>
                <option value="latest">Latest period value</option>
                <option value="avg">Average per period</option>
                <option value="none">Hide summary value</option>
              </select>
            </FieldLabel>

            <label
              className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              <span>Cumulative sum</span>
              <input
                type="checkbox"
                checked={cumulative}
                onChange={(event) => setCumulative(event.target.checked)}
              />
            </label>

            <label
              className="flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-2 text-xs"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              <span>Interactive timeline zoom</span>
              <input
                type="checkbox"
                checked={enableZoom}
                onChange={(event) => setEnableZoom(event.target.checked)}
              />
            </label>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="space-y-2">
              <FieldLabel htmlFor="trend-save-title" label="Save current query">
                <div className="flex items-center gap-1.5">
                  <input
                    id="trend-save-title"
                    name="trend-save-title"
                    type="text"
                    autoComplete="off"
                    placeholder="Report name…"
                    className="rt-input min-w-0 flex-1 py-1 text-xs"
                    value={saveTitle}
                    onChange={(event) => setSaveTitle(event.target.value)}
                  />
                  <Button size="sm" variant="secondary" onClick={handleSaveReport}>
                    Save
                  </Button>
                </div>
              </FieldLabel>
            </div>

            {savedReports.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                No saved reports for this project yet. Save a configuration to pin it in the sidebar.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {savedReports.map((report) => (
                  <li
                    key={report.id}
                    className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => handleLoadReport(report)}
                      className="min-w-0 flex-1 truncate text-left text-xs font-medium hover:underline"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {report.title}
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete saved report ${report.title}`}
                      onClick={() => handleDeleteReport(report.id)}
                      className="rt-btn-ghost shrink-0 rounded p-1 text-xs"
                    >
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M4 4l8 8M12 4l-8 8" />
                      </svg>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div
        className="flex shrink-0 items-center gap-2 border-t p-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <Button type="submit" variant="primary" loading={isRunningTrends} className="flex-1">
          Run Trends
        </Button>
      </div>
    </form>
  )

  return (
    <WorkspaceSplitLayout inspector={inspectorPanel} inspectorLabel="Trends query builder">
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <DateRangePicker value={dateRange} onChange={setDateRange} />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="trend-interval" className="sr-only">
            Interval
          </label>
          <select
            id="trend-interval"
            aria-label="Interval"
            className="rt-input py-1 text-xs"
            value={trendInterval}
            onChange={(event) => setTrendInterval(event.target.value as TimeInterval)}
          >
            <option value="day">Daily</option>
            <option value="week">Weekly</option>
            <option value="month">Monthly</option>
          </select>

          <label htmlFor="trend-chart-mode-toolbar" className="sr-only">
            Chart type
          </label>
          <select
            id="trend-chart-mode-toolbar"
            aria-label="Chart type"
            className="rt-input py-1 text-xs"
            value={chartMode}
            onChange={(event) => setChartMode(event.target.value as SeriesChartMode)}
          >
            <option value="area">Area</option>
            <option value="line">Line</option>
            <option value="bar">Bar</option>
            <option value="stacked_bar">Stacked</option>
          </select>

          <button
            type="button"
            aria-pressed={cumulative}
            onClick={() => setCumulative((prev) => !prev)}
            className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors"
            style={{
              backgroundColor: cumulative ? 'var(--accent-soft)' : 'var(--bg-elevated)',
              border: cumulative
                ? '1px solid var(--accent-border)'
                : '1px solid var(--border-default)',
              color: cumulative ? 'var(--accent-fg)' : 'var(--text-secondary)',
            }}
          >
            Cumulative
          </button>
        </div>
      </div>

      <div className="min-w-0 flex-1 space-y-5 p-5">
        {overviewQuery.isPending ? (
          <LoadingState label="Loading project overview…" />
        ) : overviewQuery.isError ? (
          <ErrorBanner
            title="Failed to load overview"
            error={overviewQuery.error}
            onRetry={() => void overviewQuery.refetch()}
          />
        ) : (
          <>
            <div
              className="rt-surface overflow-hidden rounded-lg"
              aria-label="Key product metrics"
            >
              <div
                className="grid grid-cols-2 divide-x divide-y sm:grid-cols-4 lg:grid-cols-7 lg:divide-y-0"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {[
                  { label: 'DAU', value: formatCompactNumber(overviewQuery.data.dau) },
                  { label: 'WAU', value: formatCompactNumber(overviewQuery.data.wau) },
                  { label: 'MAU', value: formatCompactNumber(overviewQuery.data.mau) },
                  {
                    label: 'DAU / MAU',
                    value: formatPercent(
                      computeDauMauStickiness(overviewQuery.data.dau, overviewQuery.data.mau),
                      { isFraction: true },
                    ),
                  },
                  {
                    label: 'Total Events',
                    value: formatCompactNumber(overviewQuery.data.total_events),
                  },
                  {
                    label: 'Persons',
                    value: formatCompactNumber(overviewQuery.data.total_persons),
                  },
                  {
                    label: 'Groups',
                    value: formatCompactNumber(overviewQuery.data.total_groups),
                  },
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    className="px-3.5 py-2.5"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {kpi.label}
                    </div>
                    <div
                      className="mt-0.5 font-mono text-lg font-semibold tracking-tight tabular-nums"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {kpi.value}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {trendsError !== null ? (
              <ErrorBanner title="Trends query failed" error={trendsError} />
            ) : null}

            {activeTrendsData !== null ? (
              <section className="rt-surface space-y-3 rounded-lg p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Trends Explorer
                    </h2>
                    <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                      {activeTrendsData.responseCount}{' '}
                      {activeTrendsData.responseCount === 1 ? 'metric' : 'metrics'} ·{' '}
                      {trendInterval === 'week'
                        ? 'Weekly'
                        : trendInterval === 'month'
                          ? 'Monthly'
                          : 'Daily'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setTrendsResult(null)}
                    className="rt-btn-ghost rounded-md px-2 py-1 text-xs"
                  >
                    Reset
                  </button>
                </div>
                <AreaLineChart
                  labels={activeTrendsData.labels}
                  series={activeTrendsData.series}
                  height={280}
                  mode={chartMode}
                  cumulative={cumulative}
                  enableZoom={enableZoom}
                  allowModeSwitch={false}
                  allowCumulativeToggle={false}
                  legendSummaryMode={legendSummaryMode}
                  emptyIllustration="wireframe"
                  emptyMessage="No matching events for this trend query."
                />
              </section>
            ) : null}

            <section className="rt-surface space-y-3 rounded-lg p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Daily Active Users
                  </h2>
                  <p className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                    {overviewQuery.data.from} to {overviewQuery.data.to}
                  </p>
                </div>
                {activeTrendsData === null ? (
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Configure metrics on the right and press Run Trends
                  </span>
                ) : null}
              </div>
              <AreaLineChart
                labels={dauLabels}
                series={dauSeries}
                height={240}
                mode={chartMode}
                cumulative={cumulative}
                enableZoom={enableZoom}
                allowModeSwitch={false}
                allowCumulativeToggle={false}
                legendSummaryMode="latest"
                emptyIllustration="wireframe"
                emptyMessage="No DAU points recorded in this period."
              />
            </section>

            <section className="rt-surface space-y-3 rounded-lg p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Top Events
                  </h2>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Click any event name to load it into Metric A
                  </p>
                </div>
              </div>
              <DataTable
                data={topEventRows}
                columns={topEventColumns}
                initialSorting={[{ id: 'count', desc: true }]}
                searchable
                searchPlaceholder="Filter events…"
                getRowId={(row) => row.event}
                emptyTitle="No events ingested yet"
                emptyDescription="Send events with your public SDK key to see top product activity."
              />
            </section>

            {healthQuery.data !== undefined && healthAssessment !== null ? (
              <section
                aria-label="Server health summary"
                className="rt-surface flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <Badge tone={healthTone(healthAssessment.overall)}>
                    Server {healthAssessment.overall}
                  </Badge>
                  <span className="tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    RAM:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {formatBytes(healthQuery.data.memory.rss_bytes)}
                    </strong>{' '}
                    / {formatBytes(healthQuery.data.memory.limit_bytes)}
                  </span>
                  <span className="tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    Cost:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {formatUsd(healthQuery.data.cost.projected_monthly_usd)}/mo
                    </strong>
                  </span>
                  <span className="tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                    Query P95:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {Number.isFinite(healthQuery.data.query_latency.p95_ms)
                        ? `${formatFiniteFixed(healthQuery.data.query_latency.p95_ms, 1)} ms`
                        : '—'}
                    </strong>
                  </span>
                </div>
                <Link
                  to="/health"
                  className="font-medium hover:underline"
                  style={{ color: 'var(--accent-fg)' }}
                >
                  Inspect Server Health →
                </Link>
              </section>
            ) : null}
          </>
        )}
      </div>
    </WorkspaceSplitLayout>
  )
}
