import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { MaskReason, ReconstructedState, ResolvedSessionMeta } from '@ratata/replay-protocol'
import { Badge, EmptyState } from '../../components'
import {
  buildMobileCanvasDrawPlan,
  getMaskReasonMetadata,
  hitTestMobileCanvas,
  reconstructMobileFrameAt,
  renderDrawPlanTo2dContext,
} from '../../replay'
import type {
  CanvasRect,
  LoadedReplaySession,
  MaskOverlayDrawOp,
  MobileCanvasDrawPlan,
  MobileNodeHit,
  WireframeNodeDrawOp,
} from '../../replay'
import { adaptCanvas2DContext } from './canvas-adapter'

export interface MobileFrameInfo {
  readonly sessionMeta: ResolvedSessionMeta | null
  readonly currentRoute: string | null
  readonly lifecycleState: string
  readonly totalDroppedFrames: number
  readonly hasSecureWindow: boolean
  readonly keyboardVisible: boolean
}

export interface MobileCanvasStageProps {
  readonly sessionId: string
  readonly session: LoadedReplaySession
  readonly sessionTsMs: number
  readonly canvasWidth?: number
  readonly canvasHeight?: number
  readonly onFrameInfo?: (info: MobileFrameInfo) => void
}

interface TileCacheEntry {
  readonly url: string
  readonly image: HTMLImageElement
  loaded: boolean
}

interface HoveredMaskTooltipState {
  readonly mask: MaskOverlayDrawOp
  readonly x: number
  readonly y: number
}

interface SelectedNodeTarget {
  readonly winId: number
  readonly nodeId: number
}

interface ExplicitMaskBoxDp {
  readonly boundsDp: CanvasRect
  readonly reason: MaskReason
}

function isValidPositiveRect(rect: CanvasRect): boolean {
  return (
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.w) &&
    Number.isFinite(rect.h) &&
    rect.w > 0 &&
    rect.h > 0
  )
}

function rectsIntersect(a: CanvasRect, b: CanvasRect): boolean {
  return (
    isValidPositiveRect(a) &&
    isValidPositiveRect(b) &&
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  )
}

function rectContains(outer: CanvasRect, inner: CanvasRect): boolean {
  return (
    isValidPositiveRect(outer) &&
    isValidPositiveRect(inner) &&
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w &&
    inner.y + inner.h <= outer.y + outer.h
  )
}

export function redactDrawPlanForMaskBoxes(
  plan: MobileCanvasDrawPlan,
  maskRegions: ReconstructedState['maskRegions'],
): MobileCanvasDrawPlan {
  const scale = plan.transform.scale
  if (plan.windows.length === 0 || !Number.isFinite(scale) || scale <= 0) {
    return plan
  }
  let anyWindowChanged = false
  const nextWindows = plan.windows.map((win) => {
    if (win.nodes.length === 0) {
      return win
    }
    const rawBoxes = maskRegions[win.winId]
    if (rawBoxes === undefined || rawBoxes.length === 0) {
      return win
    }
    const explicitBoxes: ExplicitMaskBoxDp[] = []
    for (const box of rawBoxes) {
      if (
        !Number.isFinite(box.x) ||
        !Number.isFinite(box.y) ||
        !Number.isFinite(box.w) ||
        !Number.isFinite(box.h) ||
        box.w <= 0 ||
        box.h <= 0
      ) {
        continue
      }
      explicitBoxes.push({
        boundsDp: {
          x: box.x,
          y: box.y,
          w: box.w,
          h: box.h,
        },
        reason: box.reason,
      })
    }
    if (explicitBoxes.length === 0) {
      return win
    }
    let anyNodeChanged = false
    const nextNodes = win.nodes.map((node) => {
      if (node.masked && node.text === undefined && node.maskReason !== undefined) {
        return node
      }
      const isTextlessLayoutContainer =
        (node.kind === 'container' || node.kind === 'scroll') && node.text === undefined
      const coveringBox = explicitBoxes.find((box) =>
        isTextlessLayoutContainer
          ? rectContains(box.boundsDp, node.boundsDp)
          : rectsIntersect(node.boundsDp, box.boundsDp),
      )
      if (coveringBox === undefined) {
        return node
      }
      anyNodeChanged = true
      const redactedNode: WireframeNodeDrawOp = {
        winId: node.winId,
        nodeId: node.nodeId,
        parentId: node.parentId,
        kind: node.kind,
        boundsDp: node.boundsDp,
        boundsPx: node.boundsPx,
        ...(node.bgCss !== undefined ? { bgCss: node.bgCss } : {}),
        ...(node.fgCss !== undefined ? { fgCss: node.fgCss } : {}),
        ...(node.borderCss !== undefined ? { borderCss: node.borderCss } : {}),
        borderWidthPx: node.borderWidthPx,
        radiusPx: node.radiusPx,
        opacity: node.opacity,
        masked: true,
        maskReason: node.maskReason ?? coveringBox.reason,
        clickable: node.clickable,
        focused: node.focused,
        checked: node.checked,
        disabled: node.disabled,
        selected: node.selected,
        ...(node.testId !== undefined ? { testId: node.testId } : {}),
        ...(node.scrollThumb !== undefined ? { scrollThumb: node.scrollThumb } : {}),
      }
      return redactedNode
    })
    if (!anyNodeChanged) {
      return win
    }
    anyWindowChanged = true
    return {
      ...win,
      nodes: nextNodes,
    }
  })
  if (!anyWindowChanged) {
    return plan
  }
  return {
    ...plan,
    windows: nextWindows,
  }
}

