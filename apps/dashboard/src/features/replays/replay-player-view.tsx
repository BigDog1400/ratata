import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useVirtualizer } from '@tanstack/react-virtual'
import { mapSessionTsToPlaybackTime } from '@ratata/replay-protocol'
import type { TimelineItem, TimelineItemKind } from '@ratata/replay-protocol'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  LoadingState,
  PageHeader,
  ToggleSwitch,
} from '../../components'
import type { SemanticTone } from '../../components'
import { formatBytes, formatDurationMs } from '../../lib'
import {
  PLAYBACK_SPEEDS,
  advancePlayback,
  createPlaybackState,
  loadReplaySession,
  seekPlaybackTime,
  seekSessionTimestamp,
  seekToProductEvent,
  setPlaybackSpeed,
  setSkipInactive,
  togglePlayback,
} from '../../replay'
import type { PlaybackSpeed, PlaybackState } from '../../replay'
import { queryKeys, useApiClient, useProject } from '../../state'
import { MobileCanvasStage } from './mobile-canvas-stage'
import type { MobileFrameInfo } from './mobile-canvas-stage'
import { WebRrwebStage } from './web-rrweb-stage'

export interface ReplayPlayerViewProps {
  readonly sessionId: string
}

interface VisibleTimelineEntry {
  readonly item: TimelineItem
  readonly originalIndex: number
}

const DEFAULT_VISIBLE_KINDS: ReadonlySet<TimelineItemKind> = new Set([
  'product_event',
  'mobile_navigation',
  'mobile_marker',
  'mobile_lifecycle',
])

function timelineKindBadge(kind: TimelineItemKind): { readonly label: string; readonly tone: SemanticTone } {
  switch (kind) {
    case 'product_event':
      return { label: 'Event', tone: 'accent' }
    case 'mobile_navigation':
      return { label: 'Nav', tone: 'info' }
    case 'mobile_marker':
      return { label: 'Marker', tone: 'success' }
    case 'mobile_lifecycle':
      return { label: 'Lifecycle', tone: 'warning' }
    case 'mobile_touch':
      return { label: 'Touch', tone: 'neutral' }
    case 'rrweb':
      return { label: 'DOM', tone: 'neutral' }
  }
}

export function ReplayPlayerView({ sessionId }: ReplayPlayerViewProps) {
  const { activeProject } = useProject()
  const projectId = activeProject?.id ?? null

  if (projectId === null) {
    return null
  }

  return (
    <ReplayPlayerViewContent
      key={`${projectId}:${sessionId}`}
      projectId={projectId}
      sessionId={sessionId}
    />
  )
}

interface ReplayPlayerViewContentProps {
  readonly projectId: number
  readonly sessionId: string
}

