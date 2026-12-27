import type { Canvas2DLike } from '../../replay'

function isCanvasImageSource(image: unknown): image is CanvasImageSource {
  if (typeof image !== 'object' || image === null) {
    return false
  }
  if (typeof HTMLImageElement !== 'undefined' && image instanceof HTMLImageElement) {
    return true
  }
  if (typeof HTMLCanvasElement !== 'undefined' && image instanceof HTMLCanvasElement) {
    return true
  }
  if (typeof SVGImageElement !== 'undefined' && image instanceof SVGImageElement) {
    return true
  }
  if (typeof HTMLVideoElement !== 'undefined' && image instanceof HTMLVideoElement) {
    return true
  }
  if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
    return true
  }
  if (typeof OffscreenCanvas !== 'undefined' && image instanceof OffscreenCanvas) {
    return true
  }
  return false
}

/**
 * Strict-TS zero-`any` adapter bridging DOM `CanvasRenderingContext2D`
 * (`fillStyle: string | CanvasGradient | CanvasPattern`) to M6-A's `Canvas2DLike`.
 */
export function adaptCanvas2DContext(ctx: CanvasRenderingContext2D): Canvas2DLike {
  return {
    get fillStyle(): string {
      return typeof ctx.fillStyle === 'string' ? ctx.fillStyle : ''
    },
    set fillStyle(value: string) {
      ctx.fillStyle = value
    },
    get strokeStyle(): string {
      return typeof ctx.strokeStyle === 'string' ? ctx.strokeStyle : ''
    },
    set strokeStyle(value: string) {
      ctx.strokeStyle = value
    },
    get lineWidth(): number {
      return ctx.lineWidth
    },
    set lineWidth(value: number) {
      ctx.lineWidth = value
    },
    get globalAlpha(): number {
      return ctx.globalAlpha
    },
    set globalAlpha(value: number) {
      ctx.globalAlpha = value
    },
    get font(): string {
      return ctx.font
    },
    set font(value: string) {
      ctx.font = value
    },
    get textAlign(): Canvas2DLike['textAlign'] {
      return ctx.textAlign
    },
    set textAlign(value: Canvas2DLike['textAlign']) {
      ctx.textAlign = value
    },
    get textBaseline(): Canvas2DLike['textBaseline'] {
      return ctx.textBaseline
    },
    set textBaseline(value: Canvas2DLike['textBaseline']) {
      ctx.textBaseline = value
    },
    save(): void {
      ctx.save()
    },
    restore(): void {
      ctx.restore()
    },
    clearRect(x: number, y: number, w: number, h: number): void {
      ctx.clearRect(x, y, w, h)
    },
    fillRect(x: number, y: number, w: number, h: number): void {
      ctx.fillRect(x, y, w, h)
    },
    strokeRect(x: number, y: number, w: number, h: number): void {
      ctx.strokeRect(x, y, w, h)
    },
    beginPath(): void {
      ctx.beginPath()
    },
    moveTo(x: number, y: number): void {
      ctx.moveTo(x, y)
    },
    lineTo(x: number, y: number): void {
      ctx.lineTo(x, y)
    },
    arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void {
      ctx.arc(x, y, radius, startAngle, endAngle)
    },
    closePath(): void {
      ctx.closePath()
    },
    fill(): void {
      ctx.fill()
    },
    stroke(): void {
      ctx.stroke()
    },
    fillText(text: string, x: number, y: number, maxWidth?: number): void {
      if (maxWidth !== undefined) {
        ctx.fillText(text, x, y, maxWidth)
      } else {
        ctx.fillText(text, x, y)
      }
    },
    setLineDash(segments: number[]): void {
      ctx.setLineDash(segments)
    },
    drawImage(image: unknown, dx: number, dy: number, dw: number, dh: number): void {
      if (isCanvasImageSource(image)) {
        ctx.drawImage(image, dx, dy, dw, dh)
      }
    },
  }
}
