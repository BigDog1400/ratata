import { createFileRoute } from '@tanstack/react-router'
import { FunnelsView } from '../features/funnels/funnels-view'
import { ReportEditor, reportSearch } from '../features/reports/report-navigation'

export const Route = createFileRoute('/funnels')({
  validateSearch: reportSearch,
  component: () => (
    <ReportEditor kind="funnel">
      {(props) => <FunnelsView key={props.projectId} {...props} />}
    </ReportEditor>
  ),
})
