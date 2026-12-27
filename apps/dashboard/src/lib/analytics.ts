import type {
  ConfidenceInterval,
  ContinuousVariantStats,
  ConversionVariantStats,
  ExperimentResultsResponse,
  FunnelStepResult,
  RetentionCohortRow,
  ServerHealthSnapshot,
  SignificanceStatus,
} from '../api/types.js'
import { formatSignedLift } from './formatters.js'
import type { PercentFormatOptions } from './formatters.js'

export interface SeriesSummary {
  readonly count: number
  readonly total: number
  readonly min: number
  readonly max: number
  readonly avg: number
  readonly latest: number
  readonly deltaFromPrevious: number
}

export function summarizeSeries(values: readonly number[]): SeriesSummary {
  const finiteValues: number[] = []
  for (const v of values) {
    if (Number.isFinite(v)) {
      finiteValues.push(v)
    }
  }
  if (finiteValues.length === 0) {
    return {
      count: 0,
      total: 0,
      min: 0,
      max: 0,
      avg: 0,
      latest: 0,
      deltaFromPrevious: 0,
    }
  }
  let total = 0
  let min = finiteValues[0]!
  let max = finiteValues[0]!
  for (const v of finiteValues) {
    total += v
    min = Math.min(min, v)
    max = Math.max(max, v)
  }
  const latest = finiteValues[finiteValues.length - 1]!
  const prev = finiteValues.length >= 2 ? finiteValues[finiteValues.length - 2]! : latest
  return {
    count: finiteValues.length,
    total,
    min,
    max,
    avg: total / finiteValues.length,
    latest,
    deltaFromPrevious: latest - prev,
  }
}

export function computeDauMauStickiness(dau: number, mau: number): number {
  if (!Number.isFinite(dau) || !Number.isFinite(mau) || mau <= 0) {
    return 0
  }
  return Math.min(1, Math.max(0, dau / mau))
}

export interface DerivedFunnelStep {
  readonly stepIndex: number
  readonly event: string
  readonly name: string
  readonly count: number
  readonly dropOffCount: number
  readonly dropOffRate: number
  readonly conversionFromStart: number
  readonly conversionFromPrevious: number
}

export interface DerivedFunnelMetrics {
  readonly steps: readonly DerivedFunnelStep[]
  readonly overallConversionRate: number
  readonly totalDropOffCount: number
  readonly biggestDropOffStepIndex: number | null
}

function nonNegativeFinite(value: number): number {
  return Number.isFinite(value) ? Math.max(0, value) : 0
}

export function deriveFunnelMetrics(steps: readonly FunnelStepResult[]): DerivedFunnelMetrics {
  if (steps.length === 0) {
    return {
      steps: [],
      overallConversionRate: 0,
      totalDropOffCount: 0,
      biggestDropOffStepIndex: null,
    }
  }
  const firstCount = nonNegativeFinite(steps[0]!.count)
  const derived: DerivedFunnelStep[] = []
  let biggestDropOffStepIndex: number | null = null
  let maxDropOff = 0

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const count = nonNegativeFinite(step.count)
    const prevCount = i === 0 ? count : nonNegativeFinite(steps[i - 1]!.count)
    const dropOffCount = i === 0 ? 0 : Math.max(0, prevCount - count)
    const dropOffRate = i === 0 || prevCount <= 0 ? 0 : Math.min(1, dropOffCount / prevCount)
    const conversionFromStart = firstCount <= 0 ? 0 : Math.min(1, count / firstCount)
    const conversionFromPrevious =
      i === 0 ? (count > 0 ? 1 : 0) : prevCount <= 0 ? 0 : Math.min(1, count / prevCount)

    if (dropOffCount > maxDropOff) {
      maxDropOff = dropOffCount
      biggestDropOffStepIndex = step.step_index
    }

    derived.push({
      stepIndex: step.step_index,
      event: step.event,
      name: step.name,
      count,
      dropOffCount,
      dropOffRate,
      conversionFromStart,
      conversionFromPrevious,
    })
  }

  const lastCount = nonNegativeFinite(steps[steps.length - 1]!.count)
  const overallConversionRate = firstCount <= 0 ? 0 : Math.min(1, lastCount / firstCount)
  const totalDropOffCount = Math.max(0, firstCount - lastCount)

  return {
    steps: derived,
    overallConversionRate,
    totalDropOffCount,
    biggestDropOffStepIndex,
  }
}

export type RetentionIntensityBucket = 0 | 1 | 2 | 3 | 4

export interface RetentionHeatmapCell {
  readonly periodIndex: number
  readonly count: number
  readonly percentage: number
  readonly intensity: number
  readonly bucket: RetentionIntensityBucket
}

export interface RetentionHeatmapRow {
  readonly date: string
  readonly size: number
  readonly cells: readonly RetentionHeatmapCell[]
}

export interface RetentionPeriodAverage {
  readonly periodIndex: number
  readonly weightedPct: number
  readonly unweightedPct: number
  readonly cohortCount: number
}

