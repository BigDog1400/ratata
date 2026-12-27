import { createFileRoute } from '@tanstack/react-router'
import { ExplorerView } from '../features/explorer/explorer-view'
import type { ExplorerSearchParams, ExplorerTab } from '../features/explorer/explorer-view'

function validateExplorerSearch(search: Record<string, unknown>): ExplorerSearchParams {
  const rawTab = search['tab']
  const tab: ExplorerTab | undefined =
    rawTab === 'events' || rawTab === 'persons' || rawTab === 'groups' ? rawTab : undefined

  const rawPersonId = search['personId']
  let personId: number | undefined
  if (typeof rawPersonId === 'number' && Number.isSafeInteger(rawPersonId) && rawPersonId > 0) {
    personId = rawPersonId
  } else if (typeof rawPersonId === 'string' && rawPersonId.trim().length > 0) {
    const parsed = Number(rawPersonId)
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      personId = parsed
    }
  }

  const rawDistinctId = search['distinctId']
  const distinctId =
    typeof rawDistinctId === 'string' && rawDistinctId.trim().length > 0
      ? rawDistinctId
      : undefined

  const rawEvent = search['event']
  const event =
    typeof rawEvent === 'string' && rawEvent.trim().length > 0 ? rawEvent : undefined

  return {
    ...(tab !== undefined ? { tab } : {}),
    ...(personId !== undefined ? { personId } : {}),
    ...(distinctId !== undefined ? { distinctId } : {}),
    ...(event !== undefined ? { event } : {}),
  }
}

function ExplorerRouteComponent() {
  const search = Route.useSearch()
  return <ExplorerView search={search} />
}

export const Route = createFileRoute('/explorer')({
  validateSearch: validateExplorerSearch,
  component: ExplorerRouteComponent,
})
