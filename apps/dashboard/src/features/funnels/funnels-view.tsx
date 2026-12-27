import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation } from '@tanstack/react-query'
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
  Card,
  DataTable,
  DateRangePicker,
  ErrorBanner,
  FieldLabel,
  FunnelStepsChart,
  PageHeader,
  StatCard,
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
import { useApiClient, useProject } from '../../state'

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
  { label: '1 hour', seconds: 3_600 },
  { label: '24 hours', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
  { label: '14 days', seconds: 1_209_600 },
  { label: '30 days', seconds: 2_592_000 },
]

interface BreakdownRow {
  readonly breakdown_value: string
  readonly entered: number
  readonly completed: number
  readonly conversionRate: number
  readonly stepCounts: readonly number[]
}

const breakdownColumnHelper = createV9ColumnHelper<BreakdownRow>()

function parseFilterInputValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === 'null') return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed)
    if (Number.isFinite(num)) return num
  }
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return trimmed
    }
  }
  return trimmed
}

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
  const [validationMessages, setValidationMessages] = useState<readonly string[]>([])

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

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
      const rangeParams = dateRangeToQueryParams(dateRange)
      const parsedWindow = Number(value.windowSeconds)
      const trimmedBreakdown = value.breakdown.trim()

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
                ? { value: parseFilterInputValue(flt.value) }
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
        if (!mountedRef.current) {
          return
        }
      } catch {
        if (!mountedRef.current) {
          return
        }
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
            <span className="font-mono text-xs font-medium">{info.getValue() || '(empty)'}</span>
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
            <Badge tone="accent">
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

  return (
    <div className="space-y-6">
      <PageHeader
        title="Activation Funnels"
        subtitle="Measure multi-step conversion rates, drop-off bottlenecks, and time-to-convert distributions."
        actions={<DateRangePicker value={dateRange} onChange={setDateRange} />}
      />

      <Card
        title="Funnel Builder"
        subtitle="Define 2 to 16 steps with ordering rules, conversion windows, per-step property filters, and segment breakdowns"
      >
        <form
          onSubmit={(event) => {
            event.preventDefault()
            event.stopPropagation()
            void form.handleSubmit()
          }}
          className="space-y-5"
          noValidate
        >
          {validationMessages.length > 0 ? (
            <ErrorBanner
              title="Invalid funnel configuration"
              message={validationMessages.join(' • ')}
            />
          ) : null}

          <form.Field name="steps">
            {(stepsField) => {
              const steps = stepsField.state.value

              const updateStep = (idx: number, patch: Partial<FunnelStepDraft>) => {
                const next = steps.map((step, i) => (i === idx ? { ...step, ...patch } : step))
                stepsField.handleChange(next)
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
                stepsField.handleChange([
                  ...steps,
                  { event: '', name: '', filters: [] },
                ])
              }

              return (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                      Funnel Steps ({steps.length}/16)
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

                  {steps.map((step, idx) => (
                    <div
                      key={idx}
                      className="space-y-3 rounded-xl p-3.5"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span
                          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums"
                          style={{
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent-fg)',
                          }}
                        >
                          {idx + 1}
                        </span>

                        <input
                          type="text"
                          aria-label={`Step ${idx + 1} event`}
                          placeholder="Event name (e.g. checkout_completed)"
                          className="rt-input min-w-[200px] flex-1"
                          value={step.event}
                          onChange={(event) => updateStep(idx, { event: event.target.value })}
                        />

                        <input
                          type="text"
                          aria-label={`Step ${idx + 1} label`}
                          placeholder="Display label (optional)"
                          className="rt-input min-w-[160px] flex-1"
                          value={step.name}
                          onChange={(event) => updateStep(idx, { name: event.target.value })}
                        />

                        <div className="flex items-center gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Move step ${idx + 1} up`}
                            disabled={idx === 0}
                            onClick={() => moveStep(idx, -1)}
                          >
                            ↑
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Move step ${idx + 1} down`}
                            disabled={idx === steps.length - 1}
                            onClick={() => moveStep(idx, 1)}
                          >
                            ↓
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              updateStep(idx, {
                                filters: [
                                  ...step.filters,
                                  { key: '', type: 'event', operator: 'exact', value: '' },
                                ],
                              })
                            }
                          >
                            + Filter
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={`Remove step ${idx + 1}`}
                            disabled={steps.length <= 2}
                            onClick={() => removeStep(idx)}
                          >
                            Remove
                          </Button>
                        </div>
                      </div>

                      {step.filters.length > 0 ? (
                        <div className="space-y-2 pl-8">
                          {step.filters.map((flt, fIdx) => (
                            <div key={fIdx} className="flex flex-wrap items-center gap-2">
                              <select
                                aria-label={`Step ${idx + 1} filter ${fIdx + 1} scope`}
                                className="rt-input py-1 text-xs"
                                value={flt.type}
                                onChange={(event) => {
                                  const nextFilters = step.filters.map((item, fi) =>
                                    fi === fIdx
                                      ? { ...item, type: event.target.value as AnalyticsFilterScope }
                                      : item,
                                  )
                                  updateStep(idx, { filters: nextFilters })
                                }}
                              >
                                <option value="event">event</option>
                                <option value="person">person</option>
                                <option value="group">group</option>
                                <option value="cohort">cohort</option>
                              </select>
                              <input
                                type="text"
                                placeholder="Property key"
                                className="rt-input py-1 text-xs"
                                value={flt.key}
                                onChange={(event) => {
                                  const nextFilters = step.filters.map((item, fi) =>
                                    fi === fIdx ? { ...item, key: event.target.value } : item,
                                  )
                                  updateStep(idx, { filters: nextFilters })
                                }}
                              />
                              <select
                                aria-label={`Step ${idx + 1} filter ${fIdx + 1} operator`}
                                className="rt-input py-1 text-xs"
                                value={flt.operator}
                                onChange={(event) => {
                                  const nextFilters = step.filters.map((item, fi) =>
                                    fi === fIdx
                                      ? { ...item, operator: event.target.value as PropertyOperator }
                                      : item,
                                  )
                                  updateStep(idx, { filters: nextFilters })
                                }}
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
                                  placeholder="Value"
                                  className="rt-input py-1 text-xs"
                                  value={flt.value}
                                  onChange={(event) => {
                                    const nextFilters = step.filters.map((item, fi) =>
                                      fi === fIdx ? { ...item, value: event.target.value } : item,
                                    )
                                    updateStep(idx, { filters: nextFilters })
                                  }}
                                />
                              ) : null}
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  updateStep(idx, {
                                    filters: step.filters.filter((_, fi) => fi !== fIdx),
                                  })
                                }
                              >
                                ✕
                              </Button>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )
            }}
          </form.Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <form.Field name="orderType">
              {(field) => (
                <FieldLabel htmlFor="funnel-order" label="Step Order">
                  <select
                    id="funnel-order"
                    className="rt-input w-full"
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
                      className="rt-input w-full"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                    <div className="flex flex-wrap gap-1">
                      {WINDOW_PRESETS.map((preset) => (
                        <button
                          key={preset.seconds}
                          type="button"
                          onClick={() => field.handleChange(String(preset.seconds))}
                          className="rounded px-1.5 py-0.5 text-[11px]"
                          style={{
                            backgroundColor:
                              field.state.value === String(preset.seconds)
                                ? 'var(--accent-soft)'
                                : 'var(--bg-subtle)',
                            color:
                              field.state.value === String(preset.seconds)
                                ? 'var(--accent-fg)'
                                : 'var(--text-muted)',
                          }}
                        >
                          {preset.label}
                        </button>
                      ))}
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
                    type="text"
                    placeholder="Optional (e.g. utm_source)"
                    className="rt-input w-full"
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

            <div className="flex items-end">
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
          </div>
        </form>
      </Card>

      {funnelMutation.isError && funnelMutation.variables?.projectId === projectId ? (
        <ErrorBanner title="Funnel query failed" error={funnelMutation.error} />
      ) : null}

      {activeFunnelData !== undefined && derivedMetrics !== null ? (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard
              label="Overall Conversion"
              value={formatPercent(derivedMetrics.overallConversionRate, { isFraction: true })}
              subtext={`Order: ${activeFunnelData.order_type}`}
              tone="accent"
            />
            <StatCard
              label="Entered Step 1"
              value={formatCompactNumber(derivedMetrics.steps[0]?.count ?? 0)}
              subtext={derivedMetrics.steps[0]?.name ?? ''}
            />
            <StatCard
              label="Total Drop-Off"
              value={formatCompactNumber(derivedMetrics.totalDropOffCount)}
              subtext="Users who did not complete funnel"
              tone="warning"
            />
            <StatCard
              label="Biggest Drop-Off Step"
              value={biggestDropStep !== null ? biggestDropStep.name || biggestDropStep.event : 'None'}
              subtext={
                biggestDropStep !== null
                  ? `-${formatCompactNumber(biggestDropStep.dropOffCount)} users (${formatPercent(biggestDropStep.dropOffRate, { isFraction: true })})`
                  : 'Zero drop-off'
              }
              tone="danger"
            />
          </div>

          <Card title="Step-by-Step Conversion & Timing">
            <FunnelStepsChart steps={activeFunnelData.steps} metrics={derivedMetrics} />
          </Card>

          {breakdownRows.length > 0 ? (
            <Card title="Breakdown Comparison" subtitle="Conversion performance grouped by segment">
              <DataTable
                data={breakdownRows}
                columns={breakdownColumns}
                initialSorting={[{ id: 'conversionRate', desc: true }]}
                getRowId={(row, idx) => `${row.breakdown_value}-${idx}`}
              />
            </Card>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
