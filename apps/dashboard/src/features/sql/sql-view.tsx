import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../../api'
import type { SqlQueryResponse, SqlTableSchema } from '../../api'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  PageHeader,
  VirtualDataTable,
  createV9ColumnHelper,
  extractErrorMessage,
} from '../../components'
import {
  filterSqlSchemaTables,
  formatCompactNumber,
  formatDurationMs,
  groupSqlSchemaTables,
  parseSqlParamsJson,
  serializeToCsv,
  serializeToJson,
  validateSqlQueryInput,
} from '../../lib'
import { queryKeys, useApiClient, useAuth, useProject } from '../../state'
import { WarehousePanel } from './warehouse-panel'

export type SqlTab = 'console' | 'warehouse'

export interface SqlSearchParams {
  readonly tab?: SqlTab
  readonly sql?: string
}

export interface SqlViewProps {
  readonly search: SqlSearchParams
}

interface SqlResultRow {
  readonly rowIndex: number
  readonly cells: readonly unknown[]
}

const sqlResultColHelper = createV9ColumnHelper<SqlResultRow>()

const DEFAULT_SQL_QUERY =
  'SELECT id, ts_ms, event, person_id, uuid, properties FROM events_v ORDER BY ts_ms DESC LIMIT 50'

function formatCellDisplay(value: unknown): string {
  if (value === null || value === undefined) {
    return 'NULL'
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function triggerFileDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = filename
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') {
    return true
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true
  }
  return false
}

export function SqlView({ search }: SqlViewProps) {
  const { activeProject } = useProject()
  const navigate = useNavigate()
  const projectId = activeProject?.id ?? null

  const committedProjectIdRef = useRef<number | null>(null)
  const suppressedSqlRef = useRef<string | null>(null)

  const isProjectSwitch =
    projectId !== null &&
    committedProjectIdRef.current !== null &&
    committedProjectIdRef.current !== projectId

  const matchesSuppressedSql =
    suppressedSqlRef.current !== null && suppressedSqlRef.current === search.sql

  const suppressStaleSql = isProjectSwitch || matchesSuppressedSql

  useEffect(() => {
    if (projectId === null) {
      return
    }
    const prevProjectId = committedProjectIdRef.current
    if (prevProjectId !== null && prevProjectId !== projectId) {
      committedProjectIdRef.current = projectId
      if (search.sql !== undefined) {
        suppressedSqlRef.current = search.sql
        void navigate({
          to: '/sql',
          search: search.tab !== undefined ? { tab: search.tab } : {},
          replace: true,
        })
      } else {
        suppressedSqlRef.current = null
      }
      return
    }
    committedProjectIdRef.current = projectId
    if (suppressedSqlRef.current !== null && !matchesSuppressedSql) {
      suppressedSqlRef.current = null
    }
  }, [projectId, search.tab, search.sql, matchesSuppressedSql, navigate])

  if (projectId === null) {
    return null
  }

  const effectiveSearch: SqlSearchParams = suppressStaleSql
    ? search.tab !== undefined
      ? { tab: search.tab }
      : {}
    : search

  return <SqlViewContent key={projectId} projectId={projectId} search={effectiveSearch} />
}

interface SqlViewContentProps {
  readonly projectId: number
  readonly search: SqlSearchParams
}

