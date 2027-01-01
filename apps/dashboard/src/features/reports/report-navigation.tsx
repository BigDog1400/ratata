import { Fragment, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useLocation, useParams, useSearch } from '@tanstack/react-router'
import { ChartNoAxesCombined, ChevronDown, ChevronRight, Funnel, Plus, Repeat2 } from 'lucide-react'
import { Button, EmptyState, ErrorBanner, LoadingState } from '../../components/ui-primitives'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/popover'
import { useProject } from '../../state'
import { useLibrary } from './report-library'
import type { Board, SavedReport } from './report-library'

declare module '@tanstack/react-router' {
  interface HistoryState {
    newReportAt?: number
  }
}

export const REPORTS = {
  insights: {
    title: 'Insights',
    path: '/overview',
    icon: ChartNoAxesCombined,
    tone: 'accent',
    description: 'Compare events and users over time.',
  },
  funnel: {
    title: 'Funnel',
    path: '/funnels',
    icon: Funnel,
    tone: 'success',
    description: 'See which steps convert or lose users.',
  },
  retention: {
    title: 'Retention',
    path: '/retention',
    icon: Repeat2,
    tone: 'info',
    description: 'Measure how often users come back.',
  },
} as const

type Kind = keyof typeof REPORTS

export function LibraryStatus({ library }: { readonly library: ReturnType<typeof useLibrary> }) {
  if (library.error) {
    return (
      <ErrorBanner
        title="Could not load boards and reports"
        error={library.error}
        onRetry={library.retry}
      />
    )
  }
  return <LoadingState label="Loading boards and reports…" />
}

export function ReportIcon({ kind }: { readonly kind: Kind }) {
  const { icon: Icon, tone } = REPORTS[kind]
  return (
    <span
      className="grid size-8 shrink-0 place-items-center rounded-lg"
      style={{ background: `var(--${tone}-soft)`, color: `var(--${tone}-fg)` }}
    >
      <Icon size={17} />
    </span>
  )
}

export function NewReportButton() {
  // Opening a second report of the same type must also start a fresh draft.
  const [draft, setDraft] = useState(0)
  const { activeProjectId } = useProject()
  const { boardId } = useParams({ strict: false })
  const { board } = useSearch({ strict: false })
  const library = useLibrary(activeProjectId)
  const destination = library.boards.find((item) => item.id === (boardId ?? board))
  if (activeProjectId === null) return null
  return (
    <PopoverRoot
      onOpenChange={(open) => {
        if (open) setDraft(Date.now())
      }}
    >
      <PopoverTrigger asChild>
        <Button
          variant="primary"
          aria-label="New Report"
          className="whitespace-nowrap max-sm:!px-2.5"
        >
          <Plus size={16} />
          <span>New Report</span>
          <ChevronDown size={13} className="max-[380px]:hidden" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[330px]"
        aria-label="Choose a report type"
        onCloseAutoFocus={(event) => {
          if (document.activeElement?.closest('main')) event.preventDefault()
        }}
      >
        <p className="truncate px-2.5 py-2 text-xs font-semibold text-[var(--text-muted)]">
          {destination ? `New report in ${destination.name}` : 'Choose a report type'}
        </p>
        {Object.entries(REPORTS).map(([kind, item]) => (
          <PopoverClose asChild key={kind}>
            <Link
              to={item.path}
              state={{ newReportAt: draft }}
              search={{ create: true, board: destination?.id }}
              className="rt-menu-item !gap-3 !py-3"
              aria-label={item.title}
            >
              <ReportIcon kind={kind as Kind} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-semibold">{item.title}</span>
                <span className="text-xs leading-4 font-normal whitespace-normal text-[var(--text-secondary)]">
                  {item.description}
                </span>
              </span>
              <ChevronRight size={15} className="text-[var(--text-muted)]" />
            </Link>
          </PopoverClose>
        ))}
      </PopoverContent>
    </PopoverRoot>
  )
}

export function ReportLink({
  report,
  boardId,
  children,
  className,
}: {
  readonly report: SavedReport
  readonly boardId?: string
  readonly children: ReactNode
  readonly className?: string
}) {
  return (
    <Link
      to={REPORTS[report.kind].path}
      search={{ report: report.id, board: boardId }}
      title={report.title}
      className={className}
    >
      {children}
    </Link>
  )
}

export interface ReportSearch {
  readonly report?: string
  readonly board?: string
  readonly create?: boolean
}
export function reportSearch(search: Record<string, unknown>): ReportSearch {
  return {
    ...(typeof search['board'] === 'string' ? { board: search['board'] } : {}),
    ...(typeof search['report'] === 'string'
      ? { report: search['report'] }
      : search['create'] === true
        ? { create: true }
        : {}),
  }
}

export interface EditorProps<K extends Kind = Kind> {
  readonly projectId: number
  readonly board?: Board
  readonly report?: Extract<SavedReport, { kind: K }>
  readonly create?: boolean
}

export function ReportEditor<K extends Kind>({
  kind,
  children,
}: {
  readonly kind: K
  readonly children: (props: EditorProps<K>) => ReactNode
}) {
  const { activeProjectId } = useProject()
  const { board: boardId, report: reportId, create, event, project } = useSearch({ strict: false })
  const draft = useLocation({ select: (location) => location.state.newReportAt })
  const entry = JSON.stringify([boardId, reportId, create, event, project, create && draft])
  const library = useLibrary(activeProjectId)
  const { boards, reports } = library
  if (activeProjectId === null) return null
  if ((boardId || reportId) && (library.loading || library.error))
    return <LibraryStatus library={library} />
  const board = boards.find((item) => item.id === boardId)
  const report = reports.find(
    (item): item is Extract<SavedReport, { kind: K }> => item.id === reportId && item.kind === kind,
  )
  if (reportId && !report) {
    return (
      <EmptyState
        title="Report not found"
        description="This report is unavailable in the current project."
        action={
          <Link to="/boards" search={{ view: 'reports' }} className="rt-inline-link">
            View all reports
          </Link>
        }
      />
    )
  }
  return (
    <Fragment key={entry}>
      {(board || report || create) && (
        <nav
          aria-label="Breadcrumb"
          className="mb-3 flex min-w-0 items-center gap-1.5 text-xs font-medium text-[var(--text-muted)]"
        >
          {board ? (
            <Link
              to="/boards/$boardId"
              params={{ boardId: board.id }}
              className="truncate hover:text-[var(--accent-fg)]"
            >
              {board.name}
            </Link>
          ) : (
            <Link
              to="/boards"
              search={{ view: 'reports' }}
              className="shrink-0 hover:text-[var(--accent-fg)]"
            >
              All reports
            </Link>
          )}
          <ChevronRight size={13} />
          <span className="truncate">
            {report ? REPORTS[kind].title : `New ${REPORTS[kind].title} report`}
          </span>
        </nav>
      )}
      {children({ projectId: activeProjectId, board, report, create })}
    </Fragment>
  )
}
