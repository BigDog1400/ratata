import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../api'
import type {
  CreateWarehouseSourceBody,
  PatchWarehouseSourceBody,
  SourceSyncReport,
  SyncedColumnMeta,
  TableSyncConfig,
  TableSyncMode,
  WarehouseSourceView,
  WarehouseSyncRunRecord,
} from '../../api'
import {
  Badge,
  Button,
  Card,
  DataTable,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  Modal,
  ToggleSwitch,
  createV9ColumnHelper,
  extractErrorMessage,
} from '../../components'
import type { SemanticTone } from '../../components'
import {
  formatCompactNumber,
  formatDurationMs,
  validatePgIdentifier,
  validateWarehouseSourceInput,
} from '../../lib'
import { queryKeys, useApiClient, useAuth } from '../../state'

export interface WarehousePanelProps {
  readonly projectId: number
  readonly onQueryTable: (sqliteTable: string) => void
}

interface TableDraft {
  readonly table: string
  readonly schema: string
  readonly syncMode: TableSyncMode
  readonly cursorColumn: string
  readonly primaryKeyCsv: string
  readonly included: boolean
}

function createEmptyTableDraft(): TableDraft {
  return {
    table: '',
    schema: '',
    syncMode: 'full',
    cursorColumn: '',
    primaryKeyCsv: 'id',
    included: true,
  }
}

function configToDraft(cfg: TableSyncConfig): TableDraft {
  return {
    table: cfg.table,
    schema: cfg.schema ?? '',
    syncMode: cfg.sync_mode ?? 'full',
    cursorColumn: cfg.cursor_column ?? '',
    primaryKeyCsv: cfg.primary_key !== undefined ? cfg.primary_key.join(', ') : '',
    included: true,
  }
}

function draftsToConfigs(drafts: readonly TableDraft[]): TableSyncConfig[] {
  const result: TableSyncConfig[] = []
  for (const draft of drafts) {
    if (!draft.included) {
      continue
    }
    const table = draft.table.trim()
    const schema = draft.schema.trim()
    const cursor = draft.cursorColumn.trim()
    const primaryKeys = draft.primaryKeyCsv
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    result.push({
      table,
      ...(schema.length > 0 ? { schema } : {}),
      sync_mode: draft.syncMode,
      ...(cursor.length > 0 ? { cursor_column: cursor } : {}),
      ...(primaryKeys.length > 0 ? { primary_key: primaryKeys } : {}),
    })
  }
  return result
}

function parseSyncedColumns(raw: unknown): readonly SyncedColumnMeta[] {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      return []
    }
  }
  if (!Array.isArray(parsed)) {
    return []
  }
  const cols: SyncedColumnMeta[] = []
  for (const item of parsed) {
    if (typeof item === 'object' && item !== null) {
      const rec = item as Record<string, unknown>
      if (typeof rec['name'] === 'string') {
        cols.push({
          name: rec['name'],
          pg_type: typeof rec['pg_type'] === 'string' ? rec['pg_type'] : 'text',
          sqlite_type: typeof rec['sqlite_type'] === 'string' ? rec['sqlite_type'] : 'TEXT',
          nullable: rec['nullable'] !== false,
          primary_key: rec['primary_key'] === true,
        })
      }
    }
  }
  return cols
}

function syncStatusTone(status: string | undefined): SemanticTone {
  if (status === 'ok' || status === 'succeeded' || status === 'success') return 'success'
  if (status === 'partial' || status === 'running') return 'warning'
  if (status === 'error' || status === 'failed') return 'danger'
  return 'neutral'
}

const runColHelper = createV9ColumnHelper<WarehouseSyncRunRecord>()

interface WarehouseSourceModalProps {
  readonly projectId: number
  readonly editingSource: WarehouseSourceView | null
  readonly open: boolean
  readonly onClose: () => void
  readonly onSaved: (saved?: WarehouseSourceView) => void
}

