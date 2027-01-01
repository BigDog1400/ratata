import { useMemo, useState } from 'react'
import { useIsFetching, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookmarkPlus,
  ChevronRight,
  Columns2,
  Ellipsis,
  Expand,
  GripVertical,
  MinusCircle,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/popover'
import {
  Button,
  DateRangePicker,
  EmptyState,
  ErrorBanner,
  dateRangeLabel,
} from '../../components/ui-primitives'
import { currentRange } from '../reports/report-settings'
import { useProject } from '../../state'
import { LibraryStatus, REPORTS, ReportIcon, ReportLink } from '../reports/report-navigation'
import { removeFromBoard, useChangeLibrary, useLibrary } from '../reports/report-library'
import type { Board, ReportLibrary, SavedReport } from '../reports/report-library'
import { AddReportsDialog } from './add-reports'
import { BoardDialog, BoardIcon, DeleteDialog } from './board-controls'
import { ReportVisualization } from './report-visualization'

export function BoardView({ boardId }: { readonly boardId: string }) {
  const { activeProjectId } = useProject()
  const library = useLibrary(activeProjectId)
  const board = library.boards.find((item) => item.id === boardId)
  if (activeProjectId === null) return null
  if (library.loading || library.error) return <LibraryStatus library={library} />
  if (!board)
    return (
      <EmptyState
        title="Board not found"
        description="This board is unavailable in the current project."
        action={
          <Link to="/boards" className="rt-inline-link">
            View all boards
          </Link>
        }
      />
    )
  return <BoardContents projectId={activeProjectId} key={boardId} board={board} library={library} />
}

function BoardContents({
  projectId,
  board,
  library,
}: {
  readonly projectId: number
  readonly board: Board
  readonly library: ReportLibrary
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const activeQueries = { queryKey: ['project', projectId], type: 'active' as const }
  const fetching = useIsFetching(activeQueries) > 0
  const [dialog, setDialog] = useState<'edit' | 'delete' | 'add'>()
  const range = useMemo(() => board.dateRange && currentRange(board.dateRange), [board.dateRange])
  const change = useChangeLibrary(projectId)
  const [dragged, setDragged] = useState<number>()
  const [target, setTarget] = useState<number>()
  const byId = new Map(library.reports.map((report) => [report.id, report]))
  const onBoard = new Set(board.items.map((item) => item.reportId))
  const available = library.reports.filter((report) => !onBoard.has(report.id))
  const close = () => setDialog(undefined)
  const update = (next: Board) => {
    change.mutate({ action: 'save_board', board: next })
  }
  const move = (from: number, to: number) => {
    if (to === from || to < 0 || to >= board.items.length) return
    const items = [...board.items]
    const [entry] = items.splice(from, 1)
    if (!entry) return
    items.splice(to, 0, entry)
    update({ ...board, items })
  }
  const toggleWidth = (id: string) =>
    update({
      ...board,
      items: board.items.map((item) =>
        item.reportId === id ? { ...item, wide: !item.wide } : item,
      ),
    })
  const clearDrag = () => {
    setDragged(undefined)
    setTarget(undefined)
  }

  return (
    <div className="space-y-5">
      <div className="space-y-3">
        <Link
          to="/boards"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--accent-fg)]"
        >
          <ArrowLeft size={13} />
          Boards
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <BoardIcon color={board.color} />
            <h1 className="rt-page-title truncate" title={board.name}>
              {board.name}
            </h1>
          </div>
          <div className="flex max-w-full flex-wrap items-center gap-2">
            {board.items.length > 0 && (
              <DateRangePicker
                value={range}
                onChange={(dateRange) => update({ ...board, dateRange })}
                onReset={() => update({ ...board, dateRange: undefined })}
              />
            )}
            {board.items.length > 0 && (
              <button
                type="button"
                aria-label="Refresh reports"
                title="Refresh reports"
                className="rt-icon-btn rt-btn-secondary"
                disabled={change.isPending || fetching}
                onClick={() => void queryClient.refetchQueries(activeQueries)}
              >
                <RefreshCw size={15} className={fetching ? 'animate-spin' : ''} />
              </button>
            )}
            {available.length > 0 && (
              <Button
                disabled={change.isPending}
                onClick={() => setDialog('add')}
                aria-label="Add saved reports"
              >
                <BookmarkPlus size={15} />
                Add saved
              </Button>
            )}
            <PopoverRoot>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="rt-icon-btn rt-btn-secondary"
                  disabled={change.isPending}
                  aria-label="Board options"
                  title="Board options"
                >
                  <Ellipsis size={18} />
                </button>
              </PopoverTrigger>
              <PopoverContent className="w-48" aria-label="Board options">
                <PopoverClose asChild>
                  <button className="rt-menu-item" onClick={() => setDialog('edit')}>
                    <Pencil size={15} />
                    Edit board
                  </button>
                </PopoverClose>
                <PopoverClose asChild>
                  <button
                    className="rt-menu-item !text-[var(--danger-fg)]"
                    onClick={() => setDialog('delete')}
                  >
                    <Trash2 size={15} />
                    Delete board
                  </button>
                </PopoverClose>
              </PopoverContent>
            </PopoverRoot>
          </div>
        </div>
      </div>
      {change.error && <ErrorBanner title="Could not update board" error={change.error} />}
      {!board.items.length ? (
        <EmptyBoard board={board} />
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:gap-5">
          {board.items.map((item, index) => {
            const report = byId.get(item.reportId)
            if (!report) return null
            const canMove = board.items.length > 1
            return (
              <article
                key={report.id}
                aria-label={report.title}
                className={`rt-surface flex min-w-0 flex-col ${item.wide || !canMove ? 'md:col-span-2' : ''} ${target === index && dragged !== index ? 'ring-2 ring-[var(--accent)]' : ''}`}
                onDragOver={(event) => {
                  if (dragged === undefined) return
                  event.preventDefault()
                  setTarget(index)
                }}
                onDrop={(event) => {
                  if (dragged === undefined) return
                  event.preventDefault()
                  move(dragged, index)
                  clearDrag()
                }}
              >
                <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:pr-5">
                  {canMove && (
                    <span
                      className="hidden cursor-grab py-2 text-[var(--text-muted)] active:cursor-grabbing md:block"
                      draggable={!change.isPending}
                      title="Drag to reorder"
                      aria-hidden="true"
                      onDragStart={(event) => {
                        event.dataTransfer.setData('text/plain', report.id)
                        event.dataTransfer.effectAllowed = 'move'
                        setDragged(index)
                      }}
                      onDragEnd={clearDrag}
                    >
                      <GripVertical size={16} />
                    </span>
                  )}
                  <ReportLink
                    report={report}
                    boardId={board.id}
                    className="group flex min-w-0 flex-1 items-center gap-3"
                  >
                    <ReportIcon kind={report.kind} />
                    <div className="min-w-0">
                      <h2 className="truncate text-[15px] font-semibold tracking-tight group-hover:text-[var(--accent-fg)]">
                        {report.title}
                      </h2>
                      <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">
                        {REPORTS[report.kind].title} ·{' '}
                        {dateRangeLabel(range ?? report.settings.dateRange)}
                      </p>
                    </div>
                  </ReportLink>
                  <PopoverRoot>
                    <PopoverTrigger asChild>
                      <button
                        type="button"
                        className="rt-icon-btn rt-btn-ghost"
                        disabled={change.isPending}
                        aria-label={`Options for ${report.title}`}
                      >
                        <Ellipsis size={17} />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent className="w-56" aria-label="Report options">
                      <ReportLink report={report} boardId={board.id} className="rt-menu-item">
                        <Pencil size={15} />
                        Edit report
                      </ReportLink>
                      {canMove && (
                        <>
                          <PopoverClose asChild>
                            <button
                              className="rt-menu-item max-md:!hidden"
                              onClick={() => toggleWidth(report.id)}
                            >
                              {item.wide ? <Columns2 size={15} /> : <Expand size={15} />}
                              {item.wide ? 'Half width' : 'Full width'}
                            </button>
                          </PopoverClose>
                          {index > 0 && (
                            <PopoverClose asChild>
                              <button
                                className="rt-menu-item"
                                onClick={() => move(index, index - 1)}
                              >
                                <ArrowUp size={15} />
                                Move earlier
                              </button>
                            </PopoverClose>
                          )}
                          {index < board.items.length - 1 && (
                            <PopoverClose asChild>
                              <button
                                className="rt-menu-item"
                                onClick={() => move(index, index + 1)}
                              >
                                <ArrowDown size={15} />
                                Move later
                              </button>
                            </PopoverClose>
                          )}
                        </>
                      )}
                      <PopoverClose asChild>
                        <button
                          className="rt-menu-item"
                          onClick={() => update(removeFromBoard(board, report.id))}
                        >
                          <MinusCircle size={15} />
                          Remove from board
                        </button>
                      </PopoverClose>
                    </PopoverContent>
                  </PopoverRoot>
                </div>
                <div className="min-w-0 flex-1 p-4 sm:p-5">
                  <ReportVisualization report={report} range={range} projectId={projectId} />
                </div>
              </article>
            )
          })}
        </div>
      )}
      {dialog === 'add' && (
        <AddReportsDialog
          board={board}
          available={available}
          projectId={projectId}
          onClose={close}
        />
      )}
      {dialog === 'edit' && <BoardDialog projectId={projectId} board={board} onClose={close} />}
      {dialog === 'delete' && (
        <DeleteDialog
          type="board"
          name={board.name}
          onClose={close}
          projectId={projectId}
          id={board.id}
          onDeleted={() => void navigate({ to: '/boards' })}
        />
      )}
    </div>
  )
}

