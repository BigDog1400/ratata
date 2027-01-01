import { useEffect, useMemo, useState } from 'react'
import { hashKey, useQueries } from '@tanstack/react-query'
import type { OverviewResponse, TrendsMath, TrendsPostRequest, TrendsResponse } from '../../api'
import { CHART_SERIES_PALETTE } from '../../components/charts'
import type { ChartSeries } from '../../components/charts'
import { dateRangeToQueryParams } from '../../components/ui-primitives'
import { queryKeys, useApiClient } from '../../state'
import {
  createPropertyFilterDraft,
  serializeAnalyticsFilters,
} from '../analytics/query-builder-controls'
import type { TrendMetric, TrendSettings } from './saved-trends'
import { currentRange } from '../reports/report-settings'

export const MEASUREMENTS: Record<TrendsMath, string> = {
  total: 'Total events',
  unique_users: 'Unique users',
  unique_groups: 'Unique groups',
  sum: 'Sum',
  avg: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  p50: 'Median (p50)',
  p90: '90th percentile',
  p99: '99th percentile',
}

export function needsProperty(math: TrendsMath) {
  return math !== 'total' && math !== 'unique_users' && math !== 'unique_groups'
}

export function createMetric(id: string, math: TrendsMath = 'total'): TrendMetric {
  return { id, math, event: '', mathProperty: '', groupIndex: '0' }
}

export function initialSettings(report?: Partial<TrendSettings>): TrendSettings {
  return {
    dateRange: currentRange(report?.dateRange),
    interval: report?.interval ?? 'day',
    metrics: report?.metrics ?? [createMetric('metric-A', 'unique_users')],
    filters: report?.filters?.map(createPropertyFilterDraft) ?? [],
    breakdown: report?.breakdown ?? '',
    breakdownType: report?.breakdownType ?? 'event',
    chartMode: report?.chartMode ?? 'area',
    cumulative: report?.cumulative ?? false,
    enableZoom: report?.enableZoom ?? false,
    legendSummaryMode: report?.legendSummaryMode ?? 'stats',
  }
}

export function metricLetter(index: number) {
  return String.fromCharCode(65 + index)
}

export function queryHint(settings: TrendSettings): string | undefined {
  for (const metric of settings.metrics) {
    if (needsProperty(metric.math) && !metric.mathProperty.trim()) {
      return 'Choose a numeric property to calculate this metric.'
    }
  }
  for (const filter of settings.filters) {
    if (!filter.key.trim())
      return filter.type === 'cohort' ? 'Select a cohort.' : 'Choose a property to filter by.'
    if (
      filter.type !== 'cohort' &&
      filter.operator !== 'is_set' &&
      filter.operator !== 'is_not_set' &&
      !filter.value.trim()
    ) {
      return 'Enter a value to apply the filter.'
    }
  }
  return undefined
}

export function trendRequests(settings: TrendSettings): TrendsPostRequest[] {
  const filters = serializeAnalyticsFilters(settings.filters)
  const breakdown = settings.breakdown.trim()
  return settings.metrics.map((metric) => ({
    ...dateRangeToQueryParams(settings.dateRange),
    interval: settings.interval,
    math: metric.math,
    ...(metric.event.trim() ? { event: metric.event.trim() } : {}),
    ...(needsProperty(metric.math) ? { math_property: metric.mathProperty.trim() } : {}),
    ...(metric.math === 'unique_groups'
      ? { math_group_type_index: Number(metric.groupIndex) }
      : {}),
    ...(breakdown ? { breakdown, breakdown_type: settings.breakdownType } : {}),
    ...(filters.length ? { filters } : {}),
  }))
}

function isDailyActiveUsers(request: TrendsPostRequest) {
  return (
    request.math === 'unique_users' &&
    request.interval === 'day' &&
    !request.event &&
    !request.breakdown &&
    !request.filters
  )
}