export interface RetentionHeatmapModel {
  readonly maxPeriods: number
  readonly rows: readonly RetentionHeatmapRow[]
  readonly periodAverages: readonly RetentionPeriodAverage[]
}

function intensityBucket(intensity: number): RetentionIntensityBucket {
  if (intensity <= 0) return 0
  if (intensity <= 0.25) return 1
  if (intensity <= 0.5) return 2
  if (intensity <= 0.75) return 3
  return 4
}

export function computeRetentionHeatmap(
  cohorts: readonly RetentionCohortRow[],
): RetentionHeatmapModel {
  let maxPeriods = 0
  for (const cohort of cohorts) {
    maxPeriods = Math.max(maxPeriods, cohort.counts.length, cohort.percentages.length)
  }

  const rows: RetentionHeatmapRow[] = cohorts.map((cohort) => {
    const size = nonNegativeFinite(cohort.size)
    const len = Math.max(cohort.counts.length, cohort.percentages.length)
    const cells: RetentionHeatmapCell[] = []
    for (let p = 0; p < len; p++) {
      const rawPct = cohort.percentages[p]
      const rawCount = cohort.counts[p]
      const count = rawCount !== undefined ? nonNegativeFinite(rawCount) : 0
      const percentage =
        rawPct !== undefined && Number.isFinite(rawPct)
          ? Math.min(100, Math.max(0, rawPct))
          : size > 0
            ? Math.min(100, Math.max(0, (count / size) * 100))
            : 0
      const intensity = percentage / 100
      cells.push({
        periodIndex: p,
        count,
        percentage,
        intensity,
        bucket: intensityBucket(intensity),
      })
    }
    return {
      date: cohort.date,
      size,
      cells,
    }
  })

  const periodAverages: RetentionPeriodAverage[] = []
  for (let p = 0; p < maxPeriods; p++) {
    let weightedNum = 0
    let weightedDen = 0
    let unweightedSum = 0
    let cohortCount = 0
    for (const row of rows) {
      const cell = row.cells[p]
      if (cell === undefined) {
        continue
      }
      cohortCount += 1
      unweightedSum += cell.percentage
      weightedNum += cell.percentage * row.size
      weightedDen += row.size
    }
    periodAverages.push({
      periodIndex: p,
      weightedPct: weightedDen > 0 ? weightedNum / weightedDen : 0,
      unweightedPct: unweightedSum / cohortCount,
      cohortCount,
    })
  }

  return {
    maxPeriods,
    rows,
    periodAverages,
  }
}

export interface ExperimentSrmVariantRatio {
  readonly key: string
  readonly observed: number
  readonly expected: number
  readonly ratio: number
}

export interface ExperimentSrmAssessment {
  readonly alert: boolean
  readonly severity: 'ok' | 'critical'
  readonly pValue: number
  readonly chiSquared: number
  readonly observedTotal: number
  readonly expectedTotal: number
  readonly variants: readonly ExperimentSrmVariantRatio[]
}

export function assessExperimentSrm(results: ExperimentResultsResponse): ExperimentSrmAssessment {
  const alert =
    results.srm.srm_detected ||
    (Number.isFinite(results.srm.p_value) && results.srm.p_value < 0.001)
  let observedTotal = 0
  let expectedTotal = 0
  const variants: ExperimentSrmVariantRatio[] = results.variants.map((variant, idx) => {
    const rawObserved =
      results.metric_type === 'conversion'
        ? (variant as ConversionVariantStats).exposures
        : (variant as ContinuousVariantStats).count
    const observed = nonNegativeFinite(rawObserved)
    const expected = nonNegativeFinite(results.srm.expected_counts[idx] ?? 0)
    observedTotal += observed
    expectedTotal += expected
    const ratio = nonNegativeFinite(observed / expected)
    return {
      key: variant.key,
      observed,
      expected,
      ratio,
    }
  })

  return {
    alert,
    severity: alert ? 'critical' : 'ok',
    pValue: results.srm.p_value,
    chiSquared: results.srm.chi_squared,
    observedTotal,
    expectedTotal,
    variants,
  }
}

const SIGNIFICANCE_RANK: Readonly<Record<SignificanceStatus, number>> = {
  significant_positive: 0,
  significant_negative: 1,
  not_significant: 2,
  insufficient_data: 3,
}

function finiteLiftOrNegInf(lift: number | null): number {
  return lift !== null && Number.isFinite(lift) ? lift : Number.NEGATIVE_INFINITY
}

export function rankExperimentVariants<
  T extends ConversionVariantStats | ContinuousVariantStats,
>(variants: readonly T[]): readonly T[] {
  return [...variants].sort((a, b) => {
    if (a.is_control !== b.is_control) {
      return a.is_control ? -1 : 1
    }
    const statusDiff = SIGNIFICANCE_RANK[a.status] - SIGNIFICANCE_RANK[b.status]
    if (statusDiff !== 0) {
      return statusDiff
    }
    const aLift = finiteLiftOrNegInf(a.absolute_lift)
    const bLift = finiteLiftOrNegInf(b.absolute_lift)
    if (aLift !== bLift) {
      return bLift - aLift
    }
    return a.key.localeCompare(b.key, 'en')
  })
}

