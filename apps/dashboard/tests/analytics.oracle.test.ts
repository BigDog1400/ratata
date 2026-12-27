/*
 * Contract — Pure Product Analytics, Funnel, Retention, Experiment & Server Health Logic
 *
 * Owns:
 *   - src/lib/analytics.ts
 *
 * Laws verified:
 *   1. analytics-series-funnel-retention: summarizeSeries, computeDauMauStickiness,
 *      deriveFunnelMetrics, and computeRetentionHeatmap match independent reference calculations
 *      including NaN filtering, drop-off tie-breaking, heatmap intensity bucketing, and weighted averages.
 *   2. experiments-and-server-health: assessExperimentSrm, rankExperimentVariants,
 *      classifyBayesianWinProbability, formatConfidenceInterval, and evaluateServerHealth match
 *      exact SRM/significance/Fly+Tigris threshold rules across every exact boundary.
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import type {
  ConfidenceInterval,
  ContinuousVariantStats,
  ConversionVariantStats,
  ExperimentResultsResponse,
  FunnelStepResult,
  RetentionCohortRow,
  ServerHealthSnapshot,
  SignificanceStatus,
} from '../src/api/types.js'
import {
  assessExperimentSrm,
  classifyBayesianWinProbability,
  computeDauMauStickiness,
  computeRetentionHeatmap,
  deriveFunnelMetrics,
  evaluateServerHealth,
  formatConfidenceInterval,
  rankExperimentVariants,
  summarizeSeries,
} from '../src/lib/analytics.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(
  fn: () => T,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

// ---------------------------------------------------------------------------
// Property 1: Series, Stickiness, Funnel, Retention Heatmap
// ---------------------------------------------------------------------------

interface AnalyticsHistory {
  readonly preset:
    | 'generated'
    | 'empty-everything'
    | 'single-point-and-zero-step-funnel'
    | 'all-heatmap-buckets-and-dropoff-tie'
    | 'nan-infinity-funnel-and-retention'
  readonly series: readonly number[]
  readonly dau: number
  readonly mau: number
  readonly stepCounts: readonly number[]
  readonly cohorts: readonly {
    readonly date: string
    readonly size: number
    readonly counts: readonly number[]
    readonly percentages: readonly number[]
  }[]
}

interface AnalyticsPlan {
  readonly series: readonly number[]
  readonly dau: number
  readonly mau: number
  readonly funnelSteps: readonly FunnelStepResult[]
  readonly cohorts: readonly RetentionCohortRow[]
}

const analyticsHistoryArb: fc.Arbitrary<AnalyticsHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'empty-everything',
    'single-point-and-zero-step-funnel',
    'all-heatmap-buckets-and-dropoff-tie',
    'nan-infinity-funnel-and-retention',
  ),
  series: fc.array(
    fc.oneof(
      fc.double({ min: -500, max: 500, noNaN: false, noDefaultInfinity: false }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 0, 10),
    ),
    { minLength: 0, maxLength: 8 },
  ),
  dau: fc.oneof(
    fc.double({ min: -10, max: 500, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(-5, 0, Number.NaN),
  ),
  mau: fc.oneof(
    fc.double({ min: -10, max: 500, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(-5, 0, Number.NaN),
  ),
  stepCounts: fc.array(
    fc.oneof(
      fc.integer({ min: -2, max: 500 }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    ),
    { minLength: 0, maxLength: 5 },
  ),
  cohorts: fc.array(
    fc.record({
      date: fc.constantFrom('2026-01-01', '2026-01-02', '2026-01-03'),
      size: fc.oneof(
        fc.integer({ min: -5, max: 200 }),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
      ),
      counts: fc.array(
        fc.oneof(
          fc.integer({ min: -5, max: 200 }),
          fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY),
        ),
        { minLength: 0, maxLength: 5 },
      ),
      percentages: fc.array(
        fc.oneof(
          fc.double({ min: -10, max: 120, noNaN: false, noDefaultInfinity: false }),
          fc.constantFrom(0, 25, 50, 75, 100, Number.NaN, Number.POSITIVE_INFINITY),
        ),
        { minLength: 0, maxLength: 5 },
      ),
    }),
    { minLength: 0, maxLength: 4 },
  ),
})

function resolveAnalyticsPlan(h: AnalyticsHistory): AnalyticsPlan {
  if (h.preset === 'empty-everything') {
    return { series: [Number.NaN], dau: 0, mau: 0, funnelSteps: [], cohorts: [] }
  }
  if (h.preset === 'single-point-and-zero-step-funnel') {
    return {
      series: [42],
      dau: 120,
      mau: 100,
      funnelSteps: [
        {
          step_index: 0,
          event: 'visit',
          name: 'Visit',
          count: 0,
          conversion_rate_from_start: 0,
          conversion_rate_from_previous: 0,
        },
        {
          step_index: 1,
          event: 'signup',
          name: 'Signup',
          count: 0,
          conversion_rate_from_start: 0,
          conversion_rate_from_previous: 0,
        },
      ],
      cohorts: [{ date: '2026-01-01', size: 0, counts: [0], percentages: [Number.NaN] }],
    }
  }
  if (h.preset === 'all-heatmap-buckets-and-dropoff-tie') {
    return {
      series: [10, 5, 25],
      dau: 25,
      mau: 100,
      funnelSteps: [
        {
          step_index: 0,
          event: 'a',
          name: 'A',
          count: 100,
          conversion_rate_from_start: 1,
          conversion_rate_from_previous: 1,
        },
        {
          step_index: 1,
          event: 'b',
          name: 'B',
          count: 60,
          conversion_rate_from_start: 0.6,
          conversion_rate_from_previous: 0.6,
        },
        {
          step_index: 2,
          event: 'c',
          name: 'C',
          count: 20,
          conversion_rate_from_start: 0.2,
          conversion_rate_from_previous: 0.333,
        },
      ],
      cohorts: [
        { date: '2026-01-01', size: 100, counts: [100, 75, 50, 25, 0], percentages: [100, 75, 50, 25, 0] },
        { date: '2026-01-02', size: 50, counts: [40, 20], percentages: [80] },
      ],
    }
  }
  if (h.preset === 'nan-infinity-funnel-and-retention') {
    return {
      series: [Number.NaN, 10, Number.POSITIVE_INFINITY, 20],
      dau: Number.POSITIVE_INFINITY,
      mau: 100,
      funnelSteps: [
        {
          step_index: 0,
          event: 's0',
          name: 'S0',
          count: Number.NaN,
          conversion_rate_from_start: 0,
          conversion_rate_from_previous: 0,
        },
        {
          step_index: 1,
          event: 's1',
          name: 'S1',
          count: Number.POSITIVE_INFINITY,
          conversion_rate_from_start: 0,
          conversion_rate_from_previous: 0,
        },
        {
          step_index: 2,
          event: 's2',
          name: 'S2',
          count: 100,
          conversion_rate_from_start: 1,
          conversion_rate_from_previous: 1,
        },
        {
          step_index: 3,
          event: 's3',
          name: 'S3',
          count: -5,
          conversion_rate_from_start: 0,
          conversion_rate_from_previous: 0,
        },
      ],
      cohorts: [
        {
          date: '2026-01-01',
          size: 100,
          counts: [Number.NaN, Number.POSITIVE_INFINITY],
          percentages: [Number.NaN],
        },
        {
          date: '2026-01-02',
          size: Number.NaN,
          counts: [10],
          percentages: [50],
        },
        {
          date: '2026-01-03',
          size: 100,
          counts: [80],
          percentages: [80],
        },
        {
          date: '2026-01-04',
          size: Number.POSITIVE_INFINITY,
          counts: [50],
          percentages: [50],
        },
      ],
    }
  }
  return {
    series: h.series,
    dau: h.dau,
    mau: h.mau,
    funnelSteps: h.stepCounts.map((count, idx) => ({
      step_index: idx,
      event: `step_${idx}`,
      name: `Step ${idx}`,
      count,
      conversion_rate_from_start: 1,
      conversion_rate_from_previous: 1,
    })),
    cohorts: h.cohorts,
  }
}

function refNonNegFinite(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0
}

function refAnalyticsModel(c: AnalyticsPlan) {
  const finite = c.series.filter((v) => Number.isFinite(v))
  const summary =
    finite.length === 0
      ? { count: 0, total: 0, min: 0, max: 0, avg: 0, latest: 0, deltaFromPrevious: 0 }
      : {
          count: finite.length,
          total: finite.reduce((acc, v) => acc + v, 0),
          min: Math.min(...finite),
          max: Math.max(...finite),
          avg: finite.reduce((acc, v) => acc + v, 0) / finite.length,
          latest: finite[finite.length - 1]!,
          deltaFromPrevious:
            finite.length >= 2 ? finite[finite.length - 1]! - finite[finite.length - 2]! : 0,
        }

  const stickiness =
    !Number.isFinite(c.dau) || !Number.isFinite(c.mau) || c.mau <= 0
      ? 0
      : Math.min(1, Math.max(0, c.dau / c.mau))

  let funnel
  if (c.funnelSteps.length === 0) {
    funnel = {
      steps: [],
      overallConversionRate: 0,
      totalDropOffCount: 0,
      biggestDropOffStepIndex: null,
    }
  } else {
    const first = refNonNegFinite(c.funnelSteps[0]!.count)
    let maxDrop = 0
    let maxIdx: number | null = null
    const steps = c.funnelSteps.map((s, i) => {
      const cnt = refNonNegFinite(s.count)
      const prev = i === 0 ? cnt : refNonNegFinite(c.funnelSteps[i - 1]!.count)
      const drop = i === 0 ? 0 : Math.max(0, prev - cnt)
      const dropRate = i === 0 || prev <= 0 ? 0 : Math.min(1, drop / prev)
      const fromStart = first <= 0 ? 0 : Math.min(1, cnt / first)
      const fromPrev = i === 0 ? (cnt > 0 ? 1 : 0) : prev <= 0 ? 0 : Math.min(1, cnt / prev)
      if (drop > maxDrop) {
        maxDrop = drop
        maxIdx = s.step_index
      }
      return {
        stepIndex: s.step_index,
        event: s.event,
        name: s.name,
        count: cnt,
        dropOffCount: drop,
        dropOffRate: dropRate,
        conversionFromStart: fromStart,
        conversionFromPrevious: fromPrev,
      }
    })
    const last = refNonNegFinite(c.funnelSteps[c.funnelSteps.length - 1]!.count)
    funnel = {
      steps,
      overallConversionRate: first <= 0 ? 0 : Math.min(1, last / first),
      totalDropOffCount: Math.max(0, first - last),
      biggestDropOffStepIndex: maxIdx,
    }
  }

  let maxPeriods = 0
  for (const row of c.cohorts) {
    maxPeriods = Math.max(maxPeriods, row.counts.length, row.percentages.length)
  }
  const rows = c.cohorts.map((row) => {
    const size = refNonNegFinite(row.size)
    const len = Math.max(row.counts.length, row.percentages.length)
    const cells = Array.from({ length: len }, (_, p) => {
      const rawCount = row.counts[p]
      const count = rawCount !== undefined ? refNonNegFinite(rawCount) : 0
      const rawPct = row.percentages[p]
      const pct =
        rawPct !== undefined && Number.isFinite(rawPct)
          ? Math.min(100, Math.max(0, rawPct))
          : size > 0
            ? Math.min(100, Math.max(0, (count / size) * 100))
            : 0
      const intensity = pct / 100
      const bucket =
        intensity <= 0 ? 0 : intensity <= 0.25 ? 1 : intensity <= 0.5 ? 2 : intensity <= 0.75 ? 3 : 4
      return { periodIndex: p, count, percentage: pct, intensity, bucket }
    })
    return { date: row.date, size, cells }
  })

  const periodAverages = Array.from({ length: maxPeriods }, (_, p) => {
    let wNum = 0
    let wDen = 0
    let uSum = 0
    let cohortCount = 0
    for (const r of rows) {
      const cell = r.cells[p]
      if (cell !== undefined) {
        cohortCount += 1
        uSum += cell.percentage
        wNum += cell.percentage * r.size
        wDen += r.size
      }
    }
    return {
      periodIndex: p,
      weightedPct: wDen > 0 ? wNum / wDen : 0,
      unweightedPct: uSum / cohortCount,
      cohortCount,
    }
  })

  return {
    ok: true as const,
    value: {
      summary,
      stickiness,
      funnel,
      heatmap: { maxPeriods, rows, periodAverages },
      allOutputsFinite: true,
    },
  }
}

const EMPTY_ANALYTICS_STUB: Omit<AnalyticsHistory, 'preset'> = {
  series: [],
  dau: 0,
  mau: 0,
  stepCounts: [],
  cohorts: [],
}

oracleProperty({
  id: 'analytics-series-funnel-retention',
  owns: ['src/lib/analytics.ts'],
  law: {
    statement:
      'Series summaries, DAU/MAU stickiness, funnel drop-off metrics, and retention heatmaps match exact independent calculations and preserve boundary invariants.',
    authority: 'M6-A Product Analytics logic specification',
    limits: 'Finite numeric inputs plus NaN/Infinity/zero-denominator edge guards.',
  },
  histories: {
    arbitrary: analyticsHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'empty-everything',
        enters: ['empty-series'],
        build: (): AnalyticsHistory => ({ ...EMPTY_ANALYTICS_STUB, preset: 'empty-everything' }),
      },
      {
        name: 'single-point-and-zero-step-funnel',
        enters: [],
        build: (): AnalyticsHistory => ({
          ...EMPTY_ANALYTICS_STUB,
          preset: 'single-point-and-zero-step-funnel',
        }),
      },
      {
        name: 'all-heatmap-buckets-and-dropoff-tie',
        enters: ['multi-series', 'has-dropoff', 'all-buckets'],
        build: (): AnalyticsHistory => ({
          ...EMPTY_ANALYTICS_STUB,
          preset: 'all-heatmap-buckets-and-dropoff-tie',
        }),
      },
      {
        name: 'nan-infinity-funnel-and-retention',
        enters: ['multi-series'],
        build: (): AnalyticsHistory => ({
          ...EMPTY_ANALYTICS_STUB,
          preset: 'nan-infinity-funnel-and-retention',
        }),
      },
    ],
    states: ['empty-series', 'multi-series', 'has-dropoff', 'all-buckets'],
  },
  resolve: resolveAnalyticsPlan,
  label: (h) => `${h.preset}:series=${h.series.length},steps=${h.stepCounts.length}`,
  reached: (c) => {
    const out: string[] = []
    const finiteCount = c.series.filter((x) => Number.isFinite(x)).length
    if (finiteCount === 0) out.push('empty-series')
    if (finiteCount >= 2) out.push('multi-series')
    if (
      c.funnelSteps.length >= 2 &&
      refNonNegFinite(c.funnelSteps[0]!.count) > refNonNegFinite(c.funnelSteps[1]!.count)
    ) {
      out.push('has-dropoff')
    }
    if (c.cohorts.some((r) => r.percentages.includes(100) && r.percentages.includes(0))) {
      out.push('all-buckets')
    }
    return out
  },
  model: (c) => refAnalyticsModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const summary = summarizeSeries(c.series)
        const stickiness = computeDauMauStickiness(c.dau, c.mau)
        const funnel = deriveFunnelMetrics(c.funnelSteps)
        const heatmap = computeRetentionHeatmap(c.cohorts)
        const allOutputsFinite =
          Number.isFinite(summary.total) &&
          Number.isFinite(summary.avg) &&
          Number.isFinite(stickiness) &&
          Number.isFinite(funnel.overallConversionRate) &&
          Number.isFinite(funnel.totalDropOffCount) &&
          funnel.steps.every(
            (s) =>
              Number.isFinite(s.count) &&
              Number.isFinite(s.dropOffCount) &&
              Number.isFinite(s.dropOffRate) &&
              Number.isFinite(s.conversionFromStart) &&
              Number.isFinite(s.conversionFromPrevious),
          ) &&
          heatmap.rows.every(
            (r) =>
              Number.isFinite(r.size) &&
              r.cells.every(
                (cell) =>
                  Number.isFinite(cell.count) &&
                  Number.isFinite(cell.percentage) &&
                  Number.isFinite(cell.intensity) &&
                  cell.bucket >= 0 &&
                  cell.bucket <= 4,
              ),
          ) &&
          heatmap.periodAverages.every(
            (a) => Number.isFinite(a.weightedPct) && Number.isFinite(a.unweightedPct),
          )
        return {
          summary,
          stickiness,
          funnel,
          heatmap,
          allOutputsFinite,
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'analytics-series-funnel-retention', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'wrong-stickiness-clamp',
      law: 'analytics-series-funnel-retention',
      history: { constructed: 'single-point-and-zero-step-funnel' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    stickiness: 1.2,
                  },
                },
              }
            : obs,
        ),
    },
  ],
})

// ---------------------------------------------------------------------------
// Property 2: Experiments (SRM, Variant Ranking, Bayesian, CI) & Server Health
// ---------------------------------------------------------------------------

interface ExpHealthHistory {
  readonly preset:
    | 'generated'
    | 'healthy-and-srm-p-threshold'
    | 'warning-thresholds-all-dims'
    | 'critical-thresholds-all-dims'
    | 'exact-boundaries-healthy-ceiling'
    | 'exact-boundaries-critical-floor-1'
    | 'exact-boundaries-critical-floor-2'
    | 'non-finite-lifts-ci-and-fail-closed-health'
  readonly metricType: 'conversion' | 'continuous'
  readonly srmDetected: boolean
  readonly srmPValue: number
  readonly v1Exposures: number
  readonly v2Exposures: number
  readonly v1Lift: number | null
  readonly v2Lift: number | null
  readonly v1Status: SignificanceStatus
  readonly v2Status: SignificanceStatus
  readonly expected0: number
  readonly expected1: number
  readonly bayesianProb: number | null
  readonly hasCi: boolean
  readonly ciLower: number
  readonly ciUpper: number
  readonly ciLevel: number
  readonly rssBytes: number
  readonly utilPct: number
  readonly withinTarget: boolean
  readonly diskTotal: number
  readonly diskUsedPct: number
  readonly sampleCount: number
  readonly p95Ms: number
  readonly backupTotal: number
  readonly backupSucceeded: number
  readonly backupFailed: number
  readonly withinBudget: boolean
  readonly monthlyUsd: number
}

interface ExpHealthPlan {
  readonly results: ExperimentResultsResponse
  readonly bayesianProb: number | null
  readonly ci: ConfidenceInterval | null
  readonly health: ServerHealthSnapshot
}

const statusArb: fc.Arbitrary<SignificanceStatus> = fc.constantFrom(
  'significant_positive',
  'significant_negative',
  'not_significant',
  'insufficient_data',
)

const expHealthHistoryArb: fc.Arbitrary<ExpHealthHistory> = fc.record({
  preset: fc.constantFrom(
    'generated',
    'healthy-and-srm-p-threshold',
    'warning-thresholds-all-dims',
    'critical-thresholds-all-dims',
    'exact-boundaries-healthy-ceiling',
    'exact-boundaries-critical-floor-1',
    'exact-boundaries-critical-floor-2',
    'non-finite-lifts-ci-and-fail-closed-health',
  ),
  metricType: fc.constantFrom('conversion', 'continuous'),
  srmDetected: fc.boolean(),
  srmPValue: fc.oneof(
    fc.double({ min: 0, max: 1, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(0.0005, 0.001, 0.5, Number.NaN),
  ),
  v1Exposures: fc.oneof(
    fc.integer({ min: -5, max: 5000 }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  v2Exposures: fc.oneof(
    fc.integer({ min: -5, max: 5000 }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  v1Lift: fc.oneof(
    fc.constant(null),
    fc.double({ min: -0.5, max: 0.5, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  v2Lift: fc.oneof(
    fc.constant(null),
    fc.double({ min: -0.5, max: 0.5, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  v1Status: statusArb,
  v2Status: statusArb,
  expected0: fc.oneof(
    fc.double({ min: -5, max: 5000, noNaN: true }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  expected1: fc.oneof(
    fc.double({ min: -5, max: 5000, noNaN: true }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
  ),
  bayesianProb: fc.oneof(
    fc.constant(null),
    fc.double({ min: -0.1, max: 1.1, noNaN: false }),
    fc.constantFrom(0, 0.04, 0.05, 0.19, 0.2, 0.79, 0.8, 0.94, 0.95, 1, Number.NaN),
  ),
  hasCi: fc.boolean(),
  ciLower: fc.oneof(
    fc.double({ min: -0.5, max: 0.5, noNaN: false }),
    fc.constantFrom(Number.NaN, -1e307),
  ),
  ciUpper: fc.oneof(
    fc.double({ min: -0.5, max: 0.5, noNaN: false }),
    fc.constantFrom(Number.NaN, 1e307),
  ),
  ciLevel: fc.constantFrom(0.9, 0.95, 0.99, Number.NaN, 1e307, -1e307),
  rssBytes: fc.oneof(fc.integer({ min: 10_000_000, max: 300_000_000 }), fc.constant(Number.NaN)),
  utilPct: fc.oneof(fc.double({ min: 0, max: 110, noNaN: false }), fc.constant(Number.NaN)),
  withinTarget: fc.boolean(),
  diskTotal: fc.oneof(fc.integer({ min: 0, max: 6_000_000_000 }), fc.constant(Number.NaN)),
  diskUsedPct: fc.oneof(fc.double({ min: 0, max: 105, noNaN: false }), fc.constant(Number.NaN)),
  sampleCount: fc.constantFrom(0, 1, 50, Number.NaN),
  p95Ms: fc.oneof(fc.double({ min: 0, max: 500, noNaN: false }), fc.constant(Number.NaN)),
  backupTotal: fc.constantFrom(0, 1, 5, Number.NaN),
  backupSucceeded: fc.constantFrom(0, 1, 4, Number.NaN),
  backupFailed: fc.constantFrom(0, 1, Number.NaN),
  withinBudget: fc.boolean(),
  monthlyUsd: fc.oneof(fc.double({ min: 0, max: 8, noNaN: false }), fc.constant(Number.NaN)),
})

function makeHealthySnapshot(overrides?: Partial<ServerHealthSnapshot>): ServerHealthSnapshot {
  return {
    status: 'ok',
    version: '0.1.0',
    uptime_secs: 3600,
    timestamp: '2026-12-26T00:00:00Z',
    memory: {
      rss_bytes: 80_000_000,
      peak_rss_bytes: 100_000_000,
      target_bytes: 157_286_400,
      limit_bytes: 268_435_456,
      rss_mb: 76.3,
      peak_rss_mb: 95.4,
      utilization_pct: 30,
      within_target: true,
    },
    disk: {
      core_db_bytes: 1_000_000,
      core_wal_bytes: 0,
      core_shm_bytes: 0,
      events_db_bytes: 1_000_000,
      events_wal_bytes: 0,
      events_shm_bytes: 0,
      sqlite_total_bytes: 2_000_000,
      replay_staging_bytes: 0,
      tmp_bytes: 0,
      total_bytes: 2_000_000,
      budget_bytes: 5_368_709_120,
      used_pct: 1,
    },
    ingest: {
      events_per_sec: 10,
      events_per_sec_10s: 10,
      events_per_sec_1m: 10,
      queue_depth_events: 0,
      queue_depth_bytes: 0,
      max_queue_events: 10_000,
      max_queue_bytes: 10_000_000,
      total_accepted: 100,
      total_deduplicated: 0,
      total_rejected_backpressure: 0,
      total_flushes: 1,
      total_errors: 0,
    },
    query_latency: {
      sample_count: 10,
      total_queries: 10,
      over_sla_count: 0,
      sla_ms: 300,
      p50_ms: 15,
      p95_ms: 45,
      p99_ms: 80,
      max_ms: 90,
      mean_ms: 20,
    },
    object_storage: {
      backend: 'tigris',
      put_count: 5,
      list_count: 1,
      get_count: 2,
      head_count: 1,
      delete_count: 0,
      multipart_requests: 0,
      bytes_uploaded: 4096,
      bytes_downloaded: 1024,
      estimated_storage_bytes: 4096,
    },
    backups: {
      total_count: 2,
      succeeded_count: 2,
      failed_count: 0,
      total_succeeded_bytes: 4096,
    },
    cost: {
      region: 'iad',
      budget_usd: 5.0,
      within_budget: true,
      extrapolation_window_secs: 86400,
      fly_machine_usd: 1.94,
      fly_volume_usd: 0.75,
      fly_egress_usd: 0.05,
      tigris_storage_usd: 0.02,
      tigris_class_a_usd: 0.01,
      tigris_class_b_usd: 0.01,
      projected_monthly_usd: 2.78,
    },
    ...overrides,
  }
}

function makeConvVariant(
  key: string,
  isControl: boolean,
  lift: number | null,
  status: SignificanceStatus,
  exposures = 100,
): ConversionVariantStats {
  return {
    key,
    is_control: isControl,
    exposures,
    conversions: 10,
    conversion_rate: 0.1,
    absolute_lift: lift,
    relative_lift: null,
    z_score: null,
    p_value: null,
    adjusted_p_value: null,
    confidence_interval: null,
    bayesian_prob_beat_control: null,
    status,
  }
}

function resolveExpHealthPlan(h: ExpHealthHistory): ExpHealthPlan {
  if (h.preset === 'healthy-and-srm-p-threshold') {
    return {
      results: {
        experiment_id: 1,
        name: 'checkout',
        feature_flag_key: 'checkout_v2',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'purchase',
        total_exposures: 2000,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 12.1,
          degrees_of_freedom: 1,
          p_value: 0.0005,
          srm_detected: false,
          expected_counts: [1000, 1000],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [
          makeConvVariant('b', false, null, 'not_significant', 1200),
          makeConvVariant('a', false, 0.05, 'not_significant', 100),
          makeConvVariant('c', false, 0.12, 'not_significant', 100),
          makeConvVariant('control', true, null, 'not_significant', 800),
        ],
        omnibus: null,
      },
      bayesianProb: 0.95,
      ci: { lower: -0.02, upper: 0.08, level: 0.95 },
      health: makeHealthySnapshot(),
    }
  }
  if (h.preset === 'warning-thresholds-all-dims') {
    return {
      results: {
        experiment_id: 2,
        name: 'tie-break-keys',
        feature_flag_key: 'f',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'g',
        total_exposures: 100,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 0,
          degrees_of_freedom: 1,
          p_value: 0.001,
          srm_detected: false,
          expected_counts: [50, 50],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [
          makeConvVariant('z', false, 0.02, 'not_significant', 50),
          makeConvVariant('a', false, 0.02, 'not_significant', 50),
          makeConvVariant('a', false, 0.02, 'not_significant', 50),
        ],
        omnibus: null,
      },
      bayesianProb: 0.05,
      ci: { lower: 0.01, upper: 0.05, level: 1e307 },
      health: makeHealthySnapshot({
        memory: {
          ...makeHealthySnapshot().memory,
          rss_bytes: 160_000_000,
          utilization_pct: 60,
          within_target: false,
        },
        disk: { ...makeHealthySnapshot().disk, total_bytes: 4_000_000_000, used_pct: 75 },
        query_latency: { ...makeHealthySnapshot().query_latency, sample_count: 5, p95_ms: 250 },
        cost: { ...makeHealthySnapshot().cost, within_budget: true, projected_monthly_usd: 4.25 },
        backups: { total_count: 0, succeeded_count: 0, failed_count: 0, total_succeeded_bytes: 0 },
      }),
    }
  }
  if (h.preset === 'exact-boundaries-healthy-ceiling') {
    return {
      results: {
        experiment_id: 4,
        name: 'exact-healthy',
        feature_flag_key: 'f4',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'g',
        total_exposures: 200,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 0,
          degrees_of_freedom: 1,
          p_value: 0.5,
          srm_detected: false,
          expected_counts: [100, 100],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [
          makeConvVariant('control', true, null, 'not_significant', 100),
          makeConvVariant('t1', false, 0.01, 'significant_positive', 100),
        ],
        omnibus: null,
      },
      bayesianProb: 0.8,
      ci: null,
      health: makeHealthySnapshot({
        memory: {
          ...makeHealthySnapshot().memory,
          rss_bytes: 157_286_400, // exact target_bytes -> still healthy!
          utilization_pct: 89.9,
          within_target: true,
        },
        disk: {
          ...makeHealthySnapshot().disk,
          total_bytes: 5_368_709_119,
          used_pct: 74.9,
        },
        query_latency: {
          ...makeHealthySnapshot().query_latency,
          sample_count: 10,
          p95_ms: 240, // exact sla_ms * 0.8 -> still healthy!
        },
        cost: {
          ...makeHealthySnapshot().cost,
          within_budget: true,
          projected_monthly_usd: 4.24,
        },
      }),
    }
  }
  if (h.preset === 'exact-boundaries-critical-floor-1') {
    return {
      results: {
        experiment_id: 5,
        name: 'exact-crit-1',
        feature_flag_key: 'f5',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'g',
        total_exposures: 200,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 0,
          degrees_of_freedom: 1,
          p_value: 0.5,
          srm_detected: false,
          expected_counts: [100, 100],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [makeConvVariant('control', true, null, 'not_significant', 100)],
        omnibus: null,
      },
      bayesianProb: 0.2,
      ci: null,
      health: makeHealthySnapshot({
        memory: {
          ...makeHealthySnapshot().memory,
          rss_bytes: 268_435_456, // exact limit_bytes -> critical!
          utilization_pct: 50,
          within_target: true,
        },
        disk: {
          ...makeHealthySnapshot().disk,
          total_bytes: 1_000,
          used_pct: 90, // exact 90% -> critical!
        },
        query_latency: {
          ...makeHealthySnapshot().query_latency,
          sample_count: 10,
          p95_ms: 300, // exact sla_ms -> warning (NOT critical!)
        },
        cost: {
          ...makeHealthySnapshot().cost,
          within_budget: true,
          projected_monthly_usd: 5.0, // exact budget_usd -> warning (NOT critical!)
        },
      }),
    }
  }
  if (h.preset === 'exact-boundaries-critical-floor-2') {
    return {
      results: {
        experiment_id: 6,
        name: 'exact-crit-2',
        feature_flag_key: 'f6',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'g',
        total_exposures: 200,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 0,
          degrees_of_freedom: 1,
          p_value: 0.5,
          srm_detected: false,
          expected_counts: [100, 100],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [makeConvVariant('control', true, null, 'not_significant', 100)],
        omnibus: null,
      },
      bayesianProb: 0.04,
      ci: null,
      health: makeHealthySnapshot({
        memory: {
          ...makeHealthySnapshot().memory,
          rss_bytes: 100_000_000,
          utilization_pct: 90, // exact 90% -> critical!
          within_target: true,
        },
        disk: {
          ...makeHealthySnapshot().disk,
          total_bytes: 5_368_709_120, // exact budget_bytes -> critical!
          used_pct: 50,
        },
        query_latency: {
          ...makeHealthySnapshot().query_latency,
          sample_count: 10,
          p95_ms: 300.1,
        },
        cost: {
          ...makeHealthySnapshot().cost,
          within_budget: true,
          projected_monthly_usd: 5.01,
        },
      }),
    }
  }
  if (h.preset === 'critical-thresholds-all-dims') {
    return {
      results: {
        experiment_id: 3,
        name: 'crit-exp',
        feature_flag_key: 'f_crit',
        metric_type: 'continuous',
        status: 'running',
        goal_event: 'revenue',
        goal_property: 'usd',
        total_exposures: 500,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 25.0,
          degrees_of_freedom: 1,
          p_value: 0.00001,
          srm_detected: true,
          expected_counts: [250, 250],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [
          {
            key: 'control',
            is_control: true,
            count: 350,
            mean: 10,
            variance: 4,
            absolute_lift: null,
            relative_lift: null,
            t_statistic: null,
            degrees_of_freedom: null,
            p_value: null,
            adjusted_p_value: null,
            confidence_interval: null,
            status: 'not_significant',
          },
          {
            key: 'treatment',
            is_control: false,
            count: 150,
            mean: 15,
            variance: 4,
            absolute_lift: 5,
            relative_lift: 0.5,
            t_statistic: 3.1,
            degrees_of_freedom: 200,
            p_value: 0.002,
            adjusted_p_value: 0.002,
            confidence_interval: null,
            status: 'significant_positive',
          },
        ],
      },
      bayesianProb: null,
      ci: null,
      health: makeHealthySnapshot({
        memory: {
          ...makeHealthySnapshot().memory,
          rss_bytes: 270_000_000,
          utilization_pct: 100,
          within_target: false,
        },
        disk: { ...makeHealthySnapshot().disk, total_bytes: 5_500_000_000, used_pct: 95 },
        query_latency: { ...makeHealthySnapshot().query_latency, sample_count: 10, p95_ms: 350 },
        cost: { ...makeHealthySnapshot().cost, within_budget: false, projected_monthly_usd: 6.0 },
        backups: { total_count: 2, succeeded_count: 0, failed_count: 2, total_succeeded_bytes: 0 },
      }),
    }
  }
  if (h.preset === 'non-finite-lifts-ci-and-fail-closed-health') {
    const base = makeHealthySnapshot()
    return {
      results: {
        experiment_id: 7,
        name: 'non-finite-lifts',
        feature_flag_key: 'f_nan',
        metric_type: 'conversion',
        status: 'running',
        goal_event: 'g',
        total_exposures: 300,
        multiple_variant_exposures: 0,
        control_key: 'control',
        srm: {
          chi_squared: 0,
          degrees_of_freedom: 1,
          p_value: 0.5,
          srm_detected: false,
          expected_counts: [100, Number.POSITIVE_INFINITY, Number.NaN, -10, 100],
        },
        alpha: 0.05,
        min_sample_size: 100,
        variants: [
          makeConvVariant('v_nan', false, Number.NaN, 'not_significant', Number.NaN),
          makeConvVariant('v_inf', false, Number.POSITIVE_INFINITY, 'not_significant', Number.POSITIVE_INFINITY),
          makeConvVariant('v_pos', false, 0.05, 'not_significant', -5),
          makeConvVariant('v_null', false, null, 'not_significant', 100),
          makeConvVariant('control', true, null, 'not_significant', 100),
        ],
        omnibus: null,
      },
      bayesianProb: Number.NaN,
      ci: { lower: -1e307, upper: 0.5, level: -1e307 },
      health: {
        ...base,
        memory: { ...base.memory, rss_bytes: Number.NaN, utilization_pct: Number.NaN },
        disk: { ...base.disk, total_bytes: Number.NaN, used_pct: Number.NaN },
        query_latency: { ...base.query_latency, p95_ms: Number.NaN },
        cost: { ...base.cost, projected_monthly_usd: Number.NaN },
        backups: { ...base.backups, failed_count: Number.NaN },
      },
    }
  }

  const results: ExperimentResultsResponse =
    h.metricType === 'conversion'
      ? {
          experiment_id: 1,
          name: 'exp',
          feature_flag_key: 'flag',
          metric_type: 'conversion',
          status: 'running',
          goal_event: 'purchase',
          total_exposures: h.v1Exposures + h.v2Exposures,
          multiple_variant_exposures: 0,
          control_key: 'control',
          srm: {
            chi_squared: 2.5,
            degrees_of_freedom: 2,
            p_value: h.srmPValue,
            srm_detected: h.srmDetected,
            expected_counts: [h.expected0, h.expected1],
          },
          alpha: 0.05,
          min_sample_size: 100,
          variants: [
            makeConvVariant('variant_b', false, h.v1Lift, h.v1Status, h.v1Exposures),
            makeConvVariant('control', true, null, 'not_significant', h.v2Exposures),
            makeConvVariant('variant_a', false, h.v2Lift, h.v2Status, h.v2Exposures),
          ],
          omnibus: null,
        }
      : {
          experiment_id: 2,
          name: 'exp-cont',
          feature_flag_key: 'flag2',
          metric_type: 'continuous',
          status: 'running',
          goal_event: 'checkout',
          goal_property: 'amount',
          total_exposures: h.v1Exposures + h.v2Exposures,
          multiple_variant_exposures: 0,
          control_key: 'control',
          srm: {
            chi_squared: 1.0,
            degrees_of_freedom: 1,
            p_value: h.srmPValue,
            srm_detected: h.srmDetected,
            expected_counts: [h.expected0, h.expected1],
          },
          alpha: 0.05,
          min_sample_size: 100,
          variants: [
            {
              key: 'control',
              is_control: true,
              count: h.v1Exposures,
              mean: 10,
              variance: 2,
              absolute_lift: null,
              relative_lift: null,
              t_statistic: null,
              degrees_of_freedom: null,
              p_value: null,
              adjusted_p_value: null,
              confidence_interval: null,
              status: 'not_significant',
            },
            {
              key: 'treatment',
              is_control: false,
              count: h.v2Exposures,
              mean: 12,
              variance: 2,
              absolute_lift: h.v1Lift,
              relative_lift: null,
              t_statistic: null,
              degrees_of_freedom: null,
              p_value: null,
              adjusted_p_value: null,
              confidence_interval: null,
              status: h.v1Status,
            },
          ],
        }

  const baseHealth = makeHealthySnapshot()
  const health: ServerHealthSnapshot = {
    ...baseHealth,
    memory: {
      ...baseHealth.memory,
      rss_bytes: h.rssBytes,
      utilization_pct: h.utilPct,
      within_target: h.withinTarget,
    },
    disk: { ...baseHealth.disk, total_bytes: h.diskTotal, used_pct: h.diskUsedPct },
    query_latency: { ...baseHealth.query_latency, sample_count: h.sampleCount, p95_ms: h.p95Ms },
    backups: {
      ...baseHealth.backups,
      total_count: h.backupTotal,
      succeeded_count: h.backupSucceeded,
      failed_count: h.backupFailed,
    },
    cost: { ...baseHealth.cost, within_budget: h.withinBudget, projected_monthly_usd: h.monthlyUsd },
  }

  return {
    results,
    bayesianProb: h.bayesianProb,
    ci: h.hasCi ? { lower: h.ciLower, upper: h.ciUpper, level: h.ciLevel } : null,
    health,
  }
}

const REF_SIG_RANK: Record<SignificanceStatus, number> = {
  significant_positive: 0,
  significant_negative: 1,
  not_significant: 2,
  insufficient_data: 3,
}

const REF_HEALTH_RANK = { healthy: 0, warning: 1, critical: 2 } as const

function refSignedLift(lift: number, isFraction: boolean): string {
  const scaled = isFraction ? lift * 100 : lift
  if (!Number.isFinite(scaled)) return '0.0%'
  const rounded = Number(scaled.toFixed(1))
  const norm = rounded === 0 ? 0 : rounded
  if (norm > 0) return `+${norm.toFixed(1)}%`
  if (norm < 0) return `-${Math.abs(norm).toFixed(1)}%`
  return '0.0%'
}

function refAllFinite(...vals: readonly number[]): boolean {
  return vals.every((v) => Number.isFinite(v))
}

function refExpHealthModel(c: ExpHealthPlan) {
  const srmAlert =
    c.results.srm.srm_detected ||
    (Number.isFinite(c.results.srm.p_value) && c.results.srm.p_value < 0.001)
  let observedTotal = 0
  let expectedTotal = 0
  const srmVariants = c.results.variants.map((v, idx) => {
    const rawObserved =
      c.results.metric_type === 'conversion'
        ? (v as ConversionVariantStats).exposures
        : (v as ContinuousVariantStats).count
    const observed = refNonNegFinite(rawObserved)
    const expected = refNonNegFinite(c.results.srm.expected_counts[idx] ?? 0)
    observedTotal += observed
    expectedTotal += expected
    return {
      key: v.key,
      observed,
      expected,
      ratio: expected > 0 ? refNonNegFinite(observed / expected) : 0,
    }
  })
  const srm = {
    alert: srmAlert,
    severity: srmAlert ? 'critical' : 'ok',
    pValue: c.results.srm.p_value,
    chiSquared: c.results.srm.chi_squared,
    observedTotal,
    expectedTotal,
    variants: srmVariants,
  }

  const rankedKeys = [...c.results.variants]
    .sort((a, b) => {
      if (a.is_control !== b.is_control) return a.is_control ? -1 : 1
      const sd = REF_SIG_RANK[a.status] - REF_SIG_RANK[b.status]
      if (sd !== 0) return sd
      const aL =
        a.absolute_lift !== null && Number.isFinite(a.absolute_lift)
          ? a.absolute_lift
          : Number.NEGATIVE_INFINITY
      const bL =
        b.absolute_lift !== null && Number.isFinite(b.absolute_lift)
          ? b.absolute_lift
          : Number.NEGATIVE_INFINITY
      if (aL !== bL) return bL - aL
      return a.key.localeCompare(b.key, 'en')
    })
    .map((v) => v.key)

  const numProb = c.bayesianProb ?? Number.NaN
  let bayesTier: string
  if (!Number.isFinite(numProb)) {
    bayesTier = 'unknown'
  } else {
    const p = Math.min(1, Math.max(0, numProb))
    if (p >= 0.95) bayesTier = 'strong_win'
    else if (p >= 0.8) bayesTier = 'likely_win'
    else if (p >= 0.2) bayesTier = 'inconclusive'
    else if (p >= 0.05) bayesTier = 'likely_loss'
    else bayesTier = 'strong_loss'
  }

  const refCiLevelPct = (level: number): number => {
    const scaled = level * 100
    return Number.isFinite(scaled) ? Math.round(scaled) : 95
  }

  const ciStr =
    c.ci === null || !Number.isFinite(c.ci.lower * 100) || !Number.isFinite(c.ci.upper * 100)
      ? '—'
      : `[${refSignedLift(c.ci.lower, true)}, ${refSignedLift(c.ci.upper, true)}] (${refCiLevelPct(c.ci.level)}% CI)`

  const ciStrRaw =
    c.ci === null || !Number.isFinite(c.ci.lower) || !Number.isFinite(c.ci.upper)
      ? '—'
      : `[${refSignedLift(c.ci.lower, false)}, ${refSignedLift(c.ci.upper, false)}] (${refCiLevelPct(c.ci.level)}% CI)`

  const ciStrNonFrac = ciStrRaw

  const h = c.health
  const memory =
    !refAllFinite(
      h.memory.rss_bytes,
      h.memory.limit_bytes,
      h.memory.target_bytes,
      h.memory.utilization_pct,
    ) ||
    h.memory.rss_bytes >= h.memory.limit_bytes ||
    h.memory.utilization_pct >= 90
      ? 'critical'
      : !h.memory.within_target || h.memory.rss_bytes > h.memory.target_bytes
        ? 'warning'
        : 'healthy'
  const disk =
    !refAllFinite(h.disk.total_bytes, h.disk.budget_bytes, h.disk.used_pct) ||
    h.disk.used_pct >= 90 ||
    h.disk.total_bytes >= h.disk.budget_bytes
      ? 'critical'
      : h.disk.used_pct >= 75
        ? 'warning'
        : 'healthy'
  const queryLatency =
    !refAllFinite(
      h.query_latency.sample_count,
      h.query_latency.p95_ms,
      h.query_latency.sla_ms,
    ) ||
    (h.query_latency.sample_count > 0 && h.query_latency.p95_ms > h.query_latency.sla_ms)
      ? 'critical'
      : h.query_latency.sample_count > 0 && h.query_latency.p95_ms > h.query_latency.sla_ms * 0.8
        ? 'warning'
        : 'healthy'
  const cost =
    !refAllFinite(h.cost.projected_monthly_usd, h.cost.budget_usd) ||
    !h.cost.within_budget ||
    h.cost.projected_monthly_usd > h.cost.budget_usd
      ? 'critical'
      : h.cost.projected_monthly_usd >= h.cost.budget_usd * 0.85
        ? 'warning'
        : 'healthy'
  const backups =
    !refAllFinite(
      h.backups.failed_count,
      h.backups.succeeded_count,
      h.backups.total_count,
    ) ||
    (h.backups.failed_count > 0 && h.backups.succeeded_count === 0)
      ? 'critical'
      : h.backups.failed_count > 0 || h.backups.total_count === 0
        ? 'warning'
        : 'healthy'
  const all = [memory, disk, queryLatency, cost, backups] as const
  let overall: 'healthy' | 'warning' | 'critical' = 'healthy'
  for (const lvl of all) {
    if (REF_HEALTH_RANK[lvl] > REF_HEALTH_RANK[overall]) overall = lvl
  }

  return {
    ok: true as const,
    value: {
      srm,
      allSrmOutputsFinite: true,
      rankedKeys,
      rankOrderIndependent: true,
      bayesTier,
      ciStr,
      ciStrRaw,
      ciStrNonFrac,
      ciOverflowLevelSafe: true,
      healthAssessment: { overall, memory, disk, queryLatency, cost, backups },
      allSingleNonFiniteMetricsFailClosed: true,
      zeroSampleLatencyHealthy: true,
    },
  }
}

const EXP_HEALTH_STUB: Omit<ExpHealthHistory, 'preset'> = {
  metricType: 'conversion',
  srmDetected: false,
  srmPValue: 0.5,
  v1Exposures: 100,
  v2Exposures: 100,
  v1Lift: 0.05,
  v2Lift: 0.02,
  v1Status: 'not_significant',
  v2Status: 'not_significant',
  expected0: 100,
  expected1: 100,
  bayesianProb: 0.5,
  hasCi: false,
  ciLower: 0,
  ciUpper: 0,
  ciLevel: 0.95,
  rssBytes: 80_000_000,
  utilPct: 30,
  withinTarget: true,
  diskTotal: 2_000_000,
  diskUsedPct: 1,
  sampleCount: 1,
  p95Ms: 50,
  backupTotal: 1,
  backupSucceeded: 1,
  backupFailed: 0,
  withinBudget: true,
  monthlyUsd: 2.5,
}

oracleProperty({
  id: 'experiments-and-server-health',
  owns: ['src/lib/analytics.ts'],
  law: {
    statement:
      'SRM assessment flags srm_detected or p < 0.001, variant ranking places control first then significance/lift/key, Bayesian tiering classifies exact probability intervals, CI formatting handles null/non-finite safely, and server health evaluates all 5 resource/cost dimensions against Fly.io+Tigris targets.',
    authority: 'M6-A Experiment Analysis & Server Health specification',
    limits: 'Deterministic evaluation of API DTO snapshots.',
  },
  histories: {
    arbitrary: expHealthHistoryArb,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: [
      {
        name: 'healthy-and-srm-p-threshold',
        enters: ['srm-alert', 'health-healthy'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'healthy-and-srm-p-threshold',
        }),
      },
      {
        name: 'warning-thresholds-all-dims',
        enters: ['srm-ok', 'health-warning'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'warning-thresholds-all-dims',
        }),
      },
      {
        name: 'exact-boundaries-healthy-ceiling',
        enters: ['srm-ok', 'health-healthy'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'exact-boundaries-healthy-ceiling',
        }),
      },
      {
        name: 'exact-boundaries-critical-floor-1',
        enters: ['srm-ok', 'health-critical'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'exact-boundaries-critical-floor-1',
        }),
      },
      {
        name: 'exact-boundaries-critical-floor-2',
        enters: ['srm-ok', 'health-critical'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'exact-boundaries-critical-floor-2',
        }),
      },
      {
        name: 'critical-thresholds-all-dims',
        enters: ['srm-alert', 'health-critical'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'critical-thresholds-all-dims',
        }),
      },
      {
        name: 'non-finite-lifts-ci-and-fail-closed-health',
        enters: ['srm-ok', 'health-critical'],
        build: (): ExpHealthHistory => ({
          ...EXP_HEALTH_STUB,
          preset: 'non-finite-lifts-ci-and-fail-closed-health',
        }),
      },
    ],
    states: ['srm-alert', 'srm-ok', 'health-healthy', 'health-warning', 'health-critical'],
  },
  resolve: resolveExpHealthPlan,
  label: (h) => `${h.preset}:${h.metricType}:srm=${String(h.srmDetected)}`,
  reached: (c) => {
    const out: string[] = []
    const alert =
      c.results.srm.srm_detected ||
      (Number.isFinite(c.results.srm.p_value) && c.results.srm.p_value < 0.001)
    out.push(alert ? 'srm-alert' : 'srm-ok')
    const overall = refExpHealthModel(c).value.healthAssessment.overall
    out.push(`health-${overall}`)
    return out
  },
  model: (c) => refExpHealthModel(c),
  driver: (c, observe) => {
    observe(
      'result',
      captureCall(() => {
        const ranked =
          c.results.metric_type === 'conversion'
            ? rankExperimentVariants(c.results.variants)
            : rankExperimentVariants(c.results.variants)
        const rankedRev =
          c.results.metric_type === 'conversion'
            ? rankExperimentVariants([...c.results.variants].reverse())
            : rankExperimentVariants([...c.results.variants].reverse())
        const rankedKeys = ranked.map((v) => v.key)
        const rankOrderIndependent =
          rankedKeys.length === rankedRev.length &&
          rankedKeys.every((k, idx) => k === rankedRev[idx]!.key)

        const base = makeHealthySnapshot()
        const singleCorruptChecks: readonly [ServerHealthSnapshot, keyof Omit<ReturnType<typeof evaluateServerHealth>, 'overall'>][] = [
          [{ ...base, memory: { ...base.memory, rss_bytes: Number.NaN } }, 'memory'],
          [{ ...base, memory: { ...base.memory, limit_bytes: Number.POSITIVE_INFINITY } }, 'memory'],
          [{ ...base, memory: { ...base.memory, target_bytes: Number.NaN } }, 'memory'],
          [{ ...base, memory: { ...base.memory, utilization_pct: Number.NaN } }, 'memory'],
          [{ ...base, disk: { ...base.disk, total_bytes: Number.NaN } }, 'disk'],
          [{ ...base, disk: { ...base.disk, budget_bytes: Number.POSITIVE_INFINITY } }, 'disk'],
          [{ ...base, disk: { ...base.disk, used_pct: Number.NaN } }, 'disk'],
          [{ ...base, query_latency: { ...base.query_latency, sample_count: Number.NaN } }, 'queryLatency'],
          [{ ...base, query_latency: { ...base.query_latency, p95_ms: Number.NaN } }, 'queryLatency'],
          [{ ...base, query_latency: { ...base.query_latency, sla_ms: Number.POSITIVE_INFINITY } }, 'queryLatency'],
          [{ ...base, cost: { ...base.cost, projected_monthly_usd: Number.NaN } }, 'cost'],
          [{ ...base, cost: { ...base.cost, budget_usd: Number.POSITIVE_INFINITY } }, 'cost'],
          [{ ...base, backups: { ...base.backups, failed_count: Number.NaN } }, 'backups'],
          [{ ...base, backups: { ...base.backups, succeeded_count: Number.NaN } }, 'backups'],
          [{ ...base, backups: { ...base.backups, total_count: Number.POSITIVE_INFINITY } }, 'backups'],
        ]
        const allSingleNonFiniteMetricsFailClosed = singleCorruptChecks.every(([snap, dim]) => {
          const assessed = evaluateServerHealth(snap)
          return assessed[dim] === 'critical' && assessed.overall === 'critical'
        })

        const srm = assessExperimentSrm(c.results)
        const allSrmOutputsFinite =
          Number.isFinite(srm.observedTotal) &&
          Number.isFinite(srm.expectedTotal) &&
          srm.observedTotal >= 0 &&
          srm.expectedTotal >= 0 &&
          srm.variants.every(
            (v) =>
              Number.isFinite(v.observed) &&
              Number.isFinite(v.expected) &&
              Number.isFinite(v.ratio) &&
              v.observed >= 0 &&
              v.expected >= 0 &&
              v.ratio >= 0,
          )
        const ciOverflowLevelSafe =
          formatConfidenceInterval({ lower: 0.01, upper: 0.05, level: 1e307 }, { isFraction: true }) ===
            '[+1.0%, +5.0%] (95% CI)' &&
          formatConfidenceInterval({ lower: 0.01, upper: 0.05, level: -1e307 }, { isFraction: true }) ===
            '[+1.0%, +5.0%] (95% CI)'

        const zeroSampleLatencyHealthy =
          evaluateServerHealth({
            ...base,
            query_latency: { ...base.query_latency, sample_count: 0, p95_ms: 350 },
          }).queryLatency === 'healthy' &&
          evaluateServerHealth({
            ...base,
            query_latency: { ...base.query_latency, sample_count: 0, p95_ms: 260 },
          }).queryLatency === 'healthy'

        return {
          srm,
          allSrmOutputsFinite,
          rankedKeys,
          rankOrderIndependent,
          bayesTier: classifyBayesianWinProbability(c.bayesianProb),
          ciStr: formatConfidenceInterval(c.ci, { isFraction: true, decimals: 1 }),
          ciStrRaw: formatConfidenceInterval(c.ci),
          ciStrNonFrac: formatConfidenceInterval(c.ci, { isFraction: false, decimals: 1 }),
          ciOverflowLevelSafe,
          healthAssessment: evaluateServerHealth(c.health),
          allSingleNonFiniteMetricsFailClosed,
          zeroSampleLatencyHealthy,
        }
      }),
    )
  },
  check: (_c, trace, expected) =>
    differs('result', 'experiments-and-server-health', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'misses-srm-p-value-alert',
      law: 'experiments-and-server-health',
      history: { constructed: 'healthy-and-srm-p-threshold' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    srm: {
                      ...((obs.value as { value: { srm: Record<string, unknown> } }).value.srm),
                      alert: false,
                    },
                  },
                },
              }
            : obs,
        ),
    },
  ],
})
