import { createHash } from 'node:crypto';
import {
  E2EAssertionError,
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonShape,
  assertStatus,
} from '../../harness/assertions.js';
import type { HttpResponse } from '../../harness/http-client.js';
import {
  asRecord,
  bootstrapProject,
  extractNumber,
  extractOptionalBoolean,
  extractOptionalNumber,
  extractString,
  ingestBatch,
  makeEvent,
  mapConcurrent,
  pollUntil,
  waitForEventUuids,
  waitForPerson,
  type BootstrappedProject,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase, TestContext } from '../types.js';

const NON_FINITE_RE = /^[+-]?(?:nan|inf|infinity)$/i;

function walkFiniteJson(value: unknown, context: string, path: string): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new E2EAssertionError(
        'NON_FINITE_NUMBER',
        `[${context}] Non-finite number at ${path}: ${String(value)}`,
        { actual: value },
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (NON_FINITE_RE.test(value.trim())) {
      throw new E2EAssertionError(
        'NON_FINITE_STRING',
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
    `[${context}] Expected valid RFC 8259 JSON body, got: ${res.text.slice(0, 300)}`,
  );
  walkFiniteJson(res.json, context, '$');
}

function computeCanonicalFlagHash(prefix: string, actor: string, salt = ''): number {
  const digest = createHash('sha1').update(`${prefix}.${actor}${salt}`, 'utf8').digest();
  const top60 = digest.readBigUInt64BE(0) >> 4n;
  return Number(top60) / Number(0x0fff_ffff_ffff_ffffn);
}

interface ParsedArm {
  readonly key: string;
  readonly exposures: number;
  readonly conversions?: number;
  readonly conversionRate?: number;
  readonly mean?: number;
  readonly pValue?: number;
  readonly absLift?: number;
  readonly ciLow?: number;
  readonly ciHigh?: number;
  readonly probBeatControl?: number;
}

interface ParsedExpResults {
  readonly arms: ReadonlyMap<string, ParsedArm>;
  readonly srmDetected?: boolean;
  readonly srmPValue?: number;
}

function parseExpResults(json: unknown, context: string): ParsedExpResults {
  const root = asRecord(json, context);
  const arms = new Map<string, ParsedArm>();
  const variantsVal = root['variants'] ?? root['arms'] ?? root['results'];

  const parseArm = (raw: unknown, fallbackKey: string | undefined, armCtx: string): ParsedArm => {
    const rec = asRecord(raw, armCtx);
    const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${armCtx}.key`);
    const exposures = extractNumber(
      rec,
      ['exposures', 'sample_size', 'count', 'n'],
      `${armCtx}.exposures`,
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
      absLift,
      ciLow,
      ciHigh,
      probBeatControl,
    };
  };

  if (Array.isArray(variantsVal)) {
    for (let i = 0; i < variantsVal.length; i++) {
      const arm = parseArm(variantsVal[i], undefined, `${context}.variants[${i}]`);
      arms.set(arm.key, arm);
    }
  } else if (variantsVal !== null && typeof variantsVal === 'object') {
    for (const [k, v] of Object.entries(variantsVal as Record<string, unknown>)) {
      const arm = parseArm(v, k, `${context}.variants.${k}`);
      arms.set(k, arm);
    }
  }
  assert(arms.size > 0, `[${context}] Experiment results must contain >= 1 variant arm`);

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

  return { arms, srmDetected, srmPValue };
}

function extractExperimentId(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const target =
    root['experiment'] !== null &&
    typeof root['experiment'] === 'object' &&
    !Array.isArray(root['experiment'])
      ? (root['experiment'] as Record<string, unknown>)
      : root;
  return extractString(target, ['id', 'experiment_id'], `${context}.id`, { allowNumericId: true });
}

async function ingestChunked(
  ctx: TestContext,
  proj: BootstrappedProject,
  events: readonly BuiltEvent[],
  label: string,
  chunkSize = 200,
): Promise<void> {
  for (let i = 0; i < events.length; i += chunkSize) {
    const slice = events.slice(i, i + chunkSize);
    const { ack } = await ingestBatch(ctx, proj, slice, {
      context: `${label} chunk ${Math.floor(i / chunkSize) + 1}`,
    });
    assertEqual(ack.accepted, slice.length, `${label} chunk accepted`);
  }
}

export const t402AbExperimentRevenueTest: E2ETestCase = {
  id: 'T4-02',
  name: 'Live feature flag rollout, conversion & revenue A/B experiment decision loop & winner ship',
  description:
    'Executes a complete A/B decision loop: live SHA-1 50/50 conversion experiment (N=400, Newcombe-Wilson CI, Bayesian P>0.99), continuous order revenue Welch t-test ($24 vs $34), experience continuity across $identify, 100% winner ship, and mandatory 80/20 SRM guardrail.',
  tier: 4,
  featureArea: 'FA-06',
  featureAreas: ['FA-06', 'FA-05', 'FA-02', 'FA-04'],
  projectFeatures: [4, 7, 8, 9],
  requirements: { requiresServer: true },
  timeoutMs: 60_000,
  tags: [
    'tier4',
    'experiments',
    'flags',
    'ab-test',
    'revenue',
    'welch-t-test',
    'newcombe-wilson',
    'bayesian',
    'srm',
    'rollout',
  ],
  async run(ctx) {
    const proj = await bootstrapProject(ctx, 't4-02-ab-loop');
    const baseMs = Date.now();
    const startIso = new Date(baseMs - 3_600_000).toISOString();
    const exposureIso = new Date(baseMs - 60_000).toISOString();
    const goalIso = new Date(baseMs - 55_000).toISOString();

    // =========================================================================
    // Phase 1: Live SHA-1 50/50 Checkout Conversion Experiment (N = 400)
    // =========================================================================
    const convFlagKey = 'checkout_v2_ab';
    const convPayloads = {
      control: { flow: 'classic', steps: 3 },
      variant_a: { flow: 'one_click', steps: 1 },
    } as const;

    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: convFlagKey,
          name: 'Checkout V2 A/B',
          active: true,
          ensure_experience_continuity: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'variant_a', rollout_percentage: 50 },
              ],
            },
            payloads: convPayloads,
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-02 create checkout_v2_ab flag',
    );

    const convExpRes = await ctx.http.createExperiment(
      proj.projectId,
      {
        name: 'Checkout V2 Conversion Experiment',
        feature_flag_key: convFlagKey,
        control_variant: 'control',
        metric_type: 'conversion',
        goal_event: 'checkout_completed',
        metric_property: null,
        metric: { type: 'conversion', event_name: 'checkout_completed' },
        start_date: startIso,
      },
      proj.adminAuth,
    );
    assertStatus(convExpRes, [200, 201], 'T4-02 create conversion experiment');
    const convExpId = extractExperimentId(convExpRes.json, 'T4-02 conversion experiment');

    const buyers = Array.from({ length: 400 }, (_, i) => `ab_buyer_${String(i).padStart(3, '0')}`);
    const evalAssignments = await mapConcurrent(buyers, 16, async (uid) => {
      const res = await ctx.http.evaluateFlags(
        { distinct_id: uid, only_evaluate_flags: [convFlagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(res, 200, `T4-02 eval ${uid}`);
      const body = assertJsonShape(
        res.json,
        ['flags', 'payloads', 'errors_while_computing_flags', 'request_id'],
        `T4-02 eval ${uid}`,
      );
      assertEqual(body['errors_while_computing_flags'], false, `${uid} no eval errors`);
      const variant = asRecord(body['flags'], 'flags')[convFlagKey];
      assert(
        variant === 'control' || variant === 'variant_a',
        `Expected control/variant_a for ${uid}, got ${String(variant)}`,
      );
      assertEqual(
        asRecord(body['payloads'], 'payloads')[convFlagKey],
        variant === 'control' ? convPayloads.control : convPayloads.variant_a,
        `${uid} payload matches variant`,
      );
      return { uid, variant };
    });

    const controlUsers = evalAssignments.filter((a) => a.variant === 'control').map((a) => a.uid);
    const variantAUsers = evalAssignments
      .filter((a) => a.variant === 'variant_a')
      .map((a) => a.uid);
    assertEqual(controlUsers.length + variantAUsers.length, 400, 'all 400 users assigned');
    assertInRange(controlUsers.length, 155, 245, 'control live 50/50 split within normal bounds');

    const ctrlConv = Math.round(controlUsers.length * 0.1);
    const varAConv = Math.round(variantAUsers.length * 0.22);
    const convEvents: BuiltEvent[] = [];

    for (let i = 0; i < controlUsers.length; i++) {
      const uid = controlUsers[i];
      assertDefined(uid, `controlUsers[${i}]`);
      convEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: uid,
          timestamp: exposureIso,
          properties: { $feature_flag: convFlagKey, $feature_flag_response: 'control' },
        }),
      );
      if (i < ctrlConv) {
        convEvents.push(
          makeEvent({
            event: 'checkout_completed',
            distinct_id: uid,
            timestamp: goalIso,
          }),
        );
      }
    }
    for (let i = 0; i < variantAUsers.length; i++) {
      const uid = variantAUsers[i];
      assertDefined(uid, `variantAUsers[${i}]`);
      convEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: uid,
          timestamp: exposureIso,
          properties: { $feature_flag: convFlagKey, $feature_flag_response: 'variant_a' },
        }),
      );
      if (i < varAConv) {
        convEvents.push(
          makeEvent({
            event: 'checkout_completed',
            distinct_id: uid,
            timestamp: goalIso,
          }),
        );
      }
    }

    await ingestChunked(ctx, proj, convEvents, 'T4-02 conversion events', 200);
    const lastConvEv = convEvents[convEvents.length - 1];
    assertDefined(lastConvEv, 'lastConvEv');
    await waitForEventUuids(ctx, proj, [lastConvEv.uuid], { distinct_id: lastConvEv.distinct_id });

    const convResults = await pollUntil(
      async () => {
        const res = await ctx.http.getExperimentResults(proj.projectId, convExpId, proj.adminAuth);
        assertStatus(res, 200, 'T4-02 conversion results');
        assertNoNaNOrInfinity(res, 'T4-02 conversion results');
        return parseExpResults(res.json, 'T4-02 conversion results');
      },
      (p) =>
        p.arms.get('control')?.exposures === controlUsers.length &&
        p.arms.get('control')?.conversions === ctrlConv &&
        p.arms.get('variant_a')?.exposures === variantAUsers.length &&
        p.arms.get('variant_a')?.conversions === varAConv,
      {
        signal: ctx.signal,
        description: 'T4-02 conversion experiment results commit',
        timeoutMs: 10_000,
        intervalMs: 150,
      },
    );

    const ctrlArm = convResults.arms.get('control');
    const varAArm = convResults.arms.get('variant_a');
    assertDefined(ctrlArm, 'conversion control arm');
    assertDefined(varAArm, 'conversion variant_a arm');
    const expectedCtrlRate = ctrlConv / controlUsers.length;
    const expectedVarARate = varAConv / variantAUsers.length;
    const expectedConvLift = expectedVarARate - expectedCtrlRate;

    if (ctrlArm.conversionRate !== undefined) {
      assertCloseTo(ctrlArm.conversionRate, expectedCtrlRate, 1e-4, 'control conversion rate');
    }
    if (varAArm.conversionRate !== undefined) {
      assertCloseTo(varAArm.conversionRate, expectedVarARate, 1e-4, 'variant_a conversion rate');
    }
    assertDefined(varAArm.absLift, 'conversion absLift');
    assertCloseTo(varAArm.absLift, expectedConvLift, 1e-3, 'conversion absLift');
    assertDefined(varAArm.pValue, 'conversion pValue');
    assertInRange(varAArm.pValue, 0, 0.049999, 'conversion z-test significant (p < 0.05)');
    assertDefined(varAArm.ciLow, 'Newcombe-Wilson ciLow');
    assertDefined(varAArm.ciHigh, 'Newcombe-Wilson ciHigh');
    assert(varAArm.ciLow > 0, `95% CI lower bound must exclude 0, got ${varAArm.ciLow}`);
    assert(
      varAArm.ciLow < varAArm.absLift && varAArm.absLift < varAArm.ciHigh,
      `95% CI [${varAArm.ciLow}, ${varAArm.ciHigh}] must bracket lift ${varAArm.absLift}`,
    );
    assertEqual(convResults.srmDetected, false, 'balanced conversion experiment srmDetected=false');
    if (convResults.srmPValue !== undefined) {
      assertInRange(convResults.srmPValue, 0.001, 1.0, 'conversion SRM p >= 0.001');
    }
    assertDefined(varAArm.probBeatControl, 'Bayesian probability_to_beat_control defined');
    assertInRange(varAArm.probBeatControl, 0.99, 1.0, 'Bayesian P(beat control) > 0.99');

    // =========================================================================
    // Phase 2: Continuous Order Revenue Experiment (Welch's t-test, $24 vs $34)
    // =========================================================================
    const revFlagKey = 'checkout_revenue_ab';
    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: revFlagKey,
          name: 'Checkout Revenue A/B',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'variant_a', rollout_percentage: 50 },
              ],
            },
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-02 create revenue flag',
    );

    const revExpRes = await ctx.http.createExperiment(
      proj.projectId,
      {
        name: 'Checkout Revenue Continuous Experiment',
        feature_flag_key: revFlagKey,
        control_variant: 'control',
        metric_type: 'continuous',
        goal_event: 'order_completed',
        metric_property: 'revenue',
        metric: { type: 'continuous', event_name: 'order_completed', property_name: 'revenue' },
        start_date: startIso,
      },
      proj.adminAuth,
    );
    assertStatus(revExpRes, [200, 201], 'T4-02 create revenue experiment');
    const revExpId = extractExperimentId(revExpRes.json, 'T4-02 revenue experiment');

    const revUsers = Array.from(
      { length: 240 },
      (_, i) => `rev_buyer_${String(i).padStart(3, '0')}`,
    );
    const revAssignments = await mapConcurrent(revUsers, 16, async (uid) => {
      const res = await ctx.http.evaluateFlags(
        { distinct_id: uid, only_evaluate_flags: [revFlagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(res, 200, `T4-02 rev eval ${uid}`);
      const variant = asRecord(asRecord(res.json, 'rev eval')['flags'], 'flags')[revFlagKey];
      assert(variant === 'control' || variant === 'variant_a', `valid rev variant for ${uid}`);
      return { uid, variant };
    });

    const revCtrlUsers = revAssignments.filter((a) => a.variant === 'control').map((a) => a.uid);
    const revVarAUsers = revAssignments.filter((a) => a.variant === 'variant_a').map((a) => a.uid);
    const ctrlRevCycle = [20, 22, 24, 26, 28] as const;
    const varARevCycle = [30, 32, 34, 36, 38] as const;

    let ctrlRevSum = 0;
    let varARevSum = 0;
    const revEvents: BuiltEvent[] = [];

    for (let i = 0; i < revCtrlUsers.length; i++) {
      const uid = revCtrlUsers[i];
      assertDefined(uid, `revCtrlUsers[${i}]`);
      const rev = ctrlRevCycle[i % ctrlRevCycle.length] ?? 24;
      ctrlRevSum += rev;
      revEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: uid,
          timestamp: exposureIso,
          properties: { $feature_flag: revFlagKey, $feature_flag_response: 'control' },
        }),
        makeEvent({
          event: 'order_completed',
          distinct_id: uid,
          timestamp: goalIso,
          properties: { revenue: rev },
        }),
      );
    }
    for (let i = 0; i < revVarAUsers.length; i++) {
      const uid = revVarAUsers[i];
      assertDefined(uid, `revVarAUsers[${i}]`);
      const rev = varARevCycle[i % varARevCycle.length] ?? 34;
      varARevSum += rev;
      revEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: uid,
          timestamp: exposureIso,
          properties: { $feature_flag: revFlagKey, $feature_flag_response: 'variant_a' },
        }),
        makeEvent({
          event: 'order_completed',
          distinct_id: uid,
          timestamp: goalIso,
          properties: { revenue: rev },
        }),
      );
    }

    const expectedCtrlMean = ctrlRevSum / revCtrlUsers.length;
    const expectedVarAMean = varARevSum / revVarAUsers.length;

    await ingestChunked(ctx, proj, revEvents, 'T4-02 revenue events', 200);
    const lastRevEv = revEvents[revEvents.length - 1];
    assertDefined(lastRevEv, 'lastRevEv');
    await waitForEventUuids(ctx, proj, [lastRevEv.uuid], { distinct_id: lastRevEv.distinct_id });

    const revResults = await pollUntil(
      async () => {
        const res = await ctx.http.getExperimentResults(proj.projectId, revExpId, proj.adminAuth);
        assertStatus(res, 200, 'T4-02 revenue results');
        assertNoNaNOrInfinity(res, 'T4-02 revenue results');
        return parseExpResults(res.json, 'T4-02 revenue results');
      },
      (p) =>
        p.arms.get('control')?.exposures === revCtrlUsers.length &&
        p.arms.get('variant_a')?.exposures === revVarAUsers.length &&
        p.arms.get('control')?.mean !== undefined &&
        p.arms.get('variant_a')?.mean !== undefined,
      {
        signal: ctx.signal,
        description: 'T4-02 continuous revenue Welch t-test results commit',
        timeoutMs: 10_000,
        intervalMs: 150,
      },
    );

    const revCtrlArm = revResults.arms.get('control');
    const revVarAArm = revResults.arms.get('variant_a');
    assertDefined(revCtrlArm?.mean, 'revenue control mean');
    assertDefined(revVarAArm?.mean, 'revenue variant_a mean');
    assertCloseTo(revCtrlArm.mean, expectedCtrlMean, 0.05, 'control revenue mean (~$24)');
    assertCloseTo(revVarAArm.mean, expectedVarAMean, 0.05, 'variant_a revenue mean (~$34)');
    assertDefined(revVarAArm.absLift, 'revenue absLift');
    assertCloseTo(revVarAArm.absLift, expectedVarAMean - expectedCtrlMean, 0.05, 'revenue lift (~+$10)');
    assertDefined(revVarAArm.pValue, 'revenue Welch pValue');
    assertInRange(revVarAArm.pValue, 0, 0.049999, 'Welch t-test p < 0.05');
    assertDefined(revVarAArm.ciLow, 'revenue ciLow');
    assertDefined(revVarAArm.ciHigh, 'revenue ciHigh');
    assert(revVarAArm.ciLow > 0, `Revenue 95% CI lower bound > 0, got ${revVarAArm.ciLow}`);
    assert(
      revVarAArm.ciLow < revVarAArm.absLift && revVarAArm.absLift < revVarAArm.ciHigh,
      `Revenue 95% CI [${revVarAArm.ciLow}, ${revVarAArm.ciHigh}] brackets lift ${revVarAArm.absLift}`,
    );
    assertEqual(revResults.srmDetected, false, 'balanced revenue experiment srmDetected=false');

    // =========================================================================
    // Phase 3: Experience Continuity Across $identify
    // =========================================================================
    const contFlagKey = 'checkout_cont_ab';
    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: contFlagKey,
          name: 'Checkout Continuity Flag',
          active: true,
          ensure_experience_continuity: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 50 }],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-02 create continuity flag',
    );

    let anonTrueId: string | undefined;
    let authFalseId: string | undefined;
    for (let i = 0; i < 500 && (anonTrueId === undefined || authFalseId === undefined); i++) {
      const candidate = `cont_actor_${i}`;
      const h = computeCanonicalFlagHash(contFlagKey, candidate, '');
      if (anonTrueId === undefined && h < 0.25) anonTrueId = candidate;
      if (authFalseId === undefined && h > 0.75) authFalseId = candidate;
    }
    assertDefined(anonTrueId, 'deterministic anonTrueId (<0.25)');
    assertDefined(authFalseId, 'deterministic authFalseId (>0.75)');

    const preContRes = await ctx.http.evaluateFlags(
      { distinct_id: anonTrueId, only_evaluate_flags: [contFlagKey] },
      { apiKey: proj.publicKey },
    );
    assertStatus(preContRes, 200, 'T4-02 pre-identify continuity eval');
    assertEqual(
      asRecord(asRecord(preContRes.json, 'preCont')['flags'], 'flags')[contFlagKey],
      true,
      'anonTrueId initially evaluates true',
    );

    await ingestBatch(
      ctx,
      proj,
      [
        makeEvent({
          event: '$identify',
          distinct_id: authFalseId,
          timestamp: exposureIso,
          properties: { $anon_distinct_id: anonTrueId },
        }),
      ],
      { context: 'T4-02 continuity identify' },
    );
    await waitForPerson(
      ctx,
      proj,
      authFalseId,
      (p) => p.is_identified && p.distinct_ids.includes(anonTrueId),
    );

    const postWithAnonRes = await ctx.http.evaluateFlags(
      {
        distinct_id: authFalseId,
        anon_distinct_id: anonTrueId,
        only_evaluate_flags: [contFlagKey],
      },
      { apiKey: proj.publicKey },
    );
    assertStatus(postWithAnonRes, 200, 'T4-02 post-identify eval with anon_distinct_id');
    assertEqual(
      asRecord(asRecord(postWithAnonRes.json, 'postWithAnon')['flags'], 'flags')[contFlagKey],
      true,
      'experience continuity preserves true with anon_distinct_id',
    );

    const postWithoutAnonRes = await ctx.http.evaluateFlags(
      { distinct_id: authFalseId, only_evaluate_flags: [contFlagKey] },
      { apiKey: proj.publicKey },
    );
    assertStatus(postWithoutAnonRes, 200, 'T4-02 post-identify eval without anon_distinct_id');
    assertEqual(
      asRecord(asRecord(postWithoutAnonRes.json, 'postWithoutAnon')['flags'], 'flags')[contFlagKey],
      true,
      'persisted hash_key_overrides preserves true without anon_distinct_id',
    );

    // =========================================================================
    // Phase 4: Ship Winner Decision Loop (100% Rollout to variant_a)
    // =========================================================================
    assertStatus(
      await ctx.http.updateFlag(
        proj.projectId,
        convFlagKey,
        {
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 0 },
                { key: 'variant_a', rollout_percentage: 100 },
              ],
            },
            payloads: convPayloads,
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      200,
      'T4-02 PATCH ship winner 100% variant_a',
    );

    const postShipUsers = Array.from(
      { length: 40 },
      (_, i) => `post_ship_buyer_${String(i).padStart(2, '0')}`,
    );
    await mapConcurrent(postShipUsers, 10, async (uid) => {
      const res = await ctx.http.evaluateFlags(
        { distinct_id: uid, only_evaluate_flags: [convFlagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(res, 200, `T4-02 post-ship eval ${uid}`);
      const body = asRecord(res.json, `post-ship ${uid}`);
      assertEqual(
        asRecord(body['flags'], 'flags')[convFlagKey],
        'variant_a',
        `100% shipped winner variant_a for ${uid}`,
      );
      assertEqual(
        asRecord(body['payloads'], 'payloads')[convFlagKey],
        convPayloads.variant_a,
        `100% shipped winner payload for ${uid}`,
      );
    });

    // =========================================================================
    // Phase 5: Mandatory SRM Guardrail (Intentional 80/20 Split on 50/50 Target)
    // =========================================================================
    const srmFlagKey = 'checkout_srm_guard';
    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: srmFlagKey,
          name: 'Checkout SRM Guardrail',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'variant_a', rollout_percentage: 50 },
              ],
            },
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-02 create SRM flag',
    );

    const srmExpRes = await ctx.http.createExperiment(
      proj.projectId,
      {
        name: 'Checkout SRM Guardrail Experiment',
        feature_flag_key: srmFlagKey,
        control_variant: 'control',
        metric_type: 'conversion',
        goal_event: 'srm_order',
        metric_property: null,
        metric: { type: 'conversion', event_name: 'srm_order' },
        start_date: startIso,
      },
      proj.adminAuth,
    );
    assertStatus(srmExpRes, [200, 201], 'T4-02 create SRM experiment');
    const srmExpId = extractExperimentId(srmExpRes.json, 'T4-02 SRM experiment');

    const srmEvents: BuiltEvent[] = [
      ...Array.from({ length: 400 }, (_, i) =>
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: `srm_c_${i}`,
          timestamp: exposureIso,
          properties: { $feature_flag: srmFlagKey, $feature_flag_response: 'control' },
        }),
      ),
      ...Array.from({ length: 100 }, (_, i) =>
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: `srm_v_${i}`,
          timestamp: exposureIso,
          properties: { $feature_flag: srmFlagKey, $feature_flag_response: 'variant_a' },
        }),
      ),
    ];
    await ingestChunked(ctx, proj, srmEvents, 'T4-02 SRM skewed exposures', 250);
    const lastSrmEv = srmEvents[srmEvents.length - 1];
    assertDefined(lastSrmEv, 'lastSrmEv');
    await waitForEventUuids(ctx, proj, [lastSrmEv.uuid], { distinct_id: lastSrmEv.distinct_id });

    const srmResults = await pollUntil(
      async () => {
        const res = await ctx.http.getExperimentResults(proj.projectId, srmExpId, proj.adminAuth);
        assertStatus(res, 200, 'T4-02 SRM results');
        assertNoNaNOrInfinity(res, 'T4-02 SRM results');
        return parseExpResults(res.json, 'T4-02 SRM results');
      },
      (p) =>
        p.arms.get('control')?.exposures === 400 && p.arms.get('variant_a')?.exposures === 100,
      {
        signal: ctx.signal,
        description: 'T4-02 SRM 400/100 exposures committed',
        timeoutMs: 10_000,
        intervalMs: 150,
      },
    );

    assertEqual(srmResults.srmDetected, true, '80/20 split on 50/50 target MUST trigger SRM');
    assertDefined(srmResults.srmPValue, 'SRM p_value defined');
    assertInRange(srmResults.srmPValue, 0, 0.000999, 'SRM chi-square p < 0.001');
  },
};
