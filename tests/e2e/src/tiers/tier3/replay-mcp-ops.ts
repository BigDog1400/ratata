import {
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertJsonObject,
  assertMatch,
  assertMonotonicNonDecreasing,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import { RatataHttpClient, type AdminAuth } from '../../harness/http-client.js';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  McpHttpError,
} from '../../harness/mcp-client.js';
import {
  RtrpCaptureMode,
  RtrpCompression,
  RtrpOrientation,
  RtrpPlatform,
  buildGoldenWebRrwebFrame,
  buildMultiChunkSession,
  decodeRtrpStream,
  encodeRtrpFrame,
  generateUuidV7,
  inspectRpackObject,
  inspectRtrpHeader,
} from '../../harness/rtrp.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  buildMcpToolArgs,
  extractArray,
  extractEventsPage,
  extractGroupsPage,
  extractHealthTelemetry,
  extractNumber,
  extractOptionalNumber,
  extractOptionalString,
  extractPersonsPage,
  getSqlCell,
  ingestBatch,
  isoOffsetMs,
  isoUtcDate,
  makeEvent,
  mapConcurrent,
  parseMcpToolJson,
  parseTimestampMs,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
  waitForGroup,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';
import {
  assertFlagEvalResponse,
  extractCreatedExperimentId,
  extractCreatedKey,
  extractFunnelStepCounts,
  indexTools,
  instantiateSdkClient,
  makeHighEntropySafeAscii,
  parseExperimentResults,
  parseMcpExperimentArms,
} from './shared.js';

const BUDGET_150_MIB = 150 * 1024 * 1024;

function isWebPlatform(raw: unknown): boolean {
  if (raw === RtrpPlatform.Web) return true;
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    return lower === 'web' || lower === '3';
  }
  return false;
}

function isMobilePlatform(raw: unknown): boolean {
  if (
    raw === RtrpPlatform.Android ||
    raw === RtrpPlatform.Ios ||
    raw === RtrpPlatform.RnAndroid ||
    raw === RtrpPlatform.RnIos
  ) {
    return true;
  }
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    return (
      lower === 'android' ||
      lower === 'ios' ||
      lower === 'rn_android' ||
      lower === 'rn_ios' ||
      lower === 'mobile' ||
      lower === '1' ||
      lower === '2' ||
      lower === '4' ||
      lower === '5'
    );
  }
  return false;
}

function extractSessionDurationMs(rec: Readonly<Record<string, unknown>>): number | undefined {
  const directMs = extractOptionalNumber(rec, ['duration_ms', 'durationMs']);
  if (directMs !== undefined) return directMs;
  const directSec = extractOptionalNumber(rec, ['duration_seconds', 'duration_s', 'duration']);
  if (directSec !== undefined) return directSec > 100 ? directSec : directSec * 1_000;
  const startRaw = rec['start_ts_ms'] ?? rec['base_ts_ms'] ?? rec['start_time'] ?? rec['started_at'];
  const endRaw = rec['end_ts_ms'] ?? rec['end_time'] ?? rec['ended_at'];
  if (startRaw !== undefined && endRaw !== undefined) {
    const startMs = parseTimestampMs(startRaw, 'session.start');
    const endMs = parseTimestampMs(endRaw, 'session.end');
    return Math.max(0, endMs - startMs);
  }
  return undefined;
}

