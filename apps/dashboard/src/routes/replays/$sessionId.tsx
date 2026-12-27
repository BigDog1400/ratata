import { createFileRoute } from '@tanstack/react-router'
import { ReplayPlayerView } from '../../features/replays/replay-player-view'

function ReplayDetailRouteComponent() {
  const { sessionId } = Route.useParams()
  return <ReplayPlayerView sessionId={sessionId} />
}

export const Route = createFileRoute('/replays/$sessionId')({
  component: ReplayDetailRouteComponent,
})
