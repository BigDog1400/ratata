import { Filter, SlidersHorizontal } from 'lucide-react'
import { currentRange, retentionRequest, useRetentionResult } from '../reports/report-settings'
import type { RetentionSettings } from '../reports/report-settings'
import type { EditorProps } from '../reports/report-navigation'
import { SaveReportButton } from '../reports/save-report'
import { RetentionCurve, periodPrefix } from './retention-curve'
import { useActivity } from '../analytics/use-activity'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CohortLogic,
  CohortRecord,
  CohortRule,
  CountOp,
  CreateCohortInput,
  PropertyOperator,
  RetentionType,
  RetentionWindowType,
  TimeInterval,
} from '../../api'
import {
  Badge,
  Button,
  Card,
  DateRangePicker,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  Modal,
  extractErrorMessage,
} from '../../components'
import type { DateRangeValue } from '../../components'
import {
  PROPERTY_OPERATORS,
  computeRetentionHeatmap,
  formatCompactNumber,
  formatPercent,
  validateCohortInput,
  validateRetentionRequest,
} from '../../lib'
import { queryKeys, useApiClient } from '../../state'
import {
  ProjectEventCombobox,
  PropertyFilterBuilder,
  createPropertyFilterDraft,
} from '../analytics/query-builder-controls'
import type { PropertyFilterDraft } from '../analytics/query-builder-controls'

type CohortRuleType = CohortRule['type']

interface CohortRuleDraft {
  readonly type: CohortRuleType
  readonly propertyKey: string
  readonly propertyOperator: PropertyOperator
  readonly propertyValue: string
  readonly propertyNegation: boolean
  readonly event: string
  readonly countOp: CountOp
  readonly count: string
  readonly windowDays: string
  readonly cohortId: string
  readonly cohortNegated: boolean
}

const PERIOD_LABEL_MAP: Readonly<Record<TimeInterval, string>> = {
  day: 'Daily',
  week: 'Weekly',
  month: 'Monthly',
}

const WINDOW_LABEL_MAP: Readonly<Record<RetentionWindowType, string>> = {
  fixed: 'Fixed',
  rolling: 'Rolling',
}

function createEmptyRuleDraft(type: CohortRuleType = 'performed_event'): CohortRuleDraft {
  return {
    type,
    propertyKey: '',
    propertyOperator: 'exact',
    propertyValue: '',
    propertyNegation: false,
    event: '',
    countOp: 'gte',
    count: '1',
    windowDays: '30',
    cohortId: '',
    cohortNegated: false,
  }
}

function parseRuleScalar(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) return n
  }
  return trimmed
}

function draftToCohortRule(draft: CohortRuleDraft): CohortRule {
  if (draft.type === 'person_property') {
    return {
      type: 'person_property',
      filter: {
        key: draft.propertyKey.trim(),
        type: 'person',
        operator: draft.propertyOperator,
        negation: draft.propertyNegation,
        ...(draft.propertyOperator !== 'is_set' && draft.propertyOperator !== 'is_not_set'
          ? { value: parseRuleScalar(draft.propertyValue) }
          : {}),
      },
    }
  }
  if (draft.type === 'performed_event') {
    const countNum = Number(draft.count)
    const windowNum = Number(draft.windowDays)
    return {
      type: 'performed_event',
      event: draft.event.trim(),
      count_op: draft.countOp,
      ...(draft.count.trim().length > 0 ? { count: countNum } : {}),
      ...(draft.windowDays.trim().length > 0 ? { window_days: windowNum } : {}),
    }
  }
  if (draft.type === 'did_not_perform_event') {
    const windowNum = Number(draft.windowDays)
    return {
      type: 'did_not_perform_event',
      event: draft.event.trim(),
      ...(draft.windowDays.trim().length > 0 ? { window_days: windowNum } : {}),
    }
  }
  return {
    type: 'in_cohort',
    cohort_id: Number(draft.cohortId),
    negated: draft.cohortNegated,
  }
}

function summarizeCohortRule(rule: CohortRule): string {
  switch (rule.type) {
    case 'person_property':
      return `person.${rule.filter.key} ${rule.filter.operator ?? 'exact'} ${String(rule.filter.value ?? '')}`
    case 'performed_event':
      return `performed "${rule.event}" ${rule.count_op ?? 'gte'} ${rule.count ?? 1} in ${rule.window_days ?? 30}d`
    case 'did_not_perform_event':
      return `did not perform "${rule.event}" in ${rule.window_days ?? 30}d`
    case 'in_cohort':
      return `${rule.negated === true ? 'not ' : ''}in cohort #${rule.cohort_id}`
  }
}

