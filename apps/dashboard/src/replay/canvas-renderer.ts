import type {
  CanvasRect,
  MaskOverlayDrawOp,
  MobileCanvasDrawPlan,
  TouchDrawOp,
  WireframeNodeDrawOp,
} from './mobile-canvas.js'

export interface Canvas2DLike {
  fillStyle: string
  strokeStyle: string
  lineWidth: number
  globalAlpha: number
  font: string
  textAlign: 'left' | 'right' | 'center' | 'start' | 'end'
  textBaseline: 'top' | 'hanging' | 'middle' | 'alphabetic' | 'ideographic' | 'bottom'
  save(): void
  restore(): void
  clearRect(x: number, y: number, w: number, h: number): void
  fillRect(x: number, y: number, w: number, h: number): void
  strokeRect(x: number, y: number, w: number, h: number): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void
  closePath(): void
  fill(): void
  stroke(): void
  fillText(text: string, x: number, y: number, maxWidth?: number): void
  setLineDash(segments: number[]): void
  drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void
}

export interface RenderSummary {
  readonly windowsDrawn: number
  readonly tilesDrawn: number
  readonly nodesDrawn: number
  readonly textsDrawn: number
  readonly masksDrawn: number
  readonly touchesDrawn: number
  readonly swipesDrawn: number
  readonly keyboardDrawn: boolean
}

function drawWireframeNode(ctx: Canvas2DLike, node: WireframeNodeDrawOp): boolean {
  const { x, y, w, h } = node.boundsPx
  ctx.save()
  ctx.globalAlpha = node.disabled ? node.opacity * 0.5 : node.opacity

  if (node.bgCss !== undefined) {
    ctx.fillStyle = node.bgCss
    ctx.fillRect(x, y, w, h)
  } else if (node.kind === 'button' || node.kind === 'input' || node.kind === 'modal') {
    ctx.fillStyle = 'rgba(30, 41, 59, 0.35)'
    ctx.fillRect(x, y, w, h)
  }

  if (node.borderCss !== undefined) {
    ctx.strokeStyle = node.borderCss
    ctx.lineWidth = node.borderWidthPx
    ctx.strokeRect(x, y, w, h)
  } else {
    ctx.strokeStyle = node.focused
      ? '#38bdf8'
      : node.clickable
        ? 'rgba(148, 163, 184, 0.65)'
        : 'rgba(100, 116, 139, 0.35)'
    ctx.lineWidth = node.focused ? 2 : 1
    ctx.strokeRect(x, y, w, h)
  }

  if (node.checked) {
    ctx.fillStyle = '#22c55e'
    ctx.fillRect(x + 2, y + 2, Math.min(8, w), Math.min(8, h))
  }

  if (node.scrollThumb !== undefined) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.7)'
    ctx.fillRect(
      node.scrollThumb.x,
      node.scrollThumb.y,
      node.scrollThumb.w,
      node.scrollThumb.h,
    )
  }

  let drewText = false
  if (!node.masked && node.text !== undefined && w > 0 && h > 0) {
    const weight = node.text.style.bold ? '700 ' : ''
    const italic = node.text.style.italic ? 'italic ' : ''
    ctx.font = `${italic}${weight}${Math.round(node.text.fontSizePx)}px sans-serif`
    ctx.fillStyle = node.text.colorCss
    ctx.textBaseline = 'middle'
    const align = node.text.style.align === 'justify' ? 'left' : node.text.style.align
    ctx.textAlign = align
    const textX =
      align === 'center' ? x + w / 2 : align === 'end' ? Math.max(x, x + w - 4) : x + 4
    ctx.fillText(node.text.value, textX, y + h / 2, Math.max(1, w - 8))
    drewText = true
  }

  if (node.selected) {
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 2
    ctx.setLineDash([4, 2])
    ctx.strokeRect(x, y, w, h)
    ctx.setLineDash([])
  }

  ctx.restore()
  return drewText
}

const HATCH_STEP_PX = 10
const MAX_HATCH_LINES = 2048

function drawHatchedMask(
  ctx: Canvas2DLike,
  mask: MaskOverlayDrawOp,
  canvasWidth: number,
  canvasHeight: number,
): number {
  const { x, y, w, h } = mask.boundsPx
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h)
  ) {
    return 0
  }

  ctx.save()
  ctx.fillStyle = mask.hovered ? 'rgba(239, 68, 68, 0.36)' : 'rgba(15, 23, 42, 0.78)'
  ctx.fillRect(x, y, w, h)

  const clipX0 = Math.max(0, x)
  const clipY0 = Math.max(0, y)
  const clipX1 = Math.min(Math.max(0, canvasWidth), x + w)
  const clipY1 = Math.min(Math.max(0, canvasHeight), y + h)
  const cw = clipX1 - clipX0
  const ch = clipY1 - clipY0

  if (cw > 0 && ch > 0) {
    ctx.strokeStyle = mask.hovered ? '#fca5a5' : 'rgba(248, 113, 113, 0.65)'
    ctx.lineWidth = 1
    const step = Math.max(HATCH_STEP_PX, Math.ceil(cw / MAX_HATCH_LINES + ch / MAX_HATCH_LINES))
    ctx.beginPath()
    for (let d = step - ch; d < cw; d += step) {
      const sx = clipX0 + Math.max(0, d)
      const sy = clipY0 + Math.max(0, -d)
      const ex = clipX0 + Math.min(cw, d + ch)
      const ey = clipY0 + Math.min(ch, cw - d)
      ctx.moveTo(sx, sy)
      ctx.lineTo(ex, ey)
    }
    ctx.stroke()
  }

  ctx.strokeStyle = mask.hovered ? '#ef4444' : '#f87171'
  ctx.lineWidth = mask.hovered ? 2 : 1
  ctx.strokeRect(x, y, w, h)
  ctx.restore()
  return 1
}

