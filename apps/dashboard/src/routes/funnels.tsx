import { createFileRoute } from '@tanstack/react-router'
import { FunnelsView } from '../features/funnels/funnels-view'

export const Route = createFileRoute('/funnels')({
  component: FunnelsView,
})
