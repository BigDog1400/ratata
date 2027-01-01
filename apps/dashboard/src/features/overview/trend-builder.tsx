import { useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, Filter, ListTree, Plus, X } from 'lucide-react'
import type { BreakdownType, CursorPage, EventRecord, TrendsMath } from '../../api'
import { Button, CHART_SERIES_PALETTE, dateRangeToQueryParams } from '../../components'
import { queryKeys, useApiClient } from '../../state'
import {
  createPropertyFilterDraft,
  ProjectEventCombobox,
  PropertyFilterBuilder,
} from '../analytics/query-builder-controls'
import type { TrendMetric, TrendSettings } from './saved-trends'
import { createMetric, MEASUREMENTS, metricLetter, needsProperty } from './trend-query'

function propertySuggestions(page: CursorPage<EventRecord>) {
  const numeric = new Set<string>()
  const values = new Map<string, Set<string>>()
  for (const event of page.items) {
    for (const [name, value] of Object.entries(event.properties)) {
      const options = values.get(name) ?? new Set<string>()
      values.set(name, options)
      if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'boolean')
        continue
      const text = String(value).trim()
      if (!text) continue
      options.add(text)
      // The metrics API also accepts numbers stored as strings.
      if (Number.isFinite(Number(text))) numeric.add(name)
    }
  }
  return { names: [...values.keys()].sort(), numeric: [...numeric].sort(), values }
}

interface TrendBuilderProps {
  readonly projectId: number
  readonly settings: TrendSettings
  readonly suggestions: readonly string[]
  readonly onChange: (patch: Partial<TrendSettings>) => void
  readonly onSubmit: () => void
  readonly autoFocus?: boolean
  readonly sampleEvent?: string
}

