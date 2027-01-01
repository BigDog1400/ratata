import { useQuery } from '@tanstack/react-query'
import { dateRangeToQueryParams } from '../../components/ui-primitives'
import type { DateRangeValue } from '../../components/ui-primitives'
import { queryKeys, useApiClient } from '../../state'

export function useActivity(projectId: number, range: DateRangeValue) {
  const api = useApiClient()
  const params = { ...dateRangeToQueryParams(range), top_events_limit: 50 }
  const overview = useQuery({
    queryKey: queryKeys.overview(projectId, params),
    queryFn: ({ signal }) => api.getOverview(projectId, params, { signal }),
    staleTime: 30_000,
  })
  const eventNames = overview.data?.top_events.map((row) => row.event) ?? []
  const entryEvent =
    ['$pageview', '$screen'].find((event) => eventNames.includes(event)) ?? eventNames[0] ?? ''
  return { overview, eventNames, entryEvent }
}
