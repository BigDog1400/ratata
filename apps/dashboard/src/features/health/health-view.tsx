import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../api'
import type { BackupRecord, BackupRunResult, BackupScope, BackupStatus } from '../../api'
import {
  Badge,
  Button,
  Card,
  DataTable,
  ErrorBanner,
  GaugeBar,
  LoadingState,
  PageHeader,
  StatCard,
  ToggleSwitch,
  createV9ColumnHelper,
  extractErrorMessage,
} from '../../components'
import type { SemanticTone } from '../../components'
import {
  evaluateServerHealth,
  formatBytes,
  formatCompactNumber,
  formatDurationMs,
  formatPercent,
  formatUsd,
} from '../../lib'
import type { HealthSeverity } from '../../lib'
import { queryKeys, useApiClient } from '../../state'

const backupColHelper = createV9ColumnHelper<BackupRecord>()

function severityToTone(severity: HealthSeverity): SemanticTone {
  if (severity === 'critical') return 'danger'
  if (severity === 'warning') return 'warning'
  return 'success'
}

function severityLabel(severity: HealthSeverity): string {
  if (severity === 'critical') return 'Critical'
  if (severity === 'warning') return 'Warning'
  return 'Healthy'
}

function backupStatusTone(status: BackupStatus): SemanticTone {
  if (status === 'succeeded') return 'success'
  if (status === 'running') return 'warning'
  return 'danger'
}

function safePct(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return 0
  }
  return Math.max(0, Math.min(100, (numerator / denominator) * 100))
}

function queueSeverity(pct: number): HealthSeverity {
  if (pct >= 85) return 'critical'
  if (pct >= 60) return 'warning'
  return 'healthy'
}

function formatFiniteFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return '—'
  }
  const fixed = value.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed
}

function formatFiniteWithSuffix(value: number, digits: number, suffix: string): string {
  if (!Number.isFinite(value)) {
    return '—'
  }
  return `${formatFiniteFixed(value, digits)}${suffix}`
}

function memoryBadgeLabel(severity: HealthSeverity): string {
  if (severity === 'healthy') return 'Within 150 MiB Target'
  if (severity === 'warning') return 'Above 150 MiB Target'
  return 'Critical Memory'
}

function costBadgeLabel(severity: HealthSeverity): string {
  if (severity === 'healthy') return 'Within Budget'
  if (severity === 'warning') return 'Near Budget'
  return 'Over Budget'
}

