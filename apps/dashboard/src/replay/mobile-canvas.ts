import { DEFAULT_TOUCH_TRAIL_WINDOW_MS } from '@ratata/replay-protocol'
import type {
  KnownMaskReason,
  MaskReason,
  NodeKind,
  ReconstructedState,
  ResolvedWireframeNode,
  SwipeDirection,
  TileFormat,
  TouchPhase,
  ViewportState,
} from '@ratata/replay-protocol'
import { rgbaU32ToCss } from '../lib/formatters.js'

export interface MaskReasonMetadata {
  readonly label: string
  readonly tooltip: string
}

export const MASK_REASON_METADATA: Readonly<Record<KnownMaskReason, MaskReasonMetadata>> = {
  password_input: {
    label: 'Password Input',
    tooltip: 'Masked automatically on-device because the field is a password input.',
  },
  sensitive_input: {
    label: 'Sensitive Input',
    tooltip: 'Masked automatically on-device for sensitive input (email, phone, payment, OTP).',
  },
  text_input_default: {
    label: 'Text Input',
    tooltip: 'Masked by default privacy policy for all text input fields.',
  },
  explicit_mask: {
    label: 'Explicit Mask',
    tooltip: 'Explicitly masked by application privacy component or view tag.',
  },
  flag_secure: {
    label: 'FLAG_SECURE Window',
    tooltip: 'Entire window redacted because OS FLAG_SECURE / screen-capture protection is active.',
  },
  web_view_or_media: {
    label: 'WebView / Media',
    tooltip: 'Masked because embedded WebView or protected media surface content is opaque.',
  },
  all_text_policy: {
    label: 'All-Text Policy',
    tooltip: 'Masked by strict session policy redacting all visible text.',
  },
  all_images_policy: {
    label: 'All-Images Policy',
    tooltip: 'Masked by strict session policy redacting all images.',
  },
  pii_scrubber: {
    label: 'PII Scrubber',
    tooltip: 'Masked on-device by the PII pattern scrubber.',
  },
  fail_closed_error: {
    label: 'Fail-Closed Guard',
    tooltip: 'Redacted fail-closed after an on-device capture or privacy inspection error.',
  },
  unspecified: {
    label: 'Privacy Mask',
    tooltip: 'Masked on-device by Ratata privacy redaction.',
  },
}

export function getMaskReasonMetadata(reason: MaskReason | undefined): MaskReasonMetadata {
  if (
    reason !== undefined &&
    Object.prototype.hasOwnProperty.call(MASK_REASON_METADATA, reason)
  ) {
    return MASK_REASON_METADATA[reason as KnownMaskReason]
  }
  return {
    label: reason ?? 'Privacy Mask',
    tooltip:
      reason !== undefined
        ? `Masked on-device with protocol reason '${reason}'.`
        : MASK_REASON_METADATA.unspecified.tooltip,
  }
}

export interface CanvasRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface ViewportTransform {
  readonly scale: number
  readonly offsetX: number
  readonly offsetY: number
  readonly viewportW: number
  readonly viewportH: number
  readonly drawW: number
  readonly drawH: number
}

export function fitViewportToCanvas(
  viewport: ViewportState,
  canvasWidth: number,
  canvasHeight: number,
  paddingPx = 12,
): ViewportTransform {
  const safePad = Number.isFinite(paddingPx) ? Math.max(0, paddingPx) : 0
  const availW = canvasWidth - 2 * safePad
  const availH = canvasHeight - 2 * safePad
  const scale = Math.min(availW / viewport.wDp, availH / viewport.hDp)
  if (
    !Number.isFinite(canvasWidth) ||
    !Number.isFinite(canvasHeight) ||
    !Number.isFinite(viewport.wDp) ||
    !Number.isFinite(viewport.hDp) ||
    viewport.wDp <= 0 ||
    viewport.hDp <= 0 ||
    !Number.isFinite(scale) ||
    scale <= 0
  ) {
    return {
      scale: 0,
      offsetX: 0,
      offsetY: 0,
      viewportW: 0,
      viewportH: 0,
      drawW: 0,
      drawH: 0,
    }
  }
  const drawW = viewport.wDp * scale
  const drawH = viewport.hDp * scale
  const offsetX = (canvasWidth - drawW) / 2
  const offsetY = (canvasHeight - drawH) / 2
  return {
    scale,
    offsetX,
    offsetY,
    viewportW: viewport.wDp,
    viewportH: viewport.hDp,
    drawW,
    drawH,
  }
}

