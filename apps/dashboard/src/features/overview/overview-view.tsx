import { useMemo, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import type {
  BreakdownType,
  TimeInterval,
  TopEventRow,
  TrendsMath,
  TrendsPostRequest,
} from '../../api'
import {
  AreaLineChart,
  Badge,
  Button,
  Card,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  PageHeader,
  StatCard,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type { ChartSeries, DateRangeValue, SemanticTone } from '../../components'
import {
  computeDauMauStickiness,
  evaluateServerHealth,
  formatBytes,
  formatCompactNumber,
  formatPercent,
  formatUsd,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

interface TopEventTableRow extends TopEventRow {
  readonly sharePct: number
}

const topEventColumnHelper = createV9ColumnHelper<TopEventTableRow>()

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

  const [trendEvent, setTrendEvent] = useState('')
  const [trendInterval, setTrendInterval] = useState<TimeInterval>('day')
  const [trendMath, setTrendMath] = useState<TrendsMath>('total')
  const [trendMathProperty, setTrendMathProperty] = useState('')
  const [trendGroupIndex, setTrendGroupIndex] = useState('0')
  const [trendBreakdown, setTrendBreakdown] = useState('')
  const [trendBreakdownType, setTrendBreakdownType] = useState<BreakdownType>('event')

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

  const trendsMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      payload,
    }: {
      readonly projectId: number
      readonly payload: TrendsPostRequest
    }) => api.postTrends(targetProjectId, payload),
  })

  const handleRunTrends = () => {
    const trimmedEvent = trendEvent.trim()
    const trimmedMathProp = trendMathProperty.trim()
    const trimmedBreakdown = trendBreakdown.trim()
    const payload: TrendsPostRequest = {
      ...rangeParams,
      interval: trendInterval,
      math: trendMath,
      ...(trimmedEvent.length > 0 ? { event: trimmedEvent } : {}),
      ...(MATH_REQUIRES_PROPERTY.has(trendMath) && trimmedMathProp.length > 0
        ? { math_property: trimmedMathProp }
        : {}),
      ...(trendMath === 'unique_groups'
        ? { math_group_type_index: Math.max(0, Math.min(4, Number(trendGroupIndex) || 0)) }
        : {}),
      ...(trimmedBreakdown.length > 0
        ? { breakdown: trimmedBreakdown, breakdown_type: trendBreakdownType }
        : {}),
    }
    trendsMutation.mutate({ projectId, payload })
  }

  const topEventRows = useMemo<readonly TopEventTableRow[]>(() => {
    const overview = overviewQuery.data
    if (overview === undefined) {
      return []
    }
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
              onClick={() => setTrendEvent(info.getValue())}
              title="Click to load in Trends query"
              className="cursor-pointer font-mono text-xs font-medium hover:underline"
              style={{ color: 'var(--accent-fg)' }}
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
    [],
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
            },
          ]
        : [],
    [overviewQuery.data],
  )

  const activeTrendsData =
    trendsMutation.data !== undefined && trendsMutation.variables?.projectId === projectId
      ? trendsMutation.data
      : undefined

  const trendChartSeries = useMemo<readonly ChartSeries[]>(() => {
    const data = activeTrendsData
    if (data === undefined) {
      return []
    }
    return data.series.map((s, idx) => ({
      label: s.breakdown_value ?? (data.event ?? `Series ${idx + 1}`),
      values: s.data,
    }))
  }, [activeTrendsData])

  const healthAssessment =
    healthQuery.data !== undefined ? evaluateServerHealth(healthQuery.data) : null

  return (
    <div className="space-y-6">
      <PageHeader
        title="Overview"
        subtitle="Active users, product stickiness, top events, and custom trend breakdowns."
        actions={<DateRangePicker value={dateRange} onChange={setDateRange} />}
      />

      {healthQuery.data !== undefined && healthAssessment !== null ? (
        <section
          aria-label="Server health summary"
          className="rt-surface flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-3 text-xs"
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
              / {formatBytes(healthQuery.data.memory.limit_bytes)} (target{' '}
              {formatBytes(healthQuery.data.memory.target_bytes)})
            </span>
            <span className="tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              Projected Cost:{' '}
              <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                {formatUsd(healthQuery.data.cost.projected_monthly_usd)}/mo
              </strong>{' '}
              (budget {formatUsd(healthQuery.data.cost.budget_usd)}/mo)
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
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-7">
            <StatCard label="DAU" value={formatCompactNumber(overviewQuery.data.dau)} tone="accent" />
            <StatCard label="WAU" value={formatCompactNumber(overviewQuery.data.wau)} />
            <StatCard label="MAU" value={formatCompactNumber(overviewQuery.data.mau)} />
            <StatCard
              label="DAU / MAU"
              value={formatPercent(
                computeDauMauStickiness(overviewQuery.data.dau, overviewQuery.data.mau),
                { isFraction: true },
              )}
              subtext="Stickiness"
              tone="success"
            />
            <StatCard
              label="Total Events"
              value={formatCompactNumber(overviewQuery.data.total_events)}
            />
            <StatCard
              label="Persons"
              value={formatCompactNumber(overviewQuery.data.total_persons)}
            />
            <StatCard
              label="Groups"
              value={formatCompactNumber(overviewQuery.data.total_groups)}
            />
          </div>

          <Card
            title="Daily Active Users (DAU)"
            subtitle={`Window: ${overviewQuery.data.from} to ${overviewQuery.data.to}`}
          >
            <AreaLineChart
              labels={dauLabels}
              series={dauSeries}
              emptyMessage="No DAU points recorded in this period."
            />
          </Card>

          <Card
            title="Trends Explorer"
            subtitle="Query event volume, unique users/groups, numeric property aggregations, and breakdowns"
          >
            <div className="space-y-4">
              <form
                onSubmit={(event) => {
                  event.preventDefault()
                  handleRunTrends()
                }}
                className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6"
              >
                <FieldLabel htmlFor="trend-event" label="Event Name">
                  <input
                    id="trend-event"
                    type="text"
                    placeholder="All events (or e.g. $pageview)"
                    className="rt-input w-full"
                    value={trendEvent}
                    onChange={(event) => setTrendEvent(event.target.value)}
                  />
                </FieldLabel>

                <FieldLabel htmlFor="trend-interval" label="Interval">
                  <select
                    id="trend-interval"
                    className="rt-input w-full"
                    value={trendInterval}
                    onChange={(event) => setTrendInterval(event.target.value as TimeInterval)}
                  >
                    <option value="day">Day</option>
                    <option value="week">Week</option>
                    <option value="month">Month</option>
                  </select>
                </FieldLabel>

                <FieldLabel htmlFor="trend-math" label="Aggregation">
                  <select
                    id="trend-math"
                    className="rt-input w-full"
                    value={trendMath}
                    onChange={(event) => setTrendMath(event.target.value as TrendsMath)}
                  >
                    {TRENDS_MATH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </FieldLabel>

                {MATH_REQUIRES_PROPERTY.has(trendMath) ? (
                  <FieldLabel htmlFor="trend-math-prop" label="Math Property">
                    <input
                      id="trend-math-prop"
                      type="text"
                      placeholder="e.g. amount_usd"
                      className="rt-input w-full"
                      value={trendMathProperty}
                      onChange={(event) => setTrendMathProperty(event.target.value)}
                    />
                  </FieldLabel>
                ) : trendMath === 'unique_groups' ? (
                  <FieldLabel htmlFor="trend-group-idx" label="Group Type Index">
                    <select
                      id="trend-group-idx"
                      className="rt-input w-full"
                      value={trendGroupIndex}
                      onChange={(event) => setTrendGroupIndex(event.target.value)}
                    >
                      {[0, 1, 2, 3, 4].map((idx) => (
                        <option key={idx} value={String(idx)}>
                          Group {idx}
                        </option>
                      ))}
                    </select>
                  </FieldLabel>
                ) : null}

                <FieldLabel htmlFor="trend-breakdown" label="Breakdown Property">
                  <input
                    id="trend-breakdown"
                    type="text"
                    placeholder="Optional (e.g. plan)"
                    className="rt-input w-full"
                    value={trendBreakdown}
                    onChange={(event) => setTrendBreakdown(event.target.value)}
                  />
                </FieldLabel>

                <FieldLabel htmlFor="trend-breakdown-type" label="Breakdown Scope">
                  <select
                    id="trend-breakdown-type"
                    className="rt-input w-full"
                    value={trendBreakdownType}
                    onChange={(event) => setTrendBreakdownType(event.target.value as BreakdownType)}
                  >
                    <option value="event">Event property</option>
                    <option value="person">Person property</option>
                    <option value="group">Group property</option>
                    <option value="cohort">Cohort</option>
                  </select>
                </FieldLabel>

                <div className="flex items-end">
                  <Button
                    type="submit"
                    variant="primary"
                    loading={trendsMutation.isPending}
                    className="w-full"
                  >
                    Run Trends
                  </Button>
                </div>
              </form>

              {trendsMutation.isError && trendsMutation.variables?.projectId === projectId ? (
                <ErrorBanner title="Trends query failed" error={trendsMutation.error} />
              ) : activeTrendsData !== undefined ? (
                <AreaLineChart
                  labels={activeTrendsData.labels}
                  series={trendChartSeries}
                  emptyMessage="No matching events for this trend query."
                />
              ) : (
                <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  Configure an event or aggregation above and click Run Trends to plot multi-series
                  comparisons.
                </p>
              )}
            </div>
          </Card>

          <Card title="Top Events" subtitle="Click any event name to populate the Trends Explorer above">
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
          </Card>
        </>
      )}
    </div>
  )
}
