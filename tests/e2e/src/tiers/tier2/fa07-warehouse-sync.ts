import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  E2EAssertionError,
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import type { HttpResponse } from '../../harness/http-client.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractOptionalString,
  extractString,
  getSqlCell,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
  waitForPerson,
  type BootstrappedProject,
} from '../helpers.js';
import type { E2ETestCase, TestContext } from '../types.js';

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

async function getClosedLocalPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address() as AddressInfo;
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

const FAILURE_STATUS_RE = /^(?:failed|error|errored|rejected)$/i;
const SUCCESS_STATUS_RE = /^(?:ok|success|succeeded|completed|synced)$/i;

async function assertSyncReportedFailure(
  ctx: TestContext,
  proj: BootstrappedProject,
  sourceId: string,
  syncRes: HttpResponse,
  context: string,
): Promise<void> {
  if (syncRes.status >= 400) {
    assertStatus(
      syncRes,
      [400, 409, 422, 500, 502, 503, 504],
      `${context} sync failure status (must not be 401/403/404/405)`,
    );
    return;
  }

  assertStatus(syncRes, [200, 202], `${context} sync status`);
  if (
    syncRes.json !== null &&
    typeof syncRes.json === 'object' &&
    !Array.isArray(syncRes.json)
  ) {
    const body = syncRes.json as Record<string, unknown>;
    const inlineStatus = extractOptionalString(body, ['status', 'state', 'last_status']);
    const inlineErr = extractOptionalString(body, ['error', 'last_error', 'message']);
    if (inlineStatus !== undefined && FAILURE_STATUS_RE.test(inlineStatus)) {
      return;
    }
    if (inlineErr !== undefined && body['ok'] !== true && (inlineStatus === undefined || !SUCCESS_STATUS_RE.test(inlineStatus))) {
      return;
    }
    if (inlineStatus !== undefined && SUCCESS_STATUS_RE.test(inlineStatus) && inlineErr === undefined) {
      throw new E2EAssertionError(
        'SYNC_UNEXPECTEDLY_SUCCEEDED',
        `[${context}] Expected warehouse sync to report failure, got success payload: ${syncRes.text.slice(0, 300)}`,
        { actual: body },
      );
    }
  }

  // Asynchronous sync accepted -> poll listWarehouseSources until source records error/failed
  await pollUntil(
    async () => {
      const listRes = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, `${context} poll listWarehouseSources`);
      const sources = extractArray(
        listRes.json,
        ['sources', 'items', 'data', 'results'],
        `${context} sources`,
      );
      const matched = sources
        .map((s, idx) => asRecord(s, `${context}.sources[${idx}]`))
        .find((s) => extractOptionalString(s, ['id', 'source_id'], true) === sourceId);
      assertDefined(matched, `[${context}] source ${sourceId} missing during failure poll`);
      const st = extractOptionalString(matched, ['last_sync_status', 'status', 'state']);
      const lastErr = extractOptionalString(matched, ['last_error', 'error', 'last_sync_error']);
      if (st !== undefined && SUCCESS_STATUS_RE.test(st) && lastErr === undefined) {
        throw new E2EAssertionError(
          'SYNC_UNEXPECTEDLY_SUCCEEDED',
          `[${context}] Async warehouse sync unexpectedly succeeded: ${JSON.stringify(matched)}`,
          { actual: matched },
        );
      }
      return { st, lastErr };
    },
    ({ st, lastErr }) =>
      (st !== undefined && FAILURE_STATUS_RE.test(st)) ||
      (lastErr !== undefined && lastErr.trim().length > 0),
    {
      signal: ctx.signal,
      description: `${context} async warehouse sync to record failure`,
      timeoutMs: 12_000,
      intervalMs: 150,
    },
  );
}

