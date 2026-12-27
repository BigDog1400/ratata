import { useId, useState } from 'react'
import type { FunnelStepResult } from '../api'
import {
  formatCompactNumber,
  formatDurationMs,
  formatPercent,
  summarizeSeries,
} from '../lib'
import type { DerivedFunnelMetrics, HealthSeverity } from '../lib'
import { Badge, EmptyState } from './ui-primitives'

const SERIES_PALETTE = [
  '#6366f1',
  '#10b981',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#8b5cf6',
  '#f97316',
  '#14b8a6',
] as const

export interface ChartSeries {
  readonly label: string
  readonly values: readonly number[]
  readonly color?: string
}

export interface AreaLineChartProps {
  readonly labels: readonly string[]
  readonly series: readonly ChartSeries[]
  readonly height?: number
  readonly emptyMessage?: string
  readonly valueFormatter?: (value: number) => string
}

export function AreaLineChart({
  labels,
  series,
  height = 240,
  emptyMessage = 'No data points in this date range.',
  valueFormatter = formatCompactNumber,
}: AreaLineChartProps) {
  const gradientPrefix = useId().replace(/:/g, '')
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)

  const pointCount = labels.length
  if (pointCount === 0 || series.length === 0) {
    return <EmptyState title={emptyMessage} />
  }

  const width = 720
  const padLeft = 54
  const padRight = 18
  const padTop = 18
  const padBottom = 34
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  let maxValue = 0
  for (const s of series) {
    for (let i = 0; i < pointCount; i++) {
      const v = s.values[i] ?? 0
      if (Number.isFinite(v) && v > maxValue) {
        maxValue = v
      }
    }
  }
  const yMax = maxValue <= 0 ? 1 : maxValue * 1.12

  const xFor = (index: number): number => {
    if (pointCount <= 1) {
      return padLeft + plotW / 2
    }
    return padLeft + (index / (pointCount - 1)) * plotW
  }

  const yFor = (value: number): number => {
    const safe = Number.isFinite(value) ? Math.max(0, value) : 0
    return padTop + plotH - (safe / yMax) * plotH
  }

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
    value: yMax * frac,
    y: padTop + plotH - frac * plotH,
  }))

  const maxXTicks = 6
  const xTickIndices: number[] = []
  if (pointCount <= maxXTicks) {
    for (let i = 0; i < pointCount; i++) xTickIndices.push(i)
  } else {
    for (let t = 0; t < maxXTicks; t++) {
      xTickIndices.push(Math.round((t / (maxXTicks - 1)) * (pointCount - 1)))
    }
  }

  const activeIdx = hoveredIdx !== null && hoveredIdx < pointCount ? hoveredIdx : null

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-3">
          {series.map((s, idx) => {
            const color = s.color ?? SERIES_PALETTE[idx % SERIES_PALETTE.length]!
            const summary = summarizeSeries(s.values)
            return (
              <div key={s.label} className="inline-flex items-center gap-1.5">
                <span
                  className="inline-block h-2.5 w-2.5 rounded-full"
                  style={{ backgroundColor: color }}
                />
                <span style={{ color: 'var(--text-secondary)' }}>{s.label}</span>
                <span className="font-mono font-medium tabular-nums" style={{ color: 'var(--text-primary)' }}>
                  {valueFormatter(summary.total)}
                </span>
              </div>
            )
          })}
        </div>
        {activeIdx !== null ? (
          <div
            className="flex flex-wrap items-center gap-2 rounded-md px-2.5 py-1 font-mono text-xs tabular-nums"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            <span style={{ color: 'var(--text-muted)' }}>{labels[activeIdx]}</span>
            {series.map((s, idx) => {
              const color = s.color ?? SERIES_PALETTE[idx % SERIES_PALETTE.length]!
              return (
                <span key={s.label} className="inline-flex items-center gap-1">
                  <span
                    className="inline-block h-2 w-2 rounded-full"
                    style={{ backgroundColor: color }}
                  />
                  <span>{valueFormatter(s.values[activeIdx] ?? 0)}</span>
                </span>
              )
            })}
          </div>
        ) : null}
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-auto w-full select-none"
        role="img"
        aria-label="Time series chart"
        onMouseLeave={() => setHoveredIdx(null)}
      >
        <defs>
          {series.map((s, idx) => {
            const color = s.color ?? SERIES_PALETTE[idx % SERIES_PALETTE.length]!
            return (
              <linearGradient
                key={s.label}
                id={`${gradientPrefix}-grad-${idx}`}
                x1="0"
                y1="0"
                x2="0"
                y2="1"
              >
                <stop offset="0%" stopColor={color} stopOpacity={series.length === 1 ? 0.34 : 0.16} />
                <stop offset="100%" stopColor={color} stopOpacity="0.01" />
              </linearGradient>
            )
          })}
        </defs>

        {yTicks.map((tick, idx) => (
          <g key={idx}>
            <line
              x1={padLeft}
              x2={width - padRight}
              y1={tick.y}
              y2={tick.y}
              stroke="var(--border-subtle)"
              strokeDasharray={idx === 0 ? undefined : '3 3'}
            />
            <text
              x={padLeft - 8}
              y={tick.y + 4}
              textAnchor="end"
              fontSize="11"
              fill="var(--text-muted)"
            >
              {valueFormatter(tick.value)}
            </text>
          </g>
        ))}

        {series.map((s, sIdx) => {
          const color = s.color ?? SERIES_PALETTE[sIdx % SERIES_PALETTE.length]!
          const coords = labels.map((_, i) => ({
            x: xFor(i),
            y: yFor(s.values[i] ?? 0),
          }))
          const linePath = coords
            .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
            .join(' ')
          const first = coords[0]!
          const last = coords[coords.length - 1]!
          const areaPath = `${linePath} L ${last.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${first.x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`

          return (
            <g key={s.label}>
              {pointCount > 1 ? (
                <path d={areaPath} fill={`url(#${gradientPrefix}-grad-${sIdx})`} />
              ) : null}
              <path
                d={linePath}
                fill="none"
                stroke={color}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {pointCount === 1 ? (
                <circle cx={first.x} cy={first.y} r="4.5" fill={color} />
              ) : null}
              {activeIdx !== null ? (
                <circle
                  cx={xFor(activeIdx)}
                  cy={yFor(s.values[activeIdx] ?? 0)}
                  r="4.5"
                  fill={color}
                  stroke="var(--bg-surface)"
                  strokeWidth="2"
                />
              ) : null}
            </g>
          )
        })}

        {activeIdx !== null ? (
          <line
            x1={xFor(activeIdx)}
            x2={xFor(activeIdx)}
            y1={padTop}
            y2={padTop + plotH}
            stroke="var(--border-strong)"
            strokeDasharray="3 3"
          />
        ) : null}

        {xTickIndices.map((idx) => (
          <text
            key={idx}
            x={xFor(idx)}
            y={height - 10}
            textAnchor="middle"
            fontSize="11"
            fill="var(--text-muted)"
          >
            {labels[idx]}
          </text>
        ))}

        {labels.map((_, idx) => {
          const colW = pointCount > 1 ? plotW / (pointCount - 1) : plotW
          const rx = Math.max(padLeft, xFor(idx) - colW / 2)
          return (
            <rect
              key={idx}
              x={rx}
              y={padTop}
              width={colW}
              height={plotH}
              fill="transparent"
              onMouseEnter={() => setHoveredIdx(idx)}
            />
          )
        })}
      </svg>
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
              <span className="truncate font-medium" style={{ color: 'var(--text-primary)' }}>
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
              className="h-2 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <div
                className="h-full rounded-full transition-all"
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
    <div className="space-y-3">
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
            className="rounded-xl p-4"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: isBiggestDrop
                ? '1px solid var(--warning-border)'
                : '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span
                  className="inline-flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold tabular-nums"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent-fg)',
                  }}
                >
                  {index + 1}
                </span>
                <div>
                  <div className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                    {derived.name || derived.event}
                  </div>
                  {derived.name !== derived.event ? (
                    <div className="font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                      {derived.event}
                    </div>
                  ) : null}
                </div>
                {isBiggestDrop ? <Badge tone="warning">Biggest drop-off</Badge> : null}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
                <span className="font-mono text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  {formatCompactNumber(derived.count)} users
                </span>
                <Badge tone="accent">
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
              className="mt-3 h-4 w-full overflow-hidden rounded-md"
              style={{ backgroundColor: 'var(--bg-subtle)' }}
            >
              <div
                className="h-full rounded-md transition-all"
                style={{
                  width: `${widthPct.toFixed(1)}%`,
                  background: isBiggestDrop
                    ? 'linear-gradient(90deg, var(--accent), var(--warning))'
                    : 'linear-gradient(90deg, var(--accent), #818cf8)',
                }}
              />
            </div>

            {index > 0 &&
            (rawStep?.avg_time_to_convert_ms !== undefined ||
              rawStep?.median_time_to_convert_ms !== undefined ||
              rawStep?.p90_time_to_convert_ms !== undefined) ? (
              <div
                className="mt-2.5 flex flex-wrap items-center gap-4 text-xs tabular-nums"
                style={{ color: 'var(--text-secondary)' }}
              >
                {rawStep.avg_time_to_convert_ms !== undefined ? (
                  <span>
                    Avg time:{' '}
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
        className="relative h-2.5 w-full overflow-hidden rounded-full"
        style={{ backgroundColor: 'var(--bg-subtle)' }}
      >
        <div
          className="h-full rounded-full transition-all"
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
