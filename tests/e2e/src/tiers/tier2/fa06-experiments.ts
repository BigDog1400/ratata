import {
  E2EAssertionError,
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertStatus,
} from '../../harness/assertions.js';
import type { HttpResponse } from '../../harness/http-client.js';
import {
  asRecord,
  bootstrapProject,
  extractNumber,
  extractOptionalBoolean,
  extractOptionalNumber,
  extractOptionalString,
  extractString,
  generateUuidV7,
  ingestBatch,
  makeEvent,
  pollUntil,
  waitForEventUuids,
  type BootstrappedProject,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase, TestContext } from '../types.js';

const NON_FINITE_TOKEN_RE = /^[+-]?(?:nan|inf|infinity)$/i;

function walkFiniteJson(value: unknown, context: string, path: string): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new E2EAssertionError(
        'NON_FINITE_EXPERIMENT_NUMBER',
        `[${context}] Non-finite number at ${path}: ${String(value)}`,
        { actual: value },
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (NON_FINITE_TOKEN_RE.test(value.trim())) {
      throw new E2EAssertionError(
        'NON_FINITE_EXPERIMENT_STRING',
        `[${context}] Non-finite numeric string at ${path}: "${value}"`,
        { actual: value },
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      walkFiniteJson(value[i], context, `${path}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      walkFiniteJson(v, context, `${path}.${k}`);
    }
  }
}

function assertNoNaNOrInfinity(res: HttpResponse, context: string): void {
  assert(
    res.json !== undefined,
    `[${context}] Expected valid RFC 8259 JSON body (no bare NaN/Infinity), got: ${res.text.slice(0, 300)}`,
  );
  walkFiniteJson(res.json, context, '$');
}

interface ParsedVariantArm {
  readonly key: string;
  readonly exposures: number;
  readonly conversions?: number;
  readonly conversionRate?: number;
  readonly mean?: number;
  readonly pValue?: number;
  readonly absLift?: number;
  readonly ciLow?: number;
  readonly ciHigh?: number;
  readonly significant?: boolean;
  readonly status?: string;
  readonly hasSufficientData?: boolean;
  readonly insufficientData?: boolean;
  readonly raw: Readonly<Record<string, unknown>>;
}

interface ParsedExperimentResults {
  readonly arms: ReadonlyMap<string, ParsedVariantArm>;
  readonly srmDetected?: boolean;
  readonly srmPValue?: number;
  readonly significant?: boolean;
  readonly winner?: string;
  readonly status?: string;
  readonly hasSufficientData?: boolean;
  readonly insufficientData?: boolean;
  readonly raw: Readonly<Record<string, unknown>>;
}

function parseVariantArm(
  rawItem: unknown,
  fallbackKey: string | undefined,
  context: string,
): ParsedVariantArm {
  const rec = asRecord(rawItem, context);
  const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${context}.key`);
  const exposures = extractNumber(
    rec,
    ['exposures', 'sample_size', 'count', 'n'],
    `${context}.exposures`,
  );
  const conversions = extractOptionalNumber(rec, ['conversions', 'successes']);
  const conversionRate = extractOptionalNumber(rec, ['conversion_rate', 'rate']);
  const mean = extractOptionalNumber(rec, ['mean', 'average']);
  const pValue = extractOptionalNumber(rec, ['p_value', 'raw_p_value']);
  const absLift = extractOptionalNumber(rec, ['absolute_lift', 'lift', 'diff', 'mean_diff']);

  let ciLow = extractOptionalNumber(rec, [
    'ci_low',
    'ci_lower',
    'ci_95_low',
    'confidence_interval_low',
  ]);
  let ciHigh = extractOptionalNumber(rec, [
    'ci_high',
    'ci_upper',
    'ci_95_high',
    'confidence_interval_high',
  ]);
  const ciArr = rec['confidence_interval'] ?? rec['ci_95'] ?? rec['ci'];
  if ((ciLow === undefined || ciHigh === undefined) && Array.isArray(ciArr) && ciArr.length === 2) {
    if (typeof ciArr[0] === 'number' && Number.isFinite(ciArr[0])) ciLow = ciArr[0];
    if (typeof ciArr[1] === 'number' && Number.isFinite(ciArr[1])) ciHigh = ciArr[1];
  } else if (
    (ciLow === undefined || ciHigh === undefined) &&
    ciArr !== null &&
    typeof ciArr === 'object' &&
    !Array.isArray(ciArr)
  ) {
    const ciObj = ciArr as Record<string, unknown>;
    ciLow = ciLow ?? extractOptionalNumber(ciObj, ['low', 'lower', 'min']);
    ciHigh = ciHigh ?? extractOptionalNumber(ciObj, ['high', 'upper', 'max']);
  }

  const significant = extractOptionalBoolean(rec, ['significant', 'is_significant']);
  const status = extractOptionalString(rec, ['status', 'verdict', 'state', 'conclusion']);
  const hasSufficientData = extractOptionalBoolean(rec, [
    'has_sufficient_data',
    'min_sample_size_reached',
    'sufficient_data',
  ]);
  const insufficientData = extractOptionalBoolean(rec, ['insufficient_data', 'underpowered']);

  return {
    key,
    exposures,
    conversions,
    conversionRate,
    mean,
    pValue,
    absLift,
    ciLow,
    ciHigh,
    significant,
    status,
    hasSufficientData,
    insufficientData,
    raw: rec,
  };
}

function parseExperimentResults(json: unknown, context: string): ParsedExperimentResults {
  const root = asRecord(json, context);
  const arms = new Map<string, ParsedVariantArm>();

  const variantsVal = root['variants'] ?? root['arms'] ?? root['results'];
  if (Array.isArray(variantsVal)) {
    for (let i = 0; i < variantsVal.length; i++) {
      const arm = parseVariantArm(variantsVal[i], undefined, `${context}.variants[${i}]`);
      arms.set(arm.key, arm);
    }
  } else if (variantsVal !== null && typeof variantsVal === 'object') {
    for (const [armKey, armVal] of Object.entries(variantsVal as Record<string, unknown>)) {
      const arm = parseVariantArm(armVal, armKey, `${context}.variants.${armKey}`);
      arms.set(armKey, arm);
    }
  }

  if (arms.size === 0) {
    throw new E2EAssertionError(
      'EXPERIMENT_RESULTS_EMPTY',
      `[${context}] Experiment results response contained zero variant arms`,
      { actual: root },
    );
  }

  const srmObj =
    root['srm'] !== null && typeof root['srm'] === 'object' && !Array.isArray(root['srm'])
      ? (root['srm'] as Record<string, unknown>)
      : undefined;
  const srmDetected =
    (srmObj !== undefined
      ? extractOptionalBoolean(srmObj, ['detected', 'is_srm', 'triggered'])
      : undefined) ?? extractOptionalBoolean(root, ['srm_detected', 'has_srm']);
  const srmPValue =
    (srmObj !== undefined ? extractOptionalNumber(srmObj, ['p_value', 'p']) : undefined) ??
    extractOptionalNumber(root, ['srm_p_value', 'p_srm']);

  const significant = extractOptionalBoolean(root, ['significant', 'is_significant']);
  const winner = extractOptionalString(root, ['winner', 'winning_variant']);
  const status = extractOptionalString(root, ['status', 'verdict', 'state', 'conclusion']);
  const hasSufficientData = extractOptionalBoolean(root, [
    'has_sufficient_data',
    'min_sample_size_reached',
    'sufficient_data',
  ]);
  const insufficientData = extractOptionalBoolean(root, ['insufficient_data', 'underpowered']);

  return {
    arms,
    srmDetected,
    srmPValue,
    significant,
    winner,
    status,
    hasSufficientData,
    insufficientData,
    raw: root,
  };
}

async function ingestInChunks(
  ctx: TestContext,
  proj: BootstrappedProject,
  events: readonly BuiltEvent[],
  context: string,
  chunkSize = 250,
): Promise<void> {
  for (let i = 0; i < events.length; i += chunkSize) {
    const slice = events.slice(i, i + chunkSize);
    const { ack } = await ingestBatch(ctx, proj, slice, {
      context: `${context} chunk ${Math.floor(i / chunkSize) + 1}`,
    });
    assertEqual(ack.accepted, slice.length, `${context} chunk accepted count`);
  }
}

async function createMultivariateFlag(
  ctx: TestContext,
  proj: BootstrappedProject,
  flagKey: string,
  variants: readonly { readonly key: string; readonly rollout_percentage: number }[],
): Promise<void> {
  const res = await ctx.http.createFlag(
    proj.projectId,
    {
      key: flagKey,
      name: flagKey,
      active: true,
      filters: {
        groups: [{ properties: [], rollout_percentage: 100 }],
        multivariate: { variants: [...variants] },
        payloads: {},
        aggregation_group_type_index: null,
      },
    },
    proj.adminAuth,
  );
  assertStatus(res, [200, 201], `createFlag(${flagKey})`);
}

function extractCreatedExperimentId(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const candidate =
    root['experiment'] !== null &&
    typeof root['experiment'] === 'object' &&
    !Array.isArray(root['experiment'])
      ? (root['experiment'] as Record<string, unknown>)
      : root;
  return extractString(candidate, ['id', 'experiment_id'], `${context}.id`, {
    allowNumericId: true,
  });
}

export const fa06ExperimentsTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA06-01',
    name: 'Mandatory Sample Ratio Mismatch (SRM) detection (800 vs 200 on 50/50)',
    description:
      'Creates a 50/50 conversion experiment, seeds an intentionally skewed 800 control vs 200 treatment exposure split, and asserts mandatory SRM chi-square detection (srmDetected === true, 0 <= p < 0.001) with strictly finite JSON.',
    tier: 2,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'srm', 'statistics', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa06-01');
      await createMultivariateFlag(ctx, proj, 't2_srm_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T2 SRM Detection Experiment',
          feature_flag_key: 't2_srm_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'srm_goal',
          metric: { type: 'conversion', event_name: 'srm_goal' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T2-FA06-01 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T2-FA06-01 createExperiment');

      const baseTs = Date.now() - 60_000;
      const exposureIso = new Date(baseTs).toISOString();
      const goalIso = new Date(baseTs + 2_000).toISOString();
      const events: BuiltEvent[] = [];
      for (let i = 0; i < 800; i++) {
        const uid = `srm_ctrl_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_srm_flag', $feature_flag_response: 'control' },
          }),
        );
        if (i < 80) {
          events.push(
            makeEvent({
              event: 'srm_goal',
              distinct_id: uid,
              timestamp: goalIso,
            }),
          );
        }
      }
      for (let i = 0; i < 200; i++) {
        const uid = `srm_treat_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_srm_flag', $feature_flag_response: 'treatment' },
          }),
        );
        if (i < 30) {
          events.push(
            makeEvent({
              event: 'srm_goal',
              distinct_id: uid,
              timestamp: goalIso,
            }),
          );
        }
      }

      await ingestInChunks(ctx, proj, events, 'T2-FA06-01 seed SRM', 250);
      const lastEvent = events[events.length - 1];
      assertDefined(lastEvent, 'trailing SRM event');
      await waitForEventUuids(
        ctx,
        proj,
        [lastEvent.uuid],
        { distinct_id: lastEvent.distinct_id },
        { timeoutMs: 12_000 },
      );

      let lastRes: HttpResponse | undefined;
      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T2-FA06-01 getExperimentResults');
          lastRes = res;
          return parseExperimentResults(res.json, 'T2-FA06-01 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 800 && r.arms.get('treatment')?.exposures === 200,
        {
          signal: ctx.signal,
          description: 'SRM experiment results to reflect 800 control & 200 treatment exposures',
          timeoutMs: 10_000,
          intervalMs: 100,
        },
      );

      assertDefined(lastRes, 'lastRes captured');
      assertNoNaNOrInfinity(lastRes, 'T2-FA06-01');

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');
      assertEqual(ctrl.exposures, 800, 'control exposures === 800');
      assertEqual(treat.exposures, 200, 'treatment exposures === 200');
      assertEqual(
        parsed.srmDetected,
        true,
        '800/200 split vs 50/50 expected weights MUST trigger SRM',
      );
      assertDefined(parsed.srmPValue, 'SRM p-value required');
      assert(
        parsed.srmPValue >= 0 && parsed.srmPValue < 0.001,
        `SRM chi-square p-value must be in [0, 0.001), got ${parsed.srmPValue}`,
      );
    },
  },
  {
    id: 'T2-FA06-02',
    name: 'Underpowered experiment guardrail (n = 15 < 100 per arm)',
    description:
      'Seeds an underpowered 50/50 experiment with only 15 users per arm (13.3% vs 80.0% conversion) and verifies finite JSON, zero false significance/winner declaration, and an explicit insufficient-data/non-significant contract signal.',
    tier: 2,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['experiments', 'underpowered', 'guardrail', 'finite-json'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa06-02');
      await createMultivariateFlag(ctx, proj, 't2_underpow_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T2 Underpowered Guardrail',
          feature_flag_key: 't2_underpow_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'underpow_goal',
          metric: { type: 'conversion', event_name: 'underpow_goal' },
          start_date: new Date(Date.now() - 3_600_000).toISOString(),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T2-FA06-02 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T2-FA06-02 createExperiment');

      const baseTs = Date.now() - 60_000;
      const exposureIso = new Date(baseTs).toISOString();
      const goalIso = new Date(baseTs + 2_000).toISOString();
      const events: BuiltEvent[] = [];
      for (let i = 0; i < 15; i++) {
        const cUid = `up_ctrl_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: cUid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_underpow_flag', $feature_flag_response: 'control' },
          }),
        );
        if (i < 2) {
          events.push(makeEvent({ event: 'underpow_goal', distinct_id: cUid, timestamp: goalIso }));
        }

        const tUid = `up_treat_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: tUid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_underpow_flag', $feature_flag_response: 'treatment' },
          }),
        );
        if (i < 12) {
          events.push(makeEvent({ event: 'underpow_goal', distinct_id: tUid, timestamp: goalIso }));
        }
      }

      await ingestInChunks(ctx, proj, events, 'T2-FA06-02 seed', 100);
      const lastEv = events[events.length - 1];
      assertDefined(lastEv, 'trailing underpowered event');
      await waitForEventUuids(ctx, proj, [lastEv.uuid]);

      let lastRes: HttpResponse | undefined;
      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T2-FA06-02 getExperimentResults');
          lastRes = res;
          return parseExperimentResults(res.json, 'T2-FA06-02 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 15 && r.arms.get('treatment')?.exposures === 15,
        {
          signal: ctx.signal,
          description: 'underpowered experiment to reflect 15/15 exposures',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      assertDefined(lastRes, 'lastRes captured');
      assertNoNaNOrInfinity(lastRes, 'T2-FA06-02');

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');
      assertEqual(ctrl.exposures, 15, 'control exposures === 15');
      assertEqual(treat.exposures, 15, 'treatment exposures === 15');

      // MUST NOT falsely declare significance or a winner with n=15 < 100
      assert(parsed.significant !== true, 'root must NOT declare significant === true with n=15');
      assert(treat.significant !== true, 'treatment arm must NOT declare significant === true with n=15');
      assert(
        parsed.winner !== 'treatment',
        `underpowered experiment must NOT declare winner="treatment", got ${String(parsed.winner)}`,
      );

      const insufficientStatusRe =
        /insufficient|underpowered|not_enough|inconclusive|collecting|pending|no_winner/i;
      const hasGuardrailSignal =
        (parsed.status !== undefined && insufficientStatusRe.test(parsed.status)) ||
        (treat.status !== undefined && insufficientStatusRe.test(treat.status)) ||
        parsed.hasSufficientData === false ||
        treat.hasSufficientData === false ||
        parsed.insufficientData === true ||
        treat.insufficientData === true ||
        parsed.significant === false ||
        treat.significant === false;

      assert(
        hasGuardrailSignal,
        `Underpowered (n=15) experiment must signal insufficient_data / non-significant state in results payload: ${JSON.stringify(parsed.raw)}`,
      );
    },
  },
  {
    id: 'T2-FA06-03',
    name: 'Boundary conversion rates (p = 0 vs 0 AND p = 1 vs 1 / SE = 0)',
    description:
      'Evaluates both 0% vs 0% and 100% vs 100% conversion experiments (n=120/arm, SE=0), asserting strictly finite JSON (no NaN/Infinity), zero lift, valid Newcombe-Wilson 95% CI spanning 0, and non-significance.',
    tier: 2,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'boundary-rates', 'newcombe-wilson', 'zero-se'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa06-03');
      const startIso = new Date(Date.now() - 3_600_000).toISOString();

      // Sub-case A: 0% vs 0% (n=120 per arm)
      await createMultivariateFlag(ctx, proj, 't2_zero_conv_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);
      const expARes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T2 Zero Conversion Experiment',
          feature_flag_key: 't2_zero_conv_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'zero_conv_goal',
          metric: { type: 'conversion', event_name: 'zero_conv_goal' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(expARes, [200, 201], 'create p=0 experiment');
      const expAId = extractCreatedExperimentId(expARes.json, 'create p=0 experiment');

      const baseTsA = Date.now() - 60_000;
      const exposureIsoA = new Date(baseTsA).toISOString();
      const eventsA: BuiltEvent[] = [];
      for (let i = 0; i < 120; i++) {
        eventsA.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: `z0_c_${i}`,
            timestamp: exposureIsoA,
            properties: { $feature_flag: 't2_zero_conv_flag', $feature_flag_response: 'control' },
          }),
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: `z0_t_${i}`,
            timestamp: exposureIsoA,
            properties: {
              $feature_flag: 't2_zero_conv_flag',
              $feature_flag_response: 'treatment',
            },
          }),
        );
      }
      await ingestInChunks(ctx, proj, eventsA, 'T2-FA06-03 p=0', 240);
      const lastA = eventsA[eventsA.length - 1];
      assertDefined(lastA, 'lastA');
      await waitForEventUuids(ctx, proj, [lastA.uuid]);

      let resA: HttpResponse | undefined;
      const parsedA = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expAId, proj.adminAuth);
          assertStatus(res, 200, 'T2-FA06-03 p=0 results');
          resA = res;
          return parseExperimentResults(res.json, 'T2-FA06-03 p=0');
        },
        (r) =>
          r.arms.get('control')?.exposures === 120 && r.arms.get('treatment')?.exposures === 120,
        { signal: ctx.signal, description: 'p=0 120/120 exposures', timeoutMs: 8_000, intervalMs: 100 },
      );
      assertDefined(resA, 'resA');
      assertNoNaNOrInfinity(resA, 'T2-FA06-03 p=0');

      const ctrlA = parsedA.arms.get('control');
      const treatA = parsedA.arms.get('treatment');
      assertDefined(ctrlA, 'ctrlA');
      assertDefined(treatA, 'treatA');
      assertEqual(ctrlA.conversions, 0, 'p=0 control conversions === 0');
      assertEqual(treatA.conversions, 0, 'p=0 treatment conversions === 0');
      if (ctrlA.conversionRate !== undefined) assertCloseTo(ctrlA.conversionRate, 0, 1e-9, 'ctrlA rate');
      if (treatA.conversionRate !== undefined) assertCloseTo(treatA.conversionRate, 0, 1e-9, 'treatA rate');
      if (treatA.absLift !== undefined) assertCloseTo(treatA.absLift, 0, 1e-9, 'treatA absLift');
      assertDefined(treatA.ciLow, 'p=0 Newcombe-Wilson CI low');
      assertDefined(treatA.ciHigh, 'p=0 Newcombe-Wilson CI high');
      assertInRange(treatA.ciLow, -1, 0, 'p=0 CI low in [-1, 0]');
      assertInRange(treatA.ciHigh, 0, 1, 'p=0 CI high in [0, 1]');
      if (treatA.pValue !== undefined) assertInRange(treatA.pValue, 0.05, 1.0, 'p=0 non-significant pValue');
      assert(treatA.significant !== true && parsedA.significant !== true, 'p=0 not significant');

      // Sub-case B: 100% vs 100% (n=120 per arm)
      await createMultivariateFlag(ctx, proj, 't2_full_conv_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);
      const expBRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T2 Full Conversion Experiment',
          feature_flag_key: 't2_full_conv_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'full_conv_goal',
          metric: { type: 'conversion', event_name: 'full_conv_goal' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(expBRes, [200, 201], 'create p=1 experiment');
      const expBId = extractCreatedExperimentId(expBRes.json, 'create p=1 experiment');

      const baseTsB = Date.now() - 60_000;
      const exposureIsoB = new Date(baseTsB).toISOString();
      const goalIsoB = new Date(baseTsB + 2_000).toISOString();
      const eventsB: BuiltEvent[] = [];
      for (let i = 0; i < 120; i++) {
        const cUid = `f1_c_${i}`;
        const tUid = `f1_t_${i}`;
        eventsB.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: cUid,
            timestamp: exposureIsoB,
            properties: { $feature_flag: 't2_full_conv_flag', $feature_flag_response: 'control' },
          }),
          makeEvent({ event: 'full_conv_goal', distinct_id: cUid, timestamp: goalIsoB }),
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: tUid,
            timestamp: exposureIsoB,
            properties: {
              $feature_flag: 't2_full_conv_flag',
              $feature_flag_response: 'treatment',
            },
          }),
          makeEvent({ event: 'full_conv_goal', distinct_id: tUid, timestamp: goalIsoB }),
        );
      }
      await ingestInChunks(ctx, proj, eventsB, 'T2-FA06-03 p=1', 240);
      const lastB = eventsB[eventsB.length - 1];
      assertDefined(lastB, 'lastB');
      await waitForEventUuids(ctx, proj, [lastB.uuid]);

      let resB: HttpResponse | undefined;
      const parsedB = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expBId, proj.adminAuth);
          assertStatus(res, 200, 'T2-FA06-03 p=1 results');
          resB = res;
          return parseExperimentResults(res.json, 'T2-FA06-03 p=1');
        },
        (r) =>
          r.arms.get('control')?.exposures === 120 &&
          r.arms.get('treatment')?.exposures === 120 &&
          r.arms.get('control')?.conversions === 120 &&
          r.arms.get('treatment')?.conversions === 120,
        {
          signal: ctx.signal,
          description: 'p=1 120/120 exposures & conversions',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );
      assertDefined(resB, 'resB');
      assertNoNaNOrInfinity(resB, 'T2-FA06-03 p=1');

      const ctrlB = parsedB.arms.get('control');
      const treatB = parsedB.arms.get('treatment');
      assertDefined(ctrlB, 'ctrlB');
      assertDefined(treatB, 'treatB');
      assertEqual(ctrlB.conversions, 120, 'p=1 control conversions === 120');
      assertEqual(treatB.conversions, 120, 'p=1 treatment conversions === 120');
      if (ctrlB.conversionRate !== undefined) {
        const expected = ctrlB.conversionRate > 1.5 ? 100.0 : 1.0;
        assertCloseTo(ctrlB.conversionRate, expected, 1e-4, 'ctrlB rate === 1.0 (or 100%)');
      }
      if (treatB.conversionRate !== undefined) {
        const expected = treatB.conversionRate > 1.5 ? 100.0 : 1.0;
        assertCloseTo(treatB.conversionRate, expected, 1e-4, 'treatB rate === 1.0 (or 100%)');
      }
      if (treatB.absLift !== undefined) assertCloseTo(treatB.absLift, 0, 1e-9, 'treatB absLift');
      assertDefined(treatB.ciLow, 'p=1 Newcombe-Wilson CI low');
      assertDefined(treatB.ciHigh, 'p=1 Newcombe-Wilson CI high');
      assertInRange(treatB.ciLow, -1, 0, 'p=1 CI low in [-1, 0]');
      assertInRange(treatB.ciHigh, 0, 1, 'p=1 CI high in [0, 1]');
      if (treatB.pValue !== undefined) assertInRange(treatB.pValue, 0.05, 1.0, 'p=1 non-significant pValue');
      assert(treatB.significant !== true && parsedB.significant !== true, 'p=1 not significant');
    },
  },
  {
    id: 'T2-FA06-04',
    name: "Zero-variance continuous metric (Welch's t-test s_c^2 = s_t^2 = 0, SE = 0)",
    description:
      'Seeds a continuous revenue experiment where all 120 control and 120 treatment users record identical revenue=10.0 (zero variance, SE=0), asserting finite JSON, mean=10.0, zero lift, non-significant p-value, CI spanning 0, and srmDetected=false.',
    tier: 2,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'continuous', 'welch-t-test', 'zero-variance'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa06-04');
      await createMultivariateFlag(ctx, proj, 't2_zerovar_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T2 Zero Variance Continuous',
          feature_flag_key: 't2_zerovar_flag',
          control_variant: 'control',
          metric_type: 'continuous',
          goal_event: 'flat_checkout',
          metric_property: 'revenue',
          metric: { type: 'continuous', event_name: 'flat_checkout', property_name: 'revenue' },
          start_date: new Date(Date.now() - 3_600_000).toISOString(),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T2-FA06-04 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T2-FA06-04 createExperiment');

      const baseTs = Date.now() - 60_000;
      const exposureIso = new Date(baseTs).toISOString();
      const goalIso = new Date(baseTs + 2_000).toISOString();
      const events: BuiltEvent[] = [];
      for (let i = 0; i < 120; i++) {
        const cUid = `zv_c_${i}`;
        const tUid = `zv_t_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: cUid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_zerovar_flag', $feature_flag_response: 'control' },
          }),
          makeEvent({
            event: 'flat_checkout',
            distinct_id: cUid,
            timestamp: goalIso,
            properties: { revenue: 10.0 },
          }),
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: tUid,
            timestamp: exposureIso,
            properties: { $feature_flag: 't2_zerovar_flag', $feature_flag_response: 'treatment' },
          }),
          makeEvent({
            event: 'flat_checkout',
            distinct_id: tUid,
            timestamp: goalIso,
            properties: { revenue: 10.0 },
          }),
        );
      }
      await ingestInChunks(ctx, proj, events, 'T2-FA06-04 seed', 240);
      const lastEv = events[events.length - 1];
      assertDefined(lastEv, 'lastEv');
      await waitForEventUuids(ctx, proj, [lastEv.uuid]);

      let lastRes: HttpResponse | undefined;
      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T2-FA06-04 results');
          lastRes = res;
          return parseExperimentResults(res.json, 'T2-FA06-04 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 120 && r.arms.get('treatment')?.exposures === 120,
        { signal: ctx.signal, description: 'zero-variance 120/120 exposures', timeoutMs: 8_000, intervalMs: 100 },
      );

      assertDefined(lastRes, 'lastRes');
      assertNoNaNOrInfinity(lastRes, 'T2-FA06-04');

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');
      assertDefined(ctrl.mean, 'control mean required');
      assertDefined(treat.mean, 'treatment mean required');
      assertCloseTo(ctrl.mean, 10.0, 1e-4, 'control mean == 10.0');
      assertCloseTo(treat.mean, 10.0, 1e-4, 'treatment mean == 10.0');
      if (treat.absLift !== undefined) {
        assertCloseTo(treat.absLift, 0.0, 1e-6, 'zero-variance lift == 0');
      }
      if (treat.pValue !== undefined) {
        assertInRange(treat.pValue, 0.05, 1.0, 'SE=0 pValue finite and non-significant');
      }
      if (treat.ciLow !== undefined && treat.ciHigh !== undefined) {
        assert(
          treat.ciLow <= 0 && treat.ciHigh >= 0,
          `SE=0 CI must contain 0, got [${treat.ciLow}, ${treat.ciHigh}]`,
        );
      }
      assert(
        treat.significant !== true && parsed.significant !== true && parsed.winner !== 'treatment',
        'identical arms must not be significant or declare a winner',
      );
      assertEqual(parsed.srmDetected, false, '120/120 split must not trigger SRM');
    },
  },
  {
    id: 'T2-FA06-05',
    name: 'Experiment CRUD negative & error paths',
    description:
      'Verifies 404 on nonexistent experiment results/PATCH/DELETE, 400 on empty flag key and boolean-only flag with empty variants, 400/404 on nonexistent flag key, and clean 404 after deleting a valid experiment (including double-delete).',
    tier: 2,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['experiments', 'crud', 'validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa06-05');

      // 1. Create valid experiment FIRST so we match the server's experiment ID format (numeric i64 vs UUID)
      await createMultivariateFlag(ctx, proj, 't2_del_exp_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);
      const validExpRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'Deletable Experiment',
          feature_flag_key: 't2_del_exp_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'buy',
          metric: { type: 'conversion', event_name: 'buy' },
          start_date: new Date(Date.now() - 3_600_000).toISOString(),
        },
        proj.adminAuth,
      );
      assertStatus(validExpRes, [200, 201], 'create valid deletable experiment');
      const expId = extractCreatedExperimentId(validExpRes.json, 'create deletable experiment');
      assertStatus(
        await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth),
        200,
        'valid experiment results returns 200 before delete',
      );

      // 2-4. ID-format-matched nonexistent experiment -> strict 404 on GET /results, PATCH, DELETE
      const neverExpId = /^\d+$/.test(expId) ? '999999999' : generateUuidV7();
      assert(neverExpId !== expId, 'neverExpId must differ from created expId');
      assertStatus(
        await ctx.http.getExperimentResults(proj.projectId, neverExpId, proj.adminAuth),
        404,
        'GET nonexistent experiment results -> 404',
      );
      assertStatus(
        await ctx.http.updateExperiment(
          proj.projectId,
          neverExpId,
          { name: 'Ghost' },
          proj.adminAuth,
        ),
        404,
        'PATCH nonexistent experiment -> 404',
      );
      assertStatus(
        await ctx.http.deleteExperiment(proj.projectId, neverExpId, proj.adminAuth),
        404,
        'DELETE nonexistent experiment -> 404',
      );

      // 5. Empty feature_flag_key -> 400
      assertStatus(
        await ctx.http.createExperiment(
          proj.projectId,
          {
            name: 'Empty Flag Key Exp',
            feature_flag_key: '',
            control_variant: 'control',
            metric_type: 'conversion',
            goal_event: 'buy',
          },
          proj.adminAuth,
        ),
        400,
        'empty feature_flag_key -> 400',
      );

      // 6. Nonexistent feature_flag_key -> 400 or 404
      assertStatus(
        await ctx.http.createExperiment(
          proj.projectId,
          {
            name: 'Missing Flag Exp',
            feature_flag_key: 'missing_flag_xyz',
            control_variant: 'control',
            metric_type: 'conversion',
            goal_event: 'buy',
          },
          proj.adminAuth,
        ),
        [400, 404],
        'nonexistent feature_flag_key -> 400/404',
      );

      // 7. Boolean-only flag with empty variants -> 400
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'bool_only_flag',
            name: 'Boolean Only Flag',
            active: true,
            filters: { groups: [{ properties: [], rollout_percentage: 100 }], multivariate: null },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create bool_only_flag',
      );
      assertStatus(
        await ctx.http.createExperiment(
          proj.projectId,
          {
            name: 'Bool Flag Exp',
            feature_flag_key: 'bool_only_flag',
            variants: [],
            metric_type: 'conversion',
            goal_event: 'buy',
          },
          proj.adminAuth,
        ),
        400,
        'boolean-only flag with empty variants -> 400',
      );

      // 8. Delete valid experiment -> 404 results & 404 double-delete
      assertStatus(
        await ctx.http.deleteExperiment(proj.projectId, expId, proj.adminAuth),
        [200, 204],
        'delete valid experiment',
      );
      assertStatus(
        await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth),
        404,
        'GET deleted experiment results -> 404',
      );
      assertStatus(
        await ctx.http.deleteExperiment(proj.projectId, expId, proj.adminAuth),
        404,
        'double DELETE experiment -> 404',
      );
    },
  },
];
