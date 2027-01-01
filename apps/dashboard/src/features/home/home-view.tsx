import { useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { ArrowUpRight, ChevronRight, Plus, RefreshCw } from 'lucide-react'
import {
  AreaLineChart,
  Button,
  DateRangePicker,
  EmptyState,
  ErrorBanner,
  LoadingState,
  createDefaultDateRange,
} from '../../components'
import type { DateRangeValue } from '../../components'
import { useProject } from '../../state'
import { useActivity } from '../analytics/use-activity'
import { BoardDialog, BoardIcon, reportCount } from '../boards/board-controls'
import { KeyMetrics, ProjectDetails, TopEvents } from '../overview/project-activity'
import { useLibrary } from '../reports/report-library'
import { LibraryStatus, ReportIcon, ReportLink, REPORTS } from '../reports/report-navigation'

declare module '@tanstack/react-router' {
  interface HistoryState {
    activityRange?: DateRangeValue
  }
}

export function HomeView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) return null
  return <ProjectHome key={activeProjectId} projectId={activeProjectId} />
}

function ProjectHome({ projectId }: { readonly projectId: number }) {
  const navigate = useNavigate()
  const [range, setRange] = useState(() => createDefaultDateRange())
  const [creating, setCreating] = useState(false)
  const { overview } = useActivity(projectId, range)
  const library = useLibrary(projectId)
  const { boards, reports } = library
  const data = overview.data
  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="rt-page-title">Home</h1>
        <div className="flex items-center gap-2">
          <DateRangePicker value={range} onChange={setRange} />
          <button
            type="button"
            aria-label="Refresh data"
            title="Refresh data"
            className="rt-icon-btn rt-btn-secondary"
            disabled={overview.isFetching}
            onClick={() => void overview.refetch()}
          >
            <RefreshCw size={15} className={overview.isFetching ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>
      {data ? <KeyMetrics overview={data} /> : null}
      <div className="grid items-stretch gap-4 sm:gap-5 md:grid-cols-[minmax(0,1.95fr)_minmax(255px,1fr)]">
        <section className="rt-surface min-w-0 p-4 sm:p-5" aria-label="Active users">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-1">
            <h2 className="text-[16px] font-semibold tracking-tight">Active users</h2>
            <Link to="/overview" state={{ activityRange: range }} className="rt-inline-link">
              Open in Insights
              <ArrowUpRight size={14} />
            </Link>
          </div>
          {overview.isError ? (
            <ErrorBanner
              title="Failed to load overview"
              error={overview.error}
              onRetry={() => void overview.refetch()}
            />
          ) : !data ? (
            <LoadingState label="Loading project activity…" />
          ) : data.total_events === 0 ? (
            <EmptyState
              title="No events in this period"
              description="Change the dates or connect your project to an SDK."
              action={
                <Link to="/settings" className="rt-inline-link">
                  Open API keys
                </Link>
              }
            />
          ) : (
            <AreaLineChart
              labels={data.dau_series.map((point) => point.date)}
              series={[
                {
                  label: 'Daily Active Users',
                  values: data.dau_series.map((point) => point.count),
                },
              ]}
              mode="area"
              height={218}
              legendSummaryMode="stats"
              legendBelow
              tooltipValueFormatter={(value) =>
                value.toLocaleString('en-US', { maximumFractionDigits: 2 })
              }
            />
          )}
        </section>
        <section className="rt-surface flex min-w-0 flex-col px-4 pt-4 pb-3 sm:px-5 sm:pt-5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[16px] font-semibold tracking-tight">Your boards</h2>
            <Link to="/boards" className="rt-inline-link" aria-label="View all boards">
              View all
              <ChevronRight size={14} />
            </Link>
          </div>
          {library.loading || library.error ? (
            <LibraryStatus library={library} />
          ) : boards.length ? (
            <>
              <div className="mt-3 flex-1 divide-y divide-[var(--border-subtle)]">
                {boards.slice(0, 4).map((board) => (
                  <Link
                    key={board.id}
                    to="/boards/$boardId"
                    params={{ boardId: board.id }}
                    className="group flex items-center gap-3 py-2.5"
                  >
                    <BoardIcon color={board.color} />
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate text-[13px] font-semibold group-hover:text-[var(--accent-fg)]">
                        {board.name}
                      </h3>
                      <p className="text-xs text-[var(--text-muted)]">
                        {reportCount(board.items.length)}
                      </p>
                    </div>
                    <ChevronRight size={15} className="text-[var(--text-muted)]" />
                  </Link>
                ))}
              </div>
              <button
                className="rt-inline-link mt-3 self-start py-1.5"
                type="button"
                onClick={() => setCreating(true)}
              >
                <Plus size={15} />
                New board
              </button>
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center px-2 py-5 text-center">
              <div className="rt-board-illustration" aria-hidden="true">
                <span />
                <span />
                <span />
              </div>
              <h3 className="mt-4 text-sm font-semibold">Create your first board</h3>
              <p className="mt-1 mb-4 max-w-60 text-[13px] leading-5 text-[var(--text-secondary)]">
                Keep related charts, funnels and retention reports together.
              </p>
              <Button onClick={() => setCreating(true)} size="sm">
                <Plus size={15} />
                Create board
              </Button>
            </div>
          )}
        </section>
      </div>
      {reports.length > 0 && (
        <section className="rt-surface min-w-0 p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="text-[16px] font-semibold tracking-tight">Recent reports</h2>
            <Link to="/boards" search={{ view: 'reports' }} className="rt-inline-link">
              All reports
              <ChevronRight size={14} />
            </Link>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {reports.slice(0, 3).map((report) => (
              <ReportLink
                key={report.id}
                report={report}
                className="flex min-w-0 items-center gap-3 rounded-lg border border-[var(--border-subtle)] p-3 hover:bg-[var(--bg-elevated)]"
              >
                <ReportIcon kind={report.kind} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] font-medium">{report.title}</span>
                  <span className="block text-xs text-[var(--text-muted)]">
                    {REPORTS[report.kind].title}
                  </span>
                </span>
                <ArrowUpRight size={15} className="text-[var(--text-muted)]" />
              </ReportLink>
            ))}
          </div>
        </section>
      )}
      {data && data.total_events > 0 && (
        <TopEvents
          overview={data}
          onSelect={(event) =>
            void navigate({
              to: '/overview',
              search: { event, project: projectId },
              state: { activityRange: range },
            })
          }
        />
      )}
      {data && <ProjectDetails overview={data} />}
      {creating && <BoardDialog projectId={projectId} onClose={() => setCreating(false)} />}
    </div>
  )
}