function drawTouch(ctx: Canvas2DLike, touch: TouchDrawOp): boolean {
  ctx.save()
  ctx.globalAlpha = touch.opacity

  ctx.strokeStyle = touch.isLongPress ? '#a855f7' : '#38bdf8'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.arc(touch.x, touch.y, touch.rippleRadiusPx, 0, Math.PI * 2)
  ctx.stroke()

  ctx.fillStyle = touch.isLongPress ? '#c084fc' : '#0ea5e9'
  ctx.beginPath()
  ctx.arc(touch.x, touch.y, touch.baseRadiusPx * 0.5, 0, Math.PI * 2)
  ctx.fill()

  let drewSwipe = false
  if (touch.swipe !== undefined) {
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 2.5
    ctx.beginPath()
    ctx.moveTo(touch.x, touch.y)
    ctx.lineTo(touch.swipe.endX, touch.swipe.endY)
    ctx.stroke()
    drewSwipe = true
  }

  ctx.restore()
  return drewSwipe
}

function drawKeyboard(ctx: Canvas2DLike, bounds: CanvasRect, rows: number): void {
  ctx.save()
  ctx.fillStyle = 'rgba(30, 41, 59, 0.92)'
  ctx.fillRect(bounds.x, bounds.y, bounds.w, bounds.h)
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.5)'
  ctx.lineWidth = 1
  ctx.strokeRect(bounds.x, bounds.y, bounds.w, bounds.h)

  const rowCount = Math.max(1, rows)
  const rowH = bounds.h / rowCount
  ctx.fillStyle = 'rgba(71, 85, 105, 0.8)'
  for (let r = 0; r < rowCount; r++) {
    const ky = bounds.y + r * rowH + 4
    const kh = Math.max(2, rowH - 8)
    ctx.fillRect(bounds.x + 8, ky, Math.max(0, bounds.w - 16), kh)
  }
  ctx.restore()
}

export function renderDrawPlanTo2dContext(
  ctx: Canvas2DLike,
  plan: MobileCanvasDrawPlan,
  tileImages?: ReadonlyMap<string, unknown>,
): RenderSummary {
  ctx.clearRect(0, 0, plan.canvasWidth, plan.canvasHeight)

  if (plan.viewportRectPx.w > 0) {
    ctx.save()
    ctx.fillStyle = '#0f172a'
    ctx.fillRect(
      plan.viewportRectPx.x,
      plan.viewportRectPx.y,
      plan.viewportRectPx.w,
      plan.viewportRectPx.h,
    )
    ctx.strokeStyle = '#334155'
    ctx.lineWidth = 1
    ctx.strokeRect(
      plan.viewportRectPx.x,
      plan.viewportRectPx.y,
      plan.viewportRectPx.w,
      plan.viewportRectPx.h,
    )
    ctx.restore()
  }

  let windowsDrawn = 0
  let tilesDrawn = 0
  let nodesDrawn = 0
  let textsDrawn = 0
  let masksDrawn = 0

  for (const win of plan.windows) {
    if (win.backdropDimAlpha > 0) {
      ctx.save()
      ctx.fillStyle = `rgba(0, 0, 0, ${win.backdropDimAlpha})`
      ctx.fillRect(
        plan.viewportRectPx.x,
        plan.viewportRectPx.y,
        plan.viewportRectPx.w,
        plan.viewportRectPx.h,
      )
      ctx.restore()
    }

    ctx.save()
    ctx.fillStyle = win.isDialog ? '#1e293b' : '#ffffff'
    ctx.fillRect(win.boundsPx.x, win.boundsPx.y, win.boundsPx.w, win.boundsPx.h)
    ctx.restore()
    windowsDrawn += 1

    if (!win.isSecure) {
      for (const tile of win.tiles) {
        const img = tileImages?.get(tile.tileKey)
        if (img !== undefined) {
          ctx.drawImage(
            img,
            tile.boundsPx.x,
            tile.boundsPx.y,
            tile.boundsPx.w,
            tile.boundsPx.h,
          )
          tilesDrawn += 1
        }
      }

      for (const node of win.nodes) {
        nodesDrawn += 1
        if (drawWireframeNode(ctx, node)) {
          textsDrawn += 1
        }
      }
    }

    for (const mask of win.masks) {
      masksDrawn += drawHatchedMask(ctx, mask, plan.canvasWidth, plan.canvasHeight)
    }
  }

  let swipesDrawn = 0
  for (const touch of plan.touches) {
    if (drawTouch(ctx, touch)) {
      swipesDrawn += 1
    }
  }

  let keyboardDrawn = false
  if (plan.keyboard !== null) {
    drawKeyboard(ctx, plan.keyboard.boundsPx, plan.keyboard.rows)
    keyboardDrawn = true
  }

  return {
    windowsDrawn,
    tilesDrawn,
    nodesDrawn,
    textsDrawn,
    masksDrawn,
    touchesDrawn: plan.touches.length,
    swipesDrawn,
    keyboardDrawn,
  }
}
