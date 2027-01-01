import type { RatataApiClient, ReportLibrary } from '../../api'
import type { SavedTrendReport } from '../overview/saved-trends'
import { initialSettings } from '../overview/trend-query'

export type LoadedLibrary = ReportLibrary & { readonly importFailed?: boolean }

function decodePreviousLibrary(raw: string): ReportLibrary {
  const stored = JSON.parse(raw)
  if (Array.isArray(stored)) {
    // The original charts predate boards and stored their settings at the top level.
    return {
      boards: [],
      reports: stored.map((chart: SavedTrendReport) => ({
        id: chart.id,
        title: chart.title,
        updatedAt: chart.updatedAt,
        kind: 'insights',
        settings: initialSettings(chart),
      })),
    }
  }
  if (!Array.isArray(stored?.boards) || !Array.isArray(stored?.reports)) {
    throw new Error('Invalid browser report library')
  }
  return stored
}

export async function loadReportLibrary(
  api: RatataApiClient,
  projectId: number,
  signal: AbortSignal,
): Promise<LoadedLibrary> {
  const libraryKey = `ratata:report-library:${projectId}`
  const chartsKey = `ratata:saved-trends:${projectId}`
  let raw: string | null = null
  try {
    // The newer library already includes the old charts and subsequent edits/deletions.
    raw = localStorage.getItem(libraryKey) ?? localStorage.getItem(chartsKey)
  } catch {
    // Browser storage is optional. All new saves go directly to the server.
  }
  if (raw === null) return api.getReportLibrary(projectId, { signal })

  try {
    const library = decodePreviousLibrary(raw)
    const saved = await api.changeReportLibrary(
      projectId,
      { action: 'import', library },
      { signal },
    )
    // An import is atomic and repeatable by ID. Retain both originals on failure.
    localStorage.removeItem(chartsKey)
    localStorage.removeItem(libraryKey)
    return saved
  } catch (error) {
    if (signal.aborted) throw error
    const current = await api.getReportLibrary(projectId, { signal })
    return { ...current, importFailed: true }
  }
}
