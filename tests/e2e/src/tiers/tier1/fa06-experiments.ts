import {
  E2EAssertionError,
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractBoolean,
  extractNumber,
  extractOptionalBoolean,
  extractOptionalNumber,
  extractOptionalString,
  extractString,
  ingestBatch,
  makeEvent,
  pollUntil,
  waitForEventUuids,
  type BootstrappedProject,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase, TestContext } from '../types.js';

interface ParsedVariantArm {
  readonly key: string;
  readonly exposures: number;
  readonly conversions?: number;
  readonly conversionRate?: number;
  readonly mean?: number;
  readonly pValue?: number;
  readonly adjustedPValue?: number;
  readonly absLift?: number;
  readonly relLift?: number;
  readonly ciLow?: number;
  readonly ciHigh?: number;
  readonly probBeatControl?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

interface ParsedExperimentResults {
  readonly arms: ReadonlyMap<string, ParsedVariantArm>;
  readonly srmDetected?: boolean;
  readonly srmPValue?: number;
  readonly omnibusPValue?: number;
  readonly raw: Readonly<Record<string, unknown>>;
}

function parseVariantArm(rawItem: unknown, fallbackKey: string | undefined, context: string): ParsedVariantArm {
  const rec = asRecord(rawItem, context);
  const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${context}.key`);
  const exposures = extractNumber(rec, ['exposures', 'sample_size', 'count', 'n'], `${context}.exposures`);
  const conversions = extractOptionalNumber(rec, ['conversions', 'successes']);
  const conversionRate = extractOptionalNumber(rec, ['conversion_rate', 'rate']);
  const mean = extractOptionalNumber(rec, ['mean', 'average']);
  const pValue = extractOptionalNumber(rec, ['p_value', 'raw_p_value']);
  const adjustedPValue = extractOptionalNumber(rec, [
    'adjusted_p_value',
    'holm_p_value',
    'p_value_adjusted',
    'holm_bonferroni_p_value',
  ]);
  const absLift = extractOptionalNumber(rec, ['absolute_lift', 'lift', 'diff', 'mean_diff']);
  const relLift = extractOptionalNumber(rec, ['relative_lift', 'rel_lift']);

  let ciLow = extractOptionalNumber(rec, ['ci_low', 'ci_lower', 'ci_95_low', 'confidence_interval_low']);
  let ciHigh = extractOptionalNumber(rec, ['ci_high', 'ci_upper', 'ci_95_high', 'confidence_interval_high']);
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

  const probBeatControl = extractOptionalNumber(rec, [
    'probability_to_beat_control',
    'bayesian_prob_beat_control',
    'prob_beat_control',
    'chance_to_beat_control',
    'win_probability',
  ]);

  return {
    key,
    exposures,
    conversions,
    conversionRate,
    mean,
    pValue,
    adjustedPValue,
    absLift,
    relLift,
    ciLow,
    ciHigh,
    probBeatControl,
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
    (srmObj !== undefined ? extractOptionalBoolean(srmObj, ['detected', 'is_srm', 'triggered']) : undefined) ??
    extractOptionalBoolean(root, ['srm_detected', 'has_srm']);
  const srmPValue =
    (srmObj !== undefined ? extractOptionalNumber(srmObj, ['p_value', 'p']) : undefined) ??
    extractOptionalNumber(root, ['srm_p_value', 'p_srm']);

  const omnibusObj =
    root['omnibus'] !== null && typeof root['omnibus'] === 'object' && !Array.isArray(root['omnibus'])
      ? (root['omnibus'] as Record<string, unknown>)
      : undefined;
  const omnibusPValue =
    (omnibusObj !== undefined ? extractOptionalNumber(omnibusObj, ['p_value', 'p']) : undefined) ??
    extractOptionalNumber(root, ['omnibus_p_value', 'chi_square_p_value']);

  return { arms, srmDetected, srmPValue, omnibusPValue, raw: root };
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

export const fa06ExperimentsTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA06-01',
    name: 'Admin Experiment CRUD lifecycle linked to a multivariate feature flag',
    description:
      'Creates a multivariate flag and linked experiment, lists experiments, updates name/description via PATCH, deletes the experiment, and confirms 404 on /results.',
    tier: 1,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['experiments', 'crud'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa06-01');
      await createMultivariateFlag(ctx, proj, 'exp_crud_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const createRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T1 CRUD Experiment',
          description: 'Initial hypothesis',
          feature_flag_key: 'exp_crud_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'signup_completed',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'signup_completed' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA06-01 createExperiment');
      const expId = extractCreatedExperimentId(createRes.json, 'T1-FA06-01 createExperiment');

      const list1Res = await ctx.http.listExperiments(proj.projectId, proj.adminAuth);
      assertStatus(list1Res, 200, 'T1-FA06-01 listExperiments');
      const list1 = extractArray(list1Res.json, ['experiments', 'items', 'data', 'results'], 'list1');
      const found1 = list1
        .map((e, i) => asRecord(e, `list1[${i}]`))
        .find((e) => extractOptionalString(e, ['id', 'experiment_id'], true) === expId);
      assertDefined(found1, `experiment ${expId} must appear in list`);
      assertEqual(
        extractString(found1, ['feature_flag_key', 'flag_key'], 'experiment.flag_key'),
        'exp_crud_flag',
        'linked feature_flag_key',
      );

      const patchRes = await ctx.http.updateExperiment(
        proj.projectId,
        expId,
        { name: 'T1 CRUD Experiment Updated', description: 'Updated hypothesis' },
        proj.adminAuth,
      );
      assertStatus(patchRes, 200, 'T1-FA06-01 updateExperiment');

      const list2Res = await ctx.http.listExperiments(proj.projectId, proj.adminAuth);
      assertStatus(list2Res, 200, 'T1-FA06-01 listExperiments after patch');
      const list2 = extractArray(list2Res.json, ['experiments', 'items', 'data', 'results'], 'list2');
      const found2 = list2
        .map((e, i) => asRecord(e, `list2[${i}]`))
        .find((e) => extractOptionalString(e, ['id', 'experiment_id'], true) === expId);
      assertDefined(found2, 'updated experiment present');
      assertEqual(
        extractString(found2, ['name'], 'updated.name'),
        'T1 CRUD Experiment Updated',
        'updated experiment name persisted',
      );

      const delRes = await ctx.http.deleteExperiment(proj.projectId, expId, proj.adminAuth);
      assertStatus(delRes, [200, 204], 'T1-FA06-01 deleteExperiment');

      const list3Res = await ctx.http.listExperiments(proj.projectId, proj.adminAuth);
      assertStatus(list3Res, 200, 'T1-FA06-01 listExperiments after delete');
      const list3 = extractArray(list3Res.json, ['experiments', 'items', 'data', 'results'], 'list3');
      assert(
        !list3.some(
          (e) => extractOptionalString(asRecord(e, 'exp'), ['id', 'experiment_id'], true) === expId,
        ),
        'deleted experiment must be absent from list',
      );

      const resultsAfterDel = await ctx.http.getExperimentResults(
        proj.projectId,
        expId,
        proj.adminAuth,
      );
      assertStatus(resultsAfterDel, 404, 'deleted experiment results must return 404');
    },
  },
  {
    id: 'T1-FA06-02',
    name: 'Exposure tracking via $feature_flag_called & per-user exposure deduplication',
    description:
      'Emits duplicate $feature_flag_called exposures for 40 control users, single exposures for 40 treatment users, and 5 unexposed converters, asserting exact deduplicated exposures (40/40) and conversion rates (25%/50%).',
    tier: 1,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    tags: ['experiments', 'exposure', 'deduplication'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa06-02');
      await createMultivariateFlag(ctx, proj, 'exp_exposure_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const createRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'Exposure Deduplication Experiment',
          description: 'Verifies per-user exposure deduplication',
          feature_flag_key: 'exp_exposure_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'activated',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'activated' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA06-02 createExperiment');
      const expId = extractCreatedExperimentId(createRes.json, 'T1-FA06-02 createExperiment');

      const baseTs = Date.now() - 60_000;
      const events: BuiltEvent[] = [];

      // 40 control users: TWO $feature_flag_called each (80 events -> must deduplicate to 40!), 10 convert
      for (let i = 0; i < 40; i++) {
        const uid = `exp_ctrl_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: new Date(baseTs).toISOString(),
            properties: {
              $feature_flag: 'exp_exposure_flag',
              $feature_flag_response: 'control',
            },
          }),
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: new Date(baseTs + 500).toISOString(),
            properties: {
              $feature_flag: 'exp_exposure_flag',
              $feature_flag_response: 'control',
            },
          }),
        );
        if (i < 10) {
          events.push(
            makeEvent({
              event: 'activated',
              distinct_id: uid,
              timestamp: new Date(baseTs + 2_000).toISOString(),
            }),
          );
        }
      }

      // 40 treatment users: ONE $feature_flag_called each, 20 convert
      for (let i = 0; i < 40; i++) {
        const uid = `exp_treat_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: new Date(baseTs).toISOString(),
            properties: {
              $feature_flag: 'exp_exposure_flag',
              $feature_flag_response: 'treatment',
            },
          }),
        );
        if (i < 20) {
          events.push(
            makeEvent({
              event: 'activated',
              distinct_id: uid,
              timestamp: new Date(baseTs + 2_000).toISOString(),
            }),
          );
        }
      }

      // 5 unexposed users emitting 'activated' (must NEVER be counted)
      for (let i = 0; i < 5; i++) {
        events.push(
          makeEvent({
            event: 'activated',
            distinct_id: `exp_unexp_${i}`,
            timestamp: new Date(baseTs + 2_000).toISOString(),
          }),
        );
      }

      await ingestInChunks(ctx, proj, events, 'T1-FA06-02 exposure seed');

      // Wait for the 5 trailing unexposed 'activated' events to flush into SQLite WAL
      // so all earlier exposures/conversions AND trailing unexposed rows are committed before querying /results.
      const trailingUnexposed = events.slice(-5);
      await waitForEventUuids(
        ctx,
        proj,
        trailingUnexposed.map((e) => e.uuid),
        { event: 'activated' },
        { timeoutMs: 8_000, intervalMs: 100 },
      );

      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA06-02 getExperimentResults');
          return parseExperimentResults(res.json, 'T1-FA06-02 results');
        },
        (r) => {
          const c = r.arms.get('control');
          const t = r.arms.get('treatment');
          return (
            c?.exposures === 40 &&
            c.conversions === 10 &&
            t?.exposures === 40 &&
            t.conversions === 20
          );
        },
        {
          signal: ctx.signal,
          description: 'experiment exposures (40/40) and conversions (10/20) to commit',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');

      assertEqual(ctrl.exposures, 40, 'control exposures deduplicated to 40 (not 80)');
      assertEqual(ctrl.conversions, 10, 'control conversions');
      assertDefined(ctrl.conversionRate, 'control conversionRate');
      assertCloseTo(ctrl.conversionRate, 0.25, 1e-4, 'control conversion rate = 0.25');

      assertEqual(treat.exposures, 40, 'treatment exposures');
      assertEqual(treat.conversions, 20, 'treatment conversions');
      assertDefined(treat.conversionRate, 'treatment conversionRate');
      assertCloseTo(treat.conversionRate, 0.5, 1e-4, 'treatment conversion rate = 0.50');

      const totalExposures = [...parsed.arms.values()].reduce((s, a) => s + a.exposures, 0);
      assertEqual(totalExposures, 80, 'unexposed users must not inflate total exposures');
    },
  },
  {
    id: 'T1-FA06-03',
    name: 'Binary conversion experiment — two-proportion z-test, Newcombe-Wilson 95% CI, lift & non-triggered SRM',
    description:
      'Seeds a balanced 500/500 binary conversion experiment (10% vs 22%) and verifies exact z-test significance, Newcombe-Wilson 95% CI bounds, lift, Bayesian probability, and non-triggered SRM.',
    tier: 1,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'conversion', 'z-test', 'newcombe-wilson', 'srm'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa06-03');
      await createMultivariateFlag(ctx, proj, 'exp_bin_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const createRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'Binary Conversion Experiment',
          description: '500/500 conversion rate z-test + Newcombe-Wilson 95% CI',
          feature_flag_key: 'exp_bin_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'purchase_completed',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'purchase_completed' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA06-03 createExperiment');
      const expId = extractCreatedExperimentId(createRes.json, 'T1-FA06-03 createExperiment');

      const baseTs = Date.now() - 60_000;
      const events: BuiltEvent[] = [];
      for (let i = 0; i < 500; i++) {
        const cUid = `bin_ctrl_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: cUid,
            timestamp: new Date(baseTs).toISOString(),
            properties: { $feature_flag: 'exp_bin_flag', $feature_flag_response: 'control' },
          }),
        );
        if (i < 50) {
          events.push(
            makeEvent({
              event: 'purchase_completed',
              distinct_id: cUid,
              timestamp: new Date(baseTs + 1_000).toISOString(),
            }),
          );
        }

        const tUid = `bin_treat_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: tUid,
            timestamp: new Date(baseTs).toISOString(),
            properties: { $feature_flag: 'exp_bin_flag', $feature_flag_response: 'treatment' },
          }),
        );
        if (i < 110) {
          events.push(
            makeEvent({
              event: 'purchase_completed',
              distinct_id: tUid,
              timestamp: new Date(baseTs + 1_000).toISOString(),
            }),
          );
        }
      }

      await ingestInChunks(ctx, proj, events, 'T1-FA06-03 binary seed');

      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA06-03 getExperimentResults');
          return parseExperimentResults(res.json, 'T1-FA06-03 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 500 &&
          r.arms.get('treatment')?.exposures === 500 &&
          r.arms.get('treatment')?.conversions === 110,
        {
          signal: ctx.signal,
          description: 'binary experiment to commit 500/500 exposures and 110 treatment conversions',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');

      assertDefined(ctrl.conversionRate, 'control conversionRate');
      assertDefined(treat.conversionRate, 'treatment conversionRate');
      assertCloseTo(ctrl.conversionRate, 0.1, 1e-4, 'control rate 10%');
      assertCloseTo(treat.conversionRate, 0.22, 1e-4, 'treatment rate 22%');

      assertDefined(treat.absLift, 'treatment absLift');
      assertCloseTo(treat.absLift, 0.12, 1e-3, 'absolute lift +12pp');
      if (treat.relLift !== undefined) {
        assertCloseTo(treat.relLift, 1.2, 1e-2, 'relative lift +120%');
      }

      assertDefined(treat.pValue, 'treatment two-proportion z-test pValue');
      assertInRange(treat.pValue, 0, 0.05, 'two-proportion z-test p < 0.05');

      assertDefined(treat.ciLow, 'Newcombe-Wilson 95% CI low');
      assertDefined(treat.ciHigh, 'Newcombe-Wilson 95% CI high');
      assert(treat.ciLow > 0, `95% CI low (${treat.ciLow}) must exclude 0`);
      assert(
        treat.ciLow < treat.absLift && treat.absLift < treat.ciHigh,
        `95% CI [${treat.ciLow}, ${treat.ciHigh}] must bracket absLift=${treat.absLift}`,
      );
      assertCloseTo(treat.ciLow, 0.0748, 0.015, 'Newcombe-Wilson CI low');
      assertCloseTo(treat.ciHigh, 0.165, 0.015, 'Newcombe-Wilson CI high');

      assertDefined(parsed.srmDetected, 'SRM detected boolean');
      assertEqual(parsed.srmDetected, false, '500/500 split must not trigger SRM');
      assertDefined(parsed.srmPValue, 'SRM p-value');
      assertInRange(parsed.srmPValue, 0.001, 1.0, 'SRM p-value >= 0.001');

      if (treat.probBeatControl !== undefined) {
        assertInRange(treat.probBeatControl, 0.99, 1.0, 'Bayesian P(beat control) > 0.99');
      }
    },
  },
  {
    id: 'T1-FA06-04',
    name: "Continuous / revenue metric experiment — Welch's t-test, means & 95% CI",
    description:
      "Seeds a 120/120 continuous revenue experiment (mean 20.0 vs 29.0 with non-zero sample variances) and verifies Welch's t-test p-value, arm means, lift (+9.0), 95% CI, and non-triggered SRM.",
    tier: 1,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'continuous', 'welch-t-test'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa06-04');
      await createMultivariateFlag(ctx, proj, 'exp_rev_flag', [
        { key: 'control', rollout_percentage: 50 },
        { key: 'treatment', rollout_percentage: 50 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const createRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'Revenue Continuous Experiment',
          description: 'Tests average order revenue with Welch t-test',
          feature_flag_key: 'exp_rev_flag',
          control_variant: 'control',
          metric_type: 'continuous',
          goal_event: 'order_completed',
          metric_property: 'revenue',
          metric: {
            type: 'continuous',
            event_name: 'order_completed',
            property_name: 'revenue',
          },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA06-04 createExperiment');
      const expId = extractCreatedExperimentId(createRes.json, 'T1-FA06-04 createExperiment');

      const baseTs = Date.now() - 60_000;
      const ctrlVals = [18, 20, 22] as const;
      const treatVals = [26, 28, 30, 32] as const;
      const events: BuiltEvent[] = [];

      for (let i = 0; i < 120; i++) {
        const cUid = `rev_ctrl_${i}`;
        const cRev = ctrlVals[i % ctrlVals.length];
        assertDefined(cRev, 'cRev');
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: cUid,
            timestamp: new Date(baseTs).toISOString(),
            properties: { $feature_flag: 'exp_rev_flag', $feature_flag_response: 'control' },
          }),
          makeEvent({
            event: 'order_completed',
            distinct_id: cUid,
            timestamp: new Date(baseTs + 1_000).toISOString(),
            properties: { revenue: cRev },
          }),
        );

        const tUid = `rev_treat_${i}`;
        const tRev = treatVals[i % treatVals.length];
        assertDefined(tRev, 'tRev');
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: tUid,
            timestamp: new Date(baseTs).toISOString(),
            properties: { $feature_flag: 'exp_rev_flag', $feature_flag_response: 'treatment' },
          }),
          makeEvent({
            event: 'order_completed',
            distinct_id: tUid,
            timestamp: new Date(baseTs + 1_000).toISOString(),
            properties: { revenue: tRev },
          }),
        );
      }

      await ingestInChunks(ctx, proj, events, 'T1-FA06-04 continuous seed');

      // Wait for the very last trailing order_completed event (rev_treat_119) to flush to SQLite WAL
      // so the final revenue metric value is committed before reading /results.
      const lastEvent = events[events.length - 1];
      assertDefined(lastEvent, 'T1-FA06-04 last seeded event');
      await waitForEventUuids(
        ctx,
        proj,
        [lastEvent.uuid],
        { event: lastEvent.event, distinct_id: lastEvent.distinct_id },
        { timeoutMs: 8_000, intervalMs: 100 },
      );

      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA06-04 getExperimentResults');
          return parseExperimentResults(res.json, 'T1-FA06-04 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 120 && r.arms.get('treatment')?.exposures === 120,
        {
          signal: ctx.signal,
          description: 'continuous experiment exposures to reach 120/120',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const ctrl = parsed.arms.get('control');
      const treat = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(treat, 'treatment arm');

      assertDefined(ctrl.mean, 'control revenue mean');
      assertDefined(treat.mean, 'treatment revenue mean');
      assertCloseTo(ctrl.mean, 20.0, 0.05, 'control revenue mean');
      assertCloseTo(treat.mean, 29.0, 0.05, 'treatment revenue mean');

      assertDefined(treat.absLift, 'revenue absolute lift');
      assertCloseTo(treat.absLift, 9.0, 0.05, 'revenue absolute lift +9.0');

      assertDefined(treat.pValue, 'Welch t-test p-value');
      assertInRange(treat.pValue, 0, 0.05, 'Welch t-test p < 0.05');

      assertDefined(treat.ciLow, 'Welch 95% CI low');
      assertDefined(treat.ciHigh, 'Welch 95% CI high');
      assert(
        treat.ciLow > 0 && treat.ciLow < 9.0 && 9.0 < treat.ciHigh,
        `Welch 95% CI [${treat.ciLow}, ${treat.ciHigh}] must exclude 0 and bracket +9.0`,
      );

      assertDefined(parsed.srmDetected, 'SRM detected');
      assertEqual(parsed.srmDetected, false, '120/120 split must not trigger SRM');
    },
  },
  {
    id: 'T1-FA06-05',
    name: 'Multi-variant 3-arm experiment — omnibus chi-square, Holm-Bonferroni & Bayesian probability',
    description:
      'Seeds a 3-arm conversion experiment (control 340@10%, variant_a 330@12.12%, variant_b 330@23.94%) and validates omnibus chi-square, Holm-Bonferroni adjusted p-values, Bayesian ordering, and SRM.',
    tier: 1,
    featureArea: 'FA-06',
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['experiments', 'multivariant', 'omnibus', 'holm-bonferroni', 'bayesian'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa06-05');
      await createMultivariateFlag(ctx, proj, 'exp_3arm_flag', [
        { key: 'control', rollout_percentage: 34 },
        { key: 'variant_a', rollout_percentage: 33 },
        { key: 'variant_b', rollout_percentage: 33 },
      ]);

      const startIso = new Date(Date.now() - 3_600_000).toISOString();
      const createRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: '3-Arm Pricing Experiment',
          description: 'Tests omnibus chi-square, Holm-Bonferroni, and Bayesian Beta probabilities',
          feature_flag_key: 'exp_3arm_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'plan_upgraded',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'plan_upgraded' },
          start_date: startIso,
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA06-05 createExperiment');
      const expId = extractCreatedExperimentId(createRes.json, 'T1-FA06-05 createExperiment');

      const baseTs = Date.now() - 60_000;
      const events: BuiltEvent[] = [];
      const armSpecs = [
        { key: 'control', prefix: 'arm_c', exposures: 340, conversions: 34 },
        { key: 'variant_a', prefix: 'arm_a', exposures: 330, conversions: 40 },
        { key: 'variant_b', prefix: 'arm_b', exposures: 330, conversions: 79 },
      ] as const;

      for (const spec of armSpecs) {
        for (let i = 0; i < spec.exposures; i++) {
          const uid = `${spec.prefix}_${i}`;
          events.push(
            makeEvent({
              event: '$feature_flag_called',
              distinct_id: uid,
              timestamp: new Date(baseTs).toISOString(),
              properties: { $feature_flag: 'exp_3arm_flag', $feature_flag_response: spec.key },
            }),
          );
          if (i < spec.conversions) {
            events.push(
              makeEvent({
                event: 'plan_upgraded',
                distinct_id: uid,
                timestamp: new Date(baseTs + 1_000).toISOString(),
              }),
            );
          }
        }
      }

      await ingestInChunks(ctx, proj, events, 'T1-FA06-05 3-arm seed');

      const parsed = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA06-05 getExperimentResults');
          assertJsonObject(res, 'T1-FA06-05 results body');
          return parseExperimentResults(res.json, 'T1-FA06-05 results');
        },
        (r) =>
          r.arms.get('control')?.exposures === 340 &&
          r.arms.get('variant_a')?.exposures === 330 &&
          r.arms.get('variant_b')?.exposures === 330 &&
          r.arms.get('control')?.conversions === 34 &&
          r.arms.get('variant_a')?.conversions === 40 &&
          r.arms.get('variant_b')?.conversions === 79,
        {
          signal: ctx.signal,
          description: '3-arm experiment counts to reach 340/330/330 and 34/40/79',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const varA = parsed.arms.get('variant_a');
      const varB = parsed.arms.get('variant_b');
      assertDefined(varA, 'variant_a arm');
      assertDefined(varB, 'variant_b arm');

      assertEqual(
        extractBoolean(
          { srm: parsed.srmDetected },
          ['srm'],
          'T1-FA06-05 srmDetected',
        ),
        false,
        '340/330/330 balanced split must not trigger SRM',
      );
      assertDefined(parsed.srmPValue, 'SRM p-value');
      assertInRange(parsed.srmPValue, 0.001, 1.0, 'SRM p-value >= 0.001');

      assertDefined(parsed.omnibusPValue, 'omnibus chi-square p-value');
      assertInRange(parsed.omnibusPValue, 0, 0.05, '3-arm omnibus chi-square p < 0.05');

      assertDefined(varA.pValue, 'variant_a raw pValue');
      assertDefined(varA.adjustedPValue, 'variant_a Holm-Bonferroni adjusted pValue');
      assertDefined(varB.pValue, 'variant_b raw pValue');
      assertDefined(varB.adjustedPValue, 'variant_b Holm-Bonferroni adjusted pValue');

      assert(
        varA.adjustedPValue >= varA.pValue - 1e-12 && varA.adjustedPValue <= 1.0,
        `variant_a adjustedPValue (${varA.adjustedPValue}) must be in [pValue=${varA.pValue}, 1]`,
      );
      assert(
        varA.adjustedPValue >= 0.05,
        `variant_a adjustedPValue (${varA.adjustedPValue}) must remain non-significant (>= 0.05)`,
      );

      assert(
        varB.adjustedPValue >= varB.pValue - 1e-12 && varB.adjustedPValue <= 1.0,
        `variant_b adjustedPValue (${varB.adjustedPValue}) must be in [pValue=${varB.pValue}, 1]`,
      );
      assertInRange(
        varB.adjustedPValue,
        0,
        0.05,
        'variant_b adjustedPValue must remain significant (< 0.05)',
      );

      assertDefined(varA.probBeatControl, 'variant_a Bayesian P(beat control)');
      assertDefined(varB.probBeatControl, 'variant_b Bayesian P(beat control)');
      assertInRange(varA.probBeatControl, 0, 1, 'variant_a Bayesian prob in [0,1]');
      assertInRange(varB.probBeatControl, 0.99, 1, 'variant_b Bayesian prob > 0.99');
      assert(
        varB.probBeatControl > varA.probBeatControl,
        `variant_b P(beat control)=${varB.probBeatControl} must exceed variant_a=${varA.probBeatControl}`,
      );
    },
  },
];
