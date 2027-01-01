import { useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { Plus, Save, X } from 'lucide-react'
import { Button, ErrorBanner, FieldLabel, Modal } from '../../components/ui-primitives'
import { BoardIcon } from '../boards/board-controls'
import {
  BOARD_COLORS,
  boardsForReport,
  newBoard,
  useChangeLibrary,
  useLibrary,
} from './report-library'
import { LibraryStatus, REPORTS } from './report-navigation'
import type { EditorProps } from './report-navigation'
import type { ReportConfig } from './report-settings'

interface SaveProps extends EditorProps {
  readonly config: ReportConfig
  readonly defaultTitle: string
}

export function SaveReportButton({
  disabled,
  ...props
}: SaveProps & { readonly disabled?: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button
        variant="primary"
        disabled={!!disabled}
        title={disabled}
        onClick={() => setOpen(true)}
      >
        <Save size={15} />
        {props.report ? 'Save changes' : 'Save report'}
      </Button>
      {open && <SaveReportDialog {...props} onClose={() => setOpen(false)} />}
    </>
  )
}

export function SaveReportDialog({
  projectId,
  config,
  defaultTitle,
  board,
  report,
  onClose,
}: SaveProps & { readonly onClose: () => void }) {
  const navigate = useNavigate()
  const library = useLibrary(projectId)
  const [title, setTitle] = useState(report?.title ?? defaultTitle)
  const [boardIds, setBoardIds] = useState(() =>
    report ? boardsForReport(library, report.id).map((item) => item.id) : board ? [board.id] : [],
  )
  const [boardName, setBoardName] = useState<string>()
  const change = useChangeLibrary(projectId)
  const duplicate =
    boardName !== undefined &&
    library.boards.some((item) => item.name.toLowerCase() === boardName.trim().toLowerCase())
  const invalid =
    change.isPending ||
    library.loading ||
    !!library.error ||
    !title.trim() ||
    duplicate ||
    (boardName !== undefined && !boardName.trim())
  const save = (copy: boolean) => {
    if (invalid) return
    const saved = {
      ...config,
      id: !copy && report ? report.id : `report-${crypto.randomUUID()}`,
      title: title.trim(),
    }
    const created = boardName
      ? newBoard(boardName, BOARD_COLORS[library.boards.length % BOARD_COLORS.length]!)
      : undefined
    const selected = created ? [created.id, ...boardIds] : boardIds
    change.mutate(
      { action: 'save_report', report: saved, boardIds: selected, newBoard: created },
      {
        onSuccess: () => {
          onClose()
          const destination = board && selected.includes(board.id) ? board.id : selected[0]
          if (destination)
            void navigate({ to: '/boards/$boardId', params: { boardId: destination } })
          else void navigate({ to: REPORTS[saved.kind].path, search: { report: saved.id } })
        },
      },
    )
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={report ? 'Save changes' : 'Save report'}
      maxWidth="sm"
      subtitle="Shared with everyone who has access to this project."
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          save(false)
        }}
      >
        <FieldLabel label="Report name" htmlFor="report-name">
          <input
            id="report-name"
            className="rt-input"
            autoFocus
            required
            disabled={change.isPending}
            value={title}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setTitle(e.target.value)}
          />
        </FieldLabel>
        {library.loading || library.error ? (
          <LibraryStatus library={library} />
        ) : (
          <fieldset disabled={change.isPending}>
            <legend className="mb-2 text-xs font-medium text-[var(--text-secondary)]">
              Add to boards <span className="font-normal text-[var(--text-muted)]">(optional)</span>
            </legend>
            <div className="rounded-lg border border-[var(--border-default)]">
              <div className="rt-scrollbar max-h-44 overflow-y-auto">
                {library.boards.map((item) => (
                  <label
                    key={item.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 text-[13px] font-medium hover:bg-[var(--bg-subtle)]"
                  >
                    <input
                      type="checkbox"
                      checked={boardIds.includes(item.id)}
                      onChange={(event) =>
                        setBoardIds(
                          event.target.checked
                            ? [...boardIds, item.id]
                            : boardIds.filter((id) => id !== item.id),
                        )
                      }
                    />
                    <BoardIcon color={item.color} small />
                    <span className="truncate">{item.name}</span>
                  </label>
                ))}
              </div>
              <div
                className={library.boards.length ? 'border-t border-[var(--border-subtle)]' : ''}
              >
                {boardName === undefined ? (
                  <button
                    type="button"
                    onClick={() => setBoardName('')}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-[13px] font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-soft)]"
                  >
                    <Plus size={15} />
                    New board
                  </button>
                ) : (
                  <div className="flex items-center gap-1 p-2">
                    <input
                      className="rt-input min-w-0 flex-1"
                      aria-label="New board name"
                      placeholder="Board name"
                      autoFocus
                      required
                      value={boardName}
                      onChange={(e) => setBoardName(e.target.value)}
                    />
                    <button
                      type="button"
                      className="rt-icon-btn rt-btn-ghost"
                      aria-label="Cancel new board"
                      onClick={() => setBoardName(undefined)}
                    >
                      <X size={15} />
                    </button>
                  </div>
                )}
              </div>
            </div>
            {duplicate && (
              <p role="alert" className="mt-2 text-xs text-[var(--danger-fg)]">
                A board with this name already exists.
              </p>
            )}
            {!boardIds.length && boardName === undefined && (
              <p className="mt-2 text-xs text-[var(--text-muted)]">
                You can find this report in All reports.
              </p>
            )}
          </fieldset>
        )}
        {change.error && <ErrorBanner title="Could not save report" error={change.error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={change.isPending} onClick={onClose}>
            Cancel
          </Button>
          {report && (
            <Button disabled={invalid} onClick={() => save(true)}>
              Save a copy
            </Button>
          )}
          <Button type="submit" variant="primary" disabled={invalid}>
            {change.isPending ? 'Saving…' : report ? 'Save changes' : 'Save report'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
