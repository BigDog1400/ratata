import {
  ChartArea,
  ChartColumn,
  ChartColumnStacked,
  ChartLine,
  ChevronDown,
  Download,
  SlidersHorizontal,
  Table2,
} from 'lucide-react'
import type { TimeInterval } from '../../api'
import { AreaLineChart, Button, EmptyState } from '../../components'
import type { LegendSummaryMode } from '../../components'
import { toCumulativeValues } from '../../components/charts'
import { PopoverClose, PopoverContent, PopoverRoot, PopoverTrigger } from '../../components/popover'
import { serializeToCsv } from '../../lib'
import { triggerFileDownload } from '../../lib/download'
import type { TrendSettings } from './saved-trends'
import type { TrendData } from './trend-query'

const MODES = [
  { mode: 'area', label: 'Area chart', icon: ChartArea },
  { mode: 'line', label: 'Line chart', icon: ChartLine },
  { mode: 'bar', label: 'Bar chart', icon: ChartColumn },
  { mode: 'stacked_bar', label: 'Stacked bars', icon: ChartColumnStacked },
  { mode: 'table', label: 'Data table', icon: Table2 },
] as const

const numberFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })
const formatValue = (value: number) => numberFormatter.format(value)

function tableData(data: TrendData, cumulative: boolean) {
  const series = data.series.map((line) =>
    cumulative ? toCumulativeValues(line.values) : line.values,
  )
  return {
    columns: ['Period (UTC)', ...data.series.map((line) => line.label)],
    rows: data.labels.map((date, index) => [date, ...series.map((values) => values[index] ?? 0)]),
  }
}

function download(data: TrendData, cumulative: boolean) {
  const { rows, columns } = tableData(data, cumulative)
  const csv = serializeToCsv(columns, rows, { neutralizeFormulas: true })
  triggerFileDownload(csv, 'ratata-insights.csv', 'text/csv;charset=utf-8')
}

interface TrendControlsProps {
  readonly settings: TrendSettings
  readonly data?: TrendData
  readonly onChange: (patch: Partial<TrendSettings>) => void
  readonly onReset: () => void
}

export function TrendControls({ settings, data, onChange, onReset }: TrendControlsProps) {
  return (
    <div className="flex items-center gap-2 max-md:order-last max-md:w-full max-md:justify-between max-[380px]:gap-1">
      <div className="relative">
        <select
          aria-label="Time interval"
          className="rt-input appearance-none !pr-7 text-xs font-medium max-[380px]:!pl-1.5 max-[380px]:!text-xs"
          value={settings.interval}
          onChange={(event) => onChange({ interval: event.target.value as TimeInterval })}
        >
          <option value="day">Daily</option>
          <option value="week">Weekly</option>
          <option value="month">Monthly</option>
        </select>
        <ChevronDown
          size={14}
          className="pointer-events-none absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)]"
        />
      </div>
      <div role="group" aria-label="Visualization" className="rt-segmented">
        {MODES.map(({ mode, icon: Icon, label }) => (
          <button
            key={mode}
            type="button"
            aria-pressed={settings.chartMode === mode}
            aria-label={label}
            title={label}
            className="rt-segmented-btn grid h-7 w-8 place-items-center !p-0 max-[380px]:w-6 aria-pressed:!text-[var(--accent-fg)]"
            onClick={() => onChange({ chartMode: mode })}
          >
            <Icon size={16} />
          </button>
        ))}
      </div>
      <PopoverRoot>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="rt-icon-btn rt-btn-ghost"
            aria-label="Chart options"
            title="Chart options"
          >
            <SlidersHorizontal size={16} />
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-64" aria-label="Chart options">
          <div className="space-y-3 px-2 py-2 text-[13px]">
            <label className="flex flex-col gap-1.5 font-medium">
              Legend values
              <select
                className="rt-input"
                value={settings.legendSummaryMode}
                onChange={(event) =>
                  onChange({ legendSummaryMode: event.target.value as LegendSummaryMode })
                }
              >
                <option value="stats">Summary statistics</option>
                <option value="latest">Latest period</option>
                <option value="avg">Average per period</option>
                <option value="total">Sum of periods</option>
                <option value="none">Hide values</option>
              </select>
            </label>
            <label className="flex items-center justify-between">
              Cumulative sum
              <input
                type="checkbox"
                checked={settings.cumulative}
                onChange={(event) => onChange({ cumulative: event.target.checked })}
              />
            </label>
            <label className="flex items-center justify-between">
              Timeline zoom
              <input
                type="checkbox"
                checked={settings.enableZoom}
                onChange={(event) => onChange({ enableZoom: event.target.checked })}
              />
            </label>
          </div>
          <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
            <PopoverClose asChild>
              <button
                type="button"
                className="rt-menu-item disabled:opacity-50"
                disabled={!data?.series.length}
                onClick={() => data && download(data, settings.cumulative)}
              >
                <Download size={15} />
                Download CSV
              </button>
            </PopoverClose>
            <PopoverClose asChild>
              <Button variant="ghost" size="sm" className="w-full" onClick={onReset}>
                Reset chart
              </Button>
            </PopoverClose>
          </div>
        </PopoverContent>
      </PopoverRoot>
    </div>
  )
}

export function TrendDisplay({
  height = 280,
  data,
  settings,
}: {
  readonly height?: number
  readonly data: TrendData
  readonly settings: TrendSettings
}) {
  if (!data.labels.length || !data.series.length) {
    return (
      <EmptyState
        title="No matching events"
        description="Try a longer date range or remove a filter."
      />
    )
  }
  if (settings.chartMode === 'table') {
    const { columns, rows } = tableData(data, settings.cumulative)
    return (
      <div
        tabIndex={0}
        className="rt-scrollbar max-h-80 overflow-auto rounded-lg border border-[var(--border-subtle)]"
      >
        <table className="w-full text-right text-[13px] whitespace-nowrap tabular-nums">
          <thead className="sticky top-0 bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
            <tr>
              {columns.map((name, i) => (
                <th key={i} scope="col" className="px-4 py-2.5 font-medium first:text-left">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr
                key={i}
                className="border-t border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)]"
              >
                {row.map((item, j) => (
                  <td key={j} className="px-4 py-2.5 first:text-left">
                    {typeof item === 'number' ? formatValue(item) : item}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }
  return (
    <AreaLineChart
      labels={data.labels}
      series={data.series}
      mode={settings.chartMode}
      height={height}
      cumulative={settings.cumulative}
      enableZoom={settings.enableZoom}
      legendSummaryMode={settings.legendSummaryMode}
      tooltipValueFormatter={formatValue}
      legendBelow
    />
  )
}
