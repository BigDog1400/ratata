import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../../api'
import type { SqlQueryResponse, SqlTableSchema } from '../../api'
import {
  Badge,
  Button,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  SqlResultChart,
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
import { WorkspaceSplitLayout } from '../analytics/query-builder-controls'
import { SqlEditor } from './sql-editor'
import {
  appendSqlHistory,
  clearSqlHistory,
  deleteSqlSavedQuery,
  loadSqlHistory,
  loadSqlSavedQueries,
  saveSqlQuery,
} from './sql-history'
import type { SqlHistoryEntry, SqlSavedQuery } from './sql-history'
import { WarehousePanel } from './warehouse-panel'

export type SqlTab = 'console' | 'warehouse'
type ResultsViewMode = 'table' | 'chart' | 'split'
type SqlInspectorTab = 'schema' | 'history' | 'saved'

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
  const [paramsOpen, setParamsOpen] = useState(false)
  const [resultsMode, setResultsMode] = useState<ResultsViewMode>('split')
  const [inspectorTab, setInspectorTab] = useState<SqlInspectorTab>('schema')

  const [schemaSearch, setSchemaSearch] = useState('')
  const [expandedTables, setExpandedTables] = useState<ReadonlySet<string>>(() => new Set())
  const [history, setHistory] = useState<readonly SqlHistoryEntry[]>(() => loadSqlHistory(projectId))
  const [savedQueries, setSavedQueries] = useState<readonly SqlSavedQuery[]>(() =>
    loadSqlSavedQueries(projectId),
  )
  const [saveTitle, setSaveTitle] = useState('')

  const [isRunning, setIsRunning] = useState(false)
  const [cancelledNotice, setCancelledNotice] = useState(false)
  const [queryError, setQueryError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<readonly string[]>([])
  const [result, setResult] = useState<SqlQueryResponse | null>(null)

  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const userCancelledRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    if (search.sql !== undefined) {
      setSqlText(search.sql)
    }
  }, [search.sql])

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
                className="inline-block max-w-[320px] truncate font-mono text-xs tabular-nums"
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
        setHistory(
          appendSqlHistory(projectId, {
            sql: sqlText,
            rowCount: response.row_count,
            elapsedMs: response.elapsed_ms,
          }),
        )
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

  const handleSaveCurrentQuery = () => {
    if (sqlText.trim().length === 0) return
    const title = saveTitle.trim() || sqlText.trim().slice(0, 32)
    setSavedQueries(saveSqlQuery(projectId, title, sqlText))
    setSaveTitle('')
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
                className="rounded-md px-2.5 py-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <button
                    type="button"
                    className="min-w-0 truncate text-left font-mono text-xs font-medium hover:underline"
                    style={{ color: 'var(--text-primary)' }}
                    onClick={() => insertIdentifier(table.name)}
                    title={`Insert ${table.name}`}
                    translate="no"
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
                      className="rt-btn-ghost rounded px-1 text-[10px]"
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
                  <ul
                    className="mt-2 space-y-0.5 border-t pt-1.5"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    {table.columns.map((col) => (
                      <li
                        key={col.name}
                        className="flex items-center justify-between gap-1 text-[11px]"
                      >
                        <button
                          type="button"
                          onClick={() => insertIdentifier(col.name)}
                          className="min-w-0 truncate font-mono hover:underline"
                          style={{ color: 'var(--accent-fg)' }}
                          translate="no"
                        >
                          {col.name}
                        </button>
                        <span
                          className="shrink-0 font-mono text-[10px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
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

  const topBar = (
    <div
      className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex flex-wrap items-center gap-2.5">
        <div role="tablist" aria-label="SQL and Warehouse tabs" className="rt-segmented">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'console'}
            data-active={activeTab === 'console' ? 'true' : undefined}
            onClick={() => setTab('console')}
            className="rt-segmented-btn"
          >
            Read-Only SQL Console
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'warehouse'}
            data-active={activeTab === 'warehouse' ? 'true' : undefined}
            onClick={() => setTab('warehouse')}
            className="rt-segmented-btn"
          >
            External Postgres Warehouse
          </button>
        </div>
      </div>

      {activeTab === 'console' ? (
        <div className="rt-segmented" role="group" aria-label="Results view mode">
          {(
            [
              { id: 'table', label: 'Table' },
              { id: 'chart', label: 'Chart' },
              { id: 'split', label: 'Split' },
            ] as const
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              aria-pressed={resultsMode === mode.id}
              onClick={() => setResultsMode(mode.id)}
              className="rt-segmented-btn"
            >
              {mode.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )

  if (activeTab === 'warehouse') {
    return (
      <div className="flex min-h-[calc(100vh-3rem)] flex-col">
        {topBar}
        <div className="p-5">
          <WarehousePanel
            key={projectId}
            projectId={projectId}
            onQueryTable={(sqliteTable) => {
              const nextSql = `SELECT * FROM ${sqliteTable} LIMIT 100`
              setSqlText(nextSql)
              setTab('console', nextSql)
            }}
          />
        </div>
      </div>
    )
  }

  const inspectorPanel = (
    <div className="flex h-full min-h-0 flex-col">
      <div
        className="flex shrink-0 items-center border-b px-3 py-2"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <div className="rt-segmented w-full" role="tablist" aria-label="SQL inspector tabs">
          {(
            [
              { id: 'schema', label: 'Schema' },
              { id: 'history', label: `History (${history.length})` },
              { id: 'saved', label: `Saved (${savedQueries.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={inspectorTab === tab.id}
              data-active={inspectorTab === tab.id ? 'true' : undefined}
              onClick={() => setInspectorTab(tab.id)}
              className="rt-segmented-btn flex-1 text-center"
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="rt-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3.5">
        {inspectorTab === 'schema' ? (
          <div className="space-y-3" data-testid="sql-schema-explorer">
            <input
              type="search"
              name="schema-search"
              aria-label="Filter schema tables and columns"
              autoComplete="off"
              spellCheck={false}
              className="rt-input w-full py-1.5 text-xs"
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
              <div className="space-y-4">
                {renderSchemaGroup('Analytics', filteredSchema.analytics, 'schema-group-analytics')}
                {renderSchemaGroup(
                  'Synced Warehouse (wh_*)',
                  filteredSchema.warehouse,
                  'schema-group-warehouse',
                )}
              </div>
            )}
          </div>
        ) : inspectorTab === 'history' ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[11px] font-semibold tracking-wider uppercase"
                style={{ color: 'var(--text-muted)' }}
              >
                Recent Executions
              </span>
              {history.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setHistory(clearSqlHistory(projectId))}
                  className="rt-btn-ghost rounded px-2 py-0.5 text-[11px]"
                >
                  Clear
                </button>
              ) : null}
            </div>
            {history.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                Run a query to record it in this project&apos;s local history.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {history.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSqlText(item.sql)}
                      className="w-full rounded-md p-2 text-left transition-colors hover:opacity-90"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div
                        className="line-clamp-2 font-mono text-[11px]"
                        style={{ color: 'var(--text-primary)' }}
                        translate="no"
                      >
                        {item.sql}
                      </div>
                      <div
                        className="mt-1 flex items-center gap-2 text-[10px] tabular-nums"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <span>{item.rowCount} rows</span>
                        <span>·</span>
                        <span>{formatDurationMs(item.elapsedMs)}</span>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <FieldLabel htmlFor="sql-save-title" label="Save current query">
              <div className="flex items-center gap-1.5">
                <input
                  id="sql-save-title"
                  name="sql-save-title"
                  type="text"
                  autoComplete="off"
                  placeholder="Query name…"
                  className="rt-input min-w-0 flex-1 py-1 text-xs"
                  value={saveTitle}
                  onChange={(e) => setSaveTitle(e.target.value)}
                />
                <Button size="sm" variant="secondary" onClick={handleSaveCurrentQuery}>
                  Save
                </Button>
              </div>
            </FieldLabel>

            {savedQueries.length === 0 ? (
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                No saved SQL queries yet. Saved items also appear in the left sidebar.
              </p>
            ) : (
              <ul className="space-y-1.5">
                {savedQueries.map((item) => (
                  <li
                    key={item.id}
                    className="flex items-start justify-between gap-2 rounded-md p-2"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setSqlText(item.sql)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div
                        className="truncate text-xs font-medium hover:underline"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {item.title}
                      </div>
                      <div
                        className="mt-0.5 line-clamp-1 font-mono text-[10px]"
                        style={{ color: 'var(--text-muted)' }}
                        translate="no"
                      >
                        {item.sql}
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete saved query ${item.title}`}
                      onClick={() => setSavedQueries(deleteSqlSavedQuery(projectId, item.id))}
                      className="rt-btn-ghost shrink-0 rounded p-1"
                    >
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 16 16"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M4 4l8 8M12 4l-8 8" />
                      </svg>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  )

  return (
    <WorkspaceSplitLayout inspector={inspectorPanel} inspectorLabel="SQL schema and history">
      {topBar}

      <div className="min-w-0 flex-1 space-y-4 p-5">
        <section className="rt-surface space-y-2.5 rounded-lg p-3.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2
              className="mr-1 text-xs font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              SQL Query Editor
            </h2>
            <span className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              Samples:
            </span>
            {sampleQueries.map((sample) => (
              <button
                key={sample.label}
                type="button"
                onClick={() => setSqlText(sample.sql)}
                className="rounded px-2 py-0.5 text-[11px] font-medium transition-colors"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {sample.label}
              </button>
            ))}
          </div>

          <SqlEditor
            value={sqlText}
            onChange={setSqlText}
            onRun={() => void handleRunQuery()}
            tables={schemaQuery.data?.tables ?? []}
            height={136}
            textareaRef={editorRef}
          />

          {paramsOpen ? (
            <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-4">
              <div className="sm:col-span-3">
                <FieldLabel htmlFor="sql-params-input" label="Bind Parameters (JSON)">
                  <textarea
                    id="sql-params-input"
                    rows={2}
                    spellCheck={false}
                    className="rt-input w-full font-mono text-xs"
                    placeholder='e.g. ["$pageview"] or {"event": "$pageview"}…'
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
                    className="rt-input w-full font-mono text-xs tabular-nums"
                    value={limitText}
                    onChange={(e) => setLimitText(e.target.value)}
                  />
                </FieldLabel>
              </div>
            </div>
          ) : null}

          <div
            className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            <span>Read-only SQLite authorizer · Ctrl+Enter / Cmd+Enter to run</span>
            <div className="flex items-center gap-2">
              <span className="font-mono tabular-nums">Limit: {limitText || '500'}</span>
              <button
                type="button"
                aria-expanded={paramsOpen}
                onClick={() => setParamsOpen((prev) => !prev)}
                className="rt-btn-ghost rounded-md px-2 py-1 text-xs"
              >
                {paramsOpen ? 'Hide Params' : 'Params & Limit'}
              </button>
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
          </div>

          {validationErrors.length > 0 ? (
            <div
              role="alert"
              className="rounded-md px-3 py-2 text-xs"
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
              className="rounded-md px-3 py-2 text-xs"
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
        </section>

        <section className="rt-surface space-y-3 rounded-lg p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                Results
              </h2>
              <p className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                {result !== null
                  ? `${result.row_count} ${result.row_count === 1 ? 'row' : 'rows'} in ${formatDurationMs(result.elapsed_ms)}`
                  : 'Run a read-only SELECT query to inspect data and visualize numeric columns.'}
              </p>
            </div>
            {result !== null ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="neutral">{formatDurationMs(result.elapsed_ms)}</Badge>
                <Badge tone="neutral">{result.row_count} rows</Badge>
                {result.truncated ? <Badge tone="warning">Truncated</Badge> : null}
                <Button size="sm" variant="secondary" onClick={handleExportCsv}>
                  Export CSV
                </Button>
                <Button size="sm" variant="secondary" onClick={handleExportJson}>
                  Export JSON
                </Button>
              </div>
            ) : null}
          </div>

          {result === null ? (
            <EmptyState
              title="No results yet"
              description="Execute a read-only SQL query above to inspect rows and export CSV or JSON."
            />
          ) : (
            <div className="space-y-4">
              {resultsMode === 'chart' || resultsMode === 'split' ? (
                <SqlResultChart
                  columns={result.columns}
                  rows={result.rows}
                  height={resultsMode === 'split' ? 230 : 320}
                />
              ) : null}
              {resultsMode === 'table' || resultsMode === 'split' ? (
                <VirtualDataTable
                  data={resultRows}
                  columns={resultColumns}
                  height={resultsMode === 'split' ? 320 : 460}
                  estimateRowHeight={38}
                  getRowId={(row) => String(row.rowIndex)}
                  emptyTitle="Query returned 0 rows"
                />
              ) : null}
            </div>
          )}
        </section>
      </div>
    </WorkspaceSplitLayout>
  )
}
