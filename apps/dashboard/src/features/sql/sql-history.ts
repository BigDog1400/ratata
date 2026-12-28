export interface SqlHistoryEntry {
  readonly id: string
  readonly sql: string
  readonly rowCount: number
  readonly elapsedMs: number
  readonly executedAt: string
}

export interface SqlSavedQuery {
  readonly id: string
  readonly title: string
  readonly sql: string
  readonly updatedAt: string
}

const MAX_HISTORY_ENTRIES = 30
const MAX_SAVED_QUERIES = 30

export function sqlHistoryStorageKey(projectId: number): string {
  return `ratata:sql-history:${projectId}`
}

export function sqlSavedStorageKey(projectId: number): string {
  return `ratata:sql-saved:${projectId}`
}

function safeReadArray<T>(key: string): T[] {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function safeWriteArray<T>(key: string, items: readonly T[], notifyFavorites = false): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(items))
    if (notifyFavorites) {
      globalThis.dispatchEvent(new Event('ratata:favorites-updated'))
    }
  } catch {
    // Gracefully ignore storage quota / privacy-mode errors
  }
}

export function loadSqlHistory(projectId: number): SqlHistoryEntry[] {
  return safeReadArray<SqlHistoryEntry>(sqlHistoryStorageKey(projectId)).slice(
    0,
    MAX_HISTORY_ENTRIES,
  )
}

export function appendSqlHistory(
  projectId: number,
  entry: Omit<SqlHistoryEntry, 'id' | 'executedAt'>,
): SqlHistoryEntry[] {
  const existing = loadSqlHistory(projectId)
  const normalizedSql = entry.sql.trim()
  const deduped = existing.filter((item) => item.sql.trim() !== normalizedSql)
  const nextItem: SqlHistoryEntry = {
    id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    sql: normalizedSql,
    rowCount: entry.rowCount,
    elapsedMs: entry.elapsedMs,
    executedAt: new Date().toISOString(),
  }
  const next = [nextItem, ...deduped].slice(0, MAX_HISTORY_ENTRIES)
  safeWriteArray(sqlHistoryStorageKey(projectId), next)
  return next
}

export function clearSqlHistory(projectId: number): SqlHistoryEntry[] {
  safeWriteArray(sqlHistoryStorageKey(projectId), [])
  return []
}

export function loadSqlSavedQueries(projectId: number): SqlSavedQuery[] {
  return safeReadArray<SqlSavedQuery>(sqlSavedStorageKey(projectId)).slice(0, MAX_SAVED_QUERIES)
}

export function saveSqlQuery(
  projectId: number,
  title: string,
  sql: string,
): SqlSavedQuery[] {
  const existing = loadSqlSavedQueries(projectId)
  const nextItem: SqlSavedQuery = {
    id: `saved-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: title.trim() || 'Untitled query',
    sql: sql.trim(),
    updatedAt: new Date().toISOString(),
  }
  const next = [nextItem, ...existing].slice(0, MAX_SAVED_QUERIES)
  safeWriteArray(sqlSavedStorageKey(projectId), next, true)
  return next
}

export function deleteSqlSavedQuery(projectId: number, id: string): SqlSavedQuery[] {
  const next = loadSqlSavedQueries(projectId).filter((item) => item.id !== id)
  safeWriteArray(sqlSavedStorageKey(projectId), next, true)
  return next
}
