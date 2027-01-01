import { useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { Check, LayoutDashboard } from 'lucide-react'
import { Button, ErrorBanner, FieldLabel, Modal } from '../../components/ui-primitives'
import { BOARD_COLORS, newBoard, useChangeLibrary, useLibrary } from '../reports/report-library'
import type { Board, BoardColor } from '../reports/report-library'

const COLORS = {
  violet: 'accent',
  teal: 'success',
  blue: 'info',
  orange: 'warning',
  rose: 'danger',
} as const

export function BoardIcon({
  color,
  small = false,
}: {
  readonly color: BoardColor
  readonly small?: boolean
}) {
  const tone = COLORS[color]
  return (
    <span
      className={`grid shrink-0 place-items-center ${small ? 'size-5 rounded-md' : 'size-9 rounded-lg'}`}
      style={{ background: `var(--${tone}-soft)`, color: `var(--${tone}-fg)` }}
    >
      <LayoutDashboard size={small ? 13 : 18} />
    </span>
  )
}

export function BoardLink({
  board,
  onClick,
}: {
  readonly board: Board
  readonly onClick?: () => void
}) {
  return (
    <Link
      to="/boards/$boardId"
      params={{ boardId: board.id }}
      title={board.name}
      onClick={onClick}
      className="rt-nav-item flex min-w-0 items-center gap-2.5 rounded-lg py-2 pr-3 pl-3 text-[13px]"
    >
      <BoardIcon small color={board.color} />
      <span className="truncate">{board.name}</span>
    </Link>
  )
}

export function reportCount(count: number) {
  return `${count} ${count === 1 ? 'report' : 'reports'}`
}

interface BoardDialogProps {
  readonly projectId: number
  readonly board?: Board
  readonly onClose: () => void
}

export function BoardDialog({ projectId, board, onClose }: BoardDialogProps) {
  const library = useLibrary(projectId)
  const navigate = useNavigate()
  const [name, setName] = useState(board?.name ?? '')
  const [color, setColor] = useState(
    board?.color ?? BOARD_COLORS[library.boards.length % BOARD_COLORS.length]!,
  )
  const change = useChangeLibrary(projectId)
  const duplicate = library.boards.some(
    (item) => item.id !== board?.id && item.name.toLowerCase() === name.trim().toLowerCase(),
  )
  const save = () => {
    if (!name.trim() || duplicate || change.isPending) return
    const next = board ? { ...board, name: name.trim(), color } : newBoard(name, color)
    change.mutate(
      { action: 'save_board', board: next },
      {
        onSuccess: () => {
          onClose()
          if (!board) void navigate({ to: '/boards/$boardId', params: { boardId: next.id } })
        },
      },
    )
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={board ? 'Edit board' : 'New board'}
      maxWidth="sm"
      subtitle={board ? undefined : 'Group related reports in one place.'}
    >
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          save()
        }}
      >
        <FieldLabel htmlFor="board-name" label="Board name">
          <input
            id="board-name"
            className="rt-input"
            placeholder="Onboarding"
            required
            autoFocus
            value={name}
            disabled={change.isPending}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => e.target.select()}
          />
        </FieldLabel>
        {duplicate && (
          <p role="alert" className="text-xs text-[var(--danger-fg)]">
            A board with this name already exists.
          </p>
        )}
        <fieldset disabled={change.isPending}>
          <legend className="mb-2 text-xs font-medium text-[var(--text-secondary)]">
            Board color
          </legend>
          <div className="flex gap-3">
            {BOARD_COLORS.map((tone) => (
              <button
                type="button"
                key={tone}
                aria-label={tone}
                title={tone}
                aria-pressed={tone === color}
                onClick={() => setColor(tone)}
                className="grid size-7 place-items-center rounded-full text-white aria-pressed:ring-2 aria-pressed:ring-[var(--border-strong)] aria-pressed:ring-offset-2 aria-pressed:ring-offset-[var(--bg-surface)]"
                style={{ background: `var(--${COLORS[tone]})` }}
              >
                {color === tone && <Check size={15} strokeWidth={3} />}
              </button>
            ))}
          </div>
        </fieldset>
        {change.error && <ErrorBanner title="Could not save board" error={change.error} />}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" disabled={change.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={change.isPending || !name.trim() || duplicate}
          >
            {change.isPending ? 'Saving…' : board ? 'Save changes' : 'Create board'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}

export function DeleteDialog({
  type,
  name,
  projectId,
  id,
  onClose,
  onDeleted,
}: {
  readonly type: 'board' | 'report'
  readonly name: string
  readonly projectId: number
  readonly id: string
  readonly onDeleted?: () => void
  readonly onClose: () => void
}) {
  const change = useChangeLibrary(projectId)
  return (
    <Modal open title={`Delete ${type}?`} onClose={onClose} maxWidth="sm">
      <p className="text-sm leading-6 break-words text-[var(--text-secondary)]">
        {type === 'board'
          ? `“${name}” will be removed. All its reports will still be available in All reports.`
          : `“${name}” will be deleted from this project and removed from all its boards.`}
      </p>
      {change.error && <ErrorBanner title={`Could not delete ${type}`} error={change.error} />}
      <div className="mt-5 flex justify-end gap-2">
        <Button autoFocus disabled={change.isPending} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="danger"
          disabled={change.isPending}
          onClick={() =>
            change.mutate(
              { action: type === 'board' ? 'delete_board' : 'delete_report', id },
              {
                onSuccess: () => {
                  onClose()
                  onDeleted?.()
                },
              },
            )
          }
        >
          Delete {type}
        </Button>
      </div>
    </Modal>
  )
}
