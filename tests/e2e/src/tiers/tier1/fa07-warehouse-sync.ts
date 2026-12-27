import {
  assert,
  assertDefined,
  assertEqual,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractOptionalBoolean,
  extractOptionalNumber,
  extractOptionalString,
  extractString,
  getSqlCell,
  pollUntil,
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
  return extractString(rec, ['table_name', 'sqlite_table', 'name', 'table'], `${context}.table_name`);
}

export const fa07WarehouseSyncTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA07-01',
    name: 'Configure & list external PostgreSQL source with encrypted/redacted DSN',
    description:
      'Registers an external PostgreSQL warehouse source using a read-only DSN and asserts that neither the create nor list responses leak the plaintext PostgreSQL password.',
    tier: 1,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    tags: ['warehouse', 'postgres', 'encryption', 'redaction'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't1-fa07-01');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'billing_pg',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'customers', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA07-01 createWarehouseSource');
      const sourceId = extractSourceId(createRes.json, 'T1-FA07-01 createWarehouseSource');

      assertZeroLeakBytes(
        createRes.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'warehouse-source-create',
      );

      const listRes = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T1-FA07-01 listWarehouseSources');
      assertZeroLeakBytes(
        listRes.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'warehouse-source-list',
      );

      const sources = extractArray(listRes.json, ['sources', 'items', 'data', 'results'], 'sources');
      const matched = sources
        .map((s, idx) => asRecord(s, `sources[${idx}]`))
        .find((s) => extractOptionalString(s, ['id', 'source_id'], true) === sourceId);
      assertDefined(matched, `Expected sourceId="${sourceId}" in warehouse sources list`);
      assertEqual(
        extractString(matched, ['name'], 'source.name'),
        'billing_pg',
        'warehouse source name',
      );
    },
  },
  {
    id: 'T1-FA07-02',
    name: 'Trigger full sync of customers table into wh_<source>_customers & table registration',
    description:
      'Configures a full sync of external PostgreSQL public.customers, triggers sync, waits for wh_crm_customers registration, and verifies exact row count (5) and customer columns via SQL Console.',
    tier: 1,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'full-sync'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't1-fa07-02');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'crm',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'customers', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA07-02 create source');
      const sourceId = extractSourceId(createRes.json, 'T1-FA07-02 create source');

      const syncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(syncRes, [200, 202], 'T1-FA07-02 trigger sync');

      const tableEntry = await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA07-02 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return arr.find(
            (t, idx) => extractTableName(t, `tables[${idx}]`) === 'wh_crm_customers',
          );
        },
        (found) => found !== undefined,
        {
          signal: ctx.signal,
          description: 'wh_crm_customers to appear in warehouse/tables',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );
      assertDefined(tableEntry, 'wh_crm_customers table entry');
      if (tableEntry !== null && typeof tableEntry === 'object' && !Array.isArray(tableEntry)) {
        const rowCount = extractOptionalNumber(tableEntry as Record<string, unknown>, [
          'row_count',
          'rows',
        ]);
        if (rowCount !== undefined) {
          assertEqual(rowCount, 5, 'wh_crm_customers reported row_count');
        }
      }

      const countRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT COUNT(*) AS cnt, COUNT(DISTINCT external_id) AS uniq FROM wh_crm_customers' },
        proj.adminAuth,
      );
      const countSql = assertSqlQueryResponse(countRes, 'T1-FA07-02 count query');
      assertEqual(countSql.rows.length, 1, 'count query returns 1 row');
      assertEqual(Number(getSqlCell(countSql.columns, countSql.rows[0], 'cnt', 'cnt')), 5, 'cnt=5');
      assertEqual(Number(getSqlCell(countSql.columns, countSql.rows[0], 'uniq', 'uniq')), 5, 'uniq=5');

      const acmeRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: "SELECT company_key, plan, country FROM wh_crm_customers WHERE external_id = 'cust_acme'",
        },
        proj.adminAuth,
      );
      const acmeSql = assertSqlQueryResponse(acmeRes, 'T1-FA07-02 acme query');
      assertEqual(acmeSql.rows.length, 1, 'cust_acme row count');
      assertEqual(
        getSqlCell(acmeSql.columns, acmeSql.rows[0], 'company_key', 'acme.company_key'),
        'acme',
        'acme company_key',
      );
      assertEqual(
        getSqlCell(acmeSql.columns, acmeSql.rows[0], 'plan', 'acme.plan'),
        'enterprise',
        'acme plan',
      );
      assertEqual(
        getSqlCell(acmeSql.columns, acmeSql.rows[0], 'country', 'acme.country'),
        'US',
        'acme country',
      );
    },
  },
  {
    id: 'T1-FA07-03',
    name: 'Sync PostgreSQL view (active_mrr_view) & verify exact row count (4) and aggregated MRR (179600)',
    description:
      'Syncs the external PostgreSQL active_mrr_view into wh_mrrsrc_active_mrr_view, verifies exact row count (4) and total MRR (179600), and confirms exact parity against external PG.',
    tier: 1,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'view', 'mrr'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't1-fa07-03');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'mrrsrc',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'active_mrr_view', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA07-03 create source');
      const sourceId = extractSourceId(createRes.json, 'T1-FA07-03 create source');

      const syncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(syncRes, [200, 202], 'T1-FA07-03 trigger sync');

      await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA07-03 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return arr.some(
            (t, idx) => extractTableName(t, `tables[${idx}]`) === 'wh_mrrsrc_active_mrr_view',
          );
        },
        (present) => present,
        {
          signal: ctx.signal,
          description: 'wh_mrrsrc_active_mrr_view registration',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const sqlRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'SELECT COUNT(*) AS row_count, SUM(mrr_cents) AS total_mrr FROM wh_mrrsrc_active_mrr_view',
        },
        proj.adminAuth,
      );
      const parsedSql = assertSqlQueryResponse(sqlRes, 'T1-FA07-03 mrr SQL query');
      assertEqual(parsedSql.rows.length, 1, 'mrr query returns 1 row');
      assertEqual(
        Number(getSqlCell(parsedSql.columns, parsedSql.rows[0], 'row_count', 'row_count')),
        4,
        'synced active_mrr_view row_count',
      );
      assertEqual(
        Number(getSqlCell(parsedSql.columns, parsedSql.rows[0], 'total_mrr', 'total_mrr')),
        179_600,
        'synced active_mrr_view total_mrr',
      );

      // Direct parity cross-check on external read-only PostgreSQL
      const pgRows = await pg.queryJson<{ readonly n: number; readonly total_mrr: number }>(
        'SELECT count(*)::int AS n, sum(mrr_cents)::int AS total_mrr FROM active_mrr_view',
        { asReadOnly: true },
      );
      assertEqual(pgRows, [{ n: 4, total_mrr: 179_600 }], 'external PG read-only parity check');
    },
  },
  {
    id: 'T1-FA07-04',
    name: 'Incremental cursor sync (updated_at / id) appends new orders without duplicates',
    description:
      'Runs an initial incremental sync on orders, inserts one new order in live PostgreSQL (with LIFO cleanup registered immediately), re-syncs, and verifies exactly +1 row with zero duplicates.',
    tier: 1,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'incremental-sync', 'cursor'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't1-fa07-04');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'sales',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [
            {
              table_name: 'orders',
              sync_mode: 'incremental',
              cursor_column: 'updated_at',
              primary_key: 'id',
            },
          ],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA07-04 create source');
      const sourceId = extractSourceId(createRes.json, 'T1-FA07-04 create source');

      const sync1 = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(sync1, [200, 202], 'T1-FA07-04 initial sync');

      await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA07-04 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return arr.some((t, idx) => extractTableName(t, `tables[${idx}]`) === 'wh_sales_orders');
        },
        (present) => present,
        {
          signal: ctx.signal,
          description: 'wh_sales_orders initial sync table',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const beforeRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'SELECT COUNT(*) AS total_rows, COUNT(DISTINCT id) AS distinct_ids FROM wh_sales_orders',
        },
        proj.adminAuth,
      );
      const beforeSql = assertSqlQueryResponse(beforeRes, 'T1-FA07-04 initial count');
      const beforeRows = Number(
        getSqlCell(beforeSql.columns, beforeSql.rows[0], 'total_rows', 'before.total_rows'),
      );
      const beforeDistinct = Number(
        getSqlCell(beforeSql.columns, beforeSql.rows[0], 'distinct_ids', 'before.distinct_ids'),
      );
      assert(beforeRows >= 10, `Expected >= 10 initial seeded orders, got ${beforeRows}`);
      assertEqual(beforeRows, beforeDistinct, 'zero duplicates on initial sync');

      // Insert incremental order and IMMEDIATELY register cleanup so sharedPg stays pristine
      const newOrderId = await pg.insertIncrementalOrder({
        customerExternalId: 'cust_acme',
        externalUserId: 'user_alice',
        amountCents: 77_700,
        status: 'paid',
        updatedAtIso: '2026-12-20T12:00:00Z',
      });
      ctx.addCleanup(async () => {
        await pg.execSql(`DELETE FROM orders WHERE id = ${newOrderId};`);
      });

      const sync2 = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(sync2, [200, 202], 'T1-FA07-04 incremental sync');

      const afterCounts = await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            {
              sql: 'SELECT COUNT(*) AS total_rows, COUNT(DISTINCT id) AS distinct_ids FROM wh_sales_orders',
            },
            proj.adminAuth,
          );
          const parsed = assertSqlQueryResponse(res, 'T1-FA07-04 post-sync count');
          return {
            totalRows: Number(getSqlCell(parsed.columns, parsed.rows[0], 'total_rows', 'total')),
            distinctIds: Number(
              getSqlCell(parsed.columns, parsed.rows[0], 'distinct_ids', 'distinct_ids'),
            ),
          };
        },
        (c) => c.totalRows === beforeRows + 1,
        {
          signal: ctx.signal,
          description: `wh_sales_orders count to increment from ${beforeRows} to ${beforeRows + 1}`,
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      assertEqual(afterCounts.totalRows, beforeRows + 1, 'incremental sync appended exactly 1 row');
      assertEqual(
        afterCounts.distinctIds,
        afterCounts.totalRows,
        'incremental sync produced zero duplicate primary keys',
      );

      const newRowRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: 'SELECT id, external_user_id, amount_cents, status FROM wh_sales_orders WHERE id = ?',
          params: [newOrderId],
        },
        proj.adminAuth,
      );
      const newRowSql = assertSqlQueryResponse(newRowRes, 'T1-FA07-04 lookup inserted order');
      assertEqual(newRowSql.rows.length, 1, 'inserted order row present');
      assertEqual(
        getSqlCell(newRowSql.columns, newRowSql.rows[0], 'external_user_id', 'external_user_id'),
        'user_alice',
        'external_user_id',
      );
      assertEqual(
        Number(getSqlCell(newRowSql.columns, newRowSql.rows[0], 'amount_cents', 'amount_cents')),
        77_700,
        'amount_cents',
      );
      assertEqual(
        getSqlCell(newRowSql.columns, newRowSql.rows[0], 'status', 'status'),
        'paid',
        'status',
      );
    },
  },
  {
    id: 'T1-FA07-05',
    name: 'Update & delete external PostgreSQL source cleanly',
    description:
      'Creates and syncs a PostgreSQL source, updates its sync interval and enabled state via PATCH without leaking credentials, deletes it, and verifies 404 on subsequent sync.',
    tier: 1,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'crud', 'delete'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't1-fa07-05');

      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'ephemeral_wh',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'subscriptions', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'T1-FA07-05 create source');
      const sourceId = extractSourceId(createRes.json, 'T1-FA07-05 create source');

      const syncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 20_000 },
      );
      assertStatus(syncRes, [200, 202], 'T1-FA07-05 initial sync');

      await pollUntil(
        async () => {
          const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T1-FA07-05 listWarehouseTables');
          const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
          return arr.some(
            (t, idx) => extractTableName(t, `tables[${idx}]`) === 'wh_ephemeral_wh_subscriptions',
          );
        },
        (present) => present,
        {
          signal: ctx.signal,
          description: 'wh_ephemeral_wh_subscriptions table registration',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const patchRes = await ctx.http.updateWarehouseSource(
        proj.projectId,
        sourceId,
        { sync_interval_minutes: 120, enabled: false },
        proj.adminAuth,
      );
      assertStatus(patchRes, 200, 'T1-FA07-05 PATCH source');
      assertZeroLeakBytes(
        patchRes.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'warehouse-source-patch',
      );

      const listAfterPatch = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listAfterPatch, 200, 'T1-FA07-05 list after patch');
      assertZeroLeakBytes(
        listAfterPatch.rawBody,
        [pg.readOnlyPassword, pg.adminPassword],
        'warehouse-source-list-after-patch',
      );
      const patchedArr = extractArray(
        listAfterPatch.json,
        ['sources', 'items', 'data', 'results'],
        'patched sources',
      );
      const patched = patchedArr
        .map((s, idx) => asRecord(s, `patched[${idx}]`))
        .find((s) => extractOptionalString(s, ['id', 'source_id'], true) === sourceId);
      assertDefined(patched, 'patched warehouse source present');

      const interval = extractOptionalNumber(patched, ['sync_interval_minutes']);
      const enabled = extractOptionalBoolean(patched, ['enabled']);
      assert(
        interval === 120 || enabled === false,
        `Expected PATCH update to persist sync_interval_minutes=120 or enabled=false, got ${JSON.stringify(patched)}`,
      );
      if (interval !== undefined) {
        assertEqual(interval, 120, 'sync_interval_minutes updated to 120');
      }
      if (enabled !== undefined) {
        assertEqual(enabled, false, 'enabled updated to false');
      }

      const delRes = await ctx.http.deleteWarehouseSource(proj.projectId, sourceId, proj.adminAuth);
      assertStatus(delRes, [200, 204], 'T1-FA07-05 DELETE source');

      const listAfterDel = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listAfterDel, 200, 'T1-FA07-05 list after delete');
      const remaining = extractArray(
        listAfterDel.json,
        ['sources', 'items', 'data', 'results'],
        'remaining sources',
      );
      assert(
        !remaining.some(
          (s) => extractOptionalString(asRecord(s, 'source'), ['id', 'source_id'], true) === sourceId,
        ),
        'deleted warehouse source must be absent from list',
      );

      const syncDeletedRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        sourceId,
        proj.adminAuth,
      );
      assertStatus(syncDeletedRes, 404, 'sync on deleted warehouse source must return 404');
    },
  },
];
