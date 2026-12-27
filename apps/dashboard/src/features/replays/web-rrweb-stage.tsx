import { useEffect, useMemo, useRef, useState } from 'react'
import { Replayer } from '@rrweb/replay'
import type { eventWithTime } from '@rrweb/types'
import '@rrweb/replay/dist/style.css'
import { Badge, EmptyState } from '../../components'
import {
  buildRrwebReplayerConfig,
  computeWebReplayScale,
  evaluateWebReplayerMount,
} from '../../replay'
import type { LoadedReplaySession, PlaybackSpeed } from '../../replay'

export interface WebRrwebStageProps {
  readonly sessionId: string
  readonly session: LoadedReplaySession
  readonly playing: boolean
  readonly speed: PlaybackSpeed
  readonly skipInactive: boolean
  readonly sessionTsMs: number
  readonly seekNonce: number
  readonly initialViewportW?: number
  readonly initialViewportH?: number
}

function cloneRrwebEvent(raw: Readonly<Record<string, unknown>>): eventWithTime {
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(raw) as unknown as eventWithTime
    } catch {
      // Fallback to shallow copy if any non-cloneable field exists
    }
  }
  return { ...raw } as unknown as eventWithTime
}

function extractInitialIframeSize(
  session: LoadedReplaySession,
  fallbackW?: number,
  fallbackH?: number,
): { readonly width: number; readonly height: number } {
  for (const ev of session.timeline.rrwebEvents) {
    if (ev.type === 4 && typeof ev.data === 'object' && ev.data !== null) {
      const rec = ev.data as Record<string, unknown>
      const w = rec['width']
      const h = rec['height']
      if (typeof w === 'number' && w > 0 && typeof h === 'number' && h > 0) {
        return { width: w, height: h }
      }
    }
  }
  return {
    width: fallbackW !== undefined && fallbackW > 0 ? fallbackW : 1280,
    height: fallbackH !== undefined && fallbackH > 0 ? fallbackH : 720,
  }
}

function isResizePayload(payload: unknown): payload is { readonly width: number; readonly height: number } {
  if (typeof payload !== 'object' || payload === null) {
    return false
  }
  const rec = payload as Record<string, unknown>
  return (
    typeof rec['width'] === 'number' &&
    rec['width'] > 0 &&
    typeof rec['height'] === 'number' &&
    rec['height'] > 0
  )
}

