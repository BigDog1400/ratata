import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, Search } from 'lucide-react'
import {
  columnFilteringFeature,
  createColumnHelper,
  createFilteredRowModel,
  createSortedRowModel,
  filterFns,
  globalFilteringFeature,
  rowSortingFeature,
  sortFns,
  tableFeatures,
  useTable,
} from '@tanstack/react-table'
import type { RowData, SortingState, TableOptions } from '@tanstack/react-table'
import { EmptyState } from './ui-primitives'

export const v9TableFeatures = tableFeatures({
  rowSortingFeature,
  columnFilteringFeature,
  globalFilteringFeature,
  sortedRowModel: createSortedRowModel(),
  filteredRowModel: createFilteredRowModel(),
  sortFns,
  filterFns,
})

export type V9TableFeatures = typeof v9TableFeatures
export type V9ColumnDefList<TData extends RowData> = TableOptions<V9TableFeatures, TData>['columns']

export function createV9ColumnHelper<TData extends RowData>() {
  return createColumnHelper<V9TableFeatures, TData>()
}

export interface DataTableProps<TData extends RowData> {
  readonly data: readonly TData[]
  readonly columns: V9ColumnDefList<TData>
  readonly initialSorting?: SortingState
  readonly searchable?: boolean
  readonly searchPlaceholder?: string
  readonly searchHeading?: ReactNode
  readonly emptyTitle?: string
  readonly emptyDescription?: string
  readonly onRowClick?: (row: TData) => void
  readonly getRowId?: (row: TData, index: number) => string
}

export function DataTable<TData extends RowData>({
  data,
  columns,
  initialSorting,
  searchable = false,
  searchHeading,
  searchPlaceholder = 'Filter rows…',
  emptyTitle = 'No rows to display',
  emptyDescription,
  onRowClick,
  getRowId,
}: DataTableProps<TData>) {
  const [searchText, setSearchText] = useState('')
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

  const handleSearch = (value: string) => {
    setSearchText(value)
    table.setGlobalFilter(value)
  }

  const rows = table.getRowModel().rows

  return (
    <div className="space-y-3">
      {searchable ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          {searchHeading}
          <div className="relative min-w-0 max-w-xs flex-1">
            <Search size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="search"
              value={searchText}
              onChange={(event) => handleSearch(event.target.value)}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              className="rt-input w-full !pl-9"
            />
          </div>
          {!searchHeading && <span className="text-xs tabular-nums text-[var(--text-muted)]">
            {rows.length} {rows.length === 1 ? 'row' : 'rows'}
          </span>}
        </div>
      ) : null}

      {rows.length === 0 ? (
        <EmptyState title={searchText ? 'No matching rows' : emptyTitle} description={searchText ? 'Try a different search.' : emptyDescription} />
      ) : (
        <div
          className="overflow-x-auto rounded-lg"
          style={{ border: '1px solid var(--border-subtle)' }}
        >
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              {table.getHeaderGroups().map((headerGroup) => (
                <tr
                  key={headerGroup.id}
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    borderBottom: '1px solid var(--border-default)',
                  }}
                >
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
                        className="px-3.5 py-2.5 text-xs font-medium"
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
              {rows.map((row) => (
                <tr
                  key={row.id}
                  onClick={onRowClick !== undefined ? () => onRowClick(row.original) : undefined}
                  className={onRowClick !== undefined ? 'cursor-pointer hover:bg-[var(--accent-soft)]' : 'hover:bg-[var(--bg-elevated)]'}
                  style={{
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  {row.getAllCells().map((cell) => (
                    <td
                      key={cell.id}
                      className="px-3.5 py-3 align-middle text-[13px]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <table.FlexRender cell={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