export type TextAlignMode = 'start' | 'center' | 'end' | 'justify'

export interface DecodedTextStyle {
  readonly align: TextAlignMode
  readonly bold: boolean
  readonly italic: boolean
  readonly underline: boolean
  readonly strikethrough: boolean
}

const ALIGN_MODES: readonly TextAlignMode[] = ['start', 'center', 'end', 'justify']

export function decodeTextStyleFlags(style: number): DecodedTextStyle {
  const bits = Number.isFinite(style) ? style >>> 0 : 0
  return {
    align: ALIGN_MODES[bits & 0x03]!,
    bold: (bits & 0x04) !== 0,
    italic: (bits & 0x08) !== 0,
    underline: (bits & 0x10) !== 0,
    strikethrough: (bits & 0x20) !== 0,
  }
}

export interface NodeTextDrawOp {
  readonly value: string
  readonly fontSizePx: number
  readonly style: DecodedTextStyle
  readonly colorCss: string
}

export interface WireframeNodeDrawOp {
  readonly winId: number
  readonly nodeId: number
  readonly parentId: number
  readonly kind: NodeKind
  readonly boundsDp: CanvasRect
  readonly boundsPx: CanvasRect
  readonly bgCss?: string
  readonly fgCss?: string
  readonly borderCss?: string
  readonly borderWidthPx: number
  readonly radiusPx: number
  readonly opacity: number
  readonly masked: boolean
  readonly maskReason?: MaskReason
  readonly clickable: boolean
  readonly focused: boolean
  readonly checked: boolean
  readonly disabled: boolean
  readonly selected: boolean
  readonly testId?: string
  readonly text?: NodeTextDrawOp
  readonly scrollThumb?: CanvasRect
}

export interface DirtyTileDrawOp {
  readonly winId: number
  readonly tileKey: string
  readonly fmt: TileFormat
  readonly boundsPx: CanvasRect
  readonly data: Uint8Array
}

export interface WindowDrawOp {
  readonly winId: number
  readonly isDialog: boolean
  readonly isSecure: boolean
  readonly isFocused: boolean
  readonly hasDimBackdrop: boolean
  readonly backdropDimAlpha: number
  readonly boundsPx: CanvasRect
  readonly tiles: readonly DirtyTileDrawOp[]
  readonly nodes: readonly WireframeNodeDrawOp[]
  readonly masks: readonly MaskOverlayDrawOp[]
}

export interface MaskOverlayDrawOp {
  readonly index: number
  readonly winId: number
  readonly reason: MaskReason
  readonly label: string
  readonly tooltip: string
  readonly boundsPx: CanvasRect
  readonly hovered: boolean
}

export interface TouchSwipeDrawOp {
  readonly endX: number
  readonly endY: number
  readonly direction: SwipeDirection
}

export interface TouchDrawOp {
  readonly pointerId: number
  readonly phase: TouchPhase
  readonly x: number
  readonly y: number
  readonly baseRadiusPx: number
  readonly rippleRadiusPx: number
  readonly opacity: number
  readonly isLongPress: boolean
  readonly swipe?: TouchSwipeDrawOp
}

export interface KeyboardOverlayDrawOp {
  readonly boundsPx: CanvasRect
  readonly rows: number
}

export interface MobileCanvasDrawPlan {
  readonly canvasWidth: number
  readonly canvasHeight: number
  readonly transform: ViewportTransform
  readonly viewportRectPx: CanvasRect
  readonly windows: readonly WindowDrawOp[]
  readonly masks: readonly MaskOverlayDrawOp[]
  readonly touches: readonly TouchDrawOp[]
  readonly keyboard: KeyboardOverlayDrawOp | null
}

