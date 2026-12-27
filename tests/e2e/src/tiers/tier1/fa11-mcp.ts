import {
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertStatus,
} from '../../harness/assertions.js';
import { DEFAULT_MCP_PROTOCOL_VERSION, type McpToolDefinition } from '../../harness/mcp-client.js';
import { RtrpCompression, buildGoldenWebRrwebFrame } from '../../harness/rtrp.js';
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
  isoUtcDate,
  makeEvent,
  parseMcpToolJson,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const REQUIRED_MCP_TOOLS = [
  'list_tables_and_schema',
  'run_readonly_sql',
  'get_analytics_overview',
  'run_funnel_query',
  'list_feature_flags',
  'get_experiment_results',
  'list_sessions',
  'get_server_health',
] as const;

function indexTools(tools: readonly McpToolDefinition[]): Map<string, McpToolDefinition> {
  return new Map(tools.map((t) => [t.name, t]));
}

function extractFunnelStepCounts(json: unknown, context: string): number[] {
  const root = asRecord(json, context);
  const steps = extractArray(root, ['steps', 'results', 'data'], `${context}.steps`);
  return steps.map((s, idx) =>
    extractNumber(asRecord(s, `${context}.steps[${idx}]`), ['count', 'users', 'persons'], `${context}[${idx}]`),
  );
}

interface McpExperimentArmSummary {
  readonly key: string;
  readonly exposures: number;
  readonly conversions: number;
}

function extractMcpExperimentArms(
  json: unknown,
  context: string,
): ReadonlyMap<string, McpExperimentArmSummary> {
  const root = asRecord(json, context);
  const nestedResults =
    root['results'] !== null &&
    typeof root['results'] === 'object' &&
    !Array.isArray(root['results']) &&
    ('variants' in (root['results'] as Record<string, unknown>) ||
      'arms' in (root['results'] as Record<string, unknown>))
      ? (root['results'] as Record<string, unknown>)
      : root;
  const variantsVal =
    nestedResults['variants'] ?? nestedResults['arms'] ?? nestedResults['results'];
  const arms = new Map<string, McpExperimentArmSummary>();

  const parseArm = (raw: unknown, fallbackKey: string | undefined, armCtx: string): void => {
    const rec = asRecord(raw, armCtx);
    const key = fallbackKey ?? extractString(rec, ['key', 'variant', 'name'], `${armCtx}.key`);
    const exposures = extractNumber(
      rec,
      ['exposures', 'sample_size', 'count', 'n'],
      `${armCtx}.exposures`,
    );
    const conversions = extractNumber(rec, ['conversions', 'successes'], `${armCtx}.conversions`);
    arms.set(key, { key, exposures, conversions });
  };

  if (Array.isArray(variantsVal)) {
    for (let i = 0; i < variantsVal.length; i++) {
      parseArm(variantsVal[i], undefined, `${context}.variants[${i}]`);
    }
  } else if (variantsVal !== null && typeof variantsVal === 'object') {
    for (const [armKey, armVal] of Object.entries(variantsVal as Record<string, unknown>)) {
      parseArm(armVal, armKey, `${context}.variants.${armKey}`);
    }
  }

  assert(
    arms.size > 0,
    `[${context}] Expected structured variant arms with exposures and conversions`,
  );
  return arms;
}