function SqlViewContent({ projectId, search }: SqlViewContentProps) {
  const api = useApiClient()
  const auth = useAuth()
  const navigate = useNavigate()

  const activeTab: SqlTab = search.tab ?? 'console'

  const [sqlText, setSqlText] = useState(search.sql ?? DEFAULT_SQL_QUERY)
  const [paramsText, setParamsText] = useState('')
  const [limitText, setLimitText] = useState('500')
  const [schemaOpen, setSchemaOpen] = useState(true)
  const [schemaSearch, setSchemaSearch] = useState('')
  const [expandedTables, setExpandedTables] = useState<ReadonlySet<string>>(() => new Set())

  const [isRunning, setIsRunning] = useState(false)
  const [cancelledNotice, setCancelledNotice] = useState(false)
  const [queryError, setQueryError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<readonly string[]>([])
  const [result, setResult] = useState<SqlQueryResponse | null>(null)

  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const userCancelledRef = useRef(false)
  const mountedRef = useRef(true)

  // Sync incoming ?sql= search parameter
  useEffect(() => {
    if (search.sql !== undefined) {
      setSqlText(search.sql)
    }
  }, [search.sql])

  // Abort any running query on unmount (StrictMode-safe)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      userCancelledRef.current = false
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
    }
  }, [])

  const schemaQuery = useQuery({
    queryKey: queryKeys.sqlSchema(projectId),
    queryFn: ({ signal }) => api.getSqlSchema(projectId, { signal }),
  })

  const filteredSchema = useMemo(() => {
    const tables = schemaQuery.data?.tables ?? []
    const matched = filterSqlSchemaTables(tables, schemaSearch)
    return groupSqlSchemaTables(matched)
  }, [schemaQuery.data, schemaSearch])

  const firstWarehouseTable = filteredSchema.warehouse[0]?.name

  const sampleQueries = useMemo(
    () => [
      {
        label: 'Recent Events (events_v)',
        sql: DEFAULT_SQL_QUERY,
      },
      {
        label: 'Event Counts + json_extract',
        sql: "SELECT event, json_extract(properties, '$.$browser') AS browser, COUNT(*) AS cnt FROM events_v GROUP BY 1, 2 ORDER BY cnt DESC LIMIT 50",
      },
      {
        label: 'Synced Warehouse Join',
        sql:
          firstWarehouseTable !== undefined
            ? `SELECT e.event, COUNT(*) AS cnt FROM events_v e JOIN ${firstWarehouseTable} w ON 1 = 1 GROUP BY e.event ORDER BY cnt DESC LIMIT 50`
            : 'SELECT p.id, p.is_identified, COUNT(e.uuid) AS event_count FROM persons p LEFT JOIN events_v e ON e.person_id = p.id GROUP BY p.id ORDER BY event_count DESC LIMIT 50',
      },
    ],
    [firstWarehouseTable],
  )

  const resultRows = useMemo<readonly SqlResultRow[]>(() => {
    if (result === null) {
      return []
    }
    return result.rows.map((cells, rowIndex) => ({ rowIndex, cells }))
  }, [result])

  const resultColumns = useMemo(() => {
    if (result === null) {
      return []
    }
    return sqlResultColHelper.columns(
      result.columns.map((colName, colIndex) =>
        sqlResultColHelper.accessor((row) => formatCellDisplay(row.cells[colIndex]), {
          id: `col_${colIndex}`,
          header: colName,
          cell: (info) => {
            const raw = info.row.original.cells[colIndex]
            const isNull = raw === null || raw === undefined
            return (
              <span
                className="inline-block max-w-[320px] truncate font-mono text-xs"
                title={info.getValue()}
                style={{
                  color: isNull ? 'var(--text-muted)' : 'var(--text-primary)',
                  fontStyle: isNull ? 'italic' : 'normal',
                }}
              >
                {info.getValue()}
              </span>
            )
          },
        }),
      ),
    )
  }, [result])

  const setTab = (nextTab: SqlTab, nextSql?: string) => {
    void navigate({
      to: '/sql',
      search: {
        tab: nextTab,
        ...(nextSql !== undefined ? { sql: nextSql } : {}),
      },
    })
  }

  const insertIdentifier = (ident: string) => {
    const textarea = editorRef.current
    if (textarea !== null && typeof textarea.selectionStart === 'number') {
      const start = textarea.selectionStart
      const end = textarea.selectionEnd ?? start
      setSqlText((prev) => `${prev.slice(0, start)}${ident}${prev.slice(end)}`)
    } else {
      setSqlText((prev) => (prev.trim().length === 0 ? ident : `${prev} ${ident}`))
    }
  }

  const handleRunQuery = async () => {
    setValidationErrors([])
    setQueryError(null)
    setCancelledNotice(false)

    const parsedParams = parseSqlParamsJson(paramsText)
    if (!parsedParams.ok) {
      setValidationErrors([`params: ${parsedParams.error}`])
      return
    }

    const parsedLimit = limitText.trim().length > 0 ? Number(limitText.trim()) : undefined
    const requestPayload = {
      sql: sqlText,
      ...(paramsText.trim().length > 0 ? { params: parsedParams.value } : {}),
      ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    }

    const validation = validateSqlQueryInput(requestPayload)
    if (!validation.valid) {
      setValidationErrors(validation.errors.map((e) => `${e.field}: ${e.message}`))
      return
    }

    userCancelledRef.current = false
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    setIsRunning(true)

    try {
      const response = await api.runSqlQuery(projectId, requestPayload, {
        signal: controller.signal,
      })
      if (mountedRef.current && abortControllerRef.current === controller) {
        setResult(response)
      }
    } catch (err) {
      if (!mountedRef.current) {
        return
      }
      if (err instanceof ApiError && err.status === 401) {
        auth.handleUnauthorized()
        return
      }
      if (controller.signal.aborted || isAbortError(err)) {
        if (userCancelledRef.current) {
          setCancelledNotice(true)
        }
      } else if (abortControllerRef.current === controller) {
        setQueryError(extractErrorMessage(err, 'SQL query execution failed'))
      }
    } finally {
      if (mountedRef.current && abortControllerRef.current === controller) {
        abortControllerRef.current = null
        setIsRunning(false)
      }
    }
  }

  const handleCancelQuery = () => {
    if (abortControllerRef.current !== null) {
      userCancelledRef.current = true
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsRunning(false)
      setCancelledNotice(true)
    }
  }

  const handleExportCsv = () => {
    if (result === null) return
    const csv = serializeToCsv(result.columns, result.rows, { neutralizeFormulas: true })
    triggerFileDownload(csv, 'ratata-query-results.csv', 'text/csv;charset=utf-8')
  }

  const handleExportJson = () => {
    if (result === null) return
    const json = serializeToJson(result.columns, result.rows, { pretty: true })
    triggerFileDownload(json, 'ratata-query-results.json', 'application/json;charset=utf-8')
  }

  const toggleTableExpanded = (key: string) => {
    setExpandedTables((prev) => {
      const next = new Set(prev)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const renderSchemaGroup = (
    heading: string,
    tables: readonly SqlTableSchema[],
    testId: string,
  ) => (
    <div className="space-y-1.5" data-testid={testId}>
      <div
        className="flex items-center justify-between text-[11px] font-semibold tracking-wider uppercase"
        style={{ color: 'var(--text-muted)' }}
      >
        <span>{heading}</span>
        <span className="tabular-nums">{tables.length}</span>
      </div>
      {tables.length === 0 ? (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          No matching tables.
        </p>
      ) : (
        <ul className="space-y-1">
          {tables.map((table) => {
            const key = table.qualified_name || table.name
            const isExpanded = expandedTables.has(key) || schemaSearch.trim().length > 0
            return (
              <li
                key={key}
                className="rounded-lg p-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    className="truncate text-left font-mono text-xs font-semibold hover:underline"
                    style={{ color: 'var(--accent-fg)' }}
                    onClick={() => insertIdentifier(table.name)}
                    title={`Insert ${table.name}`}
                  >
                    {table.name}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    {table.row_count_approx !== null ? (
                      <span
                        className="font-mono text-[10px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        ~{formatCompactNumber(table.row_count_approx)}
                        {table.row_count_truncated ? '+' : ''}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`Toggle columns for ${table.name}`}
                      onClick={() => toggleTableExpanded(key)}
                      className="rounded px-1 text-[10px]"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {isExpanded ? '▾' : '▸'}
                    </button>
                  </div>
                </div>
                {table.source_name !== undefined ? (
                  <div className="mt-0.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    source: {table.source_name}
                  </div>
                ) : null}
                {isExpanded ? (
                  <ul className="mt-2 space-y-0.5 border-t pt-1.5" style={{ borderColor: 'var(--border-subtle)' }}>
                    {table.columns.map((col) => (
                      <li key={col.name} className="flex items-center justify-between gap-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => insertIdentifier(col.name)}
                          className="truncate font-mono hover:underline"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {col.name}
                        </button>
                        <span className="shrink-0 font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                          {col.column_type}
                          {col.primary_key ? ' PK' : ''}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="SQL Console & Warehouse Sync"
        subtitle="Execute read-only SQLite analytics queries and sync external PostgreSQL tables."
        actions={
          activeTab === 'console' ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setSchemaOpen((prev) => !prev)}
            >
              {schemaOpen ? 'Hide Schema' : 'Show Schema'}
            </Button>
          ) : undefined
        }
      />

      <div
        role="tablist"
        aria-label="SQL and Warehouse tabs"
        className="inline-flex rounded-xl p-1"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border-default)',
        }}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'console'}
          onClick={() => setTab('console')}
          className="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors"
          style={
            activeTab === 'console'
              ? { backgroundColor: 'var(--accent)', color: '#ffffff' }
              : { color: 'var(--text-secondary)' }
          }
        >
          Read-Only SQL Console
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'warehouse'}
          onClick={() => setTab('warehouse')}
          className="rounded-lg px-4 py-1.5 text-sm font-medium transition-colors"
          style={
            activeTab === 'warehouse'
              ? { backgroundColor: 'var(--accent)', color: '#ffffff' }
              : { color: 'var(--text-secondary)' }
          }
        >
          External Postgres Warehouse
        </button>
      </div>

      {activeTab === 'console' ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          {schemaOpen ? (
            <aside className="xl:col-span-3" data-testid="sql-schema-explorer">
              <Card title="Schema Explorer" subtitle="Click table or column to insert">
                <div className="space-y-3">
                  <input
                    type="search"
                    aria-label="Filter schema tables and columns"
                    className="rt-input text-xs"
                    placeholder="Filter tables or columns…"
                    value={schemaSearch}
                    onChange={(e) => setSchemaSearch(e.target.value)}
                  />
                  {schemaQuery.isLoading ? (
                    <LoadingState label="Loading schema…" compact />
                  ) : schemaQuery.isError ? (
                    <ErrorBanner
                      title="Schema load failed"
                      error={schemaQuery.error}
                      onRetry={() => void schemaQuery.refetch()}
                    />
                  ) : (
                    <div className="max-h-[540px] space-y-4 overflow-y-auto pr-1">
                      {renderSchemaGroup('Analytics', filteredSchema.analytics, 'schema-group-analytics')}
                      {renderSchemaGroup(
                        'Synced Warehouse (wh_*)',
                        filteredSchema.warehouse,
                        'schema-group-warehouse',
                      )}
                    </div>
                  )}
                </div>
              </Card>
            </aside>
          ) : null}

          <div className={schemaOpen ? 'space-y-4 xl:col-span-9' : 'space-y-4 xl:col-span-12'}>
            <Card
              title="SQL Query Editor"
              subtitle="Read-only SQLite authorizer enforced · Press Ctrl+Enter (or Cmd+Enter) to execute."
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  {isRunning ? (
                    <Button size="sm" variant="danger" onClick={handleCancelQuery}>
                      Cancel Query
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="primary"
                    loading={isRunning}
                    onClick={() => void handleRunQuery()}
                  >
                    Run Query
                  </Button>
                </div>
              }
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Samples:
                  </span>
                  {sampleQueries.map((sample) => (
                    <button
                      key={sample.label}
                      type="button"
                      onClick={() => setSqlText(sample.sql)}
                      className="rounded-md px-2 py-1 text-xs transition-colors hover:opacity-85"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {sample.label}
                    </button>
                  ))}
                </div>

                <textarea
                  ref={editorRef}
                  aria-label="SQL query editor"
                  rows={6}
                  className="rt-input w-full font-mono text-xs leading-relaxed"
                  value={sqlText}
                  onChange={(e) => setSqlText(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                      e.preventDefault()
                      void handleRunQuery()
                    }
                  }}
                />

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                  <div className="sm:col-span-3">
                    <FieldLabel
                      htmlFor="sql-params-input"
                      label="Bind Parameters (Optional JSON Array or Object)"
                    >
                      <textarea
                        id="sql-params-input"
                        rows={2}
                        className="rt-input w-full font-mono text-xs"
                        placeholder='e.g. ["$pageview"] or {"event": "$pageview"}'
                        value={paramsText}
                        onChange={(e) => setParamsText(e.target.value)}
                      />
                    </FieldLabel>
                  </div>
                  <div className="sm:col-span-1">
                    <FieldLabel htmlFor="sql-limit-input" label="Row Limit (1–1000)">
                      <input
                        id="sql-limit-input"
                        type="number"
                        min={1}
                        max={1000}
                        className="rt-input font-mono text-xs"
                        value={limitText}
                        onChange={(e) => setLimitText(e.target.value)}
                      />
                    </FieldLabel>
                  </div>
                </div>

                {validationErrors.length > 0 ? (
                  <div
                    role="alert"
                    className="rounded-lg px-3 py-2 text-xs"
                    style={{
                      backgroundColor: 'var(--danger-soft)',
                      border: '1px solid var(--danger-border)',
                      color: 'var(--danger-fg)',
                    }}
                  >
                    {validationErrors.join(' · ')}
                  </div>
                ) : null}

                {cancelledNotice ? (
                  <div
                    role="status"
                    className="rounded-lg px-3 py-2 text-xs"
                    style={{
                      backgroundColor: 'var(--warning-soft)',
                      border: '1px solid var(--warning-border)',
                      color: 'var(--warning-fg)',
                    }}
                  >
                    Query cancelled.
                  </div>
                ) : null}

                {queryError !== null ? (
                  <ErrorBanner title="Query Error" message={queryError} />
                ) : null}
              </div>
            </Card>

            <Card
              title="Query Results"
              subtitle={
                result !== null
                  ? `${result.row_count} ${result.row_count === 1 ? 'row' : 'rows'} in ${formatDurationMs(result.elapsed_ms)}`
                  : 'Run a read-only SELECT query to inspect tabular results.'
              }
              actions={
                result !== null ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral">{formatDurationMs(result.elapsed_ms)}</Badge>
                    <Badge tone="info">{result.row_count} rows</Badge>
                    {result.truncated ? <Badge tone="warning">Truncated</Badge> : null}
                    <Button size="sm" variant="secondary" onClick={handleExportCsv}>
                      Export CSV
                    </Button>
                    <Button size="sm" variant="secondary" onClick={handleExportJson}>
                      Export JSON
                    </Button>
                  </div>
                ) : undefined
              }
            >
              {result === null ? (
                <EmptyState
                  title="No results yet"
                  description="Execute a read-only SQL query above to inspect rows and export CSV or JSON."
                />
              ) : (
                <VirtualDataTable
                  data={resultRows}
                  columns={resultColumns}
                  height={420}
                  estimateRowHeight={38}
                  getRowId={(row) => String(row.rowIndex)}
                  emptyTitle="Query returned 0 rows"
                />
              )}
            </Card>
          </div>
        </div>
      ) : (
        <WarehousePanel
          key={projectId}
          projectId={projectId}
          onQueryTable={(sqliteTable) => {
            const nextSql = `SELECT * FROM ${sqliteTable} LIMIT 100`
            setSqlText(nextSql)
            setTab('console', nextSql)
          }}
        />
      )}
    </div>
  )
}
