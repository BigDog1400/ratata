import { createFileRoute } from '@tanstack/react-router'
import { RetentionView } from '../features/retention/retention-view'
import { ReportEditor, reportSearch } from '../features/reports/report-navigation'

export const Route = createFileRoute('/retention')({
  validateSearch: reportSearch,
  component: () => (
    <ReportEditor kind="retention">{(props) => <RetentionView {...props} />}</ReportEditor>
  ),
})
