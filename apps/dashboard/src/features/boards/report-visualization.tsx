import { useMemo } from 'react'
import { EmptyState, ErrorBanner, LoadingState } from '../../components/ui-primitives'
import type { DateRangeValue } from '../../components/ui-primitives'
import { computeRetentionHeatmap, deriveFunnelMetrics, formatPercent } from '../../lib'
import { TrendDisplay } from '../overview/trend-display'
import { useTrends } from '../overview/trend-query'
import type { TrendSettings } from '../overview/saved-trends'
import {
  currentRange,
  useFunnelResult,
  useRetentionResult,
  windowLabel,
} from '../reports/report-settings'
import type { FunnelSettings, RetentionSettings } from '../reports/report-settings'
import type { SavedReport } from '../reports/report-library'
import { RetentionCurve } from '../retention/retention-curve'

export function ReportVisualization({
  projectId,
  report,
  range,
}: {
  readonly projectId: number
  readonly report: SavedReport
  readonly range?: DateRangeValue
}) {
  const dateRange = useMemo(
    () => range ?? currentRange(report.settings.dateRange),
    [range, report.settings.dateRange],
  )
  switch (report.kind) {
    case 'insights':
      return <InsightChart projectId={projectId} settings={{ ...report.settings, dateRange }} />
    case 'funnel':
      return <FunnelChart projectId={projectId} settings={{ ...report.settings, dateRange }} />
    case 'retention':
      return <RetentionChart projectId={projectId} settings={{ ...report.settings, dateRange }} />
  }
}

interface ChartProps<T> {
  readonly projectId: number
  readonly settings: T
}

function InsightChart({ projectId, settings }: ChartProps<TrendSettings>) {
  const query = useTrends(projectId, settings)
  if (query.hint) return <EmptyState title={query.hint} />
  if (query.error)
    return <ErrorBanner title="Chart unavailable" error={query.error} onRetry={query.submit} />
  if (!query.data) return <LoadingState label="Loading chart…" />
  return <TrendDisplay settings={settings} data={query.data} height={202} />
}

function FunnelChart({ projectId, settings }: ChartProps<FunnelSettings>) {
  const query = useFunnelResult(projectId, settings)
  if (query.isError)
    return (
      <ErrorBanner
        title="Funnel unavailable"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    )
  if (!query.data) return <LoadingState label="Loading funnel…" />
  const { steps, overallConversionRate, totalDropOffCount } = deriveFunnelMetrics(query.data.steps)
  const entered = steps[0]?.count
  const converted = steps.at(-1)?.count ?? 0
  if (!entered) return <EmptyState title="No entries in this period" />
  return (
    <div className="flex h-full flex-col gap-5">
      <div className="flex flex-wrap items-baseline gap-x-2.5">
        <strong className="text-[26px] font-semibold tracking-tight tabular-nums">
          {formatPercent(overallConversionRate, { isFraction: true })}
        </strong>
        <span className="text-[13px] text-[var(--text-secondary)]">
          {converted.toLocaleString('en-US')} of {entered.toLocaleString('en-US')} converted
        </span>
      </div>
      <ol className="rt-scrollbar max-h-60 space-y-4 overflow-y-auto">
        {steps.map((step, i) => (
          <li key={step.stepIndex} className="space-y-2">
            <div className="flex min-w-0 items-center gap-2 text-[13px] tabular-nums">
              <span className="grid size-5 shrink-0 place-items-center rounded-md bg-[var(--success-soft)] text-[11px] font-semibold text-[var(--success-fg)]">
                {i + 1}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium" title={step.name || step.event}>
                {step.name || step.event}
              </span>
              <span className="font-medium">{step.count.toLocaleString('en-US')}</span>
              <span className="min-w-14 text-right text-xs text-[var(--text-muted)]">
                {formatPercent(step.conversionFromStart, { isFraction: true })}
              </span>
            </div>
            <div
              aria-hidden="true"
              className="h-3.5 overflow-hidden rounded bg-[var(--success-soft)]"
            >
              <div
                className="h-full rounded bg-[var(--success)]"
                style={{ width: `${100 * step.conversionFromStart}%` }}
              />
            </div>
          </li>
        ))}
      </ol>
      <div className="mt-auto flex flex-wrap gap-x-6 gap-y-2 border-t border-[var(--border-subtle)] pt-3 text-xs text-[var(--text-muted)]">
        <span>
          Window{' '}
          <strong className="ml-1 font-semibold text-[var(--text-primary)]">
            {windowLabel(query.data.window_seconds)}
          </strong>
        </span>
        <span>
          Drop-off{' '}
          <strong className="ml-1 font-semibold tabular-nums text-[var(--text-primary)]">
            {totalDropOffCount.toLocaleString('en-US')}
          </strong>
        </span>
      </div>
      {settings.breakdown && (
        <p className="text-xs text-[var(--text-muted)]">
          All segments · Open the funnel to see {settings.breakdown} breakdowns
        </p>
      )}
    </div>
  )
}

function RetentionChart({ projectId, settings }: ChartProps<RetentionSettings>) {
  const query = useRetentionResult(projectId, settings)
  if (query.isError)
    return (
      <ErrorBanner
        title="Retention unavailable"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    )
  if (!query.data) return <LoadingState label="Loading retention…" />
  const heatmap = computeRetentionHeatmap(query.data.cohorts)
  if (!heatmap.rows.some((row) => row.size > 0))
    return <EmptyState title="No cohorts in this period" />
  const firstReturn = heatmap.periodAverages[1]
  const period = { day: 'Day', week: 'Week', month: 'Month' }[query.data.period]
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-2.5">
        {firstReturn && (
          <strong className="text-[26px] font-semibold tracking-tight tabular-nums">
            {formatPercent(firstReturn.weightedPct)}
          </strong>
        )}
        <span className="text-[13px] text-[var(--text-secondary)]">
          {firstReturn
            ? query.data.window_type === 'rolling'
              ? `Returned in ${query.data.period} 1 or later`
              : `${period} 1 retention`
            : 'Retention by cohort'}
        </span>
      </div>
      <p className="truncate text-xs text-[var(--text-muted)]">
        {query.data.target_event} → {query.data.returning_event}
      </p>
      <RetentionCurve heatmap={heatmap} period={query.data.period} compact />
      <span className="text-xs text-[var(--text-muted)]">
        Weighted average · {heatmap.rows.length} {heatmap.rows.length === 1 ? 'cohort' : 'cohorts'}
      </span>
    </div>
  )
}
