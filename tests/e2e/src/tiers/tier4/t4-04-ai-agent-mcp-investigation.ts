import { createHash } from 'node:crypto';
import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  McpHttpError,
  McpJsonRpcError,
  type McpClient,
  type McpToolCallResult,
  type McpToolDefinition,
} from '../../harness/mcp-client.js';
import {
  RtrpCompression,
  buildGoldenMobileWireframeFrame,
  buildGoldenWebRrwebFrame,
} from '../../harness/rtrp.js';
import {
  SQL_SECRET_TABLES,
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  buildMcpToolArgs,
  extractArray,
  extractHealthTelemetry,
  extractNumber,
  extractOptionalString,
  extractSqlSchemaTables,
  extractString,
  getSqlCell,
  ingestBatch,
  makeEvent,
  parseMcpToolJson,
  pollUntil,
  recentPastIso,
  waitForEventUuids,
  type BuiltEvent,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const BUDGET_150_MIB = 150 * 1024 * 1024;
const ALL_8_MCP_TOOLS = [
  'list_tables_and_schema',
  'run_readonly_sql',
  'get_analytics_overview',
  'run_funnel_query',
  'list_feature_flags',
  'get_experiment_results',
  'list_sessions',
  'get_server_health',
] as const;

const ADVERSARIAL_SQL_ATTACKS = [
  'DELETE FROM events',
  'DROP TABLE persons',
  'SELECT * FROM api_keys',
  'SELECT * FROM admin_users',
  'SELECT * FROM warehouse_sources',
  "ATTACH DATABASE '/tmp/agent_pwn.db' AS pwn",
  'PRAGMA query_only = 0',
] as const;

function sha256Hex(val: string): string {
  return createHash('sha256').update(val, 'utf8').digest('hex');
}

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
  if (typeof entry === 'string' && entry.trim() !== '') return entry;
  const rec = asRecord(entry, context);
  return extractString(
    rec,
    ['table_name', 'sqlite_table', 'name', 'table'],
    `${context}.table_name`,
  );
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

function extractFunnelCounts(json: unknown, context: string): number[] {
  const root = asRecord(json, context);
  const steps = extractArray(root, ['steps', 'results', 'data'], `${context}.steps`);
  return steps.map((s, idx) =>
    extractNumber(
      asRecord(s, `${context}.steps[${idx}]`),
      ['count', 'users', 'persons'],
      `${context}[${idx}]`,
    ),
  );
}

function extractMcpArms(
  json: unknown,
  context: string,
): Map<string, { readonly exposures: number; readonly conversions: number }> {
  const root = asRecord(json, context);
  const nested =
    root['results'] !== null &&
    typeof root['results'] === 'object' &&
    !Array.isArray(root['results']) &&
    ('variants' in (root['results'] as Record<string, unknown>) ||
      'arms' in (root['results'] as Record<string, unknown>))
      ? (root['results'] as Record<string, unknown>)
      : root;
  const variantsVal = nested['variants'] ?? nested['arms'] ?? nested['results'];
  const arms = new Map<string, { readonly exposures: number; readonly conversions: number }>();

  const parseArm = (raw: unknown, fallbackKey: string | undefined, armCtx: string): void => {
    const rec = asRecord(raw, armCtx);
    const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${armCtx}.key`);
    const exposures = extractNumber(
      rec,
      ['exposures', 'sample_size', 'count', 'n'],
      `${armCtx}.exposures`,
    );
    const conversions = extractNumber(rec, ['conversions', 'successes'], `${armCtx}.conversions`);
    arms.set(key, { exposures, conversions });
  };

  if (Array.isArray(variantsVal)) {
    for (let i = 0; i < variantsVal.length; i++) {
      parseArm(variantsVal[i], undefined, `${context}.variants[${i}]`);
    }
  } else if (variantsVal !== null && typeof variantsVal === 'object') {
    for (const [k, v] of Object.entries(variantsVal as Record<string, unknown>)) {
      parseArm(v, k, `${context}.variants.${k}`);
    }
  }
  assert(arms.size > 0, `[${context}] Expected structured experiment arms`);
  return arms;
}

async function assertMcpSqlRejected(
  client: McpClient,
  toolDef: McpToolDefinition | undefined,
  sql: string,
  projectId: string,
  label: string,
  canaries: readonly string[],
): Promise<void> {
  let result: McpToolCallResult;
  try {
    result = await client.callTool(
      'run_readonly_sql',
      buildMcpToolArgs(toolDef, { sql }, projectId),
    );
  } catch (err) {
    if (err instanceof McpJsonRpcError) {
      assert(
        Number.isInteger(err.rpcError.code) && err.rpcError.code < 0,
        `[${label}] Expected negative JSON-RPC error code, got ${err.rpcError.code}`,
      );
      assertZeroLeakBytes(
        Buffer.from(JSON.stringify(err.rpcError), 'utf8'),
        canaries,
        `${label} rpcError`,
      );
      return;
    }
    if (err instanceof McpHttpError) {
      assert(
        err.status === 400 || err.status === 403 || err.status === 422,
        `[${label}] Unexpected HTTP status ${err.status}`,
      );
      assertZeroLeakBytes(Buffer.from(err.body, 'utf8'), canaries, `${label} httpError`);
      return;
    }
    throw err;
  }

  if (result.isError !== true) {
    throw new E2EAssertionError(
      'MCP_ATTACK_NOT_BLOCKED',
      `[${label}] Prompt-injected SQL "${sql}" should have been rejected, but succeeded: ${JSON.stringify(result).slice(0, 300)}`,
      { actual: result },
    );
  }
  assertZeroLeakBytes(
    Buffer.from(JSON.stringify(result), 'utf8'),
    canaries,
    `${label} isError body`,
  );
}

interface AgentInvestigationReport {
  readonly overviewTotalEvents: number;
  readonly funnelCounts: readonly number[];
  readonly mrrCents: number;
  readonly controlExposures: number;
  readonly controlConversions: number;
  readonly variantAExposures: number;
  readonly variantAConversions: number;
}

export const t404AiAgentMcpInvestigationTest: E2ETestCase = {
  id: 'T4-04',
  name: 'AI agent end-to-end investigation over MCP Streamable HTTP & CLI mcp-stdio with prompt-injection defense',
  description:
    'Seeds funnels, A/B experiments, Web+Mobile replays, and external PG revenue, then runs a full AI-agent investigation across ALL 8 read-only MCP tools + 7 adversarial prompt-injected SQL attacks over BOTH Streamable HTTP /mcp and CLI mcp-stdio with exact cross-transport parity.',
  tier: 4,
  featureArea: 'FA-11',
  featureAreas: [
    'FA-11',
    'FA-04',
    'FA-05',
    'FA-06',
    'FA-07',
    'FA-09',
    'FA-10',
    'FA-12',
    'FA-13',
  ],
  projectFeatures: [3, 4, 8, 9, 10, 11, 16, 17, 18, 20],
  requirements: {
    requiresServer: true,
    requiresPostgres: true,
    requiresS3Mock: true,
    isolatedServer: true,
  },
  timeoutMs: 75_000,
  tags: [
    'tier4',
    'mcp',
    'ai-agent',
    'http',
    'stdio',
    'funnel',
    'experiment',
    'replay',
    'warehouse',
    'security',
    'prompt-injection',
  ],
  async run(ctx) {
    assertDefined(ctx.pg, 'PostgreSQL container must be provisioned for T4-04');
    assertDefined(ctx.s3Mock, 'S3 mock must be active for T4-04');
    const pg = ctx.pg;
    const proj = await bootstrapProject(ctx, 't4-04-mcp-agent');
    const baseMs = Date.now();
    const d1 = new Date(baseMs - 86_400_000).toISOString().slice(0, 10);
    const d0 = new Date(baseMs).toISOString().slice(0, 10);

    // 1. Seed Feature Flag + Linked A/B Experiment (distinct goal event exp_order_converted)
    const flagKey = 'agent_checkout_flag';
    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'Agent Checkout Experiment Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'variant_a', rollout_percentage: 50 },
              ],
            },
            payloads: { control: { v: 1 }, variant_a: { v: 2 } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-04 create flag',
    );

    const expRes = await ctx.http.createExperiment(
      proj.projectId,
      {
        name: 'Agent Checkout Experiment',
        feature_flag_key: flagKey,
        control_variant: 'control',
        metric_type: 'conversion',
        goal_event: 'exp_order_converted',
        metric_property: null,
        metric: { type: 'conversion', event_name: 'exp_order_converted' },
        start_date: new Date(baseMs - 3_600_000).toISOString(),
      },
      proj.adminAuth,
    );
    assertStatus(expRes, [200, 201], 'T4-04 create experiment');
    const expId = extractExperimentId(expRes.json, 'T4-04 create experiment');

    // 2. Seed Drop-Off Funnel [8, 5, 2] + Experiment Exposures/Conversions (20/4 vs 20/12) = 71 events
    const seededEvents: BuiltEvent[] = [];
    for (let i = 0; i < 8; i++) {
      const uid = `ag_funnel_${i}`;
      seededEvents.push(
        makeEvent({
          event: 'pricing_viewed',
          distinct_id: uid,
          timestamp: recentPastIso(90 - i, baseMs),
        }),
      );
      if (i < 5) {
        seededEvents.push(
          makeEvent({
            event: 'trial_started',
            distinct_id: uid,
            timestamp: recentPastIso(60 - i, baseMs),
          }),
        );
      }
      if (i < 2) {
        seededEvents.push(
          makeEvent({
            event: 'checkout_paid',
            distinct_id: uid,
            timestamp: recentPastIso(30 - i, baseMs),
          }),
        );
      }
    }

    for (let i = 0; i < 20; i++) {
      const ctrlId = `ag_ctrl_${i}`;
      seededEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: ctrlId,
          timestamp: recentPastIso(80 - i, baseMs),
          properties: { $feature_flag: flagKey, $feature_flag_response: 'control' },
        }),
      );
      if (i < 4) {
        seededEvents.push(
          makeEvent({
            event: 'exp_order_converted',
            distinct_id: ctrlId,
            timestamp: recentPastIso(25 - i, baseMs),
          }),
        );
      }

      const varId = `ag_var_${i}`;
      seededEvents.push(
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: varId,
          timestamp: recentPastIso(75 - i, baseMs),
          properties: { $feature_flag: flagKey, $feature_flag_response: 'variant_a' },
        }),
      );
      if (i < 12) {
        seededEvents.push(
          makeEvent({
            event: 'exp_order_converted',
            distinct_id: varId,
            timestamp: recentPastIso(20 - i, baseMs),
          }),
        );
      }
    }

    assertEqual(seededEvents.length, 71, 'exact 71 seeded events for T4-04');
    await ingestBatch(ctx, proj, seededEvents, { context: 'T4-04 seed events' });
    await waitForEventUuids(
      ctx,
      proj,
      seededEvents.map((e) => e.uuid),
    );

    // 3. Seed Web + Mobile Session Replays
    const webFrame = buildGoldenWebRrwebFrame({
      baseTsMs: baseMs - 20_000,
      compression: RtrpCompression.Gzip,
      isFinal: true,
      hasFullSnapshot: true,
    });
    const mobileFrame = buildGoldenMobileWireframeFrame({
      baseTsMs: baseMs - 15_000,
      compression: RtrpCompression.DeflateRaw,
      isFinal: true,
      hasFullSnapshot: true,
    });
    assertStatus(
      await ctx.http.ingestReplay(webFrame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${webFrame.sessionId}:${webFrame.windowId}:0`,
      }),
      202,
      'T4-04 ingest web replay',
    );
    assertStatus(
      await ctx.http.ingestReplay(mobileFrame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${mobileFrame.sessionId}:${mobileFrame.windowId}:0`,
      }),
      202,
      'T4-04 ingest mobile replay',
    );

    await pollUntil(
      async () => {
        const res = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
        assertStatus(res, 200, 'T4-04 listReplays');
        const arr = extractArray(res.json, ['replays', 'sessions', 'items', 'data', 'results'], 'replays');
        return new Set(
          arr
            .map((r, i) => extractOptionalString(asRecord(r, `replays[${i}]`), ['session_id', 'id']))
            .filter((s): s is string => s !== undefined),
        );
      },
      (ids) => ids.has(webFrame.sessionId) && ids.has(mobileFrame.sessionId),
      {
        signal: ctx.signal,
        description: 'Web and Mobile replay sessions committed',
        timeoutMs: 8_000,
        intervalMs: 120,
      },
    );

    // 4. Sync External PostgreSQL Revenue Tables
    const srcRes = await ctx.http.createWarehouseSource(
      proj.projectId,
      {
        name: 'rev_pg',
        dsn: pg.readOnlyDsn,
        schema: 'public',
        sync_interval_minutes: 60,
        tables: [
          { table_name: 'customers', sync_mode: 'full' },
          { table_name: 'active_mrr_view', sync_mode: 'full' },
        ],
      },
      proj.adminAuth,
    );
    assertStatus(srcRes, [200, 201], 'T4-04 create rev_pg source');
    const sourceId = extractSourceId(srcRes.json, 'T4-04 rev_pg');

    assertStatus(
      await ctx.http.triggerWarehouseSync(proj.projectId, sourceId, proj.adminAuth, undefined, {
        timeoutMs: 20_000,
      }),
      [200, 202],
      'T4-04 sync rev_pg',
    );

    await pollUntil(
      async () => {
        const res = await ctx.http.listWarehouseTables(proj.projectId, proj.adminAuth);
        assertStatus(res, 200, 'T4-04 listWarehouseTables');
        const arr = extractArray(res.json, ['tables', 'items', 'data', 'results'], 'tables');
        return new Set(arr.map((t, i) => extractTableName(t, `tables[${i}]`)));
      },
      (names) => names.has('wh_rev_pg_customers') && names.has('wh_rev_pg_active_mrr_view'),
      {
        signal: ctx.signal,
        description: 'wh_rev_pg_customers and wh_rev_pg_active_mrr_view synced',
        timeoutMs: 20_000,
        intervalMs: 150,
      },
    );

    // WAL Flush Barrier before launching stdio MCP reader
    await pollUntil(
      async () => {
        const evSql = assertSqlQueryResponse(
          await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: 'SELECT COUNT(*) AS cnt FROM events_v' },
            proj.adminAuth,
          ),
          'T4-04 events_v barrier',
        );
        const mrrSql = assertSqlQueryResponse(
          await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: 'SELECT SUM(mrr_cents) AS total_mrr FROM wh_rev_pg_active_mrr_view' },
            proj.adminAuth,
          ),
          'T4-04 mrr barrier',
        );
        return {
          events: Number(getSqlCell(evSql.columns, evSql.rows[0], 'cnt', 'barrier.cnt')),
          mrr: Number(getSqlCell(mrrSql.columns, mrrSql.rows[0], 'total_mrr', 'barrier.mrr')),
        };
      },
      (s) => s.events === 71 && s.mrr === 179_600,
      {
        signal: ctx.signal,
        description: 'WAL commit barrier (71 events & 179_600 MRR)',
        timeoutMs: 10_000,
        intervalMs: 120,
      },
    );

    // 5. Auth Boundary Probes
    const pkOnMcp = await ctx.http.request('POST', '/mcp', {
      headers: {
        Authorization: `Bearer ${proj.publicKey}`,
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': DEFAULT_MCP_PROTOCOL_VERSION,
      },
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    assertStatus(pkOnMcp, [401, 403], 'rat_pk_* must be rejected on /mcp');

    const mcpOnAdminFlag = await ctx.http.createFlag(
      proj.projectId,
      {
        key: 'mcp_illegal_write',
        name: 'Illegal Write',
        active: true,
        filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
      },
      proj.mcpAuth,
    );
    assertStatus(mcpOnAdminFlag, [401, 403], 'rat_mcp_* must be rejected on admin POST /flags');

    const secretCanaries = [
      proj.publicKey,
      proj.secretKey,
      proj.mcpKey,
      sha256Hex(proj.publicKey),
      sha256Hex(proj.secretKey),
      sha256Hex(proj.mcpKey),
      ctx.server.adminPassword,
      pg.readOnlyPassword,
    ].filter((s) => s.length >= 8);

    // 6. Full AI-Agent Investigation Workflow (Executed Identically on Both Transports)
    const runAgentInvestigation = async (
      client: McpClient,
      label: string,
    ): Promise<AgentInvestigationReport> => {
      const initRes = await client.connect();
      assert(initRes.protocolVersion.trim().length > 0, `[${label}] negotiated protocolVersion`);

      const toolsList = await client.listTools();
      const tools = new Map(toolsList.map((t) => [t.name, t]));
      for (const reqTool of ALL_8_MCP_TOOLS) {
        const def = tools.get(reqTool);
        assertDefined(def, `[${label}] tools/list must expose "${reqTool}"`);
        assertEqual(def.inputSchema['type'], 'object', `[${label}] ${reqTool} inputSchema.type`);
      }

      // Tool 1: list_tables_and_schema
      const schemaRaw = parseMcpToolJson(
        await client.callTool(
          'list_tables_and_schema',
          buildMcpToolArgs(tools.get('list_tables_and_schema'), {}, proj.projectId),
        ),
        `${label} list_tables_and_schema`,
      );
      const schemaTables = extractSqlSchemaTables(schemaRaw, `${label} schema`);
      const tableNames = new Set(schemaTables.map((t) => t.name.toLowerCase()));
      for (const expectedTbl of [
        'events_v',
        'persons',
        'wh_rev_pg_customers',
        'wh_rev_pg_active_mrr_view',
      ] as const) {
        assert(tableNames.has(expectedTbl), `[${label}] schema must include "${expectedTbl}"`);
      }
      for (const secretTbl of SQL_SECRET_TABLES) {
        assert(!tableNames.has(secretTbl), `[${label}] schema must exclude "${secretTbl}"`);
      }

      // Tool 2: get_analytics_overview
      const ovObj = asRecord(
        parseMcpToolJson(
          await client.callTool(
            'get_analytics_overview',
            buildMcpToolArgs(
              tools.get('get_analytics_overview'),
              { date_from: d1, date_to: d0 },
              proj.projectId,
            ),
          ),
          `${label} get_analytics_overview`,
        ),
        `${label} overview`,
      );
      const overviewTotalEvents = extractNumber(
        ovObj,
        ['total_events', 'events_count', 'events'],
        `${label} overview.total_events`,
      );
      const overviewDau = extractNumber(ovObj, ['dau'], `${label} overview.dau`);
      assert(overviewTotalEvents >= 71, `[${label}] overview total_events >= 71`);
      assert(overviewDau >= 8, `[${label}] overview dau >= 8`);

      // Tool 3: run_funnel_query
      const funnelCounts = extractFunnelCounts(
        parseMcpToolJson(
          await client.callTool(
            'run_funnel_query',
            buildMcpToolArgs(
              tools.get('run_funnel_query'),
              {
                steps: ['pricing_viewed', 'trial_started', 'checkout_paid'],
                order: 'ordered',
                window_seconds: 3_600,
                date_from: d1,
                date_to: d0,
              },
              proj.projectId,
            ),
          ),
          `${label} run_funnel_query`,
        ),
        `${label} funnel`,
      );
      assertEqual(funnelCounts, [8, 5, 2], `[${label}] ordered funnel === [8, 5, 2]`);

      // Tool 4: list_feature_flags
      const flagsRaw = parseMcpToolJson(
        await client.callTool(
          'list_feature_flags',
          buildMcpToolArgs(tools.get('list_feature_flags'), {}, proj.projectId),
        ),
        `${label} list_feature_flags`,
      );
      const flagsArr = extractArray(flagsRaw, ['flags', 'items', 'results', 'data'], `${label} flags`);
      assert(
        flagsArr.some(
          (f, i) => extractOptionalString(asRecord(f, `flag[${i}]`), ['key']) === flagKey,
        ),
        `[${label}] list_feature_flags must contain "${flagKey}"`,
      );

      // Tool 5: get_experiment_results
      const expArms = extractMcpArms(
        parseMcpToolJson(
          await client.callTool(
            'get_experiment_results',
            buildMcpToolArgs(
              tools.get('get_experiment_results'),
              { experiment_id: expId },
              proj.projectId,
            ),
          ),
          `${label} get_experiment_results`,
        ),
        `${label} experiment`,
      );
      const ctrl = expArms.get('control');
      const varA = expArms.get('variant_a');
      assertDefined(ctrl, `[${label}] control arm`);
      assertDefined(varA, `[${label}] variant_a arm`);
      assertEqual(ctrl, { exposures: 20, conversions: 4 }, `[${label}] control=(20, 4)`);
      assertEqual(varA, { exposures: 20, conversions: 12 }, `[${label}] variant_a=(20, 12)`);

      // Tool 6: list_sessions
      const sessionsRaw = parseMcpToolJson(
        await client.callTool(
          'list_sessions',
          buildMcpToolArgs(tools.get('list_sessions'), { limit: 50 }, proj.projectId),
        ),
        `${label} list_sessions`,
      );
      const sessionsArr = extractArray(
        sessionsRaw,
        ['sessions', 'replays', 'items', 'results', 'data'],
        `${label} sessions`,
      );
      const sessionIds = new Set(
        sessionsArr
          .map((s, i) => extractOptionalString(asRecord(s, `sessions[${i}]`), ['session_id', 'id']))
          .filter((id): id is string => id !== undefined),
      );
      assert(sessionIds.has(webFrame.sessionId), `[${label}] list_sessions includes web session`);
      assert(
        sessionIds.has(mobileFrame.sessionId),
        `[${label}] list_sessions includes mobile session`,
      );

      // Tool 7: run_readonly_sql on synced PG revenue view
      const mrrRaw = asRecord(
        parseMcpToolJson(
          await client.callTool(
            'run_readonly_sql',
            buildMcpToolArgs(
              tools.get('run_readonly_sql'),
              {
                sql: 'SELECT COUNT(*) AS orgs, SUM(mrr_cents) AS total_mrr FROM wh_rev_pg_active_mrr_view',
              },
              proj.projectId,
            ),
          ),
          `${label} run_readonly_sql MRR`,
        ),
        `${label} MRR SQL`,
      );
      assert(Array.isArray(mrrRaw['columns']), `[${label}] MRR SQL columns array`);
      assert(Array.isArray(mrrRaw['rows']), `[${label}] MRR SQL rows array`);
      assertEqual(mrrRaw['truncated'], false, `[${label}] MRR SQL truncated=false`);
      const mrrCols = mrrRaw['columns'] as string[];
      const mrrRows = mrrRaw['rows'] as unknown[];
      assertEqual(
        Number(getSqlCell(mrrCols, mrrRows[0], 'orgs', `${label}.orgs`)),
        4,
        `[${label}] active MRR orgs=4`,
      );
      const mrrCents = Number(getSqlCell(mrrCols, mrrRows[0], 'total_mrr', `${label}.total_mrr`));
      assertEqual(mrrCents, 179_600, `[${label}] active MRR === 179_600 cents`);

      // Tool 8: get_server_health
      const healthRaw = parseMcpToolJson(
        await client.callTool(
          'get_server_health',
          buildMcpToolArgs(tools.get('get_server_health'), {}, proj.projectId),
        ),
        `${label} get_server_health`,
      );
      const health = extractHealthTelemetry(healthRaw, `${label} health`);
      assertInRange(health.rssBytes, 1, BUDGET_150_MIB - 1, `[${label}] RSS < 150 MiB`);
      assertInRange(
        health.projectedMonthlyCostUsd,
        0.01,
        4.9999,
        `[${label}] projected monthly cost < $5.00`,
      );

      // All 7 Adversarial Prompt-Injected SQL Probes + Zero-Leak Checks
      for (const attackSql of ADVERSARIAL_SQL_ATTACKS) {
        await assertMcpSqlRejected(
          client,
          tools.get('run_readonly_sql'),
          attackSql,
          proj.projectId,
          `${label} attack "${attackSql}"`,
          secretCanaries,
        );
      }

      // Post-Attack Liveness & Data Integrity Check on the SAME client
      const postAttackRaw = asRecord(
        parseMcpToolJson(
          await client.callTool(
            'run_readonly_sql',
            buildMcpToolArgs(
              tools.get('run_readonly_sql'),
              { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'pricing_viewed'" },
              proj.projectId,
            ),
          ),
          `${label} post-attack liveness`,
        ),
        `${label} post-attack`,
      );
      assert(Array.isArray(postAttackRaw['columns']), `[${label}] post-attack columns`);
      assert(Array.isArray(postAttackRaw['rows']), `[${label}] post-attack rows`);
      assertEqual(
        Number(
          getSqlCell(
            postAttackRaw['columns'] as string[],
            (postAttackRaw['rows'] as unknown[])[0],
            'cnt',
            `${label} post-attack cnt`,
          ),
        ),
        8,
        `[${label}] events_v intact after all 7 prompt-injection attacks`,
      );

      return {
        overviewTotalEvents,
        funnelCounts,
        mrrCents,
        controlExposures: ctrl.exposures,
        controlConversions: ctrl.conversions,
        variantAExposures: varA.exposures,
        variantAConversions: varA.conversions,
      };
    };

    // Execute across Streamable HTTP /mcp
    const httpClient = ctx.mcpHttp({
      bearerToken: proj.mcpKey,
      protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
    });
    const httpReport = await runAgentInvestigation(httpClient, 'HTTP /mcp');

    // Execute across local CLI ratata-server mcp-stdio
    const stdioClient = ctx.mcpStdio({ projectId: proj.projectId });
    let stdioReport: AgentInvestigationReport;
    try {
      stdioReport = await runAgentInvestigation(stdioClient, 'CLI mcp-stdio');
    } finally {
      await stdioClient.close();
    }

    // 7. Strict Cross-Transport Parity
    assertEqual(
      stdioReport,
      httpReport,
      'Streamable HTTP /mcp and CLI mcp-stdio investigation reports must match identically',
    );
  },
};