export const fa07WarehouseSyncTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA07-01',
    name: 'Unreachable PG host & wrong password error handling + zero credential leak',
    description:
      'Probes an unreachable closed loopback port and wrong password against real postgres:16-alpine, asserting clean failure reporting, zero plaintext password leakage in ALL HTTP responses AND server stdout/stderr logs, and continued server liveness.',
    tier: 2,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'security', 'zero-leak', 'error-path'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't2-fa07-01');

      const BOGUS_PW_UNREACHABLE = 'RatataBogusUnreachSecret!99182';
      const BOGUS_PW_WRONG = 'RatataWrongAuthSecret!77421';

      // Case A: Unreachable closed local port
      const closedPort = await getClosedLocalPort();
      const unreachableDsn = `postgres://ghost:${encodeURIComponent(BOGUS_PW_UNREACHABLE)}@127.0.0.1:${closedPort}/nodb?sslmode=disable`;
      const createUnreachRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'unreachable_pg',
          dsn: unreachableDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'customers', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertZeroLeakBytes(
        createUnreachRes.rawBody,
        [BOGUS_PW_UNREACHABLE],
        'T2-FA07-01 unreachable-create',
      );
      if (createUnreachRes.status < 400) {
        assertStatus(createUnreachRes, [200, 201], 'T2-FA07-01 unreachable source create');
        const srcId = extractSourceId(createUnreachRes.json, 'unreachable source');
        const syncRes = await ctx.http.triggerWarehouseSync(
          proj.projectId,
          srcId,
          proj.adminAuth,
          undefined,
          { timeoutMs: 15_000 },
        );
        assertZeroLeakBytes(syncRes.rawBody, [BOGUS_PW_UNREACHABLE], 'T2-FA07-01 unreachable-sync');
        await assertSyncReportedFailure(ctx, proj, srcId, syncRes, 'T2-FA07-01 unreachable');
      } else {
        assertStatus(
          createUnreachRes,
          [400, 422, 502, 503, 504],
          'T2-FA07-01 unreachable source create rejection (must not be 401/403/404/405/500)',
        );
      }

      const listAfterA = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listAfterA, 200, 'listWarehouseSources after unreachable');
      assertZeroLeakBytes(
        listAfterA.rawBody,
        [BOGUS_PW_UNREACHABLE],
        'T2-FA07-01 unreachable-list',
      );

      // Case B: Wrong password against live postgres:16-alpine
      const wrongDsn = `postgres://${encodeURIComponent(pg.readOnlyUser)}:${encodeURIComponent(BOGUS_PW_WRONG)}@127.0.0.1:${pg.port}/${encodeURIComponent(pg.database)}?sslmode=disable`;
      const createWrongRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'wrong_pw_pg',
          dsn: wrongDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'customers', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertZeroLeakBytes(
        createWrongRes.rawBody,
        [BOGUS_PW_WRONG, pg.readOnlyPassword, pg.adminPassword],
        'T2-FA07-01 wrong-pw-create',
      );
      if (createWrongRes.status < 400) {
        assertStatus(createWrongRes, [200, 201], 'T2-FA07-01 wrong-pw source create');
        const srcId = extractSourceId(createWrongRes.json, 'wrong-pw source');
        const syncRes = await ctx.http.triggerWarehouseSync(
          proj.projectId,
          srcId,
          proj.adminAuth,
          undefined,
          { timeoutMs: 15_000 },
        );
        assertZeroLeakBytes(
          syncRes.rawBody,
          [BOGUS_PW_WRONG, pg.readOnlyPassword, pg.adminPassword],
          'T2-FA07-01 wrong-pw-sync',
        );
        await assertSyncReportedFailure(ctx, proj, srcId, syncRes, 'T2-FA07-01 wrong-pw');
      } else {
        assertStatus(
          createWrongRes,
          [400, 422, 502, 503, 504],
          'T2-FA07-01 wrong-pw source create rejection (must not be 401/403/404/405/500)',
        );
      }

      const listAfterB = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listAfterB, 200, 'listWarehouseSources after wrong-pw');
      assertZeroLeakBytes(
        listAfterB.rawBody,
        [BOGUS_PW_UNREACHABLE, BOGUS_PW_WRONG, pg.readOnlyPassword, pg.adminPassword],
        'T2-FA07-01 wrong-pw-list',
      );

      // Server logs & liveness
      const logs = ctx.server.getLogs();
      const combinedLogs = [...logs.stdout, ...logs.stderr].join('\n');
      assertZeroLeakBytes(
        Buffer.from(combinedLogs, 'utf8'),
        [BOGUS_PW_UNREACHABLE, BOGUS_PW_WRONG],
        'T2-FA07-01 server-logs-zero-leak',
      );

      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA07-01 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'server healthy after PG connection failures');
    },
  },
  {
    id: 'T2-FA07-02',
    name: 'Nonexistent external PG table & SQL-injection identifier rejection',
    description:
      'Rejects SQL-injection payloads in table_name, schema, and source name with 400/422, rejects or cleanly fails sync on a nonexistent external PG table, and proves local SQLite persons and external PG customers remain completely intact.',
    tier: 2,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'sqli', 'validation', 'security'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't2-fa07-02');

      // Seed sentinel person to prove local SQLite persons table survives SQLi probes
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: 'sqli_sentinel_person',
            timestamp: recentPastIso(15),
            properties: { $set: { safe: true } },
          }),
        ],
        { context: 'T2-FA07-02 seed sentinel person' },
      );
      await waitForPerson(ctx, proj, 'sqli_sentinel_person');

      // 1-3. SQLi identifier probes -> strictly 400 or 422
      assertStatus(
        await ctx.http.createWarehouseSource(
          proj.projectId,
          {
            name: 'sqli_tbl_src',
            dsn: pg.readOnlyDsn,
            schema: 'public',
            tables: [{ table_name: 'customers; DROP TABLE persons; --', sync_mode: 'full' }],
          },
          proj.adminAuth,
        ),
        [400, 422],
        'malicious table_name rejected',
      );

      assertStatus(
        await ctx.http.createWarehouseSource(
          proj.projectId,
          {
            name: 'sqli_schema_src',
            dsn: pg.readOnlyDsn,
            schema: 'public; DROP TABLE persons; --',
            tables: [{ table_name: 'customers', sync_mode: 'full' }],
          },
          proj.adminAuth,
        ),
        [400, 422],
        'malicious schema rejected',
      );

      assertStatus(
        await ctx.http.createWarehouseSource(
          proj.projectId,
          {
            name: 'evil; DROP TABLE persons; --',
            dsn: pg.readOnlyDsn,
            schema: 'public',
            tables: [{ table_name: 'customers', sync_mode: 'full' }],
          },
          proj.adminAuth,
        ),
        [400, 422],
        'malicious source name rejected',
      );

      // 4. Nonexistent external PG table
      const missingTblCreate = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'missing_tbl_src',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          tables: [{ table_name: 'nonexistent_pg_table_999', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      if (missingTblCreate.status >= 400) {
        assertStatus(missingTblCreate, [400, 404, 422], 'nonexistent PG table create rejected');
      } else {
        assertStatus(missingTblCreate, [200, 201], 'nonexistent PG table create accepted');
        const srcId = extractSourceId(missingTblCreate.json, 'missing_tbl_src');
        const syncRes = await ctx.http.triggerWarehouseSync(
          proj.projectId,
          srcId,
          proj.adminAuth,
          undefined,
          { timeoutMs: 15_000 },
        );
        await assertSyncReportedFailure(ctx, proj, srcId, syncRes, 'T2-FA07-02 nonexistent table');

        const tablesRes = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
        assertStatus(tablesRes, 200, 'listWarehouseTables after failed nonexistent table sync');
        const tables = extractArray(
          tablesRes.json,
          ['tables', 'items', 'data', 'results'],
          'warehouse tables',
        ).map((e, i) => extractTableName(e, `tables[${i}]`));
        assert(
          !tables.some((t) => t.includes('nonexistent_pg_table_999')),
          `nonexistent_pg_table_999 must not appear in synced tables: ${JSON.stringify(tables)}`,
        );
      }

      // 5. Post-probe integrity on server, local SQLite, and external PG
      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA07-02 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'server healthy after SQLi probes');

      const sentinelAfter = await waitForPerson(ctx, proj, 'sqli_sentinel_person');
      assertEqual(sentinelAfter.properties['safe'], true, 'local SQLite persons table intact');

      const pgRows = await pg.queryJson<{ readonly n: number }>(
        'SELECT count(*)::int AS n FROM customers',
      );
      assertEqual(pgRows[0]?.n, 5, 'external PG customers table intact');
    },
  },
  {
    id: 'T2-FA07-03',
    name: 'Read-only external PG enforcement (TRANSACTION READ ONLY)',
    description:
      'Proves ratata-pgsync enforces BEGIN TRANSACTION READ ONLY even when configured with an admin PG DSN by targeting a SECURITY DEFINER side-effecting trap view (0 writes committed), then confirms normal read-only sync preserves exact external PG checksum.',
    tier: 2,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'read-only', 'security'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't2-fa07-03');

      // Snapshot baseline customers checksum
      const baselineDigest = await pg.queryJson<{ readonly cnt: number; readonly digest: string }>(
        "SELECT count(*)::int AS cnt, md5(string_agg(id::text || ':' || email || ':' || plan, '|' ORDER BY id)) AS digest FROM customers",
      );
      assertEqual(baselineDigest[0]?.cnt, 5, 'baseline PG customers count === 5');

      // Direct read-only role DDL check
      const roDdl = await pg.execSqlAsReadOnly('CREATE TABLE ro_direct_probe(id int);', {
        throwOnError: false,
      });
      assert(roDdl.exitCode !== 0, 'PG read-only user must not be permitted to execute DDL');

      // Side-effecting SECURITY DEFINER trap view (blocked strictly by TRANSACTION READ ONLY)
      const suffix = randomBytes(4).toString('hex');
      const auditTbl = `t2_ro_audit_${suffix}`;
      const writeFn = `t2_ro_write_fn_${suffix}`;
      const trapView = `t2_ro_trap_view_${suffix}`;

      ctx.addCleanup(async () => {
        await pg.execSql(
          `DROP VIEW IF EXISTS ${trapView} CASCADE; DROP FUNCTION IF EXISTS ${writeFn}() CASCADE; DROP TABLE IF EXISTS ${auditTbl} CASCADE;`,
          { throwOnError: false },
        );
      });

      await pg.execSql(`
        CREATE TABLE ${auditTbl} (id SERIAL PRIMARY KEY, marker TEXT NOT NULL);
        CREATE FUNCTION ${writeFn}() RETURNS INT LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          INSERT INTO ${auditTbl}(marker) VALUES ('illegal_write');
          RETURN 1;
        END;
        $$;
        CREATE VIEW ${trapView} AS SELECT ${writeFn}() AS val;
      `);
      await pg.refreshReadOnlyGrants();

      // Configure source with ADMIN pg.dsn targeting trapView -> TRANSACTION READ ONLY MUST block INSERT!
      const trapCreateRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'trap_ro_pg',
          dsn: pg.dsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: trapView, sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      if (trapCreateRes.status < 400) {
        assertStatus(trapCreateRes, [200, 201], 'T2-FA07-03 trap_ro_pg source create');
        const trapSrcId = extractSourceId(trapCreateRes.json, 'trap_ro_pg');
        const trapSyncRes = await ctx.http.triggerWarehouseSync(
          proj.projectId,
          trapSrcId,
          proj.adminAuth,
          undefined,
          { timeoutMs: 15_000 },
        );
        await assertSyncReportedFailure(ctx, proj, trapSrcId, trapSyncRes, 'T2-FA07-03 trap view');
      } else {
        assertStatus(
          trapCreateRes,
          [400, 422, 502, 503, 504],
          'T2-FA07-03 trap_ro_pg source create rejection (must not be 401/403/404/405/500)',
        );
      }

      const auditRows = await pg.queryJson<{ readonly n: number }>(
        `SELECT count(*)::int AS n FROM ${auditTbl}`,
      );
      assertEqual(
        auditRows[0]?.n,
        0,
        'TRANSACTION READ ONLY must prevent any writes inside SECURITY DEFINER trap view',
      );

      // Normal read-only sync parity
      const cleanCreateRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'ro_clean',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: 'customers', sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(cleanCreateRes, [200, 201], 'create ro_clean source');
      const cleanSrcId = extractSourceId(cleanCreateRes.json, 'ro_clean');
      const cleanSyncRes = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        cleanSrcId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 15_000 },
      );
      assertStatus(cleanSyncRes, [200, 202], 'trigger ro_clean sync');

      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: 'SELECT COUNT(*) AS cnt FROM wh_ro_clean_customers' },
            proj.adminAuth,
          );
          if (res.status !== 200) return -1;
          const parsed = assertSqlQueryResponse(res, 'wh_ro_clean_customers count');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'cnt'));
        },
        (cnt) => cnt === 5,
        { signal: ctx.signal, description: 'wh_ro_clean_customers synced 5 rows', timeoutMs: 12_000, intervalMs: 150 },
      );

      // Verify external PG customers checksum is 100% identical
      const postDigest = await pg.queryJson<{ readonly cnt: number; readonly digest: string }>(
        "SELECT count(*)::int AS cnt, md5(string_agg(id::text || ':' || email || ':' || plan, '|' ORDER BY id)) AS digest FROM customers",
      );
      assertEqual(postDigest[0]?.cnt, baselineDigest[0]?.cnt, 'PG customers count unchanged');
      assertEqual(postDigest[0]?.digest, baselineDigest[0]?.digest, 'PG customers MD5 unchanged');
    },
  },
  {
    id: 'T2-FA07-04',
    name: 'Empty PG table & tricky PG data types (NULL, JSONB, TIMESTAMPTZ, NUMERIC, Unicode text)',
    description:
      'Creates a temporary PG table, syncs it while empty (0 rows), then inserts a Unicode/NUMERIC/JSONB/TIMESTAMPTZ/BOOLEAN row plus an all-NULL row, re-syncs, and asserts exact SQLite value and SQL NULL fidelity via SQL Console.',
    tier: 2,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true, requiresPostgres: true },
    timeoutMs: 30_000,
    tags: ['warehouse', 'postgres', 'empty-table', 'types', 'null', 'unicode'],
    async run(ctx) {
      assertDefined(ctx.pg, 'PostgreSQL Docker container must be provisioned for FA-07');
      const pg = ctx.pg;
      const proj = await bootstrapProject(ctx, 't2-fa07-04');

      const tbl = `t2_edge_${randomBytes(4).toString('hex')}`;
      ctx.addCleanup(async () => {
        await pg.execSql(`DROP TABLE IF EXISTS ${tbl} CASCADE;`, { throwOnError: false });
      });

      await pg.execSql(`
        CREATE TABLE ${tbl} (
          id SERIAL PRIMARY KEY,
          label TEXT NOT NULL,
          notes TEXT,
          amount NUMERIC(14, 4),
          payload JSONB,
          created_at TIMESTAMPTZ,
          is_flag BOOLEAN
        );
      `);
      await pg.refreshReadOnlyGrants();

      const expectedSqliteTable = `wh_edgewh_${tbl}`;

      // Phase 1: Sync empty table
      const createRes = await ctx.http.createWarehouseSource(
        proj.projectId,
        {
          name: 'edgewh',
          dsn: pg.readOnlyDsn,
          schema: 'public',
          sync_interval_minutes: 60,
          tables: [{ table_name: tbl, sync_mode: 'full' }],
        },
        proj.adminAuth,
      );
      assertStatus(createRes, [200, 201], 'create edgewh source');
      const srcId = extractSourceId(createRes.json, 'edgewh');

      const sync1Res = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        srcId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 15_000 },
      );
      assertStatus(sync1Res, [200, 202], 'trigger empty table sync');

      await pollUntil(
        async () => {
          const listRes = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
          assertStatus(listRes, 200, 'listWarehouseTables');
          return extractArray(listRes.json, ['tables', 'items', 'data', 'results'], 'tables').map(
            (e, i) => extractTableName(e, `tables[${i}]`),
          );
        },
        (names) => names.includes(expectedSqliteTable),
        {
          signal: ctx.signal,
          description: `${expectedSqliteTable} to appear after empty sync`,
          timeoutMs: 12_000,
          intervalMs: 150,
        },
      );

      const emptyCountRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: `SELECT COUNT(*) AS cnt FROM ${expectedSqliteTable}` },
        proj.adminAuth,
      );
      const emptyCountParsed = assertSqlQueryResponse(emptyCountRes, 'empty table count');
      assertEqual(
        Number(getSqlCell(emptyCountParsed.columns, emptyCountParsed.rows[0], 'cnt', 'empty cnt')),
        0,
        'empty synced table has 0 rows',
      );

      // Phase 2: Insert Unicode/tricky-types row + all-NULL row & re-sync
      await pg.execSql(`
        INSERT INTO ${tbl} (label, notes, amount, payload, created_at, is_flag) VALUES
          ('unicode_row', '日本語 🚀 café "quotes"', 12345.6789, '{"nested":{"ok":true},"tags":["α","β"]}'::jsonb, '2026-12-15T14:30:45Z'::timestamptz, TRUE),
          ('null_row', NULL, NULL, NULL, NULL, NULL);
      `);

      const sync2Res = await ctx.http.triggerWarehouseSync(
        proj.projectId,
        srcId,
        proj.adminAuth,
        undefined,
        { timeoutMs: 15_000 },
      );
      assertStatus(sync2Res, [200, 202], 'trigger populated re-sync');

      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: `SELECT COUNT(*) AS cnt FROM ${expectedSqliteTable}` },
            proj.adminAuth,
          );
          if (res.status !== 200) return -1;
          const parsed = assertSqlQueryResponse(res, 'populated count');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'populated cnt'));
        },
        (cnt) => cnt === 2,
        {
          signal: ctx.signal,
          description: `${expectedSqliteTable} to reflect 2 rows after re-sync`,
          timeoutMs: 12_000,
          intervalMs: 150,
        },
      );

      const dataRes = await ctx.http.runSqlQuery(
        proj.projectId,
        {
          sql: `SELECT label, notes, amount, payload, created_at, is_flag FROM ${expectedSqliteTable} ORDER BY id ASC`,
        },
        proj.adminAuth,
      );
      const dataParsed = assertSqlQueryResponse(dataRes, 'tricky types select');
      assertEqual(dataParsed.rows.length, 2, '2 synced rows returned');

      // Row 0: unicode_row
      const r0 = dataParsed.rows[0];
      assertEqual(getSqlCell(dataParsed.columns, r0, 'label', 'r0.label'), 'unicode_row');
      assertEqual(
        getSqlCell(dataParsed.columns, r0, 'notes', 'r0.notes'),
        '日本語 🚀 café "quotes"',
        'Unicode & quotes preserved verbatim',
      );
      assertCloseTo(
        Number(getSqlCell(dataParsed.columns, r0, 'amount', 'r0.amount')),
        12345.6789,
        1e-4,
        'NUMERIC(14,4) preserved',
      );
      const rawPayload = getSqlCell(dataParsed.columns, r0, 'payload', 'r0.payload');
      const parsedPayload =
        typeof rawPayload === 'string' ? (JSON.parse(rawPayload) as unknown) : rawPayload;
      assertEqual(
        parsedPayload,
        { nested: { ok: true }, tags: ['α', 'β'] },
        'JSONB nested Unicode object preserved',
      );

      const createdAtVal = getSqlCell(dataParsed.columns, r0, 'created_at', 'r0.created_at');
      const expectedTsMs = Date.parse('2026-12-15T14:30:45Z');
      if (typeof createdAtVal === 'string') {
        assert(
          createdAtVal.includes('2026-12-15'),
          `TIMESTAMPTZ string must represent 2026-12-15, got "${createdAtVal}"`,
        );
      } else if (typeof createdAtVal === 'number') {
        const asMs = createdAtVal < 1e11 ? createdAtVal * 1_000 : createdAtVal;
        assertCloseTo(asMs, expectedTsMs, 1_000, 'TIMESTAMPTZ numeric timestamp');
      } else {
        throw new E2EAssertionError(
          'INVALID_TIMESTAMPTZ',
          `Unexpected TIMESTAMPTZ value: ${String(createdAtVal)}`,
        );
      }

      const isFlagVal = getSqlCell(dataParsed.columns, r0, 'is_flag', 'r0.is_flag');
      assert(
        isFlagVal === true || isFlagVal === 1,
        `BOOLEAN TRUE must sync as true or 1, got ${String(isFlagVal)}`,
      );

      // Row 1: null_row -> strictly SQL NULL (never 'null' or 0)
      const r1 = dataParsed.rows[1];
      assertEqual(getSqlCell(dataParsed.columns, r1, 'label', 'r1.label'), 'null_row');
      assertEqual(getSqlCell(dataParsed.columns, r1, 'notes', 'r1.notes'), null, 'notes NULL');
      assertEqual(getSqlCell(dataParsed.columns, r1, 'amount', 'r1.amount'), null, 'amount NULL');
      assertEqual(getSqlCell(dataParsed.columns, r1, 'payload', 'r1.payload'), null, 'payload NULL');
      assertEqual(
        getSqlCell(dataParsed.columns, r1, 'created_at', 'r1.created_at'),
        null,
        'created_at NULL',
      );
      assertEqual(getSqlCell(dataParsed.columns, r1, 'is_flag', 'r1.is_flag'), null, 'is_flag NULL');
    },
  },
  {
    id: 'T2-FA07-05',
    name: 'Warehouse CRUD negative & invalid DSN scheme cases',
    description:
      'Verifies 404 on nonexistent warehouse source sync/DELETE/PATCH, 400 on non-PostgreSQL DSN schemes (sqlite://, http://, file://, empty) and empty tables array, and confirms 0 invalid sources persisted.',
    tier: 2,
    featureArea: 'FA-07',
    projectFeatures: [10],
    requirements: { requiresServer: true },
    tags: ['warehouse', 'crud', 'dsn-validation', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa07-05');

      // 1-3. Nonexistent source -> 404
      assertStatus(
        await ctx.http.triggerWarehouseSync(proj.projectId, 'nonexistent_src_999', proj.adminAuth),
        404,
        'POST sync nonexistent source -> 404',
      );
      assertStatus(
        await ctx.http.deleteWarehouseSource(proj.projectId, 'nonexistent_src_999', proj.adminAuth),
        404,
        'DELETE nonexistent source -> 404',
      );
      assertStatus(
        await ctx.http.updateWarehouseSource(
          proj.projectId,
          'nonexistent_src_999',
          { enabled: false },
          proj.adminAuth,
        ),
        404,
        'PATCH nonexistent source -> 404',
      );

      // 4. Invalid DSN schemes -> 400/422
      const invalidDsns = [
        'sqlite:///etc/passwd',
        'http://example.com/db',
        'file:///etc/shadow',
        '',
      ] as const;

      for (const badDsn of invalidDsns) {
        const res = await ctx.http.createWarehouseSource(
          proj.projectId,
          {
            name: 'bad_scheme_src',
            dsn: badDsn,
            schema: 'public',
            tables: [{ table_name: 'customers', sync_mode: 'full' }],
          },
          proj.adminAuth,
        );
        assertStatus(res, [400, 422], `invalid DSN scheme ${JSON.stringify(badDsn)} rejected`);
      }

      // 5. Valid scheme DSN with empty tables: [] -> 400/422
      assertStatus(
        await ctx.http.createWarehouseSource(
          proj.projectId,
          {
            name: 'empty_tables_src',
            dsn: 'postgres://user:pass@127.0.0.1:5432/appdb?sslmode=disable',
            schema: 'public',
            tables: [],
          },
          proj.adminAuth,
        ),
        [400, 422],
        'empty tables array rejected -> 400/422',
      );

      // 6. Verify 0 sources persisted
      const listRes = await ctx.http.listWarehouseSources(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'listWarehouseSources');
      const sources = extractArray(listRes.json, ['sources', 'items', 'data', 'results'], 'sources');
      assertEqual(sources.length, 0, 'zero invalid warehouse sources persisted');
    },
  },
];
