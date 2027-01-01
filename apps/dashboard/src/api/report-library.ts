import type { DateRangeValue } from '../components/ui-primitives'
import type { ReportConfig } from '../features/reports/report-settings'

export type ReportDraft = ReportConfig & {
  readonly id: string
  readonly title: string
}

export type SavedReport = ReportDraft & { readonly updatedAt: string }

export const BOARD_COLORS = ['violet', 'teal', 'blue', 'orange', 'rose'] as const
export type BoardColor = (typeof BOARD_COLORS)[number]

export interface BoardItem {
  readonly reportId: string
  readonly wide?: boolean
}

export interface Board {
  readonly id: string
  readonly name: string
  readonly color: BoardColor
  readonly items: readonly BoardItem[]
  readonly dateRange?: DateRangeValue
}

export interface ReportLibrary {
  readonly boards: readonly Board[]
  readonly reports: readonly SavedReport[]
}

export type ReportLibraryChange =
  | { readonly action: 'save_board'; readonly board: Board }
  | { readonly action: 'delete_board'; readonly id: string }
  | {
      readonly action: 'save_report'
      readonly report: ReportDraft
      readonly boardIds: readonly string[]
      readonly newBoard?: Board
    }
  | { readonly action: 'delete_report'; readonly id: string }
  | { readonly action: 'import'; readonly library: ReportLibrary }
