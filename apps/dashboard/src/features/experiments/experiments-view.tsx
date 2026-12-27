import { useEffect, useMemo, useRef, useState } from 'react'
import { useForm } from '@tanstack/react-form'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  ConfidenceInterval,
  ContinuousVariantStats,
  ConversionVariantStats,
  CreateExperimentInput,
  Experiment,
  ExperimentContinuousAggregation,
  ExperimentMetricType,
  ExperimentResultsQueryParams,
  ExperimentStatus,
  ExperimentVariantSpec,
  ExperimentsListResponse,
  PatchExperimentRequest,
  SignificanceStatus,
} from '../../api'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  FieldLabel,
  LoadingState,
  Modal,
  PageHeader,
  StatCard,
  extractErrorMessage,
} from '../../components'
import type { SemanticTone } from '../../components'
import {
  assessExperimentSrm,
  classifyBayesianWinProbability,
  formatCompactNumber,
  formatConfidenceInterval,
  formatPValue,
  formatPercent,
  formatSignedLift,
  rankExperimentVariants,
  validateExperimentInput,
} from '../../lib'
import type { BayesianWinTier } from '../../lib'
import { queryKeys, useApiClient, useProject } from '../../state'

const STATUS_TONE: Readonly<Record<ExperimentStatus, SemanticTone>> = {
  draft: 'neutral',
  running: 'success',
  paused: 'warning',
  completed: 'info',
}

const SIG_LABEL: Readonly<Record<SignificanceStatus, { readonly label: string; readonly tone: SemanticTone }>> = {
  significant_positive: { label: 'Significant +', tone: 'success' },
  significant_negative: { label: 'Significant −', tone: 'danger' },
  not_significant: { label: 'Not Significant', tone: 'neutral' },
  insufficient_data: { label: 'Insufficient Data', tone: 'warning' },
}

const BAYESIAN_TIER_META: Readonly<
  Record<BayesianWinTier, { readonly label: string; readonly tone: SemanticTone }>
> = {
  strong_win: { label: 'Strong Win', tone: 'success' },
  likely_win: { label: 'Likely Win', tone: 'info' },
  inconclusive: { label: 'Inconclusive', tone: 'neutral' },
  likely_loss: { label: 'Likely Loss', tone: 'warning' },
  strong_loss: { label: 'Strong Loss', tone: 'danger' },
  unknown: { label: 'N/A', tone: 'neutral' },
}

function formatFiniteFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return '—'
  }
  const fixed = value.toFixed(digits)
  return /^-0(?:\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed
}

function formatSignedFiniteFixed(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return '—'
  }
  const formatted = formatFiniteFixed(value, digits)
  if (formatted === '—') {
    return '—'
  }
  if (formatted.startsWith('-')) {
    return formatted
  }
  return Number(formatted) === 0 ? formatted : `+${formatted}`
}

function formatContinuousConfidenceInterval(
  ci: ConfidenceInterval | null,
  decimals = 2,
): string {
  if (
    ci === null ||
    !Number.isFinite(ci.lower) ||
    !Number.isFinite(ci.upper) ||
    !Number.isFinite(ci.level)
  ) {
    return '—'
  }
  const levelPct = Math.round(ci.level * 100)
  if (!Number.isFinite(levelPct)) {
    return '—'
  }
  const lower = formatSignedFiniteFixed(ci.lower, decimals)
  const upper = formatSignedFiniteFixed(ci.upper, decimals)
  return `[${lower}, ${upper}] (${levelPct}% CI)`
}

interface VariantDraft {
  readonly key: string
  readonly weight: string
}

interface ExperimentFormModalProps {
  readonly open: boolean
  readonly projectId: number
  readonly editing: Experiment | null
  readonly onClose: () => void
  readonly onSubmitCreate: (projectId: number, input: CreateExperimentInput) => Promise<void>
  readonly onSubmitEdit: (
    projectId: number,
    experimentId: number,
    input: PatchExperimentRequest,
  ) => Promise<void>
}