function ReplayPlayerViewContent({ projectId, sessionId }: ReplayPlayerViewContentProps) {
  const api = useApiClient()

  const [includeRawFrames, setIncludeRawFrames] = useState(false)
  const [seekNonce, setSeekNonce] = useState(0)
  const [mobileFrameInfoState, setMobileFrameInfoState] = useState<{
    readonly projectId: number
    readonly sessionId: string
    readonly info: MobileFrameInfo
  } | null>(null)
  const timelineScrollRef = useRef<HTMLDivElement | null>(null)

  const metaQuery = useQuery({
    queryKey: queryKeys.replayMeta(projectId, sessionId),
    queryFn: ({ signal }) => api.getReplayMeta(projectId, sessionId, { signal }),
  })

  const streamQuery = useQuery({
    queryKey: ['project', projectId, 'replays', sessionId, 'stream'] as const,
    queryFn: ({ signal }) => api.getReplayStream(projectId, sessionId, { signal }),
  })

  const eventsQuery = useQuery({
    queryKey: queryKeys.replayEvents(projectId, sessionId),
    queryFn: ({ signal }) => api.getReplayEvents(projectId, sessionId, { limit: 1000 }, { signal }),
  })

  const decodedResult = useMemo(() => {
    if (streamQuery.data === undefined || eventsQuery.data === undefined) {
      return null
    }
    try {
      const session = loadReplaySession(streamQuery.data, eventsQuery.data.events)
      return { ok: true as const, session }
    } catch (error) {
      return { ok: false as const, error }
    }
  }, [streamQuery.data, eventsQuery.data])

  const session = decodedResult !== null && decodedResult.ok ? decodedResult.session : null

  const [playback, setPlayback] = useState<PlaybackState | null>(null)

  // Initialize playback state whenever decoded session or (projectId, sessionId) changes
  useEffect(() => {
    if (session === null) {
      setPlayback(null)
      return
    }
    setPlayback(createPlaybackState(session.timeline, { speed: 1, skipInactive: false, playing: false }))
    setSeekNonce((n) => n + 1)
  }, [session, projectId, sessionId])

  // Drive unified playback loop via requestAnimationFrame; cleanly cancel on pause/unmount
  const isPlaying = playback?.playing === true
  useEffect(() => {
    if (session === null || !isPlaying) {
      return
    }
    let rafId = 0
    let lastWallTs: number | null = null
    let cancelled = false

    const tick = (now: number) => {
      if (cancelled) {
        return
      }
      if (lastWallTs !== null) {
        const deltaWallMs = Math.min(250, Math.max(0, now - lastWallTs))
        setPlayback((prev) =>
          prev === null ? null : advancePlayback(prev, session.timeline, deltaWallMs),
        )
      }
      lastWallTs = now
      rafId = globalThis.requestAnimationFrame(tick)
    }

    rafId = globalThis.requestAnimationFrame(tick)
    return () => {
      cancelled = true
      globalThis.cancelAnimationFrame(rafId)
    }
  }, [session, isPlaying])

  const visibleTimelineEntries = useMemo<readonly VisibleTimelineEntry[]>(() => {
    if (session === null) {
      return []
    }
    const entries: VisibleTimelineEntry[] = []
    const allItems = session.timeline.items
    for (let i = 0; i < allItems.length; i++) {
      const item = allItems[i]!
      if (includeRawFrames || DEFAULT_VISIBLE_KINDS.has(item.kind)) {
        entries.push({ item, originalIndex: i })
      }
    }
    return entries
  }, [session, includeRawFrames])

  const activeVisibleIndex = useMemo(() => {
    if (playback === null || playback.activeTimelineItemIndex < 0) {
      return -1
    }
    let matched = -1
    for (let i = 0; i < visibleTimelineEntries.length; i++) {
      const entry = visibleTimelineEntries[i]!
      if (entry.originalIndex <= playback.activeTimelineItemIndex) {
        matched = i
      } else {
        break
      }
    }
    return matched
  }, [visibleTimelineEntries, playback])

  const timelineVirtualizer = useVirtualizer({
    count: visibleTimelineEntries.length,
    getScrollElement: () => timelineScrollRef.current,
    estimateSize: () => 56,
    overscan: 8,
    initialRect: { width: 320, height: 480 },
    observeElementRect: (instance, cb) => {
      const element = instance.scrollElement
      if (element === null) {
        cb({ width: 320, height: 480 })
        return
      }
      const measure = () => {
        const rect = element.getBoundingClientRect()
        cb({
          width: rect.width > 0 ? rect.width : 320,
          height: rect.height > 0 ? rect.height : 480,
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

  // Auto-scroll timeline list to keep the active item in view during playback
  useEffect(() => {
    if (activeVisibleIndex < 0 || visibleTimelineEntries.length === 0) {
      return
    }
    try {
      timelineVirtualizer.scrollToIndex(activeVisibleIndex, { align: 'auto' })
    } catch {
      // Ignore scroll alignment errors in detached containers
    }
  }, [activeVisibleIndex, visibleTimelineEntries.length, timelineVirtualizer])

  const handleTogglePlay = useCallback(() => {
    if (session === null) return
    setPlayback((prev) => (prev === null ? null : togglePlayback(prev, session.timeline)))
  }, [session])

  const handleSpeedChange = useCallback((nextSpeed: PlaybackSpeed) => {
    setPlayback((prev) => (prev === null ? null : setPlaybackSpeed(prev, nextSpeed)))
  }, [])

  const handleSkipInactiveChange = useCallback(
    (nextSkip: boolean) => {
      if (session === null) return
      setPlayback((prev) =>
        prev === null ? null : setSkipInactive(prev, session.timeline, nextSkip),
      )
      setSeekNonce((n) => n + 1)
    },
    [session],
  )

  const handleScrub = useCallback(
    (nextTimeMs: number) => {
      if (session === null) return
      setPlayback((prev) =>
        prev === null ? null : seekPlaybackTime(prev, session.timeline, nextTimeMs),
      )
      setSeekNonce((n) => n + 1)
    },
    [session],
  )

  const handleTimelineItemClick = useCallback(
    (item: TimelineItem) => {
      if (session === null) return
      setPlayback((prev) => {
        if (prev === null) return null
        if (item.uuid !== undefined) {
          const outcome = seekToProductEvent(prev, session.timeline, item.uuid)
          if (outcome !== null) {
            return outcome.state
          }
        }
        return seekSessionTimestamp(prev, session.timeline, item.tsMs)
      })
      setSeekNonce((n) => n + 1)
    },
    [session],
  )

  const handleMobileFrameInfo = useCallback(
    (info: MobileFrameInfo) => {
      setMobileFrameInfoState({ projectId, sessionId, info })
    },
    [projectId, sessionId],
  )

  const meta = metaQuery.data
  const isLoading = metaQuery.isLoading || streamQuery.isLoading || eventsQuery.isLoading
  const fetchError = metaQuery.error ?? streamQuery.error ?? eventsQuery.error

  const resolvedMode = useMemo(() => {
    if (session !== null && session.mode !== 'empty') {
      return session.mode
    }
    if (meta?.capture_mode === 'web_rrweb_ndjson' || meta?.platform === 'web') {
      return 'web' as const
    }
    if (meta !== undefined) {
      return 'mobile' as const
    }
    return 'empty' as const
  }, [session, meta])

  const mobileFrameInfo =
    resolvedMode === 'mobile' &&
    fetchError === null &&
    streamQuery.data !== undefined &&
    decodedResult?.ok === true &&
    mobileFrameInfoState !== null &&
    mobileFrameInfoState.projectId === projectId &&
    mobileFrameInfoState.sessionId === sessionId
      ? mobileFrameInfoState.info
      : null

  const virtualTimelineItems = timelineVirtualizer.getVirtualItems()
  const timelineTotalHeight = timelineVirtualizer.getTotalSize()

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          to="/replays"
          className="inline-flex items-center gap-1.5 text-xs font-medium hover:underline"
          style={{ color: 'var(--accent-fg)' }}
        >
          ← Back to Session Replays
        </Link>
      </div>

      <PageHeader
        title={`Replay: ${sessionId}`}
        subtitle="Unified sandboxed Web DOM & Mobile RTRP v1 session playback synchronized with product events."
        badge={
          meta !== undefined ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone={meta.platform === 'web' ? 'info' : 'accent'}>{meta.platform}</Badge>
              <Badge tone="neutral">{meta.capture_mode}</Badge>
              {meta.has_full_snapshot ? (
                <Badge tone="success">Full Snapshot</Badge>
              ) : (
                <Badge tone="warning">Partial</Badge>
              )}
            </div>
          ) : undefined
        }
      />

      {meta !== undefined ? (
        <div
          className="rt-surface flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl px-4 py-3 text-xs"
          data-testid="replay-metadata-strip"
        >
          <span>
            <span style={{ color: 'var(--text-muted)' }}>Viewport: </span>
            <strong className="font-mono tabular-nums">
              {meta.viewport_w} × {meta.viewport_h}
            </strong>
          </span>
          <span>
            <span style={{ color: 'var(--text-muted)' }}>Chunks: </span>
            <strong className="font-mono tabular-nums">{meta.chunk_count}</strong>
          </span>
          <span>
            <span style={{ color: 'var(--text-muted)' }}>Stream Size: </span>
            <strong className="font-mono tabular-nums">{formatBytes(meta.total_bytes)}</strong>
          </span>
          <span>
            <span style={{ color: 'var(--text-muted)' }}>Distinct ID: </span>
            <strong className="font-mono">{meta.distinct_id ?? '—'}</strong>
          </span>
          {mobileFrameInfo?.sessionMeta !== null && mobileFrameInfo !== null ? (
            <>
              <span>
                <span style={{ color: 'var(--text-muted)' }}>Device: </span>
                <strong className="font-mono">
                  {mobileFrameInfo.sessionMeta.deviceModel} ({mobileFrameInfo.sessionMeta.osVer})
                </strong>
              </span>
              <span>
                <span style={{ color: 'var(--text-muted)' }}>App: </span>
                <strong className="font-mono">{mobileFrameInfo.sessionMeta.appVer}</strong>
              </span>
            </>
          ) : null}
          {mobileFrameInfo !== null ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {mobileFrameInfo.currentRoute !== null ? (
                <Badge tone="info">Route: {mobileFrameInfo.currentRoute}</Badge>
              ) : null}
              <Badge tone="neutral">Lifecycle: {mobileFrameInfo.lifecycleState}</Badge>
            </div>
          ) : null}
        </div>
      ) : null}

      {isLoading ? (
        <Card>
          <LoadingState label="Loading session metadata, RTRP stream, and product events…" />
        </Card>
      ) : fetchError !== null ? (
        <ErrorBanner
          title="Failed to load session replay"
          error={fetchError}
          onRetry={() => {
            void metaQuery.refetch()
            void streamQuery.refetch()
            void eventsQuery.refetch()
          }}
        />
      ) : decodedResult !== null && !decodedResult.ok ? (
        <ErrorBanner
          title="Failed to decode replay stream"
          error={decodedResult.error}
        />
      ) : session === null || playback === null ? (
        <EmptyState
          title="Empty replay stream"
          description="No playable chunks were returned for this session."
        />
      ) : (
        <div className="space-y-4">
          {/* Shared Controls Bar */}
          <Card padding="sm">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <Button
                    variant="primary"
                    size="sm"
                    aria-label={playback.playing ? 'Pause replay' : 'Play replay'}
                    onClick={handleTogglePlay}
                  >
                    {playback.playing ? 'Pause' : 'Play'}
                  </Button>
                  <span
                    data-testid="replay-time-readout"
                    className="font-mono text-xs tabular-nums"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {formatDurationMs(playback.playbackTimeMs)} /{' '}
                    {formatDurationMs(playback.effectiveDurationMs)}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <div
                    role="group"
                    aria-label="Playback speed"
                    className="inline-flex items-center rounded-lg p-0.5"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border-default)',
                    }}
                  >
                    {PLAYBACK_SPEEDS.map((spd) => {
                      const active = playback.speed === spd
                      return (
                        <button
                          key={spd}
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleSpeedChange(spd)}
                          className="rounded-md px-2 py-1 font-mono text-xs font-medium transition-colors"
                          style={
                            active
                              ? { backgroundColor: 'var(--accent)', color: '#ffffff' }
                              : { color: 'var(--text-secondary)' }
                          }
                        >
                          {spd}x
                        </button>
                      )
                    })}
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <ToggleSwitch
                      checked={playback.skipInactive}
                      onChange={handleSkipInactiveChange}
                      label="Skip inactivity"
                    />
                    <span style={{ color: 'var(--text-secondary)' }}>
                      Skip inactivity
                      {session.timeline.inactivityGaps.length > 0
                        ? ` (${session.timeline.inactivityGaps.length})`
                        : ''}
                    </span>
                  </div>
                </div>
              </div>

              {/* Scrubber with visual inactivity gap overlay track */}
              <div className="space-y-1">
                <div className="relative flex h-6 items-center">
                  <div
                    data-testid="scrubber-gap-track"
                    className="pointer-events-none absolute inset-x-0 top-1/2 h-2 -translate-y-1/2 overflow-hidden rounded-full"
                    style={{ backgroundColor: 'var(--bg-subtle)' }}
                  >
                    {session.timeline.inactivityGaps.map((gap, idx) => {
                      const totalDur = session.timeline.durationMs
                      if (totalDur <= 0) {
                        return null
                      }
                      if (playback.skipInactive) {
                        const mapped = mapSessionTsToPlaybackTime(
                          session.timeline,
                          gap.startTsMs,
                          true,
                        )
                        const leftPct =
                          playback.effectiveDurationMs > 0
                            ? (mapped / playback.effectiveDurationMs) * 100
                            : 0
                        return (
                          <span
                            key={`${gap.startTsMs}-${idx}`}
                            data-testid="inactivity-gap-marker"
                            title={`Skipped ${gap.reason} gap (${formatDurationMs(gap.durationMs)})`}
                            className="absolute top-0 bottom-0"
                            style={{
                              left: `${Math.min(99, Math.max(0, leftPct))}%`,
                              width: '3px',
                              backgroundColor: 'var(--warning)',
                            }}
                          />
                        )
                      }
                      const leftPct = ((gap.startTsMs - session.timeline.startTsMs) / totalDur) * 100
                      const widthPct = (gap.durationMs / totalDur) * 100
                      return (
                        <span
                          key={`${gap.startTsMs}-${idx}`}
                          data-testid="inactivity-gap-marker"
                          title={`Inactive (${gap.reason}): ${formatDurationMs(gap.durationMs)}`}
                          className="absolute top-0 bottom-0"
                          style={{
                            left: `${Math.min(100, Math.max(0, leftPct))}%`,
                            width: `${Math.min(100, Math.max(1, widthPct))}%`,
                            backgroundColor: 'var(--warning)',
                            opacity: 0.65,
                          }}
                        />
                      )
                    })}
                  </div>

                  <input
                    type="range"
                    aria-label="Replay timeline scrubber"
                    min={0}
                    max={Math.max(1, Math.round(playback.effectiveDurationMs))}
                    step={10}
                    value={Math.round(playback.playbackTimeMs)}
                    onChange={(e) => handleScrub(Number(e.target.value))}
                    className="relative z-10 w-full cursor-pointer accent-indigo-500"
                  />
                </div>
              </div>
            </div>
          </Card>

          {/* Main Stage + Virtualized Event Timeline */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            <div className="xl:col-span-8">
              <Card padding="sm">
                {resolvedMode === 'web' ? (
                  <WebRrwebStage
                    key={`${projectId}:${sessionId}`}
                    sessionId={sessionId}
                    session={session}
                    playing={playback.playing}
                    speed={playback.speed}
                    skipInactive={playback.skipInactive}
                    sessionTsMs={playback.sessionTsMs}
                    seekNonce={seekNonce}
                    initialViewportW={meta?.viewport_w}
                    initialViewportH={meta?.viewport_h}
                  />
                ) : resolvedMode === 'mobile' ? (
                  <MobileCanvasStage
                    key={`${projectId}:${sessionId}`}
                    sessionId={sessionId}
                    session={session}
                    sessionTsMs={playback.sessionTsMs}
                    onFrameInfo={handleMobileFrameInfo}
                  />
                ) : (
                  <EmptyState
                    title="Unrecognized replay mode"
                    description="The session contains neither Web rrweb snapshots nor Mobile RTRP wireframe frames."
                  />
                )}
              </Card>
            </div>

            <div className="xl:col-span-4">
              <Card
                title={`Event Timeline (${visibleTimelineEntries.length})`}
                subtitle="Click any item to seek playback immediately."
                actions={
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={includeRawFrames}
                      onChange={(e) => setIncludeRawFrames(e.target.checked)}
                    />
                    <span style={{ color: 'var(--text-secondary)' }}>Include raw frames</span>
                  </label>
                }
              >
                {visibleTimelineEntries.length === 0 ? (
                  <EmptyState
                    title="No timeline events"
                    description="Toggle 'Include raw frames' to inspect low-level touches or DOM mutations."
                  />
                ) : (
                  <div
                    ref={timelineScrollRef}
                    data-testid="replay-event-timeline"
                    className="overflow-y-auto rounded-lg"
                    style={{
                      height: '480px',
                      border: '1px solid var(--border-subtle)',
                      backgroundColor: 'var(--bg-elevated)',
                    }}
                  >
                    <div
                      style={{
                        height: `${timelineTotalHeight}px`,
                        width: '100%',
                        position: 'relative',
                      }}
                    >
                      {virtualTimelineItems.map((vItem) => {
                        const entry = visibleTimelineEntries[vItem.index]
                        if (entry === undefined) {
                          return null
                        }
                        const { item } = entry
                        const isActive = vItem.index === activeVisibleIndex
                        const badge = timelineKindBadge(item.kind)
                        const relMs = Math.max(0, item.tsMs - session.timeline.startTsMs)

                        return (
                          <button
                            key={`${item.sortKey}-${vItem.index}`}
                            type="button"
                            data-testid="timeline-item"
                            aria-current={isActive ? 'true' : undefined}
                            onClick={() => handleTimelineItemClick(item)}
                            className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 text-left transition-colors"
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              height: `${vItem.size}px`,
                              transform: `translateY(${vItem.start}px)`,
                              borderBottom: '1px solid var(--border-subtle)',
                              backgroundColor: isActive ? 'var(--accent-soft)' : 'transparent',
                              borderLeft: isActive
                                ? '3px solid var(--accent)'
                                : '3px solid transparent',
                            }}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <Badge tone={badge.tone}>{badge.label}</Badge>
                                <span
                                  className="truncate font-mono text-xs font-medium"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {item.label}
                                </span>
                              </div>
                            </div>
                            <span
                              className="shrink-0 font-mono text-[11px] tabular-nums"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              +{formatDurationMs(relMs)}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </Card>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
