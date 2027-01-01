import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react'
import { useMemo, useRef } from 'react'
import { useTable } from '@tanstack/react-table'
import type { RowData, SortingState } from '@tanstack/react-table'
import { useVirtualizer } from '@tanstack/react-virtual'
import { cursorStackCanPrev } from '../lib'
import type { CursorStackState } from '../lib'
import { v9TableFeatures } from './data-table'
import type { V9ColumnDefList } from './data-table'
import { Button, EmptyState } from './ui-primitives'

export interface VirtualDataTableProps<TData extends RowData> {
  readonly data: readonly TData[]
  readonly columns: V9ColumnDefList<TData>
  readonly height?: number
  readonly estimateRowHeight?: number
  readonly overscan?: number
  readonly initialSorting?: SortingState
  readonly emptyTitle?: string
  readonly emptyDescription?: string
  readonly onRowClick?: (row: TData) => void
  readonly selectedRowId?: string
  readonly getRowId?: (row: TData, index: number) => string
}

export function VirtualDataTable<TData extends RowData>({
  data,
  columns,
  height = 480,
  estimateRowHeight = 40,
  overscan = 8,
  initialSorting,
  emptyTitle = 'No rows found',
  emptyDescription,
  onRowClick,
  selectedRowId,
  getRowId,
}: VirtualDataTableProps<TData>) {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const mutableData = useMemo(() => [...data], [data])

  const table = useTable({
    features: v9TableFeatures,
    data: mutableData,
    columns,
    ...(getRowId !== undefined ? { getRowId } : {}),
    ...(initialSorting !== undefined
      ? { initialState: { sorting: initialSorting } }
      : {}),
  })

  const rows = table.getRowModel().rows

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => estimateRowHeight,
    overscan,
    initialRect: { width: 900, height },
    observeElementRect: (instance, cb) => {
      const element = instance.scrollElement
      if (element === null) {
        cb({ width: 900, height })
        return
      }
      const measure = () => {
        const rect = element.getBoundingClientRect()
        cb({
          width: rect.width > 0 ? rect.width : 900,
          height: rect.height > 0 ? rect.height : height,
        })
      }
      measure()
      if (typeof ResizeObserver === 'undefined') {
        return
      }
      const observer = new ResizeObserver(measure)
      observer.observe(element)
      return () => {
        observer.disconnect()
      }
    },
  })

  if (rows.length === 0) {
    return <EmptyState title={emptyTitle} description={emptyDescription} />
  }

  const virtualItems = rowVirtualizer.getVirtualItems()
  const totalSize = rowVirtualizer.getTotalSize()
  const paddingTop = virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0
  const lastVirtual = virtualItems[virtualItems.length - 1]
  const paddingBottom = lastVirtual !== undefined ? Math.max(0, totalSize - lastVirtual.end) : 0
  const colCount = Math.max(1, table.getAllLeafColumns().length)
  const effectiveHeight = Math.min(height, Math.max(96, rows.length * estimateRowHeight + 42))

  return (
    <div
      ref={scrollRef}
      className="rt-scrollbar overflow-auto rounded-md"
      style={{
        height: `${effectiveHeight}px`,
        border: '1px solid var(--border-subtle)',
      }}
    >
      <table className="w-full border-collapse text-left text-sm">
        <thead
          className="sticky top-0 z-10"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderBottom: '1px solid var(--border-default)',
          }}
        >
          {table.getHeaderGroups().map((headerGroup) => (
            <tr key={headerGroup.id}>
              {headerGroup.headers.map((header) => {
                const canSort = header.column.getCanSort()
                const sortDir = header.column.getIsSorted()
                return (
                  <th
                    key={header.id}
                    scope="col"
                    aria-sort={
                      sortDir === 'asc'
                        ? 'ascending'
                        : sortDir === 'desc'
                          ? 'descending'
                          : undefined
                    }
                    className="px-3.5 py-2.5 text-xs font-medium whitespace-nowrap"
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {header.isPlaceholder ? null : canSort ? (
                      <button
                        type="button"
                        onClick={header.column.getToggleSortingHandler()}
                        className="inline-flex cursor-pointer items-center gap-1.5 hover:opacity-80"
                        style={{ color: 'inherit' }}
                      >
                        <table.FlexRender header={header} />
                        <span aria-hidden="true" className="text-[11px] opacity-75">
                          {sortDir === 'asc' ? <ArrowUp size={13} /> : sortDir === 'desc' ? <ArrowDown size={13} /> : <ArrowUpDown size={12} />}
                        </span>
                      </button>
                    ) : (
                      <table.FlexRender header={header} />
                    )}
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {paddingTop > 0 ? (
            <tr>
              <td colSpan={colCount} style={{ height: `${paddingTop}px`, padding: 0 }} />
            </tr>
          ) : null}
          {virtualItems.map((virtualRow) => {
            const row = rows[virtualRow.index]
            if (row === undefined) {
              return null
            }
            const isSelected = selectedRowId !== undefined && row.id === selectedRowId
            return (
              <tr
                key={row.id}
                data-index={virtualRow.index}
                onClick={onRowClick !== undefined ? () => onRowClick(row.original) : undefined}
                className={onRowClick !== undefined ? 'cursor-pointer transition-colors' : ''}
                style={{
                  height: `${virtualRow.size}px`,
                  borderBottom: '1px solid var(--border-subtle)',
                  backgroundColor: isSelected ? 'var(--accent-soft)' : undefined,
                }}
              >
                {row.getAllCells().map((cell) => (
                  <td
                    key={cell.id}
                    className="px-3.5 py-2 align-middle text-[13px]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            )
          })}
          {paddingBottom > 0 ? (
            <tr>
              <td colSpan={colCount} style={{ height: `${paddingBottom}px`, padding: 0 }} />
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  )
}

export interface CursorPaginationBarProps {
  readonly stack: CursorStackState
  readonly hasMore: boolean
  readonly nextCursor?: string
  readonly isFetching?: boolean
  readonly itemCount?: number
  readonly onPrev: () => void
  readonly onNext: () => void
  readonly onReset?: () => void
}

export function CursorPaginationBar({
  stack,
  hasMore,
  nextCursor,
  isFetching = false,
  itemCount,
  onPrev,
  onNext,
  onReset,
}: CursorPaginationBarProps) {
  const canPrev = cursorStackCanPrev(stack)
  const canNext = hasMore && nextCursor !== undefined && nextCursor.length > 0

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 pt-3 text-xs"
      style={{ color: 'var(--text-secondary)' }}
    >
      <div className="flex items-center gap-3 tabular-nums">
        <span>Page {stack.pageIndex + 1}</span>
        {itemCount !== undefined ? <span>Showing {itemCount} items</span> : null}
      </div>
      <div className="flex items-center gap-2">
        {onReset !== undefined && canPrev ? (
          <Button size="sm" variant="ghost" disabled={isFetching} onClick={onReset}>
            First page
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" disabled={!canPrev || isFetching} onClick={onPrev}>
          Previous
        </Button>
        <Button size="sm" variant="secondary" disabled={!canNext || isFetching} onClick={onNext}>
          Next
        </Button>
      </div>
    </div>
  )
}