export interface MobileCanvasPlanOptions {
  readonly selectedNodeId?: number
  readonly hoveredMaskIndex?: number
  readonly paddingPx?: number
  readonly touchWindowMs?: number
}

export interface MobileNodeHit {
  readonly winId: number
  readonly nodeId: number
  readonly parentId: number
  readonly kind: NodeKind
  readonly boundsDp: CanvasRect
  readonly boundsPx: CanvasRect
  readonly testId?: string
  readonly masked: boolean
  readonly maskReason?: MaskReason
  readonly clickable: boolean
  readonly focused: boolean
  readonly checked: boolean
  readonly disabled: boolean
  readonly text?: string
}

export interface MobileCanvasHitResult {
  readonly mask: MaskOverlayDrawOp | null
  readonly node: MobileNodeHit | null
}

function projectRect(
  transform: ViewportTransform,
  xDp: number,
  yDp: number,
  wDp: number,
  hDp: number,
): CanvasRect {
  return {
    x: transform.offsetX + xDp * transform.scale,
    y: transform.offsetY + yDp * transform.scale,
    w: Math.max(0, wDp * transform.scale),
    h: Math.max(0, hDp * transform.scale),
  }
}

interface EffectiveMaskInfo {
  readonly masked: boolean
  readonly maskReason?: MaskReason
}

const UNMASKED_INFO: EffectiveMaskInfo = { masked: false }

function resolveEffectiveMask(
  node: ResolvedWireframeNode,
  nodeById: ReadonlyMap<number, ResolvedWireframeNode>,
  cache: Map<number, EffectiveMaskInfo>,
  trail: ResolvedWireframeNode[],
  trailIndex: Map<number, number>,
): EffectiveMaskInfo {
  let cur: ResolvedWireframeNode | undefined = node
  let base: EffectiveMaskInfo = UNMASKED_INFO
  let cycleStart = -1

  while (cur !== undefined) {
    const cached = cache.get(cur.nodeId)
    if (cached !== undefined) {
      base = cached
      break
    }
    const seenAt = trailIndex.get(cur.nodeId)
    if (seenAt !== undefined) {
      cycleStart = seenAt
      break
    }
    trailIndex.set(cur.nodeId, trail.length)
    trail.push(cur)
    cur = cur.parentId === 0 ? undefined : nodeById.get(cur.parentId)
  }

  let foldEnd = trail.length - 1
  if (cycleStart >= 0) {
    let cycleMasked = false
    let nearestReason: MaskReason | undefined
    for (let i = trail.length - 1; i >= cycleStart; i--) {
      const member = trail[i]!
      if (member.masked) {
        cycleMasked = true
        if (member.maskReason !== undefined) {
          nearestReason = member.maskReason
        }
      }
    }
    for (let i = trail.length - 1; i >= cycleStart; i--) {
      const member = trail[i]!
      if (member.masked && member.maskReason !== undefined) {
        nearestReason = member.maskReason
      }
      cache.set(
        member.nodeId,
        cycleMasked ? { masked: true, maskReason: nearestReason } : UNMASKED_INFO,
      )
    }
    base = cache.get(trail[cycleStart]!.nodeId)!
    foldEnd = cycleStart - 1
  }

  for (let i = foldEnd; i >= 0; i--) {
    const member = trail[i]!
    const eff: EffectiveMaskInfo = member.masked
      ? { masked: true, maskReason: member.maskReason ?? base.maskReason }
      : base
    cache.set(member.nodeId, eff)
    base = eff
  }

  trail.length = 0
  return base
}

