import { useEffect, useRef, useState } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, LineChart, PieChart, ScatterChart } from 'echarts/charts'
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components'
import { SVGRenderer } from 'echarts/renderers'
import type { EChartsCoreOption, EChartsType } from 'echarts/core'

echarts.use([
  LineChart,
  BarChart,
  PieChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  SVGRenderer,
])

export type ChartOption = EChartsCoreOption

export interface ChartThemeTokens {
  readonly isDark: boolean
  readonly textPrimary: string
  readonly textSecondary: string
  readonly textMuted: string
  readonly borderSubtle: string
  readonly borderDefault: string
  readonly borderStrong: string
  readonly bgSurface: string
  readonly bgElevated: string
  readonly bgSubtle: string
  readonly accent: string
  readonly accentSoft: string
}

const DARK_FALLBACK_TOKENS: ChartThemeTokens = {
  isDark: true,
  textPrimary: '#fafafa',
  textSecondary: '#a1a1aa',
  textMuted: '#71717a',
  borderSubtle: 'rgba(255, 255, 255, 0.07)',
  borderDefault: 'rgba(255, 255, 255, 0.12)',
  borderStrong: 'rgba(255, 255, 255, 0.22)',
  bgSurface: '#111113',
  bgElevated: '#18181b',
  bgSubtle: '#1f1f23',
  accent: '#3b82f6',
  accentSoft: 'rgba(59, 130, 246, 0.14)',
}

const LIGHT_FALLBACK_TOKENS: ChartThemeTokens = {
  isDark: false,
  textPrimary: '#09090b',
  textSecondary: '#52525b',
  textMuted: '#71717a',
  borderSubtle: 'rgba(0, 0, 0, 0.07)',
  borderDefault: 'rgba(0, 0, 0, 0.12)',
  borderStrong: 'rgba(0, 0, 0, 0.22)',
  bgSurface: '#ffffff',
  bgElevated: '#f4f4f5',
  bgSubtle: '#f4f4f5',
  accent: '#2563eb',
  accentSoft: 'rgba(37, 99, 235, 0.1)',
}

function readCssVar(style: CSSStyleDeclaration | null, name: string, fallback: string): string {
  if (style === null) {
    return fallback
  }
  const value = style.getPropertyValue(name).trim()
  return value.length > 0 ? value : fallback
}

export function readChartThemeTokens(): ChartThemeTokens {
  if (typeof document === 'undefined') {
    return DARK_FALLBACK_TOKENS
  }
  const root = document.documentElement
  const isDark = root.dataset.theme !== 'light'
  const fallback = isDark ? DARK_FALLBACK_TOKENS : LIGHT_FALLBACK_TOKENS
  const style =
    typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(root) : null

  return {
    isDark,
    textPrimary: readCssVar(style, '--text-primary', fallback.textPrimary),
    textSecondary: readCssVar(style, '--text-secondary', fallback.textSecondary),
    textMuted: readCssVar(style, '--text-muted', fallback.textMuted),
    borderSubtle: readCssVar(style, '--border-subtle', fallback.borderSubtle),
    borderDefault: readCssVar(style, '--border-default', fallback.borderDefault),
    borderStrong: readCssVar(style, '--border-strong', fallback.borderStrong),
    bgSurface: readCssVar(style, '--bg-surface', fallback.bgSurface),
    bgElevated: readCssVar(style, '--bg-elevated', fallback.bgElevated),
    bgSubtle: readCssVar(style, '--bg-subtle', fallback.bgSubtle),
    accent: readCssVar(style, '--accent', fallback.accent),
    accentSoft: readCssVar(style, '--accent-soft', fallback.accentSoft),
  }
}

export function useChartThemeTokens(): ChartThemeTokens {
  const [tokens, setTokens] = useState<ChartThemeTokens>(() => readChartThemeTokens())

  useEffect(() => {
    if (typeof document === 'undefined') {
      return
    }
    const update = () => {
      setTokens(readChartThemeTokens())
    }
    update()
    if (typeof MutationObserver === 'undefined') {
      return
    }
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    })
    return () => {
      observer.disconnect()
    }
  }, [])

  return tokens
}

let jsdomMeasurePatched = false

function ensureSafeTextMeasure(): void {
  if (jsdomMeasurePatched) {
    return
  }
  const isJsdom =
    typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent ?? '')
  if (!isJsdom) {
    return
  }
  jsdomMeasurePatched = true
  try {
    echarts.setPlatformAPI({
      measureText: (text: string, font?: string) => {
        const sizeMatch = font !== undefined ? /(\d+(?:\.\d+)?)px/.exec(font) : null
        const px = sizeMatch !== null ? Number(sizeMatch[1]) : 12
        return { width: text.length * px * 0.56 }
      },
    })
  } catch {
    // Ignore if platform API cannot be overridden in this runtime.
  }
}

export interface EChartsWrapperProps {
  readonly option: ChartOption
  readonly height?: number
  readonly ariaLabel?: string
  readonly className?: string
}

export function EChartsWrapper({
  option,
  height = 280,
  ariaLabel = 'Interactive chart',
  className = '',
}: EChartsWrapperProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const chartRef = useRef<EChartsType | null>(null)
  const optionRef = useRef<ChartOption>(option)
  optionRef.current = option
  const [zeroSized, setZeroSized] = useState(false)

  useEffect(() => {
    const el = containerRef.current
    if (el === null) {
      return
    }
    ensureSafeTextMeasure()

    const initOrResize = (width: number, h: number) => {
      if (width <= 0 || h <= 0) {
        setZeroSized(true)
        return
      }
      setZeroSized(false)
      if (chartRef.current === null || chartRef.current.isDisposed()) {
        const instance = echarts.init(el, undefined, {
          renderer: 'svg',
          width,
          height: h,
        })
        chartRef.current = instance
        instance.setOption(optionRef.current, { notMerge: true, lazyUpdate: false })
      } else {
        chartRef.current.resize({ width, height: h })
      }
    }

    const rect = el.getBoundingClientRect()
    const initialW = rect.width > 0 ? Math.round(rect.width) : 0
    const initialH = rect.height > 0 ? Math.round(rect.height) : height
    initOrResize(initialW, initialH)

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (chartRef.current !== null && !chartRef.current.isDisposed()) {
          chartRef.current.dispose()
        }
        chartRef.current = null
      }
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (entry === undefined) {
        return
      }
      const nextW = Math.round(entry.contentRect.width)
      const nextH = Math.round(entry.contentRect.height) > 0 ? Math.round(entry.contentRect.height) : height
      initOrResize(nextW, nextH)
    })
    observer.observe(el)

    return () => {
      observer.disconnect()
      if (chartRef.current !== null && !chartRef.current.isDisposed()) {
        chartRef.current.dispose()
      }
      chartRef.current = null
    }
  }, [height])

  useEffect(() => {
    const instance = chartRef.current
    if (instance === null || instance.isDisposed()) {
      return
    }
    instance.setOption(option, { notMerge: true, lazyUpdate: false })
  }, [option])

  return (
    <div
      className={`relative w-full min-w-0 ${className}`}
      style={{ height: `${height}px` }}
      role="img"
      aria-label={ariaLabel}
    >
      <div ref={containerRef} className="h-full w-full" />
      {zeroSized ? (
        <span className="sr-only">{ariaLabel}</span>
      ) : null}
    </div>
  )
}