export function WebRrwebStage({
  sessionId,
  session,
  playing,
  speed,
  skipInactive,
  sessionTsMs,
  seekNonce,
  initialViewportW,
  initialViewportH,
}: WebRrwebStageProps) {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const replayerRef = useRef<Replayer | null>(null)
  const latestControlRef = useRef({ playing, speed, skipInactive, sessionTsMs })
  latestControlRef.current = { playing, speed, skipInactive, sessionTsMs }

  const mountStatus = useMemo(
    () => evaluateWebReplayerMount(session.timeline),
    [session.timeline],
  )

  const defaultIframeSize = useMemo(
    () => extractInitialIframeSize(session, initialViewportW, initialViewportH),
    [session, initialViewportW, initialViewportH],
  )

  const [iframeSize, setIframeSize] = useState(defaultIframeSize)
  const [containerSize, setContainerSize] = useState({ width: 840, height: 520 })
  const [mountError, setMountError] = useState<{
    readonly sessionId: string
    readonly session: LoadedReplaySession
    readonly message: string
  } | null>(null)

  const activeMountError =
    mountError !== null &&
    mountError.sessionId === sessionId &&
    mountError.session === session
      ? mountError.message
      : null

  useEffect(() => {
    setIframeSize(defaultIframeSize)
  }, [defaultIframeSize])

  // Observe stage container dimensions for responsive scaling
  useEffect(() => {
    const stageEl = stageRef.current
    if (stageEl === null) {
      return
    }
    const measure = () => {
      const rect = stageEl.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setContainerSize({ width: rect.width, height: rect.height })
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      return
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stageEl)
    return () => {
      observer.disconnect()
    }
  }, [mountStatus.canMount, activeMountError])

  // Mount and strictly tear down @rrweb/replay Replayer on session change / unmount
  useEffect(() => {
    if (!mountStatus.canMount) {
      replayerRef.current = null
      return
    }
    const hostEl = hostRef.current
    if (hostEl === null || !hostEl.isConnected) {
      return
    }

    setMountError(null)
    const clonedEvents = session.timeline.rrwebEvents.map((ev) => cloneRrwebEvent(ev.raw))
    const initial = latestControlRef.current
    const config = buildRrwebReplayerConfig({
      speed: initial.speed,
      skipInactive: initial.skipInactive,
    })

    let instance: Replayer
    try {
      // Strictly UNSAFE_replayCanvas: false via buildRrwebReplayerConfig; NEVER touch iframe.sandbox!
      instance = new Replayer(clonedEvents, {
        ...config,
        root: hostEl,
      })
    } catch (err) {
      setMountError({
        sessionId,
        session,
        message: err instanceof Error ? err.message : 'Failed to initialize web replayer',
      })
      return
    }

    replayerRef.current = instance

    const handleResize = (payload: unknown) => {
      if (isResizePayload(payload)) {
        setIframeSize({ width: payload.width, height: payload.height })
      }
    }
    instance.on('resize', handleResize)

    try {
      const startTime = instance.getMetaData().startTime
      const offsetMs = Math.max(0, Math.round(initial.sessionTsMs - startTime))
      if (initial.playing) {
        instance.play(offsetMs)
      } else {
        instance.pause(offsetMs)
      }
    } catch {
      // Guard against partial snapshot playback errors
    }

    return () => {
      replayerRef.current = null
      try {
        instance.destroy()
      } catch {
        // Ignore teardown errors when DOM iframe is already detached
      }
      while (hostEl.firstChild !== null) {
        hostEl.removeChild(hostEl.firstChild)
      }
    }
  }, [sessionId, session, mountStatus.canMount])

  // Sync speed & skipInactive into live Replayer
  useEffect(() => {
    const instance = replayerRef.current
    if (instance === null) {
      return
    }
    try {
      instance.setConfig({ speed, skipInactive })
    } catch {
      // Ignore config sync error during teardown
    }
  }, [speed, skipInactive])

  // Sync play/pause transitions and explicit seek operations into live Replayer
  useEffect(() => {
    const instance = replayerRef.current
    if (instance === null) {
      return
    }
    try {
      const startTime = instance.getMetaData().startTime
      const offsetMs = Math.max(0, Math.round(latestControlRef.current.sessionTsMs - startTime))
      if (playing) {
        instance.play(offsetMs)
      } else {
        instance.pause(offsetMs)
      }
    } catch {
      // Guard against replay seek error on partial frames
    }
  }, [playing, seekNonce])

  const scaleResult = useMemo(
    () =>
      computeWebReplayScale(
        Math.max(1, containerSize.width - 24),
        Math.max(1, containerSize.height - 24),
        iframeSize.width,
        iframeSize.height,
      ),
    [containerSize.width, containerSize.height, iframeSize.width, iframeSize.height],
  )

  if (!mountStatus.canMount) {
    const reasonText =
      mountStatus.reason === 'insufficient_events'
        ? `At least 2 rrweb events are required to initialize DOM playback (found ${mountStatus.eventCount}).`
        : `Session mode is "${session.mode}" (reason: ${mountStatus.reason}, rrweb events: ${mountStatus.eventCount}).`

    return (
      <div data-testid="web-replayer-fallback" className="p-4">
        <EmptyState
          title="Web DOM Replay Unavailable"
          description={`${reasonText} Reason code: ${mountStatus.reason}.`}
          action={<Badge tone="warning">Events: {mountStatus.eventCount}</Badge>}
        />
      </div>
    )
  }

  if (activeMountError !== null) {
    return (
      <div data-testid="web-replayer-fallback" className="p-4">
        <EmptyState
          title="Web DOM Replay Error"
          description={activeMountError}
        />
      </div>
    )
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <Badge tone="info">Web DOM (rrweb)</Badge>
          <Badge tone="success">Sandboxed (no scripts)</Badge>
        </div>
        <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
          {iframeSize.width} × {iframeSize.height} ·{' '}
          {Number.isFinite(scaleResult.scale) ? (scaleResult.scale * 100).toFixed(0) : '100'}%
        </span>
      </div>

      <div
        ref={stageRef}
        data-testid="web-replayer-stage"
        className="relative flex h-[520px] w-full items-center justify-center overflow-hidden rounded-xl"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1px solid var(--border-default)',
        }}
      >
        <div
          style={{
            width: `${scaleResult.scaledW > 0 ? scaleResult.scaledW : iframeSize.width}px`,
            height: `${scaleResult.scaledH > 0 ? scaleResult.scaledH : iframeSize.height}px`,
            overflow: 'hidden',
            position: 'relative',
          }}
        >
          <div
            ref={hostRef}
            data-testid="web-replayer-host"
            style={{
              width: `${iframeSize.width}px`,
              height: `${iframeSize.height}px`,
              transform: `scale(${scaleResult.scale})`,
              transformOrigin: 'top left',
            }}
          />
        </div>
      </div>
    </div>
  )
}
