import * as zlib from 'node:zlib';
import {
  assert,
  assertContentType,
  assertDefined,
  assertEqual,
  assertInRange,
  assertLatencyUnder,
  assertStatus,
} from '../../harness/assertions.js';
import {
  SQL_SECRET_TABLES,
  assertSqlQueryResponse,
  bootstrapProject,
  extractSqlSchemaTables,
  getSqlCell,
  ingestBatch,
  makeEvent,
  pollUntil,
  uniqueId,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const fa10SqlConsoleTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA10-01',
    name: 'SQL Console schema introspection exposes analytics tables/views and excludes secret tables',
    description:
      'Calls GET /api/admin/projects/:pid/sql/schema and verifies events_v, persons, and groups are exposed with valid columns while all 4 secret credential tables are strictly omitted.',
    tier: 1,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'schema', 'security', 'smoke'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa10-01');
      const res = await ctx.http.getSqlSchema(proj.projectId, proj.adminAuth);
      assertStatus(res, 200, 'T1-FA10-01 getSqlSchema');
      assertContentType(res, 'application/json', 'T1-FA10-01 getSqlSchema');
      assertLatencyUnder(res.durationMs, 2_000, 'T1-FA10-01 schema introspection latency');

      const tables = extractSqlSchemaTables(res.json, 'T1-FA10-01 sql/schema');
      assert(tables.length >= 3, `Expected >= 3 analytics tables/views, got ${tables.length}`);

      const byLowerName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
      for (const required of ['events_v', 'persons', 'groups'] as const) {
        const table = byLowerName.get(required);
        assertDefined(table, `SQL schema must expose "${required}"`);
        assert(
          table.columns.length >= 1,
          `Table "${required}" must expose >= 1 column`,
        );
      }

      const eventsView = byLowerName.get('events_v');
      assertDefined(eventsView, 'events_v view');
      const eventColsLower = new Set(eventsView.columns.map((c) => c.toLowerCase()));
      assert(
        eventColsLower.has('event_name'),
        `events_v must expose column "event_name", got [${eventsView.columns.join(', ')}]`,
      );
      assert(
        eventColsLower.has('props_json'),
        `events_v must expose column "props_json", got [${eventsView.columns.join(', ')}]`,
      );

      for (const table of tables) {
        assert(
          table.columns.length >= 1,
          `Every exposed table/view ("${table.name}") must list >= 1 column`,
        );
      }

      for (const secretTable of SQL_SECRET_TABLES) {
        assert(
          !byLowerName.has(secretTable),
          `SQL schema MUST NOT expose secret table "${secretTable}"`,
        );
      }
    },
  },
  {
    id: 'T1-FA10-02',
    name: 'Basic SELECT query returns columns, rows, truncated=false, and elapsed_ms for captured events',
    description:
      'Seeds 3 events (sql_signup x1, sql_purchase x2) and executes a grouped SELECT on events_v verifying exact columns, rows, truncated=false, and elapsed_ms bounds.',
    tier: 1,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'select', 'events_v', 'smoke'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa10-02');
      const userId = uniqueId('sql_usr');

      const { ack } = await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({ event: 'sql_signup', distinct_id: userId }),
          makeEvent({ event: 'sql_purchase', distinct_id: userId, properties: { amount: 25 } }),
          makeEvent({ event: 'sql_purchase', distinct_id: userId, properties: { amount: 75 } }),
        ],
        { context: 'T1-FA10-02 seed' },
      );
      assertEqual(ack.accepted, 3, '3 events accepted');

      const sql =
        "SELECT event_name, COUNT(*) AS cnt FROM events_v WHERE event_name IN ('sql_purchase', 'sql_signup') GROUP BY event_name ORDER BY event_name ASC";

      const result = await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(proj.projectId, { sql }, proj.adminAuth);
          assertContentType(res, 'application/json', 'T1-FA10-02 sql/query');
          return assertSqlQueryResponse(res, 'T1-FA10-02 sql/query');
        },
        (q) =>
          q.rows.length === 2 &&
          Number(getSqlCell(q.columns, q.rows[0], 'cnt', 'row0.cnt')) === 2 &&
          Number(getSqlCell(q.columns, q.rows[1], 'cnt', 'row1.cnt')) === 1,
        {
          signal: ctx.signal,
          description: 'SQL Console to see sql_purchase(2) and sql_signup(1) in events_v',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      assertEqual(
        result.columns.map((c) => c.toLowerCase()),
        ['event_name', 'cnt'],
        'exact column names',
      );
      assertEqual(result.rows.length, 2, 'exact row count');
      assertEqual(getSqlCell(result.columns, result.rows[0], 'event_name', 'r0'), 'sql_purchase', 'row 0 event');
      assertEqual(Number(getSqlCell(result.columns, result.rows[0], 'cnt', 'r0')), 2, 'row 0 cnt');
      assertEqual(getSqlCell(result.columns, result.rows[1], 'event_name', 'r1'), 'sql_signup', 'row 1 event');
      assertEqual(Number(getSqlCell(result.columns, result.rows[1], 'cnt', 'r1')), 1, 'row 1 cnt');
      assertEqual(result.truncated, false, 'truncated=false');
      assertInRange(result.elapsed_ms, 0, 2_999, 'elapsed_ms < 3000ms timeout');
    },
  },
  {
    id: 'T1-FA10-03',
    name: 'events_v view and ratata_json(props_zstd) UDF transparently read Zstd-compressed event properties',
    description:
      'Seeds nested JSON properties on plan_upgraded events, queries them via events_v json_extract(props_json, ...), and directly invokes the ratata_json() UDF on a Zstd-compressed JSON BLOB.',
    tier: 1,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'events_v', 'ratata_json', 'zstd'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa10-03');
      const userId = uniqueId('zstd_usr');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: 'plan_upgraded',
            distinct_id: userId,
            properties: { plan: 'pro', seats: 12, nested: { region: 'eu-central' } },
          }),
          makeEvent({
            event: 'plan_upgraded',
            distinct_id: userId,
            properties: { plan: 'enterprise', seats: 100, nested: { region: 'us-east' } },
          }),
          makeEvent({
            event: 'plan_upgraded',
            distinct_id: userId,
            properties: { plan: 'free', seats: 1, nested: { region: 'ap-south' } },
          }),
        ],
        { context: 'T1-FA10-03 seed' },
      );

      const viewSql =
        "SELECT event_name, json_extract(props_json, '$.plan') AS plan, CAST(json_extract(props_json, '$.seats') AS INTEGER) AS seats, json_extract(props_json, '$.nested.region') AS region FROM events_v WHERE event_name = 'plan_upgraded' AND json_extract(props_json, '$.plan') IN ('pro', 'enterprise') ORDER BY seats ASC";

      const viewResult = await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(proj.projectId, { sql: viewSql }, proj.adminAuth);
          return assertSqlQueryResponse(res, 'T1-FA10-03 events_v json_extract');
        },
        (q) => q.rows.length === 2,
        {
          signal: ctx.signal,
          description: 'events_v to return 2 filtered plan_upgraded rows',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      assertEqual(viewResult.truncated, false, 'view query truncated=false');
      assertEqual(getSqlCell(viewResult.columns, viewResult.rows[0], 'plan', 'r0'), 'pro', 'row0 plan');
      assertEqual(Number(getSqlCell(viewResult.columns, viewResult.rows[0], 'seats', 'r0')), 12, 'row0 seats');
      assertEqual(getSqlCell(viewResult.columns, viewResult.rows[0], 'region', 'r0'), 'eu-central', 'row0 region');

      assertEqual(getSqlCell(viewResult.columns, viewResult.rows[1], 'plan', 'r1'), 'enterprise', 'row1 plan');
      assertEqual(Number(getSqlCell(viewResult.columns, viewResult.rows[1], 'seats', 'r1')), 100, 'row1 seats');
      assertEqual(getSqlCell(viewResult.columns, viewResult.rows[1], 'region', 'r1'), 'us-east', 'row1 region');

      // Direct ratata_json(Zstd BLOB) UDF invocation without coupling to internal attached DB names
      const zstdHex = zlib.zstdCompressSync(Buffer.from('{"plan":"zstd_udf_ok"}', 'utf8')).toString('hex');
      const udfRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: `SELECT json_extract(ratata_json(X'${zstdHex}'), '$.plan') AS direct_plan` },
        proj.adminAuth,
      );
      const udfParsed = assertSqlQueryResponse(udfRes, 'T1-FA10-03 ratata_json UDF');
      assertEqual(udfParsed.rows.length, 1, 'ratata_json UDF returns 1 row');
      assertEqual(
        getSqlCell(udfParsed.columns, udfParsed.rows[0], 'direct_plan', 'udf.direct_plan'),
        'zstd_udf_ok',
        'ratata_json() decompressed Zstd JSON BLOB accurately',
      );
    },
  },
  {
    id: 'T1-FA10-04',
    name: 'Parameterized WITH CTE and EXPLAIN QUERY PLAN SELECT execute safely in read-only mode',
    description:
      'Executes a parameterized WITH CTE aggregating revenue on checkout_completed events and verifies EXPLAIN QUERY PLAN SELECT succeeds in read-only mode.',
    tier: 1,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'cte', 'params', 'explain'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa10-04');
      const userId = uniqueId('cte_usr');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({ event: 'checkout_completed', distinct_id: userId, properties: { tier: 'pro', revenue: 100 } }),
          makeEvent({ event: 'checkout_completed', distinct_id: userId, properties: { tier: 'pro', revenue: 250 } }),
          makeEvent({ event: 'checkout_completed', distinct_id: userId, properties: { tier: 'starter', revenue: 20 } }),
          makeEvent({ event: 'checkout_completed', distinct_id: userId, properties: { tier: 'pro', revenue: 50 } }),
        ],
        { context: 'T1-FA10-04 seed' },
      );

      const cteSql =
        "WITH filtered AS (SELECT json_extract(props_json, '$.tier') AS tier, CAST(json_extract(props_json, '$.revenue') AS INTEGER) AS revenue FROM events_v WHERE event_name = ?) SELECT tier, COUNT(*) AS order_cnt, SUM(revenue) AS total_rev FROM filtered WHERE tier = ? AND revenue >= ? GROUP BY tier";

      const cteRes = await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: cteSql, params: ['checkout_completed', 'pro', 100] },
            proj.adminAuth,
          );
          return assertSqlQueryResponse(res, 'T1-FA10-04 parameterized CTE');
        },
        (q) =>
          q.rows.length === 1 &&
          Number(getSqlCell(q.columns, q.rows[0], 'order_cnt', 'order_cnt')) === 2,
        {
          signal: ctx.signal,
          description: 'parameterized CTE to aggregate 2 pro orders >= 100',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      assertEqual(cteRes.truncated, false, 'CTE truncated=false');
      assertEqual(getSqlCell(cteRes.columns, cteRes.rows[0], 'tier', 'tier'), 'pro', 'CTE tier');
      assertEqual(Number(getSqlCell(cteRes.columns, cteRes.rows[0], 'order_cnt', 'cnt')), 2, 'CTE order_cnt=2');
      assertEqual(Number(getSqlCell(cteRes.columns, cteRes.rows[0], 'total_rev', 'rev')), 350, 'CTE total_rev=350');

      const explainRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'EXPLAIN QUERY PLAN SELECT event_name FROM events_v WHERE event_name = ?',
          params: ['checkout_completed'],
        },
        proj.adminAuth,
      );
      const explainParsed = assertSqlQueryResponse(explainRes, 'T1-FA10-04 EXPLAIN QUERY PLAN');
      assert(explainParsed.columns.length >= 1, 'EXPLAIN QUERY PLAN must return >= 1 column');
      assert(explainParsed.rows.length >= 1, 'EXPLAIN QUERY PLAN must return >= 1 row');

      const hasPlanString = explainParsed.rows.some((row) => {
        const vals = Array.isArray(row)
          ? row
          : row !== null && typeof row === 'object'
            ? Object.values(row as Record<string, unknown>)
            : [];
        return vals.some((v) => typeof v === 'string' && v.trim().length > 0);
      });
      assert(hasPlanString, 'EXPLAIN QUERY PLAN must include at least one non-empty query-plan string cell');
    },
  },
  {
    id: 'T1-FA10-05',
    name: 'Row truncation limit enforcement caps returned rows and sets truncated=true',
    description:
      'Seeds 12 ordered trunc_item events and queries them with limit=5 (asserting 5 rows [1..5] and truncated=true) and limit=20 (asserting 12 rows and truncated=false).',
    tier: 1,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'truncation', 'limit'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa10-05');
      const userId = uniqueId('trunc_usr');

      const events = Array.from({ length: 12 }, (_, i) =>
        makeEvent({
          event: 'trunc_item',
          distinct_id: userId,
          properties: { idx: i + 1 },
        }),
      );
      const { ack } = await ingestBatch(ctx, proj, events, { context: 'T1-FA10-05 seed 12 events' });
      assertEqual(ack.accepted, 12, '12 trunc_item events accepted');

      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS total FROM events_v WHERE event_name = 'trunc_item'" },
            proj.adminAuth,
          );
          const q = assertSqlQueryResponse(res, 'T1-FA10-05 count poll');
          return Number(getSqlCell(q.columns, q.rows[0], 'total', 'total'));
        },
        (total) => total === 12,
        {
          signal: ctx.signal,
          description: 'all 12 trunc_item events to commit to events_v',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const orderedSql =
        "SELECT CAST(json_extract(props_json, '$.idx') AS INTEGER) AS idx FROM events_v WHERE event_name = 'trunc_item' ORDER BY idx ASC";

      const limitedRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: orderedSql, limit: 5 },
        proj.adminAuth,
      );
      const limited = assertSqlQueryResponse(limitedRes, 'T1-FA10-05 limit=5');
      assertEqual(limited.rows.length, 5, 'limit=5 must cap rows at 5');
      assertEqual(limited.truncated, true, 'limit=5 with 12 rows must set truncated=true');
      const limitedIdx = limited.rows.map((r, i) =>
        Number(getSqlCell(limited.columns, r, 'idx', `limited[${i}]`)),
      );
      assertEqual(limitedIdx, [1, 2, 3, 4, 5], 'limit=5 returned first 5 ordered rows');

      const fullRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: orderedSql, limit: 20 },
        proj.adminAuth,
      );
      const full = assertSqlQueryResponse(fullRes, 'T1-FA10-05 limit=20');
      assertEqual(full.rows.length, 12, 'limit=20 must return all 12 rows');
      assertEqual(full.truncated, false, 'limit=20 with 12 rows must set truncated=false');
    },
  },
];
