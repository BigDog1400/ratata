import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertJsonObject,
  assertLatencyUnder,
  assertStatus,
} from '../../harness/assertions.js';
import {
  asRecord,
  assertConversionRateMatches,
  bootstrapProject,
  extractArray,
  extractCohort,
  extractCohortsList,
  extractEventsPage,
  extractNumber,
  extractOptionalNumber,
  extractPersonsPage,
  extractString,
  generateUuidV7,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  recentPastIso,
  uniqueId,
  utcNoonIso,
  utcNoonMs,
  waitForEventUuids,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const NON_FINITE_STRING_RE = /^(?:NaN|Infinity|-Infinity|NaN%)$/i;

function assertNoNonFiniteJson(value: unknown, context: string, path = '$'): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new E2EAssertionError(
        'NON_FINITE_JSON_NUMBER',
        `[${context}] Non-finite numeric value at ${path}: ${String(value)}`,
        { actual: value },
      );
    }
    return;
  }
  if (typeof value === 'string') {
    if (NON_FINITE_STRING_RE.test(value.trim())) {
      throw new E2EAssertionError(
        'NON_FINITE_JSON_STRING',
        `[${context}] Non-finite numeric string token at ${path}: "${value}"`,
        { actual: value },
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoNonFiniteJson(value[i], context, `${path}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoNonFiniteJson(v, context, `${path}.${k}`);
    }
  }
}

function extractDailyTrendCounts(body: Record<string, unknown>, context: string): readonly number[] {
  const candidates = extractArray(body, ['series', 'data', 'points', 'buckets', 'results'], context);
  const first = candidates[0];
  if (
    first !== undefined &&
    typeof first === 'object' &&
    first !== null &&
    !Array.isArray(first) &&
    Array.isArray((first as Record<string, unknown>)['data'])
  ) {
    const dataArr = (first as Record<string, unknown>)['data'] as readonly unknown[];
    return dataArr.map((val, idx) => {
      assert(
        typeof val === 'number' && Number.isFinite(val),
        `[${context}] series[0].data[${idx}] must be finite number`,
      );
      return val;
    });
  }
  return candidates.map((entry, idx) => {
    const rec = asRecord(entry, `${context}[${idx}]`);
    return extractNumber(rec, ['count', 'value', 'total', 'events'], `${context}[${idx}].count`);
  });
}

interface ParsedFunnelStep {
  readonly count: number;
  readonly rate?: number;
}

function extractFunnelStepRecords(
  body: Record<string, unknown>,
  context: string,
): readonly ParsedFunnelStep[] {
  const rawSteps = extractArray(body, ['steps', 'results', 'data'], context);
  return rawSteps.map((raw, idx) => {
    const rec = asRecord(raw, `${context}.steps[${idx}]`);
    const count = extractNumber(
      rec,
      ['count', 'users', 'persons'],
      `${context}.steps[${idx}].count`,
    );
    const rate = extractOptionalNumber(rec, [
      'conversion_rate',
      'rate',
      'overall_conversion_rate',
      'step_conversion_rate',
    ]);
    return { count, rate };
  });
}

interface DetailedRetentionRow {
  readonly cohortDate: string;
  readonly counts: readonly number[];
  readonly rates: readonly (number | undefined)[];
}

function extractRetentionRowsDetailed(
  body: Record<string, unknown>,
  context: string,
): readonly DetailedRetentionRow[] {
  const rows = extractArray(body, ['cohorts', 'rows', 'matrix', 'results', 'data'], context);
  return rows.map((item, idx) => {
    const rec = asRecord(item, `${context}[${idx}]`);
    const rawDate = extractString(
      rec,
      ['date', 'cohort_date', 'cohort', 'label', 'period_start'],
      `${context}[${idx}].date`,
    );
    const rawValues = extractArray(
      rec,
      ['values', 'counts', 'periods', 'retention'],
      `${context}[${idx}].values`,
    );
    const counts: number[] = [];
    const rates: (number | undefined)[] = [];
    for (let cIdx = 0; cIdx < rawValues.length; cIdx++) {
      const cell = rawValues[cIdx];
      if (typeof cell === 'number') {
        assert(
          Number.isFinite(cell) && cell >= 0,
          `[${context}] row[${idx}][${cIdx}] must be finite >= 0, got ${String(cell)}`,
        );
        counts.push(cell);
        rates.push(undefined);
      } else {
        const cellObj = asRecord(cell, `${context}[${idx}].values[${cIdx}]`);
        const cnt = extractNumber(
          cellObj,
          ['count', 'users', 'persons', 'value'],
          `${context}[${idx}][${cIdx}].count`,
        );
        assert(cnt >= 0, `[${context}] row[${idx}][${cIdx}].count must be >= 0`);
        const rate = extractOptionalNumber(cellObj, ['rate', 'percentage', 'percent', 'retention_rate']);
        counts.push(cnt);
        rates.push(rate);
      }
    }
    return { cohortDate: rawDate.slice(0, 10), counts, rates };
  });
}

export const fa04AnalyticsTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA04-01',
    name: 'Empty project & empty date range across Overview, Trends, Acquisition & Retention (< 300ms)',
    description:
      'Queries Overview, Trends, Acquisition, and Retention on both a completely empty project and a populated project queried over a disjoint historical date range, verifying clean zero-state responses with zero NaN/Infinity/500 under 300 ms.',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'empty-state', 'latency', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-empty');
      const baseMs = Date.now();

      const assertEmptyAnalyticsState = async (
        dateFrom: string,
        dateTo: string,
        label: string,
      ): Promise<void> => {
        // 1. Overview
        const ovRes = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
          date_from: dateFrom,
          date_to: dateTo,
        });
        assertStatus(ovRes, 200, `${label} overview`);
        assertLatencyUnder(ovRes.durationMs, 300, `${label} overview SLA`);
        const ovBody = assertJsonObject(ovRes, `${label} overview`);
        assertNoNonFiniteJson(ovBody, `${label} overview`);
        assertEqual(extractNumber(ovBody, ['dau'], `${label}.dau`), 0, `${label} dau === 0`);
        assertEqual(extractNumber(ovBody, ['wau'], `${label}.wau`), 0, `${label} wau === 0`);
        assertEqual(extractNumber(ovBody, ['mau'], `${label}.mau`), 0, `${label} mau === 0`);
        assertEqual(
          extractNumber(ovBody, ['total_events', 'events_count', 'event_count'], `${label}.total_events`),
          0,
          `${label} total_events === 0`,
        );
        assertEqual(
          extractNumber(ovBody, ['active_sessions', 'sessions', 'session_count'], `${label}.sessions`),
          0,
          `${label} active_sessions === 0`,
        );
        const topEvents = extractArray(ovBody, ['top_events', 'events'], `${label}.top_events`);
        assertEqual(topEvents.length, 0, `${label} top_events empty`);

        // 2. Trends
        const trRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
          event: '$pageview',
          interval: 'day',
          date_from: dateFrom,
          date_to: dateTo,
        });
        assertStatus(trRes, 200, `${label} trends`);
        assertLatencyUnder(trRes.durationMs, 300, `${label} trends SLA`);
        const trBody = assertJsonObject(trRes, `${label} trends`);
        assertNoNonFiniteJson(trBody, `${label} trends`);
        const trCounts = extractDailyTrendCounts(trBody, `${label} trends`);
        for (const cnt of trCounts) {
          assertEqual(cnt, 0, `${label} trend bucket count must be 0`);
        }

        // 3. Acquisition
        const acqRes = await ctx.http.getAcquisition(proj.projectId, proj.adminAuth, {
          date_from: dateFrom,
          date_to: dateTo,
        });
        assertStatus(acqRes, 200, `${label} acquisition`);
        assertLatencyUnder(acqRes.durationMs, 300, `${label} acquisition SLA`);
        const acqBody = assertJsonObject(acqRes, `${label} acquisition`);
        assertNoNonFiniteJson(acqBody, `${label} acquisition`);
        assertEqual(
          extractArray(acqBody, ['utm_sources', 'sources', 'utms'], `${label}.utm_sources`).length,
          0,
          `${label} utm_sources empty`,
        );
        assertEqual(
          extractArray(acqBody, ['referrers', 'referring_domains'], `${label}.referrers`).length,
          0,
          `${label} referrers empty`,
        );
        assertEqual(
          extractArray(acqBody, ['landing_pages', 'pages'], `${label}.landing_pages`).length,
          0,
          `${label} landing_pages empty`,
        );

        // 4. Retention
        const retRes = await ctx.http.queryRetention(
          proj.projectId,
          {
            birth_event: 'signup',
            return_event: 'login',
            period: 'day',
            total_periods: 5,
            retention_type: 'first_time',
            date_from: dateFrom,
            date_to: dateTo,
          },
          proj.adminAuth,
        );
        assertStatus(retRes, 200, `${label} retention`);
        assertLatencyUnder(retRes.durationMs, 300, `${label} retention SLA`);
        const retBody = assertJsonObject(retRes, `${label} retention`);
        assertNoNonFiniteJson(retBody, `${label} retention`);
        const retRows = extractRetentionRowsDetailed(retBody, `${label} retention`);
        for (const row of retRows) {
          for (const cnt of row.counts) {
            assertEqual(cnt, 0, `${label} retention count === 0`);
          }
          for (const rate of row.rates) {
            if (rate !== undefined) {
              assertEqual(rate, 0, `${label} retention rate === 0`);
            }
          }
        }
      };

      // Phase A: Completely empty project
      await assertEmptyAnalyticsState(
        isoUtcDate(30, baseMs),
        isoUtcDate(0, baseMs),
        'empty project',
      );

      // Phase B: Populated project queried on disjoint historical date range
      const seedEvs = [
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('u'),
          timestamp: recentPastIso(15, baseMs),
        }),
        makeEvent({
          event: '$pageview',
          distinct_id: uniqueId('u'),
          timestamp: recentPastIso(10, baseMs),
        }),
      ];
      await ingestBatch(ctx, proj, seedEvs, { context: 'T2-FA04-01 seed today events' });
      await waitForEventUuids(
        ctx,
        proj,
        seedEvs.map((e) => e.uuid),
      );

      await assertEmptyAnalyticsState(
        isoUtcDate(365, baseMs),
        isoUtcDate(360, baseMs),
        'empty date range',
      );
    },
  },
  {
    id: 'T2-FA04-02',
    name: 'Funnel query validation (steps.length < 2, empty step event, bad window/order) returns HTTP 400',
    description:
      'Sends 7 invalid funnel definitions (0 steps, 1 step, empty/whitespace event name, zero/negative conversion window, invalid order mode), asserts HTTP 400 on every probe, and confirms a valid control funnel still returns 200 [1, 1].',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8],
    requirements: { requiresServer: true },
    tags: ['analytics', 'funnels', 'validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-funnel-val');
      const baseMs = Date.now();
      const actor = uniqueId('fval_u');

      const seedEvs = [
        makeEvent({ event: 'step_a', distinct_id: actor, timestamp: utcNoonIso(1, 0, baseMs), seq: 1 }),
        makeEvent({ event: 'step_b', distinct_id: actor, timestamp: utcNoonIso(1, 30, baseMs), seq: 2 }),
      ];
      await ingestBatch(ctx, proj, seedEvs, { context: 'T2-FA04-02 seed' });
      await waitForEventUuids(
        ctx,
        proj,
        seedEvs.map((e) => e.uuid),
      );

      const range = { date_from: isoUtcDate(2, baseMs), date_to: isoUtcDate(0, baseMs) };
      const invalidPayloads: readonly {
        readonly label: string;
        readonly body: Record<string, unknown>;
      }[] = [
        { label: '0 steps', body: { ...range, steps: [], window_seconds: 3600, order: 'ordered' } },
        {
          label: '1 step',
          body: { ...range, steps: [{ event: 'step_a' }], window_seconds: 3600, order: 'ordered' },
        },
        {
          label: 'empty step event',
          body: {
            ...range,
            steps: [{ event: 'step_a' }, { event: '' }],
            window_seconds: 3600,
            order: 'ordered',
          },
        },
        {
          label: 'whitespace step event',
          body: {
            ...range,
            steps: [{ event: '   ' }, { event: 'step_b' }],
            window_seconds: 3600,
            order: 'ordered',
          },
        },
        {
          label: 'zero window_seconds',
          body: {
            ...range,
            steps: [{ event: 'step_a' }, { event: 'step_b' }],
            window_seconds: 0,
            order: 'ordered',
          },
        },
        {
          label: 'negative window_seconds',
          body: {
            ...range,
            steps: [{ event: 'step_a' }, { event: 'step_b' }],
            window_seconds: -60,
            order: 'ordered',
          },
        },
        {
          label: 'invalid order mode',
          body: {
            ...range,
            steps: [{ event: 'step_a' }, { event: 'step_b' }],
            window_seconds: 3600,
            order: 'invalid_order',
          },
        },
      ];

      for (const probe of invalidPayloads) {
        const res = await ctx.http.queryFunnels(proj.projectId, probe.body, proj.adminAuth);
        assertStatus(res, 400, `T2-FA04-02 ${probe.label}`);
      }

      // Control check: valid 2-step funnel succeeds with [1, 1]
      const validRes = await ctx.http.queryFunnels(
        proj.projectId,
        {
          ...range,
          steps: [{ event: 'step_a' }, { event: 'step_b' }],
          window_seconds: 3600,
          order: 'ordered',
        },
        proj.adminAuth,
      );
      assertStatus(validRes, 200, 'T2-FA04-02 valid control funnel');
      const steps = extractFunnelStepRecords(
        assertJsonObject(validRes, 'T2-FA04-02 control funnel'),
        'T2-FA04-02 control funnel',
      );
      assertEqual(
        steps.map((s) => s.count),
        [1, 1],
        'valid control funnel returns [1, 1]',
      );
    },
  },
  {
    id: 'T2-FA04-03',
    name: 'Strict vs Ordered vs Conversion-Window (window_seconds +/- 10s) funnel boundary semantics',
    description:
      'Seeds 4 users testing clean conversion (+110s), intervening unrelated event (+30s/+60s), out-of-window conversion (+130s), and drop-off; asserts ordered/120s=[4,2], strict/120s=[4,1], and ordered/140s=[4,3] under 300 ms.',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'funnels', 'strict-order', 'conversion-window', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-funnel-strict');
      const baseMs = Date.now();
      const t0 = utcNoonMs(1, 0, baseMs);
      const tsAt = (sec: number): string => new Date(t0 + sec * 1_000).toISOString();

      const uCleanIn = uniqueId('f_clean');
      const uIntervening = uniqueId('f_interv');
      const uOutOfWindow = uniqueId('f_outwin');
      const uDrop = uniqueId('f_drop');

      const events = [
        // uCleanIn: step 1 at +0s -> step 2 at +110s (inside 120s, strictly adjacent)
        makeEvent({ event: 'funnel_step_1', distinct_id: uCleanIn, timestamp: tsAt(0), seq: 1 }),
        makeEvent({ event: 'funnel_step_2', distinct_id: uCleanIn, timestamp: tsAt(110), seq: 2 }),

        // uIntervening: step 1 (+0s) -> unrelated (+30s) -> step 2 (+60s)
        makeEvent({ event: 'funnel_step_1', distinct_id: uIntervening, timestamp: tsAt(0), seq: 1 }),
        makeEvent({
          event: 'unrelated_sidebar_click',
          distinct_id: uIntervening,
          timestamp: tsAt(30),
          seq: 2,
        }),
        makeEvent({ event: 'funnel_step_2', distinct_id: uIntervening, timestamp: tsAt(60), seq: 3 }),

        // uOutOfWindow: step 1 (+0s) -> step 2 (+130s, outside 120s, inside 140s)
        makeEvent({ event: 'funnel_step_1', distinct_id: uOutOfWindow, timestamp: tsAt(0), seq: 1 }),
        makeEvent({ event: 'funnel_step_2', distinct_id: uOutOfWindow, timestamp: tsAt(130), seq: 2 }),

        // uDrop: step 1 (+0s) only
        makeEvent({ event: 'funnel_step_1', distinct_id: uDrop, timestamp: tsAt(0), seq: 1 }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T2-FA04-03 seed 4 funnel users' });
      await waitForEventUuids(
        ctx,
        proj,
        events.map((e) => e.uuid),
      );

      const baseQuery = {
        steps: [{ event: 'funnel_step_1' }, { event: 'funnel_step_2' }],
        date_from: isoUtcDate(2, baseMs),
        date_to: isoUtcDate(0, baseMs),
      };

      // Query 1: ordered, window_seconds = 120 -> [4, 2]
      const qOrdered = await ctx.http.queryFunnels(
        proj.projectId,
        { ...baseQuery, order: 'ordered', window_seconds: 120 },
        proj.adminAuth,
      );
      assertStatus(qOrdered, 200, 'T2-FA04-03 ordered 120s');
      assertLatencyUnder(qOrdered.durationMs, 300, 'T2-FA04-03 ordered 120s SLA');
      const orderedSteps = extractFunnelStepRecords(
        assertJsonObject(qOrdered, 'ordered 120s'),
        'ordered 120s',
      );
      assertEqual(
        orderedSteps.map((s) => s.count),
        [4, 2],
        'ordered 120s must count uCleanIn + uIntervening',
      );
      if (orderedSteps[1]?.rate !== undefined) {
        assertConversionRateMatches(orderedSteps[1].rate, 0.5, 0.01, 'ordered 120s step 2 rate');
      }

      // Query 2: strict, window_seconds = 120 -> [4, 1]
      const qStrict = await ctx.http.queryFunnels(
        proj.projectId,
        { ...baseQuery, order: 'strict', window_seconds: 120 },
        proj.adminAuth,
      );
      assertStatus(qStrict, 200, 'T2-FA04-03 strict 120s');
      assertLatencyUnder(qStrict.durationMs, 300, 'T2-FA04-03 strict 120s SLA');
      const strictSteps = extractFunnelStepRecords(
        assertJsonObject(qStrict, 'strict 120s'),
        'strict 120s',
      );
      assertEqual(
        strictSteps.map((s) => s.count),
        [4, 1],
        'strict 120s must count ONLY uCleanIn (rejecting intervening event & out-of-window)',
      );
      if (strictSteps[1]?.rate !== undefined) {
        assertConversionRateMatches(strictSteps[1].rate, 0.25, 0.01, 'strict 120s step 2 rate');
      }

      // Query 3: ordered, window_seconds = 140 -> [4, 3] (window boundary control)
      const qWindow140 = await ctx.http.queryFunnels(
        proj.projectId,
        { ...baseQuery, order: 'ordered', window_seconds: 140 },
        proj.adminAuth,
      );
      assertStatus(qWindow140, 200, 'T2-FA04-03 ordered 140s');
      assertLatencyUnder(qWindow140.durationMs, 300, 'T2-FA04-03 ordered 140s SLA');
      const win140Steps = extractFunnelStepRecords(
        assertJsonObject(qWindow140, 'ordered 140s'),
        'ordered 140s',
      );
      assertEqual(
        win140Steps.map((s) => s.count),
        [4, 3],
        'ordered 140s must include uOutOfWindow (+130s) proving 120s cutoff was enforced',
      );
    },
  },
  {
    id: 'T2-FA04-04',
    name: 'Retention zero-cohort, zero-return-event (zero NaN%/div-by-zero) & inverted date range (from > to)',
    description:
      'Seeds birth events with zero return events and an adjacent zero-birth-cohort day, asserts finite 0/0.0 retention cells with zero NaN%/div-by-zero, verifies zero-birth-event retention, and confirms inverted date ranges (date_from > date_to) return 400 or empty 200 (never 500).',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['analytics', 'retention', 'zero-cohort', 'nan-guard', 'date-range'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-ret-edge');
      const baseMs = Date.now();

      // 1. Seed 3 birth events on daysAgo=5 with ZERO return events
      const birthEvents = [0, 5, 10].map((offsetSec) =>
        makeEvent({
          event: 'signup_only',
          distinct_id: uniqueId('ret_u'),
          timestamp: utcNoonIso(5, offsetSec, baseMs),
        }),
      );
      await ingestBatch(ctx, proj, birthEvents, { context: 'T2-FA04-04 seed birth events' });
      await waitForEventUuids(
        ctx,
        proj,
        birthEvents.map((e) => e.uuid),
      );

      // Case A: Zero returning users + adjacent zero-size cohort day (daysAgo=6)
      const resA = await ctx.http.queryRetention(
        proj.projectId,
        {
          birth_event: 'signup_only',
          return_event: 'never_returned',
          period: 'day',
          total_periods: 4,
          retention_type: 'first_time',
          date_from: isoUtcDate(6, baseMs),
          date_to: isoUtcDate(1, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(resA, 200, 'T2-FA04-04 Case A retention');
      assertLatencyUnder(resA.durationMs, 300, 'T2-FA04-04 Case A SLA');
      const bodyA = assertJsonObject(resA, 'Case A retention');
      assertNoNonFiniteJson(bodyA, 'Case A retention');
      const rowsA = extractRetentionRowsDetailed(bodyA, 'Case A retention');

      const day5Date = isoUtcDate(5, baseMs);
      const day6Date = isoUtcDate(6, baseMs);
      const rowDay5 = rowsA.find((r) => r.cohortDate === day5Date);
      assertDefined(rowDay5, `Expected retention row for cohort day ${day5Date}`);
      assertEqual(rowDay5.counts[0], 3, 'day 5 cohort size === 3');
      for (let p = 1; p < rowDay5.counts.length; p++) {
        assertEqual(rowDay5.counts[p], 0, `day 5 period ${p} count === 0`);
        if (rowDay5.rates[p] !== undefined) {
          assertEqual(rowDay5.rates[p], 0, `day 5 period ${p} rate === 0`);
        }
      }

      const rowDay6 = rowsA.find((r) => r.cohortDate === day6Date);
      if (rowDay6 !== undefined) {
        for (let p = 0; p < rowDay6.counts.length; p++) {
          assertEqual(rowDay6.counts[p], 0, `zero-cohort day 6 period ${p} count === 0`);
          if (rowDay6.rates[p] !== undefined) {
            assertEqual(rowDay6.rates[p], 0, `zero-cohort day 6 period ${p} rate === 0 (no NaN)`);
          }
        }
      }

      // Case B: Zero birth events anywhere while return_event exists
      const resB = await ctx.http.queryRetention(
        proj.projectId,
        {
          birth_event: 'ghost_birth_event',
          return_event: 'signup_only',
          period: 'day',
          total_periods: 4,
          retention_type: 'first_time',
          date_from: isoUtcDate(6, baseMs),
          date_to: isoUtcDate(1, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(resB, 200, 'T2-FA04-04 Case B zero-birth retention');
      assertLatencyUnder(resB.durationMs, 300, 'T2-FA04-04 Case B SLA');
      const bodyB = assertJsonObject(resB, 'Case B retention');
      assertNoNonFiniteJson(bodyB, 'Case B retention');
      const rowsB = extractRetentionRowsDetailed(bodyB, 'Case B retention');
      for (const row of rowsB) {
        for (const cnt of row.counts) {
          assertEqual(cnt, 0, 'Case B count === 0');
        }
        for (const rate of row.rates) {
          if (rate !== undefined) {
            assertEqual(rate, 0, 'Case B rate === 0');
          }
        }
      }

      // Case C: Inverted date range (date_from > date_to) on Retention & Trends
      const invRetRes = await ctx.http.queryRetention(
        proj.projectId,
        {
          birth_event: 'signup_only',
          return_event: 'signup_only',
          period: 'day',
          total_periods: 4,
          retention_type: 'first_time',
          date_from: isoUtcDate(1, baseMs),
          date_to: isoUtcDate(10, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(invRetRes, [400, 200], 'inverted date range on retention (never 500)');
      if (invRetRes.status === 200) {
        const invBody = assertJsonObject(invRetRes, 'inverted retention 200');
        assertNoNonFiniteJson(invBody, 'inverted retention 200');
        const invRows = extractRetentionRowsDetailed(invBody, 'inverted retention 200');
        const sumCounts = invRows.reduce(
          (acc, row) => acc + row.counts.reduce((a, b) => a + b, 0),
          0,
        );
        assertEqual(sumCounts, 0, 'inverted date range retention must yield 0 total counts');
      }

      const invTrRes = await ctx.http.getTrends(proj.projectId, proj.adminAuth, {
        event: 'signup_only',
        interval: 'day',
        date_from: isoUtcDate(1, baseMs),
        date_to: isoUtcDate(10, baseMs),
      });
      assertStatus(invTrRes, [400, 200], 'inverted date range on trends (never 500)');
      if (invTrRes.status === 200) {
        const invTrBody = assertJsonObject(invTrRes, 'inverted trends 200');
        assertNoNonFiniteJson(invTrBody, 'inverted trends 200');
        const total = extractDailyTrendCounts(invTrBody, 'inverted trends 200').reduce(
          (a, b) => a + b,
          0,
        );
        assertEqual(total, 0, 'inverted date range trends must yield 0 total counts');
      }
    },
  },
  {
    id: 'T2-FA04-05',
    name: 'Explorer cursor pagination boundaries (limit=1, limit > max clamped, past-end cursor, invalid cursor 400)',
    description:
      'Verifies step-1 cursor traversal with zero duplicates and terminal nextCursor=null, exact-count past-end page, safe clamping/validation of extreme/zero/negative limits, and HTTP 400 rejection of tampered cursors on both /events and /persons.',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8, 12],
    requirements: { requiresServer: true },
    tags: ['explorer', 'pagination', 'cursor', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-cursor');
      const users = [uniqueId('cu0'), uniqueId('cu1'), uniqueId('cu2'), uniqueId('cu3')];
      const seeded = Array.from({ length: 5 }, (_, i) =>
        makeEvent({
          event: 'cursor_ev',
          distinct_id: users[i % users.length] ?? 'cu0',
          timestamp: recentPastIso(25 - i * 3),
          seq: i + 1,
          properties: { idx: i },
        }),
      );
      await ingestBatch(ctx, proj, seeded, { context: 'T2-FA04-05 seed 5 events' });
      await waitForEventUuids(
        ctx,
        proj,
        seeded.map((e) => e.uuid),
      );

      // Boundary A: limit=1 traversal to terminal page
      const seenUuids = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      let finalNextCursor: string | null = 'not-null';

      for (let step = 0; step < 10; step++) {
        const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
          limit: 1,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        assertStatus(res, 200, `T2-FA04-05 limit=1 page ${step}`);
        assertLatencyUnder(res.durationMs, 300, `T2-FA04-05 limit=1 page ${step} SLA`);
        const page = extractEventsPage(res, `T2-FA04-05 limit=1 page ${step}`);
        assert(page.items.length <= 1, `limit=1 page must return <= 1 item, got ${page.items.length}`);
        for (const item of page.items) {
          assert(!seenUuids.has(item.uuid), `duplicate UUID ${item.uuid} during limit=1 traversal`);
          seenUuids.add(item.uuid);
        }
        pages += 1;
        finalNextCursor = page.nextCursor;
        if (page.nextCursor === null) {
          break;
        }
        cursor = page.nextCursor;
      }

      assertEqual(seenUuids.size, 5, 'limit=1 traversal must return all 5 unique events');
      assert(pages >= 5, `limit=1 traversal across 5 events must take >= 5 pages, took ${pages}`);
      assertEqual(finalNextCursor, null, 'terminal page must return nextCursor === null');

      // Boundary B: Exact-count limit=5 / past-end cursor check
      const exactRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 5 });
      const exactPage = extractEventsPage(exactRes, 'T2-FA04-05 exact limit=5');
      assertEqual(exactPage.items.length, 5, 'limit=5 returns all 5 events');
      if (exactPage.nextCursor !== null) {
        const pastEndRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
          limit: 5,
          cursor: exactPage.nextCursor,
        });
        assertStatus(pastEndRes, 200, 'T2-FA04-05 past-end cursor');
        assertLatencyUnder(pastEndRes.durationMs, 300, 'T2-FA04-05 past-end SLA');
        const pastEndPage = extractEventsPage(pastEndRes, 'T2-FA04-05 past-end');
        assertEqual(pastEndPage.items.length, 0, 'past-end page must be empty');
        assertEqual(pastEndPage.nextCursor, null, 'past-end nextCursor must be null');
      }

      // Boundary C: limit > max clamped safely & limit=0 / -5 handled cleanly
      const hugeEvRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
        limit: 1_000_000,
      });
      assertStatus(hugeEvRes, [200, 400], 'events limit=1_000_000 (never 500)');
      if (hugeEvRes.status === 200) {
        assertLatencyUnder(hugeEvRes.durationMs, 300, 'events huge limit SLA');
        assertEqual(
          extractEventsPage(hugeEvRes, 'events huge limit').items.length,
          5,
          'events huge limit returns all 5 events safely',
        );
      }

      const hugePersRes = await ctx.http.listPersons(proj.projectId, proj.adminAuth, {
        limit: 1_000_000,
      });
      assertStatus(hugePersRes, [200, 400], 'persons limit=1_000_000 (never 500)');
      if (hugePersRes.status === 200) {
        assertLatencyUnder(hugePersRes.durationMs, 300, 'persons huge limit SLA');
        assertEqual(
          extractPersonsPage(hugePersRes, 'persons huge limit').items.length,
          4,
          'persons huge limit returns all 4 persons safely',
        );
      }

      const zeroLimRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 0 });
      assertStatus(zeroLimRes, [200, 400], 'events limit=0 (never 500)');
      const negLimRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: -5 });
      assertStatus(negLimRes, [200, 400], 'events limit=-5 (never 500)');

      // Boundary D: Invalid / tampered cursors -> HTTP 400 on BOTH /events and /persons
      const badCursors = [
        '!!!not-valid-base64!!!',
        'e30=',
        '999999999999999999999999999999999999',
      ] as const;
      for (const bad of badCursors) {
        const badEv = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
          limit: 5,
          cursor: bad,
        });
        assertStatus(badEv, 400, `listEvents tampered cursor "${bad}" must return 400`);

        const badPers = await ctx.http.listPersons(proj.projectId, proj.adminAuth, {
          limit: 5,
          cursor: bad,
        });
        assertStatus(badPers, 400, `listPersons tampered cursor "${bad}" must return 400`);
      }
    },
  },
  {
    id: 'T2-FA04-06',
    name: 'Cohort CRUD negative & boundary cases (404 nonexistent & double-delete, 400 bad name/filter, clean removal)',
    description:
      'Rejects empty/whitespace cohort names and invalid/malformed filters with HTTP 400, verifies valid cohorts list cleanly without stale rows, deletes a cohort cleanly, and asserts HTTP 404 on both double-delete and never-existed cohort IDs.',
    tier: 2,
    featureArea: 'FA-04',
    projectFeatures: [8],
    requirements: { requiresServer: true },
    tags: ['analytics', 'cohorts', 'crud', 'validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa04-cohort-neg');
      const u1 = uniqueId('coh_u');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: u1,
            timestamp: recentPastIso(20),
            properties: { $set: { plan: 'pro' } },
          }),
        ],
        { context: 'T2-FA04-06 seed person' },
      );
      const person = await waitForPerson(ctx, proj, u1, (p) => p.properties['plan'] === 'pro');

      // 1. Invalid cohort creations -> HTTP 400
      const invalidCohorts: readonly {
        readonly label: string;
        readonly body: Record<string, unknown>;
      }[] = [
        {
          label: 'empty name',
          body: {
            name: '',
            is_static: false,
            filters: { properties: [{ key: 'plan', operator: 'exact', value: 'pro' }] },
          },
        },
        {
          label: 'whitespace-only name',
          body: { name: '   ', is_static: true, person_ids: [person.id] },
        },
        {
          label: 'invalid filter operator',
          body: {
            name: 'Bad Op Cohort',
            is_static: false,
            filters: { properties: [{ key: 'plan', operator: 'nonexistent_op_xyz', value: 'pro' }] },
          },
        },
        {
          label: 'non-object malformed filters',
          body: { name: 'Malformed Filters', is_static: false, filters: 'not-an-object' },
        },
      ];

      for (const probe of invalidCohorts) {
        const res = await ctx.http.createCohort(proj.projectId, probe.body, proj.adminAuth);
        assertStatus(res, 400, `T2-FA04-06 createCohort ${probe.label}`);
      }

      // 2. Create 2 valid cohorts and verify zero stale rows from failed creates
      const keeper = extractCohort(
        await ctx.http.createCohort(
          proj.projectId,
          { name: 'Keeper Static', is_static: true, person_ids: [person.id] },
          proj.adminAuth,
        ),
        'T2-FA04-06 create keeper',
      );
      const ephemeral = extractCohort(
        await ctx.http.createCohort(
          proj.projectId,
          {
            name: 'Ephemeral Dynamic',
            is_static: false,
            filters: { properties: [{ key: 'plan', operator: 'exact', value: 'pro' }] },
          },
          proj.adminAuth,
        ),
        'T2-FA04-06 create ephemeral',
      );

      const listBefore = extractCohortsList(
        await ctx.http.listCohorts(proj.projectId, proj.adminAuth),
        'T2-FA04-06 listBefore',
      );
      assertEqual(listBefore.length, 2, 'exactly 2 valid cohorts persisted');

      // 3. Delete ephemeral, verify clean removal, double-delete 404, and never-existed 404
      const del1 = await ctx.http.deleteCohort(proj.projectId, ephemeral.id, proj.adminAuth);
      assertStatus(del1, [200, 204], 'T2-FA04-06 delete ephemeral');

      const listAfter = extractCohortsList(
        await ctx.http.listCohorts(proj.projectId, proj.adminAuth),
        'T2-FA04-06 listAfter',
      );
      assertEqual(listAfter.length, 1, '1 cohort remains after deletion');
      assert(!listAfter.some((c) => c.id === ephemeral.id), 'ephemeral removed from list');
      assert(listAfter.some((c) => c.id === keeper.id), 'keeper remains in list');

      const del2 = await ctx.http.deleteCohort(proj.projectId, ephemeral.id, proj.adminAuth);
      assertStatus(del2, 404, 'deleting already-deleted cohort must return 404');

      const neverId = /^\d+$/.test(keeper.id) ? '999999999' : generateUuidV7();
      const delNever = await ctx.http.deleteCohort(proj.projectId, neverId, proj.adminAuth);
      assertStatus(delNever, 404, 'deleting nonexistent cohort must return 404');
    },
  },
];
