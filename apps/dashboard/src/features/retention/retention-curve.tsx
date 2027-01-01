import { AreaLineChart } from '../../components/charts'
import type { TimeInterval } from '../../api'
import { formatPercent } from '../../lib'
import type { RetentionHeatmapModel } from '../../lib/analytics'

export function periodPrefix(period: TimeInterval) {
  if (period === 'week') return 'W'
  if (period === 'month') return 'M'
  return 'D'
}

export function RetentionCurve({
  heatmap,
  period,
  compact = false,
}: {
  readonly heatmap: RetentionHeatmapModel
  readonly period: TimeInterval
  readonly compact?: boolean
}) {
  const prefix = periodPrefix(period)
  return (
    <AreaLineChart
      labels={heatmap.periodAverages.map((avg) => `${prefix}${avg.periodIndex}`)}
      series={[
        {
          label: 'Weighted Average',
          values: heatmap.periodAverages.map((avg) => avg.weightedPct),
          color: '#367ee8',
        },
      ]}
      height={compact ? 180 : 210}
      mode="area"
      legendSummaryMode="latest"
      legendBelow
      showLegend={!compact}
      valueFormatter={(val) => formatPercent(val)}
      emptyMessage="No retention curve points available."
    />
  )
}
