import { useQuery } from '@tanstack/react-query'
import type {
  BreakdownType,
  FunnelOrderType,
  FunnelPostRequest,
  RetentionPostRequest,
  RetentionType,
  RetentionWindowType,
  TimeInterval,
} from '../../api'
import { createDefaultDateRange, dateRangeToQueryParams } from '../../components/ui-primitives'
import type { DateRangeValue } from '../../components/ui-primitives'
import { queryKeys, useApiClient } from '../../state'
import { serializeAnalyticsFilters } from '../analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'
import type { TrendSettings } from '../overview/saved-trends'

export const WINDOW_PRESETS: readonly { readonly label: string; readonly seconds: number }[] = [
  { label: '1 hour', seconds: 3_600 },
  { label: '24 hours', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
  { label: '14 days', seconds: 1_209_600 },
  { label: '30 days', seconds: 2_592_000 },
]

export function windowLabel(seconds: number) {
  return WINDOW_PRESETS.find((item) => item.seconds === seconds)?.label ?? `${seconds}s`
}

export interface FunnelStepDraft {
  readonly event: string
  readonly name: string
  readonly filters: readonly PropertyFilterDraft[]
}

export interface FunnelSettings {
  readonly dateRange: DateRangeValue
  readonly steps: readonly FunnelStepDraft[]
  readonly orderType: FunnelOrderType
  readonly windowSeconds: string
  readonly breakdown: string
  readonly breakdownType: BreakdownType
  readonly filters: readonly PropertyFilterDraft[]
  readonly groupAggregation: string
}

export interface RetentionSettings {
  readonly dateRange: DateRangeValue
  readonly targetEvent: string
  readonly returningEvent: string
  readonly period: TimeInterval
  readonly periodsCount: string
  readonly retentionType: RetentionType
  readonly windowType: RetentionWindowType
  readonly filters: readonly PropertyFilterDraft[]
}

export type ReportConfig =
  | { readonly kind: 'insights'; readonly settings: TrendSettings }
  | { readonly kind: 'funnel'; readonly settings: FunnelSettings }
  | { readonly kind: 'retention'; readonly settings: RetentionSettings }

export function currentRange(range?: DateRangeValue) {
  return range?.preset === 'custom' ? range : createDefaultDateRange(range?.preset)
}

// Both the editor and a board run the same query. Only the date range can be overridden by a board.
export function funnelRequest(settings: FunnelSettings): FunnelPostRequest {
  const filters = serializeAnalyticsFilters(settings.filters)
  const breakdown = settings.breakdown.trim()
  const group = settings.groupAggregation === '' ? undefined : Number(settings.groupAggregation)
  return {
    ...dateRangeToQueryParams(settings.dateRange),
    steps: settings.steps.map((step) => {
      const stepFilters = serializeAnalyticsFilters(step.filters)
      const name = step.name.trim()
      return {
        event: step.event.trim(),
        ...(name ? { name } : {}),
        ...(stepFilters.length ? { filters: stepFilters } : {}),
      }
    }),
    order_type: settings.orderType,
    window_seconds: Number(settings.windowSeconds),
    ...(breakdown ? { breakdown, breakdown_type: settings.breakdownType } : {}),
    ...(filters.length ? { filters } : {}),
    ...(group !== undefined && Number.isInteger(group) && group >= 0 && group <= 4
      ? { aggregation_group_type_index: group }
      : {}),
  }
}

export function retentionRequest(settings: RetentionSettings): RetentionPostRequest {
  const filters = serializeAnalyticsFilters(settings.filters)
  const returningEvent = settings.returningEvent.trim()
  return {
    ...dateRangeToQueryParams(settings.dateRange),
    target_event: settings.targetEvent.trim(),
    ...(returningEvent ? { returning_event: returningEvent } : {}),
    period: settings.period,
    periods_count: Number(settings.periodsCount),
    retention_type: settings.retentionType,
    window_type: settings.windowType,
    ...(filters.length ? { filters } : {}),
  }
}

export function useFunnelResult(projectId: number, settings?: FunnelSettings) {
  const api = useApiClient()
  const payload = settings && funnelRequest(settings)
  return useQuery({
    queryKey: queryKeys.funnels(projectId, payload),
    queryFn: ({ signal }) => api.queryFunnel(projectId, payload!, { signal }),
    enabled: !!payload,
    staleTime: 30_000,
    retry: false,
  })
}

export function useRetentionResult(projectId: number, settings?: RetentionSettings) {
  const api = useApiClient()
  const payload = settings && retentionRequest(settings)
  return useQuery({
    queryKey: queryKeys.retention(projectId, payload),
    queryFn: ({ signal }) => api.queryRetention(projectId, payload!, { signal }),
    enabled: !!payload,
    staleTime: 30_000,
    retry: false,
  })
}
