import { createFileRoute } from '@tanstack/react-router'
import { ReplaysListView } from '../../features/replays/replays-list-view'

export const Route = createFileRoute('/replays/')({
  component: ReplaysListView,
})
