import { createFileRoute } from '@tanstack/react-router'
import { FlagsView } from '../features/flags/flags-view'

export const Route = createFileRoute('/flags')({
  component: FlagsView,
})
