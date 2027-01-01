import { createFileRoute } from '@tanstack/react-router'
import { BoardsView } from '../../features/boards/boards-view'
export const Route = createFileRoute('/boards/')({
  validateSearch: (search): { view?: 'reports' } =>
    search['view'] === 'reports' ? { view: 'reports' } : {},
  component: BoardsRoute,
})

function BoardsRoute() {
  const { view } = Route.useSearch()
  return <BoardsView reports={view === 'reports'} />
}