export function TrendBuilder({
  projectId,
  settings,
  suggestions,
  onChange,
  onSubmit,
  autoFocus,
  sampleEvent,
}: TrendBuilderProps) {
  const { metrics, filters, breakdown, breakdownType } = settings
  const [newMetricId, setNewMetricId] = useState<string>()
  const [showBreakdown, setShowBreakdown] = useState(!!breakdown)
  const listId = useId()
  const api = useApiClient()

  const cohorts = useQuery({
    queryKey: queryKeys.cohorts(projectId),
    queryFn: ({ signal }) => api.listCohorts(projectId, { signal }),
    enabled: showBreakdown && breakdownType === 'cohort',
    staleTime: 30_000,
  })

  const sampleParams = {
    ...dateRangeToQueryParams(settings.dateRange),
    ...(sampleEvent ? { event: sampleEvent } : {}),
    limit: 30,
  }
  const properties = useQuery({
    queryKey: queryKeys.events(projectId, sampleParams),
    queryFn: ({ signal }) => api.listEvents(projectId, sampleParams, { signal }),
    enabled:
      (showBreakdown && breakdownType === 'event') ||
      filters.some((f) => f.type === 'event') ||
      metrics.some((m) => needsProperty(m.math)),
    select: propertySuggestions,
    staleTime: 60_000,
    retry: false,
  })

  const updateMetric = (index: number, patch: Partial<TrendMetric>) => {
    onChange({
      metrics: metrics.map((metric, i) => (i === index ? { ...metric, ...patch } : metric)),
    })
  }

  return (
    <form
      aria-label="Chart query"
      className="space-y-2.5"
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <datalist id={listId}>
        {properties.data?.names.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <datalist id={`${listId}-numeric`}>
        {properties.data?.numeric.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2.5">
        <div className="@container min-w-0 flex-[1_1_390px] space-y-2">
          {metrics.map((metric, index) => {
            const letter = metricLetter(index)
            const suffix = index === 0 ? '' : `-${letter}`
            return (
              <div
                key={metric.id}
                className="rt-metric-row flex min-w-0 flex-wrap items-center gap-2"
              >
                <div className="flex min-w-0 flex-[1_1_145px] items-center gap-2 sm:max-w-[300px]">
                  <span
                    className="grid size-6 shrink-0 place-items-center rounded-md text-xs font-semibold text-white"
                    style={{
                      backgroundColor:
                        index === 0
                          ? CHART_SERIES_PALETTE[0]
                          : `color-mix(in srgb, ${CHART_SERIES_PALETTE[index]} 72%, black)`,
                    }}
                  >
                    {letter}
                  </span>
                  <ProjectEventCombobox
                    projectId={projectId}
                    id={`trend-event${suffix}`}
                    ariaLabel={`Metric ${letter} event`}
                    autoFocus={index === 0 ? autoFocus : metric.id === newMetricId}
                    value={metric.event}
                    onChange={(value) => updateMetric(index, { event: value })}
                    allowEmpty
                    placeholder="All events"
                    suggestions={suggestions}
                    className="[&_input]:placeholder:!text-[var(--text-primary)] [&_ul]:min-w-[min(16rem,calc(100vw-6rem))]"
                  />
                </div>
                <div className="relative min-w-0 flex-[1_1_112px] @min-[300px]:max-w-[122px] @min-[390px]:max-w-[158px]">
                  <select
                    id={`trend-math${suffix}`}
                    aria-label={`Metric ${letter} measurement`}
                    value={metric.math}
                    className="rt-input w-full appearance-none !pr-7"
                    onChange={(e) => updateMetric(index, { math: e.target.value as TrendsMath })}
                  >
                    {Object.entries(MEASUREMENTS).map(([key, name]) => (
                      <option key={key} value={key}>
                        {name}
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    size={14}
                    className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-[var(--text-muted)]"
                  />
                </div>
                {needsProperty(metric.math) && (
                  <input
                    id={`trend-math-prop${suffix}`}
                    list={`${listId}-numeric`}
                    aria-label={`Metric ${letter} numeric property`}
                    className="rt-input min-w-0 flex-[1_1_130px] sm:max-w-52"
                    autoComplete="off"
                    placeholder="Numeric property"
                    value={metric.mathProperty}
                    onChange={(e) => updateMetric(index, { mathProperty: e.target.value })}
                  />
                )}
                {metric.math === 'unique_groups' && (
                  <select
                    id={`trend-group${suffix}`}
                    aria-label={`Metric ${letter} group type`}
                    className="rt-input min-w-0"
                    value={metric.groupIndex}
                    onChange={(e) => updateMetric(index, { groupIndex: e.target.value })}
                  >
                    {[0, 1, 2, 3, 4].map((n) => (
                      <option key={n} value={n}>
                        Group {n}
                      </option>
                    ))}
                  </select>
                )}
                {metrics.length > 1 && (
                  <button
                    type="button"
                    className="rt-icon-btn rt-btn-ghost"
                    aria-label={`Remove metric ${letter}`}
                    onClick={() => onChange({ metrics: metrics.filter((_, i) => i !== index) })}
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-[380px]:gap-1">
          {metrics.length < 5 && (
            <Button
              variant="ghost"
              aria-label="Add metric"
              size="sm"
              className="!text-[var(--accent-fg)] max-sm:mr-auto max-sm:!px-1"
              onClick={() => {
                const metric = createMetric(`metric-${Date.now()}`)
                setNewMetricId(metric.id)
                onChange({ metrics: [...metrics, metric] })
              }}
            >
              <Plus size={15} />
              <span className="max-[380px]:hidden">Add metric</span>
              <span className="min-[380px]:hidden">Metric</span>
            </Button>
          )}
          <Button
            size="sm"
            onClick={() => onChange({ filters: [...filters, createPropertyFilterDraft()] })}
          >
            <Filter size={14} />
            Filter{filters.length ? ` (${filters.length})` : ''}
          </Button>
          <Button
            size="sm"
            aria-expanded={showBreakdown}
            onClick={() => {
              if (showBreakdown) onChange({ breakdown: '', breakdownType: 'event' })
              setShowBreakdown(!showBreakdown)
            }}
          >
            <ListTree size={15} />
            Breakdown
          </Button>
        </div>
      </div>

      {filters.length > 0 && (
        <PropertyFilterBuilder
          hideHeader
          projectId={projectId}
          propertyListId={listId}
          propertyValues={properties.data?.values}
          filters={filters}
          onChange={(next) => onChange({ filters: next })}
        />
      )}
      {showBreakdown && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-[var(--bg-elevated)] p-2">
          <span className="px-1 text-xs font-medium text-[var(--text-secondary)]">
            Break down by
          </span>
          <select
            aria-label="Breakdown scope"
            className="rt-input"
            value={breakdownType}
            onChange={(e) =>
              onChange({ breakdownType: e.target.value as BreakdownType, breakdown: '' })
            }
          >
            <option value="event">Event</option>
            <option value="person">Person</option>
            <option value="group">Group</option>
            <option value="cohort">Cohort</option>
          </select>
          {breakdownType === 'cohort' ? (
            <select
              id="trend-breakdown"
              aria-label="Breakdown cohort"
              className="rt-input min-w-0 flex-1"
              value={breakdown}
              onChange={(e) => onChange({ breakdown: e.target.value })}
            >
              <option value="">{cohorts.isPending ? 'Loading cohorts…' : 'Select a cohort'}</option>
              {cohorts.data?.cohorts.map((cohort) => (
                <option key={cohort.id} value={cohort.id}>
                  {cohort.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="trend-breakdown"
              aria-label="Breakdown property"
              autoComplete="off"
              placeholder="Property name"
              list={breakdownType === 'event' ? listId : undefined}
              className="rt-input min-w-0 flex-[1_1_144px]"
              value={breakdown}
              onChange={(e) => onChange({ breakdown: e.target.value })}
            />
          )}
          <button
            type="button"
            aria-label="Remove breakdown"
            className="rt-icon-btn rt-btn-ghost"
            onClick={() => {
              setShowBreakdown(false)
              onChange({ breakdown: '', breakdownType: 'event' })
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
    </form>
  )
}
