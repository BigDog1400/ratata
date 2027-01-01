import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Board, BoardColor, ReportLibrary, ReportLibraryChange } from '../../api'
import { queryKeys, useApiClient } from '../../state'
import { loadReportLibrary } from './legacy-library'
import type { LoadedLibrary } from './legacy-library'

export { BOARD_COLORS } from '../../api/report-library'
export type { Board, BoardColor, ReportLibrary, SavedReport } from '../../api'

const EMPTY: ReportLibrary = { boards: [], reports: [] }

export function useLibrary(projectId: number | null) {
  const api = useApiClient()
  const query = useQuery({
    queryKey: queryKeys.reportLibrary(projectId),
    enabled: projectId !== null,
    queryFn: ({ signal }) => loadReportLibrary(api, projectId!, signal),
    refetchOnWindowFocus: 'always',
  })
  return {
    ...(query.data ?? EMPTY),
    loading: query.isPending,
    error: query.data ? null : query.error,
    retry: () => {
      void query.refetch()
    },
    importFailed: query.data?.importFailed,
  }
}

export function useChangeLibrary(projectId: number) {
  const api = useApiClient()
  const queryClient = useQueryClient()
  const queryKey = queryKeys.reportLibrary(projectId)
  return useMutation({
    mutationFn: (change: ReportLibraryChange) => api.changeReportLibrary(projectId, change),
    onSuccess: async (library) => {
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData<LoadedLibrary>(queryKey, (current) =>
        current?.importFailed ? { ...library, importFailed: true } : library,
      )
    },
  })
}

export function newBoard(name: string, color: BoardColor): Board {
  return { id: `board-${crypto.randomUUID()}`, name: name.trim(), color, items: [] }
}

// Cards reference reports. Removing a card or a whole board never removes the original.
export function addToBoard(board: Board, ids: readonly string[]): Board {
  const included = new Set(board.items.map((item) => item.reportId))
  const additions = ids.filter((id) => !included.has(id)).map((reportId) => ({ reportId }))
  return { ...board, items: [...board.items, ...additions] }
}

export function removeFromBoard(board: Board, id: string): Board {
  return { ...board, items: board.items.filter((item) => item.reportId !== id) }
}

export function boardsForReport(library: ReportLibrary, id: string) {
  return library.boards.filter((board) => board.items.some((item) => item.reportId === id))
}
