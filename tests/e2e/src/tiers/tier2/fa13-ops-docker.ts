import { randomBytes } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertHeaderPresent,
  assertInRange,
  assertLatencyUnder,
  assertStatus,
} from '../../harness/assertions.js';
import { HARD_256MB_BYTES } from '../../harness/docker-256m.js';
import { RatataHttpClient } from '../../harness/http-client.js';
import {
  RtrpCompression,
  buildGoldenWebRrwebFrame,
  buildMultiChunkSession,
  decodeRtrpStream,
} from '../../harness/rtrp.js';
import { startS3Mock } from '../../harness/s3-mock.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractHealthTelemetry,
  extractIngestAck,
  extractString,
  getSqlCell,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  mapConcurrent,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase, ServerS3EnvConfig } from '../types.js';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const BUDGET_150_MIB = 150 * 1024 * 1024;

function parseRetryAfterMs(headerValue: string, context: string): number {
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1_000;
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - Date.now());
  }
  throw new E2EAssertionError(
    'INVALID_RETRY_AFTER',
    `[${context}] Expected RFC 9110 integer seconds or HTTP-date Retry-After header, got "${headerValue}"`,
    { actual: headerValue },
  );
}

function computePercentile(values: readonly number[], p: number): number {
  assert(values.length > 0, 'computePercentile requires non-empty array');
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  const val = sorted[idx];
  assertDefined(val, 'percentile value');
  return val;
}