function EmptyBoard({ board }: { readonly board: Board }) {
  return (
    <div className="rt-surface px-4 py-10 text-center sm:px-8 sm:py-16">
      <div aria-hidden="true" className="rt-board-illustration mx-auto mb-6">
        <span />
        <span />
        <span />
      </div>
      <h2 className="text-xl font-semibold tracking-tight">Add your first report</h2>
      <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
        Choose the question you want to answer.
      </p>
      <div className="mx-auto mt-7 grid max-w-3xl gap-3 text-left md:grid-cols-3">
        {Object.entries(REPORTS).map(([kind, type]) => (
          <Link
            key={kind}
            to={type.path}
            search={{ board: board.id, create: true }}
            className="group flex flex-col items-start gap-2 rounded-xl border border-[var(--border-default)] p-4 hover:border-[var(--accent-border)] hover:bg-[var(--bg-elevated)]"
          >
            <ReportIcon kind={kind as SavedReport['kind']} />
            <span className="mt-1 flex w-full items-center justify-between text-sm font-semibold group-hover:text-[var(--accent-fg)]">
              {type.title}
              <ChevronRight size={15} />
            </span>
            <span className="text-[13px] leading-5 text-[var(--text-secondary)]">
              {type.description}
            </span>
          </Link>
        ))}
      </div>
    </div>
  )
}