export function buildMobileCanvasDrawPlan(
  state: ReconstructedState,
  canvasWidth: number,
  canvasHeight: number,
  options?: MobileCanvasPlanOptions,
): MobileCanvasDrawPlan {
  const safeCanvasW = Number.isFinite(canvasWidth) ? Math.max(0, canvasWidth) : 0
  const safeCanvasH = Number.isFinite(canvasHeight) ? Math.max(0, canvasHeight) : 0
  const transform = fitViewportToCanvas(
    state.viewport,
    canvasWidth,
    canvasHeight,
    options?.paddingPx,
  )
  const viewportRectPx: CanvasRect = {
    x: transform.offsetX,
    y: transform.offsetY,
    w: transform.drawW,
    h: transform.drawH,
  }

  if (transform.scale <= 0) {
    return {
      canvasWidth: safeCanvasW,
      canvasHeight: safeCanvasH,
      transform,
      viewportRectPx,
      windows: [],
      masks: [],
      touches: [],
      keyboard: null,
    }
  }

  const masks: MaskOverlayDrawOp[] = []
  const windows: WindowDrawOp[] = []

  const addMask = (
    target: MaskOverlayDrawOp[],
    winId: number,
    reason: MaskReason,
    boundsPx: CanvasRect,
  ): void => {
    const index = masks.length
    const meta = getMaskReasonMetadata(reason)
    const op: MaskOverlayDrawOp = {
      index,
      winId,
      reason,
      label: meta.label,
      tooltip: meta.tooltip,
      boundsPx,
      hovered: options?.hoveredMaskIndex === index,
    }
    target.push(op)
    masks.push(op)
  }

  for (const win of state.windows) {
    const winBoundsPx = projectRect(transform, win.x, win.y, win.w, win.h)
    const backdropDimAlpha = win.hasDimBackdrop
      ? Math.min(1, Math.max(0, win.dimAlpha) / 255)
      : 0
    const winMasks: MaskOverlayDrawOp[] = []

    if (win.isSecure) {
      addMask(winMasks, win.winId, 'flag_secure', winBoundsPx)
      windows.push({
        winId: win.winId,
        isDialog: win.isDialog,
        isSecure: true,
        isFocused: win.isFocused,
        hasDimBackdrop: win.hasDimBackdrop,
        backdropDimAlpha,
        boundsPx: winBoundsPx,
        tiles: [],
        nodes: [],
        masks: winMasks,
      })
      continue
    }

    const winTiles = state.dirtyTiles[win.winId] ?? []
    const tiles: DirtyTileDrawOp[] = winTiles.map((tile, idx) => ({
      winId: win.winId,
      tileKey: `${win.winId}:${idx}:${tile.fmt}:${tile.x},${tile.y},${tile.w}x${tile.h}`,
      fmt: tile.fmt,
      boundsPx: projectRect(transform, win.x + tile.x, win.y + tile.y, tile.w, tile.h),
      data: tile.data,
    }))

    const nodeById = new Map<number, ResolvedWireframeNode>()
    for (const n of win.nodes) {
      nodeById.set(n.nodeId, n)
    }
    const effectiveMaskCache = new Map<number, EffectiveMaskInfo>()
    const maskTrail: ResolvedWireframeNode[] = []
    const maskTrailIndex = new Map<number, number>()

    const nodes: WireframeNodeDrawOp[] = []
    for (const node of win.nodes) {
      if (!node.visible || node.clipped) {
        continue
      }
      const effectiveMask = resolveEffectiveMask(
        node,
        nodeById,
        effectiveMaskCache,
        maskTrail,
        maskTrailIndex,
      )
      const boundsDp: CanvasRect = { x: node.x, y: node.y, w: node.w, h: node.h }
      const boundsPx = projectRect(transform, win.x + node.x, win.y + node.y, node.w, node.h)
      const bgCss = node.bgRgba !== undefined ? rgbaU32ToCss(node.bgRgba) : undefined
      const fgCss = node.fgRgba !== undefined ? rgbaU32ToCss(node.fgRgba) : undefined
      const borderCss = node.border !== undefined ? rgbaU32ToCss(node.border.rgba) : undefined
      const borderWidthPx =
        node.border !== undefined ? Math.max(1, node.border.width_dp * transform.scale) : 0
      const radiusPx = node.radiusDp !== undefined ? Math.max(0, node.radiusDp * transform.scale) : 0
      const opacity =
        node.opacity !== undefined ? Math.min(1, Math.max(0, node.opacity / 255)) : 1
      const selected =
        options?.selectedNodeId !== undefined && options.selectedNodeId === node.nodeId

      let scrollThumb: CanvasRect | undefined
      const scrollViewportH = node.scrollViewportH ?? 0
      const scrollContentH = node.scrollContentH ?? 0
      if (scrollViewportH > 0 && scrollContentH > scrollViewportH && boundsPx.h > 0) {
        const ratio = scrollViewportH / scrollContentH
        const maxScroll = scrollContentH - scrollViewportH
        const scrollY = Math.max(0, node.scroll?.y ?? 0)
        const progress = Math.min(1, scrollY / maxScroll)
        const thumbH = Math.min(boundsPx.h, Math.max(6, boundsPx.h * ratio))
        const thumbY = boundsPx.y + progress * (boundsPx.h - thumbH)
        scrollThumb = {
          x: boundsPx.x + Math.max(0, boundsPx.w - 4),
          y: thumbY,
          w: Math.min(3, boundsPx.w),
          h: thumbH,
        }
      }

      const text: NodeTextDrawOp | undefined =
        !effectiveMask.masked && node.text !== undefined
          ? {
              value: node.text.value,
              fontSizePx: Math.max(8, node.text.fontSp * transform.scale),
              style: decodeTextStyleFlags(node.text.style),
              colorCss: fgCss ?? 'rgba(15, 23, 42, 1)',
            }
          : undefined

      const drawOp: {
        winId: number
        nodeId: number
        parentId: number
        kind: NodeKind
        boundsDp: CanvasRect
        boundsPx: CanvasRect
        bgCss?: string
        fgCss?: string
        borderCss?: string
        borderWidthPx: number
        radiusPx: number
        opacity: number
        masked: boolean
        maskReason?: MaskReason
        clickable: boolean
        focused: boolean
        checked: boolean
        disabled: boolean
        selected: boolean
        testId?: string
        text?: NodeTextDrawOp
        scrollThumb?: CanvasRect
      } = {
        winId: win.winId,
        nodeId: node.nodeId,
        parentId: node.parentId,
        kind: node.kind,
        boundsDp,
        boundsPx,
        borderWidthPx,
        radiusPx,
        opacity,
        masked: effectiveMask.masked,
        clickable: node.clickable,
        focused: node.focused,
        checked: node.checked,
        disabled: node.disabled,
        selected,
      }
      if (bgCss !== undefined) drawOp.bgCss = bgCss
      if (fgCss !== undefined) drawOp.fgCss = fgCss
      if (borderCss !== undefined) drawOp.borderCss = borderCss
      if (effectiveMask.maskReason !== undefined) drawOp.maskReason = effectiveMask.maskReason
      if (node.testId !== undefined) drawOp.testId = node.testId
      if (text !== undefined) drawOp.text = text
      if (scrollThumb !== undefined) drawOp.scrollThumb = scrollThumb
      nodes.push(drawOp)

      if (effectiveMask.masked) {
        addMask(winMasks, win.winId, effectiveMask.maskReason ?? 'unspecified', boundsPx)
      }
    }

    const explicitBoxes = state.maskRegions[win.winId] ?? []
    for (const box of explicitBoxes) {
      addMask(
        winMasks,
        win.winId,
        box.reason,
        projectRect(transform, win.x + box.x, win.y + box.y, box.w, box.h),
      )
    }

    windows.push({
      winId: win.winId,
      isDialog: win.isDialog,
      isSecure: false,
      isFocused: win.isFocused,
      hasDimBackdrop: win.hasDimBackdrop,
      backdropDimAlpha,
      boundsPx: winBoundsPx,
      tiles,
      nodes,
      masks: winMasks,
    })
  }

  const rawTouchWindow = options?.touchWindowMs ?? 0
  const touchWindowMs =
    Number.isFinite(rawTouchWindow) && rawTouchWindow > 0
      ? rawTouchWindow
      : DEFAULT_TOUCH_TRAIL_WINDOW_MS

  const touches: TouchDrawOp[] = []
  for (const touch of state.activeTouches) {
    if (!Number.isFinite(touch.xDp) || !Number.isFinite(touch.yDp)) {
      continue
    }
    const safeAge = Number.isFinite(touch.ageMs) ? touch.ageMs : 0
    const clampedAge = Math.min(touchWindowMs, Math.max(0, safeAge))
    const progress = clampedAge / touchWindowMs
    const safeOpacity = Number.isFinite(touch.opacity) ? touch.opacity : 0
    const opacity = Math.min(1, Math.max(0, safeOpacity))
    const x = transform.offsetX + touch.xDp * transform.scale
    const y = transform.offsetY + touch.yDp * transform.scale
    const baseRadiusPx = Math.max(6, 10 * transform.scale)
    const rippleRadiusPx = baseRadiusPx + progress * Math.max(12, 22 * transform.scale)
    const swipe: TouchSwipeDrawOp | undefined =
      touch.swipe !== undefined &&
      Number.isFinite(touch.swipe.end_x_dp) &&
      Number.isFinite(touch.swipe.end_y_dp)
        ? {
            endX: transform.offsetX + touch.swipe.end_x_dp * transform.scale,
            endY: transform.offsetY + touch.swipe.end_y_dp * transform.scale,
            direction: touch.swipe.direction,
          }
        : undefined
    touches.push({
      pointerId: touch.pointerId,
      phase: touch.phase,
      x,
      y,
      baseRadiusPx,
      rippleRadiusPx,
      opacity,
      isLongPress: touch.phase === 'long_press',
      ...(swipe !== undefined ? { swipe } : {}),
    })
  }

  let keyboard: KeyboardOverlayDrawOp | null = null
  if (
    state.viewport.kbVisible &&
    Number.isFinite(state.viewport.kbHDp) &&
    state.viewport.kbHDp > 0
  ) {
    const kbH = Math.min(state.viewport.hDp, state.viewport.kbHDp)
    const kbY = state.viewport.hDp - kbH
    keyboard = {
      boundsPx: projectRect(transform, 0, kbY, state.viewport.wDp, kbH),
      rows: 4,
    }
  }

  return {
    canvasWidth: safeCanvasW,
    canvasHeight: safeCanvasH,
    transform,
    viewportRectPx,
    windows,
    masks,
    touches,
    keyboard,
  }
}