function makeHighEntropySafeAscii(length: number): string {
  const alphabet: number[] = [];
  for (let c = 0x21; c <= 0x7e; c++) {
    if (c !== 0x22 && c !== 0x5c) {
      alphabet.push(c);
    }
  }
  const rnd = randomBytes(length);
  const out = Buffer.allocUnsafe(length);
  const alphaLen = alphabet.length;
  for (let i = 0; i < length; i++) {
    const byte = rnd[i] ?? 0;
    out[i] = alphabet[byte % alphaLen] ?? 0x23;
  }
  return out.toString('ascii');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const fa13OpsDockerTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA13-01',
    name: 'Tigris/S3 503 transient outage containment during backup & recovery',
    description:
      'Injects transient HTTP 503 PUT faults on backups/ in S3Mock, triggers POST /api/admin/backups/run confirming server liveness and intact sentinel events during outage, then clears faults and proves clean SQLite Zstd backup recovery.',
    tier: 2,
    featureArea: 'FA-13',
    projectFeatures: [19, 20],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['ops', 'backup', 's3-fault', '503', 'resilience'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T2-FA13-01');
      const s3 = ctx.s3Mock;
      ctx.addCleanup(() => s3.clearFaults());

      const proj = await bootstrapProject(ctx, 't2-fa13-01');
      const sentinels = [1, 2, 3].map((idx) =>
        makeEvent({
          event: 's3_503_backup_sentinel',
          distinct_id: uniqueId('bk503'),
          timestamp: recentPastIso(15 - idx),
          properties: { idx },
        }),
      );
      await ingestBatch(ctx, proj, sentinels, { context: 'T2-FA13-01 seed sentinels' });
      const sentinelUuids = sentinels.map((e) => e.uuid);
      await waitForEventUuids(ctx, proj, sentinelUuids);

      const faultsBefore = s3.getStats().faultInjectedCount;
      s3.injectFault({
        operation: 'PUT',
        keyPrefix: 'backups/',
        statusCode: 503,
        remaining: 2,
        errorCode: 'ServiceUnavailable',
        errorMessage: 'Simulated transient Tigris 503 during backup',
      });

      const backup1Res = await ctx.http.runBackup(proj.adminAuth, { timeoutMs: 30_000 });
      assert(
        backup1Res.status >= 200 && backup1Res.status < 600,
        `server must return a clean HTTP response during S3 503 outage, got ${backup1Res.status}`,
      );

      await pollUntil(
        async () => s3.getStats().faultInjectedCount,
        (n) => n >= faultsBefore + 1,
        {
          signal: ctx.signal,
          description: 'S3 mock to observe >= 1 injected 503 PUT fault during backup',
          timeoutMs: 10_000,
          intervalMs: 100,
        },
      );

      // Containment assertions: server alive, sentinels intact, fresh capture accepted
      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA13-01 post-503 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'server healthy after S3 503');
      await waitForEventUuids(ctx, proj, sentinelUuids);

      const aliveEv = makeEvent({
        event: 'post_503_still_alive',
        distinct_id: uniqueId('ok'),
        timestamp: recentPastIso(2),
      });
      assertStatus(
        await ctx.http.capture(aliveEv, { apiKey: proj.publicKey }),
        202,
        'fresh capture succeeds after S3 503',
      );

      // Recovery assertions: clear faults and verify valid SQLite 3 Zstd backup uploaded
      s3.clearFaults();
      if (s3.objectsByPrefix('backups/core/').length === 0) {
        const backup2Res = await ctx.http.runBackup(proj.adminAuth, { timeoutMs: 30_000 });
        assertStatus(backup2Res, [200, 201, 202], 'recovery backup succeeds after faults cleared');
      }

      const coreBackups = await pollUntil(
        async () => s3.objectsByPrefix('backups/core/').filter((o) => o.key.endsWith('.db.zst')),
        (objs) => objs.length >= 1,
        {
          signal: ctx.signal,
          description: 'valid backups/core/*.db.zst object after S3 recovery',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );
      const latestBackup = coreBackups[coreBackups.length - 1];
      assertDefined(latestBackup, 'latest core backup object');
      const decompressed = Buffer.from(zlib.zstdDecompressSync(latestBackup.body));
      assert(
        decompressed.subarray(0, 16).equals(SQLITE_HEADER_MAGIC),
        'recovered core.db.zst must decompress to a valid SQLite format 3 header',
      );
    },
  },
  {
    id: 'T2-FA13-02',
    name: 'Tigris/S3 503 outage containment during replay compaction & live staging playback',
    description:
      'Injects sustained S3 503 PUT faults on replays/, uploads a 2-chunk target session plus 24 high-entropy ~440 KiB filler chunks crossing the 8 MiB compaction threshold, asserts zero 500s, RSS < 150 MiB, and lossless live staging playback of the target session.',
    tier: 2,
    featureArea: 'FA-13',
    projectFeatures: [12, 16, 20, 25],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['ops', 'replay', 's3-fault', '503', 'staging'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T2-FA13-02');
      const s3 = ctx.s3Mock;
      ctx.addCleanup(() => s3.clearFaults());

      const proj = await bootstrapProject(ctx, 't2-fa13-02');
      s3.injectFault({
        operation: 'PUT',
        keyPrefix: 'replays/',
        statusCode: 503,
        remaining: 50,
        errorCode: 'ServiceUnavailable',
        errorMessage: 'Simulated Tigris 503 during replay compaction',
      });

      // Ingest 2-chunk target session while S3 replays/ PUTs fail with 503
      const nowMs = Date.now() - 10_000;
      const targetChunks = buildMultiChunkSession(2, {
        mode: 'web',
        compression: RtrpCompression.Gzip,
        baseTsMs: nowMs,
      });
      const targetSessionId = targetChunks[0]?.sessionId;
      assertDefined(targetSessionId, 'targetSessionId');

      for (const chunk of targetChunks) {
        const res = await ctx.http.ingestReplay(chunk.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
        });
        assertStatus(res, 202, `target chunk ${chunk.chunkSeq} accepted during S3 503`);
      }

      // Drive > 8 MiB compaction pressure with 24 high-entropy ~440 KiB filler chunks
      const fillerFrames = Array.from({ length: 24 }, (_, idx) => {
        const ts = nowMs + idx * 100;
        const fillerText = makeHighEntropySafeAscii(440_000);
        return buildGoldenWebRrwebFrame({
          baseTsMs: ts,
          endTsMs: ts + 50,
          compression: RtrpCompression.Gzip,
          events: [{ type: 4, timestamp: ts, data: { filler: fillerText } }],
        }).bytes;
      });

      await mapConcurrent(fillerFrames, 4, async (frameBytes, idx) => {
        const res = await ctx.http.ingestReplay(frameBytes, { apiKey: proj.publicKey });
        assertStatus(
          res,
          [202, 429],
          `filler chunk ${idx} during S3 503 compaction pressure must return 202 or 429 (never 500)`,
        );
      });

      // Containment: server healthy, RSS < 150 MiB, staged target session still streamable!
      const healthzRes = await ctx.http.healthz();
      assertStatus(healthzRes, 200, 'T2-FA13-02 /healthz');
      assertEqual(healthzRes.json?.status, 'ok', 'server healthy during S3 replay outage');

      const adminHealthRes = await ctx.http.getAdminHealth(proj.adminAuth);
      assertStatus(adminHealthRes, 200, 'T2-FA13-02 /api/admin/health');
      const telemetry = extractHealthTelemetry(adminHealthRes.json, 'T2-FA13-02 health');
      assertInRange(
        telemetry.rssBytes,
        1,
        BUDGET_150_MIB - 1,
        'RSS must stay < 150 MiB under S3 replay outage',
      );

      const streamRes = await ctx.http.getReplayStream(
        proj.projectId,
        targetSessionId,
        proj.adminAuth,
      );
      assertStatus(streamRes, 200, 'live staging playback must survive failed S3 compaction PUTs');
      const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 2, 'both staged target chunks preserved losslessly');
      assertEqual(
        decoded.frames.map((f) => f.frame.header.chunkSeq),
        [0, 1],
        'staged chunks streamed in exact [0, 1] chunkSeq order',
      );

      // Clear faults and verify subsequent upload succeeds cleanly
      s3.clearFaults();
      const postClearFrame = buildGoldenWebRrwebFrame({ baseTsMs: Date.now() - 2_000 }).bytes;
      assertStatus(
        await ctx.http.ingestReplay(postClearFrame, { apiKey: proj.publicKey }),
        202,
        'replay ingest succeeds after clearing S3 faults',
      );
    },
  },
  {
    id: 'T2-FA13-03',
    name: 'Corrupt / missing backup restore fails loudly without corrupting existing valid dataDir',
    description:
      'Produces a valid quiescent restored victim dataDir, runs 4 failing ratata-server restore attempts (empty S3, nonexistent path, truncated/bit-flipped .db.zst, valid Zstd wrapping non-SQLite garbage), asserts non-zero exit codes, byte-identical core.db preservation, and clean server boot with intact flag & events.',
    tier: 2,
    featureArea: 'FA-13',
    projectFeatures: [5, 19],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['ops', 'cli', 'restore', 'corruption', 'safety'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T2-FA13-03');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't2-fa13-03');

      // Seed flag & 3 sentinel events
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'pre_corrupt_flag',
            name: 'Pre Corrupt Flag',
            active: true,
            filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create pre_corrupt_flag',
      );

      const sentinels = [1, 2, 3].map((idx) =>
        makeEvent({
          event: 'pre_corrupt_event',
          distinct_id: uniqueId('rc_u'),
          timestamp: recentPastIso(15 - idx),
          properties: { idx },
        }),
      );
      await ingestBatch(ctx, proj, sentinels, { context: 'T2-FA13-03 seed events' });
      await waitForEventUuids(
        ctx,
        proj,
        sentinels.map((e) => e.uuid),
      );
      await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'pre_corrupt_event'" },
            proj.adminAuth,
          );
          if (res.status !== 200) return 0;
          const parsed = assertSqlQueryResponse(res, 'pre-backup events_v check');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'cnt'));
        },
        (cnt) => cnt === 3,
        { signal: ctx.signal, description: '3 events committed before backup-now', timeoutMs: 6_000, intervalMs: 100 },
      );

      // Run valid CLI backup-now
      const backupCli = await ctx.runServerCli('backup-now', [], { timeoutMs: 30_000 });
      assertEqual(backupCli.exitCode, 0, `backup-now must succeed (stderr: ${backupCli.stderr})`);

      const coreObjs = s3.objectsByPrefix('backups/core/').filter((o) => o.key.endsWith('.db.zst'));
      const validBackupObj = coreObjs[coreObjs.length - 1];
      assertDefined(validBackupObj, 'valid backups/core/*.db.zst object');
      const validBackupBuf = validBackupObj.body;

      // Restore valid backup into a quiescent victimDir
      const victimDir = await ctx.createTempDir('ratata-e2e-victim-');
      const validRestore = await ctx.runServerCli('restore', [], {
        dataDir: victimDir,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: ctx.server.s3Config,
        timeoutMs: 30_000,
      });
      assertEqual(
        validRestore.exitCode,
        0,
        `initial valid restore into victimDir failed: ${validRestore.stderr}`,
      );

      const coreDbPath = path.join(victimDir, 'core.db');
      const coreDbBefore = await fsp.readFile(coreDbPath);
      assert(
        coreDbBefore.subarray(0, 16).equals(SQLITE_HEADER_MAGIC),
        'victim core.db starts with valid SQLite format 3 header',
      );

      // Failure Case 1: Empty S3 / missing backup
      const emptyS3 = await startS3Mock({ initialBuckets: ['empty-bk'] });
      ctx.addCleanup(() => emptyS3.close());
      const emptyS3Config: ServerS3EnvConfig = {
        endpoint: emptyS3.endpoint,
        bucket: 'empty-bk',
        accessKey: emptyS3.accessKeyId,
        secretKey: emptyS3.secretAccessKey,
      };

      const res1 = await ctx.runServerCli('restore', [], {
        dataDir: victimDir,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: emptyS3Config,
        timeoutMs: 20_000,
      });
      assert(res1.exitCode !== 0, 'restore from empty S3 must fail loudly with non-zero exitCode');
      assert(
        (res1.stderr + res1.stdout).trim().length > 0,
        'restore failure from empty S3 must emit diagnostic output',
      );

      // Failure Case 2: Explicit nonexistent path argument
      const res2 = await ctx.runServerCli(
        'restore',
        ['/nonexistent/ratata-missing-backup-99999.db.zst'],
        {
          dataDir: victimDir,
          encryptionKey: ctx.server.encryptionKey,
          s3Config: emptyS3Config,
          timeoutMs: 20_000,
        },
      );
      assert(res2.exitCode !== 0, 'restore from nonexistent explicit path must fail loudly');

      // Failure Case 3: Truncated / bit-flipped Zstd frame in S3
      const corruptS3 = await startS3Mock({ initialBuckets: ['corrupt-bk'] });
      ctx.addCleanup(() => corruptS3.close());
      const corruptS3Config: ServerS3EnvConfig = {
        endpoint: corruptS3.endpoint,
        bucket: 'corrupt-bk',
        accessKey: corruptS3.accessKeyId,
        secretKey: corruptS3.secretAccessKey,
      };
      const truncatedCorrupt = Buffer.from(
        validBackupBuf.subarray(0, Math.min(32, validBackupBuf.length)),
      );
      if (truncatedCorrupt.length > 8) {
        truncatedCorrupt[8] = (truncatedCorrupt[8] ?? 0) ^ 0xff;
      }
      corruptS3.putObjectDirect('corrupt-bk', 'backups/core/2099-12-31.db.zst', truncatedCorrupt);

      const res3 = await ctx.runServerCli('restore', [], {
        dataDir: victimDir,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: corruptS3Config,
        timeoutMs: 20_000,
      });
      assert(res3.exitCode !== 0, 'restore from truncated/corrupt Zstd frame must fail loudly');

      // Failure Case 4: Valid Zstd wrapping non-SQLite garbage
      const nonSqliteZst = Buffer.from(
        zlib.zstdCompressSync(Buffer.from('CORRUPT_NOT_A_SQLITE_DATABASE_PAYLOAD_0123456789', 'utf8')),
      );
      corruptS3.putObjectDirect('corrupt-bk', 'backups/core/2099-12-31.db.zst', nonSqliteZst);

      const res4 = await ctx.runServerCli('restore', [], {
        dataDir: victimDir,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: corruptS3Config,
        timeoutMs: 20_000,
      });
      assert(res4.exitCode !== 0, 'restore from valid Zstd wrapping non-SQLite garbage must fail loudly');

      // Victim dataDir zero-corruption proof
      const coreDbAfter = await fsp.readFile(coreDbPath);
      assert(
        coreDbAfter.equals(coreDbBefore),
        'Failed restores MUST NOT overwrite or corrupt existing valid core.db',
      );

      // Boot fresh ratata-server on victimDir and verify pre-corrupt flag & events survive intact
      const recoveredServer = await ctx.spawnIsolatedServer({
        dataDir: victimDir,
        keepDataDir: true,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: ctx.server.s3Config,
      });
      const recClient = new RatataHttpClient(recoveredServer.baseUrl, { signal: ctx.signal });
      const recHealth = await recClient.healthz();
      assertStatus(recHealth, 200, 'recovered server /healthz');

      const recFlagRes = await recClient.evaluateFlags(
        { distinct_id: 'rec_actor', only_evaluate_flags: ['pre_corrupt_flag'] },
        { apiKey: proj.publicKey },
      );
      assertStatus(recFlagRes, 200, 'recovered server flag eval');
      const recFlagFlags = asRecord(asRecord(recFlagRes.json, 'recFlag')['flags'], 'recFlag.flags');
      assertEqual(recFlagFlags['pre_corrupt_flag'], true, 'pre_corrupt_flag survived intact');

      const recSql = await recClient.runSqlQuery(
        proj.projectId,
        { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'pre_corrupt_event'" },
        proj.adminAuth,
      );
      const recSqlParsed = assertSqlQueryResponse(recSql, 'recovered server events_v count');
      assertEqual(
        Number(getSqlCell(recSqlParsed.columns, recSqlParsed.rows[0], 'cnt', 'cnt')),
        3,
        'all 3 pre_corrupt_event rows survived failed restore attempts',
      );
    },
  },
  {
    id: 'T2-FA13-04',
    name: 'High-rate burst ingestion resilience (backpressure 429 Retry-After or zero-drop drain + < 150 MiB RSS)',
    description:
      'Fires 2,500 unique UUIDv7 events (25 batches x 100 events at concurrency 16), handles 202 or RFC 9110 429 Retry-After idempotent retries with zero 500s, verifies exact 2,500 persisted count in events_v, RSS < 150 MiB, and projected monthly cost < $5.00.',
    tier: 2,
    featureArea: 'FA-13',
    projectFeatures: [1, 6, 12, 20],
    requirements: { requiresServer: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['ops', 'burst', 'backpressure', '429', 'rss'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa13-04');
      const totalEvents = 2_500;
      const batchSize = 100;
      const batches = Array.from({ length: totalEvents / batchSize }, (_, bIdx) =>
        Array.from({ length: batchSize }, (_, i) => {
          const globalIdx = bIdx * batchSize + i;
          return makeEvent({
            event: 'burst_reconnect_ev',
            distinct_id: `burst_u_${globalIdx % 100}`,
            timestamp: recentPastIso(20),
            properties: { idx: globalIdx, burst: true },
          });
        }),
      );

      let rate429Count = 0;
      const burstStart = Date.now();

      await mapConcurrent(batches, 16, async (batch, bIdx) => {
        let delivered = false;
        for (let attempt = 1; attempt <= 8; attempt++) {
          const res = await ctx.http.batch(
            { sent_at: new Date().toISOString(), batch },
            { apiKey: proj.publicKey },
          );
          assertStatus(
            res,
            [202, 429],
            `burst batch ${bIdx} attempt ${attempt} must return 202 or 429 (never 5xx)`,
          );
          if (res.status === 429) {
            const retryAfterVal = assertHeaderPresent(
              res,
              'retry-after',
              `burst batch ${bIdx} 429 Retry-After`,
            );
            const waitMs = Math.min(
              Math.max(parseRetryAfterMs(retryAfterVal, `burst batch ${bIdx}`), 50),
              2_000,
            );
            rate429Count += 1;
            await sleepMs(waitMs);
            continue;
          }
          const ack = extractIngestAck(res, `burst batch ${bIdx} 202`);
          assertEqual(
            ack.accepted + ack.deduplicated,
            batch.length,
            `burst batch ${bIdx} every event accepted or deduplicated`,
          );
          delivered = true;
          break;
        }
        assert(delivered, `burst batch ${bIdx} must succeed within 8 attempts`);
      });

      const burstDurationMs = Date.now() - burstStart;

      // Exact zero-drop persistence proof
      const finalCount = await pollUntil(
        async () => {
          const res = await ctx.http.runSqlQuery(
            proj.projectId,
            { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'burst_reconnect_ev'" },
            proj.adminAuth,
          );
          if (res.status !== 200) return 0;
          const parsed = assertSqlQueryResponse(res, 'burst count');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'cnt'));
        },
        (cnt) => cnt === totalEvents,
        {
          signal: ctx.signal,
          description: `all ${totalEvents} burst_reconnect_ev events to persist with zero drops`,
          timeoutMs: 20_000,
          intervalMs: 150,
        },
      );
      assertEqual(finalCount, totalEvents, 'exact 2,500 persisted events (zero drops, zero dups)');

      // Memory & cost budget proof
      const healthRes = await ctx.http.getAdminHealth(proj.adminAuth);
      assertStatus(healthRes, 200, 'T2-FA13-04 /api/admin/health');
      const telemetry = extractHealthTelemetry(healthRes.json, 'T2-FA13-04 health');
      assertInRange(
        telemetry.rssBytes,
        1,
        BUDGET_150_MIB - 1,
        `RSS (${(telemetry.rssBytes / (1024 * 1024)).toFixed(1)} MiB) must stay < 150 MiB after 2,500-event burst`,
      );
      assertInRange(
        telemetry.projectedMonthlyCostUsd,
        0.01,
        4.9999,
        'projected monthly cost remains < $5.00/mo',
      );

      ctx.logDiagnostic('burstStats', {
        totalEvents,
        rate429Count,
        burstDurationMs,
        rssBytes: telemetry.rssBytes,
      });
    },
  },
  {
    id: 'T2-FA13-05',
    name: '256 MB Docker container under reconnection burst (1,200 events) + concurrent analytics queries',
    description:
      'Launches ratata:e2e under strict --memory=256m --memory-swap=256m, drives a 1,200-event 3-step funnel burst concurrently with 18 live analytics/SQL queries plus 12 post-burst measurement queries, asserting P95 < 300 ms, 0 OOM kills, and host cgroup v2 memory.peak < 150 MiB.',
    tier: 2,
    featureArea: 'FA-13',
    projectFeatures: [1, 12, 20, 26],
    requirements: { requiresServer: false, requiresDocker: true },
    timeoutMs: 120_000,
    tags: ['ops', 'docker', '256mb', 'stress', 'latency', 'cgroup'],
    async run(ctx) {
      const dockerS3 = await startS3Mock({ host: '0.0.0.0', initialBuckets: ['ratata-e2e'] });
      ctx.addCleanup(() => dockerS3.close());

      const container = await ctx.docker256m.startRatataDocker256m({
        image: 'ratata:e2e',
        buildIfMissing: false,
        s3: {
          endpoint: `http://host.docker.internal:${dockerS3.port}`,
          bucket: 'ratata-e2e',
          accessKey: dockerS3.accessKeyId,
          secretKey: dockerS3.secretAccessKey,
        },
      });

      let stopped = false;
      ctx.addCleanup(async () => {
        if (!stopped) {
          stopped = true;
          await container.stop();
        }
      });

      // Verify exact 256 MB / 0 swap ceiling
      const ceiling = await container.verifyHard256mCeiling();
      assertEqual(ceiling.memoryMaxBytes, HARD_256MB_BYTES, 'memory.max === 268,435,456');
      assertEqual(ceiling.memorySwapMaxBytes, 0, 'memory.swap.max === 0');

      const client = new RatataHttpClient(container.baseUrl, { signal: ctx.signal });
      const loginRes = await client.authLogin(container.adminEmail, container.adminPassword);
      assertStatus(loginRes, [200, 204], 'Docker admin login');
      const cookieAuth = { type: 'cookie' as const };

      const projRes = await client.createProject({ name: 'docker-256m-stress' }, cookieAuth);
      assertStatus(projRes, [200, 201], 'Docker createProject');
      const projId = extractString(asRecord(projRes.json, 'docker proj'), ['id', 'project_id'], 'projId', {
        allowNumericId: true,
      });

      const pkRes = await client.createKey(
        projId,
        { name: 'docker-pk', kind: 'public', type: 'public', scope: 'public' },
        cookieAuth,
      );
      assertStatus(pkRes, [200, 201], 'Docker create public key');
      const publicKey = extractString(
        asRecord(pkRes.json, 'docker pk'),
        ['key', 'raw_key', 'token', 'api_key', 'secret'],
        'docker publicKey',
      );

      const skRes = await client.createKey(
        projId,
        { name: 'docker-sk', kind: 'secret', type: 'secret', scope: 'secret' },
        cookieAuth,
      );
      assertStatus(skRes, [200, 201], 'Docker create secret key');
      const secretKey = extractString(
        asRecord(skRes.json, 'docker sk'),
        ['key', 'raw_key', 'token', 'api_key', 'secret'],
        'docker secretKey',
      );
      const adminAuth = { type: 'bearer' as const, token: secretKey };

      // Build 1,200 unique UUIDv7 events (400 users x 3 funnel steps) in 12 batches x 100
      const allEvents = Array.from({ length: 400 }, (_, u) => [
        makeEvent({
          event: 'docker_s1',
          distinct_id: `du_${u}`,
          timestamp: recentPastIso(30),
          seq: 1,
        }),
        makeEvent({
          event: 'docker_s2',
          distinct_id: `du_${u}`,
          timestamp: recentPastIso(20),
          seq: 2,
        }),
        makeEvent({
          event: 'docker_s3',
          distinct_id: `du_${u}`,
          timestamp: recentPastIso(10),
          seq: 3,
        }),
      ]).flat();

      const batches = Array.from({ length: 12 }, (_, b) =>
        allEvents.slice(b * 100, (b + 1) * 100),
      );
      const dateQuery = { date_from: isoUtcDate(1), date_to: isoUtcDate(0) };
      const funnelBody = {
        steps: [{ event: 'docker_s1' }, { event: 'docker_s2' }, { event: 'docker_s3' }],
        window_seconds: 3_600,
        order: 'ordered',
        ...dateQuery,
      };
      const groupSql = 'SELECT event_name, COUNT(*) AS cnt FROM events_v GROUP BY event_name';

      const queryLatencies: number[] = [];

      // Arm A (Concurrent burst ingest) + Arm B (18 concurrent analytics/SQL queries)
      await Promise.all([
        mapConcurrent(batches, 8, async (batch, bIdx) => {
          let ok = false;
          for (let attempt = 1; attempt <= 8; attempt++) {
            const res = await client.batch(
              { sent_at: new Date().toISOString(), batch },
              { apiKey: publicKey },
            );
            assertStatus(res, [202, 429], `Docker burst batch ${bIdx} attempt ${attempt}`);
            if (res.status === 429) {
              const ra = assertHeaderPresent(res, 'retry-after', `Docker 429 batch ${bIdx}`);
              await sleepMs(Math.min(Math.max(parseRetryAfterMs(ra, `Docker batch ${bIdx}`), 50), 2_000));
              continue;
            }
            ok = true;
            break;
          }
          assert(ok, `Docker burst batch ${bIdx} failed after 8 attempts`);
        }),
        mapConcurrent(Array.from({ length: 18 }, (_, i) => i), 6, async (idx) => {
          if (idx % 3 === 0) {
            const res = await client.getOverview(projId, adminAuth, dateQuery);
            assertStatus(res, 200, `Docker concurrent overview ${idx}`);
            queryLatencies.push(res.durationMs);
          } else if (idx % 3 === 1) {
            const res = await client.queryFunnels(projId, funnelBody, adminAuth);
            assertStatus(res, 200, `Docker concurrent funnel ${idx}`);
            queryLatencies.push(res.durationMs);
          } else {
            const res = await client.runSqlQuery(projId, { sql: groupSql }, adminAuth);
            assertStatus(res, 200, `Docker concurrent SQL ${idx}`);
            queryLatencies.push(res.durationMs);
          }
        }),
      ]);

      // Wait until all 1,200 events are committed
      await pollUntil(
        async () => {
          const res = await client.runSqlQuery(
            projId,
            { sql: 'SELECT COUNT(*) AS cnt FROM events_v' },
            adminAuth,
          );
          if (res.status !== 200) return 0;
          const parsed = assertSqlQueryResponse(res, 'Docker total events count');
          return Number(getSqlCell(parsed.columns, parsed.rows[0], 'cnt', 'cnt'));
        },
        (cnt) => cnt >= 1_200,
        {
          signal: ctx.signal,
          description: 'Docker container events_v to persist >= 1,200 events',
          timeoutMs: 20_000,
          intervalMs: 150,
        },
      );

      // 12 post-burst analytics measurement queries
      const postLatencies: number[] = [];
      for (let i = 0; i < 4; i++) {
        const ov = await client.getOverview(projId, adminAuth, dateQuery);
        assertStatus(ov, 200, `Docker post-burst overview ${i}`);
        postLatencies.push(ov.durationMs);

        const fn = await client.queryFunnels(projId, funnelBody, adminAuth);
        assertStatus(fn, 200, `Docker post-burst funnel ${i}`);
        postLatencies.push(fn.durationMs);

        const sq = await client.runSqlQuery(projId, { sql: groupSql }, adminAuth);
        assertStatus(sq, 200, `Docker post-burst SQL ${i}`);
        postLatencies.push(sq.durationMs);
      }

      const allLatencies = [...queryLatencies, ...postLatencies];
      const p95Ms = computePercentile(allLatencies, 95);
      assertLatencyUnder(p95Ms, 300, '256MB Docker concurrent analytics query P95 < 300 ms');

      // Hardware cgroup & OOM assertions
      const state = await container.inspectState();
      assertEqual(state.running, true, 'Docker container still running after stress');
      assertEqual(state.oomKilled, false, 'Docker container not OOMKilled');

      const metrics = await container.readMemoryMetrics();
      assertEqual(metrics.oomKillEvents, 0, 'zero cgroup oom_kill events');
      const peakBytes = metrics.memoryPeakBytes ?? metrics.memoryCurrentBytes;
      assertInRange(
        peakBytes,
        1,
        BUDGET_150_MIB - 1,
        `Docker memory.peak (${(peakBytes / (1024 * 1024)).toFixed(1)} MiB) must stay < 150 MiB`,
      );

      stopped = true;
      const report = await container.stop();
      assertEqual(report.oomKilled, false, 'Docker stop report oomKilled === false');
    },
  },
];
