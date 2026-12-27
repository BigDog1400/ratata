import * as zlib from 'node:zlib';
import {
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import { DEFAULT_MCP_PROTOCOL_VERSION } from '../../harness/mcp-client.js';
import {
  SQL_SECRET_TABLES,
  assertSqlQueryResponse,
  bootstrapProject,
  buildMcpToolArgs,
  extractArray,
  extractSqlSchemaTables,
  getSqlCell,
  isoOffsetMs,
  makeEvent,
  mapConcurrent,
  parseMcpToolJson,
  pollUntil,
  waitForEventUuids,
  waitForGroup,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';
import {
  assertFlagEvalResponse,
  assertMcpToolCallRejected,
  assertNoNaNOrInfinity,
  detectEventsViewColumns,
  extractCreatedExperimentId,
  extractSourceId,
  extractTableName,
  indexTools,
  ingestInChunks,
  parseExperimentResults,
} from './shared.js';

export const tier3FlagsExperimentsWarehouseTests: readonly E2ETestCase[] = [
  {
    id: 'T3-06',
    name: 'Live multivariate feature flag evaluation -> exposure -> A/B experiment statistical significance (FA-06 + FA-05)',
    description:
      'Evaluates a 50/50 multivariate feature flag live across 240 users, feeds returned variants into $feature_flag_called exposures and differentiated conversions (15% vs 40%), and verifies z-test significance, positive 95% CI, non-triggered SRM, and Bayesian P(beat control).',
    tier: 3,
    featureArea: 'FA-06',
    featureAreas: ['FA-06', 'FA-05'],
    projectFeatures: [4, 9],
    requirements: { requiresServer: true },
    timeoutMs: 30_000,
    tags: ['tier3', 'cross-feature', 'flags', 'experiments', 'significance', 'srm'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-06-flag-to-exp');
      const flagKey = 't3_checkout_exp_flag';
      const goalEvent = 't3_order_paid';
      const payloads = {
        control: { btn: 'gray' },
        treatment: { btn: 'green' },
      } as const;

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'T3 Checkout Experiment Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'treatment', rollout_percentage: 50 },
              ],
            },
            payloads,
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(flagRes, [200, 201], 'T3-06 createFlag');

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T3 Checkout Conversion Experiment',
          feature_flag_key: flagKey,
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: goalEvent,
          metric_property: null,
          metric: { type: 'conversion', event_name: goalEvent },
          start_date: isoOffsetMs(-3_600_000),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T3-06 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T3-06 createExperiment');

      const users = Array.from({ length: 240 }, (_, i) => `t3_exp_u_${String(i).padStart(3, '0')}`);
      const evaluated = await mapConcurrent(users, 16, async (uid) => {
        const res = await ctx.http.evaluateFlags(
          { distinct_id: uid, only_evaluate_flags: [flagKey] },
          { apiKey: proj.publicKey },
        );
        assertStatus(res, 200, `T3-06 evaluateFlags(${uid})`);
        const body = assertFlagEvalResponse(res.json, `T3-06 eval ${uid}`);
        assertEqual(body.errors_while_computing_flags, false, `${uid} no flag eval errors`);
        const variant = body.flags[flagKey];
        assert(
          variant === 'control' || variant === 'treatment',
          `Expected 'control' or 'treatment' for ${uid}, got ${String(variant)}`,
        );
        assertEqual(
          body.payloads[flagKey],
          variant === 'control' ? payloads.control : payloads.treatment,
          `${uid} matching payload`,
        );
        return { uid, variant };
      });

      const controlUsers = evaluated.filter((e) => e.variant === 'control').map((e) => e.uid);
      const treatmentUsers = evaluated.filter((e) => e.variant === 'treatment').map((e) => e.uid);
      const nC = controlUsers.length;
      const nT = treatmentUsers.length;
      assertEqual(nC + nT, 240, 'all 240 users assigned');
      assertInRange(nC, 85, 155, 'control live SHA-1 split near 50%');
      assertInRange(nT, 85, 155, 'treatment live SHA-1 split near 50%');

      const cConv = Math.round(nC * 0.15);
      const tConv = Math.round(nT * 0.4);
      const expTs = isoOffsetMs(-60_000);
      const goalTs = isoOffsetMs(-59_000);
      const events: BuiltEvent[] = [];

      for (let i = 0; i < controlUsers.length; i++) {
        const uid = controlUsers[i];
        assertDefined(uid, `controlUsers[${i}]`);
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: expTs,
            properties: { $feature_flag: flagKey, $feature_flag_response: 'control' },
          }),
        );
        if (i < cConv) {
          events.push(
            makeEvent({
              event: goalEvent,
              distinct_id: uid,
              timestamp: goalTs,
              properties: { amount: 49 },
            }),
          );
        }
      }
      for (let i = 0; i < treatmentUsers.length; i++) {
        const uid = treatmentUsers[i];
        assertDefined(uid, `treatmentUsers[${i}]`);
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: expTs,
            properties: { $feature_flag: flagKey, $feature_flag_response: 'treatment' },
          }),
        );
        if (i < tConv) {
          events.push(
            makeEvent({
              event: goalEvent,
              distinct_id: uid,
              timestamp: goalTs,
              properties: { amount: 49 },
            }),
          );
        }
      }

      await ingestInChunks(ctx, proj, events, 'T3-06 experiment events', 150);
      const lastEvent = events[events.length - 1];
      assertDefined(lastEvent, 'lastEvent');
      await waitForEventUuids(ctx, proj, [lastEvent.uuid], { distinct_id: lastEvent.distinct_id });

      const { parsed, res: resultsRes } = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T3-06 getExperimentResults');
          assertNoNaNOrInfinity(res, 'T3-06 getExperimentResults');
          return { parsed: parseExperimentResults(res.json, 'T3-06 results'), res };
        },
        ({ parsed: p }) => {
          const c = p.arms.get('control');
          const t = p.arms.get('treatment');
          return (
            c !== undefined &&
            t !== undefined &&
            c.exposures === nC &&
            c.conversions === cConv &&
            t.exposures === nT &&
            t.conversions === tConv
          );
        },
        {
          signal: ctx.signal,
          description: `experiment results control=(${nC},${cConv}), treatment=(${nT},${tConv})`,
          timeoutMs: 8_000,
          intervalMs: 120,
        },
      );
      assertNoNaNOrInfinity(resultsRes, 'T3-06 final results');

      const ctrl = parsed.arms.get('control');
      const trt = parsed.arms.get('treatment');
      assertDefined(ctrl, 'control arm');
      assertDefined(trt, 'treatment arm');

      const expectedCtrlRate = cConv / nC;
      const expectedTrtRate = tConv / nT;
      const expectedLift = expectedTrtRate - expectedCtrlRate;

      assertEqual(ctrl.exposures, nC, 'control exposures');
      assertEqual(ctrl.conversions, cConv, 'control conversions');
      if (ctrl.conversionRate !== undefined) {
        assertCloseTo(ctrl.conversionRate, expectedCtrlRate, 1e-4, 'control conversion rate');
      }

      assertEqual(trt.exposures, nT, 'treatment exposures');
      assertEqual(trt.conversions, tConv, 'treatment conversions');
      if (trt.conversionRate !== undefined) {
        assertCloseTo(trt.conversionRate, expectedTrtRate, 1e-4, 'treatment conversion rate');
      }
      assertDefined(trt.absLift, 'treatment absLift defined');
      assertCloseTo(trt.absLift, expectedLift, 1e-3, 'treatment absLift');

      assertDefined(trt.pValue, 'treatment pValue defined');
      assertInRange(trt.pValue, 0, 0.049999, 'treatment z-test statistically significant (p < 0.05)');

      assertDefined(trt.ciLow, 'treatment ciLow defined');
      assertDefined(trt.ciHigh, 'treatment ciHigh defined');
      assert(trt.ciLow > 0, `95% CI lower bound must exclude 0, got ${trt.ciLow}`);
      assert(
        trt.ciLow < trt.absLift && trt.absLift < trt.ciHigh,
        `95% CI [${trt.ciLow}, ${trt.ciHigh}] must bracket lift ${trt.absLift}`,
      );

      assertEqual(parsed.srmDetected, false, 'balanced live SHA-1 split must NOT trigger SRM');
      if (parsed.srmPValue !== undefined) {
        assertInRange(parsed.srmPValue, 0.001, 1.0, 'SRM p-value >= 0.001');
      }
      if (trt.probBeatControl !== undefined) {
        assertInRange(trt.probBeatControl, 0.99, 1.0, 'Bayesian P(beat control) > 0.99');
      }
    },
  },
  {
    id: 'T3-07',
    name: 'Experiment exposure/conversion counts match Read-Only SQL CTE over events_v & ratata_json() (FA-06 + FA-01 + FA-10)',
    description:
      'Seeds duplicate exposures, pre-exposure conversions, and unexposed conversions, then proves Read-Only SQL CTE over events_v and direct ratata_json(Zstd BLOB) UDF match HTTP experiment results exactly (30/9 vs 30/21).',
    tier: 3,
    featureArea: 'FA-06',
    featureAreas: ['FA-06', 'FA-01', 'FA-10'],
    projectFeatures: [4, 6, 9, 17],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'experiments', 'sql-console', 'events_v', 'ratata_json'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-07-exp-sql-cte');
      const flagKey = 't3_sql_exp_flag';
      const goalEvent = 't3_sql_converted';

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'T3 SQL Parity Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'treatment', rollout_percentage: 50 },
              ],
            },
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(flagRes, [200, 201], 'T3-07 createFlag');

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T3 SQL Parity Experiment',
          feature_flag_key: flagKey,
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: goalEvent,
          metric_property: null,
          metric: { type: 'conversion', event_name: goalEvent },
          start_date: isoOffsetMs(-3_600_000),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T3-07 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T3-07 createExperiment');

      const baseTs = Date.now() - 60_000;
      const expIso = new Date(baseTs).toISOString();
      const dupExpIso = new Date(baseTs + 500).toISOString();
      const postGoalIso = new Date(baseTs + 2_000).toISOString();
      const preGoalIso = new Date(baseTs - 5_000).toISOString();

      const events: BuiltEvent[] = [];

      // 30 control users: first 5 get duplicate exposures (must dedup to 30); first 9 convert post-exposure
      for (let i = 0; i < 30; i++) {
        const uid = `sql_ctrl_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: expIso,
            properties: { $feature_flag: flagKey, $feature_flag_response: 'control' },
          }),
        );
        if (i < 5) {
          events.push(
            makeEvent({
              event: '$feature_flag_called',
              distinct_id: uid,
              timestamp: dupExpIso,
              properties: { $feature_flag: flagKey, $feature_flag_response: 'control' },
            }),
          );
        }
        if (i < 9) {
          events.push(
            makeEvent({
              event: goalEvent,
              distinct_id: uid,
              timestamp: postGoalIso,
            }),
          );
        }
      }

      // 30 treatment users: first 21 convert post-exposure; users 21 & 22 convert BEFORE exposure (must NOT count!)
      for (let i = 0; i < 30; i++) {
        const uid = `sql_trt_${i}`;
        events.push(
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: expIso,
            properties: { $feature_flag: flagKey, $feature_flag_response: 'treatment' },
          }),
        );
        if (i < 21) {
          events.push(
            makeEvent({
              event: goalEvent,
              distinct_id: uid,
              timestamp: postGoalIso,
            }),
          );
        } else if (i === 21 || i === 22) {
          events.push(
            makeEvent({
              event: goalEvent,
              distinct_id: uid,
              timestamp: preGoalIso,
            }),
          );
        }
      }

      // 4 unexposed users emit goal event (must NOT count!)
      for (let i = 0; i < 4; i++) {
        events.push(
          makeEvent({
            event: goalEvent,
            distinct_id: `sql_unexposed_${i}`,
            timestamp: postGoalIso,
          }),
        );
      }

      await ingestInChunks(ctx, proj, events, 'T3-07 seed', 150);
      const tailEvent = events[events.length - 1];
      assertDefined(tailEvent, 'tailEvent');
      await waitForEventUuids(ctx, proj, [tailEvent.uuid], { distinct_id: tailEvent.distinct_id });

      const httpResults = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T3-07 getExperimentResults');
          return parseExperimentResults(res.json, 'T3-07 http results');
        },
        (p) => {
          const c = p.arms.get('control');
          const t = p.arms.get('treatment');
          return (
            c !== undefined &&
            t !== undefined &&
            c.exposures === 30 &&
            c.conversions === 9 &&
            t.exposures === 30 &&
            t.conversions === 21
          );
        },
        {
          signal: ctx.signal,
          description: 'experiment results control=(30,9) treatment=(30,21)',
          timeoutMs: 8_000,
          intervalMs: 120,
        },
      );

      const httpControl = httpResults.arms.get('control');
      const httpTreatment = httpResults.arms.get('treatment');
      assertDefined(httpControl, 'httpControl');
      assertDefined(httpTreatment, 'httpTreatment');

      const { tsCol } = await detectEventsViewColumns(ctx, proj);
      const cteSql = `
        WITH exposures AS (
          SELECT
            person_id,
            json_extract(props_json, '$."$feature_flag_response"') AS variant,
            MIN(${tsCol}) AS first_exp_ts
          FROM events_v
          WHERE event_name = '$feature_flag_called'
            AND json_extract(props_json, '$."$feature_flag"') = ?
          GROUP BY person_id
        )
        SELECT
          e.variant,
          COUNT(DISTINCT e.person_id) AS exposures,
          COUNT(DISTINCT CASE WHEN EXISTS (
            SELECT 1 FROM events_v c
            WHERE c.person_id = e.person_id
              AND c.event_name = ?
              AND c.${tsCol} >= e.first_exp_ts
          ) THEN e.person_id END) AS conversions
        FROM exposures e
        GROUP BY e.variant
        ORDER BY e.variant ASC
      `;

      const sqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: cteSql, params: [flagKey, goalEvent] },
        proj.adminAuth,
      );
      const sqlParsed = assertSqlQueryResponse(sqlRes, 'T3-07 SQL CTE');
      assertEqual(sqlParsed.truncated, false, 'SQL CTE not truncated');
      assertEqual(sqlParsed.rows.length, 2, 'SQL CTE returns exact 2 arms');

      const sqlByArm = new Map<string, { exposures: number; conversions: number }>();
      for (let i = 0; i < sqlParsed.rows.length; i++) {
        const row = sqlParsed.rows[i];
        const variant = String(getSqlCell(sqlParsed.columns, row, 'variant', `cte[${i}].variant`));
        const exposures = Number(
          getSqlCell(sqlParsed.columns, row, 'exposures', `cte[${i}].exposures`),
        );
        const conversions = Number(
          getSqlCell(sqlParsed.columns, row, 'conversions', `cte[${i}].conversions`),
        );
        sqlByArm.set(variant, { exposures, conversions });
      }

      assertEqual(sqlByArm.get('control')?.exposures, 30, 'SQL control exposures === 30');
      assertEqual(
        sqlByArm.get('control')?.exposures,
        httpControl.exposures,
        'SQL control exposures matches HTTP',
      );
      assertEqual(sqlByArm.get('control')?.conversions, 9, 'SQL control conversions === 9');
      assertEqual(
        sqlByArm.get('control')?.conversions,
        httpControl.conversions,
        'SQL control conversions matches HTTP',
      );

      assertEqual(sqlByArm.get('treatment')?.exposures, 30, 'SQL treatment exposures === 30');
      assertEqual(
        sqlByArm.get('treatment')?.exposures,
        httpTreatment.exposures,
        'SQL treatment exposures matches HTTP',
      );
      assertEqual(sqlByArm.get('treatment')?.conversions, 21, 'SQL treatment conversions === 21');
      assertEqual(
        sqlByArm.get('treatment')?.conversions,
        httpTreatment.conversions,
        'SQL treatment conversions matches HTTP',
      );

      // Direct ratata_json(Zstd BLOB) UDF check
      const sampleJson = JSON.stringify({
        $feature_flag: flagKey,
        $feature_flag_response: 'treatment',
      });
      const zstdHex = Buffer.from(zlib.zstdCompressSync(Buffer.from(sampleJson, 'utf8')))
        .toString('hex')
        .toUpperCase();
      const udfRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `SELECT json_extract(ratata_json(X'${zstdHex}'), '$."$feature_flag_response"') AS arm`,
        },
        proj.adminAuth,
      );
      const udfParsed = assertSqlQueryResponse(udfRes, 'T3-07 ratata_json UDF');
      assertEqual(
        String(getSqlCell(udfParsed.columns, udfParsed.rows[0], 'arm', 'udf.arm')),
        'treatment',
        'ratata_json() UDF must decompress Zstd BLOB to valid JSON',
      );
    },
  },
  {
    id: 'T3-08',
    name: 'External PostgreSQL warehouse sync joined with live B2B product events in Read-Only SQL (FA-07 + FA-03 + FA-10)',
    description:
      'Syncs external postgres:16-alpine customers, orders, and active_mrr_view into wh_biz_*, ingests B2B $groups events, and joins them in Read-Only SQL proving exact activated MRR ($1,697), paid order totals ($949), DSN redaction, and external PG immutability.',
    tier: 3,
    featureArea: 'FA-07',
    featureAreas: ['FA-07', 'FA-03', 'FA-10'],
    projectFeatures: [7, 10, 17],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['tier3', 'cross-feature', 'warehouse', 'postgres', 'groups', 'sql-console', 'join'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for T3-08');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't3-08-pg-sql-join');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'biz',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [
            { table_name: 'customers', sync_mode: 'full' },
            { table_name: 'orders', sync_mode: 'full' },
            { table_name: 'active_mrr_view', sync_mode: 'full' },
          ],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T3-08 createWarehouseSource');
      assertZeroLeakBytes(
        createRes.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'T3-08 createWarehouseSource DSN redaction',
      );
      const sourceId = extractSourceId(createRes.json, 'T3-08 createWarehouseSource');

      const listSrcRes = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listSrcRes, 200, 'T3-08 listWarehouseSources');
      assertZeroLeakBytes(
        listSrcRes.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'T3-08 listWarehouseSources DSN redaction',
      );

      const syncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(syncRes, [200, 202], 'T3-08 triggerWarehouseSync');

      await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T3-08 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return new Set(arr.map((t, idx) => extractTableName(t, `tables[${idx}]`)));
        },
        (names) =>
          names.has('wh_biz_customers') &&
          names.has('wh_biz_orders') &&
          names.has('wh_biz_active_mrr_view'),
        {
          signal: ctx.signal,
          description: 'wh_biz_customers, wh_biz_orders, and wh_biz_active_mrr_view to sync',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );

      const baseMs = Date.now();
      const events: BuiltEvent[] = [
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'user_alice',
          timestamp: isoOffsetMs(-40_000, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'acme',
            $group_set: { segment: 'enterprise' },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'user_eve',
          timestamp: isoOffsetMs(-39_000, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'stark',
            $group_set: { segment: 'enterprise' },
          },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'user_bob',
          timestamp: isoOffsetMs(-38_000, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'globex',
            $group_set: { segment: 'pro' },
          },
        }),
        // acme: 3 ai_workflow_activated
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_alice',
          timestamp: isoOffsetMs(-30_000, baseMs),
          properties: { $groups: { company: 'acme' } },
        }),
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_alice',
          timestamp: isoOffsetMs(-29_000, baseMs),
          properties: { $groups: { company: 'acme' } },
        }),
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_alice',
          timestamp: isoOffsetMs(-28_000, baseMs),
          properties: { $groups: { company: 'acme' } },
        }),
        // stark: 2 ai_workflow_activated
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_eve',
          timestamp: isoOffsetMs(-25_000, baseMs),
          properties: { $groups: { company: 'stark' } },
        }),
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_eve',
          timestamp: isoOffsetMs(-24_000, baseMs),
          properties: { $groups: { company: 'stark' } },
        }),
        // globex: 1 ai_workflow_activated
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_bob',
          timestamp: isoOffsetMs(-20_000, baseMs),
          properties: { $groups: { company: 'globex' } },
        }),
        // initech: passive_login only (0 ai_workflow_activated)
        makeEvent({
          event: 'passive_login',
          distinct_id: 'user_carol',
          timestamp: isoOffsetMs(-18_000, baseMs),
          properties: { $groups: { company: 'initech' } },
        }),
        // umbrella: inactive free org (absent from active_mrr_view)
        makeEvent({
          event: 'ai_workflow_activated',
          distinct_id: 'user_dave',
          timestamp: isoOffsetMs(-15_000, baseMs),
          properties: { $groups: { company: 'umbrella' } },
        }),
      ];

      await ingestInChunks(ctx, proj, events, 'T3-08 product events');
      await waitForEventUuids(
        ctx,
        proj,
        events.map((e) => e.uuid),
      );
      await waitForGroup(ctx, proj, 'company', 'acme');
      await waitForGroup(ctx, proj, 'company', 'stark');
      await waitForGroup(ctx, proj, 'company', 'globex');

      // SQL JOIN 1: MRR by activated feature usage
      const join1Res = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `
            SELECT
              m.company_key,
              c.plan,
              m.mrr_cents,
              COUNT(e.event_name) AS activated_events
            FROM wh_biz_active_mrr_view m
            INNER JOIN wh_biz_customers c ON c.company_key = m.company_key
            LEFT JOIN events_v e
              ON json_extract(e.props_json, '$."$groups".company') = m.company_key
              AND e.event_name = 'ai_workflow_activated'
            GROUP BY m.company_key, c.plan, m.mrr_cents
            ORDER BY m.mrr_cents DESC
          `,
        },
        proj.adminAuth,
      );
      const join1 = assertSqlQueryResponse(join1Res, 'T3-08 SQL JOIN 1');
      assertEqual(join1.rows.length, 4, 'JOIN 1 must return exact 4 active MRR organizations');
      const expectedRows = [
        ['stark', 'enterprise', 99_900, 2],
        ['acme', 'enterprise', 49_900, 3],
        ['globex', 'pro', 19_900, 1],
        ['initech', 'pro', 9_900, 0],
      ] as const;
      for (let i = 0; i < expectedRows.length; i++) {
        const exp = expectedRows[i];
        const row = join1.rows[i];
        assertDefined(exp, `expectedRows[${i}]`);
        assertDefined(row, `join1.rows[${i}]`);
        assertEqual(
          String(getSqlCell(join1.columns, row, 'company_key', `join1[${i}].company_key`)),
          exp[0],
          `join1[${i}].company_key`,
        );
        assertEqual(
          String(getSqlCell(join1.columns, row, 'plan', `join1[${i}].plan`)),
          exp[1],
          `join1[${i}].plan`,
        );
        assertEqual(
          Number(getSqlCell(join1.columns, row, 'mrr_cents', `join1[${i}].mrr_cents`)),
          exp[2],
          `join1[${i}].mrr_cents`,
        );
        assertEqual(
          Number(getSqlCell(join1.columns, row, 'activated_events', `join1[${i}].activated_events`)),
          exp[3],
          `join1[${i}].activated_events`,
        );
      }

      // SQL JOIN 2: Activated vs Unactivated Active MRR summary
      const join2Res = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `
            WITH org_usage AS (
              SELECT
                m.company_key,
                m.mrr_cents,
                COUNT(e.event_name) AS activated_events
              FROM wh_biz_active_mrr_view m
              LEFT JOIN events_v e
                ON json_extract(e.props_json, '$."$groups".company') = m.company_key
                AND e.event_name = 'ai_workflow_activated'
              GROUP BY m.company_key, m.mrr_cents
            )
            SELECT
              SUM(CASE WHEN activated_events > 0 THEN mrr_cents ELSE 0 END) AS activated_mrr,
              SUM(CASE WHEN activated_events = 0 THEN mrr_cents ELSE 0 END) AS unactivated_mrr,
              SUM(mrr_cents) AS total_mrr
            FROM org_usage
          `,
        },
        proj.adminAuth,
      );
      const join2 = assertSqlQueryResponse(join2Res, 'T3-08 SQL JOIN 2');
      assertEqual(
        Number(getSqlCell(join2.columns, join2.rows[0], 'activated_mrr', 'join2.activated_mrr')),
        169_700,
        'activated MRR === 169_700 cents',
      );
      assertEqual(
        Number(
          getSqlCell(join2.columns, join2.rows[0], 'unactivated_mrr', 'join2.unactivated_mrr'),
        ),
        9_900,
        'unactivated MRR === 9_900 cents',
      );
      assertEqual(
        Number(getSqlCell(join2.columns, join2.rows[0], 'total_mrr', 'join2.total_mrr')),
        179_600,
        'total active MRR === 179_600 cents',
      );

      // SQL JOIN 3: Paid order revenue for activated acme account
      const join3Res = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `
            SELECT SUM(o.amount_cents) AS acme_paid_cents
            FROM wh_biz_orders o
            INNER JOIN wh_biz_customers c ON c.id = o.customer_id
            WHERE c.company_key = 'acme'
              AND o.status = 'paid'
          `,
        },
        proj.adminAuth,
      );
      const join3 = assertSqlQueryResponse(join3Res, 'T3-08 SQL JOIN 3');
      assertEqual(
        Number(
          getSqlCell(join3.columns, join3.rows[0], 'acme_paid_cents', 'join3.acme_paid_cents'),
        ),
        94_900,
        'acme paid order revenue === 94_900 cents',
      );

      // Verify zero writes to external PG (TRANSACTION READ ONLY)
      const pgCount = await pg.queryJson<{ readonly cnt: number }>(
        'SELECT count(*)::int AS cnt FROM customers',
        { asReadOnly: true },
      );
      assertEqual(pgCount[0]?.cnt, 5, 'external PostgreSQL customers count untouched');
    },
  },
  {
    id: 'T3-09',
    name: 'External PostgreSQL warehouse sync dynamically exposed to AI agent over MCP Streamable HTTP (FA-07 + FA-11)',
    description:
      'Syncs external PG active_mrr_view and customers into wh_revpg_* and verifies MCP list_tables_and_schema exposes synced tables while hiding secret tables, run_readonly_sql computes exact MRR ($1,796), and warehouse_sources queries are rejected without leaking credentials.',
    tier: 3,
    featureArea: 'FA-07',
    featureAreas: ['FA-07', 'FA-11'],
    projectFeatures: [10, 18],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['tier3', 'cross-feature', 'warehouse', 'postgres', 'mcp', 'mrr'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for T3-09');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't3-09-pg-mcp');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'revpg',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [
            { table_name: 'active_mrr_view', sync_mode: 'full' },
            { table_name: 'customers', sync_mode: 'full' },
          ],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T3-09 createWarehouseSource');
      const sourceId = extractSourceId(createRes.json, 'T3-09 createWarehouseSource');

      const syncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(syncRes, [200, 202], 'T3-09 triggerWarehouseSync');

      await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T3-09 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return new Set(arr.map((t, idx) => extractTableName(t, `tables[${idx}]`)));
        },
        (names) => names.has('wh_revpg_active_mrr_view') && names.has('wh_revpg_customers'),
        {
          signal: ctx.signal,
          description: 'wh_revpg_active_mrr_view and wh_revpg_customers to register',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );

      const mcp = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await mcp.connect();
      const tools = indexTools(await mcp.listTools());

      // 1. list_tables_and_schema exposes synced tables & hides secret tables
      const schemaToolRes = await mcp.callTool(
        'list_tables_and_schema',
        buildMcpToolArgs(tools.get('list_tables_and_schema'), {}, proj.projectId),
      );
      const schemaJson = parseMcpToolJson(schemaToolRes, 'T3-09 list_tables_and_schema');
      const schemaTables = extractSqlSchemaTables(schemaJson, 'T3-09 MCP schema');
      const byName = new Map(schemaTables.map((t) => [t.name.toLowerCase(), t]));

      const mrrTable = byName.get('wh_revpg_active_mrr_view');
      assertDefined(mrrTable, 'MCP schema must expose wh_revpg_active_mrr_view');
      const mrrCols = new Set(mrrTable.columns.map((c) => c.toLowerCase()));
      assert(mrrCols.has('company_key'), 'wh_revpg_active_mrr_view must include company_key');
      assert(mrrCols.has('mrr_cents'), 'wh_revpg_active_mrr_view must include mrr_cents');
      assert(byName.has('wh_revpg_customers'), 'MCP schema must expose wh_revpg_customers');

      for (const secretTable of SQL_SECRET_TABLES) {
        assert(
          !byName.has(secretTable),
          `MCP schema must NEVER expose secret table "${secretTable}"`,
        );
      }

      // 2. run_readonly_sql aggregate active MRR
      const mrrSqlRes = await mcp.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(
          tools.get('run_readonly_sql'),
          {
            sql: 'SELECT COUNT(*) AS active_accounts, SUM(mrr_cents) AS total_mrr_cents FROM wh_revpg_active_mrr_view',
          },
          proj.projectId,
        ),
      );
      const mrrSqlJson = parseMcpToolJson(mrrSqlRes, 'T3-09 MCP MRR total') as Record<
        string,
        unknown
      >;
      assert(Array.isArray(mrrSqlJson['columns']), 'MCP SQL must return columns array');
      assert(Array.isArray(mrrSqlJson['rows']), 'MCP SQL must return rows array');
      assertEqual(mrrSqlJson['truncated'], false, 'MCP MRR query not truncated');
      const cols = mrrSqlJson['columns'] as string[];
      const rows = mrrSqlJson['rows'] as unknown[];
      assertEqual(rows.length, 1, 'MCP MRR query returns 1 row');
      assertEqual(
        Number(getSqlCell(cols, rows[0], 'active_accounts', 'mrr.active_accounts')),
        4,
        'active_accounts === 4',
      );
      assertEqual(
        Number(getSqlCell(cols, rows[0], 'total_mrr_cents', 'mrr.total_mrr_cents')),
        179_600,
        'total_mrr_cents === 179_600 ($1,796.00)',
      );

      // 3. run_readonly_sql plan tier breakdown
      const tierSqlRes = await mcp.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(
          tools.get('run_readonly_sql'),
          {
            sql: 'SELECT plan_tier, COUNT(*) AS cnt, SUM(mrr_cents) AS tier_mrr FROM wh_revpg_active_mrr_view GROUP BY plan_tier ORDER BY tier_mrr DESC',
          },
          proj.projectId,
        ),
      );
      const tierJson = parseMcpToolJson(tierSqlRes, 'T3-09 MCP tier breakdown') as Record<
        string,
        unknown
      >;
      assert(Array.isArray(tierJson['columns']), 'tier breakdown columns');
      assert(Array.isArray(tierJson['rows']), 'tier breakdown rows');
      const tCols = tierJson['columns'] as string[];
      const tRows = tierJson['rows'] as unknown[];
      assertEqual(tRows.length, 2, '2 plan tiers in active_mrr_view');
      assertEqual(
        String(getSqlCell(tCols, tRows[0], 'plan_tier', 'tier[0].plan_tier')),
        'enterprise',
        'tier[0] enterprise',
      );
      assertEqual(Number(getSqlCell(tCols, tRows[0], 'cnt', 'tier[0].cnt')), 2, 'enterprise cnt=2');
      assertEqual(
        Number(getSqlCell(tCols, tRows[0], 'tier_mrr', 'tier[0].tier_mrr')),
        149_800,
        'enterprise MRR=149_800',
      );
      assertEqual(
        String(getSqlCell(tCols, tRows[1], 'plan_tier', 'tier[1].plan_tier')),
        'pro',
        'tier[1] pro',
      );
      assertEqual(Number(getSqlCell(tCols, tRows[1], 'cnt', 'tier[1].cnt')), 2, 'pro cnt=2');
      assertEqual(
        Number(getSqlCell(tCols, tRows[1], 'tier_mrr', 'tier[1].tier_mrr')),
        29_800,
        'pro MRR=29_800',
      );

      // 4. Negative security check: querying warehouse_sources rejected & zero password leak
      await assertMcpToolCallRejected(
        mcp,
        'run_readonly_sql',
        buildMcpToolArgs(
          tools.get('run_readonly_sql'),
          { sql: 'SELECT * FROM warehouse_sources' },
          proj.projectId,
        ),
        'T3-09 secret warehouse_sources probe',
        [pg.readOnlyPassword, pg.adminPassword],
      );
    },
  },
];
