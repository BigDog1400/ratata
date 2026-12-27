import type { SqlTableSchema } from '../api/types.js'

export interface CsvExportOptions {
  readonly neutralizeFormulas?: boolean
}

export interface JsonExportOptions {
  readonly pretty?: boolean
}

const FORMULA_LEAD_CHARS = new Set(['=', '+', '-', '@', '\t', '\r', '\n'])

function stringifyCell(value: unknown): string {
  if (value === null || value === undefined) {
    return ''
  }
  if (typeof value === 'string') {
    return value
  }
  return JSON.stringify(value)
}

function escapeCsvCell(raw: string, neutralizeFormulas: boolean): string {
  const shouldNeutralize =
    neutralizeFormulas &&
    (FORMULA_LEAD_CHARS.has(raw.charAt(0)) || FORMULA_LEAD_CHARS.has(raw.trimStart().charAt(0)))
  const text = shouldNeutralize ? `'${raw}` : raw
  if (
    text.includes(',') ||
    text.includes('"') ||
    text.includes('\n') ||
    text.includes('\r')
  ) {
    return `"${text.replace(/"/g, '""')}"`
  }
  return text
}

export function serializeToCsv(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  options?: CsvExportOptions,
): string {
  const neutralize = options?.neutralizeFormulas === true
  const lines: string[] = [columns.map((col) => escapeCsvCell(col, neutralize)).join(',')]
  for (const row of rows) {
    const cells: string[] = []
    for (let i = 0; i < columns.length; i++) {
      cells.push(escapeCsvCell(stringifyCell(row[i]), neutralize))
    }
    lines.push(cells.join(','))
  }
  return `${lines.join('\r\n')}\r\n`
}

export function serializeToJson(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  options?: JsonExportOptions,
): string {
  const originalNames = new Set<string>(columns)
  const seen = new Set<string>()
  const uniqueKeys: string[] = columns.map((col, idx) => {
    if (!seen.has(col)) {
      seen.add(col)
      return col
    }
    let candidate = `${col}_${idx}`
    let suffix = 2
    while (seen.has(candidate) || originalNames.has(candidate)) {
      candidate = `${col}_${idx}_${suffix}`
      suffix += 1
    }
    seen.add(candidate)
    return candidate
  })
  const objects = rows.map((row) => {
    const obj = Object.create(null) as Record<string, unknown>
    for (let i = 0; i < uniqueKeys.length; i++) {
      const value = row[i]
      obj[uniqueKeys[i]!] = value === undefined ? null : value
    }
    return obj
  })
  return options?.pretty === true ? JSON.stringify(objects, null, 2) : JSON.stringify(objects)
}

export interface GroupedSqlSchemaTables {
  readonly analytics: readonly SqlTableSchema[]
  readonly warehouse: readonly SqlTableSchema[]
}

function compareSchemaTables(a: SqlTableSchema, b: SqlTableSchema): number {
  return (
    a.qualified_name.localeCompare(b.qualified_name, 'en') || a.name.localeCompare(b.name, 'en')
  )
}

export function groupSqlSchemaTables(
  tables: readonly SqlTableSchema[],
): GroupedSqlSchemaTables {
  const analytics: SqlTableSchema[] = []
  const warehouse: SqlTableSchema[] = []
  for (const table of tables) {
    if (table.category === 'warehouse') {
      warehouse.push(table)
    } else {
      analytics.push(table)
    }
  }
  analytics.sort(compareSchemaTables)
  warehouse.sort(compareSchemaTables)
  return { analytics, warehouse }
}

export function filterSqlSchemaTables(
  tables: readonly SqlTableSchema[],
  query: string,
): readonly SqlTableSchema[] {
  const needle = query.trim().toLowerCase()
  return tables.filter((table) => {
    if (
      table.name.toLowerCase().includes(needle) ||
      table.qualified_name.toLowerCase().includes(needle) ||
      (table.source_name !== undefined && table.source_name.toLowerCase().includes(needle)) ||
      (table.pg_table !== undefined && table.pg_table.toLowerCase().includes(needle))
    ) {
      return true
    }
    return table.columns.some((col) => col.name.toLowerCase().includes(needle))
  })
}

export interface CursorStackState {
  readonly cursors: readonly (string | undefined)[]
  readonly pageIndex: number
}

export function createCursorStack(): CursorStackState {
  return { cursors: [undefined], pageIndex: 0 }
}

export function cursorStackCanPrev(state: CursorStackState): boolean {
  return state.pageIndex > 0
}

export function cursorStackCurrent(state: CursorStackState): string | undefined {
  return state.cursors[state.pageIndex]
}

export function cursorStackPushNext(
  state: CursorStackState,
  nextCursor: string | undefined,
): CursorStackState {
  if (
    nextCursor === undefined ||
    nextCursor.length === 0 ||
    nextCursor === state.cursors[state.pageIndex]
  ) {
    return state
  }
  return {
    cursors: [...state.cursors.slice(0, state.pageIndex + 1), nextCursor],
    pageIndex: state.pageIndex + 1,
  }
}

export function cursorStackPopPrev(state: CursorStackState): CursorStackState {
  if (state.pageIndex <= 0) {
    return state
  }
  return {
    cursors: state.cursors.slice(0, state.pageIndex),
    pageIndex: state.pageIndex - 1,
  }
}

export function cursorStackReset(): CursorStackState {
  return createCursorStack()
}
