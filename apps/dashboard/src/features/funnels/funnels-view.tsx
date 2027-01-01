import { useMemo, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import {
  currentRange,
  funnelRequest,
  useFunnelResult,
  WINDOW_PRESETS,
  windowLabel,
} from '../reports/report-settings'
import type { FunnelSettings, FunnelStepDraft } from '../reports/report-settings'
import type { EditorProps } from '../reports/report-navigation'
import { SaveReportButton } from '../reports/save-report'
import { ArrowDown, ArrowUp, Filter, SlidersHorizontal, X } from 'lucide-react'
import type { BreakdownType, FunnelBreakdownResult, FunnelOrderType } from '../../api'
import {
  Badge,
  Button,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  FunnelStepsChart,
  LoadingState,
  PageHeader,
  createV9ColumnHelper,
} from '../../components'
import type { DateRangeValue } from '../../components'
import {
  deriveFunnelMetrics,
  formatCompactNumber,
  formatPercent,
  validateFunnelRequest,
} from '../../lib'
import {
  ProjectEventCombobox,
  PropertyFilterBuilder,
  createPropertyFilterDraft,
} from '../analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'

import { useActivity } from '../analytics/use-activity'

interface BreakdownRow {
  readonly breakdown_value: string
  readonly entered: number
  readonly completed: number
  readonly conversionRate: number
  readonly stepCounts: readonly number[]
}

const breakdownColumnHelper = createV9ColumnHelper<BreakdownRow>()

export function FunnelsView(props: EditorProps<'funnel'>) {
  const { projectId, report } = props
  const [initial] = useState(() => {
    const saved = report?.settings
    if (!saved) return undefined
    return {
      ...saved,
      dateRange: currentRange(saved.dateRange),
      filters: saved.filters.map(createPropertyFilterDraft),
      steps: saved.steps.map((step) => ({
        ...step,
        filters: step.filters.map(createPropertyFilterDraft),
      })),
    }
  })
  const [dateRange, setDateRange] = useState<DateRangeValue>(
    () => initial?.dateRange ?? currentRange(props.board?.dateRange),
  )
  const [globalFilters, setGlobalFilters] = useState<readonly PropertyFilterDraft[]>(
    initial?.filters ?? [],
  )
  const [groupAggregation, setGroupAggregation] = useState(initial?.groupAggregation ?? '')
  const [validationMessages, setValidationMessages] = useState<readonly string[]>([])
  const [submitted, setSubmitted] = useState<FunnelSettings | undefined>(initial)
  const funnel = useFunnelResult(projectId, submitted)
  const { overview, eventNames, entryEvent } = useActivity(projectId, dateRange)
  const nextEvent = eventNames.find((name) => name !== entryEvent)
  const [customWindow, setCustomWindow] = useState(
    () =>
      !!initial && !WINDOW_PRESETS.some((item) => item.seconds === Number(initial.windowSeconds)),
  )
  const form = useForm({
    listeners: { onChange: () => setSubmitted(undefined) },
    defaultValues: {
      steps:
        initial?.steps ??
        ([
          { event: entryEvent, name: '', filters: [] },
          { event: nextEvent ?? '', name: '', filters: [] },
        ] as readonly FunnelStepDraft[]),
      orderType: initial?.orderType ?? ('ordered' as FunnelOrderType),
      windowSeconds: initial?.windowSeconds ?? '604800',
      breakdown: initial?.breakdown ?? '',
      breakdownType: initial?.breakdownType ?? ('event' as BreakdownType),
    },
    onSubmit: ({ value }) => {
      const settings = { ...value, dateRange, filters: globalFilters, groupAggregation }
      const check = validateFunnelRequest(funnelRequest(settings))
      setValidationMessages(check.errors.map((issue) => `${issue.field}: ${issue.message}`))
      if (!check.valid) return
      if (submitted) void funnel.refetch()
      else setSubmitted(settings)
    },
  })

  const activeFunnelData = funnel.data
  const derivedMetrics = useMemo(
    () => (activeFunnelData !== undefined ? deriveFunnelMetrics(activeFunnelData.steps) : null),
    [activeFunnelData],
  )

  const breakdownRows = useMemo<readonly BreakdownRow[]>(() => {
    const breakdowns: readonly FunnelBreakdownResult[] = activeFunnelData?.breakdowns ?? []
    return breakdowns.map((item) => {
      const first = item.steps[0]?.count ?? 0
      const last = item.steps[item.steps.length - 1]?.count ?? 0
      return {
        breakdown_value: item.breakdown_value,
        entered: first,
        completed: last,
        conversionRate: first > 0 ? last / first : 0,
        stepCounts: item.steps.map((s) => s.count),
      }
    })
  }, [activeFunnelData?.breakdowns])

  const breakdownColumns = useMemo(
    () =>
      breakdownColumnHelper.columns([
        breakdownColumnHelper.accessor('breakdown_value', {
          header: 'Segment',
          cell: (info) => (
            <span className="font-mono text-xs font-medium" translate="no">
              {info.getValue() || '(empty)'}
            </span>
          ),
        }),
        breakdownColumnHelper.accessor('entered', {
          header: 'Step 1 Users',
          cell: (info) => (
            <span className="font-mono tabular-nums">{formatCompactNumber(info.getValue())}</span>
          ),
        }),
        breakdownColumnHelper.accessor('completed', {
          header: 'Converted',
          cell: (info) => (
            <span className="font-mono tabular-nums">{formatCompactNumber(info.getValue())}</span>
          ),
        }),
        breakdownColumnHelper.accessor('conversionRate', {
          header: 'Overall Conversion',
          cell: (info) => (
            <Badge tone="neutral">{formatPercent(info.getValue(), { isFraction: true })}</Badge>
          ),
        }),
      ]),
    [],
  )

  const biggestDropStep = useMemo(() => {
    if (derivedMetrics === null || derivedMetrics.biggestDropOffStepIndex === null) {
      return null
    }
    return (
      derivedMetrics.steps.find(
        (step) => step.stepIndex === derivedMetrics.biggestDropOffStepIndex,
      ) ?? null
    )
  }, [derivedMetrics])

  if (overview.isPending) return <LoadingState label="Loading project events…" />

  const changeFilters = (next: readonly PropertyFilterDraft[]) => {
    setGlobalFilters(next)
    setSubmitted(undefined)
  }

  return (
    <>
      <PageHeader
        title={report?.title ?? 'Funnels'}
        subtitle="See how many users complete each step and where they drop off."
        actions={
          <>
            <DateRangePicker
              value={dateRange}
              onChange={(next) => {
                setDateRange(next)
                setSubmitted(undefined)
              }}
            />
            {submitted && activeFunnelData ? (
              <SaveReportButton
                {...props}
                config={{ kind: 'funnel', settings: submitted }}
                defaultTitle={submitted.steps
                  .map((step) => step.name.trim() || step.event)
                  .join(' → ')}
              />
            ) : (
              <Button disabled title="Run the funnel to save this report">
                Save report
              </Button>
            )}
          </>
        }
      />
      <form
        className="rt-surface mb-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void form.handleSubmit()
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <h2 className="text-base font-semibold tracking-tight">Funnel Builder</h2>
          <Button
            size="sm"
            onClick={() => changeFilters([...globalFilters, createPropertyFilterDraft()])}
          >
            <Filter size={14} />
            Filter all steps
          </Button>
        </div>
        <div className="space-y-4 p-4 sm:p-5">
          {validationMessages.length > 0 && (
            <ErrorBanner
              title="Invalid funnel configuration"
              message={validationMessages.join(' · ')}
            />
          )}
          {globalFilters.length > 0 && (
            <PropertyFilterBuilder
              projectId={projectId}
              filters={globalFilters}
              onChange={changeFilters}
              hideHeader
            />
          )}
          <form.Field name="steps">
            {(stepsField) => {
              const steps = stepsField.state.value

              const updateStep = (idx: number, patch: Partial<FunnelStepDraft>) => {
                stepsField.handleChange(
                  steps.map((step, i) => (i === idx ? { ...step, ...patch } : step)),
                )
              }

              const moveStep = (idx: number, delta: -1 | 1) => {
                const target = idx + delta
                if (target < 0 || target >= steps.length) return
                const next = [...steps]
                const current = next[idx]!
                next[idx] = next[target]!
                next[target] = current
                stepsField.handleChange(next)
              }

              const removeStep = (idx: number) => {
                if (steps.length <= 2) return
                stepsField.handleChange(steps.filter((_, i) => i !== idx))
              }

              const addStep = () => {
                if (steps.length >= 16) return
                stepsField.handleChange([...steps, { event: '', name: '', filters: [] }])
              }

              return (
                <div className="space-y-3">
                  {steps.map((step, index) => (
                    <div key={index} className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex min-w-0 flex-[2_1_240px] items-center gap-3">
                          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[var(--accent-soft)] text-[13px] font-semibold text-[var(--accent-fg)]">
                            {index + 1}
                          </span>
                          <ProjectEventCombobox
                            projectId={projectId}
                            ariaLabel={`Step ${index + 1} event`}
                            id={`funnel-step-${index + 1}`}
                            placeholder="Select an event"
                            value={step.event}
                            suggestions={eventNames}
                            onChange={(event) => updateStep(index, { event })}
                          />
                        </div>
                        <input
                          className="rt-input min-w-0 flex-[1_1_130px]"
                          type="text"
                          autoComplete="off"
                          aria-label={`Step ${index + 1} name`}
                          placeholder="Step label (optional)"
                          value={step.name}
                          onChange={(event) => updateStep(index, { name: event.target.value })}
                        />
                        <div className="ml-auto flex items-center">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Add filter to step ${index + 1}`}
                            onClick={() =>
                              updateStep(index, {
                                filters: [...step.filters, createPropertyFilterDraft()],
                              })
                            }
                          >
                            <Filter size={14} />
                            <span className="hidden sm:inline">Filter</span>
                          </Button>
                          <button
                            type="button"
                            className="rt-btn-ghost rt-icon-btn disabled:opacity-30"
                            aria-label={`Move step ${index + 1} up`}
                            disabled={index === 0}
                            onClick={() => moveStep(index, -1)}
                          >
                            <ArrowUp size={15} />
                          </button>
                          <button
                            type="button"
                            className="rt-btn-ghost rt-icon-btn disabled:opacity-30"
                            aria-label={`Move step ${index + 1} down`}
                            disabled={index === steps.length - 1}
                            onClick={() => moveStep(index, 1)}
                          >
                            <ArrowDown size={15} />
                          </button>
                          <button
                            type="button"
                            className="rt-btn-ghost rt-icon-btn disabled:opacity-30"
                            aria-label={`Remove step ${index + 1}`}
                            disabled={steps.length <= 2}
                            onClick={() => removeStep(index)}
                          >
                            <X size={15} />
                          </button>
                        </div>
                      </div>
                      {step.filters.length > 0 && (
                        <PropertyFilterBuilder
                          projectId={projectId}
                          filters={step.filters}
                          onChange={(filters) => updateStep(index, { filters })}
                          advancedOperators
                          hideHeader
                          labelPrefix={`Step ${index + 1} filter`}
                        />
                      )}
                    </div>
                  ))}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="!text-[var(--accent-fg)]"
                    onClick={addStep}
                    disabled={steps.length >= 16}
                  >
                    + Add Step
                  </Button>
                </div>
              )
            }}
          </form.Field>

          <details className="group">
            <summary className="flex w-fit list-none items-center gap-2 text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent-fg)]">
              <SlidersHorizontal size={15} />
              Breakdown & counting
            </summary>
            <div className="mt-3 grid gap-3 rounded-lg bg-[var(--bg-elevated)] p-3 sm:grid-cols-3">
              <form.Field name="breakdownType">
                {(field) => (
                  <FieldLabel htmlFor="funnel-breakdown-type" label="Breakdown scope">
                    <select
                      id="funnel-breakdown-type"
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value as BreakdownType)}
                    >
                      <option value="event">Event property</option>
                      <option value="person">Person property</option>
                      <option value="group">Group property</option>
                      <option value="cohort">Cohort</option>
                    </select>
                  </FieldLabel>
                )}
              </form.Field>
              <form.Field name="breakdown">
                {(field) => (
                  <FieldLabel htmlFor="funnel-breakdown" label="Property or cohort ID">
                    <input
                      id="funnel-breakdown"
                      className="rt-input w-full"
                      autoComplete="off"
                      placeholder="e.g. utm_source"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </form.Field>
              <FieldLabel htmlFor="funnel-group-agg" label="Count by">
                <select
                  id="funnel-group-agg"
                  className="rt-input w-full"
                  value={groupAggregation}
                  onChange={(event) => {
                    setGroupAggregation(event.target.value)
                    setSubmitted(undefined)
                  }}
                >
                  <option value="">Unique users</option>
                  {[0, 1, 2, 3, 4].map((n) => (
                    <option key={n} value={n}>
                      Group type {n}
                    </option>
                  ))}
                </select>
              </FieldLabel>
            </div>
          </details>
        </div>
        <div className="flex flex-wrap items-end gap-3 border-t border-[var(--border-subtle)] p-4 sm:px-5">
          <form.Field name="orderType">
            {(field) => (
              <FieldLabel htmlFor="funnel-order" label="Step order">
                <select
                  id="funnel-order"
                  className="rt-input"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value as FunnelOrderType)}
                >
                  <option value="ordered">In order</option>
                  <option value="strict">Consecutive</option>
                  <option value="unordered">Any order</option>
                </select>
              </FieldLabel>
            )}
          </form.Field>
          <form.Field name="windowSeconds">
            {(field) => (
              <>
                <FieldLabel htmlFor="funnel-window" label="Conversion window">
                  <select
                    id="funnel-window"
                    className="rt-input"
                    value={customWindow ? 'custom' : field.state.value}
                    onChange={(event) => {
                      const next = event.target.value
                      setCustomWindow(next === 'custom')
                      if (next !== 'custom') field.handleChange(next)
                    }}
                  >
                    {WINDOW_PRESETS.map((p) => (
                      <option key={p.seconds} value={p.seconds}>
                        {p.label}
                      </option>
                    ))}
                    <option value="custom">Custom</option>
                  </select>
                </FieldLabel>
                {customWindow && (
                  <FieldLabel htmlFor="funnel-window-seconds" label="Seconds">
                    <input
                      type="number"
                      min="1"
                      id="funnel-window-seconds"
                      className="rt-input w-32"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </>
            )}
          </form.Field>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button
                type="submit"
                variant="primary"
                className="ml-auto max-sm:w-full"
                loading={isSubmitting || funnel.isFetching}
              >
                Run Funnel
              </Button>
            )}
          </form.Subscribe>
        </div>
      </form>

      <div className="min-w-0 space-y-5">
        {funnel.isError ? <ErrorBanner title="Funnel query failed" error={funnel.error} /> : null}

        {activeFunnelData !== undefined && derivedMetrics !== null ? (
          <>
            <div className="rt-surface overflow-hidden rounded-lg">
              <div
                className="grid grid-cols-2 gap-px bg-[var(--border-subtle)] lg:grid-cols-4"
                style={{ borderColor: 'var(--border-subtle)' }}
              >
                {[
                  {
                    label: 'Overall Conversion',
                    value: formatPercent(derivedMetrics.overallConversionRate, {
                      isFraction: true,
                    }),
                    subtext: `Order: ${activeFunnelData.order_type}`,
                    isText: false,
                  },
                  {
                    label: 'Entered Step 1',
                    value: formatCompactNumber(derivedMetrics.steps[0]?.count ?? 0),
                    subtext: derivedMetrics.steps[0]?.name ?? '',
                    isText: false,
                  },
                  {
                    label: 'Total Drop-Off',
                    value: formatCompactNumber(derivedMetrics.totalDropOffCount),
                    subtext: 'Did not complete funnel',
                    isText: false,
                  },
                  {
                    label: 'Biggest Drop-Off Step',
                    value:
                      biggestDropStep !== null
                        ? biggestDropStep.name || biggestDropStep.event
                        : 'None',
                    subtext:
                      biggestDropStep !== null
                        ? `-${formatCompactNumber(biggestDropStep.dropOffCount)} (${formatPercent(biggestDropStep.dropOffRate, { isFraction: true })})`
                        : 'Zero drop-off',
                    isText: true,
                  },
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    className="min-w-0 bg-[var(--bg-surface)] px-5 py-4"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                      {kpi.label}
                    </div>
                    <div
                      className={
                        kpi.isText
                          ? 'mt-1 text-sm leading-snug font-semibold break-words'
                          : 'mt-0.5 truncate text-lg font-semibold tabular-nums'
                      }
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {kpi.value}
                    </div>
                    {kpi.subtext ? (
                      <div
                        className="mt-0.5 truncate text-[11px]"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {kpi.subtext}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>

            <section className="rt-surface space-y-3 rounded-lg p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2
                  className="text-[16px] font-semibold tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  Step conversion
                </h2>
                <span className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {activeFunnelData.order_type} · {windowLabel(activeFunnelData.window_seconds)}
                </span>
              </div>
              <FunnelStepsChart steps={activeFunnelData.steps} metrics={derivedMetrics} />
            </section>

            {breakdownRows.length > 0 ? (
              <section className="rt-surface space-y-3 rounded-lg p-4">
                <div>
                  <h2
                    className="text-[16px] font-semibold tracking-tight"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    Breakdown Comparison
                  </h2>
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                    Conversion performance grouped by segment
                  </p>
                </div>
                <DataTable
                  data={breakdownRows}
                  columns={breakdownColumns}
                  initialSorting={[{ id: 'conversionRate', desc: true }]}
                  getRowId={(row, idx) => `${row.breakdown_value}-${idx}`}
                />
              </section>
            ) : null}
          </>
        ) : null}
      </div>
    </>
  )
}
