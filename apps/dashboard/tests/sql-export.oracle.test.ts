/*
 * Contract — RFC 4180 CSV/JSON SQL Export, Schema Grouping/Filtering & Cursor Pagination Stack
 *
 * Owns:
 *   - src/lib/sql-export.ts
 *
 * Laws verified:
 *   1. sql-export-csv-json-schema: serializeToCsv emits valid RFC 4180 CSV with exact quote/CRLF
 *      escaping and optional formula neutralization; serializeToJson preserves column alignment
 *      and deduplicates duplicate column names; groupSqlSchemaTables partitions & sorts
 *      deterministically; filterSqlSchemaTables matches table, source, pg_table, and column names.
 *   2. cursor-pagination-stack-model: Cursor stack operations match an independent stack state
 *      machine (initial page 0 undefined, duplicate/empty next cursor ignored, pop clamps at 0,
 *      reset restores initial state).
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import type { SqlTableSchema } from '../src/api/types.js'
import {
  createCursorStack,
  cursorStackCanPrev,
  cursorStackCurrent,
  cursorStackPopPrev,
  cursorStackPushNext,
  cursorStackReset,
  filterSqlSchemaTables,
  groupSqlSchemaTables,
  serializeToCsv,
  serializeToJson,
} from '../src/lib/sql-export.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

// ---------------------------------------------------------------------------
// Property 1: CSV, JSON, Schema Grouping & Filtering
// ---------------------------------------------------------------------------

interface TableSeed {
  readonly name: string
  readonly schema: string
  readonly qualifiedName: string
  readonly category: 'analytics' | 'warehouse'
  readonly sourceName: string | undefined
  readonly pgTable: string | undefined
  readonly colNames: readonly string[]
}

interface ExportHistory {
  readonly preset:
    | 'generated'
    | 'csv-formula-and-quoting'
    | 'csv-unneutralized-and-empty-query'
    | 'colliding-columns-and-proto'
  readonly columns: readonly string[]
  readonly rows: readonly (readonly (string | number | boolean | null | undefined)[])[]
  readonly includeObjCell: boolean
  readonly neutralizeFormulas: boolean
  readonly prettyJson: boolean
  readonly omitOptions: boolean
  readonly tables: readonly TableSeed[]
  readonly searchQuery: string
}

interface ExportPlan {
  readonly columns: readonly string[]
  readonly rows: readonly (readonly unknown[])[]
  readonly neutralizeFormulas: boolean
  readonly prettyJson: boolean
  readonly omitOptions: boolean
  readonly tables: readonly SqlTableSchema[]
  readonly searchQuery: string
}

const cellPrimArb = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.boolean(),
  fc.integer({ min: -1000, max: 1000 }),
  fc.string({ maxLength: 16 }),
  fc.constantFrom(
    '=SUM(A1:A2)',
    '+cmd|calc',
    '-1+1',
    '@evil',
    '\tindented',
    '\rleadingcr',
    '\n=1',
    '\nleadinglf',
    ' =1+1',
    '   +cmd',
    '   ',
    'a,b',
    'quote"here',
    'line1\nline2',
    'crlf\r\nhere',
  ),
)

const tableSeedArb: fc.Arbitrary<TableSeed> = fc.record({
  name: fc.constantFrom('events', 'persons', 'groups', 'wh_pg_orders', 'wh_pg_users', 'daily_rollups'),
  schema: fc.constantFrom('main', 'events_db'),
  qualifiedName: fc.constantFrom('main.events', 'main.persons', 'main.wh_pg_orders', 'main.same'),
  category: fc.constantFrom('analytics', 'warehouse'),
  sourceName: fc.constantFrom(undefined, 'pg_main', 'billing_db'),
  pgTable: fc.constantFrom(undefined, 'orders', 'customers'),
  colNames: fc.array(fc.constantFrom('id', 'uuid', 'ts_ms', 'email', 'amount_cents'), {
    minLength: 1,
    maxLength: 3,
  }),
})

const exportHistoryArb: fc.Arbitrary<ExportHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'csv-formula-and-quoting',
    'csv-unneutralized-and-empty-query',
    'colliding-columns-and-proto',
  ),
  columns: fc.array(
    fc.constantFrom('id', 'id_1', 'id_2', 'id_2_2', '__proto__', 'name', '=col', 'a,b'),
    {
      minLength: 1,
      maxLength: 5,
    },
  ),
  rows: fc.array(fc.array(cellPrimArb, { minLength: 0, maxLength: 5 }), {
    minLength: 0,
    maxLength: 4,
  }),
  includeObjCell: fc.boolean(),
  neutralizeFormulas: fc.boolean(),
  prettyJson: fc.boolean(),
  omitOptions: fc.boolean(),
  tables: fc.array(tableSeedArb, { minLength: 0, maxLength: 5 }),
  searchQuery: fc.constantFrom('', '  ', 'events', 'WH_PG', 'billing', 'customers', 'amount_cents', 'zzz_none'),
})

function resolveExportPlan(h: ExportHistory): ExportPlan {
  if (h.preset === 'colliding-columns-and-proto') {
    return {
      columns: ['a', 'a', 'a_1', 'a_1', 'a_1_2', 'a_2', 'a', '__proto__'],
      rows: [
        [1, 'DUP_A_1', 'ORIG_A_1', 'DUP_A_1_3', 'ORIG_A_1_2', 'ORIG_A_2', 'DUP_A_6', { x: 1 }],
        [2, 'x', 'y', '\n=1', ' =1+1', '\nplain', 'z', { y: 2 }],
      ],
      neutralizeFormulas: true,
      prettyJson: false,
      omitOptions: false,
      tables: [
        {
          name: 'tbl_a',
          schema: 'main',
          qualified_name: 'main.tbl_a',
          table_type: 'table',
          category: 'warehouse',
          source_name: 'unique_src_needle',
          pg_table: 'orders',
          columns: [],
          row_count_approx: 1,
          row_count_truncated: false,
        },
      ],
      searchQuery: 'unique_src_needle',
    }
  }
  if (h.preset === 'csv-formula-and-quoting') {
    return {
      columns: ['id', 'id', 'id_1'],
      rows: [
        [1, '=1+1', null],
        [2, '+cmd', undefined],
        [3, '-2', { a: true }],
        [4, '@sum', 'quote"and,comma'],
        [5, '\ttab', 'line\nbreak'],
        [6, '\rcr', false],
        [7, '\n=1', ' =1+1'],
        [8, '\nplain', '   '],
      ],
      neutralizeFormulas: true,
      prettyJson: true,
      omitOptions: false,
      tables: [
        {
          name: 'b_tbl',
          schema: 'main',
          qualified_name: 'main.same',
          table_type: 'table',
          category: 'analytics',
          columns: [{ name: 'c1', column_type: 'TEXT', not_null: false, primary_key: false }],
          row_count_approx: 10,
          row_count_truncated: false,
        },
        {
          name: 'a_tbl',
          schema: 'main',
          qualified_name: 'main.same',
          table_type: 'table',
          category: 'analytics',
          columns: [{ name: 'c2', column_type: 'TEXT', not_null: false, primary_key: false }],
          row_count_approx: 5,
          row_count_truncated: false,
        },
        {
          name: 'wh_orders',
          schema: 'main',
          qualified_name: 'main.wh_orders',
          table_type: 'table',
          category: 'warehouse',
          source_name: 'pg_billing',
          pg_table: 'orders',
          columns: [{ name: 'total_usd', column_type: 'REAL', not_null: true, primary_key: false }],
          row_count_approx: 99,
          row_count_truncated: false,
        },
      ],
      searchQuery: 'total_usd',
    }
  }
  if (h.preset === 'csv-unneutralized-and-empty-query') {
    return {
      columns: ['a'],
      rows: [['=SAFE']],
      neutralizeFormulas: false,
      prettyJson: false,
      omitOptions: true,
      tables: [
        {
          name: 'z_tbl',
          schema: 'main',
          qualified_name: 'main.z_tbl',
          table_type: 'table',
          category: 'analytics',
          columns: [],
          row_count_approx: null,
          row_count_truncated: false,
        },
        {
          name: 'a_tbl',
          schema: 'main',
          qualified_name: 'main.a_tbl',
          table_type: 'table',
          category: 'analytics',
          columns: [],
          row_count_approx: null,
          row_count_truncated: false,
        },
      ],
      searchQuery: '   ',
    }
  }

  const rows: (readonly unknown[])[] = h.rows.map((r, rIdx) =>
    h.includeObjCell && rIdx === 0 ? [...r, { nested: rIdx }] : r,
  )
  const tables: SqlTableSchema[] = h.tables.map((t) => ({
    name: t.name,
    schema: t.schema,
    qualified_name: t.qualifiedName,
    table_type: 'table',
    category: t.category,
    ...(t.sourceName !== undefined ? { source_name: t.sourceName } : {}),
    ...(t.pgTable !== undefined ? { pg_table: t.pgTable } : {}),
    columns: t.colNames.map((n, i) => ({
      name: n,
      column_type: i === 0 ? 'INTEGER' : 'TEXT',
      not_null: i === 0,
      primary_key: i === 0,
    })),
    row_count_approx: 42,
    row_count_truncated: false,
  }))
  return {
    columns: h.columns,
    rows,
    neutralizeFormulas: h.omitOptions ? false : h.neutralizeFormulas,
    prettyJson: h.omitOptions ? false : h.prettyJson,
    omitOptions: h.omitOptions,
    tables,
    searchQuery: h.searchQuery,
  }
}

function refCellStr(v: unknown): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'string') return v
  return JSON.stringify(v)
}

function refCsvField(raw: string, neutralize: boolean): string {
  const leads = ['=', '+', '-', '@', '\t', '\r', '\n']
  const needsPrefix =
    neutralize && (leads.includes(raw.charAt(0)) || leads.includes(raw.trimStart().charAt(0)))
  const s = needsPrefix ? `'${raw}` : raw
  if (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return `"${s.split('"').join('""')}"`
  }
  return s
}

function refUniqueKeys(columns: readonly string[]): string[] {
  const reserved = new Set<string>(columns)
  const used = new Set<string>()
  return columns.map((col, idx) => {
    if (!used.has(col)) {
      used.add(col)
      return col
    }
    let key = `${col}_${idx}`
    let suffix = 2
    while (used.has(key) || reserved.has(key)) {
      key = `${col}_${idx}_${suffix}`
      suffix += 1
    }
    used.add(key)
    return key
  })
}

function refExportModel(c: ExportPlan) {
  const csvRows = [c.columns.map((h) => refCsvField(h, c.neutralizeFormulas)).join(',')]
  for (const r of c.rows) {
    const cells: string[] = []
    for (let i = 0; i < c.columns.length; i++) {
      cells.push(refCsvField(refCellStr(r[i]), c.neutralizeFormulas))
    }
    csvRows.push(cells.join(','))
  }
  const csv = `${csvRows.join('\r\n')}\r\n`

  const keys = refUniqueKeys(c.columns)
  const objs = c.rows.map((r) => {
    const o = Object.create(null) as Record<string, unknown>
    for (let i = 0; i < keys.length; i++) {
      o[keys[i]!] = r[i] === undefined ? null : r[i]
    }
    return o
  })
  const json = c.prettyJson ? JSON.stringify(objs, null, 2) : JSON.stringify(objs)

  const cmp = (a: SqlTableSchema, b: SqlTableSchema) =>
    a.qualified_name.localeCompare(b.qualified_name, 'en') || a.name.localeCompare(b.name, 'en')
  const analytics = c.tables.filter((t) => t.category !== 'warehouse').sort(cmp)
  const warehouse = c.tables.filter((t) => t.category === 'warehouse').sort(cmp)

  const needle = c.searchQuery.trim().toLowerCase()
  const filtered = c.tables.filter((t) => {
    const hay = [
      t.name,
      t.qualified_name,
      t.source_name ?? '',
      t.pg_table ?? '',
      ...t.columns.map((col) => col.name),
    ]
    return hay.some((s) => s.toLowerCase().includes(needle))
  })

  return {
    ok: true as const,
    value: {
      csv,
      json,
      allJsonColumnsBijective: true,
      firstOccurrencesPreserved: true,
      protoPreservedWhenPresent: true,
      analytics,
      warehouse,
      filtered,
    },
  }
}

const DEFAULT_HISTORY_STUB: Omit<ExportHistory, 'preset'> = {
  columns: ['id'],
  rows: [],
  includeObjCell: false,
  neutralizeFormulas: false,
  prettyJson: false,
  omitOptions: false,
  tables: [],
  searchQuery: '',
}

oracleProperty({
  id: 'sql-export-csv-json-schema',
  owns: ['src/lib/sql-export.ts'],
  law: {
    statement:
      'SQL CSV/JSON exporters emit exact RFC 4180 / JSON output with optional formula neutralization and duplicate-column preservation; schema grouper/filter match deterministic reference behavior.',
    authority: 'RFC 4180 + M6-A SQL Console specification',
    limits: 'Cell values are JSON-compatible scalars, objects, null, or undefined.',
  },
  histories: {
    arbitrary: exportHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'csv-formula-and-quoting',
        enters: ['formula-neutralized', 'pretty-json', 'has-warehouse', 'nonempty-query'],
        build: (): ExportHistory => ({ ...DEFAULT_HISTORY_STUB, preset: 'csv-formula-and-quoting' }),
      },
      {
        name: 'csv-unneutralized-and-empty-query',
        enters: ['empty-query'],
        build: (): ExportHistory => ({
          ...DEFAULT_HISTORY_STUB,
          preset: 'csv-unneutralized-and-empty-query',
        }),
      },
      {
        name: 'colliding-columns-and-proto',
        enters: ['formula-neutralized', 'has-warehouse', 'nonempty-query'],
        build: (): ExportHistory => ({
          ...DEFAULT_HISTORY_STUB,
          preset: 'colliding-columns-and-proto',
        }),
      },
    ],
    states: ['formula-neutralized', 'pretty-json', 'has-warehouse', 'empty-query', 'nonempty-query'],
  },
  resolve: resolveExportPlan,
  label: (h) => `${h.preset}:cols=${h.columns.length}`,
  reached: (c) => {
    const out: string[] = []
    if (c.neutralizeFormulas) out.push('formula-neutralized')
    if (c.prettyJson) out.push('pretty-json')
    if (c.tables.some((t) => t.category === 'warehouse')) out.push('has-warehouse')
    if (c.searchQuery.trim().length === 0) out.push('empty-query')
    else out.push('nonempty-query')
    return out
  },
  model: (c) => refExportModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const grouped = groupSqlSchemaTables(c.tables)
        const csv = c.omitOptions
          ? serializeToCsv(c.columns, c.rows)
          : serializeToCsv(c.columns, c.rows, { neutralizeFormulas: c.neutralizeFormulas })
        const json = c.omitOptions
          ? serializeToJson(c.columns, c.rows)
          : serializeToJson(c.columns, c.rows, { pretty: c.prettyJson })
        const parsedRows = JSON.parse(json) as Record<string, unknown>[]
        const allJsonColumnsBijective =
          parsedRows.length === c.rows.length &&
          parsedRows.every((rowObj, rIdx) => {
            const ownKeys = Object.keys(rowObj)
            const expectedRow = c.rows[rIdx]!
            const values = ownKeys.map((k) => rowObj[k])
            return (
              ownKeys.length === c.columns.length &&
              new Set(ownKeys).size === c.columns.length &&
              values.length === c.columns.length &&
              values.every(
                (v, colIdx) =>
                  JSON.stringify(v) ===
                  JSON.stringify(expectedRow[colIdx] === undefined ? null : expectedRow[colIdx]),
              )
            )
          })
        const firstIdxByCol = new Map<string, number>()
        c.columns.forEach((col, colIdx) => {
          if (!firstIdxByCol.has(col)) firstIdxByCol.set(col, colIdx)
        })
        const firstOccurrencesPreserved = parsedRows.every((rowObj, rIdx) => {
          const expectedRow = c.rows[rIdx]!
          return Array.from(firstIdxByCol.entries()).every(([col, colIdx]) => {
            if (col === '__proto__') return true
            const expectedVal = expectedRow[colIdx] === undefined ? null : expectedRow[colIdx]
            return (
              Object.prototype.hasOwnProperty.call(rowObj, col) &&
              JSON.stringify(rowObj[col]) === JSON.stringify(expectedVal)
            )
          })
        })
        const protoPreservedWhenPresent =
          c.rows.length === 0 || !c.columns.includes('__proto__') || json.includes('"__proto__":')
        return {
          csv,
          json,
          allJsonColumnsBijective,
          firstOccurrencesPreserved,
          protoPreservedWhenPresent,
          analytics: grouped.analytics,
          warehouse: grouped.warehouse,
          filtered: filterSqlSchemaTables(c.tables, c.searchQuery),
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'sql-export-csv-json-schema', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'drops-formula-neutralization',
      law: 'sql-export-csv-json-schema',
      history: { constructed: 'csv-formula-and-quoting' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    csv: String((obs.value as { value: { csv: string } }).value.csv).replace(
                      "'=1+1",
                      '=1+1',
                    ),
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: Cursor Pagination Stack State Machine
// ---------------------------------------------------------------------------

type CursorOp =
  | { readonly kind: 'push'; readonly cursor: string | undefined }
  | { readonly kind: 'pop' }
  | { readonly kind: 'reset' }

const cursorOpArb: fc.Arbitrary<CursorOp> = fc.oneof(
  fc.record({
    kind: fc.constant('push' as const),
    cursor: fc.constantFrom(undefined, '', 'c1', 'c2', 'c3'),
  }),
  fc.record({ kind: fc.constant('pop' as const) }),
  fc.record({ kind: fc.constant('reset' as const) }),
)

oracleProperty({
  id: 'cursor-pagination-stack-model',
  owns: ['src/lib/sql-export.ts'],
  law: {
    statement:
      'Cursor pagination stack maintains page 0 cursor=undefined, ignores undefined/empty/duplicate consecutive cursors, pops cleanly down to page 0, and resets to initial state.',
    authority: 'M6-A Cursor Explorer specification',
    limits: 'Arbitrary sequences of push/pop/reset operations.',
  },
  histories: {
    arbitrary: fc.array(cursorOpArb, { minLength: 1, maxLength: 20 }),
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'ops:8',
        enters: ['at-root', 'pushed', 'popped', 'reset'],
        build: () => [
          { kind: 'pop' as const },
          { kind: 'push' as const, cursor: undefined },
          { kind: 'push' as const, cursor: '' },
          { kind: 'push' as const, cursor: 'c1' },
          { kind: 'push' as const, cursor: 'c1' },
          { kind: 'push' as const, cursor: 'c2' },
          { kind: 'pop' as const },
          { kind: 'reset' as const },
        ],
      },
    ],
    states: ['pushed', 'popped', 'reset', 'at-root'],
  },
  label: (ops) => `ops:${ops.length}`,
  reached: (ops) => {
    const out: string[] = ['at-root']
    if (ops.some((o) => o.kind === 'push' && o.cursor !== undefined && o.cursor.length > 0)) {
      out.push('pushed')
    }
    if (ops.some((o) => o.kind === 'pop')) out.push('popped')
    if (ops.some((o) => o.kind === 'reset')) out.push('reset')
    return out
  },
  model: (ops) => {
    let stack: (string | undefined)[] = [undefined]
    const steps: { pageIndex: number; canPrev: boolean; current: string | undefined }[] = [
      { pageIndex: 0, canPrev: false, current: undefined },
    ]
    for (const op of ops) {
      if (op.kind === 'push') {
        const cur = stack[stack.length - 1]
        if (op.cursor !== undefined && op.cursor.length > 0 && op.cursor !== cur) {
          stack = [...stack, op.cursor]
        }
      } else if (op.kind === 'pop') {
        if (stack.length > 1) {
          stack = stack.slice(0, stack.length - 1)
        }
      } else {
        stack = [undefined]
      }
      const pageIndex = stack.length - 1
      steps.push({
        pageIndex,
        canPrev: pageIndex > 0,
        current: stack[pageIndex],
      })
    }
    return { ok: true as const, value: steps }
  },
  driver: (ops, observe) => {
    observe(
      'steps',
      captureCall(() => {
        let state = createCursorStack()
        const steps: { pageIndex: number; canPrev: boolean; current: string | undefined }[] = [
          {
            pageIndex: state.pageIndex,
            canPrev: cursorStackCanPrev(state),
            current: cursorStackCurrent(state),
          },
        ]
        for (const op of ops) {
          if (op.kind === 'push') {
            state = cursorStackPushNext(state, op.cursor)
          } else if (op.kind === 'pop') {
            state = cursorStackPopPrev(state)
          } else {
            state = cursorStackReset()
          }
          steps.push({
            pageIndex: state.pageIndex,
            canPrev: cursorStackCanPrev(state),
            current: cursorStackCurrent(state),
          })
        }
        return steps
      }),
    )
  },
  check: (_ops, trace, expected) =>
    differs('steps', 'cursor-pagination-stack-model', getObs(trace, 'steps'), expected) ?? pass,
  calibrations: [
    {
      name: 'allows-duplicate-consecutive-cursor',
      law: 'cursor-pagination-stack-model',
      history: { constructed: 'ops:8' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'steps'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: (
                    obs.value as {
                      value: {
                        pageIndex: number
                        canPrev: boolean
                        current: string | undefined
                      }[]
                    }
                  ).value.map((s, i) => (i === 5 ? { ...s, pageIndex: 2 } : s)),
                },
              }
            : obs,
        ),
    },
  ],
})
