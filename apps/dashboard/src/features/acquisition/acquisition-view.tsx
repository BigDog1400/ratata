import { Globe2, Link2, PanelTop, UserPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { AcquisitionResponse, AcquisitionRow } from '../../api'
import {
  Card,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  HorizontalBarChart,
  LoadingState,
  PageHeader,
  StatCard,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type { DateRangeValue } from '../../components'
import { formatCompactNumber, formatPercent } from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

type AcquisitionTabKey =
  | 'utm_sources'
  | 'utm_mediums'
  | 'utm_campaigns'
  | 'referrers'
  | 'landing_pages'

const ACQUISITION_TABS: readonly {
  readonly key: AcquisitionTabKey
  readonly label: string
}[] = [
  { key: 'utm_sources', label: 'UTM Sources' },
  { key: 'utm_mediums', label: 'UTM Mediums' },
  { key: 'utm_campaigns', label: 'UTM Campaigns' },
  { key: 'referrers', label: 'Referrers' },
  { key: 'landing_pages', label: 'Landing Pages' },
]

const acqColumnHelper = createV9ColumnHelper<AcquisitionRow>()

function getTabRows(
  data: AcquisitionResponse | undefined,
  tab: AcquisitionTabKey,
): readonly AcquisitionRow[] {
  if (data === undefined) {
    return []
  }
  return data[tab]
}

function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0
}

export function AcquisitionView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) {
    return null
  }
  return <AcquisitionViewContent key={activeProjectId} projectId={activeProjectId} />
}

interface AcquisitionViewContentProps {
  readonly projectId: number
}

function AcquisitionViewContent({ projectId }: AcquisitionViewContentProps) {
  const api = useApiClient()
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createDefaultDateRange('-30d'))
  const [activeTab, setActiveTab] = useState<AcquisitionTabKey>('utm_sources')

  const rangeParams = useMemo(() => dateRangeToQueryParams(dateRange), [dateRange])

  const acquisitionQuery = useQuery({
    queryKey: queryKeys.acquisition(projectId, rangeParams),
    queryFn: ({ signal }) => api.getAcquisition(projectId, rangeParams, { signal }),
  })

  const activeRows = useMemo(
    () => getTabRows(acquisitionQuery.data, activeTab),
    [acquisitionQuery.data, activeTab],
  )

  const columns = useMemo(
    () =>
      acqColumnHelper.columns([
        acqColumnHelper.accessor('value', {
          header: 'Value',
          cell: (info) => (
            <span className="text-[13px] font-medium [overflow-wrap:anywhere]" style={{ color: 'var(--text-primary)' }}>
              {info.getValue() || '(direct / none)'}
            </span>
          ),
        }),
        acqColumnHelper.accessor('events', {
          header: 'Events',
          cell: (info) => (
            <span className="tabular-nums">{formatCompactNumber(info.getValue())}</span>
          ),
        }),
        acqColumnHelper.accessor('new_persons', {
          header: 'New Persons',
          cell: (info) => (
            <span className="tabular-nums">{formatCompactNumber(info.getValue())}</span>
          ),
        }),
        acqColumnHelper.accessor('share_pct', {
          header: 'Share %',
          cell: (info) => (
            <div className="flex items-center gap-2">
              <div
                className="h-1.5 w-24 overflow-hidden rounded-full"
                style={{ backgroundColor: 'var(--bg-subtle)' }}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${clampPercent(info.getValue()).toFixed(1)}%`,
                    backgroundColor: 'var(--accent)',
                  }}
                />
              </div>
              <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-secondary)' }}>
                {formatPercent(info.getValue())}
              </span>
            </div>
          ),
        }),
      ]),
    [],
  )

  const topSource = acquisitionQuery.data?.utm_sources[0]
  const topReferrer = acquisitionQuery.data?.referrers[0]
  const topLanding = acquisitionQuery.data?.landing_pages[0]
  const totalNewPersons = useMemo(
    () => activeRows.reduce((sum, row) => sum + row.new_persons, 0),
    [activeRows],
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="Acquisition"
        subtitle="See which sources, campaigns and landing pages bring in new users."
        actions={<DateRangePicker value={dateRange} onChange={setDateRange} />}
      />

      {acquisitionQuery.isPending ? (
        <LoadingState label="Loading acquisition breakdown…" />
      ) : acquisitionQuery.isError ? (
        <ErrorBanner
          title="Failed to load acquisition data"
          error={acquisitionQuery.error}
          onRetry={() => void acquisitionQuery.refetch()}
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatCard
              icon={<Link2 size={16} />}
              label="Top UTM Source"
              value={topSource?.value ?? '—'}
              subtext={
                topSource !== undefined
                  ? `${formatCompactNumber(topSource.events)} events (${formatPercent(topSource.share_pct)})`
                  : 'No UTM data'
              }
              tone="accent"
            />
            <StatCard
              icon={<Globe2 size={16} />}
              tone="info"
              label="Top Referrer"
              value={topReferrer?.value ?? '—'}
              subtext={
                topReferrer !== undefined
                  ? `${formatCompactNumber(topReferrer.events)} events (${formatPercent(topReferrer.share_pct)})`
                  : 'No referrer data'
              }
            />
            <StatCard
              icon={<PanelTop size={16} />}
              tone="warning"
              label="Top Landing Page"
              value={topLanding?.value ?? '—'}
              subtext={
                topLanding !== undefined
                  ? `${formatCompactNumber(topLanding.new_persons)} new users`
                  : 'No landing page data'
              }
            />
            <StatCard
              icon={<UserPlus size={16} />}
              label="New users"
              value={formatCompactNumber(totalNewPersons)}
              subtext={`${activeRows.length} distinct values`}
              tone="success"
            />
          </div>

          <div
            role="tablist"
            aria-label="Acquisition dimensions"
            className="rt-segmented max-w-full flex-wrap"
          >
            {ACQUISITION_TABS.map((tab) => {
              const selected = activeTab === tab.key
              const count = getTabRows(acquisitionQuery.data, tab.key).length
              return (
                <button
                  key={tab.key}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="rt-segmented-btn"
                  data-active={selected}
                  onClick={() => setActiveTab(tab.key)}
                >
                  {tab.label} ({count})
                </button>
              )
            })}
          </div>

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            <Card
              title="Top 10 Distribution"
              subtitle="Ranked by number of events"
              className="xl:col-span-5"
            >
              <HorizontalBarChart
                items={activeRows.map((row) => ({
                  label: row.value || '(direct / none)',
                  value: row.events,
                  sharePct: row.share_pct,
                }))}
                emptyMessage="No records for this attribution dimension."
              />
            </Card>

            <Card
              title="Attribution Breakdown"
              subtitle="Event volume and new users by channel"
              className="xl:col-span-7"
            >
              <DataTable
                data={activeRows}
                columns={columns}
                initialSorting={[{ id: 'events', desc: true }]}
                searchable
                searchPlaceholder="Filter values…"
                getRowId={(row, idx) => `${row.value}-${idx}`}
                emptyTitle="No attribution records found"
                emptyDescription="Capture pageviews with utm_source, utm_medium, or $referrer properties."
              />
            </Card>
          </div>
        </>
      )}
    </div>
  )
}
