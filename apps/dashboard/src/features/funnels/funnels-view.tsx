import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery } from '@tanstack/react-query'
import type {
  AnalyticsFilterScope,
  AnalyticsPropertyFilter,
  BreakdownType,
  FunnelBreakdownResult,
  FunnelOrderType,
  FunnelPostRequest,
  PropertyOperator,
} from '../../api'
import {
  Badge,
  Button,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  FunnelStepsChart,
  createDefaultDateRange,
  createV9ColumnHelper,
  dateRangeToQueryParams,
} from '../../components'
import type { DateRangeValue } from '../../components'
import {
  PROPERTY_OPERATORS,
  deriveFunnelMetrics,
  formatCompactNumber,
  formatPercent,
  validateFunnelRequest,
} from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'
import {
  EventCombobox,
  PropertyFilterBuilder,
  WorkspaceSplitLayout,
  parseFilterScalarValue,
  serializeAnalyticsFilters,
} from '../analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'

interface StepFilterDraft {
  readonly key: string
  readonly type: AnalyticsFilterScope
  readonly operator: PropertyOperator
  readonly value: string
}

interface FunnelStepDraft {
  readonly event: string
  readonly name: string
  readonly filters: readonly StepFilterDraft[]
}

const WINDOW_PRESETS: readonly { readonly label: string; readonly seconds: number }[] = [
  { label: '1h', seconds: 3_600 },
  { label: '24h', seconds: 86_400 },
  { label: '7d', seconds: 604_800 },
  { label: '14d', seconds: 1_209_600 },
  { label: '30d', seconds: 2_592_000 },
]

interface BreakdownRow {
  readonly breakdown_value: string
  readonly entered: number
  readonly completed: number
  readonly conversionRate: number
  readonly stepCounts: readonly number[]
}

const breakdownColumnHelper = createV9ColumnHelper<BreakdownRow>()

export function FunnelsView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) {
    return null
  }
  return <FunnelsViewContent key={activeProjectId} projectId={activeProjectId} />
}

interface FunnelsViewContentProps {
  readonly projectId: number
}

