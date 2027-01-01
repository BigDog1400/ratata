import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowUpRight,
  CalendarDays,
  ChartNoAxesCombined,
  MousePointerClick,
  Users,
  UsersRound,
} from 'lucide-react'
import type { OverviewResponse, TopEventRow } from '../../api'
import { createV9ColumnHelper, DataTable } from '../../components'
import {
  computeDauMauStickiness,
  evaluateServerHealth,
  formatBytes,
  formatCompactNumber,
  formatPercent,
  formatUsd,
} from '../../lib'
import { queryKeys, useApiClient } from '../../state'

export function KeyMetrics({ overview }: { readonly overview: OverviewResponse }) {
  const ratio = computeDauMauStickiness(overview.dau, overview.mau)
  const cards = [
    {
      label: 'Total Events',
      short: 'Total events',
      value: overview.total_events,
      icon: MousePointerClick,
      tone: 'accent',
      caption: 'Selected period',
      detail: `${overview.from} – ${overview.to}`,
    },
    {
      label: 'Daily Active Users',
      short: 'Daily users',
      value: overview.dau,
      icon: Users,
      tone: 'success',
      caption: `${formatPercent(ratio, { isFraction: true })} of MAU`,
      detail: `Active on ${overview.to}`,
    },
    {
      label: 'Weekly Active Users',
      short: 'Weekly users',
      value: overview.wau,
      icon: UsersRound,
      tone: 'info',
      caption: '7-day window',
      detail: `7 days ending ${overview.to}`,
    },
    {
      label: 'Monthly Active Users',
      short: 'Monthly users',
      value: overview.mau,
      icon: CalendarDays,
      tone: 'warning',
      caption: '30-day window',
      detail: `30 days ending ${overview.to}`,
    },
  ]

  return (
    <section
      aria-label="Key product metrics"
      className="grid grid-cols-2 gap-2.5 sm:gap-4 md:grid-cols-4"
    >
      {cards.map(({ label, short, value, icon: Icon, tone, caption, detail }) => (
        <div
          key={label}
          title={`${value.toLocaleString('en-US')} · ${detail} UTC`}
          className="rt-surface @container flex min-w-0 flex-col gap-1.5 p-3 sm:gap-2 sm:p-4 xl:px-5"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)] @min-[160px]:gap-2 @min-[160px]:text-[13px]">
            <span
              className="grid size-6 shrink-0 place-items-center rounded-md @min-[160px]:size-7 @min-[160px]:rounded-lg"
              style={{ background: `var(--${tone}-soft)`, color: `var(--${tone}-fg)` }}
            >
              <Icon size={16} />
            </span>
            <span className="@max-[178px]:sr-only">{label}</span>
            <span className="@min-[178px]:hidden" aria-hidden="true">
              {short}
            </span>
          </div>
          <div className="flex flex-col @min-[205px]:flex-row @min-[205px]:items-baseline @min-[205px]:gap-2.5">
            <span className="text-[22px] leading-7 font-semibold tracking-[-0.035em] tabular-nums sm:text-[27px] sm:leading-8">
              {formatCompactNumber(value)}
            </span>
            <span className="text-[11px] text-[var(--text-muted)] max-sm:sr-only">{caption}</span>
          </div>
        </div>
      ))}
    </section>
  )
}

interface TopEvent extends TopEventRow {
  readonly share: number
}

const helper = createV9ColumnHelper<TopEvent>()

export function TopEvents({
  overview,
  onSelect,
}: {
  readonly overview: OverviewResponse
  readonly onSelect: (event: string) => void
}) {
  const rows = useMemo(
    () =>
      overview.top_events.map((row) => ({
        ...row,
        share: overview.total_events ? row.count / overview.total_events : 0,
      })),
    [overview],
  )

  const columns = useMemo(
    () =>
      helper.columns([
        helper.accessor('event', {
          header: 'Event name',
          cell: (info) => (
            <button
              className="flex max-w-[min(440px,55vw)] items-center gap-2 text-left font-medium hover:text-[var(--accent-fg)]"
              title={`Chart ${info.getValue()}`}
              translate="no"
              onClick={() => onSelect(info.getValue())}
            >
              <MousePointerClick size={15} className="text-[var(--accent)]" />
              <span className="truncate">{info.getValue()}</span>
            </button>
          ),
        }),
        helper.accessor('count', {
          header: 'Total events',
          cell: (info) => (
            <span className="tabular-nums">{info.getValue().toLocaleString('en-US')}</span>
          ),
        }),
        helper.accessor('share', {
          header: 'Share',
          cell: (info) => (
            <div className="flex items-center gap-3">
              <div className="hidden h-1.5 max-w-48 min-w-20 flex-1 overflow-hidden rounded-full bg-[var(--accent-soft)] sm:block">
                <div
                  className="h-full rounded-full bg-[var(--accent)]"
                  style={{ width: `${info.getValue() * 100}%` }}
                />
              </div>
              <span className="tabular-nums">
                {formatPercent(info.getValue(), { isFraction: true })}
              </span>
            </div>
          ),
        }),
        helper.display({
          id: 'chart',
          cell: (info) => (
            <button
              className="rt-btn-ghost ml-auto flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium"
              aria-label={`Chart ${info.row.original.event}`}
              onClick={() => onSelect(info.row.original.event)}
            >
              <ChartNoAxesCombined size={15} />
              <span className="hidden sm:inline">Chart</span>
            </button>
          ),
        }),
      ]),
    [onSelect],
  )

  return (
    <section className="rt-surface p-3.5 sm:p-5">
      <DataTable
        data={rows}
        columns={columns}
        initialSorting={[{ id: 'count', desc: true }]}
        searchable
        searchHeading={<h2 className="text-[16px] font-semibold tracking-tight">Top events</h2>}
        searchPlaceholder="Filter events…"
        getRowId={(row) => row.event}
        emptyTitle="No events in this period"
        emptyDescription="Try another date range or send events with your public SDK key."
      />
    </section>
  )
}

export function ProjectDetails({ overview }: { readonly overview: OverviewResponse }) {
  const api = useApiClient()
  const health = useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => api.getAdminHealth({ signal }),
    staleTime: 15_000,
  }).data
  const severity = health && evaluateServerHealth(health).overall

  return (
    <footer className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-[var(--text-muted)]">
      <Link to="/explorer" className="hover:underline">
        {formatCompactNumber(overview.total_persons)} people ·{' '}
        {formatCompactNumber(overview.total_groups)} groups
      </Link>
      {health && (
        <Link to="/health" className="flex flex-wrap items-center gap-x-3 gap-y-1 hover:underline">
          <span className="flex items-center gap-1.5">
            <span
              className="size-1.5 rounded-full"
              style={{
                backgroundColor:
                  severity === 'healthy'
                    ? 'var(--success)'
                    : severity === 'warning'
                      ? 'var(--warning)'
                      : 'var(--danger)',
              }}
            />
            Server {severity}
          </span>
          <span>
            {formatBytes(health.memory.rss_bytes)} / {formatBytes(health.memory.limit_bytes)} RAM
          </span>
          <span>{formatUsd(health.cost.projected_monthly_usd)}/mo</span>
          <span>
            Query P95:{' '}
            {Number.isFinite(health.query_latency.p95_ms)
              ? `${health.query_latency.p95_ms.toFixed(1)} ms`
              : '—'}
          </span>
          <ArrowUpRight size={14} />
        </Link>
      )}
    </footer>
  )
}
