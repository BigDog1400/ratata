import { createFileRoute } from '@tanstack/react-router'
import { OverviewView } from '../features/overview/overview-view'

export const Route = createFileRoute('/overview')({
  component: OverviewView,
})
