import { useState } from 'react'
import { Link } from '@tanstack/react-router'
import {
  ArrowUpRight,
  ChevronRight,
  FolderPlus,
  LayoutDashboard,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import { Button, EmptyState } from '../../components/ui-primitives'
import { useProject } from '../../state'
import { boardsForReport, useLibrary } from '../reports/report-library'
import type { SavedReport } from '../reports/report-library'
import { LibraryStatus, ReportIcon, ReportLink, REPORTS } from '../reports/report-navigation'
import { SaveReportDialog } from '../reports/save-report'
import { BoardDialog, BoardIcon, DeleteDialog, reportCount } from './board-controls'

export function BoardsView({ reports }: { readonly reports: boolean }) {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) return null
  return (
    <LibraryView
      key={`${activeProjectId}-${reports}`}
      projectId={activeProjectId}
      showReports={reports}
    />
  )
}

function LibraryView({
  projectId,
  showReports,
}: {
  readonly projectId: number
  readonly showReports: boolean
}) {
  const library = useLibrary(projectId)
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState<SavedReport>()
  const [removing, setRemoving] = useState<SavedReport>()
  const [search, setSearch] = useState('')
  if (library.loading || library.error) return <LibraryStatus library={library} />
  const term = search.toLowerCase().trim()
  const reports = library.reports.filter((report) =>
    `${report.title} ${REPORTS[report.kind].title}`.toLowerCase().includes(term),
  )
  const boards = library.boards.filter((board) => board.name.toLowerCase().includes(term))
  const reportMap = new Map(library.reports.map((report) => [report.id, report]))
  const searchLabel = showReports ? 'Search reports' : 'Search boards'
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="rt-page-title">Boards</h1>
        <Button onClick={() => setCreating(true)}>
          <Plus size={15} />
          New board
        </Button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Library" className="rt-segmented">
          <Link
            to="/boards"
            search={{}}
            activeOptions={{ exact: true, includeSearch: true }}
            className="rt-segmented-btn"
            data-active={!showReports}
          >
            Boards ({library.boards.length})
          </Link>
          <Link
            to="/boards"
            search={{ view: 'reports' }}
            className="rt-segmented-btn"
            data-active={showReports}
          >
            All reports ({library.reports.length})
          </Link>
        </nav>
        <label className="relative max-sm:w-full">
          <Search
            size={15}
            className="absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            type="search"
            aria-label={searchLabel}
            className="rt-input w-full !pl-9 sm:w-64"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={searchLabel + '…'}
          />
        </label>
      </div>

      {showReports ? (
        reports.length ? (
          <div className="rt-surface divide-y divide-[var(--border-subtle)]">
            {reports.map((report) => {
              const memberships = boardsForReport(library, report.id)
              return (
                <div
                  key={report.id}
                  className="flex min-w-0 items-center gap-2 p-3 sm:gap-4 sm:px-5"
                >
                  <ReportLink
                    report={report}
                    className="group flex min-w-0 flex-1 items-center gap-3"
                  >
                    <ReportIcon kind={report.kind} />
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold group-hover:text-[var(--accent-fg)]">
                        {report.title}
                      </h2>
                      <div className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                        {REPORTS[report.kind].title} ·{' '}
                        {memberships.length
                          ? memberships.map((item) => item.name).join(', ')
                          : 'No board'}
                      </div>
                    </div>
                  </ReportLink>
                  <button
                    className="rt-btn-ghost flex shrink-0 items-center gap-2 rounded-lg p-2 text-xs font-medium"
                    aria-label={`Organize ${report.title}`}
                    title="Choose boards"
                    onClick={() => setEditing(report)}
                  >
                    <FolderPlus size={16} />
                    <span className="max-sm:hidden">Choose boards</span>
                  </button>
                  <button
                    className="rt-icon-btn rt-btn-ghost hover:!text-[var(--danger-fg)]"
                    aria-label={`Delete ${report.title}`}
                    title="Delete report"
                    onClick={() => setRemoving(report)}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <EmptyState
            title={term ? 'No matching reports' : 'No saved reports yet'}
            description={
              term
                ? 'Try a different name or report type.'
                : 'Choose New Report to create an insight, funnel or retention report.'
            }
          />
        )
      ) : boards.length ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {boards.map((board) => (
            <Link
              key={board.id}
              to="/boards/$boardId"
              params={{ boardId: board.id }}
              className="rt-surface group flex min-w-0 flex-col p-5 hover:!border-[var(--accent-border)]"
            >
              <div className="flex min-w-0 items-center gap-3">
                <BoardIcon color={board.color} />
                <div className="min-w-0 flex-1">
                  <h2
                    className="truncate text-[15px] font-semibold group-hover:text-[var(--accent-fg)]"
                    title={board.name}
                  >
                    {board.name}
                  </h2>
                  <span className="text-xs text-[var(--text-muted)]">
                    {reportCount(board.items.length)}
                  </span>
                </div>
                <ArrowUpRight
                  size={17}
                  className="text-[var(--text-muted)] group-hover:text-[var(--accent-fg)]"
                />
              </div>
              <div className="mt-4 space-y-2 border-t border-[var(--border-subtle)] pt-4 text-[13px] text-[var(--text-secondary)]">
                {board.items.slice(0, 3).map((item) => {
                  const report = reportMap.get(item.reportId)
                  if (!report) return null
                  const Icon = REPORTS[report.kind].icon
                  return (
                    <div key={item.reportId} className="flex min-w-0 items-center gap-2">
                      <Icon size={15} />
                      <span className="truncate">{report.title}</span>
                    </div>
                  )
                })}
                {!board.items.length && (
                  <div className="flex items-center gap-2 text-[var(--accent-fg)]">
                    Add your first report
                    <ChevronRight size={14} />
                  </div>
                )}
                {board.items.length > 3 && (
                  <span className="block text-xs text-[var(--text-muted)]">
                    +{board.items.length - 3} more
                  </span>
                )}
              </div>
            </Link>
          ))}
        </div>
      ) : term ? (
        <EmptyState title="No matching boards" description="Try a different search." />
      ) : (
        <section className="rt-surface flex flex-col items-center px-4 py-16 text-center">
          <span className="mb-4 grid size-12 place-items-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent-fg)]">
            <LayoutDashboard size={24} />
          </span>
          <h2 className="text-xl font-semibold tracking-tight">Create your first board</h2>
          <p className="mt-2 mb-5 max-w-sm text-sm leading-6 text-[var(--text-secondary)]">
            Group the reports you check together, like signups, onboarding conversion and weekly
            retention.
          </p>
          <Button variant="primary" onClick={() => setCreating(true)}>
            <Plus size={16} />
            Create board
          </Button>
        </section>
      )}
      <p className="text-xs text-[var(--text-muted)]">
        Boards and reports are shared with everyone who has access to this project.
      </p>
      {creating && <BoardDialog projectId={projectId} onClose={() => setCreating(false)} />}
      {editing && (
        <SaveReportDialog
          projectId={projectId}
          report={editing}
          config={editing}
          defaultTitle={editing.title}
          onClose={() => setEditing(undefined)}
        />
      )}
      {removing && (
        <DeleteDialog
          type="report"
          name={removing.title}
          onClose={() => setRemoving(undefined)}
          projectId={projectId}
          id={removing.id}
        />
      )}
    </div>
  )
}
