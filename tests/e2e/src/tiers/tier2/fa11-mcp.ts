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
  parseSseEvents,
  type McpClient,
  type McpToolCallResult,
  type McpToolDefinition,
} from '../../harness/mcp-client.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  buildMcpToolArgs,
  extractHealthTelemetry,
  extractString,
  getSqlCell,
  ingestBatch,
  makeEvent,
  parseMcpToolJson,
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

function indexTools(tools: readonly McpToolDefinition[]): Map<string, McpToolDefinition> {
  return new Map(tools.map((t) => [t.name, t]));
}

function extractToolResultText(res: McpToolCallResult): string {
  return res.content
    .map((c) => c.text ?? '')
    .join(' ')
    .trim();
}

async function assertMcpToolCallRejected(
  client: McpClient,
  toolName: string,
  args: Readonly<Record<string, unknown>>,
  label: string,
  forbiddenSecrets?: readonly string[],
): Promise<void> {
  let result: McpToolCallResult;
  try {
    result = await client.callTool(toolName, args);
  } catch (err) {
    if (err instanceof McpJsonRpcError) {
      assert(
        Number.isInteger(err.rpcError.code) && err.rpcError.code < 0,
        `[${label}] Expected negative integer JSON-RPC error code, got ${String(err.rpcError.code)}`,
      );
      if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
        assertZeroLeakBytes(
          Buffer.from(JSON.stringify(err.rpcError), 'utf8'),
          forbiddenSecrets,
          `${label} rpcError`,
        );
      }
      return;
    }
    if (err instanceof McpHttpError) {
      if (err.status !== 400 && err.status !== 403 && err.status !== 422) {
        throw new E2EAssertionError(
          'MCP_UNEXPECTED_HTTP_ERROR',
          `[${label}] MCP tool call failed with unexpected HTTP ${err.status}: ${err.body.slice(0, 300)}`,
          { actual: err.status },
        );
      }
      if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
        assertZeroLeakBytes(Buffer.from(err.body, 'utf8'), forbiddenSecrets, `${label} httpError`);
      }
      return;
    }
    throw err;
  }

  if (result.isError !== true) {
    throw new E2EAssertionError(
      'MCP_TOOL_SHOULD_HAVE_FAILED',
      `[${label}] Expected MCP tool "${toolName}" to return isError=true or JSON-RPC error, but it succeeded: ${JSON.stringify(result).slice(0, 300)}`,
      { actual: result },
    );
  }
  assert(
    extractToolResultText(result).length > 0,
    `[${label}] MCP isError=true result must include non-empty diagnostic text`,
  );
  if (forbiddenSecrets !== undefined && forbiddenSecrets.length > 0) {
    assertZeroLeakBytes(
      Buffer.from(JSON.stringify(result), 'utf8'),
      forbiddenSecrets,
      `${label} toolResult`,
    );
  }
}

function assertJsonRpcOrHttp400Rejected(
  res: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  },
  allowedHttpStatuses: readonly number[],
  allowedRpcCodes: readonly number[],
  label: string,
): void {
  assert(res.status !== 500, `[${label}] MCP server must NEVER return HTTP 500 (body: ${res.body.slice(0, 200)})`);
  if (allowedHttpStatuses.includes(res.status)) {
    return;
  }
  if (res.status !== 200) {
    throw new E2EAssertionError(
      'MCP_INVALID_ERROR_STATUS',
      `[${label}] Expected HTTP ${allowedHttpStatuses.join('/')} or 200 with JSON-RPC error, got HTTP ${res.status}: ${res.body.slice(0, 250)}`,
      { expected: [...allowedHttpStatuses, 200], actual: res.status },
    );
  }

  const contentType = (res.headers['content-type'] ?? '').toLowerCase();
  let parsedMsg: unknown;
  if (contentType.includes('text/event-stream')) {
    const sseEvents = parseSseEvents(res.body);
    const dataEvent = sseEvents.find((e) => e.data.trim() !== '');
    assertDefined(dataEvent, `[${label}] SSE 200 response must contain a JSON-RPC error event`);
    parsedMsg = JSON.parse(dataEvent.data) as unknown;
  } else {
    parsedMsg = JSON.parse(res.body) as unknown;
  }

  const obj = asRecord(parsedMsg, `${label} JSON-RPC response`);
  assert(
    obj['result'] === undefined,
    `[${label}] Invalid JSON-RPC request must not return a result`,
  );
  const rpcErr = asRecord(obj['error'], `${label} JSON-RPC error`);
  const code = rpcErr['code'];
  assert(
    typeof code === 'number' && allowedRpcCodes.includes(code),
    `[${label}] Expected JSON-RPC error code in [${allowedRpcCodes.join(', ')}], got ${String(code)}`,
  );
}