function pointInRect(x: number, y: number, rect: CanvasRect): boolean {
  return (
    rect.w > 0 &&
    rect.h > 0 &&
    x >= rect.x &&
    x <= rect.x + rect.w &&
    y >= rect.y &&
    y <= rect.y + rect.h
  )
}

export function hitTestMobileCanvas(
  plan: MobileCanvasDrawPlan,
  canvasX: number,
  canvasY: number,
): MobileCanvasHitResult {
  for (let wIdx = plan.windows.length - 1; wIdx >= 0; wIdx--) {
    const win = plan.windows[wIdx]!
    const insideWindow = pointInRect(canvasX, canvasY, win.boundsPx)

    let maskHit: MaskOverlayDrawOp | null = null
    for (let mIdx = win.masks.length - 1; mIdx >= 0; mIdx--) {
      const mask = win.masks[mIdx]!
      if (pointInRect(canvasX, canvasY, mask.boundsPx)) {
        maskHit = mask
        break
      }
    }

    let nodeHit: MobileNodeHit | null = null
    if (insideWindow && !win.isSecure) {
      for (let nIdx = win.nodes.length - 1; nIdx >= 0; nIdx--) {
        const node = win.nodes[nIdx]!
        if (pointInRect(canvasX, canvasY, node.boundsPx)) {
          nodeHit = {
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
          break
        }
      }
    }

    if (
      insideWindow ||
      maskHit !== null ||
      (win.hasDimBackdrop && pointInRect(canvasX, canvasY, plan.viewportRectPx))
    ) {
      return { mask: maskHit, node: nodeHit }
    }
  }

  return {
    mask: null,
    node: null,
  }
}
