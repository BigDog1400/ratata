import { Suspense, lazy, useEffect, useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { FunnelStepResult } from '../api'
import {
  formatCompactNumber,
  formatDurationMs,
  formatPercent,
  summarizeSeries,
} from '../lib'
import type { DerivedFunnelMetrics, HealthSeverity } from '../lib'
import type { ChartOption } from './echarts-wrapper'
import { SeriesStatistics } from './series-statistics'
import { Badge, EmptyState } from './ui-primitives'

const LazyECharts = lazy(() =>
  import('./echarts-wrapper').then((mod) => ({ default: mod.EChartsWrapper })),
)

export const CHART_SERIES_PALETTE = [
  '#6954ed', '#0a9e90', '#ec8736', '#367ee8', '#de557b',
  '#9881e9', '#1493b8', '#bf709e', '#7a9c36', '#c37558',
] as const

const dayLabel = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })

function formatAxisDate(label: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(label)) return label
  const date = new Date(label)
  return Number.isNaN(date.getTime()) ? label : dayLabel.format(date)
}

export type SeriesChartMode = 'area' | 'line' | 'bar' | 'stacked_bar'
export type LegendSummaryMode = 'stats' | 'total' | 'latest' | 'avg' | 'none'
export type SqlChartKind = 'bar' | 'line' | 'area' | 'pie' | 'scatter'

export interface ChartSeries {
  readonly label: string
  readonly values: readonly number[]
  readonly color?: string
  readonly additive?: boolean
}

interface ChartPaletteTokens {
  readonly isDark: boolean
  readonly textPrimary: string
  readonly textSecondary: string
  readonly textMuted: string
  readonly borderSubtle: string
  readonly borderDefault: string
  readonly bgElevated: string
  readonly bgSurface: string
}

function readPaletteTokens(): ChartPaletteTokens {
  if (typeof document === 'undefined') {
    return {
      isDark: true,
      textPrimary: '#fafafa',
      textSecondary: '#a1a1aa',
      textMuted: '#71717a',
      borderSubtle: 'rgba(255, 255, 255, 0.07)',
      borderDefault: 'rgba(255, 255, 255, 0.12)',
      bgElevated: '#18181b',
      bgSurface: '#111113',
    }
  }
  const root = document.documentElement
  const isDark = root.dataset.theme !== 'light'
  const style =
    typeof globalThis.getComputedStyle === 'function' ? globalThis.getComputedStyle(root) : null
  const get = (name: string, fallback: string) => {
    const val = style?.getPropertyValue(name).trim() ?? ''
    return val.length > 0 ? val : fallback
  }
  return {
    isDark,
    textPrimary: get('--text-primary', isDark ? '#fafafa' : '#09090b'),
    textSecondary: get('--text-secondary', isDark ? '#a1a1aa' : '#52525b'),
    textMuted: get('--text-muted', '#71717a'),
    borderSubtle: get(
      '--border-subtle',
      isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.07)',
    ),
    borderDefault: get(
      '--border-default',
      isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.12)',
    ),
    bgElevated: get('--bg-elevated', isDark ? '#18181b' : '#f4f4f5'),
    bgSurface: get('--bg-surface', isDark ? '#111113' : '#ffffff'),
  }
}