export const fa11McpTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA11-01',
    name: 'Streamable HTTP /mcp initialize and tools/list expose all 8 read-only tools for rat_mcp_* and rat_sk_*',
    description:
      'Connects to Streamable HTTP /mcp with both rat_mcp_* and rat_sk_* bearer tokens using protocol 2025-11-25, verifying capabilities and all 8 read-only MCP tool schemas.',
    tier: 1,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'http', 'tools-list', 'auth'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa11-01');

      for (const [label, token] of [
        ['rat_mcp_*', proj.mcpKey],
        ['rat_sk_*', proj.secretKey],
      ] as const) {
        const client = ctx.mcpHttp({
          bearerToken: token,
          protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        });
        const initRes = await client.connect();
        assert(
          typeof initRes.protocolVersion === 'string' && initRes.protocolVersion.trim().length > 0,
          `[${label}] initialize must return non-empty protocolVersion`,
        );
        assert(
          typeof initRes.serverInfo.name === 'string' && initRes.serverInfo.name.trim().length > 0,
          `[${label}] initialize must return non-empty serverInfo.name`,
        );
        assert(
          'tools' in initRes.capabilities,
          `[${label}] initialize capabilities must advertise tools`,
        );

        const tools = await client.listTools();
        const byName = indexTools(tools);
        for (const reqTool of REQUIRED_MCP_TOOLS) {
          const def = byName.get(reqTool);
          assertDefined(def, `[${label}] MCP tools/list must expose "${reqTool}"`);
          assert(
            typeof def.description === 'string' && def.description.trim().length > 0,
            `[${label}] tool "${reqTool}" must include non-empty description`,
          );
          assertEqual(
            def.inputSchema['type'],
            'object',
            `[${label}] tool "${reqTool}" inputSchema.type must be "object"`,
          );
        }
      }
    },
  },
  {
    id: 'T1-FA11-02',
    name: 'Streamable HTTP tools/call list_tables_and_schema and run_readonly_sql return real event rows excluding secret tables',
    description:
      'Seeds 3 mcp_order_placed events and calls list_tables_and_schema and run_readonly_sql over Streamable HTTP /mcp, verifying schema sanitization and exact SQL aggregation.',
    tier: 1,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'http', 'sql', 'schema'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa11-02');
      const userId = uniqueId('mcp_buyer');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({ event: 'mcp_order_placed', distinct_id: userId, properties: { sku: 'widget_pro', total: 42 } }),
          makeEvent({ event: 'mcp_order_placed', distinct_id: userId, properties: { sku: 'widget_pro', total: 42 } }),
          makeEvent({ event: 'mcp_order_placed', distinct_id: userId, properties: { sku: 'widget_pro', total: 42 } }),
        ],
        { context: 'T1-FA11-02 seed' },
      );

      const client = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await client.connect();
      const tools = indexTools(await client.listTools());

      const schemaCall = await client.callTool(
        'list_tables_and_schema',
        buildMcpToolArgs(tools.get('list_tables_and_schema'), {}, proj.projectId),
      );
      const schemaJson = parseMcpToolJson(schemaCall, 'T1-FA11-02 list_tables_and_schema');
      const tables = extractSqlSchemaTables(schemaJson, 'T1-FA11-02 list_tables_and_schema');
      const tableNamesLower = new Set(tables.map((t) => t.name.toLowerCase()));

      assert(tableNamesLower.has('events_v'), 'MCP schema must expose events_v');
      assert(tableNamesLower.has('persons'), 'MCP schema must expose persons');
      for (const secretTable of SQL_SECRET_TABLES) {
        assert(
          !tableNamesLower.has(secretTable),
          `MCP list_tables_and_schema MUST exclude secret table "${secretTable}"`,
        );
      }

      const sql =
        "SELECT event_name, COUNT(*) AS cnt, SUM(CAST(json_extract(props_json, '$.total') AS INTEGER)) AS sum_total FROM events_v WHERE event_name = 'mcp_order_placed' GROUP BY event_name";

      const sqlParsed = await pollUntil(
        async () => {
          const callRes = await client.callTool(
            'run_readonly_sql',
            buildMcpToolArgs(tools.get('run_readonly_sql'), { sql }, proj.projectId),
          );
          const payload = asRecord(
            parseMcpToolJson(callRes, 'T1-FA11-02 run_readonly_sql'),
            'T1-FA11-02 run_readonly_sql',
          );
          const columns = extractArray(payload, ['columns'], 'mcp sql columns').map(String);
          const rows = extractArray(payload, ['rows'], 'mcp sql rows');
          const truncated = payload['truncated'];
          return { columns, rows, truncated };
        },
        (res) =>
          res.rows.length === 1 &&
          Number(getSqlCell(res.columns, res.rows[0], 'cnt', 'mcp.cnt')) === 3,
        {
          signal: ctx.signal,
          description: 'MCP run_readonly_sql to observe 3 mcp_order_placed events',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      assertEqual(sqlParsed.truncated, false, 'MCP SQL truncated=false');
      assertEqual(
        getSqlCell(sqlParsed.columns, sqlParsed.rows[0], 'event_name', 'event_name'),
        'mcp_order_placed',
        'event_name',
      );
      assertEqual(Number(getSqlCell(sqlParsed.columns, sqlParsed.rows[0], 'cnt', 'cnt')), 3, 'cnt=3');
      assertEqual(
        Number(getSqlCell(sqlParsed.columns, sqlParsed.rows[0], 'sum_total', 'sum_total')),
        126,
        'sum_total=126',
      );
    },
  },
  {
    id: 'T1-FA11-03',
    name: 'Streamable HTTP tools/call get_analytics_overview and run_funnel_query match HTTP Analytics API',
    description:
      'Seeds a 3-step funnel across 4 users (4->3->2), verifies HTTP Overview and Funnels, and asserts MCP get_analytics_overview and run_funnel_query match HTTP API ground truth.',
    tier: 1,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'http', 'analytics', 'funnels'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa11-03');
      const u1 = uniqueId('fu1');
      const u2 = uniqueId('fu2');
      const u3 = uniqueId('fu3');
      const u4 = uniqueId('fu4');

      const events = [
        // Step 1: 4 users
        makeEvent({ event: 'mcp_step_view', distinct_id: u1, timestamp: recentPastIso(90) }),
        makeEvent({ event: 'mcp_step_view', distinct_id: u2, timestamp: recentPastIso(88) }),
        makeEvent({ event: 'mcp_step_view', distinct_id: u3, timestamp: recentPastIso(86) }),
        makeEvent({ event: 'mcp_step_view', distinct_id: u4, timestamp: recentPastIso(84) }),
        // Step 2: 3 users
        makeEvent({ event: 'mcp_step_cart', distinct_id: u1, timestamp: recentPastIso(60) }),
        makeEvent({ event: 'mcp_step_cart', distinct_id: u2, timestamp: recentPastIso(58) }),
        makeEvent({ event: 'mcp_step_cart', distinct_id: u3, timestamp: recentPastIso(56) }),
        // Step 3: 2 users
        makeEvent({ event: 'mcp_step_buy', distinct_id: u1, timestamp: recentPastIso(30) }),
        makeEvent({ event: 'mcp_step_buy', distinct_id: u2, timestamp: recentPastIso(28) }),
      ];

      await ingestBatch(ctx, proj, events, { context: 'T1-FA11-03 seed funnel' });

      const dateFrom = isoUtcDate(1);
      const dateTo = isoUtcDate(0);

      const httpOverview = await pollUntil(
        async () => {
          const res = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
            date_from: dateFrom,
            date_to: dateTo,
          });
          assertStatus(res, 200, 'HTTP getOverview');
          return assertJsonObject(res, 'HTTP getOverview');
        },
        (ov) =>
          extractNumber(ov, ['total_events', 'events_count', 'event_count'], 'ov.total_events') >= 9 &&
          extractNumber(ov, ['dau', 'unique_users'], 'ov.dau') >= 4,
        {
          signal: ctx.signal,
          description: 'HTTP overview to reflect 9 events and 4 users',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const httpFunnelRes = await ctx.http.queryFunnels(
        proj.projectId,
        {
          steps: [
            { event: 'mcp_step_view' },
            { event: 'mcp_step_cart' },
            { event: 'mcp_step_buy' },
          ],
          order: 'ordered',
          window_seconds: 3600,
          date_from: dateFrom,
          date_to: dateTo,
        },
        proj.adminAuth,
      );
      assertStatus(httpFunnelRes, 200, 'HTTP queryFunnels');
      const httpCounts = extractFunnelStepCounts(httpFunnelRes.json, 'HTTP funnel');
      assertEqual(httpCounts, [4, 3, 2], 'HTTP funnel step counts');

      const client = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await client.connect();
      const tools = indexTools(await client.listTools());

      const mcpOverviewCall = await client.callTool(
        'get_analytics_overview',
        buildMcpToolArgs(
          tools.get('get_analytics_overview'),
          { date_from: dateFrom, date_to: dateTo },
          proj.projectId,
        ),
      );
      const mcpOverview = asRecord(
        parseMcpToolJson(mcpOverviewCall, 'MCP get_analytics_overview'),
        'MCP overview',
      );
      const mcpTotalEvents = extractNumber(
        mcpOverview,
        ['total_events', 'events_count', 'event_count'],
        'mcp overview total_events',
      );
      const mcpDau = extractNumber(mcpOverview, ['dau', 'unique_users'], 'mcp overview dau');
      assert(mcpTotalEvents >= 9, `MCP overview total_events >= 9, got ${mcpTotalEvents}`);
      assert(mcpDau >= 4, `MCP overview dau >= 4, got ${mcpDau}`);
      assertEqual(
        mcpTotalEvents,
        extractNumber(httpOverview, ['total_events', 'events_count', 'event_count'], 'http total'),
        'MCP overview total_events matches HTTP API',
      );

      const mcpFunnelCall = await client.callTool(
        'run_funnel_query',
        buildMcpToolArgs(
          tools.get('run_funnel_query'),
          {
            steps: [
              { event: 'mcp_step_view' },
              { event: 'mcp_step_cart' },
              { event: 'mcp_step_buy' },
            ],
            order: 'ordered',
            window_seconds: 3600,
            date_from: dateFrom,
            date_to: dateTo,
          },
          proj.projectId,
        ),
      );
      const mcpFunnelJson = parseMcpToolJson(mcpFunnelCall, 'MCP run_funnel_query');
      const mcpCounts = extractFunnelStepCounts(mcpFunnelJson, 'MCP funnel');
      assertEqual(mcpCounts, [4, 3, 2], 'MCP funnel step counts [4, 3, 2]');
      assertEqual(mcpCounts, httpCounts, 'MCP funnel counts match HTTP API identically');
    },
  },
  {
    id: 'T1-FA11-04',
    name: 'Streamable HTTP tools/call list_feature_flags, get_experiment_results, list_sessions, and get_server_health',
    description:
      'Seeds a flag, linked experiment with exposures/conversions, and a Web RTRP replay session, then invokes all 4 remaining read-only MCP tools verifying real structured results.',
    tier: 1,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['mcp', 'http', 'flags', 'experiments', 'replays', 'health'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa11-04');

      // 1. Create multivariate flag + linked experiment
      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'mcp_exp_flag',
          name: 'MCP Experiment Flag',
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
      assertStatus(flagRes, [200, 201], 'create mcp_exp_flag');

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'mcp_checkout_exp',
          description: 'MCP experiment results probe',
          feature_flag_key: 'mcp_exp_flag',
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'mcp_converted',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'mcp_converted' },
          start_date: new Date(Date.now() - 3_600_000).toISOString(),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'create mcp_checkout_exp');
      const expRoot = asRecord(expRes.json, 'create experiment response');
      const expObj =
        expRoot['experiment'] !== null &&
        typeof expRoot['experiment'] === 'object' &&
        !Array.isArray(expRoot['experiment'])
          ? (expRoot['experiment'] as Record<string, unknown>)
          : expRoot;
      const experimentId = extractString(expObj, ['id', 'experiment_id'], 'experimentId', {
        allowNumericId: true,
      });

      const baseTs = Date.now() - 30_000;
      const expEvents = [
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'mcp_c1',
          timestamp: new Date(baseTs).toISOString(),
          properties: { $feature_flag: 'mcp_exp_flag', $feature_flag_response: 'control' },
        }),
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'mcp_c2',
          timestamp: new Date(baseTs).toISOString(),
          properties: { $feature_flag: 'mcp_exp_flag', $feature_flag_response: 'control' },
        }),
        makeEvent({
          event: 'mcp_converted',
          distinct_id: 'mcp_c1',
          timestamp: new Date(baseTs + 1_000).toISOString(),
        }),
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'mcp_t1',
          timestamp: new Date(baseTs).toISOString(),
          properties: { $feature_flag: 'mcp_exp_flag', $feature_flag_response: 'treatment' },
        }),
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'mcp_t2',
          timestamp: new Date(baseTs).toISOString(),
          properties: { $feature_flag: 'mcp_exp_flag', $feature_flag_response: 'treatment' },
        }),
        makeEvent({
          event: 'mcp_converted',
          distinct_id: 'mcp_t1',
          timestamp: new Date(baseTs + 1_000).toISOString(),
        }),
        makeEvent({
          event: 'mcp_converted',
          distinct_id: 'mcp_t2',
          timestamp: new Date(baseTs + 1_000).toISOString(),
        }),
      ];
      await ingestBatch(ctx, proj, expEvents, { context: 'T1-FA11-04 experiment exposures' });
      await waitForEventUuids(
        ctx,
        proj,
        expEvents.map((e) => e.uuid),
      );

      // 2. Ingest Web RTRP frame & poll HTTP listReplays
      const frame = buildGoldenWebRrwebFrame({
        baseTsMs: Date.now() - 5_000,
        compression: RtrpCompression.Gzip,
        isFinal: true,
        hasFullSnapshot: true,
      });
      const ingestRes = await ctx.http.ingestReplay(frame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${frame.sessionId}:${frame.windowId}:0`,
      });
      assertStatus(ingestRes, 202, 'T1-FA11-04 ingest replay');

      await pollUntil(
        async () => {
          const res = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'HTTP listReplays');
          return extractArray(res.json, ['replays', 'sessions', 'items', 'data', 'results'], 'replays');
        },
        (items) =>
          items.some(
            (r) =>
              extractOptionalString(asRecord(r, 'replay'), ['session_id', 'id']) === frame.sessionId,
          ),
        {
          signal: ctx.signal,
          description: 'ingested replay session to be visible in listReplays',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      // 3. Call all 4 MCP tools
      const client = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await client.connect();
      const tools = indexTools(await client.listTools());

      // list_feature_flags
      const flagsCall = await client.callTool(
        'list_feature_flags',
        buildMcpToolArgs(tools.get('list_feature_flags'), {}, proj.projectId),
      );
      const flagsJson = parseMcpToolJson(flagsCall, 'MCP list_feature_flags');
      const flagsList = extractArray(flagsJson, ['flags', 'items', 'data', 'results'], 'mcp flags');
      assert(
        flagsList.some(
          (f) => extractOptionalString(asRecord(f, 'flag'), ['key']) === 'mcp_exp_flag',
        ),
        'MCP list_feature_flags must include mcp_exp_flag',
      );

      // get_experiment_results (structured variant exposure/conversion counts + HTTP parity)
      const mcpExpArms = await pollUntil(
        async () => {
          const call = await client.callTool(
            'get_experiment_results',
            buildMcpToolArgs(
              tools.get('get_experiment_results'),
              { experiment_id: experimentId },
              proj.projectId,
            ),
          );
          const payload = parseMcpToolJson(call, 'MCP get_experiment_results');
          return extractMcpExperimentArms(payload, 'MCP get_experiment_results');
        },
        (arms) => {
          const c = arms.get('control');
          const t = arms.get('treatment');
          return (
            c?.exposures === 2 &&
            c.conversions === 1 &&
            t?.exposures === 2 &&
            t.conversions === 2
          );
        },
        {
          signal: ctx.signal,
          description:
            'MCP get_experiment_results to report control (2 exp / 1 conv) and treatment (2 exp / 2 conv)',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      const ctrlArm = mcpExpArms.get('control');
      const treatArm = mcpExpArms.get('treatment');
      assertDefined(ctrlArm, 'MCP get_experiment_results control arm');
      assertDefined(treatArm, 'MCP get_experiment_results treatment arm');
      assertEqual(ctrlArm.exposures, 2, 'MCP control exposures');
      assertEqual(ctrlArm.conversions, 1, 'MCP control conversions');
      assertEqual(treatArm.exposures, 2, 'MCP treatment exposures');
      assertEqual(treatArm.conversions, 2, 'MCP treatment conversions');

      const httpExpRes = await ctx.http.getExperimentResults(
        proj.projectId,
        experimentId,
        proj.adminAuth,
      );
      assertStatus(httpExpRes, 200, 'T1-FA11-04 HTTP getExperimentResults parity');
      const httpExpArms = extractMcpExperimentArms(
        httpExpRes.json,
        'HTTP getExperimentResults parity',
      );
      assertEqual(
        ctrlArm.exposures,
        httpExpArms.get('control')?.exposures,
        'MCP vs HTTP control exposures parity',
      );
      assertEqual(
        ctrlArm.conversions,
        httpExpArms.get('control')?.conversions,
        'MCP vs HTTP control conversions parity',
      );
      assertEqual(
        treatArm.exposures,
        httpExpArms.get('treatment')?.exposures,
        'MCP vs HTTP treatment exposures parity',
      );
      assertEqual(
        treatArm.conversions,
        httpExpArms.get('treatment')?.conversions,
        'MCP vs HTTP treatment conversions parity',
      );

      // list_sessions
      const sessionsCall = await client.callTool(
        'list_sessions',
        buildMcpToolArgs(tools.get('list_sessions'), {}, proj.projectId),
      );
      const sessionsJson = parseMcpToolJson(sessionsCall, 'MCP list_sessions');
      const sessionsList = extractArray(
        sessionsJson,
        ['sessions', 'replays', 'items', 'data', 'results'],
        'mcp sessions',
      );
      assert(
        sessionsList.some(
          (s) =>
            extractOptionalString(asRecord(s, 'session'), ['session_id', 'id']) === frame.sessionId,
        ),
        `MCP list_sessions must include session ${frame.sessionId}`,
      );

      // get_server_health
      const healthCall = await client.callTool(
        'get_server_health',
        buildMcpToolArgs(tools.get('get_server_health'), {}, proj.projectId),
      );
      const healthJson = parseMcpToolJson(healthCall, 'MCP get_server_health');
      const telemetry = extractHealthTelemetry(healthJson, 'MCP get_server_health');
      assertInRange(telemetry.rssBytes, 1, 150 * 1024 * 1024 - 1, 'MCP health RSS < 150 MiB');
      assertInRange(telemetry.projectedMonthlyCostUsd, 0.01, 4.9999, 'MCP health cost < $5/mo');
    },
  },
  {
    id: 'T1-FA11-05',
    name: 'Stdio CLI transport (ratata-server mcp-stdio) completes initialize, tools/list, and run_readonly_sql over SQLite',
    description:
      'Seeds 3 stdio_ping events on an isolated server, spawns ratata-server mcp-stdio against its SQLite dataDir, verifies all 8 tools, runs SQL aggregation, and closes cleanly.',
    tier: 1,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true, isolatedServer: true },
    tags: ['mcp', 'stdio', 'cli', 'sql'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa11-05');
      const userId = uniqueId('stdio_usr');

      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({ event: 'stdio_ping', distinct_id: userId, properties: { channel: 'cli_stdio', score: 7 } }),
          makeEvent({ event: 'stdio_ping', distinct_id: userId, properties: { channel: 'cli_stdio', score: 7 } }),
          makeEvent({ event: 'stdio_ping', distinct_id: userId, properties: { channel: 'cli_stdio', score: 7 } }),
        ],
        { context: 'T1-FA11-05 seed' },
      );

      const sql =
        "SELECT event_name, COUNT(*) AS cnt, SUM(CAST(json_extract(props_json, '$.score') AS INTEGER)) AS total_score FROM events_v WHERE event_name = 'stdio_ping' GROUP BY event_name";

      // Confirm committed to SQLite WAL before spawning stdio reader
      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(proj.projectId, { sql }, proj.adminAuth);
          const q = assertSqlQueryResponse(res, 'T1-FA11-05 WAL flush poll');
          return q.rows.length === 1
            ? Number(getSqlCell(q.columns, q.rows[0], 'cnt', 'cnt'))
            : 0;
        },
        (cnt) => cnt === 3,
        {
          signal: ctx.signal,
          description: '3 stdio_ping events committed to SQLite WAL',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const stdio = ctx.mcpStdio({ projectId: proj.projectId });
      const initRes = await stdio.connect();
      assert(
        typeof initRes.protocolVersion === 'string' && initRes.protocolVersion.trim().length > 0,
        'mcp-stdio initialize protocolVersion must be non-empty',
      );
      assert(
        typeof initRes.serverInfo.name === 'string' && initRes.serverInfo.name.trim().length > 0,
        'mcp-stdio initialize serverInfo.name must be non-empty',
      );

      const tools = await stdio.listTools();
      const byName = indexTools(tools);
      for (const reqTool of REQUIRED_MCP_TOOLS) {
        assertDefined(byName.get(reqTool), `mcp-stdio tools/list must expose "${reqTool}"`);
      }

      const sqlCall = await stdio.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(byName.get('run_readonly_sql'), { sql }, proj.projectId),
      );
      const sqlJson = asRecord(
        parseMcpToolJson(sqlCall, 'mcp-stdio run_readonly_sql'),
        'mcp-stdio sql result',
      );
      const columns = extractArray(sqlJson, ['columns'], 'stdio columns').map(String);
      const rows = extractArray(sqlJson, ['rows'], 'stdio rows');
      assertEqual(rows.length, 1, 'mcp-stdio SQL returns 1 aggregated row');
      assertEqual(
        getSqlCell(columns, rows[0], 'event_name', 'stdio.event_name'),
        'stdio_ping',
        'stdio event_name',
      );
      assertEqual(Number(getSqlCell(columns, rows[0], 'cnt', 'stdio.cnt')), 3, 'stdio cnt=3');
      assertEqual(
        Number(getSqlCell(columns, rows[0], 'total_score', 'stdio.total_score')),
        21,
        'stdio total_score=21',
      );

      await stdio.close();
    },
  },
];
