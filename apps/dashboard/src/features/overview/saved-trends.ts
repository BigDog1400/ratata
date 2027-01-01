import type { BreakdownType, TimeInterval, TrendsMath } from '../../api'
import type { DateRangeValue, LegendSummaryMode, SeriesChartMode } from '../../components'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'

export interface TrendMetric {
  readonly id: string
  readonly event: string
  readonly math: TrendsMath
  readonly mathProperty: string
  readonly groupIndex: string
}

export interface TrendSettings {
  readonly interval: TimeInterval
  readonly metrics: readonly TrendMetric[]
  readonly breakdown: string
  readonly breakdownType: BreakdownType
  readonly filters: readonly PropertyFilterDraft[]
  readonly dateRange: DateRangeValue
  readonly chartMode: SeriesChartMode | 'table'
  readonly cumulative: boolean
  readonly legendSummaryMode: LegendSummaryMode
  readonly enableZoom: boolean
}

// Older reports only stored the metrics, breakdown, interval and chart mode.
export interface SavedTrendReport extends Partial<TrendSettings> {
  readonly id: string
  readonly title: string
  readonly metrics: readonly TrendMetric[]
  readonly updatedAt: string
}