function FunnelsViewContent({ projectId }: FunnelsViewContentProps) {
  const api = useApiClient()
  const [dateRange, setDateRange] = useState<DateRangeValue>(() => createDefaultDateRange('-30d'))
  const [globalFilters, setGlobalFilters] = useState<readonly PropertyFilterDraft[]>([])
  const [groupAggregation, setGroupAggregation] = useState('')
  const [validationMessages, setValidationMessages] = useState<readonly string[]>([])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const rangeParams = useMemo(() => dateRangeToQueryParams(dateRange), [dateRange])

  const overviewQuery = useQuery({
    queryKey: queryKeys.overview(projectId, rangeParams),
    queryFn: ({ signal }) => api.getOverview(projectId, rangeParams, { signal }),
    staleTime: 30_000,
  })

  const topEventSuggestions = useMemo(
    () => (overviewQuery.data?.top_events ?? []).map((row) => row.event),
    [overviewQuery.data?.top_events],
  )

  const funnelMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      payload,
    }: {
      readonly projectId: number
      readonly payload: FunnelPostRequest
    }) => api.queryFunnel(targetProjectId, payload),
  })

  const form = useForm({
    defaultValues: {
      steps: [
        { event: '$pageview', name: 'Visited App', filters: [] },
        { event: 'signup', name: 'Signed Up', filters: [] },
      ] as readonly FunnelStepDraft[],
      orderType: 'ordered' as FunnelOrderType,
      windowSeconds: '604800',
      breakdown: '',
      breakdownType: 'event' as BreakdownType,
    },
    onSubmit: async ({ value }) => {
      const parsedWindow = Number(value.windowSeconds)
      const trimmedBreakdown = value.breakdown.trim()
      const serializedGlobalFilters = serializeAnalyticsFilters(globalFilters)
      const groupIdx = groupAggregation === '' ? undefined : Number(groupAggregation)

      const payload: FunnelPostRequest = {
        ...rangeParams,
        steps: value.steps.map((step) => {
          const validFilters: AnalyticsPropertyFilter[] = step.filters
            .filter((flt) => flt.key.trim().length > 0)
            .map((flt) => ({
              key: flt.key.trim(),
              type: flt.type,
              operator: flt.operator,
              ...(flt.operator !== 'is_set' && flt.operator !== 'is_not_set'
                ? { value: parseFilterScalarValue(flt.value) }
                : {}),
            }))
          const trimmedName = step.name.trim()
          return {
            event: step.event.trim(),
            ...(trimmedName.length > 0 ? { name: trimmedName } : {}),
            ...(validFilters.length > 0 ? { filters: validFilters } : {}),
          }
        }),
        order_type: value.orderType,
        window_seconds: parsedWindow,
        ...(trimmedBreakdown.length > 0
          ? { breakdown: trimmedBreakdown, breakdown_type: value.breakdownType }
          : {}),
        ...(serializedGlobalFilters.length > 0 ? { filters: serializedGlobalFilters } : {}),
        ...(groupIdx !== undefined && Number.isInteger(groupIdx) && groupIdx >= 0 && groupIdx <= 4
          ? { aggregation_group_type_index: groupIdx }
          : {}),
      }

      const check = validateFunnelRequest(payload)
      if (!check.valid) {
        if (mountedRef.current) {
          setValidationMessages(check.errors.map((issue) => `${issue.field}: ${issue.message}`))
        }
        return
      }
      if (mountedRef.current) {
        setValidationMessages([])
      }
      try {
        await funnelMutation.mutateAsync({ projectId, payload })
      } catch {
        // Error surfaced via funnelMutation.isError / ErrorBanner
      }
    },
  })

  const activeFunnelData =
    funnelMutation.data !== undefined && funnelMutation.variables?.projectId === projectId
      ? funnelMutation.data
      : undefined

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
            <Badge tone="neutral">
              {formatPercent(info.getValue(), { isFraction: true })}
            </Badge>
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

  const inspectorPanel = (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        event.stopPropagation()
        void form.handleSubmit()
      }}
      className="flex h-full min-h-0 flex-col"
      noValidate
    >
      <div
        className="flex shrink-0 items-center justify-between border-b px-4 py-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <h2 className="text-xs font-semibold tracking-wider uppercase" style={{ color: 'var(--text-primary)' }}>
          Funnel Builder
        </h2>
        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          2–16 steps
        </span>
      </div>

      <div className="rt-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-4">
        {validationMessages.length > 0 ? (
          <ErrorBanner
            title="Invalid funnel configuration"
            message={validationMessages.join(' · ')}
          />
        ) : null}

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
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className="text-[11px] font-semibold tracking-wider uppercase"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    Steps ({steps.length}/16)
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={steps.length >= 16}
                    onClick={addStep}
                  >
                    + Add Step
                  </Button>
                </div>

                <div className="space-y-2">
                  {steps.map((step, idx) => (
                    <div
                      key={idx}
                      className="space-y-2 rounded-md p-2.5"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-2">
                          <span
                            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[11px] font-semibold tabular-nums"
                            style={{
                              backgroundColor: 'var(--bg-subtle)',
                              border: '1px solid var(--border-default)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            {idx + 1}
                          </span>
                          <span
                            className="text-xs font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            Step {idx + 1}
                          </span>
                        </div>
                        <div className="flex items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={`Move step ${idx + 1} up`}
                            disabled={idx === 0}
                            onClick={() => moveStep(idx, -1)}
                            className="rt-btn-ghost rounded px-1.5 py-0.5 text-xs disabled:opacity-35"
                          >
                            ↑
                          </button>
                          <button
                            type="button"
                            aria-label={`Move step ${idx + 1} down`}
                            disabled={idx === steps.length - 1}
                            onClick={() => moveStep(idx, 1)}
                            className="rt-btn-ghost rounded px-1.5 py-0.5 text-xs disabled:opacity-35"
                          >
                            ↓
                          </button>
                          <button
                            type="button"
                            aria-label={`Add filter to step ${idx + 1}`}
                            onClick={() =>
                              updateStep(idx, {
                                filters: [
                                  ...step.filters,
                                  { key: '', type: 'event', operator: 'exact', value: '' },
                                ],
                              })
                            }
                            className="rt-btn-ghost rounded px-1.5 py-0.5 text-[11px]"
                            title="Add step filter"
                          >
                            + Filter
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove step ${idx + 1}`}
                            disabled={steps.length <= 2}
                            onClick={() => removeStep(idx)}
                            className="rt-btn-ghost rounded p-1 disabled:opacity-35"
                            title="Remove step"
                          >
                            <svg
                              width="12"
                              height="12"
                              viewBox="0 0 16 16"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.6"
                              strokeLinecap="round"
                              aria-hidden="true"
                            >
                              <path d="M4 4l8 8M12 4l-8 8" />
                            </svg>
                          </button>
                        </div>
                      </div>

                      <EventCombobox
                        ariaLabel={`Step ${idx + 1} event`}
                        placeholder="Event name (e.g. checkout_completed)…"
                        value={step.event}
                        onChange={(val) => updateStep(idx, { event: val })}
                        suggestions={topEventSuggestions}
                      />

                      <input
                        type="text"
                        aria-label={`Step ${idx + 1} label`}
                        name={`funnel-step-label-${idx}`}
                        autoComplete="off"
                        placeholder="Display label (optional)…"
                        className="rt-input w-full py-1 text-xs"
                        value={step.name}
                        onChange={(event) => updateStep(idx, { name: event.target.value })}
                      />

                      {step.filters.length > 0 ? (
                        <div className="space-y-1.5 border-t pt-2" style={{ borderColor: 'var(--border-subtle)' }}>
                          {step.filters.map((flt, fIdx) => (
                            <div key={fIdx} className="space-y-1">
                              <div className="flex min-w-0 items-center gap-1">
                                <select
                                  aria-label={`Step ${idx + 1} filter ${fIdx + 1} scope`}
                                  className="rt-input w-20 shrink-0 py-1 text-[11px]"
                                  value={flt.type}
                                  onChange={(event) =>
                                    updateStep(idx, {
                                      filters: step.filters.map((item, fi) =>
                                        fi === fIdx
                                          ? {
                                              ...item,
                                              type: event.target.value as AnalyticsFilterScope,
                                            }
                                          : item,
                                      ),
                                    })
                                  }
                                >
                                  <option value="event">event</option>
                                  <option value="person">person</option>
                                  <option value="group">group</option>
                                  <option value="cohort">cohort</option>
                                </select>
                                <input
                                  type="text"
                                  autoComplete="off"
                                  spellCheck={false}
                                  placeholder="Property key…"
                                  className="rt-input min-w-0 flex-1 py-1 font-mono text-xs"
                                  value={flt.key}
                                  onChange={(event) =>
                                    updateStep(idx, {
                                      filters: step.filters.map((item, fi) =>
                                        fi === fIdx ? { ...item, key: event.target.value } : item,
                                      ),
                                    })
                                  }
                                />
                                <button
                                  type="button"
                                  aria-label={`Remove step ${idx + 1} filter ${fIdx + 1}`}
                                  onClick={() =>
                                    updateStep(idx, {
                                      filters: step.filters.filter((_, fi) => fi !== fIdx),
                                    })
                                  }
                                  className="rt-btn-ghost shrink-0 rounded p-1"
                                >
                                  <svg
                                    width="11"
                                    height="11"
                                    viewBox="0 0 16 16"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.6"
                                    strokeLinecap="round"
                                    aria-hidden="true"
                                  >
                                    <path d="M4 4l8 8M12 4l-8 8" />
                                  </svg>
                                </button>
                              </div>
                              <div className="flex min-w-0 items-center gap-1">
                                <select
                                  aria-label={`Step ${idx + 1} filter ${fIdx + 1} operator`}
                                  className="rt-input w-24 shrink-0 py-1 text-[11px]"
                                  value={flt.operator}
                                  onChange={(event) =>
                                    updateStep(idx, {
                                      filters: step.filters.map((item, fi) =>
                                        fi === fIdx
                                          ? {
                                              ...item,
                                              operator: event.target.value as PropertyOperator,
                                            }
                                          : item,
                                      ),
                                    })
                                  }
                                >
                                  {PROPERTY_OPERATORS.map((op) => (
                                    <option key={op} value={op}>
                                      {op}
                                    </option>
                                  ))}
                                </select>
                                {flt.operator !== 'is_set' && flt.operator !== 'is_not_set' ? (
                                  <input
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    placeholder="Value…"
                                    className="rt-input min-w-0 flex-1 py-1 font-mono text-xs"
                                    value={flt.value}
                                    onChange={(event) =>
                                      updateStep(idx, {
                                        filters: step.filters.map((item, fi) =>
                                          fi === fIdx
                                            ? { ...item, value: event.target.value }
                                            : item,
                                        ),
                                      })
                                    }
                                  />
                                ) : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            )
          }}
        </form.Field>

        <div className="border-t pt-4" style={{ borderColor: 'var(--border-subtle)' }}>
          <PropertyFilterBuilder
            projectId={projectId}
            filters={globalFilters}
            onChange={setGlobalFilters}
            emptyHint="Apply filters across all funnel steps."
          />
        </div>

        <div
          className="space-y-3 border-t pt-4"
          style={{ borderColor: 'var(--border-subtle)' }}
        >
          <span
            className="block text-[11px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--text-muted)' }}
          >
            Settings
          </span>

          <form.Field name="orderType">
            {(field) => (
              <FieldLabel htmlFor="funnel-order" label="Step Order">
                <select
                  id="funnel-order"
                  className="rt-input w-full py-1 text-xs"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value as FunnelOrderType)}
                >
                  <option value="ordered">Ordered (sequential)</option>
                  <option value="strict">Strict (consecutive)</option>
                  <option value="unordered">Unordered (any order)</option>
                </select>
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="windowSeconds">
            {(field) => (
              <FieldLabel htmlFor="funnel-window" label="Conversion Window (seconds)">
                <div className="space-y-1.5">
                  <input
                    id="funnel-window"
                    type="number"
                    min={1}
                    className="rt-input w-full py-1 font-mono text-xs tabular-nums"
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                  />
                  <div className="flex flex-wrap gap-1">
                    {WINDOW_PRESETS.map((preset) => {
                      const active = field.state.value === String(preset.seconds)
                      return (
                        <button
                          key={preset.seconds}
                          type="button"
                          onClick={() => field.handleChange(String(preset.seconds))}
                          className="rounded px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: active ? 'var(--bg-hover)' : 'var(--bg-subtle)',
                            border: active
                              ? '1px solid var(--border-strong)'
                              : '1px solid var(--border-subtle)',
                            color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                        >
                          {preset.label}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="breakdown">
            {(field) => (
              <FieldLabel htmlFor="funnel-breakdown" label="Breakdown Property">
                <input
                  id="funnel-breakdown"
                  name="funnel-breakdown"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Optional (e.g. utm_source)…"
                  className="rt-input w-full py-1 font-mono text-xs"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="breakdownType">
            {(field) => (
              <FieldLabel htmlFor="funnel-breakdown-type" label="Breakdown Scope">
                <select
                  id="funnel-breakdown-type"
                  className="rt-input w-full py-1 text-xs"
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

          <FieldLabel htmlFor="funnel-group-agg" label="Count By">
            <select
              id="funnel-group-agg"
              className="rt-input w-full py-1 text-xs"
              value={groupAggregation}
              onChange={(event) => setGroupAggregation(event.target.value)}
            >
              <option value="">Unique users</option>
              {[0, 1, 2, 3, 4].map((idx) => (
                <option key={idx} value={String(idx)}>
                  Group type {idx}
                </option>
              ))}
            </select>
          </FieldLabel>
        </div>
      </div>

      <div
        className="shrink-0 border-t p-3"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <form.Subscribe selector={(state) => state.isSubmitting}>
          {(isSubmitting) => (
            <Button
              type="submit"
              variant="primary"
              loading={isSubmitting || funnelMutation.isPending}
              className="w-full"
            >
              Run Funnel
            </Button>
          )}
        </form.Subscribe>
      </div>
    </form>
  )

  return (
    <WorkspaceSplitLayout inspector={inspectorPanel} inspectorLabel="Funnel query builder">
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2.5"
        style={{ borderColor: 'var(--border-subtle)' }}
      >
        <h1 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
          Activation Funnels
        </h1>
        <DateRangePicker value={dateRange} onChange={setDateRange} />
      </div>

      <div className="min-w-0 flex-1 space-y-5 p-5">
        {funnelMutation.isError && funnelMutation.variables?.projectId === projectId ? (
          <ErrorBanner title="Funnel query failed" error={funnelMutation.error} />
        ) : null}

        {activeFunnelData !== undefined && derivedMetrics !== null ? (
          <>
            <div className="rt-surface overflow-hidden rounded-lg">
              <div
                className="grid grid-cols-2 divide-x divide-y lg:grid-cols-4 lg:divide-y-0"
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
                    className="min-w-0 px-4 py-3"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <div
                      className="text-[11px] font-medium"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {kpi.label}
                    </div>
                    <div
                      className={
                        kpi.isText
                          ? 'mt-1 text-sm leading-snug font-semibold break-words'
                          : 'mt-0.5 truncate font-mono text-lg font-semibold tabular-nums'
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
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                  Step-by-Step Conversion & Timing
                </h2>
                <span className="font-mono text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                  {activeFunnelData.order_type} · {activeFunnelData.window_seconds}s window
                </span>
              </div>
              <FunnelStepsChart steps={activeFunnelData.steps} metrics={derivedMetrics} />
            </section>

            {breakdownRows.length > 0 ? (
              <section className="rt-surface space-y-3 rounded-lg p-4">
                <div>
                  <h2 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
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
        ) : (
          <div
            className="flex flex-col items-center justify-center gap-3 rounded-lg px-6 py-14 text-center"
            style={{
              border: '1px dashed var(--border-default)',
              backgroundColor: 'var(--bg-surface)',
            }}
          >
            <svg
              width="200"
              height="72"
              viewBox="0 0 200 72"
              fill="none"
              aria-hidden="true"
            >
              <rect x="8" y="10" width="52" height="52" rx="4" fill="var(--bg-subtle)" stroke="var(--border-default)" />
              <rect x="74" y="24" width="52" height="38" rx="4" fill="var(--bg-subtle)" stroke="var(--border-default)" />
              <rect x="140" y="38" width="52" height="24" rx="4" fill="var(--bg-subtle)" stroke="var(--border-default)" />
            </svg>
            <div className="space-y-1">
              <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
                Build your funnel to measure conversion
              </p>
              <p className="mx-auto max-w-sm text-xs" style={{ color: 'var(--text-muted)' }}>
                Configure 2 to 16 steps, conversion windows, and breakdowns in the right panel, then click Run Funnel.
              </p>
            </div>
          </div>
        )}
      </div>
    </WorkspaceSplitLayout>
  )
}