function ExperimentFormModal({
  open,
  projectId,
  editing,
  onClose,
  onSubmitCreate,
  onSubmitEdit,
}: ExperimentFormModalProps) {
  const [validationMessages, setValidationMessages] = useState<readonly string[]>([])
  const [serverError, setServerError] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const form = useForm({
    defaultValues: {
      name: editing?.name ?? '',
      description: editing?.description ?? '',
      featureFlagKey: editing?.feature_flag_key ?? '',
      metricType: (editing?.metric_type ?? 'conversion') as ExperimentMetricType,
      goalEvent: editing?.goal_event ?? '',
      goalProperty: editing?.goal_property ?? '',
      controlVariant: editing?.control_variant ?? 'control',
      variants: (editing !== null
        ? editing.variants.map((v) => ({ key: v.key, weight: String(v.weight) }))
        : [
            { key: 'control', weight: '50' },
            { key: 'test', weight: '50' },
          ]) as readonly VariantDraft[],
      status: (editing?.status ?? 'draft') as ExperimentStatus,
      alpha: String(editing?.alpha ?? 0.05),
      minSampleSize: String(editing?.min_sample_size ?? 100),
    },
    onSubmit: async ({ value }) => {
      setServerError(null)
      const parsedVariants: ExperimentVariantSpec[] = value.variants.map((v) => ({
        key: v.key.trim(),
        weight: Number(v.weight),
      }))
      const trimmedDesc = value.description.trim()
      const trimmedGoalProp = value.goalProperty.trim()
      const createPayload: CreateExperimentInput = {
        name: value.name.trim(),
        ...(trimmedDesc.length > 0 ? { description: trimmedDesc } : {}),
        feature_flag_key: value.featureFlagKey.trim(),
        metric_type: value.metricType,
        goal_event: value.goalEvent.trim(),
        ...(value.metricType === 'continuous' && trimmedGoalProp.length > 0
          ? { goal_property: trimmedGoalProp }
          : {}),
        control_variant: value.controlVariant.trim(),
        variants: parsedVariants,
        status: value.status,
        alpha: Number(value.alpha),
        min_sample_size: Number(value.minSampleSize),
      }
      const check = validateExperimentInput(createPayload)
      if (!check.valid) {
        setValidationMessages(check.errors.map((issue) => `${issue.field}: ${issue.message}`))
        return
      }
      setValidationMessages([])
      try {
        if (editing === null) {
          await onSubmitCreate(projectId, createPayload)
        } else {
          if (editing.project_id !== projectId) {
            if (mountedRef.current) {
              setServerError('Experiment belongs to a different project')
            }
            return
          }
          const patchPayload: PatchExperimentRequest = {
            name: createPayload.name,
            description: trimmedDesc.length > 0 ? trimmedDesc : null,
            metric_type: createPayload.metric_type,
            goal_event: createPayload.goal_event,
            goal_property:
              value.metricType === 'continuous' && trimmedGoalProp.length > 0
                ? trimmedGoalProp
                : null,
            control_variant: createPayload.control_variant,
            variants: createPayload.variants,
            status: createPayload.status,
            alpha: createPayload.alpha,
            min_sample_size: createPayload.min_sample_size,
          }
          await onSubmitEdit(projectId, editing.id, patchPayload)
        }
        if (mountedRef.current) {
          onClose()
        }
      } catch (err) {
        if (mountedRef.current) {
          setServerError(extractErrorMessage(err, 'Failed to save experiment'))
        }
      }
    },
  })

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing === null ? 'Create A/B Experiment' : `Edit Experiment: ${editing.name}`}
      subtitle="Link a feature flag to a conversion or continuous goal metric with SRM and Holm-Bonferroni controls."
      maxWidth="lg"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          event.stopPropagation()
          void form.handleSubmit()
        }}
        className="space-y-4"
        noValidate
      >
        {validationMessages.length > 0 ? (
          <ErrorBanner title="Validation error" message={validationMessages.join(' • ')} />
        ) : null}
        {serverError !== null ? <ErrorBanner title="Save failed" message={serverError} /> : null}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <form.Field name="name">
            {(field) => (
              <FieldLabel htmlFor="exp-name" label="Experiment Name" required>
                <input
                  id="exp-name"
                  type="text"
                  placeholder="Checkout CTA Copy Test"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="featureFlagKey">
            {(field) => (
              <FieldLabel
                htmlFor="exp-flag-key"
                label="Feature Flag Key"
                required
                hint={editing !== null ? 'Immutable after creation' : undefined}
              >
                <input
                  id="exp-flag-key"
                  type="text"
                  disabled={editing !== null}
                  placeholder="checkout_cta_exp"
                  className="rt-input w-full font-mono"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>
        </div>

        <form.Field name="description">
          {(field) => (
            <FieldLabel htmlFor="exp-desc" label="Hypothesis / Description">
              <input
                id="exp-desc"
                type="text"
                placeholder="Expect +3% conversion lift with streamlined button copy"
                className="rt-input w-full"
                value={field.state.value}
                onChange={(event) => field.handleChange(event.target.value)}
              />
            </FieldLabel>
          )}
        </form.Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <form.Field name="metricType">
            {(field) => (
              <FieldLabel htmlFor="exp-metric-type" label="Metric Type">
                <select
                  id="exp-metric-type"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) =>
                    field.handleChange(event.target.value as ExperimentMetricType)
                  }
                >
                  <option value="conversion">Conversion (Proportion)</option>
                  <option value="continuous">Continuous (Welch t-test)</option>
                </select>
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="goalEvent">
            {(field) => (
              <FieldLabel htmlFor="exp-goal-event" label="Goal Event" required>
                <input
                  id="exp-goal-event"
                  type="text"
                  placeholder="purchase_completed"
                  className="rt-input w-full font-mono"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="status">
            {(field) => (
              <FieldLabel htmlFor="exp-status" label="Status">
                <select
                  id="exp-status"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) =>
                    field.handleChange(event.target.value as ExperimentStatus)
                  }
                >
                  <option value="draft">Draft</option>
                  <option value="running">Running</option>
                  <option value="paused">Paused</option>
                  <option value="completed">Completed</option>
                </select>
              </FieldLabel>
            )}
          </form.Field>
        </div>

        <form.Subscribe selector={(state) => state.values.metricType}>
          {(metricType) =>
            metricType === 'continuous' ? (
              <form.Field name="goalProperty">
                {(field) => (
                  <FieldLabel htmlFor="exp-goal-prop" label="Numeric Property">
                    <input
                      id="exp-goal-prop"
                      type="text"
                      placeholder="revenue_usd"
                      className="rt-input w-full font-mono"
                      value={field.state.value}
                      onChange={(event) => field.handleChange(event.target.value)}
                    />
                  </FieldLabel>
                )}
              </form.Field>
            ) : null
          }
        </form.Subscribe>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <form.Field name="controlVariant">
            {(field) => (
              <FieldLabel htmlFor="exp-control" label="Control Variant Key" required>
                <input
                  id="exp-control"
                  type="text"
                  className="rt-input w-full font-mono"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="alpha">
            {(field) => (
              <FieldLabel htmlFor="exp-alpha" label="Significance α (0..1)">
                <input
                  id="exp-alpha"
                  type="number"
                  step="0.01"
                  min="0.001"
                  max="0.5"
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>

          <form.Field name="minSampleSize">
            {(field) => (
              <FieldLabel htmlFor="exp-min-sample" label="Min Sample Size / Variant">
                <input
                  id="exp-min-sample"
                  type="number"
                  min={0}
                  className="rt-input w-full"
                  value={field.state.value}
                  onChange={(event) => field.handleChange(event.target.value)}
                />
              </FieldLabel>
            )}
          </form.Field>
        </div>

        <form.Field name="variants">
          {(variantsField) => {
            const variants = variantsField.state.value
            const totalWeight = variants.reduce((sum, v) => {
              const n = Number(v.weight)
              return Number.isFinite(n) && n > 0 ? sum + n : sum
            }, 0)

            return (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
                    Variants &amp; Traffic Weights (Total weight: {totalWeight})
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      variantsField.handleChange([
                        ...variants,
                        { key: `variant_${variants.length}`, weight: '50' },
                      ])
                    }
                  >
                    + Add Variant
                  </Button>
                </div>

                {variants.map((variant, idx) => {
                  const weightNum = Number(variant.weight)
                  const share =
                    totalWeight > 0 && Number.isFinite(weightNum) && weightNum >= 0
                      ? (weightNum / totalWeight) * 100
                      : 0
                  return (
                    <div key={idx} className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        aria-label={`Variant ${idx + 1} key`}
                        placeholder="Variant key"
                        className="rt-input flex-1 font-mono text-xs"
                        value={variant.key}
                        onChange={(event) =>
                          variantsField.handleChange(
                            variants.map((v, i) =>
                              i === idx ? { ...v, key: event.target.value } : v,
                            ),
                          )
                        }
                      />
                      <input
                        type="number"
                        min={0}
                        aria-label={`Variant ${idx + 1} weight`}
                        placeholder="Weight"
                        className="rt-input w-24 text-xs"
                        value={variant.weight}
                        onChange={(event) =>
                          variantsField.handleChange(
                            variants.map((v, i) =>
                              i === idx ? { ...v, weight: event.target.value } : v,
                            ),
                          )
                        }
                      />
                      <span className="w-14 text-right font-mono text-xs tabular-nums" style={{ color: 'var(--text-muted)' }}>
                        {formatPercent(share)}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={variants.length <= 2}
                        onClick={() =>
                          variantsField.handleChange(variants.filter((_, i) => i !== idx))
                        }
                      >
                        ✕
                      </Button>
                    </div>
                  )
                })}
              </div>
            )
          }}
        </form.Field>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <form.Subscribe selector={(state) => state.isSubmitting}>
            {(isSubmitting) => (
              <Button type="submit" variant="primary" loading={isSubmitting}>
                {editing === null ? 'Create Experiment' : 'Save Changes'}
              </Button>
            )}
          </form.Subscribe>
        </div>
      </form>
    </Modal>
  )
}

export function ExperimentsView() {
  const { activeProjectId } = useProject()
  if (activeProjectId === null) {
    return null
  }
  return <ExperimentsViewContent key={activeProjectId} projectId={activeProjectId} />
}

interface ExperimentsViewContentProps {
  readonly projectId: number
}

function ExperimentsViewContent({ projectId }: ExperimentsViewContentProps) {
  const api = useApiClient()
  const queryClient = useQueryClient()

  const [selectedExperimentId, setSelectedExperimentId] = useState<number | null>(null)
  const [modalOpen, setModalOpen] = useState(false)
  const [editingExperiment, setEditingExperiment] = useState<Experiment | null>(null)

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [alphaOverride, setAlphaOverride] = useState<string>('')
  const [minSampleOverride, setMinSampleOverride] = useState<string>('')
  const [aggregation, setAggregation] = useState<ExperimentContinuousAggregation>('sum_per_user')

  const experimentsQuery = useQuery({
    queryKey: queryKeys.experiments(projectId),
    queryFn: ({ signal }) => api.listExperiments(projectId, { signal }),
  })

  const experiments = useMemo(
    () => experimentsQuery.data?.experiments ?? [],
    [experimentsQuery.data?.experiments],
  )

  useEffect(() => {
    if (experiments.length === 0) {
      setSelectedExperimentId(null)
      return
    }
    if (
      selectedExperimentId === null ||
      !experiments.some((exp) => exp.id === selectedExperimentId)
    ) {
      setSelectedExperimentId(experiments[0]!.id)
    }
  }, [experiments, selectedExperimentId])

  const selectedExperiment = useMemo(
    () => experiments.find((exp) => exp.id === selectedExperimentId) ?? null,
    [experiments, selectedExperimentId],
  )

  const resultsParams = useMemo<ExperimentResultsQueryParams>(() => {
    const parsedAlpha = Number(alphaOverride)
    const parsedMin = Number(minSampleOverride)
    return {
      ...(alphaOverride.trim().length > 0 && Number.isFinite(parsedAlpha) && parsedAlpha > 0 && parsedAlpha < 1
        ? { alpha: parsedAlpha }
        : {}),
      ...(minSampleOverride.trim().length > 0 && Number.isSafeInteger(parsedMin) && parsedMin >= 0
        ? { min_sample_size: parsedMin }
        : {}),
      ...(selectedExperiment?.metric_type === 'continuous' ? { aggregation } : {}),
    }
  }, [alphaOverride, minSampleOverride, aggregation, selectedExperiment?.metric_type])

  const resultsQuery = useQuery({
    queryKey:
      selectedExperiment !== null
        ? queryKeys.experimentResults(projectId, selectedExperiment.id, resultsParams)
        : ['experiment-results', projectId, 'none'],
    queryFn: ({ signal }) =>
      api.getExperimentResults(projectId, selectedExperiment!.id, resultsParams, { signal }),
    enabled: selectedExperiment !== null,
  })

  const createMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      input,
    }: {
      readonly projectId: number
      readonly input: CreateExperimentInput
    }) => api.createExperiment(targetProjectId, input),
    onSuccess: (created, variables) => {
      const targetProjectId = Number.isFinite(created.project_id)
        ? created.project_id
        : variables.projectId
      queryClient.setQueryData<ExperimentsListResponse>(
        queryKeys.experiments(targetProjectId),
        (previous) => {
          const current = previous?.experiments ?? []
          const filtered = current.filter((item) => item.id !== created.id)
          return { experiments: [...filtered, created] }
        },
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.experiments(targetProjectId) })
      if (mountedRef.current && targetProjectId === projectId) {
        setSelectedExperimentId(created.id)
      }
    },
  })

  const patchMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      id,
      input,
    }: {
      readonly projectId: number
      readonly id: number
      readonly input: PatchExperimentRequest
    }) => api.patchExperiment(targetProjectId, id, input),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.experiments(variables.projectId) })
      void queryClient.invalidateQueries({
        queryKey: ['project', variables.projectId, 'experiments', variables.id],
      })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: ({
      projectId: targetProjectId,
      id,
    }: {
      readonly projectId: number
      readonly id: number
    }) => api.deleteExperiment(targetProjectId, id),
    onSuccess: (_data, variables) => {
      queryClient.removeQueries({
        queryKey: ['project', variables.projectId, 'experiments', variables.id],
      })
      void queryClient.invalidateQueries({
        queryKey: queryKeys.experiments(variables.projectId),
        exact: true,
      })
      if (mountedRef.current && variables.projectId === projectId) {
        setSelectedExperimentId((prev) => (prev === variables.id ? null : prev))
      }
    },
  })

  const results = resultsQuery.data
  const srmAssessment = useMemo(
    () => (results !== undefined ? assessExperimentSrm(results) : null),
    [results],
  )

  return (
    <div className="space-y-6">
      <PageHeader
        title="A/B Experiments"
        subtitle="Rigorous experiment readout with Sample Ratio Mismatch (SRM) detection, Holm-Bonferroni correction, Newcombe-Wilson & Welch CIs, and Bayesian win probabilities."
        actions={
          <Button
            variant="primary"
            onClick={() => {
              setEditingExperiment(null)
              setModalOpen(true)
            }}
          >
            + New Experiment
          </Button>
        }
      />

      {experimentsQuery.isPending ? (
        <LoadingState label="Loading experiments…" />
      ) : experimentsQuery.isError ? (
        <ErrorBanner
          title="Failed to load experiments"
          error={experimentsQuery.error}
          onRetry={() => void experimentsQuery.refetch()}
        />
      ) : experiments.length === 0 ? (
        <EmptyState
          title="No experiments created yet"
          description="Create an A/B experiment backed by a multivariate feature flag to measure conversion or continuous metric lift."
          action={
            <Button
              variant="primary"
              onClick={() => {
                setEditingExperiment(null)
                setModalOpen(true)
              }}
            >
              + Create First Experiment
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          {patchMutation.isError && patchMutation.variables?.projectId === projectId ? (
            <ErrorBanner title="Failed to update experiment" error={patchMutation.error} />
          ) : null}
          {deleteMutation.isError && deleteMutation.variables?.projectId === projectId ? (
            <ErrorBanner title="Failed to delete experiment" error={deleteMutation.error} />
          ) : null}
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            <div className="space-y-2.5 xl:col-span-4">
            {experiments.map((exp) => {
              const selected = exp.id === selectedExperimentId
              const isPatchingRow =
                patchMutation.isPending &&
                patchMutation.variables?.projectId === projectId &&
                patchMutation.variables?.id === exp.id
              const isDeletingRow =
                deleteMutation.isPending &&
                deleteMutation.variables?.projectId === projectId &&
                deleteMutation.variables?.id === exp.id
              return (
                <div
                  key={exp.id}
                  onClick={() => setSelectedExperimentId(exp.id)}
                  className="rt-surface cursor-pointer rounded-xl p-4 transition-colors"
                  style={
                    selected
                      ? {
                          borderColor: 'var(--accent)',
                          boxShadow: '0 0 0 1px var(--accent)',
                        }
                      : undefined
                  }
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>
                        {exp.name}
                      </div>
                      <div className="mt-0.5 font-mono text-xs" style={{ color: 'var(--text-muted)' }}>
                        flag: {exp.feature_flag_key}
                      </div>
                    </div>
                    <Badge tone={STATUS_TONE[exp.status]}>{exp.status}</Badge>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
                    <Badge tone="neutral">{exp.metric_type}</Badge>
                    <span className="font-mono">goal: {exp.goal_event}</span>
                  </div>

                  <div
                    className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-2.5"
                    style={{ borderTop: '1px solid var(--border-subtle)' }}
                    onClick={(event) => event.stopPropagation()}
                  >
                    <select
                      aria-label={`Status for ${exp.name}`}
                      className="rt-input py-1 text-xs"
                      disabled={isPatchingRow || isDeletingRow}
                      value={exp.status}
                      onChange={(event) => {
                        patchMutation.mutate({
                          projectId,
                          id: exp.id,
                          input: { status: event.target.value as ExperimentStatus },
                        })
                      }}
                    >
                      <option value="draft">Draft</option>
                      <option value="running">Running</option>
                      <option value="paused">Paused</option>
                      <option value="completed">Completed</option>
                    </select>
                    <div className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={isDeletingRow}
                        onClick={() => {
                          patchMutation.reset()
                          setEditingExperiment(exp)
                          setModalOpen(true)
                        }}
                      >
                        Edit
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        loading={isDeletingRow}
                        onClick={() => {
                          deleteMutation.mutate({ projectId, id: exp.id })
                        }}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="space-y-5 xl:col-span-8">
            {selectedExperiment !== null ? (
              <>
                <Card
                  title={selectedExperiment.name}
                  subtitle={
                    selectedExperiment.description ??
                    `Flag "${selectedExperiment.feature_flag_key}" • Goal "${selectedExperiment.goal_event}"`
                  }
                  actions={
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0.001"
                        max="0.5"
                        aria-label="Analysis alpha override"
                        placeholder={`α=${selectedExperiment.alpha}`}
                        className="rt-input w-24 py-1 text-xs"
                        value={alphaOverride}
                        onChange={(event) => setAlphaOverride(event.target.value)}
                      />
                      <input
                        type="number"
                        min={0}
                        aria-label="Min sample size override"
                        placeholder={`min=${selectedExperiment.min_sample_size}`}
                        className="rt-input w-28 py-1 text-xs"
                        value={minSampleOverride}
                        onChange={(event) => setMinSampleOverride(event.target.value)}
                      />
                      {selectedExperiment.metric_type === 'continuous' ? (
                        <select
                          aria-label="Continuous aggregation"
                          className="rt-input py-1 text-xs"
                          value={aggregation}
                          onChange={(event) =>
                            setAggregation(event.target.value as ExperimentContinuousAggregation)
                          }
                        >
                          <option value="sum_per_user">Sum / user</option>
                          <option value="avg_per_user">Avg / user</option>
                        </select>
                      ) : null}
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void resultsQuery.refetch()}
                      >
                        Refresh
                      </Button>
                    </div>
                  }
                >
                  {resultsQuery.isPending ? (
                    <LoadingState label="Computing statistical results…" />
                  ) : resultsQuery.isError ? (
                    <ErrorBanner
                      title="Failed to compute experiment results"
                      error={resultsQuery.error}
                      onRetry={() => void resultsQuery.refetch()}
                    />
                  ) : results !== undefined && srmAssessment !== null ? (
                    <div className="space-y-5">
                      {srmAssessment.alert ? (
                        <div
                          role="alert"
                          data-testid="srm-alert-banner"
                          className="rounded-xl p-4"
                          style={{
                            backgroundColor: 'var(--danger-soft)',
                            border: '2px solid var(--danger)',
                            color: 'var(--danger-fg)',
                          }}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-sm font-bold">
                              Sample Ratio Mismatch (SRM) Detected
                            </div>
                            <Badge tone="danger">
                              χ² = {formatFiniteFixed(results.srm.chi_squared, 2)} • df ={' '}
                              {Number.isFinite(results.srm.degrees_of_freedom)
                                ? results.srm.degrees_of_freedom
                                : '—'}{' '}
                              • p = {formatPValue(results.srm.p_value)}
                            </Badge>
                          </div>
                          <p className="mt-1.5 text-xs leading-relaxed">
                            Observed variant traffic differs significantly from configured weights (
                            p &lt; 0.001). Do not trust lift or significance conclusions until flag
                            assignment, caching, or bot filtering is investigated.
                          </p>
                          <div className="mt-3 flex flex-wrap gap-2 font-mono text-xs tabular-nums">
                            {srmAssessment.variants.map((item) => (
                              <span
                                key={item.key}
                                className="rounded-md px-2 py-1"
                                style={{
                                  backgroundColor: 'var(--bg-input)',
                                  color: 'var(--text-primary)',
                                }}
                              >
                                {item.key}: {formatCompactNumber(item.observed)} obs /{' '}
                                {formatFiniteFixed(item.expected, 1)} exp (
                                {formatFiniteFixed(item.ratio, 2)}×)
                              </span>
                            ))}
                          </div>
                        </div>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        {!srmAssessment.alert ? (
                          <Badge tone="success">
                            SRM Check Passed (χ² = {formatFiniteFixed(results.srm.chi_squared, 2)},
                            p = {formatPValue(results.srm.p_value)})
                          </Badge>
                        ) : (
                          <Badge tone="danger">SRM Warning Active</Badge>
                        )}
                        {results.metric_type === 'conversion' && results.omnibus !== null ? (
                          <Badge tone="info">
                            Omnibus χ² = {formatFiniteFixed(results.omnibus.chi_squared, 2)} (df ={' '}
                            {Number.isFinite(results.omnibus.degrees_of_freedom)
                              ? results.omnibus.degrees_of_freedom
                              : '—'}
                            , p = {formatPValue(results.omnibus.p_value)})
                          </Badge>
                        ) : null}
                      </div>

                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <StatCard
                          label="Total Exposures"
                          value={formatCompactNumber(results.total_exposures)}
                        />
                        <StatCard
                          label="Multi-Variant Users"
                          value={formatCompactNumber(results.multiple_variant_exposures)}
                          tone={results.multiple_variant_exposures > 0 ? 'warning' : 'neutral'}
                        />
                        <StatCard
                          label="Alpha (α)"
                          value={Number.isFinite(results.alpha) ? String(results.alpha) : '—'}
                        />
                        <StatCard
                          label="Min Sample"
                          value={formatCompactNumber(results.min_sample_size)}
                        />
                      </div>

                      {results.metric_type === 'conversion' ? (
                        <ConversionResultsTable
                          variants={rankExperimentVariants<ConversionVariantStats>(results.variants)}
                        />
                      ) : (
                        <ContinuousResultsTable
                          variants={rankExperimentVariants<ContinuousVariantStats>(results.variants)}
                        />
                      )}
                    </div>
                  ) : null}
                </Card>
              </>
            ) : null}
          </div>
          </div>
        </div>
      )}

      {modalOpen && (editingExperiment === null || editingExperiment.project_id === projectId) ? (
        <ExperimentFormModal
          key={
            editingExperiment !== null
              ? `edit-${projectId}-${editingExperiment.id}`
              : `create-${projectId}`
          }
          open={modalOpen}
          projectId={projectId}
          editing={editingExperiment}
          onClose={() => {
            if (mountedRef.current) {
              setModalOpen(false)
              setEditingExperiment(null)
            }
          }}
          onSubmitCreate={async (targetProjectId, input) => {
            await createMutation.mutateAsync({ projectId: targetProjectId, input })
          }}
          onSubmitEdit={async (targetProjectId, id, input) => {
            await patchMutation.mutateAsync({ projectId: targetProjectId, id, input })
          }}
        />
      ) : null}
    </div>
  )
}

function ConversionResultsTable({
  variants,
}: {
  readonly variants: readonly ConversionVariantStats[]
}) {
  return (
    <div
      className="overflow-x-auto rounded-lg"
      style={{ border: '1px solid var(--border-subtle)' }}
    >
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderBottom: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <th className="px-3 py-2.5 font-semibold uppercase">Variant</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Exposures</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Conv.</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Rate</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Abs / Rel Lift</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">z / Raw p</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Holm Adj. p</th>
            <th className="px-3 py-2.5 font-semibold uppercase">Newcombe-Wilson CI</th>
            <th className="px-3 py-2.5 font-semibold uppercase">Bayesian P(Beat)</th>
            <th className="px-3 py-2.5 font-semibold uppercase">Status</th>
          </tr>
        </thead>
        <tbody>
          {variants.map((v) => {
            const sig = SIG_LABEL[v.status]
            const winTier = classifyBayesianWinProbability(v.bayesian_prob_beat_control)
            const tierMeta = BAYESIAN_TIER_META[winTier]
            const probPct =
              v.bayesian_prob_beat_control !== null && Number.isFinite(v.bayesian_prob_beat_control)
                ? Math.min(100, Math.max(0, v.bayesian_prob_beat_control * 100))
                : null

            return (
              <tr key={v.key} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                <td className="px-3 py-2.5 font-mono font-semibold whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span>{v.key}</span>
                    {v.is_control ? <Badge tone="accent">Control</Badge> : null}
                  </div>
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {formatCompactNumber(v.exposures)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {formatCompactNumber(v.conversions)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                  {formatPercent(v.conversion_rate, { isFraction: true, decimals: 2 })}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                  {v.is_control || v.absolute_lift === null ? (
                    <span style={{ color: 'var(--text-muted)' }}>Baseline</span>
                  ) : (
                    <div>
                      <div>
                        {formatSignedLift(v.absolute_lift, { isFraction: true, decimals: 2 })}
                      </div>
                      {v.relative_lift !== null ? (
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          ({formatSignedLift(v.relative_lift, { isFraction: true, decimals: 1 })}{' '}
                          rel)
                        </div>
                      ) : null}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                  {v.p_value === null ? (
                    '—'
                  ) : (
                    <div>
                      <div>
                        z={v.z_score !== null ? formatFiniteFixed(v.z_score, 2) : '—'}
                      </div>
                      <div style={{ color: 'var(--text-muted)' }}>p={formatPValue(v.p_value)}</div>
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                  {v.adjusted_p_value !== null ? formatPValue(v.adjusted_p_value) : '—'}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums whitespace-nowrap">
                  {formatConfidenceInterval(v.confidence_interval, {
                    isFraction: true,
                    decimals: 2,
                  })}
                </td>
                <td className="min-w-[130px] px-3 py-2.5">
                  {probPct === null ? (
                    <span style={{ color: 'var(--text-muted)' }}>—</span>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-1 font-mono tabular-nums">
                        <span>{formatPercent(probPct)}</span>
                        <Badge tone={tierMeta.tone}>{tierMeta.label}</Badge>
                      </div>
                      <div
                        className="h-1.5 w-full overflow-hidden rounded-full"
                        style={{ backgroundColor: 'var(--bg-subtle)' }}
                      >
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${probPct.toFixed(1)}%`,
                            backgroundColor:
                              probPct >= 80
                                ? 'var(--success)'
                                : probPct <= 20
                                  ? 'var(--danger)'
                                  : 'var(--accent)',
                          }}
                        />
                      </div>
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  {v.is_control ? (
                    <Badge tone="neutral">Control</Badge>
                  ) : (
                    <Badge tone={sig.tone}>{sig.label}</Badge>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function ContinuousResultsTable({
  variants,
}: {
  readonly variants: readonly ContinuousVariantStats[]
}) {
  return (
    <div
      className="overflow-x-auto rounded-lg"
      style={{ border: '1px solid var(--border-subtle)' }}
    >
      <table className="w-full border-collapse text-left text-xs">
        <thead>
          <tr
            style={{
              backgroundColor: 'var(--bg-elevated)',
              borderBottom: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <th className="px-3 py-2.5 font-semibold uppercase">Variant</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Count</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Mean</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Std Dev</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Abs / Rel Lift</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Welch t (df)</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Raw p</th>
            <th className="px-3 py-2.5 text-right font-semibold uppercase">Holm Adj. p</th>
            <th className="px-3 py-2.5 font-semibold uppercase">Welch CI</th>
            <th className="px-3 py-2.5 font-semibold uppercase">Status</th>
          </tr>
        </thead>
        <tbody>
          {variants.map((v) => {
            const sig = SIG_LABEL[v.status]
            const stdDev =
              Number.isFinite(v.variance) && v.variance >= 0 ? Math.sqrt(v.variance) : Number.NaN
            return (
              <tr key={v.key} style={{ borderBottom: '1px solid var(--border-subtle)' }}>
                <td className="px-3 py-2.5 font-mono font-semibold whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span>{v.key}</span>
                    {v.is_control ? <Badge tone="accent">Control</Badge> : null}
                  </div>
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {formatCompactNumber(v.count)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                  {formatFiniteFixed(v.mean, 2)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {formatFiniteFixed(stdDev, 2)}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                  {v.is_control || v.absolute_lift === null ? (
                    <span style={{ color: 'var(--text-muted)' }}>Baseline</span>
                  ) : (
                    <div>
                      <div>{formatSignedFiniteFixed(v.absolute_lift, 2)}</div>
                      {v.relative_lift !== null ? (
                        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          ({formatSignedLift(v.relative_lift, { isFraction: true, decimals: 1 })}{' '}
                          rel)
                        </div>
                      ) : null}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                  {v.t_statistic !== null && Number.isFinite(v.t_statistic)
                    ? `t=${formatFiniteFixed(v.t_statistic, 2)}${
                        v.degrees_of_freedom !== null && Number.isFinite(v.degrees_of_freedom)
                          ? ` (${formatFiniteFixed(v.degrees_of_freedom, 1)})`
                          : ''
                      }`
                    : '—'}
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums">
                  {v.p_value !== null ? formatPValue(v.p_value) : '—'}
                </td>
                <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums">
                  {v.adjusted_p_value !== null ? formatPValue(v.adjusted_p_value) : '—'}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums whitespace-nowrap">
                  {formatContinuousConfidenceInterval(v.confidence_interval, 2)}
                </td>
                <td className="px-3 py-2.5 whitespace-nowrap">
                  {v.is_control ? (
                    <Badge tone="neutral">Control</Badge>
                  ) : (
                    <Badge tone={sig.tone}>{sig.label}</Badge>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
