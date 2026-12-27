import { useMemo, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import type { ReplaySessionSummary } from '../../api'
import {
  Badge,
  Button,
  Card,
  CursorPaginationBar,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  PageHeader,
  VirtualDataTable,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type { DateRangeValue, SemanticTone } from '../../components'
import {
  createCursorStack,
  cursorStackCurrent,
  cursorStackPopPrev,
  cursorStackPushNext,
  cursorStackReset,
  formatBytes,
  formatDurationMs,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

const PAGE_LIMIT = 50

const replayColHelper = createV9ColumnHelper<ReplaySessionSummary>()

function platformTone(platform: string): SemanticTone {
  if (platform === 'web') return 'info'
  if (platform === 'ios' || platform === 'rn_ios') return 'accent'
  if (platform === 'android' || platform === 'rn_android') return 'success'
  return 'neutral'
}

function captureModeTone(mode: string): SemanticTone {
  if (mode === 'web_rrweb_ndjson') return 'info'
  if (mode === 'mobile_wireframe_tiles') return 'accent'
  if (mode === 'mobile_wireframe') return 'neutral'
  return 'neutral'
}

function formatEpochMs(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) {
    return '—'
  }
  return new Date(tsMs).toISOString().slice(0, 19).replace('T', ' ')
}

export function ReplaysListView() {
  const { activeProject } = useProject()
  const projectId = activeProject?.id ?? null

  if (projectId === null) {
    return null
  }

  return <ReplaysListViewContent key={projectId} projectId={projectId} />
}

interface ReplaysListViewContentProps {
  readonly projectId: number
}

function ReplaysListViewContent({ projectId }: ReplaysListViewContentProps) {
  const api = useApiClient()
  const navigate = useNavigate()

  const [platformFilter, setPlatformFilter] = useState('all')
  const [captureModeFilter, setCaptureModeFilter] = useState('all')
  const [distinctIdFilter, setDistinctIdFilter] = useState('')
  const [minDurationMsFilter, setMinDurationMsFilter] = useState('')
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createDefaultDateRange('-7d'))
  const [cursorStack, setCursorStack] = useState(() => createCursorStack())

  const parsedMinDuration = useMemo(() => {
    const trimmed = minDurationMsFilter.trim()
    if (trimmed.length === 0) return undefined
    const n = Number(trimmed)
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : undefined
  }, [minDurationMsFilter])

  const cursor = cursorStackCurrent(cursorStack)
  const queryParams = useMemo(() => {
    const dateParams = dateRangeToQueryParams(dateRange)
    return {
      ...(platformFilter !== 'all' ? { platform: platformFilter } : {}),
      ...(captureModeFilter !== 'all' ? { capture_mode: captureModeFilter } : {}),
      ...(distinctIdFilter.trim().length > 0 ? { distinct_id: distinctIdFilter.trim() } : {}),
      ...(parsedMinDuration !== undefined ? { min_duration_ms: parsedMinDuration } : {}),
      ...dateParams,
      limit: PAGE_LIMIT,
      ...(cursor !== undefined ? { cursor } : {}),
    }
  }, [platformFilter, captureModeFilter, distinctIdFilter, parsedMinDuration, dateRange, cursor])

  const replaysQuery = useQuery({
    queryKey: queryKeys.replays(projectId, queryParams),
    queryFn: ({ signal }) => api.listReplays(projectId, queryParams, { signal }),
  })

  const columns = useMemo(
    () =>
      replayColHelper.columns([
        replayColHelper.accessor('session_id', {
          header: 'Session ID',
          cell: (info) => {
            const sid = info.getValue()
            return (
              <Link
                to="/replays/$sessionId"
                params={{ sessionId: sid }}
                onClick={(e) => e.stopPropagation()}
                className="font-mono text-xs font-semibold hover:underline"
                style={{ color: 'var(--accent-fg)' }}
              >
                {sid}
              </Link>
            )
          },
        }),
        replayColHelper.accessor('platform', {
          header: 'Platform',
          cell: (info) => <Badge tone={platformTone(info.getValue())}>{info.getValue()}</Badge>,
        }),
        replayColHelper.accessor('capture_mode', {
          header: 'Capture Mode',
          cell: (info) => (
            <Badge tone={captureModeTone(info.getValue())}>{info.getValue()}</Badge>
          ),
        }),
        replayColHelper.accessor('distinct_id', {
          header: 'Distinct ID',
          cell: (info) => (
            <span className="font-mono text-xs" style={{ color: 'var(--text-secondary)' }}>
              {info.getValue() ?? '—'}
            </span>
          ),
        }),
        replayColHelper.accessor('duration_ms', {
          header: 'Duration',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums">
              {formatDurationMs(info.getValue())}
            </span>
          ),
        }),
        replayColHelper.display({
          id: 'viewport',
          header: 'Viewport',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {info.row.original.viewport_w} × {info.row.original.viewport_h}
            </span>
          ),
        }),
        replayColHelper.accessor('chunk_count', {
          header: 'Chunks',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums">{info.getValue()}</span>
          ),
        }),
        replayColHelper.accessor('total_bytes', {
          header: 'Size',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums">
              {formatBytes(info.getValue())}
            </span>
          ),
        }),
        replayColHelper.accessor('has_full_snapshot', {
          header: 'Snapshot',
          cell: (info) =>
            info.getValue() ? (
              <Badge tone="success">Full</Badge>
            ) : (
              <Badge tone="warning">Partial</Badge>
            ),
        }),
        replayColHelper.accessor('start_ts_ms', {
          header: 'Started At',
          cell: (info) => (
            <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
              {formatEpochMs(info.getValue())}
            </span>
          ),
        }),
      ]),
    [],
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="Session Replays"
        subtitle="Inspect web (rrweb) and mobile (RTRP v1 wireframe & dirty-tile) recordings synchronized with product events."
        actions={
          <DateRangePicker
            value={dateRange}
            onChange={(next) => {
              setDateRange(next)
              setCursorStack(cursorStackReset())
            }}
          />
        }
      />

      <Card title="Replay Filters" padding="sm">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <FieldLabel htmlFor="replays-platform" label="Platform">
            <select
              id="replays-platform"
              className="rt-input"
              value={platformFilter}
              onChange={(e) => {
                setPlatformFilter(e.target.value)
                setCursorStack(cursorStackReset())
              }}
            >
              <option value="all">All platforms</option>
              <option value="web">web</option>
              <option value="android">android</option>
              <option value="ios">ios</option>
              <option value="rn_android">rn_android</option>
              <option value="rn_ios">rn_ios</option>
            </select>
          </FieldLabel>

          <FieldLabel htmlFor="replays-capture-mode" label="Capture Mode">
            <select
              id="replays-capture-mode"
              className="rt-input"
              value={captureModeFilter}
              onChange={(e) => {
                setCaptureModeFilter(e.target.value)
                setCursorStack(cursorStackReset())
              }}
            >
              <option value="all">All capture modes</option>
              <option value="web_rrweb_ndjson">web_rrweb_ndjson</option>
              <option value="mobile_wireframe">mobile_wireframe</option>
              <option value="mobile_wireframe_tiles">mobile_wireframe_tiles</option>
            </select>
          </FieldLabel>

          <FieldLabel htmlFor="replays-distinct-id" label="Distinct ID">
            <input
              id="replays-distinct-id"
              type="text"
              className="rt-input"
              placeholder="user_42"
              value={distinctIdFilter}
              onChange={(e) => {
                setDistinctIdFilter(e.target.value)
                setCursorStack(cursorStackReset())
              }}
            />
          </FieldLabel>

          <FieldLabel htmlFor="replays-min-duration" label="Min Duration (ms)">
            <input
              id="replays-min-duration"
              type="number"
              min={0}
              className="rt-input"
              placeholder="e.g. 5000"
              value={minDurationMsFilter}
              onChange={(e) => {
                setMinDurationMsFilter(e.target.value)
                setCursorStack(cursorStackReset())
              }}
            />
          </FieldLabel>

          <div className="flex items-end gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                setPlatformFilter('all')
                setCaptureModeFilter('all')
                setDistinctIdFilter('')
                setMinDurationMsFilter('')
                setCursorStack(cursorStackReset())
              }}
            >
              Clear
            </Button>
            <Button variant="ghost" onClick={() => void replaysQuery.refetch()}>
              Refresh
            </Button>
          </div>
        </div>
      </Card>

      {replaysQuery.isError ? (
        <ErrorBanner
          title="Failed to load session replays"
          error={replaysQuery.error}
          onRetry={() => void replaysQuery.refetch()}
        />
      ) : null}

      <Card
        title="Recorded Sessions"
        subtitle="Click any session row to open the unified Web + Mobile Session Replay Player."
      >
        {replaysQuery.isLoading ? (
          <LoadingState label="Loading session replays…" />
        ) : (
          <>
            <VirtualDataTable
              data={replaysQuery.data?.items ?? []}
              columns={columns}
              height={480}
              estimateRowHeight={44}
              getRowId={(row) => row.session_id}
              onRowClick={(row) => {
                void navigate({
                  to: '/replays/$sessionId',
                  params: { sessionId: row.session_id },
                })
              }}
              emptyTitle="No session replays found"
              emptyDescription="Adjust filters or verify that Web/Mobile SDK replay recording is enabled."
            />
            <CursorPaginationBar
              stack={cursorStack}
              hasMore={replaysQuery.data?.has_more ?? false}
              nextCursor={replaysQuery.data?.next_cursor}
              isFetching={replaysQuery.isFetching}
              itemCount={replaysQuery.data?.items.length ?? 0}
              onPrev={() => setCursorStack((prev) => cursorStackPopPrev(prev))}
              onNext={() =>
                setCursorStack((prev) =>
                  cursorStackPushNext(prev, replaysQuery.data?.next_cursor),
                )
              }
              onReset={() => setCursorStack(cursorStackReset())}
            />
          </>
        )}
      </Card>
    </div>
  )
}
