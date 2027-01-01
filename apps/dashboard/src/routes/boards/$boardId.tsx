import { createFileRoute } from '@tanstack/react-router'
import { BoardView } from '../../features/boards/board-view'
export const Route = createFileRoute('/boards/$boardId')({
  component: BoardRoute,
})

function BoardRoute() {
  const { boardId } = Route.useParams()
  return <BoardView boardId={boardId} />
}