function usePaletteTokens(): ChartPaletteTokens {
  const [tokens, setTokens] = useState<ChartPaletteTokens>(() => readPaletteTokens())

  useEffect(() => {
    if (typeof document === 'undefined') {
      return
    }
    const update = () => setTokens(readPaletteTokens())
    update()
    if (typeof MutationObserver === 'undefined') {
      return
    }
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'style'],
    })
    return () => observer.disconnect()
  }, [])

  return tokens
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16)
    const g = Number.parseInt(clean.slice(2, 4), 16)
    const b = Number.parseInt(clean.slice(4, 6), 16)
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`
    }
  }
  return hex
}

export function toCumulativeValues(values: readonly number[]): number[] {
  let running = 0
  return values.map((v) => {
    const safe = Number.isFinite(v) ? v : 0
    running += safe
    return running
  })
}

function computeLegendSummary(
  values: readonly number[],
  summaryMode: LegendSummaryMode,
): number | null {
  if (summaryMode === 'none' || values.length === 0) {
    return null
  }
  if (summaryMode === 'latest') {
    for (let i = values.length - 1; i >= 0; i--) {
      const v = values[i]
      if (v !== undefined && Number.isFinite(v)) {
        return v
      }
    }
    return null
  }
  if (summaryMode === 'avg') {
    let sum = 0
    let count = 0
    for (const v of values) {
      if (Number.isFinite(v)) {
        sum += v
        count += 1
      }
    }
    return count > 0 ? sum / count : null
  }
  return summarizeSeries(values).total
}

function ChartEmptyWireframe() {
  return (
    <svg
      viewBox="0 0 360 110"
      className="h-24 w-full max-w-sm"
      aria-hidden="true"
      fill="none"
    >
      <line x1="20" y1="22" x2="340" y2="22" stroke="var(--border-subtle)" strokeDasharray="3 4" />
      <line x1="20" y1="54" x2="340" y2="54" stroke="var(--border-subtle)" strokeDasharray="3 4" />
      <line x1="20" y1="86" x2="340" y2="86" stroke="var(--border-default)" />
      <path
        d="M28 74 L84 62 L140 68 L196 42 L252 48 L308 28 L332 34"
        stroke="var(--border-strong)"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {[
        [28, 74],
        [84, 62],
        [140, 68],
        [196, 42],
        [252, 48],
        [308, 28],
        [332, 34],
      ].map(([cx, cy], idx) => (
        <circle
          key={idx}
          cx={cx}
          cy={cy}
          r="2.5"
          fill="var(--bg-surface)"
          stroke="var(--border-strong)"
          strokeWidth="1.25"
        />
      ))}
    </svg>
  )
}

function ChartLoadingFallback({ height }: { readonly height: number }) {
  return (
    <div
      className="flex w-full items-center justify-center rounded-lg text-xs"
      style={{
        height: `${height}px`,
        color: 'var(--text-muted)',
        backgroundColor: 'var(--bg-surface)',
      }}
      aria-live="polite"
    >
      Loading chart…
    </div>
  )
}

const CHART_MODE_LABELS: readonly { readonly value: SeriesChartMode; readonly label: string }[] = [
  { value: 'area', label: 'Area' },
  { value: 'line', label: 'Line' },
  { value: 'bar', label: 'Bar' },
  { value: 'stacked_bar', label: 'Stacked' },
]

export interface AreaLineChartProps {
  readonly labels: readonly string[]
  readonly series: readonly ChartSeries[]
  readonly height?: number
  readonly emptyMessage?: string
  readonly valueFormatter?: (value: number) => string
  readonly mode?: SeriesChartMode
  readonly onModeChange?: (mode: SeriesChartMode) => void
  readonly allowModeSwitch?: boolean
  readonly cumulative?: boolean
  readonly onCumulativeChange?: (cumulative: boolean) => void
  readonly allowCumulativeToggle?: boolean
  readonly enableZoom?: boolean
  readonly showLegend?: boolean
  readonly legendBelow?: boolean
  readonly tooltipValueFormatter?: (value: number) => string
  readonly title?: string
  readonly legendSummaryMode?: LegendSummaryMode
  readonly emptyIllustration?: 'wireframe' | 'default'
  readonly emptyDescription?: string
  readonly emptyAction?: ReactNode
}

export function AreaLineChart({
  labels,
  series,
  height = 280,
  emptyMessage = 'No data points in this date range.',
  valueFormatter = formatCompactNumber,
  mode: controlledMode,
  onModeChange,
  allowModeSwitch = false,
  cumulative: controlledCumulative,
  onCumulativeChange,
  allowCumulativeToggle = false,
  enableZoom = false,
  showLegend = true,
  legendBelow = false,
  tooltipValueFormatter = valueFormatter,
  title,
  legendSummaryMode = 'total',
  emptyIllustration = 'default',
  emptyDescription,
  emptyAction,
}: AreaLineChartProps) {
  const tokens = usePaletteTokens()
  const [internalMode, setInternalMode] = useState<SeriesChartMode>('area')
  const [internalCumulative, setInternalCumulative] = useState(false)
  const [hiddenLabels, setHiddenLabels] = useState<ReadonlySet<string>>(() => new Set())

  const mode = controlledMode ?? internalMode
  const cumulative = controlledCumulative ?? internalCumulative

  const setMode = (next: SeriesChartMode) => {
    setInternalMode(next)
    onModeChange?.(next)
  }

  const toggleCumulative = () => {
    const next = !cumulative
    setInternalCumulative(next)
    onCumulativeChange?.(next)
  }

  const toggleSeriesVisibility = (label: string) => {
    setHiddenLabels((prev) => {
      const next = new Set(prev)
      if (next.has(label)) {
        next.delete(label)
      } else {
        next.add(label)
      }
      return next
    })
  }

  const preparedSeries = useMemo(
    () =>
      series.map((s, idx) => {
        const color = s.color ?? CHART_SERIES_PALETTE[idx % CHART_SERIES_PALETTE.length]!
        const normalized = labels.map((_, i) => {
          const v = s.values[i] ?? 0
          return Number.isFinite(v) ? v : 0
        })
        const values = cumulative ? toCumulativeValues(normalized) : normalized
        return {
          label: s.label,
          values,
          color,
          hidden: hiddenLabels.has(s.label),
          additive: !cumulative && s.additive === true,
        }
      }),
    [series, labels, cumulative, hiddenLabels],
  )

  const option = useMemo<ChartOption>(() => {
    const visibleSeries = preparedSeries.filter((s) => !s.hidden)
    const isBar = mode === 'bar' || mode === 'stacked_bar'
    const isStacked = mode === 'stacked_bar'
    const showZoom = enableZoom && labels.length > 14

    return {
      animation: false,
      textStyle: { fontFamily: '"Inter Variable", system-ui, sans-serif' },
      grid: {
        top: 18,
        right: 19,
        bottom: showZoom ? 44 : 8,
        left: 4,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        renderMode: 'html',
        confine: true,
        backgroundColor: tokens.bgElevated,
        borderColor: tokens.borderDefault,
        borderWidth: 1,
        padding: [10, 13],
        extraCssText: 'border-radius:10px;box-shadow:var(--shadow-popover);max-width:95%;overflow:hidden;',
        transitionDuration: 0,
        textStyle: {
          color: tokens.textPrimary,
          fontSize: 12,
          fontFamily:
            '"Inter Variable", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        },
        axisPointer: {
          type: isBar ? 'shadow' : 'line',
          lineStyle: {
            color: tokens.borderDefault,
            width: 1,
            type: 'dashed',
          },
          shadowStyle: {
            color: tokens.isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)',
          },
        },
        formatter: (params: unknown) => {
          const items = Array.isArray(params) ? params : [params]
          const first = items[0] as { axisValueLabel?: unknown } | undefined
          const header = escapeHtml(String(first?.axisValueLabel ?? ''))
          const rows = items
            .map((item) => {
              const entry = item as {
                color?: unknown
                seriesName?: unknown
                value?: unknown
              }
              const color = escapeHtml(String(entry.color ?? CHART_SERIES_PALETTE[0]))
              const name = escapeHtml(String(entry.seriesName ?? ''))
              const rawVal = Number(entry.value ?? 0)
              const formatted = escapeHtml(tooltipValueFormatter(Number.isFinite(rawVal) ? rawVal : 0))
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:4px;font-variant-numeric:tabular-nums;">
                <span style="display:inline-flex;align-items:center;gap:6px;color:${tokens.textSecondary};">
                  <span style="width:7px;height:7px;border-radius:9999px;background:${color};display:inline-block;"></span>
                  <span>${name}</span>
                </span>
                <span style="font-weight:600;color:${tokens.textPrimary};">${formatted}</span>
              </div>`
            })
            .join('')
          return `<div style="min-width:140px;">
            <div style="font-size:11px;font-weight:600;color:${tokens.textMuted};margin-bottom:2px;">${header}</div>
            ${rows}
          </div>`
        },
      },
      xAxis: {
        type: 'category',
        data: [...labels],
        boundaryGap: isBar,
        axisLine: {
          lineStyle: { color: tokens.borderDefault },
        },
        axisTick: { show: false },
        axisLabel: {
          color: tokens.textMuted,
          fontSize: 11,
          margin: 14,
          formatter: formatAxisDate,
          hideOverlap: true,
        },
      },
      yAxis: {
        type: 'value',
        splitNumber: 5,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: {
            color: tokens.borderSubtle,
            type: 'dashed',
          },
        },
        axisLabel: {
          color: tokens.textMuted,
          fontSize: 11,
          margin: 12,
          formatter: (val: number) => valueFormatter(val),
        },
      },
      dataZoom: showZoom
        ? [
            { type: 'inside', xAxisIndex: 0 },
            {
              type: 'slider',
              xAxisIndex: 0,
              height: 16,
              bottom: 6,
              borderColor: tokens.borderSubtle,
              fillerColor: tokens.isDark
                ? 'rgba(255,255,255,0.08)'
                : 'rgba(0,0,0,0.06)',
              handleStyle: { color: tokens.textSecondary, borderColor: tokens.borderDefault },
              textStyle: { color: tokens.textMuted, fontSize: 10 },
            },
          ]
        : [],
      series: visibleSeries.map((s, idx) => {
        if (isBar) {
          const isTop = isStacked && idx === visibleSeries.length - 1
          return {
            name: s.label,
            type: 'bar',
            data: s.values,
            ...(isStacked ? { stack: 'total' } : {}),
            barMaxWidth: 28,
            itemStyle: {
              color: s.color,
              borderRadius: isStacked ? (isTop ? [2, 2, 0, 0] : [0, 0, 0, 0]) : [2, 2, 0, 0],
            },
          }
        }
        return {
          name: s.label,
          type: 'line',
          data: s.values,
          smooth: false,
          showSymbol: labels.length <= 2,
          symbol: 'circle',
          symbolSize: 5,
          lineStyle: {
            width: 2.5,
            cap: 'round',
            join: 'round',
            color: s.color,
          },
          itemStyle: {
            color: s.color,
            borderColor: tokens.bgSurface,
            borderWidth: 1.5,
          },
          ...(mode === 'area'
            ? {
                areaStyle: {
                  color: {
                    type: 'linear',
                    x: 0,
                    y: 0,
                    x2: 0,
                    y2: 1,
                    colorStops: [
                      {
                        offset: 0,
                        color: hexToRgba(s.color, visibleSeries.length === 1 ? 0.24 : 0.13),
                      },
                      { offset: 1, color: hexToRgba(s.color, 0.018) },
                    ],
                  },
                },
              }
            : {}),
        }
      }),
    }
  }, [preparedSeries, mode, labels, enableZoom, tokens, valueFormatter, tooltipValueFormatter])

  if (labels.length === 0 || series.length === 0) {
    if (emptyIllustration === 'wireframe') {
      return (
        <div
          className="flex flex-col items-center justify-center gap-3 rounded-lg px-6 py-10 text-center"
          style={{
            border: '1px dashed var(--border-default)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          <ChartEmptyWireframe />
          <div className="space-y-1">
            <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
              {emptyMessage}
            </p>
            {emptyDescription !== undefined ? (
              <p className="mx-auto max-w-md text-xs" style={{ color: 'var(--text-muted)' }}>
                {emptyDescription}
              </p>
            ) : null}
          </div>
          {emptyAction !== undefined ? <div className="pt-1">{emptyAction}</div> : null}
        </div>
      )
    }
    return <EmptyState title={emptyMessage} description={emptyDescription} action={emptyAction} />
  }

  const showStats = showLegend && legendSummaryMode === 'stats' && !cumulative
  const hasHeader =
    title !== undefined || (showLegend && !showStats) || allowModeSwitch || allowCumulativeToggle

  return (
    <div className={legendBelow ? 'flex flex-col-reverse gap-3' : 'space-y-2.5'}>
      {showStats && <SeriesStatistics series={preparedSeries} format={tooltipValueFormatter} onToggle={toggleSeriesVisibility} />}
      {hasHeader ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {title !== undefined ? (
              <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                {title}
              </span>
            ) : null}
            {showLegend && !showStats ? (
              <div className="flex flex-wrap items-center gap-1.5">
                {preparedSeries.map((s) => {
                  const summaryMode = legendSummaryMode === 'stats' || (cumulative && legendSummaryMode === 'total')
                    ? 'latest' : legendSummaryMode
                  const summaryVal = computeLegendSummary(s.values, summaryMode)
                  return (
                    <button
                      key={s.label}
                      type="button"
                      aria-pressed={!s.hidden}
                      onClick={() => toggleSeriesVisibility(s.label)}
                      title={s.label}
                      className="inline-flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
                      style={{
                        backgroundColor: s.hidden || legendBelow ? 'transparent' : 'var(--bg-subtle)',
                        border: legendBelow ? undefined : '1px solid var(--border-subtle)',
                        opacity: s.hidden ? 0.5 : 1,
                        color: 'var(--text-secondary)',
                      }}
                    >
                      <span
                        className="inline-block h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: s.color }}
                        aria-hidden="true"
                      />
                      <span
                        className={`max-w-[180px] truncate ${s.hidden ? 'line-through' : ''}`}
                        translate="no"
                      >
                        {s.label}
                      </span>
                      {summaryVal !== null ? (
                        <span
                          className="shrink-0 font-semibold tabular-nums"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {legendBelow && (
                            <span className="mr-1 font-normal text-[var(--text-muted)]">
                              {summaryMode === 'latest' ? 'Latest' : summaryMode === 'avg' ? 'Avg' : 'Sum'}
                            </span>
                          )}
                          {valueFormatter(summaryVal)}
                        </span>
                      ) : null}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>

          {allowModeSwitch || allowCumulativeToggle ? (
            <div className="flex shrink-0 items-center gap-2">
              {allowCumulativeToggle ? (
                <button
                  type="button"
                  aria-pressed={cumulative}
                  onClick={toggleCumulative}
                  className="rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
                  style={{
                    backgroundColor: cumulative ? 'var(--accent-soft)' : 'transparent',
                    border: cumulative
                      ? '1px solid var(--accent-border)'
                      : '1px solid var(--border-default)',
                    color: cumulative ? 'var(--accent-fg)' : 'var(--text-secondary)',
                  }}
                >
                  Cumulative
                </button>
              ) : null}
              {allowModeSwitch ? (
                <div className="rt-segmented" role="group" aria-label="Chart visualization mode">
                  {CHART_MODE_LABELS.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      aria-pressed={mode === item.value}
                      onClick={() => setMode(item.value)}
                      className="rt-segmented-btn"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <Suspense fallback={<ChartLoadingFallback height={height} />}>
        <LazyECharts
          option={option}
          height={height}
          ariaLabel={title ?? 'Time series chart'}
        />
      </Suspense>
    </div>
  )
}

export interface HorizontalBarItem {
  readonly label: string
  readonly value: number
  readonly sharePct?: number
  readonly secondaryLabel?: string
}

export interface HorizontalBarChartProps {
  readonly items: readonly HorizontalBarItem[]
  readonly emptyMessage?: string
  readonly maxItems?: number
}

export function HorizontalBarChart({
  items,
  emptyMessage = 'No breakdown data available.',
  maxItems = 10,
}: HorizontalBarChartProps) {
  const sliced = items.slice(0, maxItems)
  if (sliced.length === 0) {
    return <EmptyState title={emptyMessage} />
  }
  const maxVal = Math.max(1, ...sliced.map((item) => (Number.isFinite(item.value) ? item.value : 0)))

  return (
    <div className="space-y-2.5">
      {sliced.map((item, idx) => {
        const safeValue = Number.isFinite(item.value) ? item.value : 0
        const pct = Math.max(0, Math.min(100, (safeValue / maxVal) * 100))
        return (
          <div key={`${item.label}-${idx}`} className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span
                className="min-w-0 truncate font-medium"
                style={{ color: 'var(--text-primary)' }}
                translate="no"
              >
                {item.label}
              </span>
              <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                <span style={{ color: 'var(--text-primary)' }}>
                  {formatCompactNumber(item.value)}
                </span>
                {item.sharePct !== undefined ? (
                  <span style={{ color: 'var(--text-muted)' }}>
                    ({formatPercent(item.sharePct)})
                  </span>
                ) : null}
                {item.secondaryLabel !== undefined ? (
                  <span style={{ color: 'var(--text-muted)' }}>{item.secondaryLabel}</span>
                ) : null}
              </div>
            </div>
            <div
              className="h-1.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <div
                className="h-full rounded-full transition-[width] duration-200"
                style={{
                  width: `${pct.toFixed(1)}%`,
                  backgroundColor: 'var(--accent)',
                }}
              />
            </div>
          </div>
        )
      })}
    </div>
  )
}

export interface FunnelStepsChartProps {
  readonly steps: readonly FunnelStepResult[]
  readonly metrics: DerivedFunnelMetrics
}

export function FunnelStepsChart({ steps, metrics }: FunnelStepsChartProps) {
  if (metrics.steps.length === 0) {
    return <EmptyState title="Run a funnel query to visualize step-by-step conversion." />
  }

  return (
    <div className="space-y-2.5">
      {metrics.steps.map((derived, index) => {
        const rawStep = steps[index]
        const rawWidthPct = Number.isFinite(derived.conversionFromStart)
          ? derived.conversionFromStart * 100
          : 0
        const widthPct = Math.min(100, Math.max(2, rawWidthPct))
        const isBiggestDrop =
          metrics.biggestDropOffStepIndex !== null &&
          derived.stepIndex === metrics.biggestDropOffStepIndex

        return (
          <div
            key={`${derived.stepIndex}-${derived.event}`}
            className="rounded-lg p-3.5"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: isBiggestDrop
                ? '1px solid var(--warning-border)'
                : '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold tabular-nums"
                  style={{
                    backgroundColor: 'var(--bg-subtle)',
                    border: '1px solid var(--border-default)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {index + 1}
                </span>
                <div className="min-w-0">
                  <div
                    className="truncate text-sm font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {derived.name || derived.event}
                  </div>
                  {derived.name !== derived.event ? (
                    <div
                      className="truncate font-mono text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                      translate="no"
                    >
                      {derived.event}
                    </div>
                  ) : null}
                </div>
                {isBiggestDrop ? <Badge tone="warning">Biggest drop-off</Badge> : null}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                <span
                  className="font-mono text-sm font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {formatCompactNumber(derived.count)} users
                </span>
                <Badge tone="neutral">
                  {formatPercent(derived.conversionFromStart, { isFraction: true })} overall
                </Badge>
                {index > 0 ? (
                  <>
                    <Badge tone="success">
                      {formatPercent(derived.conversionFromPrevious, { isFraction: true })} from prev
                    </Badge>
                    <Badge tone={isBiggestDrop ? 'danger' : 'neutral'}>
                      -{formatCompactNumber(derived.dropOffCount)} (
                      {formatPercent(derived.dropOffRate, { isFraction: true })} drop)
                    </Badge>
                  </>
                ) : null}
              </div>
            </div>

            <div
              className="mt-3 h-2.5 w-full overflow-hidden rounded-sm"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <div
                className="h-full rounded-sm transition-[width] duration-200"
                style={{
                  width: `${widthPct.toFixed(1)}%`,
                  backgroundColor: isBiggestDrop ? 'var(--warning)' : 'var(--accent)',
                }}
              />
            </div>

            {index > 0 &&
            (rawStep?.avg_time_to_convert_ms !== undefined ||
              rawStep?.median_time_to_convert_ms !== undefined ||
              rawStep?.p90_time_to_convert_ms !== undefined) ? (
              <div
                className="mt-2 flex flex-wrap items-center gap-4 text-[11px] tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {rawStep.avg_time_to_convert_ms !== undefined ? (
                  <span>
                    Avg:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {formatDurationMs(rawStep.avg_time_to_convert_ms)}
                    </strong>
                  </span>
                ) : null}
                {rawStep.median_time_to_convert_ms !== undefined ? (
                  <span>
                    Median:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {formatDurationMs(rawStep.median_time_to_convert_ms)}
                    </strong>
                  </span>
                ) : null}
                {rawStep.p90_time_to_convert_ms !== undefined ? (
                  <span>
                    P90:{' '}
                    <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>
                      {formatDurationMs(rawStep.p90_time_to_convert_ms)}
                    </strong>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}

export interface GaugeBarProps {
  readonly label: string
  readonly valueLabel: string
  readonly usedPct: number
  readonly targetPct?: number
  readonly severity: HealthSeverity
  readonly subtext?: string
}

export function GaugeBar({
  label,
  valueLabel,
  usedPct,
  targetPct,
  severity,
  subtext,
}: GaugeBarProps) {
  const clamped = Number.isFinite(usedPct) ? Math.max(0, Math.min(100, usedPct)) : 0
  const fillColor =
    severity === 'critical'
      ? 'var(--danger)'
      : severity === 'warning'
        ? 'var(--warning)'
        : 'var(--success)'

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
          {label}
        </span>
        <span className="font-mono font-semibold tabular-nums" style={{ color: 'var(--text-primary)' }}>
          {valueLabel}
        </span>
      </div>
      <div
        className="relative h-2 w-full overflow-hidden rounded-full"
        style={{ backgroundColor: 'var(--bg-subtle)' }}
      >
        <div
          className="h-full rounded-full transition-[width] duration-200"
          style={{
            width: `${clamped.toFixed(1)}%`,
            backgroundColor: fillColor,
          }}
        />
        {targetPct !== undefined && Number.isFinite(targetPct) && targetPct > 0 && targetPct < 100 ? (
          <div
            title={`Target threshold (${targetPct.toFixed(0)}%)`}
            className="absolute top-0 bottom-0 w-0.5"
            style={{
              left: `${targetPct.toFixed(1)}%`,
              backgroundColor: 'var(--text-primary)',
              opacity: 0.7,
            }}
          />
        ) : null}
      </div>
      {subtext !== undefined ? (
        <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
          {subtext}
        </p>
      ) : null}
    </div>
  )
}

export interface InferredSqlChartConfig {
  readonly kind: SqlChartKind
  readonly xIndex: number
  readonly yIndices: readonly number[]
  readonly numericIndices: readonly number[]
}

const DATE_COLUMN_RE = /(?:date|day|week|month|year|time|ts|created|updated|period)/i

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function isDateLikeSample(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return /^\d{4}-\d{2}-\d{2}/.test(value.trim())
}

export function inferSqlChartConfig(
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
): InferredSqlChartConfig {
  if (columns.length === 0 || rows.length === 0) {
    return { kind: 'bar', xIndex: 0, yIndices: [], numericIndices: [] }
  }
  const sampleRows = rows.slice(0, 50)
  const numericIndices: number[] = []
  const labelIndices: number[] = []
  for (let colIdx = 0; colIdx < columns.length; colIdx++) {
    let seenNonNull = 0
    let seenNumeric = 0
    for (const row of sampleRows) {
      const val = row[colIdx]
      if (val === null || val === undefined || val === '') continue
      seenNonNull += 1
      if (toFiniteNumber(val) !== null) {
        seenNumeric += 1
      }
    }
    if (seenNonNull > 0 && seenNumeric / seenNonNull >= 0.8) {
      numericIndices.push(colIdx)
    } else {
      labelIndices.push(colIdx)
    }
  }

  let xIndex = 0
  const dateLabelIdx = labelIndices.find((idx) => {
    const colName = columns[idx] ?? ''
    if (DATE_COLUMN_RE.test(colName)) return true
    const firstNonNull = sampleRows.map((r) => r[idx]).find((v) => v !== null && v !== undefined)
    return isDateLikeSample(firstNonNull)
  })
  if (dateLabelIdx !== undefined) {
    xIndex = dateLabelIdx
  } else if (labelIndices[0] !== undefined) {
    xIndex = labelIndices[0]
  } else {
    xIndex = 0
  }

  const candidateY = numericIndices.filter((idx) => idx !== xIndex)
  const yIndices = candidateY.length > 0 ? candidateY.slice(0, 3) : numericIndices.slice(0, 1)

  const xColName = columns[xIndex] ?? ''
  const firstX = sampleRows.map((r) => r[xIndex]).find((v) => v !== null && v !== undefined)
  const isTimeSeries = DATE_COLUMN_RE.test(xColName) || isDateLikeSample(firstX)

  return {
    kind: isTimeSeries ? 'line' : 'bar',
    xIndex,
    yIndices,
    numericIndices,
  }
}

const SQL_CHART_KINDS: readonly { readonly value: SqlChartKind; readonly label: string }[] = [
  { value: 'bar', label: 'Bar' },
  { value: 'line', label: 'Line' },
  { value: 'area', label: 'Area' },
  { value: 'pie', label: 'Pie' },
  { value: 'scatter', label: 'Scatter' },
]

export interface SqlResultChartProps {
  readonly columns: readonly string[]
  readonly rows: readonly (readonly unknown[])[]
  readonly height?: number
}

const MAX_SQL_CHART_ROWS = 500

export function SqlResultChart({ columns, rows, height = 280 }: SqlResultChartProps) {
  const xSelectId = useId()
  const tokens = usePaletteTokens()
  const inferred = useMemo(() => inferSqlChartConfig(columns, rows), [columns, rows])
  const [kindOverride, setKindOverride] = useState<SqlChartKind | null>(null)
  const [xIndexOverride, setXIndexOverride] = useState<number | null>(null)
  const [yIndicesOverride, setYIndicesOverride] = useState<readonly number[] | null>(null)

  const kind = kindOverride ?? inferred.kind
  const xIndex =
    xIndexOverride !== null && xIndexOverride < columns.length ? xIndexOverride : inferred.xIndex
  const yIndices = useMemo(() => {
    const raw = yIndicesOverride ?? inferred.yIndices
    const valid = raw.filter((idx) => idx >= 0 && idx < columns.length)
    return valid.length > 0 ? valid : inferred.yIndices
  }, [yIndicesOverride, inferred.yIndices, columns.length])

  const cappedRows = useMemo(() => rows.slice(0, MAX_SQL_CHART_ROWS), [rows])
  const isTruncated = rows.length > MAX_SQL_CHART_ROWS

  const toggleYIndex = (colIdx: number) => {
    const current = new Set(yIndices)
    if (current.has(colIdx)) {
      if (current.size <= 1) return
      current.delete(colIdx)
    } else {
      current.add(colIdx)
    }
    setYIndicesOverride(Array.from(current).sort((a, b) => a - b))
  }

  const option = useMemo<ChartOption>(() => {
    const categories = cappedRows.map((row) => {
      const raw = row[xIndex]
      return raw === null || raw === undefined ? 'NULL' : String(raw)
    })

    if (kind === 'pie') {
      const targetY = yIndices[0] ?? 0
      const pieData = cappedRows.slice(0, 20).map((row, idx) => ({
        name: categories[idx] ?? String(idx),
        value: toFiniteNumber(row[targetY]) ?? 0,
      }))
      return {
        animation: false,
        tooltip: {
          trigger: 'item',
          renderMode: 'html',
          backgroundColor: tokens.bgElevated,
          borderColor: tokens.borderDefault,
          borderWidth: 1,
          textStyle: { color: tokens.textPrimary, fontSize: 12 },
          formatter: (params: unknown) => {
            const p = params as { name?: unknown; value?: unknown; percent?: unknown }
            return `<div style="font-variant-numeric:tabular-nums;">
              <strong>${escapeHtml(String(p.name ?? ''))}</strong>: ${escapeHtml(formatCompactNumber(Number(p.value ?? 0)))} (${escapeHtml(String(p.percent ?? 0))}%)
            </div>`
          },
        },
        series: [
          {
            type: 'pie',
            radius: ['42%', '72%'],
            center: ['50%', '52%'],
            data: pieData,
            label: { color: tokens.textSecondary, fontSize: 11 },
            itemStyle: { borderColor: tokens.bgSurface, borderWidth: 1.5 },
            color: [...CHART_SERIES_PALETTE],
          },
        ],
      }
    }

    if (kind === 'scatter') {
      const targetY = yIndices[0] ?? 0
      const scatterData = cappedRows.map((row) => [
        toFiniteNumber(row[xIndex]) ?? 0,
        toFiniteNumber(row[targetY]) ?? 0,
      ])
      return {
        animation: false,
        grid: { top: 18, right: 18, bottom: 32, left: 12, containLabel: true },
        tooltip: {
          trigger: 'item',
          renderMode: 'html',
          backgroundColor: tokens.bgElevated,
          borderColor: tokens.borderDefault,
          borderWidth: 1,
          textStyle: { color: tokens.textPrimary, fontSize: 12 },
        },
        xAxis: {
          type: 'value',
          name: columns[xIndex] ?? '',
          nameTextStyle: { color: tokens.textMuted, fontSize: 11 },
          axisLabel: { color: tokens.textMuted, fontSize: 11 },
          splitLine: { lineStyle: { color: tokens.borderSubtle, type: 'dashed' } },
        },
        yAxis: {
          type: 'value',
          name: columns[targetY] ?? '',
          nameTextStyle: { color: tokens.textMuted, fontSize: 11 },
          axisLabel: { color: tokens.textMuted, fontSize: 11 },
          splitLine: { lineStyle: { color: tokens.borderSubtle, type: 'dashed' } },
        },
        series: [
          {
            type: 'scatter',
            symbolSize: 7,
            data: scatterData,
            itemStyle: { color: CHART_SERIES_PALETTE[0] },
          },
        ],
      }
    }

    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 32, left: 12, containLabel: true },
      tooltip: {
        trigger: 'axis',
        renderMode: 'html',
        confine: true,
        backgroundColor: tokens.bgElevated,
        borderColor: tokens.borderDefault,
        borderWidth: 1,
        textStyle: { color: tokens.textPrimary, fontSize: 12 },
      },
      xAxis: {
        type: 'category',
        data: categories,
        boundaryGap: kind === 'bar',
        axisLine: { lineStyle: { color: tokens.borderDefault } },
        axisTick: { show: false },
        axisLabel: { color: tokens.textMuted, fontSize: 11, hideOverlap: true },
      },
      yAxis: {
        type: 'value',
        splitNumber: 4,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: { lineStyle: { color: tokens.borderSubtle, type: 'dashed' } },
        axisLabel: {
          color: tokens.textMuted,
          fontSize: 11,
          formatter: (val: number) => formatCompactNumber(val),
        },
      },
      series: yIndices.map((colIdx, idx) => {
        const color = CHART_SERIES_PALETTE[idx % CHART_SERIES_PALETTE.length]!
        const data = cappedRows.map((row) => toFiniteNumber(row[colIdx]) ?? 0)
        if (kind === 'bar') {
          return {
            name: columns[colIdx] ?? `col_${colIdx}`,
            type: 'bar',
            barMaxWidth: 28,
            data,
            itemStyle: { color, borderRadius: [2, 2, 0, 0] },
          }
        }
        return {
          name: columns[colIdx] ?? `col_${colIdx}`,
          type: 'line',
          showSymbol: cappedRows.length <= 2,
          data,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          ...(kind === 'area'
            ? {
                areaStyle: {
                  color: {
                    type: 'linear',
                    x: 0,
                    y: 0,
                    x2: 0,
                    y2: 1,
                    colorStops: [
                      { offset: 0, color: hexToRgba(color, 0.16) },
                      { offset: 1, color: hexToRgba(color, 0) },
                    ],
                  },
                },
              }
            : {}),
        }
      }),
    }
  }, [cappedRows, columns, kind, xIndex, yIndices, tokens])

  if (inferred.numericIndices.length === 0 || rows.length === 0) {
    return (
      <EmptyState
        title="No numeric columns to visualize"
        description="Include at least one numeric column (for example COUNT(*), SUM(), or a metric) to plot your SQL results."
      />
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={xSelectId} className="flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
            <span>X</span>
            <select
              id={xSelectId}
              className="rt-input py-1 text-xs"
              value={String(xIndex)}
              onChange={(event) => setXIndexOverride(Number(event.target.value))}
            >
              {columns.map((col, idx) => (
                <option key={`${col}-${idx}`} value={String(idx)}>
                  {col}
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Y-axis series">
            {inferred.numericIndices.map((colIdx) => {
              const active = yIndices.includes(colIdx)
              const color =
                CHART_SERIES_PALETTE[
                  Math.max(0, yIndices.indexOf(colIdx)) % CHART_SERIES_PALETTE.length
                ]!
              return (
                <button
                  key={colIdx}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleYIndex(colIdx)}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-[11px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]"
                  style={{
                    backgroundColor: active ? 'var(--bg-subtle)' : 'transparent',
                    border: active
                      ? '1px solid var(--border-strong)'
                      : '1px solid var(--border-subtle)',
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                  }}
                  translate="no"
                >
                  {active ? (
                    <span
                      className="inline-block h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: color }}
                      aria-hidden="true"
                    />
                  ) : null}
                  {columns[colIdx]}
                </button>
              )
            })}
          </div>
        </div>

        <div className="rt-segmented" role="group" aria-label="SQL chart type">
          {SQL_CHART_KINDS.map((item) => (
            <button
              key={item.value}
              type="button"
              aria-pressed={kind === item.value}
              onClick={() => setKindOverride(item.value)}
              className="rt-segmented-btn"
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {isTruncated ? (
        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          Showing first {MAX_SQL_CHART_ROWS} of {rows.length} rows in chart.
        </p>
      ) : null}

      <Suspense fallback={<ChartLoadingFallback height={height} />}>
        <LazyECharts
          option={option}
          height={height}
          ariaLabel="SQL query result chart"
        />
      </Suspense>
    </div>
  )
}
