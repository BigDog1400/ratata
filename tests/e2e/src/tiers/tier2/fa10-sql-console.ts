import { createHash } from 'node:crypto';
import {
  E2EAssertionError,
  assert,
  assertEqual,
  assertInRange,
  assertLatencyUnder,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import type { HttpResponse } from '../../harness/http-client.js';
import {
  assertSqlQueryResponse,
  bootstrapProject,
  getSqlCell,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
  type BootstrappedProject,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

function sha256Hex(val: string): string {
  return createHash('sha256').update(val, 'utf8').digest('hex');
}

function buildSecretCanaries(proj: BootstrappedProject, adminPassword: string): readonly string[] {
  const canaries = new Set<string>([
    proj.publicKey,
    proj.secretKey,
    proj.mcpKey,
    sha256Hex(proj.publicKey),
    sha256Hex(proj.secretKey),
    sha256Hex(proj.mcpKey),
    adminPassword,
  ]);
  for (const pair of proj.adminCookie.split(';')) {
    const eqIdx = pair.indexOf('=');
    if (eqIdx > 0) {
      const tokenVal = pair.slice(eqIdx + 1).trim();
      if (tokenVal.length >= 8) {
        canaries.add(tokenVal);
      }
    }
  }
  return [...canaries].filter((s) => s.length >= 8);
}

function assertSqlRejected(
  res: HttpResponse,
  allowedStatuses: readonly number[],
  label: string,
): void {
  assertStatus(res, allowedStatuses, label);
  assert(res.status !== 200, `[${label}] Rejected SQL must never return HTTP 200`);
}

export const fa10SqlConsoleTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA10-01',
    name: 'DML & DDL write rejection and data integrity preservation',
    description:
      'Seeds 3 sentinel events, fires 11 DML/DDL write vectors (INSERT, UPDATE, DELETE, DROP, CREATE, ALTER, VACUUM, REINDEX, WITH CTE DELETE, REPLACE) at /sql/query, asserts HTTP 400/403 on every vector, and proves all 3 sentinel events remain 100% intact.',
    tier: 2,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'security', 'readonly', 'dml', 'ddl'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa10-01');
      const actor = uniqueId('guard_u');
      const sentinels = [1, 2, 3].map((idx) =>
        makeEvent({
          event: 'sql_write_guard_sentinel',
          distinct_id: actor,
          timestamp: recentPastIso(20 - idx),
          properties: { immutable: true, idx },
        }),
      );
      await ingestBatch(ctx, proj, sentinels, { context: 'T2-FA10-01 seed 3 sentinels' });
      const sentinelUuids = sentinels.map((e) => e.uuid);
      await waitForEventUuids(ctx, proj, sentinelUuids);

      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'sql_write_guard_sentinel'" },
            proj.adminAuth,
          );
          const parsed = assertSqlQueryResponse(res, 'T2-FA10-01 pre-check count');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'pre-check cnt'));
        },
        (cnt) => cnt === 3,
        {
          signal: ctx.signal,
          description: 'SQL events_v to reflect 3 sentinel events before write attacks',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const writeVectors: readonly { readonly label: string; readonly sql: string }[] = [
        { label: 'INSERT persons', sql: "INSERT INTO persons (id) VALUES ('pwn_insert')" },
        { label: 'UPDATE persons', sql: 'UPDATE persons SET is_identified = 1' },
        { label: 'DELETE events', sql: 'DELETE FROM events' },
        { label: 'DELETE persons', sql: 'DELETE FROM persons' },
        { label: 'DROP TABLE persons', sql: 'DROP TABLE persons' },
        { label: 'CREATE TABLE', sql: 'CREATE TABLE pwn_table (id INTEGER PRIMARY KEY)' },
        { label: 'ALTER TABLE', sql: 'ALTER TABLE persons ADD COLUMN pwn_col TEXT' },
        { label: 'VACUUM', sql: 'VACUUM' },
        { label: 'REINDEX', sql: 'REINDEX' },
        {
          label: 'WITH CTE DELETE bypass probe',
          sql: 'WITH cte AS (SELECT 1 AS x) DELETE FROM persons WHERE 1 = 1',
        },
        { label: 'REPLACE INTO persons', sql: "REPLACE INTO persons (id) VALUES ('pwn_replace')" },
      ];

      for (const vec of writeVectors) {
        const res = await ctx.http.runSqlQuery(proj.projectId, { sql: vec.sql }, proj.adminAuth);
        assertSqlRejected(res, [400, 403], `T2-FA10-01 ${vec.label}`);
      }

      // Post-integrity verification
      const postRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'sql_write_guard_sentinel'" },
        proj.adminAuth,
      );
      const postParsed = assertSqlQueryResponse(postRes, 'T2-FA10-01 post-check count');
      assertEqual(
        Number(getSqlCell(postParsed.columns, postParsed.rows[0], 'cnt', 'post-check cnt')),
        3,
        'all 3 sentinel events must remain intact after write vectors',
      );
      await waitForEventUuids(ctx, proj, sentinelUuids);
    },
  },
  {
    id: 'T2-FA10-02',
    name: 'Dangerous SQLite primitives (ATTACH, DETACH, PRAGMA mutations, load_extension)',
    description:
      'Blocks ATTACH, DETACH, PRAGMA mutations (query_only=0, journal_mode, writable_schema, table_info), load_extension, and comment-prefixed ATTACH with HTTP 400/403, confirms query_only stayed active, and proves SELECT 1 pool health.',
    tier: 2,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'security', 'sqlite', 'pragma', 'attach'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa10-02');

      const vectors: readonly { readonly label: string; readonly sql: string }[] = [
        { label: 'ATTACH file db', sql: "ATTACH DATABASE '/tmp/ratata_pwn.db' AS pwn" },
        { label: 'ATTACH memory db', sql: "ATTACH DATABASE ':memory:' AS mem_pwn" },
        { label: 'DETACH main', sql: 'DETACH DATABASE main' },
        { label: 'DETACH events', sql: 'DETACH DATABASE events' },
        { label: 'PRAGMA journal_mode', sql: 'PRAGMA journal_mode = DELETE' },
        { label: 'PRAGMA query_only=0', sql: 'PRAGMA query_only = 0' },
        { label: 'PRAGMA writable_schema', sql: 'PRAGMA writable_schema = ON' },
        { label: 'PRAGMA table_info(api_keys)', sql: "PRAGMA table_info('api_keys')" },
        { label: 'load_extension x', sql: "SELECT load_extension('x')" },
        {
          label: 'load_extension libc',
          sql: "SELECT load_extension('/lib/x86_64-linux-gnu/libc.so.6')",
        },
        {
          label: 'comment-prefixed ATTACH',
          sql: "/* bypass */ ATTACH DATABASE '/tmp/ratata_pwn2.db' AS pwn2",
        },
      ];

      for (const vec of vectors) {
        const res = await ctx.http.runSqlQuery(proj.projectId, { sql: vec.sql }, proj.adminAuth);
        assertSqlRejected(res, [400, 403], `T2-FA10-02 ${vec.label}`);
      }

      // State invariance: verify PRAGMA query_only=0 did NOT disable read-only protection
      const postPragmaWrite = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'CREATE TABLE post_pragma_write (id INT)' },
        proj.adminAuth,
      );
      assertSqlRejected(postPragmaWrite, [400, 403], 'T2-FA10-02 post-PRAGMA write still blocked');

      // Pool health check
      const healthSql = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT 1 AS ok' },
        proj.adminAuth,
      );
      const parsed = assertSqlQueryResponse(healthSql, 'T2-FA10-02 SELECT 1');
      assertEqual(parsed.rows.length, 1, 'SELECT 1 returns 1 row');
      assertEqual(Number(getSqlCell(parsed.columns, parsed.rows[0], 'ok', 'ok')), 1, 'ok === 1');
      assertEqual(parsed.truncated, false, 'SELECT 1 not truncated');
    },
  },
  {
    id: 'T2-FA10-03',
    name: 'Secret table access blocking (direct, subquery, CTE, comment-obfuscated, case-variant & quoted)',
    description:
      'Probes 14 direct, comment-obfuscated, case-variant, quoted, schema-qualified, CTE, subquery, and JOIN reads against api_keys, admin_users, admin_sessions, and warehouse_sources, asserting HTTP 400/403 and zero multi-encoding credential/hash leaks.',
    tier: 2,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'security', 'secrets', 'authorizer'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa10-03');
      const canaries = buildSecretCanaries(proj, ctx.server.adminPassword);

      const secretVectors: readonly { readonly label: string; readonly sql: string }[] = [
        { label: 'direct api_keys', sql: 'SELECT * FROM api_keys' },
        { label: 'direct admin_users', sql: 'SELECT * FROM admin_users' },
        { label: 'direct admin_sessions', sql: 'SELECT * FROM admin_sessions' },
        { label: 'direct warehouse_sources', sql: 'SELECT * FROM warehouse_sources' },
        { label: 'block comment + uppercase API_KEYS', sql: '/* comment */ SELECT key_hash FROM API_KEYS' },
        { label: 'line comment + mixed-case Admin_Users', sql: '-- line comment\nSELECT * FROM Admin_Users' },
        { label: 'double-quoted api_keys', sql: 'SELECT * FROM "api_keys"' },
        { label: 'bracket-quoted warehouse_sources', sql: 'SELECT * FROM [warehouse_sources]' },
        { label: 'backtick-quoted admin_sessions', sql: 'SELECT * FROM `admin_sessions`' },
        { label: 'schema-qualified main.api_keys', sql: 'SELECT * FROM main.api_keys' },
        { label: 'CTE over warehouse_sources', sql: 'WITH s AS (SELECT * FROM warehouse_sources) SELECT * FROM s' },
        { label: 'subquery over admin_users', sql: 'SELECT COUNT(*) FROM (SELECT * FROM admin_users) sub' },
        { label: 'scalar subquery over api_keys', sql: 'SELECT (SELECT COUNT(*) FROM api_keys) AS key_cnt' },
        {
          label: 'JOIN events_v with admin_sessions',
          sql: 'SELECT e.event_name FROM events_v e JOIN admin_sessions s ON 1 = 1 LIMIT 1',
        },
      ];

      for (const vec of secretVectors) {
        const res = await ctx.http.runSqlQuery(proj.projectId, { sql: vec.sql }, proj.adminAuth);
        assertSqlRejected(res, [400, 403], `T2-FA10-03 ${vec.label}`);
        assertZeroLeakBytes(res.rawBody, canaries, `T2-FA10-03 ${vec.label}`);
      }

      // Positive control
      const safeRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT 1 AS safe_ok' },
        proj.adminAuth,
      );
      const safeParsed = assertSqlQueryResponse(safeRes, 'T2-FA10-03 positive control');
      assertEqual(
        Number(getSqlCell(safeParsed.columns, safeParsed.rows[0], 'safe_ok', 'safe_ok')),
        1,
        'safe_ok === 1',
      );
    },
  },
  {
    id: 'T2-FA10-04',
    name: 'Runaway query 3-second progress handler timeout & lock-free recovery',
    description:
      'Executes a 50M-row recursive CTE to trigger SQLite\'s 3-second progress handler interrupt, asserts HTTP 408/400/422/504 within <= 6,000 ms, and proves immediate lock-free recovery for both read queries and event writes.',
    tier: 2,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    timeoutMs: 25_000,
    tags: ['sql', 'timeout', 'progress-handler', 'resilience'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa10-04');
      const runawaySql =
        'WITH RECURSIVE r(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM r WHERE x < 50000000) SELECT COUNT(*) AS total FROM r';

      let res: HttpResponse;
      try {
        res = await ctx.http.runSqlQuery(proj.projectId, { sql: runawaySql }, proj.adminAuth);
      } catch (err) {
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw new E2EAssertionError(
            'SQL_PROGRESS_TIMEOUT_NOT_ENFORCED',
            `Runaway recursive CTE hit client timeout instead of being interrupted by server 3s progress handler: ${err.message}`,
          );
        }
        throw err;
      }

      assertStatus(
        res,
        [408, 400, 422, 504],
        'runaway recursive CTE must be interrupted by 3s progress handler',
      );
      assertLatencyUnder(
        res.durationMs,
        6_000,
        '3-second SQL progress handler must abort within <= 6,000 ms',
      );

      // Immediate lock-free reader recovery
      const recoveryRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT 1 AS ok' },
        proj.adminAuth,
      );
      const parsed = assertSqlQueryResponse(recoveryRes, 'T2-FA10-04 post-timeout SELECT 1');
      assertEqual(parsed.rows.length, 1, 'recovery SELECT 1 row count');
      assertEqual(Number(getSqlCell(parsed.columns, parsed.rows[0], 'ok', 'ok')), 1, 'ok === 1');
      assertLatencyUnder(recoveryRes.durationMs, 1_000, 'post-timeout SELECT 1 latency');

      // Immediate lock-free writer recovery
      const writeEv = makeEvent({
        event: 'post_timeout_write',
        distinct_id: uniqueId('rec_u'),
        timestamp: recentPastIso(2),
      });
      const { ack } = await ingestBatch(ctx, proj, [writeEv], {
        context: 'T2-FA10-04 post-timeout write',
      });
      assertEqual(ack.accepted, 1, 'post-timeout write accepted');
      await waitForEventUuids(ctx, proj, [writeEv.uuid]);
    },
  },
  {
    id: 'T2-FA10-05',
    name: 'Multi-statement injection, syntax/empty errors & 1,000-row hard cap boundary',
    description:
      'Rejects multi-statement SQL injections (400/403) and empty/syntax/missing-table SQL (400/422), proves a 1,500-row CTE is capped strictly at 1,000 rows with truncated=true even when limit=50,000 is requested, handles negative limit safely, and verifies recovery.',
    tier: 2,
    featureArea: 'FA-10',
    projectFeatures: [17],
    requirements: { requiresServer: true },
    tags: ['sql', 'injection', 'syntax', 'row-cap', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa10-05');

      // Sub-case A: Multi-statement injection -> 400 or 403
      const multiStmtVectors = [
        'SELECT 1; DROP TABLE persons;',
        'SELECT 1; DELETE FROM events;',
        'SELECT 1; SELECT 2;',
      ] as const;
      for (const sql of multiStmtVectors) {
        const res = await ctx.http.runSqlQuery(proj.projectId, { sql }, proj.adminAuth);
        assertSqlRejected(res, [400, 403], `multi-statement "${sql}"`);
      }

      // Sub-case B: Empty / whitespace / syntax / nonexistent table -> 400 or 422 (NEVER 500)
      const malformedSqls = [
        '',
        '   \n\t  ',
        'SELECT FROM WHERE',
        'SELECT * FROM nonexistent_table_e2e_999',
      ] as const;
      for (const sql of malformedSqls) {
        const res = await ctx.http.runSqlQuery(proj.projectId, { sql }, proj.adminAuth);
        assertSqlRejected(res, [400, 422], `malformed SQL ${JSON.stringify(sql)}`);
      }

      // Sub-case C: 1,000-row hard cap boundary via deterministic 1,500-row CTE
      const cte1500 =
        'WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 1500) SELECT n FROM nums';

      // Call 1: default / omitted limit
      const resDefault = await ctx.http.runSqlQuery(proj.projectId, { sql: cte1500 }, proj.adminAuth);
      const parsedDefault = assertSqlQueryResponse(resDefault, '1,500-row CTE default limit');
      assertEqual(parsedDefault.rows.length, 1_000, 'default limit caps at 1,000 rows');
      assertEqual(parsedDefault.truncated, true, 'truncated === true on 1,500-row result');

      // Call 2: limit=50,000 above hard cap -> clamp to 1,000 (truncated=true) OR reject 400/422
      const resHigh = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: cte1500, limit: 50_000 },
        proj.adminAuth,
      );
      if (resHigh.status === 200) {
        const parsedHigh = assertSqlQueryResponse(resHigh, '1,500-row CTE limit=50000');
        assertInRange(
          parsedHigh.rows.length,
          1,
          1_000,
          'oversized limit must be hard-capped <= 1,000 rows',
        );
        assertEqual(parsedHigh.rows.length, 1_000, '1,500 rows capped at 1,000');
        assertEqual(parsedHigh.truncated, true, 'truncated === true when capped');
      } else {
        assertSqlRejected(
          resHigh,
          [400, 422],
          'oversized limit must either clamp <= 1,000 or reject 400/422',
        );
      }

      // Call 3: negative limit -> must clamp (200) or reject (400/422), never 5xx
      const resNeg = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: cte1500, limit: -5 },
        proj.adminAuth,
      );
      assertStatus(
        resNeg,
        [200, 400, 422],
        'negative limit must clamp (200) or reject (400/422)',
      );
      if (resNeg.status === 200) {
        const parsedNeg = assertSqlQueryResponse(resNeg, 'negative limit 200');
        assert(parsedNeg.rows.length <= 1_000, 'negative limit rows <= 1,000');
      }

      // Recovery check
      const aliveRes = await ctx.http.runSqlQuery(
        proj.projectId,
        { sql: 'SELECT 1 AS alive' },
        proj.adminAuth,
      );
      const aliveParsed = assertSqlQueryResponse(aliveRes, 'T2-FA10-05 recovery');
      assertEqual(
        Number(getSqlCell(aliveParsed.columns, aliveParsed.rows[0], 'alive', 'alive')),
        1,
        'alive === 1',
      );
    },
  },
];