function metricName(request: TrendsPostRequest) {
  if (isDailyActiveUsers(request)) return 'Daily Active Users'
  const name = request.event ?? 'All events'
  const measurement = MEASUREMENTS[request.math ?? 'total']
  if (request.math_property) return `${measurement} of ${request.math_property} · ${name}`
  return `${name} · ${measurement}`
}

export function trendTitle(settings: TrendSettings) {
  if (settings.metrics.length > 1) return 'Compare events'
  return metricName(trendRequests(settings)[0]!)
}

export interface TrendData {
  readonly labels: readonly string[]
  readonly series: readonly ChartSeries[]
}

function mergeSeries(
  requests: readonly TrendsPostRequest[],
  responses: readonly TrendsResponse[],
): TrendData {
  const series: ChartSeries[] = []
  responses.forEach((response, i) => {
    const name = metricName(requests[i]!)
    for (const row of response.series) {
      const split = row.breakdown_value || name
      series.push({
        label: responses.length > 1 ? `${metricLetter(i)} · ${split}` : split,
        values: row.data,
        additive: requests[i]?.math === 'total' || requests[i]?.math === 'sum',
        color: CHART_SERIES_PALETTE[series.length % CHART_SERIES_PALETTE.length],
      })
    }
  })
  return { labels: responses[0]?.labels ?? [], series }
}

export function useTrends(
  projectId: number,
  settings: TrendSettings,
  source?: { overview?: OverviewResponse },
) {
  const overview = source?.overview
  const api = useApiClient()
  const { metrics, dateRange, filters, interval, breakdown, breakdownType } = settings
  const requests = useMemo(
    () => trendRequests(settings),
    [metrics, dateRange, filters, interval, breakdown, breakdownType],
  )
  // The overview rollups already include the default chart. Avoid another scan on first load.
  const useRollup =
    source !== undefined && requests.length === 1 && isDailyActiveUsers(requests[0]!)
  const hint = queryHint(settings)
  const [ready, setReady] = useState(requests)

  useEffect(() => {
    if (requests === ready) return
    const timer = setTimeout(() => setReady(requests), 280)
    return () => clearTimeout(timer)
  }, [requests, ready])

  // Keep each metric in its own cache entry, even when the same event appears twice.
  const keys = requests.map((request) => hashKey([request]))
  const uniqueKeys = [...new Set(keys)]
  const query = useQueries({
    queries: useRollup
      ? []
      : uniqueKeys.map((key) => {
          const request = requests[keys.indexOf(key)]!
          return {
            queryKey: queryKeys.trends(projectId, request),
            enabled: !hint && ready === requests,
            staleTime: 30_000,
            queryFn: ({ signal }: { signal: AbortSignal }) =>
              api.postTrends(projectId, request, { signal }),
          }
        }),
    combine: (results) => {
      const responses = keys.map((key) => results[uniqueKeys.indexOf(key)]?.data)
      return {
        data: responses.every((row) => row !== undefined)
          ? mergeSeries(requests, responses)
          : undefined,
        error: results.find((result) => result.error)?.error,
        isFetching: results.some((result) => result.isFetching),
        refetch: results.map((result) => result.refetch),
      }
    },
  })
  const rollup = useMemo(() => {
    if (!overview || !useRollup) return undefined
    return {
      labels: overview.dau_series.map((point) => point.date),
      series: [
        { label: 'Daily Active Users', values: overview.dau_series.map((point) => point.count) },
      ],
    }
  }, [overview, useRollup])

  return {
    hint,
    sampleEvent: ready.length === 1 ? ready[0]?.event : undefined,
    data: useRollup ? rollup : query.data,
    error: useRollup ? null : query.error,
    fetching: !useRollup && query.isFetching,
    submit: () => {
      if (hint || useRollup) return
      if (ready !== requests) setReady(requests)
      else for (const refetch of query.refetch) void refetch()
    },
  }
}
