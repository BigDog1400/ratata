import { useCallback, useRef, useState } from 'react'
import { Link, useLocation } from '@tanstack/react-router'
import { ChartNoAxesCombined, RefreshCw } from 'lucide-react'
import { Badge, DateRangePicker, EmptyState, ErrorBanner, LoadingState } from '../../components'
import { SaveReportButton } from '../reports/save-report'
import type { EditorProps } from '../reports/report-navigation'
import { useActivity } from '../analytics/use-activity'
import { KeyMetrics, ProjectDetails, TopEvents } from './project-activity'
import type { TrendSettings } from './saved-trends'
import { TrendBuilder } from './trend-builder'
import { TrendControls, TrendDisplay } from './trend-display'
import { createMetric, initialSettings, trendTitle, useTrends } from './trend-query'

export function OverviewView(props: EditorProps<'insights'> & { readonly event?: string }) {
  const { projectId, report, create, event } = props
  const homeRange = useLocation({ select: (location) => location.state.activityRange })
  const chart = useRef<HTMLElement>(null)
  const [settings, setSettings] = useState<TrendSettings>(() => {
    const initial = initialSettings(
      report?.settings ?? { dateRange: homeRange ?? props.board?.dateRange },
    )
    if (event) return { ...initial, metrics: [{ ...createMetric('metric-A'), event }] }
    return create ? { ...initial, metrics: [createMetric('metric-A')] } : initial
  })
  const [revision, setRevision] = useState(0)

  const { overview, eventNames } = useActivity(projectId, settings.dateRange)
  const trends = useTrends(projectId, settings, { overview: overview.data })
  const update = (patch: Partial<TrendSettings>) =>
    setSettings((current) => ({ ...current, ...patch }))

  const selectEvent = useCallback((event: string) => {
    setSettings((current) => ({
      ...current,
      metrics: current.metrics.map((metric, index) =>
        index ? metric : { ...metric, event, math: 'total', mathProperty: '' },
      ),
    }))
    chart.current?.scrollIntoView?.({ block: 'nearest' })
  }, [])

  const reset = () => {
    setSettings({ ...initialSettings(), dateRange: settings.dateRange })
    setRevision((value) => value + 1)
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="mr-auto flex min-w-0 max-w-full items-center gap-1 sm:gap-3">
          <h1
            className="truncate text-2xl font-semibold tracking-[-0.04em] sm:text-[27px]"
            title={report?.title}
          >
            {report?.title ?? 'Insights'}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2 max-sm:order-last max-sm:w-full">
          <DateRangePicker
            value={settings.dateRange}
            onChange={(dateRange) => update({ dateRange })}
          />
          <button
            type="button"
            title="Refresh data"
            aria-label="Refresh data"
            className="rt-icon-btn rt-btn-secondary"
            disabled={overview.isFetching || trends.fetching}
            onClick={() => {
              void overview.refetch()
              trends.submit()
            }}
          >
            <RefreshCw
              size={15}
              className={overview.isFetching || trends.fetching ? 'animate-spin' : ''}
            />
          </button>
        </div>
        <SaveReportButton
          {...props}
          config={{ kind: 'insights', settings }}
          defaultTitle={trendTitle(settings)}
          disabled={trends.hint}
        />
      </div>

      {overview.isPending ? (
        <LoadingState label="Loading project activity…" />
      ) : overview.isError ? (
        <ErrorBanner
          title="Failed to load overview"
          error={overview.error}
          onRetry={() => void overview.refetch()}
        />
      ) : (
        <>
          {!report && !create && !event && <KeyMetrics overview={overview.data} />}

          <section ref={chart} aria-label="Trends Explorer" className="rt-surface scroll-mt-20">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-3 sm:px-5 sm:py-3.5">
              <div className="mr-auto flex min-w-0 items-center gap-2 max-md:max-w-[calc(100%-7rem)]">
                <h2 className="truncate text-[16px] font-semibold tracking-tight">Event trends</h2>
                {settings.cumulative && <Badge tone="accent">Cumulative</Badge>}
              </div>
              <div className="contents">
                <TrendControls
                  settings={settings}
                  data={trends.hint ? undefined : trends.data}
                  onChange={update}
                  onReset={reset}
                />
              </div>
            </div>

            <div className="space-y-3 p-3.5 sm:space-y-5 sm:p-5">
              <TrendBuilder
                key={revision}
                projectId={projectId}
                settings={settings}
                suggestions={eventNames}
                sampleEvent={trends.sampleEvent}
                onChange={update}
                onSubmit={trends.submit}
                autoFocus={create && revision === 0}
              />

              {trends.hint ? (
                <div className="grid min-h-80 place-content-center text-center text-[13px] text-[var(--text-secondary)]">
                  <ChartNoAxesCombined className="mx-auto mb-3 text-[var(--accent)]" size={26} />
                  {trends.hint}
                </div>
              ) : trends.error ? (
                <ErrorBanner
                  title="Could not load chart"
                  error={trends.error}
                  onRetry={trends.submit}
                />
              ) : overview.data.total_events === 0 ? (
                <EmptyState
                  title="No events in this period"
                  description="Choose a different date range or connect an SDK using your project's public key."
                  action={
                    <Link
                      to="/settings"
                      className="text-sm font-medium text-[var(--accent-fg)] hover:underline"
                    >
                      Open API keys
                    </Link>
                  }
                />
              ) : !trends.data ? (
                <div className="grid min-h-80 place-items-center">
                  <LoadingState label="Updating chart…" />
                </div>
              ) : (
                <TrendDisplay settings={settings} data={trends.data} />
              )}
            </div>
          </section>

          {overview.data.total_events > 0 && (
            <TopEvents overview={overview.data} onSelect={selectEvent} />
          )}
          {!report && !create && !event && <ProjectDetails overview={overview.data} />}
        </>
      )}
    </div>
  )
}
