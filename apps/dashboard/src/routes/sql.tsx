import { createFileRoute } from '@tanstack/react-router'
import { SqlView } from '../features/sql/sql-view'
import type { SqlSearchParams, SqlTab } from '../features/sql/sql-view'

function validateSqlSearch(search: Record<string, unknown>): SqlSearchParams {
  const rawTab = search['tab']
  const tab: SqlTab | undefined =
    rawTab === 'console' || rawTab === 'warehouse' ? rawTab : undefined

  const rawSql = search['sql']
  const sql = typeof rawSql === 'string' && rawSql.length > 0 ? rawSql : undefined

  return {
    ...(tab !== undefined ? { tab } : {}),
    ...(sql !== undefined ? { sql } : {}),
  }
}

function SqlRouteComponent() {
  const search = Route.useSearch()
  return <SqlView search={search} />
}

export const Route = createFileRoute('/sql')({
  validateSearch: validateSqlSearch,
  component: SqlRouteComponent,
})
