import { useState } from 'react'
import { Search } from 'lucide-react'
import { Button, ErrorBanner, Modal } from '../../components/ui-primitives'
import { REPORTS, ReportIcon } from '../reports/report-navigation'
import { addToBoard, useChangeLibrary } from '../reports/report-library'
import type { Board, SavedReport } from '../reports/report-library'

export function AddReportsDialog({
  board,
  available,
  projectId,
  onClose,
}: {
  readonly board: Board
  readonly available: readonly SavedReport[]
  readonly projectId: number
  readonly onClose: () => void
}) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const change = useChangeLibrary(projectId)
  const matches = available.filter((report) =>
    report.title.toLowerCase().includes(search.trim().toLowerCase()),
  )
  return (
    <Modal
      open
      title="Add saved reports"
      subtitle={`Add reports to ${board.name}. Edits will appear on every board that uses them.`}
      onClose={onClose}
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (!selected.length || change.isPending) return
          change.mutate(
            { action: 'save_board', board: addToBoard(board, selected) },
            { onSuccess: onClose },
          )
        }}
      >
        <div className="relative">
          <Search
            size={15}
            className="absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            type="search"
            className="rt-input w-full !pl-9"
            aria-label="Search saved reports"
            placeholder="Search saved reports…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            autoFocus
          />
        </div>
        <div className="rt-scrollbar max-h-[45vh] overflow-y-auto">
          {matches.map((report) => (
            <label
              key={report.id}
              className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2.5 hover:bg-[var(--bg-elevated)]"
            >
              <input
                type="checkbox"
                disabled={change.isPending}
                aria-label={report.title}
                checked={selected.includes(report.id)}
                onChange={(e) =>
                  setSelected(
                    e.target.checked
                      ? [...selected, report.id]
                      : selected.filter((id) => id !== report.id),
                  )
                }
              />
              <ReportIcon kind={report.kind} />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{report.title}</p>
                <p className="text-xs text-[var(--text-muted)]">{REPORTS[report.kind].title}</p>
              </div>
            </label>
          ))}
          {!matches.length && (
            <p className="py-4 text-center text-sm text-[var(--text-secondary)]">
              No matching reports
            </p>
          )}
        </div>
        {change.error && <ErrorBanner title="Could not add reports" error={change.error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" disabled={change.isPending} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={change.isPending || !selected.length}>
            {selected.length > 1 ? `Add ${selected.length} reports` : 'Add to board'}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
