import {
  assert,
  assertDefined,
  assertEqual,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import {
  SQL_SECRET_TABLES,
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractSqlSchemaTables,
  extractString,
  getSqlCell,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

function extractSourceId(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const target =
    root['source'] !== null &&
    typeof root['source'] === 'object' &&
    !Array.isArray(root['source'])
      ? (root['source'] as Record<string, unknown>)
      : root;
  return extractString(target, ['id', 'source_id'], `${context}.id`, { allowNumericId: true });
}

function extractTableName(entry: unknown, context: string): string {
  if (typeof entry === 'string' && entry.trim() !== '') {
    return entry;
  }
  const rec = asRecord(entry, context);
  return extractString(
    rec,
    ['table_name', 'sqlite_table', 'name', 'table'],
    `${context}.table_name`,
  );
}

export const t403WarehouseRevenueJoinTest: E2ETestCase = {
  id: 'T4-03',
  name: 'External PostgreSQL billing sync, product-revenue SQL join & incremental refresh',
  description:
    'Connects Ratata read-only to real postgres:16-alpine (customers, orders, subscriptions, active_mrr_view), joins synced billing tables with live B2B activation events in Read-Only SQL ($1,498 activated vs $298 unactivated MRR), verifies PG immutability & DSN redaction, and tests incremental order refresh.',
  tier: 4,
  featureArea: 'FA-07',
  featureAreas: ['FA-07', 'FA-01', 'FA-03', 'FA-10'],
  projectFeatures: [6, 7, 10, 17],
  requirements: { requiresServer: true, requiresPostgres: true },
  timeoutMs: 60_000,
  tags: [
    'tier4',
    'warehouse',
    'postgres',
    'sql-join',
    'mrr',
    'incremental-sync',
    'redaction',
    'read-only',
  ],
  async run(ctx) {
    assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for T4-03');
    const pg = ctx.pg;
    const proj = await bootstrapProject(ctx, 't4-03-warehouse-join');

    // 1. External PG baseline check (strictly read-only)
    const baseline = await pg.queryJson<{
      readonly customers: number;
      readonly orders: number;
      readonly subscriptions: number;
      readonly active_orgs: number;
      readonly total_mrr: number;
    }>(
      `SELECT
        (SELECT count(*)::int FROM customers) AS customers,
        (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM subscriptions) AS subscriptions,
        (SELECT count(*)::int FROM active_mrr_view) AS active_orgs,
        (SELECT coalesce(sum(mrr_cents), 0)::int FROM active_mrr_view) AS total_mrr`,
      { asReadOnly: true },
    );
    assertEqual(baseline[0]?.customers, 5, 'PG baseline customers=5');
    assertEqual(baseline[0]?.orders, 10, 'PG baseline orders=10');
    assertEqual(baseline[0]?.subscriptions, 6, 'PG baseline subscriptions=6');
    assertEqual(baseline[0]?.active_orgs, 4, 'PG baseline active_mrr_view=4');
    assertEqual(baseline[0]?.total_mrr, 179_600, 'PG baseline total_mrr=179_600');

    // 2. Register encrypted external PG source + zero-leak DSN redaction
    const createRes = await ctx.http.createWarehouseSource(
      proj.projectId,
      {
        name: 'billing',
        dsn: pg.readOnlyDsn,
        schema: 'public',
        sync_interval_minutes: 60,
        tables: [
          { table_name: 'customers', sync_mode: 'full' },
          {
            table_name: 'orders',
            sync_mode: 'incremental',
            cursor_column: 'updated_at',
            primary_key: 'id',
          },
          { table_name: 'subscriptions', sync_mode: 'full' },
          { table_name: 'active_mrr_view', sync_mode: 'full' },
        ],
      },
      proj.adminAuth,
    );
    assertStatus(createRes, [200, 201], 'T4-03 createWarehouseSource');
    const sourceId = extractSourceId(createRes.json, 'T4-03 createWarehouseSource');

    const secretCanaries = [pg.readOnlyPassword, pg.adminPassword];
    assertZeroLeakBytes(createRes.rawBody, secretCanaries, 'T4-03 createWarehouseSource rawBody');

    const listSrcRes = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
    assertStatus(listSrcRes, 200, 'T4-03 listWarehouseSources');
    assertZeroLeakBytes(listSrcRes.rawBody, secretCanaries, 'T4-03 listWarehouseSources rawBody');

    if (!ctx.server.isExternal) {
      const logs = ctx.server.getLogs();
      const combinedLogs = Buffer.from([...logs.stdout, ...logs.stderr].join('\n'), 'utf8');
      assertZeroLeakBytes(combinedLogs, secretCanaries, 'T4-03 server logs DSN redaction');
    }

    // 3. Initial full + incremental sync & schema registration
    const syncRes = await ctx.http.triggerWarehouseSync(
      proj.projectId,
      sourceId,
      proj.adminAuth,
      undefined,
      { timeoutMs: 20_000 },
    );
    assertStatus(syncRes, [200, 202], 'T4-03 initial triggerWarehouseSync');

    const expectedTables = [
      'wh_billing_customers',
      'wh_billing_orders',
      'wh_billing_subscriptions',
      'wh_billing_active_mrr_view',
    ] as const;

    await pollUntil(
      async () => {
        const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
        assertStatus(res, 200, 'T4-03 listWarehouseTables');
        const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
        return new Set(arr.map((t, idx) => extractTableName(t, `tables[${idx}]`)));
      },
      (names) => expectedTables.every((tbl) => names.has(tbl)),
      {
        signal: ctx.signal,
        description: 'all 4 wh_billing_* tables to sync and register',
        timeoutMs: 20_000,
        intervalMs: 150,
      },
    );

    const schemaRes = await ctx.http.getSqlSchema(proj.projectId, proj.adminAuth);
    assertStatus(schemaRes, 200, 'T4-03 GET /sql/schema');
    const schemaTables = extractSqlSchemaTables(schemaRes.json, 'T4-03 SQL schema');
    const schemaNames = new Set(schemaTables.map((t) => t.name.toLowerCase()));
    for (const tbl of expectedTables) {
      assert(schemaNames.has(tbl), `SQL schema must expose synced table "${tbl}"`);
    }
    for (const secretTbl of SQL_SECRET_TABLES) {
      assert(!schemaNames.has(secretTbl), `SQL schema must NOT expose secret table "${secretTbl}"`);
    }

    // 4. Ingest live B2B product activation events joinable via company_key & external_user_id
    const baseMs = Date.now();
    const productEvents = [
      makeEvent({
        event: '$groupidentify',
        distinct_id: 'user_alice',
        timestamp: recentPastIso(50, baseMs),
        properties: { $group_type: 'company', $group_key: 'acme', $group_set: { tier: 'enterprise' } },
      }),
      makeEvent({
        event: '$groupidentify',
        distinct_id: 'user_bob',
        timestamp: recentPastIso(48, baseMs),
        properties: { $group_type: 'company', $group_key: 'globex', $group_set: { tier: 'pro' } },
      }),
      makeEvent({
        event: '$groupidentify',
        distinct_id: 'user_carol',
        timestamp: recentPastIso(46, baseMs),
        properties: { $group_type: 'company', $group_key: 'initech', $group_set: { tier: 'pro' } },
      }),
      makeEvent({
        event: '$groupidentify',
        distinct_id: 'user_eve',
        timestamp: recentPastIso(44, baseMs),
        properties: { $group_type: 'company', $group_key: 'stark', $group_set: { tier: 'enterprise' } },
      }),
      makeEvent({
        event: 'workspace_activated',
        distinct_id: 'user_alice',
        timestamp: recentPastIso(30, baseMs),
        properties: { company_key: 'acme', $groups: { company: 'acme' } },
      }),
      makeEvent({
        event: 'workspace_activated',
        distinct_id: 'user_eve',
        timestamp: recentPastIso(25, baseMs),
        properties: { company_key: 'stark', $groups: { company: 'stark' } },
      }),
      makeEvent({
        event: 'feature_explored',
        distinct_id: 'user_bob',
        timestamp: recentPastIso(20, baseMs),
        properties: { company_key: 'globex', $groups: { company: 'globex' } },
      }),
    ];

    await ingestBatch(ctx, proj, productEvents, { context: 'T4-03 B2B product events' });
    await waitForEventUuids(
      ctx,
      proj,
      productEvents.map((e) => e.uuid),
    );
    await pollUntil(
      async () => {
        const res = await ctx.http.runSqlQuery(
          proj.projectId,
          { sql: 'SELECT COUNT(*) AS cnt FROM events_v' },
          proj.adminAuth,
        );
        const parsed = assertSqlQueryResponse(res, 'T4-03 wait events_v');
        return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'events_v.cnt'));
      },
      (cnt) => cnt === productEvents.length,
      {
        signal: ctx.signal,
        description: 'all 7 T4-03 product events committed to events_v',
        timeoutMs: 6_000,
        intervalMs: 100,
      },
    );

    // 5. Cross-Join Analytics in Read-Only SQL Console
    // Query A: Activated vs Unactivated Active MRR ($1,498 activated / $298 unactivated = $1,796)
    const queryARes = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `
            WITH activated_orgs AS (
              SELECT DISTINCT json_extract(props_json, '$.company_key') AS company_key
              FROM events_v
              WHERE event_name = 'workspace_activated'
            )
            SELECT
              CASE WHEN a.company_key IS NOT NULL THEN 'activated' ELSE 'unactivated' END AS segment,
              COUNT(*) AS org_count,
              SUM(m.mrr_cents) AS total_mrr_cents
            FROM wh_billing_active_mrr_view m
            INNER JOIN wh_billing_customers c ON c.company_key = m.company_key
            LEFT JOIN activated_orgs a ON a.company_key = m.company_key
            GROUP BY segment
            ORDER BY segment ASC
          `,
        },
        proj.adminAuth,
      ),
      'T4-03 Query A Activated vs Unactivated MRR',
    );
    assertEqual(queryARes.rows.length, 2, 'Query A exact 2 segments');
    const segMap = new Map<string, { orgCount: number; mrrCents: number }>();
    for (let i = 0; i < queryARes.rows.length; i++) {
      const row = queryARes.rows[i];
      const seg = String(getSqlCell(queryARes.columns, row, 'segment', `qA[${i}].segment`));
      const orgCount = Number(getSqlCell(queryARes.columns, row, 'org_count', `qA[${i}].org_count`));
      const mrrCents = Number(
        getSqlCell(queryARes.columns, row, 'total_mrr_cents', `qA[${i}].total_mrr_cents`),
      );
      segMap.set(seg, { orgCount, mrrCents });
    }
    assertEqual(
      segMap.get('activated'),
      { orgCount: 2, mrrCents: 149_800 },
      'Activated MRR === 149_800 cents ($1,498.00) across acme + stark',
    );
    assertEqual(
      segMap.get('unactivated'),
      { orgCount: 2, mrrCents: 29_800 },
      'Unactivated MRR === 29_800 cents ($298.00) across globex + initech',
    );

    // Query B: Paid revenue per activated user joining events_v.distinct_id = wh_billing_orders.external_user_id
    const runQueryB = async (label: string): Promise<Map<string, { paidOrders: number; paidCents: number }>> => {
      const res = assertSqlQueryResponse(
        await ctx.http.runSqlQuery(
          proj.projectId,
          {
            sql: `
              WITH activated_users AS (
                SELECT DISTINCT distinct_id
                FROM events_v
                WHERE event_name = 'workspace_activated'
              )
              SELECT
                u.distinct_id,
                COUNT(o.id) AS paid_orders,
                SUM(o.amount_cents) AS paid_cents
              FROM activated_users u
              INNER JOIN wh_billing_orders o
                ON o.external_user_id = u.distinct_id
                AND o.status = 'paid'
              GROUP BY u.distinct_id
              ORDER BY u.distinct_id ASC
            `,
          },
          proj.adminAuth,
        ),
        label,
      );
      const map = new Map<string, { paidOrders: number; paidCents: number }>();
      for (let i = 0; i < res.rows.length; i++) {
        const row = res.rows[i];
        const uid = String(getSqlCell(res.columns, row, 'distinct_id', `${label}[${i}].distinct_id`));
        const paidOrders = Number(
          getSqlCell(res.columns, row, 'paid_orders', `${label}[${i}].paid_orders`),
        );
        const paidCents = Number(
          getSqlCell(res.columns, row, 'paid_cents', `${label}[${i}].paid_cents`),
        );
        map.set(uid, { paidOrders, paidCents });
      }
      return map;
    };

    const queryBPre = await runQueryB('T4-03 Query B pre-refresh');
    assertEqual(
      queryBPre.get('user_alice'),
      { paidOrders: 3, paidCents: 94_900 },
      'user_alice baseline paid revenue === 94_900 cents ($949.00)',
    );
    assertEqual(
      queryBPre.get('user_eve'),
      { paidOrders: 2, paidCents: 124_800 },
      'user_eve baseline paid revenue === 124_800 cents ($1,248.00)',
    );

    // External PG immutability check (TRANSACTION READ ONLY)
    const pgImmut = await pg.queryJson<{
      readonly customers: number;
      readonly orders: number;
      readonly subscriptions: number;
    }>(
      `SELECT
        (SELECT count(*)::int FROM customers) AS customers,
        (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM subscriptions) AS subscriptions`,
      { asReadOnly: true },
    );
    assertEqual(pgImmut[0]?.customers, 5, 'external PG customers unmodified');
    assertEqual(pgImmut[0]?.orders, 10, 'external PG orders unmodified');
    assertEqual(pgImmut[0]?.subscriptions, 6, 'external PG subscriptions unmodified');

    // 6. Incremental Order Refresh + Immediate LIFO Cleanup of Shared PG
    const newOrderId = await pg.insertIncrementalOrder({
      customerExternalId: 'cust_acme',
      externalUserId: 'user_alice',
      amountCents: 55_100,
      status: 'paid',
      updatedAtIso: '2026-12-20T18:00:00Z',
    });
    ctx.addCleanup(async () => {
      await pg.execSql(`DELETE FROM orders WHERE id = ${newOrderId};`);
    });

    const incSyncRes = await ctx.http.triggerWarehouseSync(
      proj.projectId,
      sourceId,
      proj.adminAuth,
      undefined,
      { timeoutMs: 20_000 },
    );
    assertStatus(incSyncRes, [200, 202], 'T4-03 incremental triggerWarehouseSync');

    await pollUntil(
      async () => {
        const res = assertSqlQueryResponse(
          await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: 'SELECT COUNT(*) AS cnt, COUNT(DISTINCT id) AS uniq FROM wh_billing_orders' },
            proj.adminAuth,
          ),
          'T4-03 wait incremental orders',
        );
        return {
          cnt: Number(getSqlCell(res.columns, res.rows[0], 'cnt', 'orders.cnt')),
          uniq: Number(getSqlCell(res.columns, res.rows[0], 'uniq', 'orders.uniq')),
        };
      },
      (s) => s.cnt === 11 && s.uniq === 11,
      {
        signal: ctx.signal,
        description: 'wh_billing_orders incremental refresh to 11 unique rows (0 duplicates)',
        timeoutMs: 15_000,
        intervalMs: 150,
      },
    );

    const queryBPost = await runQueryB('T4-03 Query B post-refresh');
    assertEqual(
      queryBPost.get('user_alice'),
      { paidOrders: 4, paidCents: 150_000 },
      'user_alice updated immediately to 4 paid orders / 150_000 cents ($1,500.00)',
    );
    assertEqual(
      queryBPost.get('user_eve'),
      { paidOrders: 2, paidCents: 124_800 },
      'user_eve unchanged after incremental refresh',
    );

    // Negative Datasette read-only guard check on synced warehouse table
    const delProbe = await ctx.http.runSqlQuery(
      proj.projectId,
      { sql: 'DELETE FROM wh_billing_orders' },
      proj.adminAuth,
    );
    assertStatus(delProbe, [400, 403], 'DELETE on wh_billing_orders must be blocked (400/403)');

    const afterProbe = assertSqlQueryResponse(
      await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT COUNT(*) AS cnt FROM wh_billing_orders' },
        proj.adminAuth,
      ),
      'T4-03 verify wh_billing_orders intact after DELETE probe',
    );
    assertEqual(
      Number(getSqlCell(afterProbe.columns, afterProbe.rows[0], 'cnt', 'orders.after')),
      11,
      'wh_billing_orders row count remains 11 after blocked DELETE',
    );
  },
};
