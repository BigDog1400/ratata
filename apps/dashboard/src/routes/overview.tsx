import { createFileRoute } from '@tanstack/react-router'
import { OverviewView } from '../features/overview/overview-view'
import { ReportEditor, reportSearch } from '../features/reports/report-navigation'

export const Route = createFileRoute('/overview')({
  validateSearch: (
    search,
  ): ReturnType<typeof reportSearch> & { event?: string; project?: number } => {
    const common = reportSearch(search)
    if (
      !common.report &&
      !common.create &&
      typeof search['event'] === 'string' &&
      typeof search['project'] === 'number'
    ) {
      return { ...common, event: search['event'], project: search['project'] }
    }
    return common
  },
  component: OverviewRoute,
})

function OverviewRoute() {
  const { event, project } = Route.useSearch()
  return (
    <ReportEditor kind="insights">
      {(props) => (
        <OverviewView
          key={props.projectId}
          {...props}
          event={project === props.projectId ? event : undefined}
        />
      )}
    </ReportEditor>
  )
}