type RetentionTab = 'retention' | 'cohorts'

export function RetentionView(props: EditorProps<'retention'>) {
  const [activeTab, onSelectTab] = useState<RetentionTab>('retention')
  return (
    <RetentionViewContent
      key={props.projectId}
      {...props}
      activeTab={activeTab}
      onSelectTab={onSelectTab}
    />
  )
}

function RetentionViewContent(
  props: EditorProps<'retention'> & {
    readonly activeTab: RetentionTab
    readonly onSelectTab: (tab: RetentionTab) => void
  },
) {
  const { projectId, report, activeTab, onSelectTab } = props
  const api = useApiClient()
  const queryClient = useQueryClient()
  const [initial] = useState(() => {
    const saved = report?.settings
    if (!saved) return undefined
    return {
      ...saved,
      dateRange: currentRange(saved.dateRange),
      filters: saved.filters.map(createPropertyFilterDraft),
    }
  })
  const [dateRange, setDateRange] = useState<DateRangeValue>(
    () => initial?.dateRange ?? currentRange(props.board?.dateRange),
  )
  const [globalFilters, setGlobalFilters] = useState<readonly PropertyFilterDraft[]>(
    initial?.filters ?? [],
  )
  const [submitted, setSubmitted] = useState<RetentionSettings | undefined>(initial)
  const [retentionValidation, setRetentionValidation] = useState<readonly string[]>([])

  const [createCohortOpen, setCreateCohortOpen] = useState(false)
  const [cohortModalSession, setCohortModalSession] = useState(0)
  const [recomputeNotice, setRecomputeNotice] = useState<string | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const { overview, eventNames, entryEvent } = useActivity(projectId, dateRange)
  const retention = useRetentionResult(projectId, submitted)

  const cohortsQuery = useQuery({
    queryKey: queryKeys.cohorts(projectId),
    queryFn: ({ signal }) => api.listCohorts(projectId, { signal }),
  })

  const createCohortMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      payload,
    }: {
      readonly projectId: number
      readonly payload: CreateCohortInput
    }) => api.createCohort(targetProjectId, payload),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.cohorts(variables.projectId) })
    },
  })

  const deleteCohortMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      cohortId,
    }: {
      readonly projectId: number
      readonly cohortId: number
    }) => api.deleteCohort(targetProjectId, cohortId),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.cohorts(variables.projectId) })
    },
  })

  const recomputeCohortMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      cohortId,
    }: {
      readonly projectId: number
      readonly cohortId: number
    }) => api.recomputeCohort(targetProjectId, cohortId),
    onSuccess: (res, variables) => {
      if (mountedRef.current && variables.projectId === projectId) {
        setRecomputeNotice(
          `Cohort #${res.cohort_id} recomputed: ${formatCompactNumber(res.member_count)} members.`,
        )
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.cohorts(variables.projectId) })
    },
  })

  const openCreateCohortModal = () => {
    setCohortModalSession((prev) => prev + 1)
    setCreateCohortOpen(true)
  }

  const retentionForm = useForm({
    listeners: { onChange: () => setSubmitted(undefined) },
    defaultValues: {
      targetEvent: initial?.targetEvent ?? entryEvent,
      returningEvent: initial?.returningEvent ?? '',
      period: initial?.period ?? ('day' as TimeInterval),
      periodsCount: initial?.periodsCount ?? '7',
      retentionType: initial?.retentionType ?? ('first_time' as RetentionType),
      windowType: initial?.windowType ?? ('fixed' as RetentionWindowType),
    },
    onSubmit: ({ value }) => {
      const settings = { ...value, dateRange, filters: globalFilters }
      const check = validateRetentionRequest(retentionRequest(settings))
      setRetentionValidation(check.errors.map((issue) => `${issue.field}: ${issue.message}`))
      if (!check.valid) return
      if (submitted) void retention.refetch()
      else setSubmitted(settings)
    },
  })

  const activeRetentionData = retention.data
  const heatmap = useMemo(
    () =>
      activeRetentionData !== undefined
        ? computeRetentionHeatmap(activeRetentionData.cohorts)
        : null,
    [activeRetentionData],
  )

  const totalCohortSize = useMemo(
    () => (heatmap !== null ? heatmap.rows.reduce((sum, row) => sum + row.size, 0) : 0),
    [heatmap],
  )

  const cohortsList: readonly CohortRecord[] = cohortsQuery.data?.cohorts ?? []

  const topBar = (
    <div
      className="mb-5 flex flex-wrap items-center justify-between gap-3"
      style={{ borderColor: 'var(--border-subtle)' }}
    >
      <div className="flex flex-wrap items-center gap-3 sm:gap-5">
        <h1 className="text-2xl font-semibold tracking-[-0.035em] sm:text-[26px] break-words">
          {report?.title ?? 'Retention'}
        </h1>
        <div role="tablist" aria-label="Retention and cohorts tabs" className="rt-segmented">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'retention'}
            data-active={activeTab === 'retention' ? 'true' : undefined}
            onClick={() => onSelectTab('retention')}
            className="rt-segmented-btn"
          >
            Retention Heatmap
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'cohorts'}
            data-active={activeTab === 'cohorts' ? 'true' : undefined}
            onClick={() => onSelectTab('cohorts')}
            className="rt-segmented-btn"
          >
            Cohorts Manager ({cohortsList.length})
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {activeTab === 'retention' ? (
          <>
            <DateRangePicker
              value={dateRange}
              onChange={(next) => {
                setDateRange(next)
                setSubmitted(undefined)
              }}
            />
            {submitted && activeRetentionData ? (
              <SaveReportButton
                {...props}
                config={{ kind: 'retention', settings: submitted }}
                defaultTitle={`${submitted.targetEvent} retention`}
              />
            ) : (
              <Button disabled title="Compute retention to save this report">
                Save report
              </Button>
            )}
          </>
        ) : (
          <Button variant="primary" size="sm" onClick={openCreateCohortModal}>
            + New Cohort
          </Button>
        )}
      </div>
    </div>
  )

  if (activeTab === 'cohorts') {
    return (
      <div className="flex flex-col">
        {topBar}
        <div className="space-y-4">
          {recomputeNotice !== null ? (
            <div
              role="status"
              className="flex items-center justify-between gap-2 rounded-lg px-4 py-2.5 text-xs font-medium"
              style={{
                backgroundColor: 'var(--success-soft)',
                border: '1px solid var(--success-border)',
                color: 'var(--success-fg)',
              }}
            >
              <span>{recomputeNotice}</span>
              <Button size="sm" variant="ghost" onClick={() => setRecomputeNotice(null)}>
                Dismiss
              </Button>
            </div>
          ) : null}

          {deleteCohortMutation.isError &&
          deleteCohortMutation.variables?.projectId === projectId ? (
            <ErrorBanner title="Failed to delete cohort" error={deleteCohortMutation.error} />
          ) : null}
          {recomputeCohortMutation.isError &&
          recomputeCohortMutation.variables?.projectId === projectId ? (
            <ErrorBanner title="Failed to recompute cohort" error={recomputeCohortMutation.error} />
          ) : null}

          {cohortsQuery.isPending ? (
            <LoadingState label="Loading cohorts…" />
          ) : cohortsQuery.isError ? (
            <ErrorBanner
              title="Failed to load cohorts"
              error={cohortsQuery.error}
              onRetry={() => void cohortsQuery.refetch()}
            />
          ) : cohortsList.length === 0 ? (
            <EmptyState
              title="No cohorts defined yet"
              description="Create dynamic behavioral cohorts or static person-ID lists for segmentation and flag targeting."
              action={
                <Button variant="primary" onClick={openCreateCohortModal}>
                  + Create Cohort
                </Button>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {cohortsList.map((cohort) => (
                <Card
                  key={cohort.id}
                  title={cohort.name}
                  subtitle={cohort.description ?? `Cohort #${cohort.id}`}
                  actions={
                    <div className="flex items-center gap-1.5">
                      <Badge tone="neutral">
                        {cohort.is_static
                          ? 'Static'
                          : `Dynamic (${cohort.definition.logic.toUpperCase()})`}
                      </Badge>
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={
                          recomputeCohortMutation.isPending &&
                          recomputeCohortMutation.variables?.projectId === projectId &&
                          recomputeCohortMutation.variables?.cohortId === cohort.id
                        }
                        onClick={() => {
                          recomputeCohortMutation.mutate({
                            projectId,
                            cohortId: cohort.id,
                          })
                        }}
                      >
                        Recompute
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        loading={
                          deleteCohortMutation.isPending &&
                          deleteCohortMutation.variables?.projectId === projectId &&
                          deleteCohortMutation.variables?.cohortId === cohort.id
                        }
                        onClick={() => {
                          deleteCohortMutation.mutate({
                            projectId,
                            cohortId: cohort.id,
                          })
                        }}
                      >
                        Delete
                      </Button>
                    </div>
                  }
                >
                  <div className="space-y-3 text-xs">
                    <div className="flex flex-wrap items-center gap-4">
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>Members: </span>
                        <strong
                          className="font-mono text-sm tabular-nums"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {formatCompactNumber(cohort.member_count)}
                        </strong>
                      </div>
                      <div>
                        <span style={{ color: 'var(--text-muted)' }}>Last computed: </span>
                        <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                          {cohort.last_computed_at ?? 'Never'}
                        </span>
                      </div>
                    </div>

                    {!cohort.is_static && cohort.definition.rules.length > 0 ? (
                      <div className="space-y-1">
                        {cohort.definition.rules.map((rule, rIdx) => (
                          <div
                            key={rIdx}
                            className="rounded-md px-2.5 py-1.5 font-mono text-[11px]"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {summarizeCohortRule(rule)}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </Card>
              ))}
            </div>
          )}
        </div>

        {createCohortOpen ? (
          <CreateCohortModal
            key={`${projectId}-${cohortModalSession}`}
            open={createCohortOpen}
            projectId={projectId}
            onClose={() => {
              if (mountedRef.current) {
                setCreateCohortOpen(false)
              }
            }}
            onSubmitCreate={async (targetProjectId, payload) => {
              await createCohortMutation.mutateAsync({ projectId: targetProjectId, payload })
            }}
          />
        ) : null}
      </div>
    )
  }

  if (overview.isPending) return <LoadingState label="Loading project events…" />

  const changeFilters = (next: readonly PropertyFilterDraft[]) => {
    setGlobalFilters(next)
    setSubmitted(undefined)
  }

  return (
    <>
      {topBar}
      <form
        className="rt-surface mb-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          void retentionForm.handleSubmit()
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
          <h2 className="text-base font-semibold tracking-tight">Retention Query</h2>
          <Button
            size="sm"
            onClick={() => changeFilters([...globalFilters, createPropertyFilterDraft()])}
          >
            <Filter size={14} />
            Filter
          </Button>
        </div>
        <div className="space-y-4 p-4 sm:p-5">
          {retentionValidation.length > 0 && (
            <ErrorBanner
              title="Invalid retention parameters"
              message={retentionValidation.join(' · ')}
            />
          )}
          <p className="text-[13px] text-[var(--text-secondary)]">
            See how often users come back after their first event.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <retentionForm.Field name="targetEvent">
              {(field) => (
                <FieldLabel htmlFor="ret-target-event" label="First event" required>
                  <ProjectEventCombobox
                    projectId={projectId}
                    id="ret-target-event"
                    name="ret-target-event"
                    ariaLabel="Cohort Entry Event"
                    placeholder="Choose an event"
                    value={field.state.value}
                    onChange={(val) => field.handleChange(val)}
                    suggestions={eventNames}
                  />
                </FieldLabel>
              )}
            </retentionForm.Field>

            <retentionForm.Field name="returningEvent">
              {(field) => (
                <FieldLabel htmlFor="ret-return-event" label="Return event">
                  <ProjectEventCombobox
                    projectId={projectId}
                    id="ret-return-event"
                    name="ret-return-event"
                    ariaLabel="Returning Event"
                    placeholder="Same as first event"
                    value={field.state.value}
                    onChange={(val) => field.handleChange(val)}
                    suggestions={eventNames}
                    allowEmpty
                    emptyLabel="Same as entry event"
                  />
                </FieldLabel>
              )}
            </retentionForm.Field>
          </div>
          {globalFilters.length > 0 && (
            <PropertyFilterBuilder
              projectId={projectId}
              filters={globalFilters}
              onChange={changeFilters}
              hideHeader
            />
          )}
          <details>
            <summary className="flex w-fit list-none items-center gap-2 text-[13px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent-fg)]">
              <SlidersHorizontal size={15} />
              Cohort & return settings
            </summary>
            <div className="mt-3 grid gap-3 rounded-lg bg-[var(--bg-elevated)] p-3 sm:grid-cols-2">
              <retentionForm.Field name="retentionType">
                {(field) => (
                  <FieldLabel htmlFor="ret-type" label="Cohort entry">
                    <select
                      id="ret-type"
                      className="rt-input w-full py-1 text-xs"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value as RetentionType)}
                    >
                      <option value="first_time">First time only</option>
                      <option value="recurring">Every qualifying period</option>
                    </select>
                  </FieldLabel>
                )}
              </retentionForm.Field>

              <retentionForm.Field name="windowType">
                {(field) => (
                  <FieldLabel htmlFor="ret-window" label="Count returns">
                    <select
                      id="ret-window"
                      className="rt-input w-full py-1 text-xs"
                      value={field.state.value}
                      onChange={(event) =>
                        field.handleChange(event.target.value as RetentionWindowType)
                      }
                    >
                      <option value="fixed">During each period</option>
                      <option value="rolling">During each period or later</option>
                    </select>
                  </FieldLabel>
                )}
              </retentionForm.Field>
            </div>
          </details>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3 border-t border-[var(--border-subtle)] p-4 sm:px-5">
          <div className="grid min-w-0 grid-cols-2 gap-3 sm:max-w-xs">
            <retentionForm.Field name="period">
              {(field) => (
                <FieldLabel htmlFor="ret-period" label="Interval">
                  <select
                    id="ret-period"
                    className="rt-input w-full py-1 text-xs"
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value as TimeInterval)}
                  >
                    <option value="day">Day</option>
                    <option value="week">Week</option>
                    <option value="month">Month</option>
                  </select>
                </FieldLabel>
              )}
            </retentionForm.Field>

            <retentionForm.Field name="periodsCount">
              {(field) => (
                <FieldLabel htmlFor="ret-periods-count" label="Periods">
                  <input
                    id="ret-periods-count"
                    type="number"
                    min={1}
                    max={60}
                    className="rt-input w-full py-1 font-mono text-xs tabular-nums"
                    value={field.state.value}
                    onChange={(event) => field.handleChange(event.target.value)}
                  />
                </FieldLabel>
              )}
            </retentionForm.Field>
          </div>
          <retentionForm.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button
                type="submit"
                variant="primary"
                className="max-sm:w-full"
                loading={isSubmitting || retention.isFetching}
              >
                Compute Retention
              </Button>
            )}
          </retentionForm.Subscribe>
        </div>
      </form>

      <div className="min-w-0 space-y-5">
        {retention.isError ? (
          <ErrorBanner title="Retention query failed" error={retention.error} />
        ) : null}

        {activeRetentionData !== undefined && heatmap !== null ? (
          <>
            {heatmap.rows.length === 0 ? (
              <EmptyState title="No retention cohorts found in this date range" />
            ) : (
              <>
                <section className="rt-surface space-y-3 rounded-lg p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2
                        className="text-[16px] font-semibold tracking-tight"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        Retention Curve
                      </h2>
                      <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                        <span translate="no">{activeRetentionData.target_event}</span> →{' '}
                        <span translate="no">{activeRetentionData.returning_event}</span> ·{' '}
                        {PERIOD_LABEL_MAP[activeRetentionData.period]} ·{' '}
                        {WINDOW_LABEL_MAP[activeRetentionData.window_type]}
                      </p>
                    </div>
                  </div>
                  <RetentionCurve heatmap={heatmap} period={activeRetentionData.period} />
                </section>

                <section className="rt-surface space-y-3 rounded-lg p-4">
                  <div>
                    <h2
                      className="text-[16px] font-semibold tracking-tight"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      Retention Cohort Matrix
                    </h2>
                    <p className="text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                      {heatmap.rows.length} {heatmap.rows.length === 1 ? 'cohort' : 'cohorts'} ·{' '}
                      {formatCompactNumber(totalCohortSize)} total users
                    </p>
                  </div>
                  <div tabIndex={0} className="rt-scrollbar overflow-x-auto">
                    <table className="w-full border-separate border-spacing-1 text-center text-xs">
                      <thead>
                        <tr>
                          <th
                            scope="col"
                            className="px-3 py-2 text-left text-[11px] font-semibold uppercase"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            Cohort
                          </th>
                          <th
                            scope="col"
                            className="px-3 py-2 text-right text-[11px] font-semibold uppercase"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            Size
                          </th>
                          {Array.from({ length: heatmap.maxPeriods }, (_, idx) => (
                            <th
                              key={idx}
                              scope="col"
                              className="min-w-[64px] px-2 py-2 font-mono text-[11px] font-semibold"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {periodPrefix(activeRetentionData.period)}
                              {idx}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        <tr data-testid="retention-weighted-avg-row">
                          <td
                            className="rounded px-3 py-2 text-left font-semibold whitespace-nowrap"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            Weighted Avg
                          </td>
                          <td
                            className="rounded px-3 py-2 text-right font-mono font-semibold tabular-nums"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            {formatCompactNumber(totalCohortSize)}
                          </td>
                          {heatmap.periodAverages.map((avg) => (
                            <td
                              key={avg.periodIndex}
                              title={`Weighted avg: ${formatPercent(avg.weightedPct, { decimals: 2 })} across ${avg.cohortCount} cohorts`}
                              className="rounded px-2 py-2 font-mono font-semibold tabular-nums"
                              style={{
                                backgroundColor: 'var(--bg-elevated)',
                                color: 'var(--accent-fg)',
                              }}
                            >
                              {formatPercent(avg.weightedPct)}
                            </td>
                          ))}
                        </tr>

                        {heatmap.rows.map((row) => (
                          <tr key={row.date}>
                            <td
                              className="px-3 py-2 text-left font-mono whitespace-nowrap tabular-nums"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {row.date}
                            </td>
                            <td
                              className="px-3 py-2 text-right tabular-nums"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              {formatCompactNumber(row.size)}
                            </td>
                            {Array.from({ length: heatmap.maxPeriods }, (_, pIdx) => {
                              const cell = row.cells[pIdx]
                              if (cell === undefined) {
                                return (
                                  <td
                                    key={pIdx}
                                    className="rounded px-2 py-2"
                                    style={{ color: 'var(--text-muted)' }}
                                  >
                                    —
                                  </td>
                                )
                              }
                              return (
                                <td
                                  key={pIdx}
                                  data-bucket={cell.bucket}
                                  title={`${row.date} · Period ${pIdx}: ${cell.count} / ${row.size} users (${formatPercent(cell.percentage, { decimals: 2 })})`}
                                  className={`rt-heatmap-${cell.bucket} rounded px-2 py-2 tabular-nums`}
                                >
                                  <div className="font-semibold">
                                    {formatPercent(cell.percentage)}
                                  </div>
                                  <div className="text-[10px]">
                                    {formatCompactNumber(cell.count)}
                                  </div>
                                </td>
                              )
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            )}
          </>
        ) : null}
      </div>
    </>
  )
}

interface CreateCohortModalProps {
  readonly open: boolean
  readonly projectId: number
  readonly onClose: () => void
  readonly onSubmitCreate: (projectId: number, payload: CreateCohortInput) => Promise<void>
}

function CreateCohortModal({ open, projectId, onClose, onSubmitCreate }: CreateCohortModalProps) {
  const [cohortValidation, setCohortValidation] = useState<readonly string[]>([])
  const [cohortServerError, setCohortServerError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const cohortForm = useForm({
    defaultValues: {
      name: '',
      description: '',
      isStatic: false,
      logic: 'and' as CohortLogic,
      rules: [createEmptyRuleDraft('performed_event')] as readonly CohortRuleDraft[],
      staticPersonIds: '',
    },
    onSubmit: async ({ value }) => {
      setCohortServerError(null)
      const trimmedDesc = value.description.trim()
      let payload: CreateCohortInput
      if (value.isStatic) {
        const tokens = value.staticPersonIds
          .split(/[\s,]+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
        const parsedIds: number[] = []
        for (const tok of tokens) {
          const num = Number(tok)
          if (!Number.isSafeInteger(num) || num <= 0) {
            setCohortValidation([`Invalid person ID '${tok}': must be a positive integer`])
            return
          }
          parsedIds.push(num)
        }
        payload = {
          name: value.name.trim(),
          ...(trimmedDesc.length > 0 ? { description: trimmedDesc } : {}),
          is_static: true,
          static_person_ids: parsedIds,
        }
      } else {
        payload = {
          name: value.name.trim(),
          ...(trimmedDesc.length > 0 ? { description: trimmedDesc } : {}),
          is_static: false,
          definition: {
            logic: value.logic,
            rules: value.rules.map(draftToCohortRule),
          },
        }
      }

      const check = validateCohortInput(payload)
      if (!check.valid) {
        setCohortValidation(check.errors.map((issue) => `${issue.field}: ${issue.message}`))
        return
      }
      setCohortValidation([])
      try {
        await onSubmitCreate(projectId, payload)
        if (mountedRef.current) {
          onClose()
        }
      } catch (err) {
        if (mountedRef.current) {
          setCohortServerError(extractErrorMessage(err, 'Failed to create cohort'))
        }
      }
    },
  })

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Create Cohort"
      subtitle="Build a dynamic rule-based cohort or upload a static list of person IDs."
      maxWidth="lg"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void cohortForm.handleSubmit()
        }}
        className="space-y-4"
        noValidate
      >
        {cohortValidation.length > 0 ? (
          <ErrorBanner title="Validation error" message={cohortValidation.join(' · ')} />
        ) : null}
        {cohortServerError !== null ? (
          <ErrorBanner title="Failed to create cohort" message={cohortServerError} />
        ) : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <cohortForm.Field name="name">
            {(field) => (
              <FieldLabel htmlFor="cohort-name" label="Cohort Name" required>
                <input
                  id="cohort-name"
                  name="cohort-name"
                  type="text"
                  autoComplete="off"
                  placeholder="Power Users (7d)…"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </cohortForm.Field>

          <cohortForm.Field name="description">
            {(field) => (
              <FieldLabel htmlFor="cohort-desc" label="Description">
                <input
                  id="cohort-desc"
                  name="cohort-desc"
                  type="text"
                  autoComplete="off"
                  placeholder="Optional notes…"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </cohortForm.Field>
        </div>

        <cohortForm.Field name="isStatic">
          {(field) => (
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={!field.state.value ? 'primary' : 'secondary'}
                onClick={() => field.handleChange(false)}
              >
                Dynamic Rules
              </Button>
              <Button
                size="sm"
                variant={field.state.value ? 'primary' : 'secondary'}
                onClick={() => field.handleChange(true)}
              >
                Static Person IDs
              </Button>
            </div>
          )}
        </cohortForm.Field>

        <cohortForm.Subscribe selector={(state) => state.values.isStatic}>
          {(isStatic) =>
            isStatic ? (
              <cohortForm.Field name="staticPersonIds">
                {(field) => (
                  <FieldLabel
                    htmlFor="cohort-static-ids"
                    label="Static Person IDs"
                    hint="Comma or newline separated integer person IDs (e.g. 101, 102, 105)"
                  >
                    <textarea
                      id="cohort-static-ids"
                      rows={4}
                      spellCheck={false}
                      className="rt-input w-full font-mono text-xs"
                      placeholder="101, 102, 103…"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </cohortForm.Field>
            ) : (
              <div className="space-y-3">
                <cohortForm.Field name="logic">
                  {(field) => (
                    <FieldLabel htmlFor="cohort-logic" label="Match Logic">
                      <select
                        id="cohort-logic"
                        className="rt-input w-48"
                        value={field.state.value}
                        onChange={(event) => field.handleChange(event.target.value as CohortLogic)}
                      >
                        <option value="and">Match ALL rules (AND)</option>
                        <option value="or">Match ANY rule (OR)</option>
                      </select>
                    </FieldLabel>
                  )}
                </cohortForm.Field>

                <cohortForm.Field name="rules">
                  {(rulesField) => {
                    const rules = rulesField.state.value
                    const updateRule = (idx: number, patch: Partial<CohortRuleDraft>) => {
                      rulesField.handleChange(
                        rules.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
                      )
                    }
                    return (
                      <div className="space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span
                            className="text-xs font-medium"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            Rules ({rules.length})
                          </span>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() =>
                              rulesField.handleChange([
                                ...rules,
                                createEmptyRuleDraft('person_property'),
                              ])
                            }
                          >
                            + Add Rule
                          </Button>
                        </div>

                        {rules.map((rule, idx) => (
                          <div
                            key={idx}
                            className="space-y-2.5 rounded-lg p-3"
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              border: '1px solid var(--border-subtle)',
                            }}
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <select
                                aria-label={`Rule ${idx + 1} type`}
                                className="rt-input py-1 text-xs"
                                value={rule.type}
                                onChange={(event) =>
                                  updateRule(idx, {
                                    type: event.target.value as CohortRuleType,
                                  })
                                }
                              >
                                <option value="performed_event">Performed event</option>
                                <option value="did_not_perform_event">Did not perform event</option>
                                <option value="person_property">Person property</option>
                                <option value="in_cohort">In cohort</option>
                              </select>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={rules.length <= 1}
                                onClick={() =>
                                  rulesField.handleChange(rules.filter((_, i) => i !== idx))
                                }
                              >
                                Remove
                              </Button>
                            </div>

                            {rule.type === 'person_property' ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="text"
                                  autoComplete="off"
                                  spellCheck={false}
                                  placeholder="Property key (e.g. plan)"
                                  className="rt-input py-1 text-xs"
                                  value={rule.propertyKey}
                                  onChange={(event) =>
                                    updateRule(idx, { propertyKey: event.target.value })
                                  }
                                />
                                <select
                                  aria-label={`Rule ${idx + 1} operator`}
                                  className="rt-input py-1 text-xs"
                                  value={rule.propertyOperator}
                                  onChange={(event) =>
                                    updateRule(idx, {
                                      propertyOperator: event.target.value as PropertyOperator,
                                    })
                                  }
                                >
                                  {PROPERTY_OPERATORS.map((op) => (
                                    <option key={op} value={op}>
                                      {op}
                                    </option>
                                  ))}
                                </select>
                                {rule.propertyOperator !== 'is_set' &&
                                rule.propertyOperator !== 'is_not_set' ? (
                                  <input
                                    type="text"
                                    autoComplete="off"
                                    spellCheck={false}
                                    placeholder="Value"
                                    className="rt-input py-1 text-xs"
                                    value={rule.propertyValue}
                                    onChange={(event) =>
                                      updateRule(idx, { propertyValue: event.target.value })
                                    }
                                  />
                                ) : null}
                                <label className="inline-flex items-center gap-1 text-xs">
                                  <input
                                    type="checkbox"
                                    checked={rule.propertyNegation}
                                    onChange={(event) =>
                                      updateRule(idx, {
                                        propertyNegation: event.target.checked,
                                      })
                                    }
                                  />
                                  <span>Negate</span>
                                </label>
                              </div>
                            ) : rule.type === 'performed_event' ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="text"
                                  autoComplete="off"
                                  spellCheck={false}
                                  placeholder="Event name (e.g. purchase)"
                                  className="rt-input py-1 text-xs"
                                  value={rule.event}
                                  onChange={(event) =>
                                    updateRule(idx, { event: event.target.value })
                                  }
                                />
                                <select
                                  aria-label={`Rule ${idx + 1} count operator`}
                                  className="rt-input py-1 text-xs"
                                  value={rule.countOp}
                                  onChange={(event) =>
                                    updateRule(idx, { countOp: event.target.value as CountOp })
                                  }
                                >
                                  <option value="gte">&gt;=</option>
                                  <option value="gt">&gt;</option>
                                  <option value="eq">=</option>
                                  <option value="lte">&lt;=</option>
                                  <option value="lt">&lt;</option>
                                </select>
                                <input
                                  type="number"
                                  min={0}
                                  aria-label={`Rule ${idx + 1} count`}
                                  placeholder="Count"
                                  className="rt-input w-20 py-1 text-xs tabular-nums"
                                  value={rule.count}
                                  onChange={(event) =>
                                    updateRule(idx, { count: event.target.value })
                                  }
                                />
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  times in last
                                </span>
                                <input
                                  type="number"
                                  min={1}
                                  aria-label={`Rule ${idx + 1} window days`}
                                  className="rt-input w-20 py-1 text-xs tabular-nums"
                                  value={rule.windowDays}
                                  onChange={(event) =>
                                    updateRule(idx, { windowDays: event.target.value })
                                  }
                                />
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  days
                                </span>
                              </div>
                            ) : rule.type === 'did_not_perform_event' ? (
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="text"
                                  autoComplete="off"
                                  spellCheck={false}
                                  placeholder="Event name"
                                  className="rt-input py-1 text-xs"
                                  value={rule.event}
                                  onChange={(event) =>
                                    updateRule(idx, { event: event.target.value })
                                  }
                                />
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  in last
                                </span>
                                <input
                                  type="number"
                                  min={1}
                                  aria-label={`Rule ${idx + 1} window days`}
                                  className="rt-input w-20 py-1 text-xs tabular-nums"
                                  value={rule.windowDays}
                                  onChange={(event) =>
                                    updateRule(idx, { windowDays: event.target.value })
                                  }
                                />
                                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                                  days
                                </span>
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="number"
                                  min={1}
                                  placeholder="Cohort ID"
                                  className="rt-input w-32 py-1 text-xs tabular-nums"
                                  value={rule.cohortId}
                                  onChange={(event) =>
                                    updateRule(idx, { cohortId: event.target.value })
                                  }
                                />
                                <label className="inline-flex items-center gap-1 text-xs">
                                  <input
                                    type="checkbox"
                                    checked={rule.cohortNegated}
                                    onChange={(event) =>
                                      updateRule(idx, {
                                        cohortNegated: event.target.checked,
                                      })
                                    }
                                  />
                                  <span>NOT in cohort</span>
                                </label>
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )
                  }}
                </cohortForm.Field>
              </div>
            )
          }
        </cohortForm.Subscribe>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <cohortForm.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button type="submit" variant="primary" loading={isSubmitting}>
                Create Cohort
              </Button>
            )}
          </cohortForm.Subscribe>
        </div>
      </form>
    </Modal>
  )
}