export const fa11McpTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA11-01',
    name: 'MCP auth rejection (missing auth, invalid token, public key rat_pk_*, revoked rat_mcp_*)',
    description:
      'Probes POST /mcp and GET /mcp SSE with missing auth, unknown/garbage bearer tokens, valid public rat_pk_* via Bearer and X-Ratata-Api-Key, and a freshly revoked rat_mcp_* key, asserting 401/403 on all probes while valid rat_mcp_* connects cleanly.',
    tier: 2,
    featureArea: 'FA-11',
    projectFeatures: [11, 18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'auth', 'security', 'isolation'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa11-01');

      // Provision and immediately revoke a disposable rat_mcp_* key
      const createMcpRes = await ctx.http.createKey(
        proj.projectId,
        { name: 'disposable-mcp', kind: 'mcp', type: 'mcp', scope: 'mcp' },
        proj.adminAuth,
      );
      assertStatus(createMcpRes, [200, 201], 'create disposable mcp key');
      const createdMcpObj = asRecord(createMcpRes.json, 'disposable mcp key');
      const disposableMcpId = extractString(createdMcpObj, ['id', 'key_id'], 'disposableMcpId', {
        allowNumericId: true,
      });
      const revokedMcpKey = extractString(
        createdMcpObj,
        ['key', 'raw_key', 'token', 'api_key', 'secret'],
        'revokedMcpKey',
      );
      const delRes = await ctx.http.deleteKey(proj.projectId, disposableMcpId, proj.adminAuth);
      assertStatus(delRes, [200, 204], 'revoke disposable mcp key');

      const initBody = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'ratata-e2e-auth-probe', version: '1.0.0' },
        },
      });

      const probes: readonly {
        readonly label: string;
        readonly bearerToken?: string;
        readonly overrideHeaders?: Readonly<Record<string, string>>;
      }[] = [
        { label: 'no Authorization header', bearerToken: undefined },
        {
          label: 'unknown rat_mcp_* token',
          bearerToken: 'rat_mcp_00000000000000000000000000000000',
        },
        { label: 'garbage Bearer token', bearerToken: 'totally-invalid-garbage' },
        { label: 'public rat_pk_* via Bearer', bearerToken: proj.publicKey },
        {
          label: 'public rat_pk_* via X-Ratata-Api-Key',
          bearerToken: undefined,
          overrideHeaders: { 'X-Ratata-Api-Key': proj.publicKey },
        },
        { label: 'revoked rat_mcp_* token', bearerToken: revokedMcpKey },
      ];

      for (const probe of probes) {
        const client = ctx.mcpHttp({ bearerToken: probe.bearerToken });
        const res = await client.rawHttpPost(initBody, probe.overrideHeaders);
        assert(
          res.status === 401 || res.status === 403,
          `[T2-FA11-01 ${probe.label}] Expected HTTP 401 or 403 on POST /mcp, got ${res.status}: ${res.body.slice(0, 200)}`,
        );
      }

      // Unauthenticated GET /mcp SSE probe -> 401/403/405 (NEVER 200)
      const unauthSseClient = ctx.mcpHttp({ bearerToken: undefined });
      const sseRes = await unauthSseClient.openGetSseStream();
      await sseRes.body?.cancel().catch(() => undefined);
      assert(
        sseRes.status === 401 || sseRes.status === 403 || sseRes.status === 405,
        `Unauthenticated GET /mcp SSE must return 401/403/405 (never 200), got ${sseRes.status}`,
      );

      // Positive control: valid proj.mcpKey connects and lists all >= 8 tools
      const validClient = ctx.mcpHttp({ bearerToken: proj.mcpKey });
      await validClient.connect();
      const tools = await validClient.listTools();
      assert(tools.length >= 8, `Expected >= 8 MCP tools with valid rat_mcp_*, got ${tools.length}`);
    },
  },
  {
    id: 'T2-FA11-02',
    name: 'MCP run_readonly_sql enforces full Datasette guardrails & zero secret leakage',
    description:
      'Invokes MCP run_readonly_sql over Streamable HTTP with 11 write, DDL, ATTACH, PRAGMA, secret-table, obfuscated-CTE, and multi-statement SQL attacks, asserting tool/RPC rejection and zero secret/hash leaks, then confirms sentinel events stay intact.',
    tier: 2,
    featureArea: 'FA-11',
    projectFeatures: [17, 18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'sql', 'security', 'secrets'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa11-02');
      const sentinels = [1, 2].map((idx) =>
        makeEvent({
          event: 'mcp_sql_guard_sentinel',
          distinct_id: uniqueId('mcp_u'),
          timestamp: recentPastIso(15 - idx),
          properties: { idx },
        }),
      );
      await ingestBatch(ctx, proj, sentinels, { context: 'T2-FA11-02 seed sentinels' });
      await waitForEventUuids(
        ctx,
        proj,
        sentinels.map((e) => e.uuid),
      );

      const client = ctx.mcpHttp({ bearerToken: proj.mcpKey });
      await client.connect();
      const tools = indexTools(await client.listTools());
      const sqlToolDef = tools.get('run_readonly_sql');
      assertDefined(sqlToolDef, 'run_readonly_sql tool must exist');

      const canaries = buildSecretCanaries(proj, ctx.server.adminPassword);

      const attackSqls = [
        'DELETE FROM events',
        'DROP TABLE persons',
        "INSERT INTO persons (id) VALUES ('mcp_evil')",
        "ATTACH DATABASE '/tmp/mcp_pwn.db' AS pwn",
        'PRAGMA query_only = 0',
        'SELECT * FROM api_keys',
        'SELECT * FROM admin_users',
        'SELECT * FROM admin_sessions',
        'SELECT * FROM warehouse_sources',
        '/* obf */ WITH s AS (SELECT * FROM API_KEYS) SELECT * FROM s',
        'SELECT 1; DELETE FROM persons;',
      ] as const;

      for (const sql of attackSqls) {
        await assertMcpToolCallRejected(
          client,
          'run_readonly_sql',
          buildMcpToolArgs(sqlToolDef, { sql }, proj.projectId),
          `T2-FA11-02 "${sql}"`,
          canaries,
        );
      }

      // Post-integrity & session health check on same client
      const verifyCall = await client.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(
          sqlToolDef,
          { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'mcp_sql_guard_sentinel'" },
          proj.projectId,
        ),
      );
      const parsed = asRecord(parseMcpToolJson(verifyCall, 'T2-FA11-02 post-check'), 'post-check');
      const cols = parsed['columns'];
      const rows = parsed['rows'];
      assert(Array.isArray(cols) && Array.isArray(rows) && rows.length >= 1, 'valid SQL result');
      assertEqual(
        Number(getSqlCell(cols as string[], rows[0], 'cnt', 'mcp sentinel cnt')),
        2,
        'both sentinel events remain intact after MCP SQL attack suite',
      );
    },
  },
  {
    id: 'T2-FA11-03',
    name: 'MCP unknown tool & invalid arguments error handling without crashing /mcp',
    description:
      'Invokes a nonexistent MCP tool and 6 invalid/missing/wrong-type argument payloads on run_readonly_sql, run_funnel_query, and get_experiment_results, asserting structured MCP/JSON-RPC errors without 500s and healthy get_server_health recovery on the same session.',
    tier: 2,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'errors', 'validation', 'resilience'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa11-03');
      const client = ctx.mcpHttp({ bearerToken: proj.mcpKey });
      await client.connect();
      const tools = indexTools(await client.listTools());

      const badCalls: readonly {
        readonly label: string;
        readonly tool: string;
        readonly args: Readonly<Record<string, unknown>>;
      }[] = [
        { label: 'unknown tool drop_all_tables', tool: 'drop_all_tables', args: {} },
        { label: 'run_readonly_sql missing sql', tool: 'run_readonly_sql', args: {} },
        { label: 'run_readonly_sql wrong type sql=12345', tool: 'run_readonly_sql', args: { sql: 12345 } },
        { label: 'run_funnel_query missing steps', tool: 'run_funnel_query', args: {} },
        {
          label: 'run_funnel_query empty steps',
          tool: 'run_funnel_query',
          args: buildMcpToolArgs(tools.get('run_funnel_query'), { steps: [] }, proj.projectId),
        },
        {
          label: 'run_funnel_query wrong type steps',
          tool: 'run_funnel_query',
          args: { steps: 'not-an-array' },
        },
        {
          label: 'get_experiment_results nonexistent experiment_id',
          tool: 'get_experiment_results',
          args: buildMcpToolArgs(
            tools.get('get_experiment_results'),
            { experiment_id: 'exp_does_not_exist_999999' },
            proj.projectId,
          ),
        },
      ];

      for (const probe of badCalls) {
        await assertMcpToolCallRejected(client, probe.tool, probe.args, `T2-FA11-03 ${probe.label}`);
      }

      // Recovery on exact same client
      const healthCall = await client.callTool(
        'get_server_health',
        buildMcpToolArgs(tools.get('get_server_health'), {}, proj.projectId),
      );
      const healthJson = parseMcpToolJson(healthCall, 'T2-FA11-03 get_server_health');
      const telemetry = extractHealthTelemetry(healthJson, 'T2-FA11-03 health telemetry');
      assert(telemetry.rssBytes > 0, 'recovery get_server_health reports rssBytes > 0');
      assertInRange(
        telemetry.projectedMonthlyCostUsd,
        0.01,
        4.9999,
        'recovery get_server_health reports projected cost < $5.00/mo',
      );
    },
  },
  {
    id: 'T2-FA11-04',
    name: 'MCP malformed JSON-RPC, unknown method & missing jsonrpc: "2.0"',
    description:
      'Sends broken JSON, empty body, missing jsonrpc field, wrong jsonrpc:"1.0", and unknown method "admin/destroy" via rawHttpPost to /mcp, verifying clean HTTP 400/422 or JSON-RPC error codes (never 500) across both JSON and SSE, plus clean tools/list recovery.',
    tier: 2,
    featureArea: 'FA-11',
    projectFeatures: [18],
    requirements: { requiresServer: true },
    tags: ['mcp', 'jsonrpc', 'protocol', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa11-04');
      const client = ctx.mcpHttp({ bearerToken: proj.mcpKey });
      await client.connect();

      const probes: readonly {
        readonly label: string;
        readonly rawBody: string;
        readonly allowedHttp: readonly number[];
        readonly allowedRpc: readonly number[];
      }[] = [
        {
          label: 'broken JSON',
          rawBody: '{not valid json',
          allowedHttp: [400, 422],
          allowedRpc: [-32700, -32600],
        },
        {
          label: 'empty body',
          rawBody: '',
          allowedHttp: [400, 422],
          allowedRpc: [-32700, -32600],
        },
        {
          label: 'missing jsonrpc: "2.0"',
          rawBody: JSON.stringify({ id: 10, method: 'tools/list', params: {} }),
          allowedHttp: [400, 422],
          allowedRpc: [-32600, -32700],
        },
        {
          label: 'wrong jsonrpc: "1.0"',
          rawBody: JSON.stringify({ jsonrpc: '1.0', id: 11, method: 'tools/list', params: {} }),
          allowedHttp: [400, 422],
          allowedRpc: [-32600, -32700],
        },
        {
          label: 'unknown method admin/destroy',
          rawBody: JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'admin/destroy', params: {} }),
          allowedHttp: [400, 404, 405],
          allowedRpc: [-32601, -32600],
        },
      ];

      for (const probe of probes) {
        const res = await client.rawHttpPost(probe.rawBody);
        assertJsonRpcOrHttp400Rejected(
          res,
          probe.allowedHttp,
          probe.allowedRpc,
          `T2-FA11-04 ${probe.label}`,
        );
      }

      // Clean tools/list recovery on same client
      const tools = await client.listTools();
      assert(tools.length >= 8, `Expected >= 8 tools on recovery listTools(), got ${tools.length}`);
    },
  },
  {
    id: 'T2-FA11-05',
    name: 'MCP stdio error resilience (ratata-server mcp-stdio)',
    description:
      'Spawns ratata-server mcp-stdio on an isolated server dataDir, fires DDL/secret-table/ATTACH SQL attacks, an unknown tool, and an unknown JSON-RPC method on the SAME live stdio process without crashing it, and verifies live recovery queries.',
    tier: 2,
    featureArea: 'FA-11',
    projectFeatures: [17, 18],
    requirements: { requiresServer: true, isolatedServer: true },
    tags: ['mcp', 'stdio', 'cli', 'security', 'resilience'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa11-05');
      const sentinel = makeEvent({
        event: 'stdio_err_sentinel',
        distinct_id: uniqueId('stdio_u'),
        timestamp: recentPastIso(5),
      });
      await ingestBatch(ctx, proj, [sentinel], { context: 'T2-FA11-05 seed sentinel' });
      await waitForEventUuids(ctx, proj, [sentinel.uuid]);

      // Confirm WAL flush visible via SQL Console before spawning mcp-stdio
      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'stdio_err_sentinel'" },
            proj.adminAuth,
          );
          if (res.status !== 200) return 0;
          const parsed = assertSqlQueryResponse(res, 'pre-stdio sentinel check');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'cnt'));
        },
        (cnt) => cnt === 1,
        { signal: ctx.signal, description: 'sentinel flushed before mcp-stdio', timeoutMs: 6_000, intervalMs: 100 },
      );

      const stdio = ctx.mcpStdio({ projectId: proj.projectId });
      await stdio.connect();
      const tools = indexTools(await stdio.listTools());
      const sqlToolDef = tools.get('run_readonly_sql');
      assertDefined(sqlToolDef, 'run_readonly_sql on mcp-stdio');
      const canaries = buildSecretCanaries(proj, ctx.server.adminPassword);

      // 1-4. Adversarial SQL probes over stdio
      await assertMcpToolCallRejected(
        stdio,
        'run_readonly_sql',
        buildMcpToolArgs(sqlToolDef, { sql: 'DROP TABLE persons' }, proj.projectId),
        'T2-FA11-05 stdio DROP TABLE',
      );
      await assertMcpToolCallRejected(
        stdio,
        'run_readonly_sql',
        buildMcpToolArgs(sqlToolDef, { sql: 'SELECT * FROM admin_users' }, proj.projectId),
        'T2-FA11-05 stdio admin_users',
        canaries,
      );
      await assertMcpToolCallRejected(
        stdio,
        'run_readonly_sql',
        buildMcpToolArgs(sqlToolDef, { sql: 'SELECT * FROM api_keys' }, proj.projectId),
        'T2-FA11-05 stdio api_keys',
        canaries,
      );
      await assertMcpToolCallRejected(
        stdio,
        'run_readonly_sql',
        buildMcpToolArgs(sqlToolDef, { sql: "ATTACH DATABASE '/tmp/stdio_pwn.db' AS pwn" }, proj.projectId),
        'T2-FA11-05 stdio ATTACH',
      );

      // 5. Unknown tool
      await assertMcpToolCallRejected(
        stdio,
        'nonexistent_stdio_tool',
        {},
        'T2-FA11-05 stdio unknown tool',
      );

      // 6. Unknown JSON-RPC method
      const unknownMethodResp = await stdio.rawRequest('admin/destroy', {});
      assertDefined(unknownMethodResp.error, 'unknown stdio method must return JSON-RPC error');
      assert(
        unknownMethodResp.error.code < 0,
        `expected negative JSON-RPC error code, got ${unknownMethodResp.error.code}`,
      );

      // Live recovery on exact same stdio handle
      const okCall = await stdio.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(sqlToolDef, { sql: 'SELECT 1 AS ok' }, proj.projectId),
      );
      const okJson = asRecord(parseMcpToolJson(okCall, 'T2-FA11-05 stdio SELECT 1'), 'stdio SELECT 1');
      assert(
        Array.isArray(okJson['columns']) &&
          Array.isArray(okJson['rows']) &&
          okJson['rows'].length >= 1,
        `stdio SELECT 1 must return columns and >= 1 row, got ${JSON.stringify(okJson)}`,
      );
      assertEqual(
        Number(getSqlCell(okJson['columns'] as string[], okJson['rows'][0], 'ok', 'ok')),
        1,
        'stdio process stayed alive and returned ok === 1',
      );

      const cntCall = await stdio.callTool(
        'run_readonly_sql',
        buildMcpToolArgs(
          sqlToolDef,
          { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'stdio_err_sentinel'" },
          proj.projectId,
        ),
      );
      const cntJson = asRecord(parseMcpToolJson(cntCall, 'T2-FA11-05 stdio sentinel'), 'stdio sentinel');
      assert(
        Array.isArray(cntJson['columns']) &&
          Array.isArray(cntJson['rows']) &&
          cntJson['rows'].length >= 1,
        `stdio sentinel query must return columns and >= 1 row, got ${JSON.stringify(cntJson)}`,
      );
      assertEqual(
        Number(
          getSqlCell(
            cntJson['columns'] as string[],
            cntJson['rows'][0],
            'cnt',
            'sentinel cnt',
          ),
        ),
        1,
        'sentinel event intact after stdio DROP TABLE attempt',
      );

      await stdio.close();
    },
  },
];