export const tier3ReplayMcpOpsTests: readonly E2ETestCase[] = [
  {
    id: 'T3-10',
    name: 'Live product events + Web/Mobile RTRP session replay synchronized event timeline (FA-09 + FA-01)',
    description:
      'Ingests 2-chunk Web and 2-chunk Mobile RTRP v1 replay sessions alongside correlated $session_id product events and an unrelated noise session, verifying /meta, strict /stream decoding, and isolated monotonic /events timelines.',
    tier: 3,
    featureArea: 'FA-09',
    featureAreas: ['FA-09', 'FA-01'],
    projectFeatures: [3, 6, 15, 16, 22, 25],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['tier3', 'cross-feature', 'replay', 'rtrp', 'events', 'timeline'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-10-replay-timeline');
      const nowMs = Date.now();
      const webBase = nowMs - 25_000;
      const mobBase = nowMs - 15_000;

      const webChunks = buildMultiChunkSession(2, {
        mode: 'web',
        baseTsMs: webBase,
        compression: RtrpCompression.Gzip,
      });
      const mobChunks = buildMultiChunkSession(2, {
        mode: 'mobile',
        baseTsMs: mobBase,
        compression: RtrpCompression.DeflateRaw,
      });

      const webSid = webChunks[0]?.sessionId;
      const mobSid = mobChunks[0]?.sessionId;
      assertDefined(webSid, 'webSid');
      assertDefined(mobSid, 'mobSid');
      const noiseSid = generateUuidV7(nowMs - 5_000);

      for (const chunk of [...webChunks, ...mobChunks]) {
        const res = await ctx.http.ingestReplay(chunk.bytes, {
          apiKey: proj.publicKey,
          contentType: 'application/vnd.ratata.rtrp+bin',
          idempotencyKey: `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
        });
        assertStatus(res, 202, `T3-10 ingest replay chunk ${chunk.sessionId}:${chunk.chunkSeq}`);
      }

      const webEvTimestamps = [webBase + 500, webBase + 2_000, webBase + 3_500] as const;
      const mobEvTimestamps = [mobBase + 800, mobBase + 2_200] as const;

      const productEvents = [
        makeEvent({
          event: '$pageview',
          distinct_id: 'web_replay_user',
          timestamp: new Date(webEvTimestamps[0]).toISOString(),
          properties: { $session_id: webSid, $pathname: '/pricing' },
        }),
        makeEvent({
          event: 'add_to_cart',
          distinct_id: 'web_replay_user',
          timestamp: new Date(webEvTimestamps[1]).toISOString(),
          properties: { $session_id: webSid, sku: 'pro_plan' },
        }),
        makeEvent({
          event: 'checkout_submitted',
          distinct_id: 'web_replay_user',
          timestamp: new Date(webEvTimestamps[2]).toISOString(),
          properties: { $session_id: webSid, total: 199 },
        }),
        makeEvent({
          event: '$screen',
          distinct_id: 'mob_replay_user',
          timestamp: new Date(mobEvTimestamps[0]).toISOString(),
          properties: { $session_id: mobSid, $screen_name: 'CartScreen' },
        }),
        makeEvent({
          event: 'tap_pay_button',
          distinct_id: 'mob_replay_user',
          timestamp: new Date(mobEvTimestamps[1]).toISOString(),
          properties: { $session_id: mobSid },
        }),
        makeEvent({
          event: 'noise_other_session_ev',
          distinct_id: 'noise_user',
          timestamp: new Date(nowMs - 5_000).toISOString(),
          properties: { $session_id: noiseSid },
        }),
      ];

      await ingestBatch(ctx, proj, productEvents, { context: 'T3-10 product events' });
      await waitForEventUuids(
        ctx,
        proj,
        productEvents.map((e) => e.uuid),
      );

      const verifySession = async (opts: {
        readonly label: string;
        readonly sid: string;
        readonly expectedMode: number;
        readonly expectedEvents: readonly string[];
        readonly expectedTimestamps: readonly number[];
        readonly forbiddenEvents: readonly string[];
      }): Promise<void> => {
        const metaRes = await ctx.http.getReplayMeta(proj.projectId, opts.sid, proj.adminAuth);
        assertStatus(metaRes, 200, `T3-10 ${opts.label} /meta`);
        const metaObj = assertJsonObject(metaRes, `T3-10 ${opts.label} /meta`);
        assertEqual(
          extractOptionalString(metaObj, ['session_id', 'id']),
          opts.sid,
          `${opts.label} meta session_id`,
        );
        const chunkCount = extractOptionalNumber(metaObj, ['chunk_count', 'chunks', 'segments']);
        if (chunkCount !== undefined) {
          assert(chunkCount >= 2, `${opts.label} chunk_count >= 2, got ${chunkCount}`);
        }

        const streamRes = await ctx.http.getReplayStream(proj.projectId, opts.sid, proj.adminAuth);
        assertStatus(streamRes, 200, `T3-10 ${opts.label} /stream`);
        const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
        assertEqual(decoded.frames.length, 2, `${opts.label} decoded 2 chunks`);
        assertEqual(
          decoded.frames.map((f) => f.frame.header.chunkSeq),
          [0, 1],
          `${opts.label} chunk_seq [0, 1]`,
        );
        for (const entry of decoded.frames) {
          const slice = streamRes.rawBody.subarray(
            entry.byteOffset,
            entry.byteOffset + entry.byteLength,
          );
          assertEqual(inspectRtrpHeader(slice).crc32Valid, true, `${opts.label} valid CRC-32`);
          assertEqual(
            entry.frame.header.flags.captureMode,
            opts.expectedMode,
            `${opts.label} captureMode`,
          );
          assertEqual(entry.frame.privacyViolations.length, 0, `${opts.label} zero privacy violations`);
        }

        const timeline = await pollUntil(
          async () => {
            const evRes = await ctx.http.getReplayEvents(proj.projectId, opts.sid, proj.adminAuth);
            assertStatus(evRes, 200, `T3-10 ${opts.label} /events`);
            return extractArray(
              evRes.json,
              ['events', 'items', 'timeline', 'results', 'data'],
              `${opts.label} /events`,
            );
          },
          (arr) => arr.length >= opts.expectedEvents.length,
          {
            signal: ctx.signal,
            description: `${opts.label} synced /events timeline (${opts.expectedEvents.length} events)`,
            timeoutMs: 6_000,
            intervalMs: 100,
          },
        );

        assertEqual(
          timeline.length,
          opts.expectedEvents.length,
          `${opts.label} exact timeline event count (strict session isolation)`,
        );

        const names: string[] = [];
        const tsList: number[] = [];
        for (let i = 0; i < timeline.length; i++) {
          const rec = asRecord(timeline[i], `${opts.label}.events[${i}]`);
          const name = extractOptionalString(rec, ['event', 'event_name']);
          assertDefined(name, `${opts.label}.events[${i}] event name`);
          names.push(name);
          const rawTs = rec['timestamp'] ?? rec['ts_ms'] ?? rec['ts'];
          assertDefined(rawTs, `${opts.label}.events[${i}] timestamp`);
          tsList.push(parseTimestampMs(rawTs, `${opts.label}.events[${i}].ts`));
        }

        assertMonotonicNonDecreasing(tsList, `${opts.label} timeline timestamps`);
        assertEqual(names, [...opts.expectedEvents], `${opts.label} exact ordered event names`);
        for (const forbidden of opts.forbiddenEvents) {
          assert(!names.includes(forbidden), `${opts.label} must exclude cross-session "${forbidden}"`);
        }
        for (let i = 0; i < opts.expectedTimestamps.length; i++) {
          const expectedTs = opts.expectedTimestamps[i];
          const actualTs = tsList[i];
          assertDefined(expectedTs, `expectedTs[${i}]`);
          assertDefined(actualTs, `actualTs[${i}]`);
          assertCloseTo(actualTs, expectedTs, 2_000, `${opts.label} event[${i}] timestamp sync`);
        }
      };

      await verifySession({
        label: 'web',
        sid: webSid,
        expectedMode: RtrpCaptureMode.WebRrwebNdjson,
        expectedEvents: ['$pageview', 'add_to_cart', 'checkout_submitted'],
        expectedTimestamps: webEvTimestamps,
        forbiddenEvents: ['$screen', 'tap_pay_button', 'noise_other_session_ev'],
      });

      await verifySession({
        label: 'mobile',
        sid: mobSid,
        expectedMode: RtrpCaptureMode.MobileWireframe,
        expectedEvents: ['$screen', 'tap_pay_button'],
        expectedTimestamps: mobEvTimestamps,
        forbiddenEvents: ['$pageview', 'add_to_cart', 'checkout_submitted', 'noise_other_session_ev'],
      });
    },
  },
  {
    id: 'T3-11',
    name: 'Session replay ingestion immediately discoverable by AI agent via MCP list_sessions (FA-09 + FA-11)',
    description:
      'Ingests multi-chunk Web and Mobile RTRP v1 replay sessions and verifies MCP list_sessions returns both session IDs with accurate Web vs Mobile platform differentiation and positive duration matching HTTP /replays/:sid/meta.',
    tier: 3,
    featureArea: 'FA-09',
    featureAreas: ['FA-09', 'FA-11'],
    projectFeatures: [3, 15, 16, 18, 22],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['tier3', 'cross-feature', 'replay', 'mcp', 'list-sessions'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-11-replay-mcp');
      const nowMs = Date.now();

      const webChunks = buildMultiChunkSession(2, {
        mode: 'web',
        baseTsMs: nowMs - 20_000,
        chunkDurationMs: 2_500,
        compression: RtrpCompression.Gzip,
      });
      const mobChunks = buildMultiChunkSession(2, {
        mode: 'mobile',
        baseTsMs: nowMs - 12_000,
        chunkDurationMs: 2_500,
        compression: RtrpCompression.DeflateRaw,
      });
      const webSid = webChunks[0]?.sessionId;
      const mobSid = mobChunks[0]?.sessionId;
      assertDefined(webSid, 'webSid');
      assertDefined(mobSid, 'mobSid');

      for (const chunk of [...webChunks, ...mobChunks]) {
        const res = await ctx.http.ingestReplay(chunk.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
        });
        assertStatus(res, 202, `T3-11 ingest ${chunk.sessionId}:${chunk.chunkSeq}`);
      }

      // Poll HTTP /replays until both sessions are listed
      await pollUntil(
        async () => {
          const listRes = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
          assertStatus(listRes, 200, 'T3-11 HTTP listReplays');
          const arr = extractArray(
            listRes.json,
            ['replays', 'sessions', 'items', 'data', 'results'],
            'listReplays',
          );
          return new Set(
            arr
              .map((r, i) => extractOptionalString(asRecord(r, `replays[${i}]`), ['session_id', 'id']))
              .filter((s): s is string => s !== undefined),
          );
        },
        (ids) => ids.has(webSid) && ids.has(mobSid),
        {
          signal: ctx.signal,
          description: 'HTTP /replays to list both webSid and mobSid',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const webMetaRes = await ctx.http.getReplayMeta(proj.projectId, webSid, proj.adminAuth);
      assertStatus(webMetaRes, 200, 'T3-11 web /meta');
      const webMeta = assertJsonObject(webMetaRes, 'T3-11 web /meta');

      const mobMetaRes = await ctx.http.getReplayMeta(proj.projectId, mobSid, proj.adminAuth);
      assertStatus(mobMetaRes, 200, 'T3-11 mobile /meta');
      const mobMeta = assertJsonObject(mobMetaRes, 'T3-11 mobile /meta');

      const mcp = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await mcp.connect();
      const tools = indexTools(await mcp.listTools());

      const mcpRes = await mcp.callTool(
        'list_sessions',
        buildMcpToolArgs(tools.get('list_sessions'), { limit: 50 }, proj.projectId),
      );
      const mcpJson = parseMcpToolJson(mcpRes, 'T3-11 MCP list_sessions');
      const mcpSessions = extractArray(
        mcpJson,
        ['sessions', 'replays', 'items', 'results', 'data'],
        'T3-11 MCP list_sessions',
      ).map((entry, idx) => asRecord(entry, `mcpSessions[${idx}]`));

      const mcpWeb = mcpSessions.find(
        (s) => extractOptionalString(s, ['session_id', 'id']) === webSid,
      );
      const mcpMob = mcpSessions.find(
        (s) => extractOptionalString(s, ['session_id', 'id']) === mobSid,
      );
      assertDefined(mcpWeb, `MCP list_sessions must include Web session ${webSid}`);
      assertDefined(mcpMob, `MCP list_sessions must include Mobile session ${mobSid}`);

      assert(
        isWebPlatform(mcpWeb['platform']),
        `MCP Web session platform must identify web, got ${String(mcpWeb['platform'])}`,
      );
      assert(
        isMobilePlatform(mcpMob['platform']),
        `MCP Mobile session platform must identify mobile/android, got ${String(mcpMob['platform'])}`,
      );

      const mcpWebDur = extractSessionDurationMs(mcpWeb);
      const mcpMobDur = extractSessionDurationMs(mcpMob);
      assertDefined(mcpWebDur, 'MCP Web session must report positive duration');
      assertDefined(mcpMobDur, 'MCP Mobile session must report positive duration');
      assert(mcpWebDur > 0, `MCP Web duration must be > 0, got ${mcpWebDur}`);
      assert(mcpMobDur > 0, `MCP Mobile duration must be > 0, got ${mcpMobDur}`);

      const httpWebDur = extractSessionDurationMs(webMeta);
      if (httpWebDur !== undefined) {
        assertCloseTo(mcpWebDur, httpWebDur, 1_000, 'Web duration parity HTTP <-> MCP');
      }
      const httpMobDur = extractSessionDurationMs(mobMeta);
      if (httpMobDur !== undefined) {
        assertCloseTo(mcpMobDur, httpMobDur, 1_000, 'Mobile duration parity HTTP <-> MCP');
      }
    },
  },
  {
    id: 'T3-12',
    name: 'Analytics Overview, Funnel & Experiment Results HTTP <-> MCP exact cross-transport parity (FA-11 + FA-04 + FA-06)',
    description:
      'Queries one shared 6-user funnel + experiment dataset over BOTH Admin HTTP and MCP Streamable HTTP, proving exact numeric parity for total_events (19), DAU (6), funnel [6, 4, 3], and experiment arms control=(3,1) / treatment=(3,2).',
    tier: 3,
    featureArea: 'FA-11',
    featureAreas: ['FA-11', 'FA-04', 'FA-06'],
    projectFeatures: [8, 9, 18],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'mcp', 'analytics', 'funnels', 'experiments', 'parity'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-12-http-mcp-parity');
      const flagKey = 't3_parity_flag';
      const baseMs = Date.now();
      const d0 = isoUtcDate(0, baseMs);
      const d1 = isoUtcDate(1, baseMs);

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'T3 Parity Flag',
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
      assertStatus(flagRes, [200, 201], 'T3-12 createFlag');

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'T3 Parity Experiment',
          feature_flag_key: flagKey,
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 't3_parity_purchase',
          metric_property: null,
          metric: { type: 'conversion', event_name: 't3_parity_purchase' },
          start_date: isoOffsetMs(-3_600_000, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T3-12 createExperiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T3-12 createExperiment');

      const users = ['p_u1', 'p_u2', 'p_u3', 'p_u4', 'p_u5', 'p_u6'] as const;
      const events = [
        // All 6 emit t3_parity_view (90..85s ago) and $feature_flag_called (80..75s ago)
        ...users.map((uid, idx) =>
          makeEvent({
            event: 't3_parity_view',
            distinct_id: uid,
            timestamp: recentPastIso(90 - idx, baseMs),
          }),
        ),
        ...users.map((uid, idx) =>
          makeEvent({
            event: '$feature_flag_called',
            distinct_id: uid,
            timestamp: recentPastIso(80 - idx, baseMs),
            properties: {
              $feature_flag: flagKey,
              $feature_flag_response: idx < 3 ? 'control' : 'treatment',
            },
          }),
        ),
        // 4 users emit t3_parity_cart (50..47s ago)
        ...(['p_u1', 'p_u2', 'p_u4', 'p_u5'] as const).map((uid, idx) =>
          makeEvent({
            event: 't3_parity_cart',
            distinct_id: uid,
            timestamp: recentPastIso(50 - idx, baseMs),
          }),
        ),
        // 3 users emit t3_parity_purchase (20..18s ago): 1 control (p_u1), 2 treatment (p_u4, p_u5)
        ...(['p_u1', 'p_u4', 'p_u5'] as const).map((uid, idx) =>
          makeEvent({
            event: 't3_parity_purchase',
            distinct_id: uid,
            timestamp: recentPastIso(20 - idx, baseMs),
          }),
        ),
      ];

      assertEqual(events.length, 19, 'exact 19 seeded events');
      await ingestBatch(ctx, proj, events, { context: 'T3-12 seed' });
      await waitForEventUuids(
        ctx,
        proj,
        events.map((e) => e.uuid),
      );

      // Wait for HTTP Admin API to commit exact ground truth
      const httpOverview = await pollUntil(
        async () => {
          const res = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
            date_from: d1,
            date_to: d0,
          });
          assertStatus(res, 200, 'T3-12 HTTP overview');
          const obj = assertJsonObject(res, 'T3-12 HTTP overview');
          return {
            total_events: extractNumber(
              obj,
              ['total_events', 'events_count', 'events'],
              'http overview total_events',
            ),
            dau: extractNumber(obj, ['dau'], 'http overview dau'),
          };
        },
        (ov) => ov.total_events === 19 && ov.dau === 6,
        {
          signal: ctx.signal,
          description: 'HTTP overview total_events=19, dau=6',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const httpFunnelCounts = await pollUntil(
        async () => {
          const res = await ctx.http.queryFunnels(
            proj.projectId,
            {
              steps: [
                { event: 't3_parity_view' },
                { event: 't3_parity_cart' },
                { event: 't3_parity_purchase' },
              ],
              order: 'ordered',
              window_seconds: 3_600,
              date_from: d1,
              date_to: d0,
            },
            proj.adminAuth,
          );
          assertStatus(res, 200, 'T3-12 HTTP funnel');
          return extractFunnelStepCounts(res.json, 'T3-12 HTTP funnel');
        },
        (counts) => counts.length === 3 && counts[0] === 6 && counts[1] === 4 && counts[2] === 3,
        {
          signal: ctx.signal,
          description: 'HTTP funnel [6, 4, 3]',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const httpExp = await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T3-12 HTTP experiment results');
          return parseExperimentResults(res.json, 'T3-12 HTTP experiment');
        },
        (p) => {
          const c = p.arms.get('control');
          const t = p.arms.get('treatment');
          return c?.exposures === 3 && c.conversions === 1 && t?.exposures === 3 && t.conversions === 2;
        },
        {
          signal: ctx.signal,
          description: 'HTTP experiment control=(3,1), treatment=(3,2)',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      // Query identical dataset over MCP Streamable HTTP
      const mcp = ctx.mcpHttp({
        bearerToken: proj.mcpKey,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      await mcp.connect();
      const tools = indexTools(await mcp.listTools());

      // 1. Overview parity
      const mcpOvRes = await mcp.callTool(
        'get_analytics_overview',
        buildMcpToolArgs(
          tools.get('get_analytics_overview'),
          { date_from: d1, date_to: d0 },
          proj.projectId,
        ),
      );
      const mcpOvObj = asRecord(
        parseMcpToolJson(mcpOvRes, 'T3-12 MCP overview'),
        'T3-12 MCP overview',
      );
      const mcpTotal = extractNumber(
        mcpOvObj,
        ['total_events', 'events_count', 'events'],
        'mcp overview total_events',
      );
      const mcpDau = extractNumber(mcpOvObj, ['dau'], 'mcp overview dau');
      assertEqual(mcpTotal, httpOverview.total_events, 'MCP total_events === HTTP total_events (19)');
      assertEqual(mcpDau, httpOverview.dau, 'MCP dau === HTTP dau (6)');

      // 2. Funnel parity
      const mcpFunnelRes = await mcp.callTool(
        'run_funnel_query',
        buildMcpToolArgs(
          tools.get('run_funnel_query'),
          {
            steps: ['t3_parity_view', 't3_parity_cart', 't3_parity_purchase'],
            order: 'ordered',
            window_seconds: 3_600,
            date_from: d1,
            date_to: d0,
          },
          proj.projectId,
        ),
      );
      const mcpFunnelCounts = extractFunnelStepCounts(
        parseMcpToolJson(mcpFunnelRes, 'T3-12 MCP funnel'),
        'T3-12 MCP funnel',
      );
      assertEqual(mcpFunnelCounts, httpFunnelCounts, 'MCP funnel counts === HTTP funnel [6, 4, 3]');

      // 3. Experiment results parity
      const mcpExpRes = await mcp.callTool(
        'get_experiment_results',
        buildMcpToolArgs(
          tools.get('get_experiment_results'),
          { experiment_id: expId },
          proj.projectId,
        ),
      );
      const mcpExpArms = parseMcpExperimentArms(
        parseMcpToolJson(mcpExpRes, 'T3-12 MCP experiment'),
        'T3-12 MCP experiment',
      );
      const httpCtrl = httpExp.arms.get('control');
      const httpTrt = httpExp.arms.get('treatment');
      assertDefined(httpCtrl, 'httpCtrl');
      assertDefined(httpTrt, 'httpTrt');

      assertEqual(
        mcpExpArms.get('control'),
        { key: 'control', exposures: httpCtrl.exposures, conversions: httpCtrl.conversions ?? 0 },
        'MCP control arm === HTTP control (3, 1)',
      );
      assertEqual(
        mcpExpArms.get('treatment'),
        { key: 'treatment', exposures: httpTrt.exposures, conversions: httpTrt.conversions ?? 0 },
        'MCP treatment arm === HTTP treatment (3, 2)',
      );
    },
  },
  {
    id: 'T3-13',
    name: 'Built @ratata/core SDK end-to-end capture, identify, flag reload & server analytics verification (FA-08 + FA-01 + FA-02 + FA-04 + FA-05)',
    description:
      'Loads compiled @ratata/core via sdkBridge, emits super-properties, anonymous capture, identify($set/$set_once), and post-login capture, reloads flags from live ratata-server, and asserts exact agreement across SDK flags, HTTP flag eval, Events Explorer, and Funnel [1, 1].',
    tier: 3,
    featureArea: 'FA-08',
    featureAreas: ['FA-08', 'FA-01', 'FA-02', 'FA-04', 'FA-05'],
    projectFeatures: [2, 4, 6, 7, 8, 9, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    timeoutMs: 30_000,
    tags: ['tier3', 'cross-feature', 'sdk-core', 'capture', 'identify', 'flags', 'analytics'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-13-sdk-e2e');
      const bannerFlagKey = 't3_sdk_pro_banner';
      const bannerPayload = { headline: 'Pro Unlocked', badge: 'gold' };
      const expFlagKey = 't3_sdk_exp_var';
      const expPayload = { layout: 'compact' };

      const createBannerRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: bannerFlagKey,
          name: 'SDK Pro Banner',
          active: true,
          filters: {
            groups: [
              {
                properties: [{ key: 'tier', operator: 'exact', value: 'pro', type: 'person' }],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: { true: bannerPayload },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createBannerRes, [200, 201], 'T3-13 create banner flag');

      const createExpRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: expFlagKey,
          name: 'SDK Exp Variant',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [{ key: 'beta_v2', rollout_percentage: 100 }],
            },
            payloads: { beta_v2: expPayload },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createExpRes, [200, 201], 'T3-13 create exp flag');

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey);
      const authUserId = uniqueId('sdk_auth_user');

      let callbackCount = 0;
      const unsubscribe = client.onFeatureFlags(() => {
        callbackCount += 1;
      });
      ctx.addCleanup(() => unsubscribe());

      client.register({ sdk_suite: 't3_13' });
      client.capture('t3_sdk_landing', { step: 1 });
      client.identify(authUserId, { tier: 'pro', role: 'admin' }, { origin: 'sdk_core_t3' });
      client.capture('t3_sdk_activated', { step: 2, score: 95 });
      await client.flush();

      const serverPerson = await waitForPerson(
        ctx,
        proj,
        authUserId,
        (p) => p.is_identified && p.properties['tier'] === 'pro',
      );
      assertEqual(serverPerson.properties['origin'], 'sdk_core_t3', '$set_once origin persisted');
      assertEqual(serverPerson.properties['role'], 'admin', '$set role persisted');

      if (typeof client.reloadFeatureFlags === 'function') {
        await Promise.resolve(client.reloadFeatureFlags());
      }

      await pollUntil(
        async () => {
          if (
            client.isFeatureEnabled(bannerFlagKey) !== true &&
            typeof client.reloadFeatureFlags === 'function'
          ) {
            await Promise.resolve(client.reloadFeatureFlags());
          }
          return {
            callbacks: callbackCount,
            bannerEnabled: client.isFeatureEnabled(bannerFlagKey),
            expVariant: client.getFeatureFlag(expFlagKey),
          };
        },
        (s) => s.callbacks >= 1 && s.bannerEnabled === true && s.expVariant === 'beta_v2',
        {
          signal: ctx.signal,
          description: '@ratata/core SDK onFeatureFlags callback & live flag state',
          timeoutMs: 8_000,
          intervalMs: 150,
        },
      );

      assertEqual(client.isFeatureEnabled(bannerFlagKey), true, 'SDK banner enabled');
      assertEqual(client.getFeatureFlagPayload(bannerFlagKey), bannerPayload, 'SDK banner payload');
      assertEqual(client.getFeatureFlag(expFlagKey), 'beta_v2', 'SDK multivariate variant');
      assertEqual(client.getFeatureFlagPayload(expFlagKey), expPayload, 'SDK multivariate payload');

      // Direct HTTP flag evaluation parity (ZERO person_properties override)
      const httpEvalRes = await ctx.http.evaluateFlags(
        { distinct_id: authUserId, only_evaluate_flags: [bannerFlagKey, expFlagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(httpEvalRes, 200, 'T3-13 HTTP flag eval parity');
      const httpEval = assertFlagEvalResponse(httpEvalRes.json, 'T3-13 HTTP eval');
      assertEqual(httpEval.flags[bannerFlagKey], true, 'HTTP parity banner flag');
      assertEqual(httpEval.payloads[bannerFlagKey], bannerPayload, 'HTTP parity banner payload');
      assertEqual(httpEval.flags[expFlagKey], 'beta_v2', 'HTTP parity exp flag');
      assertEqual(httpEval.payloads[expFlagKey], expPayload, 'HTTP parity exp payload');

      // Events Explorer confirms both captured events carry super-property & share unified person_id
      const persisted = await pollUntil(
        async () => {
          const evRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractEventsPage(evRes, 'T3-13 listEvents').items;
        },
        (items) =>
          items.some((e) => e.event === 't3_sdk_landing') &&
          items.some((e) => e.event === 't3_sdk_activated'),
        {
          signal: ctx.signal,
          description: 't3_sdk_landing and t3_sdk_activated events persisted',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const landingEv = persisted.find((e) => e.event === 't3_sdk_landing');
      const activatedEv = persisted.find((e) => e.event === 't3_sdk_activated');
      assertDefined(landingEv, 't3_sdk_landing event');
      assertDefined(activatedEv, 't3_sdk_activated event');
      assertEqual(landingEv.properties['sdk_suite'], 't3_13', 'landing super-property');
      assertEqual(activatedEv.properties['sdk_suite'], 't3_13', 'activated super-property');
      if (landingEv.person_id !== undefined && activatedEv.person_id !== undefined) {
        assertEqual(landingEv.person_id, serverPerson.id, 'landing stitched to serverPerson');
        assertEqual(activatedEv.person_id, serverPerson.id, 'activated stitched to serverPerson');
      }

      // Funnel confirms cross-identity [1, 1] activation
      const funnelRes = await ctx.http.queryFunnels(
        proj.projectId,
        {
          steps: [{ event: 't3_sdk_landing' }, { event: 't3_sdk_activated' }],
          order: 'ordered',
          window_seconds: 3_600,
          date_from: isoUtcDate(1),
          date_to: isoUtcDate(0),
        },
        proj.adminAuth,
      );
      assertStatus(funnelRes, 200, 'T3-13 funnel');
      assertEqual(
        extractFunnelStepCounts(funnelRes.json, 'T3-13 funnel'),
        [1, 1],
        'SDK anonymous->identified funnel must equal [1, 1]',
      );
    },
  },
  {
    id: 'T3-14',
    name: 'Scoped key minting, rotation & immediate revocation across Auth, SQL Console & MCP (FA-12 + FA-11 + FA-10)',
    description:
      'Uses dashboard session cookie auth to mint disposable rat_mcp_* and rat_sk_* keys, verifies raw keys are hidden in key listings, revokes the MCP key, asserts immediate HTTP 401 on /mcp while sibling rat_sk_* and replacement rat_mcp_* keep working.',
    tier: 3,
    featureArea: 'FA-12',
    featureAreas: ['FA-12', 'FA-11', 'FA-10'],
    projectFeatures: [11, 17, 18],
    requirements: { requiresServer: true },
    tags: ['tier3', 'cross-feature', 'auth', 'key-rotation', 'revocation', 'sql-console', 'mcp'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't3-14-key-rotation');
      const baseMs = Date.now();
      const markerEvents = [
        makeEvent({
          event: 't3_14_rot_ev',
          distinct_id: 'rot_u1',
          timestamp: recentPastIso(20, baseMs),
        }),
        makeEvent({
          event: 't3_14_rot_ev',
          distinct_id: 'rot_u2',
          timestamp: recentPastIso(15, baseMs),
        }),
      ];
      await ingestBatch(ctx, proj, markerEvents, { context: 'T3-14 seed' });
      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 't3_14_rot_ev'" },
            proj.adminAuth,
          );
          const parsed = assertSqlQueryResponse(res, 'T3-14 seed wait');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 't3_14.cnt'));
        },
        (cnt) => cnt === 2,
        {
          signal: ctx.signal,
          description: '2 t3_14_rot_ev events committed to events_v',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      // Mint disposable rat_mcp_* and rat_sk_* strictly via cookie auth
      const rotMcpRes = await ctx.http.createKey(
        proj.projectId,
        { name: 't3-14-rot-mcp', kind: 'mcp', type: 'mcp', scope: 'mcp' },
        proj.cookieAuth,
      );
      assertStatus(rotMcpRes, [200, 201], 'T3-14 create rotMcp');
      const rotMcp = extractCreatedKey(rotMcpRes.json, 'T3-14 rotMcp');
      assertMatch(rotMcp.key, /^rat_mcp_/, 'rotMcp key prefix');

      const rotSkRes = await ctx.http.createKey(
        proj.projectId,
        { name: 't3-14-rot-sk', kind: 'secret', type: 'secret', scope: 'admin' },
        proj.cookieAuth,
      );
      assertStatus(rotSkRes, [200, 201], 'T3-14 create rotSk');
      const rotSk = extractCreatedKey(rotSkRes.json, 'T3-14 rotSk');
      assertMatch(rotSk.key, /^rat_sk_/, 'rotSk key prefix');

      // Listing keys via cookie auth MUST NOT leak raw key secrets
      const listKeysRes = await ctx.http.listKeys(proj.projectId, proj.cookieAuth);
      assertStatus(listKeysRes, 200, 'T3-14 listKeys');
      assertZeroLeakBytes(listKeysRes.rawBody, [rotMcp.key, rotSk.key], 'T3-14 listKeys zero-leak');

      const queryCountViaMcp = async (token: string, label: string): Promise<number> => {
        const client = ctx.mcpHttp({
          bearerToken: token,
          protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
        });
        await client.connect();
        const tools = indexTools(await client.listTools());
        const schemaCall = await client.callTool(
          'list_tables_and_schema',
          buildMcpToolArgs(tools.get('list_tables_and_schema'), {}, proj.projectId),
        );
        parseMcpToolJson(schemaCall, `${label} schema`);

        const sqlCall = await client.callTool(
          'run_readonly_sql',
          buildMcpToolArgs(
            tools.get('run_readonly_sql'),
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 't3_14_rot_ev'" },
            proj.projectId,
          ),
        );
        const sqlJson = asRecord(parseMcpToolJson(sqlCall, `${label} sql`), `${label} sql`);
        assert(Array.isArray(sqlJson['columns']), `${label} columns array`);
        assert(Array.isArray(sqlJson['rows']), `${label} rows array`);
        const cols = sqlJson['columns'] as string[];
        const rows = sqlJson['rows'] as unknown[];
        return Number(getSqlCell(cols, rows[0], 'cnt', `${label}.cnt`));
      };

      // Pre-revocation checks
      assertEqual(await queryCountViaMcp(rotMcp.key, 'pre-revoke rotMcp'), 2, 'rotMcp MCP count=2');

      const mcpAdminMutateRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'mcp_forbidden_flag',
          name: 'Forbidden',
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
        },
        { type: 'bearer', token: rotMcp.key },
      );
      assertStatus(mcpAdminMutateRes, [401, 403], 'rat_mcp_* rejected on admin mutation');

      const rotSkAuth: AdminAuth = { type: 'bearer', token: rotSk.key };
      assertEqual(await queryCountViaMcp(rotSk.key, 'pre-revoke rotSk'), 2, 'rotSk MCP count=2');
      const skSqlPre = assertSqlQueryResponse(
        await ctx.http.runSqlQuery(
          proj.projectId,
          { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 't3_14_rot_ev'" },
          rotSkAuth,
        ),
        'T3-14 pre-revoke rotSk SQL',
      );
      assertEqual(
        Number(getSqlCell(skSqlPre.columns, skSqlPre.rows[0], 'cnt', 'rotSk.pre.cnt')),
        2,
        'rotSk SQL count=2',
      );

      // Revoke rotMcp via cookie auth
      const delRes = await ctx.http.deleteKey(proj.projectId, rotMcp.id, proj.cookieAuth);
      assertStatus(delRes, [200, 204], 'T3-14 DELETE rotMcp key');

      // Immediate post-revocation rejection (HTTP 401 via BOTH McpHttpClient AND raw POST /mcp)
      const revokedMcpClient = ctx.mcpHttp({
        bearerToken: rotMcp.key,
        protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
      });
      let caughtRevokedStatus: number | undefined;
      try {
        await revokedMcpClient.connect();
      } catch (err) {
        if (err instanceof McpHttpError) {
          caughtRevokedStatus = err.status;
        } else {
          throw err;
        }
      }
      assertEqual(
        caughtRevokedStatus,
        401,
        'Revoked rat_mcp_* must immediately fail McpHttpClient.connect() with HTTP 401',
      );

      const rawRevokedRes = await ctx.http.request('POST', '/mcp', {
        headers: {
          Authorization: `Bearer ${rotMcp.key}`,
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': DEFAULT_MCP_PROTOCOL_VERSION,
        },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: DEFAULT_MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'ratata-t3-14', version: '1.0.0' },
          },
        },
      });
      assertStatus(rawRevokedRes, 401, 'Raw POST /mcp with revoked rat_mcp_* must return 401');

      // Sibling rotSk remains unaffected on BOTH /mcp and /sql/query
      assertEqual(
        await queryCountViaMcp(rotSk.key, 'post-revoke rotSk'),
        2,
        'sibling rotSk still works on /mcp',
      );
      const skSqlPost = assertSqlQueryResponse(
        await ctx.http.runSqlQuery(
          proj.projectId,
          { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 't3_14_rot_ev'" },
          rotSkAuth,
        ),
        'T3-14 post-revoke rotSk SQL',
      );
      assertEqual(
        Number(getSqlCell(skSqlPost.columns, skSqlPost.rows[0], 'cnt', 'rotSk.post.cnt')),
        2,
        'sibling rotSk still works on /sql/query',
      );

      // Replacement MCP key minted via cookie auth works immediately while old key stays 401
      const newMcpRes = await ctx.http.createKey(
        proj.projectId,
        { name: 't3-14-new-mcp', kind: 'mcp', type: 'mcp', scope: 'mcp' },
        proj.cookieAuth,
      );
      assertStatus(newMcpRes, [200, 201], 'T3-14 create replacement newMcp');
      const newMcp = extractCreatedKey(newMcpRes.json, 'T3-14 newMcp');
      assertMatch(newMcp.key, /^rat_mcp_/, 'newMcp key prefix');
      assertEqual(
        await queryCountViaMcp(newMcp.key, 'replacement newMcp'),
        2,
        'replacement newMcp immediately works on /mcp',
      );

      const rawStillRevoked = await ctx.http.request('POST', '/mcp', {
        headers: {
          Authorization: `Bearer ${rotMcp.key}`,
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': DEFAULT_MCP_PROTOCOL_VERSION,
        },
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      });
      assertStatus(rawStillRevoked, 401, 'Old revoked rotMcp must remain 401 after rotation');
    },
  },
  {
    id: 'T3-15',
    name: 'Full multi-domain state durability across online backup, clean CLI restore & server reboot (FA-13 + FA-01 + FA-05 + FA-09 + FA-12)',
    description:
      'Seeds events, identified person, B2B group, multivariate flag + linked experiment, replay metadata, and scoped keys; executes online backup to S3 mock; restores into a clean empty dataDir; boots a fresh server; and proves 100% survival across every subsystem.',
    tier: 3,
    featureArea: 'FA-13',
    featureAreas: ['FA-13', 'FA-01', 'FA-05', 'FA-09', 'FA-12'],
    projectFeatures: [3, 5, 6, 7, 9, 11, 16, 17, 19],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: [
      'tier3',
      'cross-feature',
      'backup',
      'restore',
      'durability',
      'flags',
      'experiments',
      'replay',
      'auth',
    ],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T3-15');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't3-15-dr');
      const baseMs = Date.now();

      const flagKey = 'dr_checkout_flag';
      const flagPayloads = { control: { v: 1 }, treatment: { v: 2 } } as const;
      const createFlagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: flagKey,
          name: 'DR Checkout Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: {
              variants: [
                { key: 'control', rollout_percentage: 50 },
                { key: 'treatment', rollout_percentage: 50 },
              ],
            },
            payloads: flagPayloads,
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(createFlagRes, [200, 201], 'T3-15 create flag');

      // Record pre-backup deterministic flag evaluation for dr_user_1
      const preEvalRes = await ctx.http.evaluateFlags(
        { distinct_id: 'dr_user_1', only_evaluate_flags: [flagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(preEvalRes, 200, 'T3-15 pre-backup flag eval');
      const preEval = assertFlagEvalResponse(preEvalRes.json, 'T3-15 pre-backup eval');
      const preVariant = preEval.flags[flagKey];
      const prePayload = preEval.payloads[flagKey];
      assert(
        preVariant === 'control' || preVariant === 'treatment',
        `Expected control/treatment pre-backup, got ${String(preVariant)}`,
      );

      const expRes = await ctx.http.createExperiment(
        proj.projectId,
        {
          name: 'DR Checkout Experiment',
          feature_flag_key: flagKey,
          control_variant: 'control',
          metric_type: 'conversion',
          goal_event: 'dr_exp_goal',
          metric_property: null,
          metric: { type: 'conversion', event_name: 'dr_exp_goal' },
          start_date: isoOffsetMs(-3_600_000, baseMs),
        },
        proj.adminAuth,
      );
      assertStatus(expRes, [200, 201], 'T3-15 create experiment');
      const expId = extractCreatedExperimentId(expRes.json, 'T3-15 create experiment');

      const seedEvents = [
        makeEvent({
          event: '$identify',
          distinct_id: 'dr_user_1',
          timestamp: recentPastIso(50, baseMs),
          properties: { $set: { plan: 'enterprise', dr_tag: 'survive_reboot' } },
        }),
        makeEvent({
          event: '$groupidentify',
          distinct_id: 'dr_user_1',
          timestamp: recentPastIso(48, baseMs),
          properties: {
            $group_type: 'company',
            $group_key: 'dr_acme',
            $group_set: { seats: 75 },
          },
        }),
        ...Array.from({ length: 4 }, (_, i) =>
          makeEvent({
            event: 'dr_order_event',
            distinct_id: 'dr_user_1',
            timestamp: recentPastIso(40 - i, baseMs),
            properties: { $groups: { company: 'dr_acme' }, amount: 50 },
          }),
        ),
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'dr_c1',
          timestamp: recentPastIso(30, baseMs),
          properties: { $feature_flag: flagKey, $feature_flag_response: 'control' },
        }),
        makeEvent({
          event: '$feature_flag_called',
          distinct_id: 'dr_t1',
          timestamp: recentPastIso(29, baseMs),
          properties: { $feature_flag: flagKey, $feature_flag_response: 'treatment' },
        }),
        makeEvent({
          event: 'dr_exp_goal',
          distinct_id: 'dr_t1',
          timestamp: recentPastIso(25, baseMs),
        }),
      ];

      await ingestBatch(ctx, proj, seedEvents, { context: 'T3-15 seed' });
      await waitForEventUuids(
        ctx,
        proj,
        seedEvents.map((e) => e.uuid),
      );
      await waitForPerson(
        ctx,
        proj,
        'dr_user_1',
        (p) => p.properties['dr_tag'] === 'survive_reboot',
      );
      await waitForGroup(ctx, proj, 'company', 'dr_acme', (g) => g.properties['seats'] === 75);

      await pollUntil(
        async () => {
          const res = await ctx.http.getExperimentResults(proj.projectId, expId, proj.adminAuth);
          assertStatus(res, 200, 'T3-15 pre-backup exp results');
          return parseExperimentResults(res.json, 'T3-15 pre-backup exp');
        },
        (p) =>
          p.arms.get('control')?.exposures === 1 &&
          p.arms.get('control')?.conversions === 0 &&
          p.arms.get('treatment')?.exposures === 1 &&
          p.arms.get('treatment')?.conversions === 1,
        {
          signal: ctx.signal,
          description: 'pre-backup experiment control=(1,0) treatment=(1,1)',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      // Ingest replay frame and wait for metadata commit
      const drReplay = buildGoldenWebRrwebFrame({
        baseTsMs: baseMs - 10_000,
        compression: RtrpCompression.Gzip,
        isFinal: true,
        hasFullSnapshot: true,
      });
      const replayIngestRes = await ctx.http.ingestReplay(drReplay.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${drReplay.sessionId}:${drReplay.windowId}:0`,
      });
      assertStatus(replayIngestRes, 202, 'T3-15 ingest replay');

      await pollUntil(
        async () => {
          const res = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
          assertStatus(res, 200, 'T3-15 pre-backup listReplays');
          const arr = extractArray(res.json, ['replays', 'sessions', 'items', 'data', 'results'], 'replays');
          return arr.some(
            (r, i) => extractOptionalString(asRecord(r, `replays[${i}]`), ['session_id', 'id']) === drReplay.sessionId,
          );
        },
        (found) => found,
        {
          signal: ctx.signal,
          description: 'drReplay session listed prior to backup',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      // Execute online backup to S3 mock
      const backupRes = await ctx.http.runBackup(proj.adminAuth, { timeoutMs: 30_000 });
      assertStatus(backupRes, [200, 201, 202], 'T3-15 POST /api/admin/backups/run');

      await pollUntil(
        async () => s3.objectsByPrefix('backups/core/').filter((o) => o.key.endsWith('.db.zst')),
        (objs) => objs.length >= 1,
        {
          signal: ctx.signal,
          description: 'backups/core/*.db.zst uploaded to S3 mock',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );

      await pollUntil(
        async () => {
          const res = await ctx.http.listBackups(proj.adminAuth);
          assertStatus(res, 200, 'T3-15 GET /api/admin/backups');
          const list = extractArray(res.json, ['backups', 'items', 'data', 'results'], 'listBackups');
          return list.filter((b, i) => {
            const rec = asRecord(b, `T3-15 backups[${i}]`);
            const st = (extractOptionalString(rec, ['status', 'state']) ?? 'completed').toLowerCase();
            return (
              st !== 'pending' &&
              st !== 'running' &&
              st !== 'in_progress' &&
              st !== 'failed' &&
              st !== 'error'
            );
          });
        },
        (completed) => completed.length >= 1,
        {
          signal: ctx.signal,
          description: 'GET /api/admin/backups to record completed backup',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );

      // Restore into brand-new empty dataDir via CLI `restore` and boot fresh server
      const restoredDir = await ctx.createTempDir('ratata-t3-15-restored-');
      const restoreCli = await ctx.runServerCli('restore', [], {
        dataDir: restoredDir,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: ctx.server.s3Config,
        timeoutMs: 30_000,
      });
      assertEqual(
        restoreCli.exitCode,
        0,
        `ratata-server restore failed (stderr: ${restoreCli.stderr.slice(0, 400)})`,
      );

      const restoredSrv = await ctx.spawnIsolatedServer({
        dataDir: restoredDir,
        keepDataDir: true,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: ctx.server.s3Config,
      });
      const restoredHttp = new RatataHttpClient(restoredSrv.baseUrl, { signal: ctx.signal });

      // 1. Healthz
      const hz = await restoredHttp.healthz();
      assertStatus(hz, 200, 'T3-15 restored /healthz');
      assertEqual(asRecord(hz.json, 'healthz')['status'], 'ok', 'restored /healthz ok');

      // 2. Auth & Key Separation (FA-12)
      const loginRes = await restoredHttp.authLogin(
        ctx.server.adminEmail,
        ctx.server.adminPassword,
      );
      assertStatus(loginRes, [200, 204], 'T3-15 restored admin login');
      assert(loginRes.setCookies.length >= 1, 'restored login must issue session cookie');
      const sessionCookie = loginRes.setCookies[0];
      assertDefined(sessionCookie, 'restored session cookie');
      assertEqual(sessionCookie.httpOnly, true, 'restored session cookie HttpOnly');
      assertMatch(sessionCookie.sameSite ?? '', /^lax$/i, 'restored session cookie SameSite=Lax');

      const restoredProjectsRes = await restoredHttp.listProjects(proj.adminAuth);
      assertStatus(restoredProjectsRes, 200, 'T3-15 restored listProjects with pre-backup rat_sk_*');
      const restoredProjects = extractArray(
        restoredProjectsRes.json,
        ['projects', 'items', 'data', 'results'],
        'restored projects',
      );
      assert(
        restoredProjects.some(
          (p) =>
            extractOptionalString(asRecord(p, 'project'), ['id', 'project_id'], true) ===
            proj.projectId,
        ),
        'Pre-backup project survived restore',
      );

      const pkRejectedRes = await restoredHttp.listProjects({
        type: 'bearer',
        token: proj.publicKey,
      });
      assertStatus(
        pkRejectedRes,
        [401, 403],
        'Pre-backup rat_pk_* must STILL be rejected on /api/admin/projects after restore',
      );

      // 3. Persons & Groups (FA-02, FA-03)
      const restoredPersons = extractPersonsPage(
        await restoredHttp.listPersons(proj.projectId, proj.adminAuth, { limit: 50 }),
        'T3-15 restored persons',
      );
      const restoredDrUser = restoredPersons.items.find((p) =>
        p.distinct_ids.includes('dr_user_1'),
      );
      assertDefined(restoredDrUser, 'dr_user_1 survived restore');
      assertEqual(
        restoredDrUser.properties['dr_tag'],
        'survive_reboot',
        'dr_user_1 properties survived restore',
      );

      const restoredGroups = extractGroupsPage(
        await restoredHttp.listGroups(proj.projectId, proj.adminAuth, { limit: 50 }),
        'T3-15 restored groups',
      );
      const restoredAcme = restoredGroups.items.find(
        (g) => g.group_type === 'company' && g.group_key === 'dr_acme',
      );
      assertDefined(restoredAcme, 'company:dr_acme survived restore');
      assertEqual(restoredAcme.properties['seats'], 75, 'dr_acme seats=75 survived restore');

      // 4. Flags & Experiments (FA-05, FA-06)
      const postEvalRes = await restoredHttp.evaluateFlags(
        { distinct_id: 'dr_user_1', only_evaluate_flags: [flagKey] },
        { apiKey: proj.publicKey },
      );
      assertStatus(postEvalRes, 200, 'T3-15 restored flag eval');
      const postEval = assertFlagEvalResponse(postEvalRes.json, 'T3-15 restored eval');
      assertEqual(postEval.flags[flagKey], preVariant, 'restored flag variant matches pre-backup');
      assertEqual(postEval.payloads[flagKey], prePayload, 'restored flag payload matches pre-backup');

      const postExpRes = await restoredHttp.getExperimentResults(
        proj.projectId,
        expId,
        proj.adminAuth,
      );
      assertStatus(postExpRes, 200, 'T3-15 restored experiment results');
      const postExp = parseExperimentResults(postExpRes.json, 'T3-15 restored exp');
      assertEqual(postExp.arms.get('control')?.exposures, 1, 'restored control exposures');
      assertEqual(postExp.arms.get('control')?.conversions, 0, 'restored control conversions');
      assertEqual(postExp.arms.get('treatment')?.exposures, 1, 'restored treatment exposures');
      assertEqual(postExp.arms.get('treatment')?.conversions, 1, 'restored treatment conversions');

      // 5. Replay metadata (FA-09)
      const postReplaysRes = await restoredHttp.listReplays(proj.projectId, proj.adminAuth);
      assertStatus(postReplaysRes, 200, 'T3-15 restored listReplays');
      const postReplays = extractArray(
        postReplaysRes.json,
        ['replays', 'sessions', 'items', 'data', 'results'],
        'restored replays',
      );
      assert(
        postReplays.some(
          (r, i) =>
            extractOptionalString(asRecord(r, `replays[${i}]`), ['session_id', 'id']) ===
            drReplay.sessionId,
        ),
        'drReplay session listed after restore',
      );
      const postMetaRes = await restoredHttp.getReplayMeta(
        proj.projectId,
        drReplay.sessionId,
        proj.adminAuth,
      );
      assertStatus(postMetaRes, 200, 'T3-15 restored replay meta');
      assertEqual(
        extractOptionalString(assertJsonObject(postMetaRes, 'restored meta'), ['session_id', 'id']),
        drReplay.sessionId,
        'restored replay meta session_id',
      );

      // 6. Events & SQL Console (FA-01, FA-10)
      const postSqlRes = await restoredHttp.runSqlQuery(
        proj.projectId,
        {
          sql: "SELECT COUNT(*) AS cnt, SUM(CAST(json_extract(props_json, '$.amount') AS INTEGER)) AS total_amt FROM events_v WHERE event_name = 'dr_order_event'",
        },
        proj.adminAuth,
      );
      const postSql = assertSqlQueryResponse(postSqlRes, 'T3-15 restored SQL check');
      assertEqual(
        Number(getSqlCell(postSql.columns, postSql.rows[0], 'cnt', 'restored.cnt')),
        4,
        'all 4 dr_order_event rows recovered',
      );
      assertEqual(
        Number(getSqlCell(postSql.columns, postSql.rows[0], 'total_amt', 'restored.total_amt')),
        200,
        'exact amount sum 200 recovered',
      );
    },
  },
  {
    id: 'T3-16',
    name: 'Replay .rpack compaction + 7-day Tigris Lifecycle XML + Health cost & RSS accounting (FA-13 + FA-09)',
    description:
      'Drives >8 MiB multi-session .rpack compaction and RFC 9110 Range-GET playback against S3 mock, verifying PUT reduction, valid container CRC, 7-day replays/ Lifecycle XML, and /api/admin/health Tigris counters + < $5/mo cost + < 150 MiB RSS.',
    tier: 3,
    featureArea: 'FA-13',
    featureAreas: ['FA-13', 'FA-09'],
    projectFeatures: [1, 3, 12, 16, 20, 25],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['tier3', 'cross-feature', 'replay', 'rpack', 'lifecycle', 'health', 'cost', 'rss'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T3-16');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't3-16-rpack-health');
      const nowMs = Date.now() - 30_000;

      const sessionAChunks = buildMultiChunkSession(2, {
        mode: 'mobile',
        baseTsMs: nowMs,
        compression: RtrpCompression.DeflateRaw,
      });
      const sessionBChunks = buildMultiChunkSession(2, {
        mode: 'web',
        baseTsMs: nowMs + 1_000,
        compression: RtrpCompression.Gzip,
      });
      const sessionAId = sessionAChunks[0]?.sessionId;
      const sessionBId = sessionBChunks[0]?.sessionId;
      assertDefined(sessionAId, 'sessionAId');
      assertDefined(sessionBId, 'sessionBId');

      for (const chunk of [...sessionAChunks, ...sessionBChunks]) {
        const res = await ctx.http.ingestReplay(chunk.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
        });
        assertStatus(res, 202, `T3-16 target chunk ${chunk.sessionId}:${chunk.chunkSeq}`);
      }

      // Cross canonical 8 MiB compaction threshold with 24 incompressible safe-ASCII filler frames
      const fillerIndices = Array.from({ length: 24 }, (_, idx) => idx);
      await mapConcurrent(fillerIndices, 4, async (idx) => {
        const fillerTs = nowMs + 5_000 + idx * 100;
        const sid = generateUuidV7(fillerTs);
        const wid = generateUuidV7(fillerTs);
        const bytes = encodeRtrpFrame({
          sessionId: sid,
          windowId: wid,
          chunkSeq: 0,
          baseTsMs: fillerTs,
          endTsMs: fillerTs + 50,
          platform: RtrpPlatform.Web,
          captureMode: RtrpCaptureMode.WebRrwebNdjson,
          compression: RtrpCompression.None,
          viewportW: 1280,
          viewportH: 720,
          densityX100: 100,
          orientation: RtrpOrientation.Portrait,
          sdkVer: '0.1.0',
          hasCrc32: true,
          isFinal: true,
          hasFullSnapshot: true,
          rrwebEvents: [
            {
              type: 4,
              timestamp: fillerTs,
              data: { note: makeHighEntropySafeAscii(440_000) },
            },
          ],
        });
        const res = await ctx.http.ingestReplay(bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${sid}:${wid}:0`,
        });
        assertStatus(res, 202, `T3-16 filler chunk ${idx}`);
      });

      const totalIngestedChunks = 28;

      const rpackObjects = await pollUntil(
        async () => s3.objectsByPrefix('replays/').filter((o) => o.key.endsWith('.rpack')),
        (objs) => {
          if (objs.length === 0) return false;
          const seen = new Set<string>();
          for (const obj of objs) {
            for (const sid of inspectRpackObject(obj.body).sessionIds) {
              seen.add(sid);
            }
          }
          return seen.has(sessionAId) && seen.has(sessionBId);
        },
        {
          signal: ctx.signal,
          description: '.rpack object(s) containing sessionA and sessionB',
          timeoutMs: 25_000,
          intervalMs: 200,
        },
      );

      assert(rpackObjects.length >= 1, 'at least one .rpack bundle uploaded');
      for (const obj of rpackObjects) {
        assertMatch(obj.key, /^replays\/.+\.rpack$/, 'canonical .rpack key');
        const info = inspectRpackObject(obj.body);
        assert(info.format !== 'unknown', `Valid .rpack format for ${obj.key}`);
        if (info.rpakIndexCrcValid !== undefined) {
          assertEqual(info.rpakIndexCrcValid, true, `${obj.key} footer index CRC-32 valid`);
        }
      }

      const statsBeforePlayback = s3.getStats();
      assert(
        statsBeforePlayback.putCount < totalIngestedChunks,
        `Multi-session .rpack bundling must reduce PUTs (${statsBeforePlayback.putCount} < ${totalIngestedChunks})`,
      );

      // Authenticated RFC 9110 Range-GET playback of sessionA
      const rangeGetsBefore = statsBeforePlayback.rangeGetCount;
      const { res: streamRes, rangeGetCountAfter } = await pollUntil(
        async () => {
          const res = await ctx.http.getReplayStream(proj.projectId, sessionAId, proj.adminAuth);
          assertStatus(res, 200, 'T3-16 Range-GET playback');
          return { res, rangeGetCountAfter: s3.getStats().rangeGetCount };
        },
        (attempt) => attempt.rangeGetCountAfter >= rangeGetsBefore + 1,
        {
          signal: ctx.signal,
          description: `RFC 9110 Range-GET to S3 mock (before=${rangeGetsBefore})`,
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      assert(
        rangeGetCountAfter >= rangeGetsBefore + 1,
        `Range-GET count must increment (${rangeGetsBefore} -> ${rangeGetCountAfter})`,
      );

      const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 2, 'sessionA decoded 2 chunks');
      assertEqual(
        decoded.frames.map((e) => e.frame.header.chunkSeq),
        [0, 1],
        'sessionA chunk order [0, 1]',
      );
      for (const entry of decoded.frames) {
        const slice = streamRes.rawBody.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
        assertEqual(inspectRtrpHeader(slice).crc32Valid, true, 'streamed chunk CRC-32 valid');
        assertEqual(entry.frame.privacyViolations.length, 0, 'zero privacy violations');
      }

      // 7-day Lifecycle XML policy for replays/
      const rules = await pollUntil(
        async () => s3.getParsedLifecycleRules(),
        (list) => list.length >= 1,
        {
          signal: ctx.signal,
          description: 'S3 mock 7-day replays/ Lifecycle XML rule',
          timeoutMs: 6_000,
          intervalMs: 150,
        },
      );
      assert(s3.getStats().lifecyclePutCount >= 1, 'lifecyclePutCount >= 1');
      const lifecycleXml = s3.getLifecycleXml();
      assertDefined(lifecycleXml, 'Lifecycle XML defined');
      assert(lifecycleXml.trim().length > 0, 'Lifecycle XML non-empty');
      const replayRule = rules.find(
        (r) =>
          /^replays\/?$/i.test(r.prefix) &&
          r.status.toLowerCase() === 'enabled' &&
          r.expirationDays === 7,
      );
      assertDefined(
        replayRule,
        `Expected Enabled 7-day Lifecycle rule for replays/, got ${JSON.stringify(rules)}`,
      );

      // Health Cost & Resource Accounting reflects live Tigris PUTs, GETs, stored bytes & < $5/mo ceiling
      const healthRes = await ctx.http.getAdminHealth(proj.adminAuth);
      assertStatus(healthRes, 200, 'T3-16 GET /api/admin/health');
      const health = extractHealthTelemetry(healthRes.json, 'T3-16 /api/admin/health');
      assert(health.tigrisPutCount >= 1, `tigrisPutCount must be >= 1, got ${health.tigrisPutCount}`);
      assert(health.tigrisGetCount >= 1, `tigrisGetCount must be >= 1, got ${health.tigrisGetCount}`);
      assert(health.tigrisBytes > 0, `tigrisBytes must be > 0, got ${health.tigrisBytes}`);
      assertInRange(
        health.projectedMonthlyCostUsd,
        0.01,
        4.9999,
        'projectedMonthlyCostUsd strictly < $5.00/mo',
      );
      assertInRange(
        health.rssBytes,
        1,
        BUDGET_150_MIB - 1,
        'live server RSS strictly < 150 MiB',
      );
    },
  },
];
