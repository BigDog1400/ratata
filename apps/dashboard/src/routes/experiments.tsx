import { createFileRoute } from '@tanstack/react-router'
import { ExperimentsView } from '../features/experiments/experiments-view'

export const Route = createFileRoute('/experiments')({
  component: ExperimentsView,
})
