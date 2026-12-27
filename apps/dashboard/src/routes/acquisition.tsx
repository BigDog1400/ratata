import { createFileRoute } from '@tanstack/react-router'
import { AcquisitionView } from '../features/acquisition/acquisition-view'

export const Route = createFileRoute('/acquisition')({
  component: AcquisitionView,
})