export type BayesianWinTier =
  | 'unknown'
  | 'strong_win'
  | 'likely_win'
  | 'inconclusive'
  | 'likely_loss'
  | 'strong_loss'

export function classifyBayesianWinProbability(prob: number | null): BayesianWinTier {
  const numeric = prob ?? Number.NaN
  if (!Number.isFinite(numeric)) {
    return 'unknown'
  }
  const clamped = Math.min(1, Math.max(0, numeric))
  if (clamped >= 0.95) return 'strong_win'
  if (clamped >= 0.8) return 'likely_win'
  if (clamped >= 0.2) return 'inconclusive'
  if (clamped >= 0.05) return 'likely_loss'
  return 'strong_loss'
}

export function formatConfidenceInterval(
  ci: ConfidenceInterval | null,
  options?: PercentFormatOptions,
): string {
  if (ci === null) {
    return '—'
  }
  const scale = options?.isFraction === true ? 100 : 1
  if (!Number.isFinite(ci.lower * scale) || !Number.isFinite(ci.upper * scale)) {
    return '—'
  }
  const lowerStr = formatSignedLift(ci.lower, options)
  const upperStr = formatSignedLift(ci.upper, options)
  const scaledLevel = ci.level * 100
  const levelPct = Number.isFinite(scaledLevel) ? Math.round(scaledLevel) : 95
  return `[${lowerStr}, ${upperStr}] (${levelPct}% CI)`
}

export type HealthSeverity = 'healthy' | 'warning' | 'critical'

export interface ServerHealthAssessment {
  readonly overall: HealthSeverity
  readonly memory: HealthSeverity
  readonly disk: HealthSeverity
  readonly queryLatency: HealthSeverity
  readonly cost: HealthSeverity
  readonly backups: HealthSeverity
}

const HEALTH_LEVELS: readonly HealthSeverity[] = ['healthy', 'warning', 'critical']

const HEALTH_RANK: Readonly<Record<HealthSeverity, number>> = {
  healthy: 0,
  warning: 1,
  critical: 2,
}

function allFinite(...values: readonly number[]): boolean {
  return values.every(Number.isFinite)
}

export function evaluateServerHealth(snapshot: ServerHealthSnapshot): ServerHealthAssessment {
  const memory: HealthSeverity =
    !allFinite(
      snapshot.memory.rss_bytes,
      snapshot.memory.limit_bytes,
      snapshot.memory.target_bytes,
      snapshot.memory.utilization_pct,
    ) ||
    snapshot.memory.rss_bytes >= snapshot.memory.limit_bytes ||
    snapshot.memory.utilization_pct >= 90
      ? 'critical'
      : !snapshot.memory.within_target || snapshot.memory.rss_bytes > snapshot.memory.target_bytes
        ? 'warning'
        : 'healthy'

  const disk: HealthSeverity =
    !allFinite(snapshot.disk.total_bytes, snapshot.disk.budget_bytes, snapshot.disk.used_pct) ||
    snapshot.disk.used_pct >= 90 ||
    snapshot.disk.total_bytes >= snapshot.disk.budget_bytes
      ? 'critical'
      : snapshot.disk.used_pct >= 75
        ? 'warning'
        : 'healthy'

  const queryLatency: HealthSeverity =
    !allFinite(
      snapshot.query_latency.sample_count,
      snapshot.query_latency.p95_ms,
      snapshot.query_latency.sla_ms,
    ) ||
    (snapshot.query_latency.sample_count > 0 &&
      snapshot.query_latency.p95_ms > snapshot.query_latency.sla_ms)
      ? 'critical'
      : snapshot.query_latency.sample_count > 0 &&
          snapshot.query_latency.p95_ms > snapshot.query_latency.sla_ms * 0.8
        ? 'warning'
        : 'healthy'

  const cost: HealthSeverity =
    !allFinite(snapshot.cost.projected_monthly_usd, snapshot.cost.budget_usd) ||
    !snapshot.cost.within_budget ||
    snapshot.cost.projected_monthly_usd > snapshot.cost.budget_usd
      ? 'critical'
      : snapshot.cost.projected_monthly_usd >= snapshot.cost.budget_usd * 0.85
        ? 'warning'
        : 'healthy'

  const backups: HealthSeverity =
    !allFinite(
      snapshot.backups.failed_count,
      snapshot.backups.succeeded_count,
      snapshot.backups.total_count,
    ) ||
    (snapshot.backups.failed_count > 0 && snapshot.backups.succeeded_count === 0)
      ? 'critical'
      : snapshot.backups.failed_count > 0 || snapshot.backups.total_count === 0
        ? 'warning'
        : 'healthy'

  const maxRank = Math.max(
    HEALTH_RANK[memory],
    HEALTH_RANK[disk],
    HEALTH_RANK[queryLatency],
    HEALTH_RANK[cost],
    HEALTH_RANK[backups],
  )

  return {
    overall: HEALTH_LEVELS[maxRank]!,
    memory,
    disk,
    queryLatency,
    cost,
    backups,
  }
}