export function HealthView() {
  const api = useApiClient()
  const queryClient = useQueryClient()

  const [autoRefresh, setAutoRefresh] = useState(false)
  const [backupScope, setBackupScope] = useState<BackupScope>('all')
  const [backupConflictMessage, setBackupConflictMessage] = useState<string | null>(null)
  const [backupErrorMessage, setBackupErrorMessage] = useState<string | null>(null)
  const [lastBackupResult, setLastBackupResult] = useState<BackupRunResult | null>(null)

  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: ({ signal }) => api.getAdminHealth({ signal }),
    refetchInterval: autoRefresh ? 15_000 : false,
  })

  const backupsQuery = useQuery({
    queryKey: queryKeys.backups(),
    queryFn: ({ signal }) => api.listBackups({ limit: 50 }, { signal }),
    refetchInterval: autoRefresh ? 15_000 : false,
  })

  const runBackupMutation = useMutation({
    mutationFn: (scope: BackupScope) => api.runBackup({ scope }),
    onMutate: () => {
      setBackupConflictMessage(null)
      setBackupErrorMessage(null)
    },
    onSuccess: (res) => {
      setLastBackupResult(res)
      void queryClient.invalidateQueries({ queryKey: queryKeys.backups() })
      void queryClient.invalidateQueries({ queryKey: queryKeys.health })
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409) {
        setBackupConflictMessage(
          'A backup run is already in progress. Wait for the active backup to complete before triggering another.',
        )
        return
      }
      setBackupErrorMessage(extractErrorMessage(err, 'Manual backup failed'))
    },
  })

  const backupColumns = useMemo(
    () =>
      backupColHelper.columns([
        backupColHelper.accessor('backup_type', {
          header: 'Type',
          cell: (info) => <Badge tone="accent">{info.getValue()}</Badge>,
        }),
        backupColHelper.accessor('object_key', {
          header: 'Object Key',
          cell: (info) => (
            <span
              className="inline-block max-w-[280px] truncate font-mono text-xs"
              title={info.getValue()}
            >
              {info.getValue()}
            </span>
          ),
        }),
        backupColHelper.accessor('size_bytes', {
          header: 'Size',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums">{formatBytes(info.getValue())}</span>
          ),
        }),
        backupColHelper.accessor('status', {
          header: 'Status',
          cell: (info) => <Badge tone={backupStatusTone(info.getValue())}>{info.getValue()}</Badge>,
        }),
        backupColHelper.accessor('started_at', {
          header: 'Started At',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue()}
            </span>
          ),
        }),
        backupColHelper.accessor('finished_at', {
          header: 'Finished At',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue() ?? '—'}
            </span>
          ),
        }),
        backupColHelper.accessor('error_message', {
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

  const snapshot = healthQuery.data
  const assessment = useMemo(
    () => (snapshot !== undefined ? evaluateServerHealth(snapshot) : null),
    [snapshot],
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="Server Health, Backups & Cost Monitor"
        subtitle="Real-time single-binary telemetry enforcing 256 MiB RAM, 5 GB volume, < 300 ms SLA, and < $5.00/mo Fly.io + Tigris budgets."
        badge={
          assessment !== null ? (
            <Badge tone={severityToTone(assessment.overall)}>
              Overall: {severityLabel(assessment.overall)}
            </Badge>
          ) : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-xs">
              <ToggleSwitch
                checked={autoRefresh}
                onChange={setAutoRefresh}
                label="Auto-refresh every 15 seconds"
              />
              <span style={{ color: 'var(--text-secondary)' }}>Auto-refresh (15s)</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              loading={healthQuery.isFetching || backupsQuery.isFetching}
              onClick={() => {
                void healthQuery.refetch()
                void backupsQuery.refetch()
              }}
            >
              Refresh Now
            </Button>
          </div>
        }
      />

      {healthQuery.isLoading ? (
        <Card>
          <LoadingState label="Loading server telemetry…" />
        </Card>
      ) : healthQuery.isError ? (
        <ErrorBanner
          title="Failed to fetch server health telemetry"
          error={healthQuery.error}
          onRetry={() => void healthQuery.refetch()}
        />
      ) : snapshot !== undefined && assessment !== null ? (
        <div className="space-y-6">
          {/* Overall Status Banner */}
          <div
            data-testid="health-overall-banner"
            className="rt-surface flex flex-wrap items-center justify-between gap-4 rounded-xl px-5 py-4"
            style={{
              borderLeft: `4px solid ${
                assessment.overall === 'critical'
                  ? 'var(--danger)'
                  : assessment.overall === 'warning'
                    ? 'var(--warning)'
                    : 'var(--success)'
              }`,
            }}
          >
            <div className="flex flex-wrap items-center gap-3">
              <Badge tone={severityToTone(assessment.overall)}>
                {severityLabel(assessment.overall)} ({snapshot.status})
              </Badge>
              <span className="font-mono text-xs" style={{ color: 'var(--text-primary)' }}>
                v{snapshot.version}
              </span>
              <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                Uptime:{' '}
                <strong className="font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                  {formatDurationMs(snapshot.uptime_secs * 1000)}
                </strong>
              </span>
            </div>
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
              Snapshot: {snapshot.timestamp}
            </span>
          </div>

          {/* Primary Capacity & Cost Gauges */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* Memory Gauge Card */}
            <Card
              title="Process Memory"
              subtitle="150 MiB target · 256 MiB Fly.io ceiling"
              actions={
                <Badge tone={severityToTone(assessment.memory)}>
                  {memoryBadgeLabel(assessment.memory)}
                </Badge>
              }
            >
              <div className="space-y-4">
                <GaugeBar
                  label="Current RSS"
                  valueLabel={`${formatBytes(snapshot.memory.rss_bytes)} / ${formatBytes(snapshot.memory.limit_bytes)}`}
                  usedPct={snapshot.memory.utilization_pct}
                  targetPct={safePct(snapshot.memory.target_bytes, snapshot.memory.limit_bytes)}
                  severity={assessment.memory}
                  subtext={`Target: ${formatBytes(snapshot.memory.target_bytes)} · Utilization: ${formatPercent(snapshot.memory.utilization_pct)}`}
                />
                <dl className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rt-elevated rounded-lg p-2.5">
                    <dt style={{ color: 'var(--text-muted)' }}>Current RSS</dt>
                    <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                      {formatFiniteWithSuffix(snapshot.memory.rss_mb, 1, ' MiB')}
                    </dd>
                  </div>
                  <div className="rt-elevated rounded-lg p-2.5">
                    <dt style={{ color: 'var(--text-muted)' }}>Peak RSS</dt>
                    <dd className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                      {formatFiniteWithSuffix(snapshot.memory.peak_rss_mb, 1, ' MiB')}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>

            {/* Disk Budget Card */}
            <Card
              title="Disk Budget"
              subtitle="5 GB Fly.io persistent volume"
              actions={
                <Badge tone={severityToTone(assessment.disk)}>
                  {formatPercent(snapshot.disk.used_pct)} Used
                </Badge>
              }
            >
              <div className="space-y-3">
                <GaugeBar
                  label="Volume Usage"
                  valueLabel={`${formatBytes(snapshot.disk.total_bytes)} / ${formatBytes(snapshot.disk.budget_bytes)}`}
                  usedPct={snapshot.disk.used_pct}
                  targetPct={75}
                  severity={assessment.disk}
                />
                <dl className="space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>core.db (+ WAL/SHM)</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.disk.core_db_bytes)} (+
                      {formatBytes(snapshot.disk.core_wal_bytes + snapshot.disk.core_shm_bytes)})
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>events.db (+ WAL/SHM)</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.disk.events_db_bytes)} (+
                      {formatBytes(snapshot.disk.events_wal_bytes + snapshot.disk.events_shm_bytes)})
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>Replay Staging</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.disk.replay_staging_bytes)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>Temp Directory</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.disk.tmp_bytes)}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>

            {/* Projected Monthly Cost Card */}
            <Card
              title="Projected Monthly Cost"
              subtitle={`Region: ${snapshot.cost.region} · Target < ${formatUsd(snapshot.cost.budget_usd)}/mo`}
              actions={
                <Badge tone={severityToTone(assessment.cost)}>
                  {costBadgeLabel(assessment.cost)}
                </Badge>
              }
            >
              <div className="space-y-3" data-testid="cost-projection-card">
                <GaugeBar
                  label="Monthly Projection"
                  valueLabel={`${formatUsd(snapshot.cost.projected_monthly_usd)} / ${formatUsd(snapshot.cost.budget_usd)}`}
                  usedPct={safePct(snapshot.cost.projected_monthly_usd, snapshot.cost.budget_usd)}
                  targetPct={85}
                  severity={assessment.cost}
                />
                <table className="w-full text-xs">
                  <tbody className="divide-y" style={{ borderColor: 'var(--border-subtle)' }}>
                    {[
                      ['Fly Machine (shared-cpu-1x)', snapshot.cost.fly_machine_usd],
                      ['Fly Volume (5 GB)', snapshot.cost.fly_volume_usd],
                      ['Fly Egress', snapshot.cost.fly_egress_usd],
                      ['Tigris Storage', snapshot.cost.tigris_storage_usd],
                      ['Tigris Class A Ops', snapshot.cost.tigris_class_a_usd],
                      ['Tigris Class B Ops', snapshot.cost.tigris_class_b_usd],
                    ].map(([label, amount]) => (
                      <tr key={String(label)}>
                        <td className="py-1" style={{ color: 'var(--text-secondary)' }}>
                          {label}
                        </td>
                        <td className="py-1 text-right font-mono tabular-nums">
                          {formatUsd(Number(amount))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>

          {/* Ingest, Query Latency & Tigris Object Storage */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* Ingest Telemetry Card */}
            <Card
              title="Ingest Telemetry"
              subtitle="Bounded write queue & batch flusher"
            >
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2 text-center text-xs">
                  <div className="rt-elevated rounded-lg p-2">
                    <div style={{ color: 'var(--text-muted)' }}>Instant</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                      {formatFiniteWithSuffix(snapshot.ingest.events_per_sec, 1, '/s')}
                    </div>
                  </div>
                  <div className="rt-elevated rounded-lg p-2">
                    <div style={{ color: 'var(--text-muted)' }}>10s Avg</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                      {formatFiniteWithSuffix(snapshot.ingest.events_per_sec_10s, 1, '/s')}
                    </div>
                  </div>
                  <div className="rt-elevated rounded-lg p-2">
                    <div style={{ color: 'var(--text-muted)' }}>1m Avg</div>
                    <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                      {formatFiniteWithSuffix(snapshot.ingest.events_per_sec_1m, 1, '/s')}
                    </div>
                  </div>
                </div>

                {(() => {
                  const evPct = safePct(
                    snapshot.ingest.queue_depth_events,
                    snapshot.ingest.max_queue_events,
                  )
                  const bytePct = safePct(
                    snapshot.ingest.queue_depth_bytes,
                    snapshot.ingest.max_queue_bytes,
                  )
                  return (
                    <div className="space-y-3">
                      <GaugeBar
                        label="Queue Events"
                        valueLabel={`${formatCompactNumber(snapshot.ingest.queue_depth_events)} / ${formatCompactNumber(snapshot.ingest.max_queue_events)}`}
                        usedPct={evPct}
                        severity={queueSeverity(evPct)}
                      />
                      <GaugeBar
                        label="Queue Bytes"
                        valueLabel={`${formatBytes(snapshot.ingest.queue_depth_bytes)} / ${formatBytes(snapshot.ingest.max_queue_bytes)}`}
                        usedPct={bytePct}
                        severity={queueSeverity(bytePct)}
                      />
                    </div>
                  )
                })()}

                <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-muted)' }}>Accepted</dt>
                    <dd className="font-mono tabular-nums">
                      {formatCompactNumber(snapshot.ingest.total_accepted)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-muted)' }}>Deduplicated</dt>
                    <dd className="font-mono tabular-nums">
                      {formatCompactNumber(snapshot.ingest.total_deduplicated)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-muted)' }}>Rejected (429)</dt>
                    <dd
                      className="font-mono tabular-nums"
                      style={{
                        color:
                          snapshot.ingest.total_rejected_backpressure > 0
                            ? 'var(--warning-fg)'
                            : 'var(--text-primary)',
                      }}
                    >
                      {formatCompactNumber(snapshot.ingest.total_rejected_backpressure)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-muted)' }}>Flushes / Errors</dt>
                    <dd className="font-mono tabular-nums">
                      {formatCompactNumber(snapshot.ingest.total_flushes)} /{' '}
                      <span
                        style={{
                          color:
                            snapshot.ingest.total_errors > 0
                              ? 'var(--danger-fg)'
                              : 'var(--text-primary)',
                        }}
                      >
                        {formatCompactNumber(snapshot.ingest.total_errors)}
                      </span>
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>

            {/* Query Latency SLA Card */}
            <Card
              title="Query Latency SLA"
              subtitle={`Target p95 ≤ ${Number.isFinite(snapshot.query_latency.sla_ms) ? `${snapshot.query_latency.sla_ms} ms` : '—'}`}
              actions={
                <Badge tone={severityToTone(assessment.queryLatency)}>
                  {severityLabel(assessment.queryLatency)}
                </Badge>
              }
            >
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-2.5">
                  <StatCard
                    label="p50 Latency"
                    value={formatDurationMs(snapshot.query_latency.p50_ms)}
                  />
                  <StatCard
                    label="p95 Latency"
                    value={formatDurationMs(snapshot.query_latency.p95_ms)}
                    tone={severityToTone(assessment.queryLatency)}
                  />
                  <StatCard
                    label="p99 Latency"
                    value={formatDurationMs(snapshot.query_latency.p99_ms)}
                  />
                  <StatCard
                    label="Max Latency"
                    value={formatDurationMs(snapshot.query_latency.max_ms)}
                  />
                </div>
                <dl className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div>
                    <dt className="inline" style={{ color: 'var(--text-muted)' }}>
                      Total Queries:{' '}
                    </dt>
                    <dd className="inline font-mono tabular-nums">
                      {formatCompactNumber(snapshot.query_latency.total_queries)}
                    </dd>
                  </div>
                  <div>
                    <dt className="inline" style={{ color: 'var(--text-muted)' }}>
                      Over{' '}
                      {Number.isFinite(snapshot.query_latency.sla_ms)
                        ? `${snapshot.query_latency.sla_ms}ms`
                        : '—'}{' '}
                      SLA:{' '}
                    </dt>
                    <dd className="inline font-mono font-semibold tabular-nums">
                      {formatCompactNumber(snapshot.query_latency.over_sla_count)}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>

            {/* Object Storage / Tigris Card */}
            <Card
              title="Object Storage (Tigris / S3)"
              subtitle={
                snapshot.object_storage.bucket !== undefined
                  ? `${snapshot.object_storage.backend} · bucket: ${snapshot.object_storage.bucket}`
                  : `backend: ${snapshot.object_storage.backend}`
              }
            >
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-2 text-center text-xs">
                  {[
                    ['PUT', snapshot.object_storage.put_count],
                    ['GET', snapshot.object_storage.get_count],
                    ['LIST', snapshot.object_storage.list_count],
                    ['HEAD', snapshot.object_storage.head_count],
                    ['DELETE', snapshot.object_storage.delete_count],
                    ['Multipart', snapshot.object_storage.multipart_requests],
                  ].map(([op, count]) => (
                    <div key={String(op)} className="rt-elevated rounded-lg p-2">
                      <div style={{ color: 'var(--text-muted)' }}>{op}</div>
                      <div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
                        {formatCompactNumber(Number(count))}
                      </div>
                    </div>
                  ))}
                </div>
                <dl className="space-y-1.5 text-xs">
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>Uploaded</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.object_storage.bytes_uploaded)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>Downloaded</dt>
                    <dd className="font-mono tabular-nums">
                      {formatBytes(snapshot.object_storage.bytes_downloaded)}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt style={{ color: 'var(--text-secondary)' }}>Estimated Stored</dt>
                    <dd className="font-mono font-semibold tabular-nums">
                      {formatBytes(snapshot.object_storage.estimated_storage_bytes)}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>
          </div>
        </div>
      ) : null}

      {/* Backups History & Manual Trigger */}
      <Card
        title="SQLite Backups & Manual Trigger"
        subtitle="Consistent SQLite snapshots & NDJSON event archives uploaded to object storage."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Backup scope"
              className="rt-input py-1.5 text-xs"
              value={backupScope}
              onChange={(e) => {
                const val = e.target.value
                if (val === 'all' || val === 'core' || val === 'events') {
                  setBackupScope(val)
                }
              }}
            >
              <option value="all">Scope: All (core + events)</option>
              <option value="core">Scope: Core DB only</option>
              <option value="events">Scope: Events archive only</option>
            </select>
            <Button
              size="sm"
              variant="primary"
              loading={runBackupMutation.isPending}
              onClick={() => runBackupMutation.mutate(backupScope)}
            >
              Run Backup Now
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {snapshot !== undefined && assessment !== null ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Badge tone={severityToTone(assessment.backups)}>
                Backups: {severityLabel(assessment.backups)}
              </Badge>
              <Badge tone="success">
                {formatCompactNumber(snapshot.backups.succeeded_count)} succeeded
              </Badge>
              <Badge tone={snapshot.backups.failed_count > 0 ? 'danger' : 'neutral'}>
                {formatCompactNumber(snapshot.backups.failed_count)} failed
              </Badge>
              <Badge tone="neutral">
                Stored: {formatBytes(snapshot.backups.total_succeeded_bytes)}
              </Badge>
            </div>
          ) : null}

          {backupConflictMessage !== null ? (
            <div
              role="status"
              data-testid="backup-conflict-banner"
              className="flex items-start justify-between gap-3 rounded-xl px-4 py-3 text-sm"
              style={{
                backgroundColor: 'var(--warning-soft)',
                border: '1px solid var(--warning-border)',
                color: 'var(--warning-fg)',
              }}
            >
              <div>
                <div className="font-semibold">Backup Already Running (409 Conflict)</div>
                <div className="mt-0.5 text-xs">{backupConflictMessage}</div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setBackupConflictMessage(null)}
              >
                Dismiss
              </Button>
            </div>
          ) : null}

          {backupErrorMessage !== null ? (
            <ErrorBanner title="Backup Failed" message={backupErrorMessage} />
          ) : null}

          {lastBackupResult !== null ? (
            <div
              role="status"
              data-testid="backup-success-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-3 text-xs"
              style={{
                backgroundColor: 'var(--success-soft)',
                border: '1px solid var(--success-border)',
                color: 'var(--success-fg)',
              }}
            >
              <div>
                <strong>Backup completed ({lastBackupResult.status})</strong> —{' '}
                {lastBackupResult.backups.length} artifact
                {lastBackupResult.backups.length === 1 ? '' : 's'},{' '}
                {formatCompactNumber(lastBackupResult.events_exported)} events exported in{' '}
                {formatDurationMs(lastBackupResult.elapsed_ms)}.
              </div>
              <Button size="sm" variant="ghost" onClick={() => setLastBackupResult(null)}>
                Dismiss
              </Button>
            </div>
          ) : null}

          {backupsQuery.isLoading ? (
            <LoadingState label="Loading backup history…" compact />
          ) : backupsQuery.isError ? (
            <ErrorBanner
              title="Failed to load backup history"
              error={backupsQuery.error}
              onRetry={() => void backupsQuery.refetch()}
            />
          ) : (
            <DataTable
              data={backupsQuery.data?.backups ?? []}
              columns={backupColumns}
              emptyTitle="No backups recorded yet"
              emptyDescription="Trigger a manual backup above or configure periodic backups on ratata-server."
            />
          )}
        </div>
      </Card>
    </div>
  )
}