function WarehouseSourceModal({
  projectId,
  editingSource,
  open,
  onClose,
  onSaved,
}: WarehouseSourceModalProps) {
  const api = useApiClient()
  const auth = useAuth()
  const isEdit = editingSource !== null
  const [tableDrafts, setTableDrafts] = useState<readonly TableDraft[]>(() =>
    editingSource !== null && editingSource.tables.length > 0
      ? editingSource.tables.map(configToDraft)
      : [createEmptyTableDraft()],
  )
  const [formErrors, setFormErrors] = useState<readonly string[]>([])
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const form = useForm({
    defaultValues: {
      name: editingSource?.name ?? '',
      dsn: '',
      schema_name: editingSource?.schema_name ?? 'public',
      sync_interval_secs: String(editingSource?.sync_interval_secs ?? 900),
      enabled: editingSource?.enabled ?? true,
    },
    onSubmit: async ({ value }) => {
      setFormErrors([])
      const interval = Number(value.sync_interval_secs)
      const configs = draftsToConfigs(tableDrafts)

      // Validate each table identifier explicitly via validatePgIdentifier + full source validation
      const validationBody: CreateWarehouseSourceBody = {
        name: isEdit ? editingSource.name : value.name.trim(),
        dsn: isEdit && value.dsn.trim().length === 0 ? 'postgres://placeholder' : value.dsn,
        schema_name: value.schema_name.trim() || 'public',
        sync_interval_secs: interval,
        enabled: value.enabled,
        tables: configs,
      }

      const validation = validateWarehouseSourceInput(validationBody)
      if (!validation.valid) {
        setFormErrors(validation.errors.map((e) => `${e.field}: ${e.message}`))
        return
      }

      try {
        let saved: WarehouseSourceView
        if (isEdit) {
          if (editingSource.project_id !== projectId) {
            if (mountedRef.current) {
              setFormErrors(['Warehouse source belongs to a different project'])
            }
            return
          }
          const patchBody: PatchWarehouseSourceBody = {
            ...(value.dsn.trim().length > 0 ? { dsn: value.dsn } : {}),
            schema_name: value.schema_name.trim() || 'public',
            sync_interval_secs: interval,
            enabled: value.enabled,
            tables: configs,
          }
          saved = await api.patchWarehouseSource(projectId, editingSource.id, patchBody)
        } else {
          const createBody: CreateWarehouseSourceBody = {
            name: value.name.trim(),
            dsn: value.dsn,
            schema_name: value.schema_name.trim() || 'public',
            sync_interval_secs: interval,
            enabled: value.enabled,
            tables: configs,
          }
          saved = await api.createWarehouseSource(projectId, createBody)
        }
        onSaved(saved)
        if (mountedRef.current) {
          onClose()
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          auth.handleUnauthorized()
          if (mountedRef.current) {
            onClose()
          }
          return
        }
        if (mountedRef.current) {
          setFormErrors([extractErrorMessage(err, 'Failed to save warehouse source')])
        }
      }
    },
  })

  const updateDraft = (index: number, patch: Partial<TableDraft>) => {
    setTableDrafts((prev) =>
      prev.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    )
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isEdit ? `Edit Warehouse Source: ${editingSource.name}` : 'Add PostgreSQL Warehouse Source'}
      subtitle="Connect a read-only PostgreSQL database to sync business tables as local wh_* SQLite tables."
      maxWidth="lg"
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          void form.handleSubmit()
        }}
      >
        {formErrors.length > 0 ? (
          <div
            role="alert"
            className="rounded-lg px-3.5 py-2.5 text-xs"
            style={{
              backgroundColor: 'var(--danger-soft)',
              border: '1px solid var(--danger-border)',
              color: 'var(--danger-fg)',
            }}
          >
            <ul className="list-disc space-y-0.5 pl-4">
              {formErrors.map((msg, i) => (
                <li key={i}>{msg}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <form.Field name="name">
            {(field) => (
              <FieldLabel
                htmlFor="wh-source-name"
                label="Source Name"
                required={!isEdit}
                hint="Lowercase identifier matching ^[a-z][a-z0-9_]{0,31}$"
              >
                <input
                  id="wh-source-name"
                  type="text"
                  className="rt-input font-mono"
                  disabled={isEdit}
                  placeholder="billing_pg"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="schema_name">
            {(field) => {
              const schemaCheck =
                field.state.value.trim().length > 0
                  ? validatePgIdentifier(field.state.value.trim(), 'schema_name')
                  : null
              return (
                <FieldLabel
                  htmlFor="wh-schema-name"
                  label="Default PG Schema"
                  error={schemaCheck?.message}
                >
                  <input
                    id="wh-schema-name"
                    type="text"
                    className="rt-input font-mono"
                    placeholder="public"
                    value={field.state.value}
                    onChange={(e) => field.handleChange(e.target.value)}
                  />
                </FieldLabel>
              )
            }}
          </form.Field>
        </div>

        <form.Field name="dsn">
          {(field) => (
            <FieldLabel
              htmlFor="wh-source-dsn"
              label={isEdit ? 'PostgreSQL DSN (Optional — leave blank to keep existing)' : 'PostgreSQL DSN (Write-Only)'}
              required={!isEdit}
              hint="Write-only credential — encrypted at rest, never stored in plaintext or returned by the API."
            >
              <input
                id="wh-source-dsn"
                type="password"
                autoComplete="off"
                className="rt-input font-mono"
                placeholder="postgres://readonly_user:secret@db.example.com:5432/app?sslmode=require"
                value={field.state.value}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            </FieldLabel>
          )}
        </form.Field>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <form.Field name="sync_interval_secs">
            {(field) => (
              <FieldLabel
                htmlFor="wh-sync-interval"
                label="Sync Interval (seconds)"
                hint="0 disables periodic background sync (manual sync only)."
              >
                <input
                  id="wh-sync-interval"
                  type="number"
                  min={0}
                  className="rt-input"
                  value={field.state.value}
                  onChange={(e) => field.handleChange(e.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="enabled">
            {(field) => (
              <div className="flex items-center gap-3 pt-5">
                <ToggleSwitch
                  checked={field.state.value}
                  onChange={(next) => field.handleChange(next)}
                  label="Enable warehouse source"
                />
                <span className="text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                  {field.state.value ? 'Source enabled' : 'Source paused'}
                </span>
              </div>
            )}
          </form.Field>
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
              Tables to Sync ({tableDrafts.filter((t) => t.included).length})
            </span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setTableDrafts((prev) => [...prev, createEmptyTableDraft()])}
            >
              + Add Table
            </Button>
          </div>

          <div className="space-y-2">
            {tableDrafts.map((draft, idx) => {
              const pgTableErr =
                draft.included && draft.table.trim().length > 0
                  ? validatePgIdentifier(draft.table.trim(), `tables[${idx}].table`)
                  : null
              return (
                <div
                  key={idx}
                  className="rounded-lg p-3"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                    opacity: draft.included ? 1 : 0.6,
                  }}
                >
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                    <div className="sm:col-span-3">
                      <FieldLabel
                        htmlFor={`wh-table-${idx}`}
                        label="PG Table / View"
                        error={pgTableErr?.message}
                      >
                        <input
                          id={`wh-table-${idx}`}
                          type="text"
                          className="rt-input py-1.5 font-mono text-xs"
                          placeholder="subscriptions"
                          value={draft.table}
                          onChange={(e) => updateDraft(idx, { table: e.target.value })}
                        />
                      </FieldLabel>
                    </div>
                    <div className="sm:col-span-2">
                      <FieldLabel htmlFor={`wh-mode-${idx}`} label="Sync Mode">
                        <select
                          id={`wh-mode-${idx}`}
                          className="rt-input py-1.5 text-xs"
                          value={draft.syncMode}
                          onChange={(e) => {
                            const val = e.target.value
                            if (val === 'full' || val === 'incremental') {
                              updateDraft(idx, { syncMode: val })
                            }
                          }}
                        >
                          <option value="full">full</option>
                          <option value="incremental">incremental</option>
                        </select>
                      </FieldLabel>
                    </div>
                    <div className="sm:col-span-3">
                      <FieldLabel htmlFor={`wh-cursor-${idx}`} label="Cursor Column">
                        <input
                          id={`wh-cursor-${idx}`}
                          type="text"
                          className="rt-input py-1.5 font-mono text-xs"
                          placeholder={draft.syncMode === 'incremental' ? 'updated_at (required)' : 'optional'}
                          value={draft.cursorColumn}
                          onChange={(e) => updateDraft(idx, { cursorColumn: e.target.value })}
                        />
                      </FieldLabel>
                    </div>
                    <div className="sm:col-span-3">
                      <FieldLabel htmlFor={`wh-pk-${idx}`} label="Primary Key(s)">
                        <input
                          id={`wh-pk-${idx}`}
                          type="text"
                          className="rt-input py-1.5 font-mono text-xs"
                          placeholder="id"
                          value={draft.primaryKeyCsv}
                          onChange={(e) => updateDraft(idx, { primaryKeyCsv: e.target.value })}
                        />
                      </FieldLabel>
                    </div>
                    <div className="flex items-end justify-end gap-1.5 sm:col-span-1">
                      <ToggleSwitch
                        checked={draft.included}
                        onChange={(checked) => updateDraft(idx, { included: checked })}
                        label={`Enable table row ${idx + 1}`}
                      />
                      {tableDrafts.length > 1 ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Remove table row ${idx + 1}`}
                          onClick={() =>
                            setTableDrafts((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          ✕
                        </Button>
                      ) : null}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        </div>

        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <div className="flex items-center justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" loading={isSubmitting}>
                {isEdit ? 'Save Changes' : 'Create Source'}
              </Button>
            </div>
          )}
        </form.Subscribe>
      </form>
    </Modal>
  )
}

export function WarehousePanel({ projectId, onQueryTable }: WarehousePanelProps) {
  const api = useApiClient()
  const queryClient = useQueryClient()

  const [sourceModalState, setSourceModalState] = useState<{
    readonly open: boolean
    readonly editing: WarehouseSourceView | null
  }>({ open: false, editing: null })
  const [deleteModal, setDeleteModal] = useState<{
    readonly source: WarehouseSourceView
    readonly dropTables: boolean
  } | null>(null)
  const [selectedRunsSource, setSelectedRunsSource] = useState<WarehouseSourceView | null>(null)
  const [lastSyncReport, setLastSyncReport] = useState<SourceSyncReport | null>(null)
  const [syncError, setSyncError] = useState<{
    readonly sourceId: number
    readonly message: string
  } | null>(null)

  const activeProjectIdRef = useRef<number>(projectId)
  activeProjectIdRef.current = projectId
  const deletedSourceIdsRef = useRef<Set<number>>(new Set())

  const sourcesQuery = useQuery({
    queryKey: queryKeys.warehouseSources(projectId),
    queryFn: ({ signal }) => api.listWarehouseSources(projectId, { signal }),
  })

  const tablesQuery = useQuery({
    queryKey: queryKeys.warehouseTables(projectId),
    queryFn: ({ signal }) => api.listWarehouseTables(projectId, { signal }),
  })

  const runsQuery = useQuery({
    queryKey: queryKeys.warehouseRuns(projectId, selectedRunsSource?.id ?? 0),
    queryFn: ({ signal }) =>
      api.listWarehouseSyncRuns(projectId, selectedRunsSource!.id, { limit: 50 }, { signal }),
    enabled: selectedRunsSource !== null,
  })

  const syncMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      sourceId,
    }: {
      readonly projectId: number
      readonly sourceId: number
    }) => api.triggerWarehouseSync(targetProjectId, sourceId),
    onSuccess: (report, variables) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseSources(variables.projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseTables(variables.projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sqlSchema(variables.projectId) })
      if (
        variables.projectId !== activeProjectIdRef.current ||
        deletedSourceIdsRef.current.has(variables.sourceId)
      ) {
        return
      }
      setSyncError(null)
      setLastSyncReport(report)
      if (selectedRunsSource !== null && !deletedSourceIdsRef.current.has(selectedRunsSource.id)) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.warehouseRuns(variables.projectId, selectedRunsSource.id),
        })
      }
    },
    onError: (err, variables) => {
      if (
        variables.projectId !== activeProjectIdRef.current ||
        deletedSourceIdsRef.current.has(variables.sourceId)
      ) {
        return
      }
      setSyncError({
        sourceId: variables.sourceId,
        message: extractErrorMessage(err, 'Warehouse sync failed'),
      })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      sourceId,
      dropTables,
    }: {
      readonly projectId: number
      readonly sourceId: number
      readonly sourceName: string
      readonly dropTables: boolean
    }) => api.deleteWarehouseSource(targetProjectId, sourceId, { drop_tables: dropTables }),
    onSuccess: (_data, variables) => {
      if (variables.projectId === activeProjectIdRef.current) {
        deletedSourceIdsRef.current.add(variables.sourceId)
        setDeleteModal((prev) => (prev?.source.id === variables.sourceId ? null : prev))
        setSelectedRunsSource((prev) => (prev?.id === variables.sourceId ? null : prev))
        setLastSyncReport((prev) =>
          prev !== null &&
          (prev.source_id === variables.sourceId || prev.source_name === variables.sourceName)
            ? null
            : prev,
        )
        setSyncError((prev) =>
          prev !== null && prev.sourceId === variables.sourceId ? null : prev,
        )
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseSources(variables.projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseTables(variables.projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.sqlSchema(variables.projectId) })
      queryClient.removeQueries({
        queryKey: queryKeys.warehouseRuns(variables.projectId, variables.sourceId),
      })
    },
  })

  const { reset: resetSyncMutation } = syncMutation
  const { reset: resetDeleteMutation } = deleteMutation
  const prevProjectIdRef = useRef<number>(projectId)
  useEffect(() => {
    if (prevProjectIdRef.current === projectId) {
      return
    }
    prevProjectIdRef.current = projectId
    deletedSourceIdsRef.current.clear()
    resetSyncMutation()
    resetDeleteMutation()
    setSourceModalState({ open: false, editing: null })
    setDeleteModal(null)
    setSelectedRunsSource(null)
    setLastSyncReport(null)
    setSyncError(null)
  }, [projectId, resetSyncMutation, resetDeleteMutation])

  const openDeleteModal = (src: WarehouseSourceView) => {
    deleteMutation.reset()
    setDeleteModal({ source: src, dropTables: false })
  }

  const closeDeleteModal = () => {
    deleteMutation.reset()
    setDeleteModal(null)
  }

  const runColumns = useMemo(
    () =>
      runColHelper.columns([
        runColHelper.accessor('table_name', {
          header: 'PG Table',
          cell: (info) => <span className="font-mono text-xs">{info.getValue()}</span>,
        }),
        runColHelper.accessor('target_sqlite_table', {
          header: 'SQLite Table',
          cell: (info) => <span className="font-mono text-xs">{info.getValue()}</span>,
        }),
        runColHelper.accessor('sync_mode', {
          header: 'Mode',
          cell: (info) => <Badge tone="neutral">{info.getValue()}</Badge>,
        }),
        runColHelper.accessor('status', {
          header: 'Status',
          cell: (info) => <Badge tone={syncStatusTone(info.getValue())}>{info.getValue()}</Badge>,
        }),
        runColHelper.accessor('rows_synced', {
          header: 'Rows',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums">
              {formatCompactNumber(info.getValue())}
            </span>
          ),
        }),
        runColHelper.accessor('started_at', {
          header: 'Started',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        runColHelper.accessor('error_message', {
          header: 'Error',
          cell: (info) => (
            <span className="text-xs" style={{ color: 'var(--danger-fg)' }}>
              {info.getValue() ?? '—'}
            </span>
          ),
        }),
      ]),
    [],
  )

  return (
    <div className="space-y-6">
      {syncError !== null ? (
        <ErrorBanner title="Manual Sync Failed" message={syncError.message} />
      ) : null}

      {lastSyncReport !== null ? (
        <Card
          title={`Sync Report: ${lastSyncReport.source_name}`}
          subtitle={`Completed in ${formatDurationMs(lastSyncReport.elapsed_ms)}`}
          actions={
            <div className="flex items-center gap-2">
              <Badge tone={syncStatusTone(lastSyncReport.status)}>{lastSyncReport.status}</Badge>
              <Button size="sm" variant="ghost" onClick={() => setLastSyncReport(null)}>
                Dismiss
              </Button>
            </div>
          }
        >
          <div className="space-y-2" data-testid="sync-report-panel">
            {lastSyncReport.tables.map((tbl) => (
              <div
                key={`${tbl.pg_schema}.${tbl.pg_table}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <span style={{ color: 'var(--text-primary)' }}>
                    {tbl.pg_schema}.{tbl.pg_table}
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>→</span>
                  <span style={{ color: 'var(--accent-fg)' }}>{tbl.sqlite_table}</span>
                  <Badge tone="neutral">{tbl.sync_mode}</Badge>
                </div>
                <div className="flex items-center gap-2 tabular-nums">
                  <span>
                    +{formatCompactNumber(tbl.rows_synced)} synced ({formatCompactNumber(tbl.total_rows)} total)
                  </span>
                  <Badge tone={syncStatusTone(tbl.status)}>{tbl.status}</Badge>
                  {tbl.error !== undefined ? (
                    <span style={{ color: 'var(--danger-fg)' }}>{tbl.error}</span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <Card
        title="External PostgreSQL Sources"
        subtitle="Connection DSNs are strictly write-only and never returned by the API."
        actions={
          <Button
            variant="primary"
            size="sm"
            onClick={() => setSourceModalState({ open: true, editing: null })}
          >
            + Add Postgres Source
          </Button>
        }
      >
        {sourcesQuery.isLoading ? (
          <LoadingState label="Loading warehouse sources…" compact />
        ) : sourcesQuery.isError ? (
          <ErrorBanner
            title="Failed to load warehouse sources"
            error={sourcesQuery.error}
            onRetry={() => void sourcesQuery.refetch()}
          />
        ) : (sourcesQuery.data?.sources.length ?? 0) === 0 ? (
          <EmptyState
            title="No external PostgreSQL sources configured"
            description="Connect Supabase, Neon, RDS, or any read-only Postgres instance to join business tables with product analytics."
            action={
              <Button
                variant="primary"
                size="sm"
                onClick={() => setSourceModalState({ open: true, editing: null })}
              >
                + Add Postgres Source
              </Button>
            }
          />
        ) : (
          <div className="space-y-3">
            {sourcesQuery.data!.sources.map((src) => (
              <div
                key={src.id}
                data-testid={`warehouse-source-${src.name}`}
                className="rounded-xl p-4"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {src.name}
                      </span>
                      <Badge tone={src.enabled ? 'success' : 'neutral'}>
                        {src.enabled ? 'Enabled' : 'Paused'}
                      </Badge>
                      {src.last_sync_status !== undefined ? (
                        <Badge tone={syncStatusTone(src.last_sync_status)}>
                          Last: {src.last_sync_status}
                        </Badge>
                      ) : null}
                      <Badge tone="info">SSL: {src.ssl_mode}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs" style={{ color: 'var(--text-secondary)' }}>
                      <span>
                        {src.username}@{src.host}:{src.port}/{src.database_name}
                      </span>
                      <span>schema: {src.schema_name}</span>
                      <span>interval: {src.sync_interval_secs}s</span>
                      <span>tables: {src.tables.length}</span>
                      {src.last_synced_at !== undefined ? (
                        <span>synced: {src.last_synced_at}</span>
                      ) : null}
                    </div>
                    {src.last_sync_error !== undefined ? (
                      <p className="text-xs" style={{ color: 'var(--danger-fg)' }}>
                        Last error: {src.last_sync_error}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      loading={
                        syncMutation.isPending &&
                        syncMutation.variables?.projectId === projectId &&
                        syncMutation.variables?.sourceId === src.id
                      }
                      onClick={() => syncMutation.mutate({ projectId, sourceId: src.id })}
                    >
                      Sync Now
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setSelectedRunsSource(src)}
                    >
                      Sync Runs
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setSourceModalState({ open: true, editing: src })}
                    >
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => openDeleteModal(src)}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {selectedRunsSource !== null ? (
        <Card
          title={`Sync Runs History: ${selectedRunsSource.name}`}
          actions={
            <Button size="sm" variant="ghost" onClick={() => setSelectedRunsSource(null)}>
              Close
            </Button>
          }
        >
          {runsQuery.isLoading ? (
            <LoadingState label="Loading sync runs…" compact />
          ) : runsQuery.isError ? (
            <ErrorBanner title="Failed to load sync runs" error={runsQuery.error} />
          ) : (
            <DataTable
              data={runsQuery.data?.runs ?? []}
              columns={runColumns}
              emptyTitle="No sync runs recorded yet"
              emptyDescription="Trigger Sync Now to execute the first sync run for this source."
            />
          )}
        </Card>
      ) : null}

      <Card
        title="Synced Warehouse Tables (wh_*)"
        subtitle="Query synced tables directly alongside events_v, persons, and groups in the SQL Console."
      >
        {tablesQuery.isLoading ? (
          <LoadingState label="Loading synced tables…" compact />
        ) : tablesQuery.isError ? (
          <ErrorBanner
            title="Failed to load synced warehouse tables"
            error={tablesQuery.error}
            onRetry={() => void tablesQuery.refetch()}
          />
        ) : (tablesQuery.data?.tables.length ?? 0) === 0 ? (
          <EmptyState
            title="No synced wh_* tables yet"
            description="Configure a PostgreSQL source and run a sync to populate local SQLite warehouse tables."
          />
        ) : (
          <div className="space-y-3">
            {tablesQuery.data!.tables.map((tbl) => {
              const cols = parseSyncedColumns(tbl.columns)
              return (
                <div
                  key={tbl.sqlite_table}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl p-4"
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold" style={{ color: 'var(--accent-fg)' }}>
                        {tbl.sqlite_table}
                      </span>
                      <Badge tone="neutral">{tbl.sync_mode}</Badge>
                      <Badge tone="info">{formatCompactNumber(tbl.row_count)} rows</Badge>
                      {tbl.last_status !== undefined ? (
                        <Badge tone={syncStatusTone(tbl.last_status)}>{tbl.last_status}</Badge>
                      ) : null}
                    </div>
                    <div className="font-mono text-xs" style={{ color: 'var(--text-secondary)' }}>
                      Source: {tbl.source_name} · PG: {tbl.pg_schema}.{tbl.pg_table}
                      {tbl.last_synced_at !== undefined ? ` · Synced ${tbl.last_synced_at}` : ''}
                    </div>
                    {cols.length > 0 ? (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {cols.map((col) => (
                          <span
                            key={col.name}
                            className="rounded px-1.5 py-0.5 font-mono text-[11px]"
                            style={{
                              backgroundColor: 'var(--bg-subtle)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {col.name}: {col.sqlite_type}
                            {col.primary_key ? ' (PK)' : ''}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => onQueryTable(tbl.sqlite_table)}
                  >
                    Query Table
                  </Button>
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {sourceModalState.open ? (
        <WarehouseSourceModal
          key={
            sourceModalState.editing !== null
              ? `edit-${projectId}-${sourceModalState.editing.id}`
              : `create-${projectId}`
          }
          projectId={projectId}
          editingSource={sourceModalState.editing}
          open={sourceModalState.open}
          onClose={() => setSourceModalState({ open: false, editing: null })}
          onSaved={(saved) => {
            if (saved !== undefined) {
              deletedSourceIdsRef.current.delete(saved.id)
            }
            void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseSources(projectId) })
            void queryClient.invalidateQueries({ queryKey: queryKeys.warehouseTables(projectId) })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sqlSchema(projectId) })
          }}
        />
      ) : null}

      <Modal
        open={deleteModal !== null}
        onClose={closeDeleteModal}
        title={`Delete Warehouse Source: ${deleteModal?.source.name ?? ''}`}
        maxWidth="sm"
        footer={
          <>
            <Button variant="secondary" onClick={closeDeleteModal}>
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={
                deleteMutation.isPending &&
                deleteModal !== null &&
                deleteMutation.variables?.projectId === projectId &&
                deleteMutation.variables?.sourceId === deleteModal.source.id
              }
              onClick={() => {
                if (deleteModal !== null) {
                  deleteMutation.mutate({
                    projectId,
                    sourceId: deleteModal.source.id,
                    sourceName: deleteModal.source.name,
                    dropTables: deleteModal.dropTables,
                  })
                }
              }}
            >
              Delete Source
            </Button>
          </>
        }
      >
        <div className="space-y-3 text-sm">
          <p style={{ color: 'var(--text-secondary)' }}>
            This removes the PostgreSQL connection configuration and stops scheduled syncs for{' '}
            <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
              {deleteModal?.source.name}
            </strong>
            .
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input
              type="checkbox"
              checked={deleteModal?.dropTables ?? false}
              onChange={(e) =>
                setDeleteModal((prev) =>
                  prev !== null ? { ...prev, dropTables: e.target.checked } : null,
                )
              }
            />
            <span style={{ color: 'var(--text-primary)' }}>
              Drop synced local <code className="font-mono">wh_*</code> SQLite tables
            </span>
          </label>
          {deleteMutation.isError &&
          deleteModal !== null &&
          deleteMutation.variables?.projectId === projectId &&
          deleteMutation.variables?.sourceId === deleteModal.source.id ? (
            <ErrorBanner title="Failed to delete source" error={deleteMutation.error} />
          ) : null}
        </div>
      </Modal>
    </div>
  )
}
