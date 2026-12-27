import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import * as fzstd from 'fzstd';
import {
  E2EAssertionError,
  assert,
  assertContentType,
  assertDefined,
  assertEqual,
  assertHeader,
  assertInRange,
  assertJsonObject,
  assertLatencyUnder,
  assertMatch,
  assertStatus,
} from '../../harness/assertions.js';
import { HARD_256MB_BYTES } from '../../harness/docker-256m.js';
import { RatataHttpClient, type AdminAuth } from '../../harness/http-client.js';
import {
  RtrpCompression,
  buildGoldenMobileWireframeFrame,
  buildGoldenWebRrwebFrame,
} from '../../harness/rtrp.js';
import { startS3Mock } from '../../harness/s3-mock.js';
import {
  asRecord,
  assertSqlQueryResponse,
  extractArray,
  extractHealthTelemetry,
  extractNumber,
  extractOptionalString,
  extractPersonsPage,
  extractString,
  getSqlCell,
  isoUtcDate,
  makeEvent,
  mapConcurrent,
  pollUntil,
  recentPastIso,
  utcNoonIso,
  type BuiltEvent,
  type NormalizedPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const execFileAsync = promisify(execFile);

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const BUDGET_150_MIB = 150 * 1024 * 1024;
const BUDGET_5_GIB = 5 * 1024 * 1024 * 1024;

async function resolveDockerRestoreCmd(image: string): Promise<readonly string[]> {
  try {
    const { stdout } = await execFileAsync(
      'docker',
      ['image', 'inspect', '--format', '{{json .Config.Entrypoint}}\n{{json .Config.Cmd}}', image],
      { timeout: 10_000 },
    );
    const lines = stdout.trim().split(/\r?\n/);
    const epRaw = lines[0] ? (JSON.parse(lines[0]) as unknown) : null;
    const cmdRaw = lines[1] ? (JSON.parse(lines[1]) as unknown) : null;

    if (Array.isArray(epRaw) && epRaw.length > 0) {
      return ['restore'];
    }
    if (Array.isArray(cmdRaw) && cmdRaw.length > 0 && typeof cmdRaw[0] === 'string') {
      return [cmdRaw[0], 'restore'];
    }
  } catch {
    // Fallback to standard binary name on PATH
  }
  return ['ratata-server', 'restore'];
}

async function removeHostDataDirWithFallback(dir: string): Promise<void> {
  try {
    await fsp.rm(dir, { recursive: true, force: true });
    return;
  } catch {
    // Container may have written root-owned files inside the bind-mounted /data volume
  }
  try {
    await execFileAsync(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${dir}:/cleanup`,
        'alpine:latest',
        'sh',
        '-c',
        'rm -rf /cleanup/* /cleanup/.[!.]* /cleanup/..?*',
      ],
      { timeout: 15_000 },
    );
  } catch {
    // Best-effort cleanup
  }
  await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
}

function computePercentile(values: readonly number[], percentile: number): number {
  assert(values.length > 0, 'computePercentile requires non-empty array');
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  const val = sorted[idx];
  assertDefined(val, 'percentile value');
  return val;
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (headerVal === null || headerVal.trim() === '') return 200;
  const trimmed = headerVal.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(5_000, Math.max(50, Number.parseInt(trimmed, 10) * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(5_000, Math.max(50, dateMs - Date.now()));
  }
  return 200;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Aborted'));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function extractCreatedId(json: unknown, nestedKey: string, context: string): string {
  const root = asRecord(json, context);
  const nested =
    root[nestedKey] !== null &&
    typeof root[nestedKey] === 'object' &&
    !Array.isArray(root[nestedKey])
      ? (root[nestedKey] as Record<string, unknown>)
      : root;
  return extractString(nested, ['id', `${nestedKey}_id`], `${context}.id`, { allowNumericId: true });
}

function extractCreatedKeyToken(json: unknown, context: string): string {
  const root = asRecord(json, context);
  const nested =
    root['key'] !== null && typeof root['key'] === 'object' && !Array.isArray(root['key'])
      ? (root['key'] as Record<string, unknown>)
      : root['api_key'] !== null &&
          typeof root['api_key'] === 'object' &&
          !Array.isArray(root['api_key'])
        ? (root['api_key'] as Record<string, unknown>)
        : root;
  return extractString(nested, ['key', 'raw_key', 'api_key', 'token', 'secret'], `${context}.key`);
}

function extractFunnelCounts(json: unknown, context: string): number[] {
  const root = asRecord(json, context);
  const steps = extractArray(root, ['steps', 'results', 'data'], `${context}.steps`);
  return steps.map((s, i) =>
    extractNumber(asRecord(s, `${context}[${i}]`), ['count', 'users', 'persons'], `${context}[${i}]`),
  );
}

export const t407Ops256mCostDrTest: E2ETestCase = {
  id: 'T4-07',
  name: 'Production Fly.io 256 MB single-binary operations, disaster recovery & < $5/mo cost proof',
  description:
    'Runs ratata:e2e under strict --memory=256m --memory-swap=256m wired to a 0.0.0.0 S3 mock; verifies embedded TanStack SPA, 2,041-event concurrent burst + analytics P95 < 300 ms, cgroup peak < 150 MiB, < $5/mo cost telemetry, Zstd backup -> container destroy -> 256 MB restore -> reboot & 100% state parity.',
  tier: 4,
  featureArea: 'FA-13',
  featureAreas: ['FA-13', 'FA-01', 'FA-02', 'FA-04', 'FA-05', 'FA-09', 'FA-10', 'FA-12'],
  projectFeatures: [1, 3, 5, 6, 7, 8, 9, 11, 12, 16, 17, 19, 20, 24, 25, 26],
  requirements: { requiresServer: false, requiresDocker: true, requiresDashboardDist: true },
  timeoutMs: 180_000,
  tags: [
    'tier4',
    'ops',
    'docker',
    '256mb',
    'cgroup',
    'disaster-recovery',
    'backup',
    'restore',
    'cost-budget',
    'spa',
    'latency',
  ],
  async run(ctx) {
    // 1. Host 0.0.0.0-bound S3 Mock (registered FIRST so containers shut down before S3 closes)
    const dockerS3 = await startS3Mock({ host: '0.0.0.0', initialBuckets: ['ratata-e2e'] });
    ctx.addCleanup(() => dockerS3.close());

    const s3DockerCfg = {
      endpoint: `http://host.docker.internal:${dockerS3.port}`,
      bucket: 'ratata-e2e',
      accessKey: dockerS3.accessKeyId,
      secretKey: dockerS3.secretAccessKey,
    };
    const encryptionKey = randomBytes(32).toString('hex');
    const adminEmail = 'ops@ratata.test';
    const adminPassword = 'RatataOps256m!Pass';

    // 2. Launch Strict 256 MB / 0 Swap Container #1
    const container1 = await ctx.docker256m.startRatataDocker256m({
      image: 'ratata:e2e',
      buildIfMissing: false,
      adminEmail,
      adminPassword,
      encryptionKey,
      s3: s3DockerCfg,
    });
    let c1Stopped = false;
    ctx.addCleanup(async () => {
      if (!c1Stopped) {
        c1Stopped = true;
        await container1.stop();
      }
    });

    const ceiling1 = await container1.verifyHard256mCeiling();
    assertEqual(ceiling1.memoryMaxBytes, HARD_256MB_BYTES, 'Container #1 memory.max === 256 MiB');
    assertEqual(ceiling1.memorySwapMaxBytes, 0, 'Container #1 memory.swap.max === 0');

    const client1 = new RatataHttpClient(container1.baseUrl, { signal: ctx.signal });

    // 3. Single-Binary Embedded TanStack SPA Verification
    const rootRes = await client1.getPath('/');
    assertStatus(rootRes, 200, 'T4-07 GET / embedded SPA');
    assertContentType(rootRes, 'text/html', 'T4-07 GET /');
    assertMatch(rootRes.text, /<!doctype\s+html/i, 'embedded SPA DOCTYPE');
    assertMatch(rootRes.text, /id=["'](?:root|app)["']/i, 'embedded SPA mount root');

    const assetMatch = /(?:src|href)=["'](\/assets\/[^"']+)["']/i.exec(rootRes.text);
    assertDefined(assetMatch?.[1], 'embedded SPA references /assets/* bundle');
    const assetRes = await client1.getPath(assetMatch[1]);
    assertStatus(assetRes, 200, `T4-07 GET ${assetMatch[1]}`);
    assert(assetRes.rawBody.byteLength > 0, 'SPA asset non-empty');
    assertHeader(assetRes, 'cache-control', /public/i, 'SPA asset public');
    assertHeader(assetRes, 'cache-control', /max-age=31536000/i, 'SPA asset max-age=31536000');
    assertHeader(assetRes, 'cache-control', /immutable/i, 'SPA asset immutable');

    const spaFallbackRes = await client1.getPath('/funnels');
    assertStatus(spaFallbackRes, 200, 'T4-07 GET /funnels SPA fallback');
    assertContentType(spaFallbackRes, 'text/html', 'T4-07 /funnels text/html');
    assertEqual(spaFallbackRes.text, rootRes.text, '/funnels returns exact index.html');
    assertHeader(spaFallbackRes, 'cache-control', /no-cache/i, '/funnels no-cache');

    // 4. Provision Project, Keys, Flag & Sentinel Person
    const loginRes = await client1.authLogin(adminEmail, adminPassword);
    assertStatus(loginRes, [200, 204], 'T4-07 admin login');
    const cookieAuth: AdminAuth = { type: 'cookie' };

    const createProjRes = await client1.createProject({ name: 'prod-fly-256m' }, cookieAuth);
    assertStatus(createProjRes, [200, 201], 'T4-07 create project');
    const projId = extractCreatedId(createProjRes.json, 'project', 'T4-07 createProject');

    const pkRes = await client1.createKey(
      projId,
      { name: 'prod-pk', kind: 'public', type: 'public', scope: 'public' },
      cookieAuth,
    );
    assertStatus(pkRes, [200, 201], 'T4-07 create public key');
    const publicKey = extractCreatedKeyToken(pkRes.json, 'T4-07 public key');

    const skRes = await client1.createKey(
      projId,
      { name: 'prod-sk', kind: 'secret', type: 'secret', scope: 'admin' },
      cookieAuth,
    );
    assertStatus(skRes, [200, 201], 'T4-07 create secret key');
    const secretKey = extractCreatedKeyToken(skRes.json, 'T4-07 secret key');
    const adminAuth: AdminAuth = { type: 'bearer', token: secretKey };

    const drFlagKey = 'dr_resilient_flag';
    const drFlagPayload = { dr_verified: true, tier: 'prod' };
    assertStatus(
      await client1.createFlag(
        projId,
        {
          key: drFlagKey,
          name: 'DR Resilient Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: drFlagPayload },
            aggregation_group_type_index: null,
          },
        },
        adminAuth,
      ),
      [200, 201],
      'T4-07 create dr_resilient_flag',
    );

    const baseMs = Date.now();
    const vipIdentify = makeEvent({
      event: '$identify',
      distinct_id: 'dr_vip_user',
      timestamp: recentPastIso(90, baseMs),
      properties: { $set: { plan: 'enterprise', dr_marker: 'survive_2026' } },
    });
    assertStatus(
      await client1.batch(
        { sent_at: new Date().toISOString(), batch: [vipIdentify] },
        { apiKey: publicKey },
      ),
      202,
      'T4-07 seed dr_vip_user identify',
    );

    // 5. Build 2,040 Unique Production Events (2,041 total with $identify)
    const workloadEvents: BuiltEvent[] = [];
    // 500-user 3-step ordered funnel: [500, 400, 300] = 1,200 events
    for (let i = 0; i < 500; i++) {
      const uid = `prod_u_${i}`;
      workloadEvents.push(
        makeEvent({
          event: 'prod_visit',
          distinct_id: uid,
          timestamp: recentPastIso(80, baseMs),
        }),
      );
      if (i < 400) {
        workloadEvents.push(
          makeEvent({
            event: 'prod_signup',
            distinct_id: uid,
            timestamp: recentPastIso(50, baseMs),
          }),
        );
      }
      if (i < 300) {
        workloadEvents.push(
          makeEvent({
            event: 'prod_activate',
            distinct_id: uid,
            timestamp: recentPastIso(20, baseMs),
          }),
        );
      }
    }
    // 400-user historical D0/D1 retention = 800 events
    for (let i = 0; i < 400; i++) {
      const uid = `ret_u_${i}`;
      workloadEvents.push(
        makeEvent({
          event: 'ret_birth',
          distinct_id: uid,
          timestamp: utcNoonIso(2, i, baseMs),
        }),
        makeEvent({
          event: 'ret_return',
          distinct_id: uid,
          timestamp: utcNoonIso(1, i, baseMs),
        }),
      );
    }
    // 40 DR sentinel events
    for (let i = 0; i < 40; i++) {
      workloadEvents.push(
        makeEvent({
          event: 'dr_sentinel_event',
          distinct_id: 'dr_vip_user',
          timestamp: recentPastIso(40 - (i % 35), baseMs),
          properties: { idx: i },
        }),
      );
    }
    assertEqual(workloadEvents.length, 2_040, 'exact 2,040 workload events');

    const batches: BuiltEvent[][] = [];
    for (let i = 0; i < workloadEvents.length; i += 100) {
      batches.push(workloadEvents.slice(i, i + 100));
    }

    const sendBatchIdempotent = async (batch: readonly BuiltEvent[], idx: number): Promise<void> => {
      for (let attempt = 0; attempt < 8; attempt++) {
        const res = await client1.batch(
          { sent_at: new Date().toISOString(), batch: [...batch] },
          { apiKey: publicKey, encoding: idx % 2 === 0 ? 'gzip' : 'zstd' },
        );
        if (res.status === 202) {
          return;
        }
        if (res.status === 429) {
          const waitMs = parseRetryAfterMs(res.headers.get('retry-after'));
          await sleepAbortable(waitMs, ctx.signal);
          continue;
        }
        throw new E2EAssertionError(
          'UNEXPECTED_BURST_STATUS',
          `[T4-07 batch ${idx}] Expected 202 or 429 during burst, got ${res.status}: ${res.text.slice(0, 200)}`,
          { actual: res.status },
        );
      }
      throw new E2EAssertionError(
        'BURST_RETRY_EXHAUSTED',
        `[T4-07 batch ${idx}] Exhausted 429 retries`,
      );
    };

    const replayFrames = [
      buildGoldenWebRrwebFrame({
        baseTsMs: baseMs - 15_000,
        compression: RtrpCompression.Gzip,
        isFinal: true,
      }),
      buildGoldenWebRrwebFrame({
        baseTsMs: baseMs - 12_000,
        compression: RtrpCompression.Gzip,
        isFinal: true,
      }),
      buildGoldenMobileWireframeFrame({
        baseTsMs: baseMs - 10_000,
        compression: RtrpCompression.DeflateRaw,
        isFinal: true,
      }),
    ];

    // 6. Concurrent Production Burst (Ingest + Flags + Replays + Concurrent Dashboard Queries)
    await Promise.all([
      // Arm A: 21 batches x 100 events (concurrency 8)
      mapConcurrent(batches, 8, (b, idx) => sendBatchIdempotent(b, idx)),
      // Arm B: 20 live flag evaluations
      mapConcurrent(Array.from({ length: 20 }, (_, i) => i), 5, async (i) => {
        const res = await client1.evaluateFlags(
          { distinct_id: `prod_u_${i}`, only_evaluate_flags: [drFlagKey] },
          { apiKey: publicKey },
        );
        assertStatus(res, 200, `T4-07 burst flag eval ${i}`);
        assertEqual(
          asRecord(asRecord(res.json, 'flag eval')['flags'], 'flags')[drFlagKey],
          true,
          `burst flag eval ${i}`,
        );
      }),
      // Arm C: 3 RTRP replay uploads
      Promise.all(
        replayFrames.map(async (f, idx) => {
          const res = await client1.ingestReplay(f.bytes, {
            apiKey: publicKey,
            idempotencyKey: `${f.sessionId}:${f.windowId}:0`,
          });
          assertStatus(res, 202, `T4-07 burst replay upload ${idx}`);
        }),
      ),
      // Arm D: 16 concurrent dashboard queries during burst
      mapConcurrent(Array.from({ length: 16 }, (_, i) => i), 4, async (i) => {
        const mod = i % 4;
        if (mod === 0) {
          assertStatus(
            await client1.getOverview(projId, adminAuth, {
              date_from: isoUtcDate(3, baseMs),
              date_to: isoUtcDate(0, baseMs),
            }),
            200,
            `burst overview ${i}`,
          );
        } else if (mod === 1) {
          assertStatus(
            await client1.queryFunnels(
              projId,
              {
                steps: [
                  { event: 'prod_visit' },
                  { event: 'prod_signup' },
                  { event: 'prod_activate' },
                ],
                order: 'ordered',
                window_seconds: 3_600,
                date_from: isoUtcDate(1, baseMs),
                date_to: isoUtcDate(0, baseMs),
              },
              adminAuth,
            ),
            200,
            `burst funnel ${i}`,
          );
        } else if (mod === 2) {
          assertStatus(
            await client1.queryRetention(
              projId,
              {
                birth_event: 'ret_birth',
                return_event: 'ret_return',
                period: 'day',
                total_periods: 2,
                retention_type: 'first_time',
                date_from: isoUtcDate(2, baseMs),
                date_to: isoUtcDate(1, baseMs),
              },
              adminAuth,
            ),
            200,
            `burst retention ${i}`,
          );
        } else {
          assertStatus(
            await client1.runSqlQuery(
              projId,
              { sql: 'SELECT event_name, COUNT(*) AS cnt FROM events_v GROUP BY event_name' },
              adminAuth,
            ),
            200,
            `burst sql ${i}`,
          );
        }
      }),
    ]);

    // Wait for all 2,041 events to flush to SQLite WAL
    await pollUntil(
      async () => {
        const res = assertSqlQueryResponse(
          await client1.runSqlQuery(projId, { sql: 'SELECT COUNT(*) AS cnt FROM events_v' }, adminAuth),
          'T4-07 WAL flush barrier',
        );
        return Number(getSqlCell(res.columns, res.rows[0], 'cnt', 'barrier.cnt'));
      },
      (cnt) => cnt === 2_041,
      {
        signal: ctx.signal,
        description: 'all 2,041 production events flushed to events_v',
        timeoutMs: 20_000,
        intervalMs: 200,
      },
    );

    // 7. 16 Post-Burst SLA Latency Measurements -> Assert P95 < 300 ms
    const slaLatencies: number[] = [];
    for (let r = 0; r < 4; r++) {
      const ov = await client1.getOverview(projId, adminAuth, {
        date_from: isoUtcDate(3, baseMs),
        date_to: isoUtcDate(0, baseMs),
      });
      assertStatus(ov, 200, `post-burst overview ${r}`);
      slaLatencies.push(ov.durationMs);

      const fn = await client1.queryFunnels(
        projId,
        {
          steps: [{ event: 'prod_visit' }, { event: 'prod_signup' }, { event: 'prod_activate' }],
          order: 'ordered',
          window_seconds: 3_600,
          date_from: isoUtcDate(1, baseMs),
          date_to: isoUtcDate(0, baseMs),
        },
        adminAuth,
      );
      assertStatus(fn, 200, `post-burst funnel ${r}`);
      assertEqual(extractFunnelCounts(fn.json, `post-burst funnel ${r}`), [500, 400, 300]);
      slaLatencies.push(fn.durationMs);

      const rt = await client1.queryRetention(
        projId,
        {
          birth_event: 'ret_birth',
          return_event: 'ret_return',
          period: 'day',
          total_periods: 2,
          retention_type: 'first_time',
          date_from: isoUtcDate(2, baseMs),
          date_to: isoUtcDate(1, baseMs),
        },
        adminAuth,
      );
      assertStatus(rt, 200, `post-burst retention ${r}`);
      slaLatencies.push(rt.durationMs);

      const sq = await client1.runSqlQuery(
        projId,
        { sql: 'SELECT event_name, COUNT(*) AS cnt FROM events_v GROUP BY event_name' },
        adminAuth,
      );
      assertSqlQueryResponse(sq, `post-burst sql ${r}`);
      slaLatencies.push(sq.durationMs);
    }
    const p95Ms = computePercentile(slaLatencies, 95);
    ctx.logDiagnostic('postBurstP95Ms', p95Ms);
    assertLatencyUnder(p95Ms, 300, 'T4-07 post-burst 16-query P95 SLA');

    // 8. Cgroup v2 Memory Ceiling (< 150 MiB, Zero OOM), Cost Budget (< $5/mo) & PUT Efficiency
    const state1 = await container1.inspectState();
    assertEqual(state1.running, true, 'Container #1 still running after burst');
    assertEqual(state1.oomKilled, false, 'Container #1 OOMKilled === false');

    const mem1 = await container1.readMemoryMetrics();
    assertEqual(mem1.oomKillEvents, 0, 'Container #1 cgroup oomKillEvents === 0');
    const observedPeak = mem1.memoryPeakBytes ?? mem1.memoryCurrentBytes;
    ctx.logDiagnostic('container1PeakBytes', observedPeak);
    assert(
      observedPeak < BUDGET_150_MIB,
      `Container #1 memory peak ${(observedPeak / (1024 * 1024)).toFixed(1)} MiB exceeded 150 MiB budget`,
    );

    const healthRes = await client1.getAdminHealth(adminAuth);
    assertStatus(healthRes, 200, 'T4-07 GET /api/admin/health');
    const health = extractHealthTelemetry(healthRes.json, 'T4-07 /api/admin/health');
    assertInRange(health.rssBytes, 1, BUDGET_150_MIB - 1, 'health rssBytes < 150 MiB');
    assert(health.coreDbBytes > 0, 'health coreDbBytes > 0');
    assert(
      health.coreDbBytes + health.eventsDbBytes + health.walBytes < BUDGET_5_GIB,
      'SQLite + WAL footprint < 5 GiB volume budget',
    );
    assertInRange(health.queryLatencyP95Ms, 0, 299.999, 'health queryLatencyP95Ms < 300 ms');
    assertInRange(
      health.projectedMonthlyCostUsd,
      0.01,
      4.9999,
      'projected monthly Fly.io + Tigris cost strictly < $5.00/mo',
    );
    assert(
      dockerS3.getStats().putCount <= 10,
      `Pre-backup S3 PUT count must stay minimal (<= 10), got ${dockerS3.getStats().putCount}`,
    );

    // 9. On-Demand Zstd Backup to S3
    const putsBeforeBackup = dockerS3.getStats().putCount;
    assertStatus(
      await client1.runBackup(adminAuth, { timeoutMs: 45_000 }),
      [200, 201, 202],
      'T4-07 POST /api/admin/backups/run',
    );

    const coreBackups = await pollUntil(
      async () => dockerS3.objectsByPrefix('backups/core/').filter((o) => o.key.endsWith('.db.zst')),
      (objs) => objs.length >= 1,
      {
        signal: ctx.signal,
        description: 'backups/core/*.db.zst uploaded from 256 MB container to S3 mock',
        timeoutMs: 25_000,
        intervalMs: 200,
      },
    );

    await pollUntil(
      async () => {
        const res = await client1.listBackups(adminAuth);
        assertStatus(res, 200, 'T4-07 listBackups');
        const list = extractArray(res.json, ['backups', 'items', 'data', 'results'], 'backups');
        return list.filter((b, i) => {
          const rec = asRecord(b, `backups[${i}]`);
          const st = (extractOptionalString(rec, ['status', 'state']) ?? 'completed').toLowerCase();
          return st !== 'pending' && st !== 'running' && st !== 'in_progress';
        });
      },
      (completed) => completed.length >= 1,
      {
        signal: ctx.signal,
        description: 'GET /api/admin/backups completed backup record',
        timeoutMs: 15_000,
        intervalMs: 200,
      },
    );

    const deltaBackupPuts = dockerS3.getStats().putCount - putsBeforeBackup;
    assertInRange(
      deltaBackupPuts,
      1,
      6,
      'Zstd backup uploaded in 1..6 PUTs (core + <=3 daily event exports + optional manifest/rpack)',
    );

    const latestCoreBackup = coreBackups[coreBackups.length - 1];
    assertDefined(latestCoreBackup, 'latestCoreBackup');
    const rawBackupBytes = new Uint8Array(latestCoreBackup.body);
    const viaNode = Buffer.from(zlib.zstdDecompressSync(rawBackupBytes));
    const viaFzstd = Buffer.from(fzstd.decompress(rawBackupBytes));
    assert(viaNode.equals(viaFzstd), 'Dual Zstd decoders (zlib === fzstd) must match byte-for-byte');
    assert(
      viaNode.subarray(0, 16).equals(SQLITE_HEADER_MAGIC),
      'Decompressed backup starts with "SQLite format 3\\0"',
    );

    // 10. Simulate Total Disaster: Stop & Destroy Container #1
    c1Stopped = true;
    const report1 = await container1.stop();
    assertEqual(report1.oomKilled, false, 'Container #1 stop report oomKilled=false');
    if (report1.peakBytesObserved !== null) {
      assert(
        report1.peakBytesObserved < BUDGET_150_MIB,
        `Container #1 peakBytesObserved < 150 MiB, got ${report1.peakBytesObserved}`,
      );
    }

    // 11. Restore From S3 Into Brand-New Empty /data Volume Under Strict 256 MB Limit
    const restoredDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ratata-e2e-dr-'));
    await fsp.chmod(restoredDataDir, 0o777);
    ctx.addCleanup(() => removeHostDataDirWithFallback(restoredDataDir));

    const restoreCmd = await resolveDockerRestoreCmd('ratata:e2e');
    const restoreContainer = await ctx.docker256m.startDocker256mContainer({
      image: 'ratata:e2e',
      cmd: restoreCmd,
      memoryLimitMb: 256,
      cpus: '1',
      dataDir: restoredDataDir,
      mountDataVolume: true,
      preserveDataDir: true,
      addHostGateway: true,
      healthCheck: 'none',
      env: {
        RATATA_DATA_DIR: '/data',
        RATATA_ENCRYPTION_KEY: encryptionKey,
        RATATA_S3_ENDPOINT: s3DockerCfg.endpoint,
        RATATA_S3_BUCKET: s3DockerCfg.bucket,
        RATATA_S3_ACCESS_KEY: s3DockerCfg.accessKey,
        RATATA_S3_SECRET_KEY: s3DockerCfg.secretKey,
      },
    });
    let restoreStopped = false;
    ctx.addCleanup(async () => {
      if (!restoreStopped) {
        restoreStopped = true;
        await restoreContainer.stop();
      }
    });

    const restoreFinalState = await pollUntil(
      async () => restoreContainer.inspectState(),
      (st) => !st.running,
      {
        signal: ctx.signal,
        description: '256 MB restore container to exit',
        timeoutMs: 45_000,
        intervalMs: 250,
      },
    );
    const restoreLogs = await restoreContainer.logs(100);
    restoreStopped = true;
    await restoreContainer.stop();

    assertEqual(
      restoreFinalState.exitCode,
      0,
      `256 MB restore container must exit 0 (logs: ${restoreLogs.slice(0, 400)})`,
    );
    assertEqual(restoreFinalState.oomKilled, false, 'Restore container oomKilled=false');
    assert(dockerS3.getStats().getCount >= 1, 'Restore downloaded backup object(s) from S3 mock');

    // 12. Boot Fresh 256 MB Container #2 on Restored Volume & Verify 100% Pre-Disaster Parity
    const container2 = await ctx.docker256m.startRatataDocker256m({
      image: 'ratata:e2e',
      buildIfMissing: false,
      dataDir: restoredDataDir,
      preserveDataDir: true,
      adminEmail,
      adminPassword,
      encryptionKey,
      s3: s3DockerCfg,
    });
    let c2Stopped = false;
    ctx.addCleanup(async () => {
      if (!c2Stopped) {
        c2Stopped = true;
        await container2.stop();
      }
    });

    const ceiling2 = await container2.verifyHard256mCeiling();
    assertEqual(ceiling2.memoryMaxBytes, HARD_256MB_BYTES, 'Container #2 memory.max === 256 MiB');
    assertEqual(ceiling2.memorySwapMaxBytes, 0, 'Container #2 memory.swap.max === 0');

    const client2 = new RatataHttpClient(container2.baseUrl, { signal: ctx.signal });
    const hz2 = await client2.healthz();
    assertStatus(hz2, 200, 'Container #2 /healthz');
    assertEqual(assertJsonObject(hz2, 'Container #2 /healthz')['status'], 'ok', '/healthz ok');

    const projList2 = extractArray(
      assertJsonObject(await client2.listProjects(adminAuth), 'Container #2 listProjects'),
      ['projects', 'items', 'data', 'results'],
      'restored projects',
    );
    assert(
      projList2.some(
        (p) => extractOptionalString(asRecord(p, 'proj'), ['id', 'project_id'], true) === projId,
      ),
      `Pre-disaster project ${projId} recovered in Container #2`,
    );

    const eval2Res = await client2.evaluateFlags(
      { distinct_id: 'dr_vip_user', only_evaluate_flags: [drFlagKey] },
      { apiKey: publicKey },
    );
    assertStatus(eval2Res, 200, 'Container #2 evaluateFlags');
    const eval2Obj = assertJsonObject(eval2Res, 'Container #2 evaluateFlags');
    assertEqual(asRecord(eval2Obj['flags'], 'flags')[drFlagKey], true, 'dr_resilient_flag recovered');
    assertEqual(
      asRecord(eval2Obj['payloads'], 'payloads')[drFlagKey],
      drFlagPayload,
      'dr_resilient_flag payload recovered',
    );

    let vip2: NormalizedPerson | undefined;
    let personsCursor: string | undefined;
    const seenPersonCursors = new Set<string>();
    for (let pageIdx = 0; pageIdx < 20; pageIdx++) {
      const page = extractPersonsPage(
        await client2.listPersons(projId, adminAuth, {
          limit: 100,
          ...(personsCursor !== undefined ? { cursor: personsCursor } : {}),
        }),
        `Container #2 listPersons (page ${pageIdx + 1})`,
      );
      vip2 = page.items.find((p) => p.distinct_ids.includes('dr_vip_user'));
      if (vip2 !== undefined || page.nextCursor === null || seenPersonCursors.has(page.nextCursor)) {
        break;
      }
      seenPersonCursors.add(page.nextCursor);
      personsCursor = page.nextCursor;
    }
    assertDefined(vip2, 'dr_vip_user recovered after restore');
    assertEqual(vip2.is_identified, true, 'dr_vip_user is_identified=true');
    assertEqual(vip2.properties['plan'], 'enterprise', 'dr_vip_user plan recovered');
    assertEqual(vip2.properties['dr_marker'], 'survive_2026', 'dr_vip_user dr_marker recovered');

    const sentinelSql2 = assertSqlQueryResponse(
      await client2.runSqlQuery(
        projId,
        { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'dr_sentinel_event'" },
        adminAuth,
      ),
      'Container #2 sentinel SQL',
    );
    assertEqual(
      Number(getSqlCell(sentinelSql2.columns, sentinelSql2.rows[0], 'cnt', 'sentinel.cnt')),
      40,
      'exact 40 dr_sentinel_event rows recovered',
    );

    const totalSql2 = assertSqlQueryResponse(
      await client2.runSqlQuery(projId, { sql: 'SELECT COUNT(*) AS total FROM events_v' }, adminAuth),
      'Container #2 total SQL',
    );
    assertEqual(
      Number(getSqlCell(totalSql2.columns, totalSql2.rows[0], 'total', 'total.cnt')),
      2_041,
      'exact 2,041 total events recovered',
    );

    const funnel2Res = await client2.queryFunnels(
      projId,
      {
        steps: [{ event: 'prod_visit' }, { event: 'prod_signup' }, { event: 'prod_activate' }],
        order: 'ordered',
        window_seconds: 3_600,
        date_from: isoUtcDate(1, baseMs),
        date_to: isoUtcDate(0, baseMs),
      },
      adminAuth,
    );
    assertStatus(funnel2Res, 200, 'Container #2 restored funnel');
    assertLatencyUnder(funnel2Res.durationMs, 300, 'Container #2 restored funnel SLA');
    assertEqual(
      extractFunnelCounts(funnel2Res.json, 'Container #2 restored funnel'),
      [500, 400, 300],
      'Restored 500-user funnel matches [500, 400, 300]',
    );

    const mem2 = await container2.readMemoryMetrics();
    assertEqual(mem2.oomKillEvents, 0, 'Container #2 zero OOM kills');
    assert(
      (mem2.memoryPeakBytes ?? mem2.memoryCurrentBytes) < BUDGET_150_MIB,
      'Container #2 peak memory < 150 MiB',
    );

    c2Stopped = true;
    const stopReport2 = await container2.stop();
    assertEqual(stopReport2.oomKilled, false, 'Container #2 stop report oomKilled=false');
  },
};
