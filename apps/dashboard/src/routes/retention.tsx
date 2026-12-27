import { createFileRoute } from '@tanstack/react-router'
import { RetentionView } from '../features/retention/retention-view'

export const Route = createFileRoute('/retention')({
  component: RetentionView,
})