function clientToCanvasCoords(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { readonly x: number; readonly y: number } {
  const rect = canvas.getBoundingClientRect()
  const scaleX = rect.width > 0 ? canvas.width / rect.width : 1
  const scaleY = rect.height > 0 ? canvas.height / rect.height : 1
  return {
    x: (clientX - rect.left) * scaleX,
    y: (clientY - rect.top) * scaleY,
  }
}

export function MobileCanvasStage({
  sessionId,
  session,
  sessionTsMs,
  canvasWidth = 420,
  canvasHeight = 640,
  onFrameInfo,
}: MobileCanvasStageProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const prevStateRef = useRef<{ readonly session: LoadedReplaySession; readonly state: ReconstructedState } | null>(null)
  const tileCacheRef = useRef<Map<Uint8Array, TileCacheEntry>>(new Map())

  const [tileLoadVersion, setTileLoadVersion] = useState(0)
  const [selectedNodeTarget, setSelectedNodeTarget] = useState<SelectedNodeTarget | null>(null)
  const [hoveredMask, setHoveredMask] = useState<HoveredMaskTooltipState | null>(null)
  const [pinnedMask, setPinnedMask] = useState<MaskOverlayDrawOp | null>(null)

  // Reset inspector state and revoke ALL cached tile object URLs on unmount or session switch
  useEffect(() => {
    setSelectedNodeTarget(null)
    setHoveredMask(null)
    setPinnedMask(null)
    prevStateRef.current = null

    const cache = tileCacheRef.current
    return () => {
      for (const entry of cache.values()) {
        entry.image.onload = null
        entry.image.onerror = null
        URL.revokeObjectURL(entry.url)
      }
      cache.clear()
    }
  }, [sessionId, session])

  // Reconstruct frame at current timestamp (forward-only incremental cache; resets on backward seek)
  const reconstructedState = useMemo(() => {
    const prev = prevStateRef.current
    const canReuse =
      prev !== null && prev.session === session && sessionTsMs >= prev.state.tsMs
    const nextState = reconstructMobileFrameAt(
      session,
      sessionTsMs,
      canReuse ? prev.state : undefined,
    )
    if (nextState !== null) {
      prevStateRef.current = { session, state: nextState }
    } else {
      prevStateRef.current = null
    }
    return nextState
  }, [session, sessionTsMs])

  // Emit mobile frame metadata up to player header
  useEffect(() => {
    if (onFrameInfo === undefined || reconstructedState === null) {
      return
    }
    onFrameInfo({
      sessionMeta: reconstructedState.sessionMeta,
      currentRoute: reconstructedState.currentRoute,
      lifecycleState: reconstructedState.lifecycleState,
      totalDroppedFrames: reconstructedState.totalDroppedFrames,
      hasSecureWindow: reconstructedState.windows.some((w) => w.isSecure),
      keyboardVisible: reconstructedState.viewport.kbVisible,
    })
  }, [onFrameInfo, reconstructedState])

  // Clear transient mask tooltip / pin whenever playback seeks to a new reconstructed frame
  useEffect(() => {
    setHoveredMask(null)
    setPinnedMask(null)
  }, [reconstructedState])

  const hoveredMaskIndex = hoveredMask?.mask.index

  const redactedDrawPlan = useMemo(() => {
    if (reconstructedState === null) {
      return null
    }
    const rawPlan = buildMobileCanvasDrawPlan(reconstructedState, canvasWidth, canvasHeight, {
      ...(selectedNodeTarget !== null ? { selectedNodeId: selectedNodeTarget.nodeId } : {}),
      ...(hoveredMaskIndex !== undefined ? { hoveredMaskIndex } : {}),
    })
    return redactDrawPlanForMaskBoxes(rawPlan, reconstructedState.maskRegions)
  }, [reconstructedState, canvasWidth, canvasHeight, selectedNodeTarget, hoveredMaskIndex])

  // Derive selected node live from the active redacted frame (auto-reconciles on seeks / FLAG_SECURE)
  const selectedNode = useMemo<MobileNodeHit | null>(() => {
    if (redactedDrawPlan === null || selectedNodeTarget === null) {
      return null
    }
    for (let wIdx = redactedDrawPlan.windows.length - 1; wIdx >= 0; wIdx--) {
      const win = redactedDrawPlan.windows[wIdx]!
      if (win.winId !== selectedNodeTarget.winId) {
        continue
      }
      if (win.isSecure) {
        return null
      }
      const node = win.nodes.find((n) => n.nodeId === selectedNodeTarget.nodeId)
      if (node === undefined) {
        return null
      }
      return {
        winId: node.winId,
        nodeId: node.nodeId,
        parentId: node.parentId,
        kind: node.kind,
        boundsDp: node.boundsDp,
        boundsPx: node.boundsPx,
        ...(node.testId !== undefined ? { testId: node.testId } : {}),
        masked: node.masked,
        ...(node.maskReason !== undefined ? { maskReason: node.maskReason } : {}),
        clickable: node.clickable,
        focused: node.focused,
        checked: node.checked,
        disabled: node.disabled,
        ...(!node.masked && node.text !== undefined ? { text: node.text.value } : {}),
      }
    }
    return null
  }, [redactedDrawPlan, selectedNodeTarget])

  // Decode pre-redacted dirty tile blobs keyed by immutable tile.data payload reference
  useEffect(() => {
    if (redactedDrawPlan === null) {
      return
    }
    const cache = tileCacheRef.current
    for (const win of redactedDrawPlan.windows) {
      for (const tile of win.tiles) {
        if (cache.has(tile.data)) {
          continue
        }
        const mime = tile.fmt === 'webp' ? 'image/webp' : 'image/png'
        const bytesCopy = new Uint8Array(tile.data)
        const blob = new Blob([bytesCopy], { type: mime })
        const url = URL.createObjectURL(blob)
        const img = new Image()
        const entry: TileCacheEntry = { url, image: img, loaded: false }
        cache.set(tile.data, entry)
        img.onload = () => {
          entry.loaded = true
          setTileLoadVersion((v) => v + 1)
        }
        img.onerror = () => {
          // Retain entry so URL.revokeObjectURL still runs on cleanup
        }
        img.src = url
      }
    }
  }, [redactedDrawPlan])

  // Render redactedDrawPlan to the 2D canvas context using the strict-TS adapter
  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null || redactedDrawPlan === null) {
      return
    }
    const ctx = canvas.getContext('2d')
    if (ctx === null) {
      return
    }
    const tileImages = new Map<string, HTMLImageElement>()
    const cache = tileCacheRef.current
    for (const win of redactedDrawPlan.windows) {
      for (const tile of win.tiles) {
        const entry = cache.get(tile.data)
        if (entry !== undefined && entry.loaded) {
          tileImages.set(tile.tileKey, entry.image)
        }
      }
    }
    renderDrawPlanTo2dContext(adaptCanvas2DContext(ctx), redactedDrawPlan, tileImages)
  }, [redactedDrawPlan, tileLoadVersion])

  const handleCanvasMouseMove = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (canvas === null || redactedDrawPlan === null) {
      return
    }
    const { x, y } = clientToCanvasCoords(canvas, event.clientX, event.clientY)
    const hit = hitTestMobileCanvas(redactedDrawPlan, x, y)
    if (hit.mask !== null) {
      setHoveredMask({ mask: hit.mask, x, y })
    } else if (hoveredMask !== null) {
      setHoveredMask(null)
    }
  }

  const handleCanvasMouseLeave = () => {
    if (hoveredMask !== null) {
      setHoveredMask(null)
    }
  }

  const handleCanvasClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (canvas === null || redactedDrawPlan === null) {
      return
    }
    const { x, y } = clientToCanvasCoords(canvas, event.clientX, event.clientY)
    const hit = hitTestMobileCanvas(redactedDrawPlan, x, y)
    setPinnedMask(hit.mask)
    if (hit.node !== null) {
      setSelectedNodeTarget({ winId: hit.node.winId, nodeId: hit.node.nodeId })
    } else {
      setSelectedNodeTarget(null)
    }
  }

  if (reconstructedState === null || redactedDrawPlan === null) {
    return (
      <EmptyState
        title="No mobile wireframe frames decoded"
        description="This session stream does not contain any valid RTRP mobile keyframes."
      />
    )
  }

  const hasSecureWindow = redactedDrawPlan.windows.some((win) => win.isSecure)
  const hoveredMaskMeta =
    hoveredMask !== null ? getMaskReasonMetadata(hoveredMask.mask.reason) : null
  const pinnedMaskMeta =
    pinnedMask !== null ? getMaskReasonMetadata(pinnedMask.reason) : null
  const selectedNodeMaskMeta =
    selectedNode !== null && selectedNode.masked
      ? getMaskReasonMetadata(selectedNode.maskReason)
      : null
  const isInspectorTextRedacted =
    selectedNode !== null && (selectedNode.masked || pinnedMask !== null)

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <div className="space-y-2 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="accent">Mobile Canvas (RTRP v1)</Badge>
            <Badge tone="neutral">
              {reconstructedState.viewport.wDp} × {reconstructedState.viewport.hDp} dp (
              {reconstructedState.viewport.orientation})
            </Badge>
            {hasSecureWindow ? <Badge tone="danger">FLAG_SECURE Shield</Badge> : null}
            {reconstructedState.viewport.kbVisible ? (
              <Badge tone="info">Keyboard Open</Badge>
            ) : null}
            {reconstructedState.activeTouches.length > 0 ? (
              <Badge tone="warning">
                {reconstructedState.activeTouches.length} Touch
                {reconstructedState.activeTouches.length === 1 ? '' : 'es'}
              </Badge>
            ) : null}
          </div>
          <span className="font-mono tabular-nums" style={{ color: 'var(--text-muted)' }}>
            {redactedDrawPlan.windows.length} win · {redactedDrawPlan.masks.length} mask
            {redactedDrawPlan.masks.length === 1 ? '' : 's'}
          </span>
        </div>

        <div
          className="relative flex items-center justify-center overflow-auto rounded-xl p-3"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border-default)',
          }}
        >
          <canvas
            ref={canvasRef}
            width={canvasWidth}
            height={canvasHeight}
            aria-label="Mobile session replay canvas"
            data-testid="mobile-replay-canvas"
            onMouseMove={handleCanvasMouseMove}
            onMouseLeave={handleCanvasMouseLeave}
            onClick={handleCanvasClick}
            className="max-w-full cursor-crosshair rounded-lg"
            style={{
              backgroundColor: '#020617',
              border: '1px solid var(--border-strong)',
            }}
          />

          {hoveredMask !== null && hoveredMaskMeta !== null ? (
            <div
              role="tooltip"
              data-testid="mask-reason-tooltip"
              className="pointer-events-none absolute z-20 max-w-xs rounded-lg px-3 py-2 text-xs shadow-lg"
              style={{
                left: `${Math.min(Math.max(12, hoveredMask.x + 12), canvasWidth - 180)}px`,
                top: `${Math.min(Math.max(12, hoveredMask.y + 12), canvasHeight - 80)}px`,
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--danger-border)',
                color: 'var(--text-primary)',
              }}
            >
              <div className="font-semibold" style={{ color: 'var(--danger-fg)' }}>
                {hoveredMaskMeta.label}
              </div>
              <div className="mt-0.5 leading-snug" style={{ color: 'var(--text-secondary)' }}>
                {hoveredMaskMeta.tooltip}
              </div>
            </div>
          ) : null}
        </div>
      </div>

      <div className="space-y-3 lg:col-span-5" data-testid="mobile-element-inspector">
        <div
          className="rounded-xl p-4"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-wide uppercase" style={{ color: 'var(--text-secondary)' }}>
              Element & Privacy Inspector
            </h3>
            {selectedNode !== null || pinnedMask !== null ? (
              <button
                type="button"
                className="text-xs underline"
                style={{ color: 'var(--text-muted)' }}
                onClick={() => {
                  setSelectedNodeTarget(null)
                  setPinnedMask(null)
                }}
              >
                Clear
              </button>
            ) : null}
          </div>

          {pinnedMask !== null && pinnedMaskMeta !== null ? (
            <div
              data-testid="pinned-mask-explanation"
              className="mt-3 rounded-lg p-3 text-xs"
              style={{
                backgroundColor: 'var(--danger-soft)',
                border: '1px solid var(--danger-border)',
                color: 'var(--danger-fg)',
              }}
            >
              <div className="font-semibold">Privacy Mask: {pinnedMaskMeta.label}</div>
              <p className="mt-1 opacity-90">{pinnedMaskMeta.tooltip}</p>
              <div className="mt-1.5 font-mono text-[11px] opacity-80">
                Reason: {pinnedMask.reason} · Window #{pinnedMask.winId}
              </div>
            </div>
          ) : null}

          {selectedNode === null ? (
            <p className="mt-3 text-xs" style={{ color: 'var(--text-muted)' }}>
              Hover over hatched red boxes to view on-device privacy mask reasons, or click any
              wireframe element on the canvas to inspect its properties.
            </p>
          ) : (
            <div className="mt-3 space-y-3 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge tone="accent">Node #{selectedNode.nodeId}</Badge>
                <Badge tone="neutral">{selectedNode.kind}</Badge>
                {selectedNode.masked ? (
                  <Badge tone="danger">Masked</Badge>
                ) : (
                  <Badge tone="success">Unmasked</Badge>
                )}
              </div>

              <dl className="grid grid-cols-2 gap-2">
                <div>
                  <dt style={{ color: 'var(--text-muted)' }}>Window / Parent</dt>
                  <dd className="font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    win #{selectedNode.winId} / parent #{selectedNode.parentId}
                  </dd>
                </div>
                <div>
                  <dt style={{ color: 'var(--text-muted)' }}>Bounds (dp)</dt>
                  <dd className="font-mono tabular-nums" style={{ color: 'var(--text-primary)' }}>
                    ({selectedNode.boundsDp.x}, {selectedNode.boundsDp.y}){' '}
                    {selectedNode.boundsDp.w} × {selectedNode.boundsDp.h}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt style={{ color: 'var(--text-muted)' }}>Test ID</dt>
                  <dd className="font-mono" style={{ color: 'var(--text-primary)' }}>
                    {selectedNode.testId ?? '—'}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt style={{ color: 'var(--text-muted)' }}>Text Content</dt>
                  <dd
                    data-testid="inspector-node-text"
                    className="mt-0.5 rounded px-2 py-1 font-mono"
                    style={{
                      backgroundColor: 'var(--bg-input)',
                      border: '1px solid var(--border-subtle)',
                      color: isInspectorTextRedacted ? 'var(--danger-fg)' : 'var(--text-primary)',
                    }}
                  >
                    {isInspectorTextRedacted
                      ? 'Redacted on device'
                      : selectedNode.text !== undefined && selectedNode.text.length > 0
                        ? selectedNode.text
                        : '—'}
                  </dd>
                </div>
              </dl>

              {selectedNodeMaskMeta !== null ? (
                <div
                  className="rounded-lg p-2.5"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-default)',
                  }}
                >
                  <div className="font-semibold" style={{ color: 'var(--danger-fg)' }}>
                    Mask Reason: {selectedNodeMaskMeta.label}
                  </div>
                  <p className="mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    {selectedNodeMaskMeta.tooltip}
                  </p>
                </div>
              ) : null}

              <div className="flex flex-wrap gap-1.5">
                <Badge tone={selectedNode.clickable ? 'info' : 'neutral'}>
                  clickable: {selectedNode.clickable ? 'yes' : 'no'}
                </Badge>
                <Badge tone={selectedNode.focused ? 'accent' : 'neutral'}>
                  focused: {selectedNode.focused ? 'yes' : 'no'}
                </Badge>
                <Badge tone={selectedNode.checked ? 'success' : 'neutral'}>
                  checked: {selectedNode.checked ? 'yes' : 'no'}
                </Badge>
                <Badge tone={selectedNode.disabled ? 'warning' : 'neutral'}>
                  disabled: {selectedNode.disabled ? 'yes' : 'no'}
                </Badge>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
