import * as zlib from 'node:zlib';
import * as fzstd from 'fzstd';
import {
  assert,
  assertContentType,
  assertDefined,
  assertEqual,
  assertInRange,
  assertLatencyUnder,
  assertMatch,
  assertStatus,
} from '../../harness/assertions.js';
import { HARD_256MB_BYTES } from '../../harness/docker-256m.js';
import { RatataHttpClient } from '../../harness/http-client.js';
import { RtrpCompression, buildGoldenWebRrwebFrame } from '../../harness/rtrp.js';
import { startS3Mock } from '../../harness/s3-mock.js';
import {
  asRecord,
  assertSqlQueryResponse,
  bootstrapProject,
  extractArray,
  extractHealthTelemetry,
  extractNumber,
  extractOptionalString,
  extractPersonsPage,
  extractString,
  getSqlCell,
  ingestBatch,
  isoUtcDate,
  makeEvent,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'utf8');
const BUDGET_150_MIB = 150 * 1024 * 1024;
const BUDGET_5_GIB = 5 * 1024 * 1024 * 1024;

export const fa13OpsDockerTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA13-01',
    name: 'Authenticated /api/admin/health exposes live RSS, SQLite/WAL sizes, ingest/query metrics, Tigris counters, backup status, and projected cost < $5/mo',
    description:
      'Ingests 5 events and executes an overview query, then inspects authenticated GET /api/admin/health asserting all 7 operational telemetry domains and < $5.00/mo cost ceiling.',
    tier: 1,
    featureArea: 'FA-13',
    projectFeatures: [1, 12, 20],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['ops', 'health', 'telemetry', 'cost', 'rss'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa13-01');
      const userId = uniqueId('health_usr');

      const events = Array.from({ length: 5 }, (_, i) =>
        makeEvent({
          event: 'health_probe_event',
          distinct_id: userId,
          timestamp: recentPastIso(15 - i),
          properties: { idx: i },
        }),
      );
      await ingestBatch(ctx, proj, events, { context: 'T1-FA13-01 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const ovRes = await ctx.http.getOverview(proj.projectId, proj.adminAuth, {
        date_from: isoUtcDate(1),
        date_to: isoUtcDate(0),
      });
      assertStatus(ovRes, 200, 'T1-FA13-01 warm overview query');

      const healthRes = await ctx.http.getAdminHealth(proj.adminAuth);
      assertStatus(healthRes, 200, 'T1-FA13-01 GET /api/admin/health');
      assertContentType(healthRes, 'application/json', 'T1-FA13-01 /api/admin/health');

      const t = extractHealthTelemetry(healthRes.json, 'T1-FA13-01 /api/admin/health');

      assertInRange(t.rssBytes, 1, BUDGET_150_MIB - 1, 'live process RSS < 150 MiB');
      assert(t.coreDbBytes > 0, `core.db size must be > 0, got ${t.coreDbBytes}`);
      assert(t.eventsDbBytes >= 0, `events.db size must be >= 0, got ${t.eventsDbBytes}`);
      assert(t.walBytes >= 0, `WAL size must be >= 0, got ${t.walBytes}`);
      assert(
        t.coreDbBytes + t.eventsDbBytes + t.walBytes < BUDGET_5_GIB,
        'combined SQLite + WAL footprint must stay below 5 GiB volume budget',
      );
      assert(t.ingestEventsPerSec >= 0, 'ingestEventsPerSec >= 0');
      assertInRange(t.ingestQueueDepth, 0, 4_096, 'ingestQueueDepth within 0..4096 channel cap');
      assertInRange(t.queryLatencyP95Ms, 0, 299.999, 'queryLatencyP95Ms < 300 ms SLA');
      assert(t.tigrisPutCount >= 0, 'tigrisPutCount >= 0');
      assert(t.tigrisGetCount >= 0, 'tigrisGetCount >= 0');
      assert(t.tigrisBytes >= 0, 'tigrisBytes >= 0');
      assertDefined(t.backupStatus, 'backupStatus defined');
      assertInRange(
        t.projectedMonthlyCostUsd,
        0.01,
        4.9999,
        'projected monthly Fly.io + Tigris cost must be strictly < $5.00/mo',
      );
    },
  },
  {
    id: 'T1-FA13-02',
    name: 'On-demand SQLite-to-Tigris backup uploads valid Zstd-compressed core.db under backups/core/ with minimal PUTs',
    description:
      'Triggers POST /api/admin/backups/run on an isolated server wired to S3Mock, verifies 1..3 PUTs, valid backups/core/*.db.zst object, and byte-identical Zstd decompression to a valid SQLite 3 database.',
    tier: 1,
    featureArea: 'FA-13',
    projectFeatures: [5, 19],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 45_000,
    tags: ['ops', 'backup', 'tigris', 'zstd', 'sqlite'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T1-FA13-02');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't1-fa13-02');

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'backup_marker_flag',
          name: 'Backup Marker Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: {},
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(flagRes, [200, 201], 'create backup marker flag');

      const events = Array.from({ length: 3 }, (_, i) =>
        makeEvent({ event: 'backup_probe', distinct_id: uniqueId('bk'), properties: { idx: i } }),
      );
      await ingestBatch(ctx, proj, events, { context: 'T1-FA13-02 seed' });
      await waitForEventUuids(ctx, proj, events.map((e) => e.uuid));

      const beforePuts = s3.getStats().putCount;
      const runRes = await ctx.http.runBackup(proj.adminAuth, { timeoutMs: 30_000 });
      assertStatus(runRes, [200, 201, 202], 'T1-FA13-02 POST /api/admin/backups/run');

      const coreBackups = await pollUntil(
        async () => s3.objectsByPrefix('backups/core/'),
        (objs) => objs.length >= 1,
        {
          signal: ctx.signal,
          description: 'backups/core/*.db.zst object uploaded to S3 mock',
          timeoutMs: 15_000,
          intervalMs: 150,
        },
      );

      const backupList = await pollUntil(
        async () => {
          const listRes = await ctx.http.listBackups(proj.adminAuth);
          assertStatus(listRes, 200, 'T1-FA13-02 GET /api/admin/backups');
          return extractArray(
            listRes.json,
            ['backups', 'items', 'data', 'results'],
            'listBackups',
          );
        },
        (items) => items.length >= 1,
        {
          signal: ctx.signal,
          description: 'GET /api/admin/backups to record >= 1 completed backup',
          timeoutMs: 10_000,
          intervalMs: 150,
        },
      );
      assert(backupList.length >= 1, 'GET /api/admin/backups must list >= 1 completed backup');

      const afterPuts = s3.getStats().putCount;
      const deltaPuts = afterPuts - beforePuts;
      assertInRange(
        deltaPuts,
        1,
        3,
        'SQLite backup must upload in 1..3 PUTs (zero micro-fragment PUT explosion)',
      );

      const coreObj = coreBackups[coreBackups.length - 1];
      assertDefined(coreObj, 'latest core.db backup object');
      assertMatch(coreObj.key, /^backups\/core\/.+\.db\.zst$/, 'canonical core backup key');

      // Dual-decoder verification: Node native zlib.zstdDecompressSync AND independent fzstd.decompress
      const rawBytes = new Uint8Array(coreObj.body);
      const viaNode = Buffer.from(zlib.zstdDecompressSync(rawBytes));
      const viaFzstd = Buffer.from(fzstd.decompress(rawBytes));

      assert(
        viaNode.equals(viaFzstd),
        'zlib.zstdDecompressSync and fzstd.decompress outputs must be byte-for-byte identical',
      );
      assert(
        viaNode.byteLength >= 4_096,
        `Decompressed SQLite database must be >= 4096 bytes, got ${viaNode.byteLength}`,
      );
      assert(
        viaNode.subarray(0, 16).equals(SQLITE_HEADER_MAGIC),
        'Decompressed core.db backup must start with canonical "SQLite format 3\\0" header',
      );
    },
  },
  {
    id: 'T1-FA13-03',
    name: 'CLI backup-now and restore into fresh empty dataDir recovers exact events, persons, and feature flags',
    description:
      'Seeds project, feature flag, identified person, and 4 events; runs CLI backup-now; restores into a brand-new empty directory via CLI restore; boots a new server on the restored directory; and asserts 100% state recovery.',
    tier: 1,
    featureArea: 'FA-13',
    projectFeatures: [5, 19],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['ops', 'cli', 'backup-now', 'restore', 'disaster-recovery'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T1-FA13-03');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't1-fa13-03');

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'restore_flag_check',
          name: 'Restore Flag Check',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: { restored: true } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(flagRes, [200, 201], 'create restore_flag_check');

      const idEv = makeEvent({
        event: '$identify',
        distinct_id: 'user_restore_1',
        properties: { $set: { plan: 'enterprise', recovery_tag: 'dr_2026' } },
      });
      const markerEvs = Array.from({ length: 4 }, (_, i) =>
        makeEvent({
          event: 'restore_marker_event',
          distinct_id: 'user_restore_1',
          properties: { seq_idx: i },
        }),
      );
      await ingestBatch(ctx, proj, [idEv, ...markerEvs], { context: 'T1-FA13-03 seed' });
      await waitForEventUuids(ctx, proj, [idEv.uuid, ...markerEvs.map((e) => e.uuid)]);

      // Step 1: CLI backup-now
      const backupCli = await ctx.runServerCli('backup-now', [], { timeoutMs: 30_000 });
      assertEqual(
        backupCli.exitCode,
        0,
        `ratata-server backup-now failed (stderr: ${backupCli.stderr.slice(0, 400)})`,
      );
      assert(
        s3.objectsByPrefix('backups/core/').length >= 1,
        'backup-now must upload core backup to S3 mock',
      );

      // Step 2: CLI restore into a fresh empty directory
      const restoredDir = await ctx.createTempDir('ratata-e2e-restored-');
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

      // Step 3: Boot fresh ratata-server pointed at restoredDir
      const restoredSrv = await ctx.spawnIsolatedServer({
        dataDir: restoredDir,
        keepDataDir: true,
        encryptionKey: ctx.server.encryptionKey,
        s3Config: ctx.server.s3Config,
      });
      const restoredHttp = new RatataHttpClient(restoredSrv.baseUrl, { signal: ctx.signal });

      const healthz = await restoredHttp.healthz();
      assertStatus(healthz, 200, 'restored server /healthz');

      // Verify project persisted
      const projectsRes = await restoredHttp.listProjects(proj.adminAuth);
      assertStatus(projectsRes, 200, 'restored server listProjects');
      const projectsList = extractArray(
        projectsRes.json,
        ['projects', 'items', 'data', 'results'],
        'restored projects',
      );
      assert(
        projectsList.some(
          (p) =>
            extractOptionalString(asRecord(p, 'project'), ['id', 'project_id'], true) ===
            proj.projectId,
        ),
        `Restored server must contain project ${proj.projectId}`,
      );

      // Verify feature flag + payload recovered
      const evalRes = await restoredHttp.evaluateFlags(
        { distinct_id: 'user_restore_1' },
        { apiKey: proj.publicKey },
      );
      assertStatus(evalRes, 200, 'restored server evaluateFlags');
      const evalObj = asRecord(evalRes.json, 'restored eval body');
      const flags = asRecord(evalObj['flags'], 'restored flags');
      const payloads = asRecord(evalObj['payloads'], 'restored payloads');
      assertEqual(flags['restore_flag_check'], true, 'restored flag evaluates true');
      assertEqual(payloads['restore_flag_check'], { restored: true }, 'restored flag payload');

      // Verify person + properties recovered
      const personsRes = await restoredHttp.listPersons(proj.projectId, proj.adminAuth, {
        limit: 50,
      });
      const personsPage = extractPersonsPage(personsRes, 'restored listPersons');
      const restoredPerson = personsPage.items.find((p) =>
        p.distinct_ids.includes('user_restore_1'),
      );
      assertDefined(restoredPerson, 'user_restore_1 must be recovered');
      assertEqual(
        restoredPerson.properties['recovery_tag'],
        'dr_2026',
        'restored person recovery_tag',
      );

      // Verify all 4 restore_marker_event rows recovered
      const sqlRes = await restoredHttp.runSqlQuery(
        proj.projectId,
        { sql: "SELECT COUNT(*) AS cnt FROM events_v WHERE event_name = 'restore_marker_event'" },
        proj.adminAuth,
      );
      const sqlParsed = assertSqlQueryResponse(sqlRes, 'restored server SQL check');
      assertEqual(
        Number(getSqlCell(sqlParsed.columns, sqlParsed.rows[0], 'cnt', 'restored.cnt')),
        4,
        'exact 4 restore_marker_event rows recovered after restore',
      );
    },
  },
  {
    id: 'T1-FA13-04',
    name: 'Tigris bucket 7-day Lifecycle XML policy for replays/ prefix is configured on S3 mock',
    description:
      'Verifies that ratata-server installs an Enabled 7-day S3/Tigris Lifecycle XML expiration policy covering the replays/ prefix on the bucket.',
    tier: 1,
    featureArea: 'FA-13',
    projectFeatures: [5, 16],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    tags: ['ops', 'tigris', 'lifecycle', 'retention'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T1-FA13-04');
      const s3 = ctx.s3Mock;

      if (s3.getParsedLifecycleRules().length === 0) {
        const proj = await bootstrapProject(ctx, 't1-fa13-04');
        const frame = buildGoldenWebRrwebFrame({
          baseTsMs: Date.now() - 5_000,
          compression: RtrpCompression.Gzip,
          isFinal: true,
        });
        const ingestRes = await ctx.http.ingestReplay(frame.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${frame.sessionId}:${frame.windowId}:0`,
        });
        assertStatus(ingestRes, 202, 'T1-FA13-04 trigger replay lifecycle installation');
      }

      const rules = await pollUntil(
        async () => s3.getParsedLifecycleRules(),
        (list) => list.length >= 1,
        {
          signal: ctx.signal,
          description: 'S3 mock to receive 7-day Lifecycle XML rule for replays/',
          timeoutMs: 4_000,
          intervalMs: 100,
        },
      );

      assert(
        s3.getStats().lifecyclePutCount >= 1,
        `Expected lifecyclePutCount >= 1, got ${s3.getStats().lifecyclePutCount}`,
      );
      const xml = s3.getLifecycleXml();
      assertDefined(xml, 'Lifecycle XML must be stored on S3 mock');
      assert(xml.trim().length > 0, 'Lifecycle XML must be non-empty');

      const replayRule = rules.find(
        (r) =>
          /^replays\/?$/i.test(r.prefix) &&
          r.status.toLowerCase() === 'enabled' &&
          r.expirationDays === 7,
      );
      assertDefined(
        replayRule,
        `Expected Enabled 7-day lifecycle rule for prefix "replays/", got: ${JSON.stringify(rules)}`,
      );
    },
  },
  {
    id: 'T1-FA13-05',
    name: 'Single-binary ratata:e2e Docker container runs under strict 256 MB / 0 swap ceiling with peak < 150 MiB',
    description:
      'Launches ratata:e2e under --memory=256m --memory-swap=256m wired to a 0.0.0.0-bound host S3 mock via host.docker.internal, drives 50 events + overview analytics, and asserts cgroup ceiling, < 300ms latency, zero OOM kills, and < 150 MiB peak RSS.',
    tier: 1,
    featureArea: 'FA-13',
    projectFeatures: [12, 26],
    requirements: { requiresServer: false, requiresDocker: true },
    timeoutMs: 90_000,
    tags: ['ops', 'docker', '256mb', 'cgroup', 'memory'],
    async run(ctx) {
      const dockerS3 = await startS3Mock({ host: '0.0.0.0', initialBuckets: ['ratata-e2e'] });
      ctx.addCleanup(async () => {
        await dockerS3.close();
      });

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

      const ceilingMetrics = await container.verifyHard256mCeiling();
      assertEqual(
        ceilingMetrics.memoryMaxBytes,
        HARD_256MB_BYTES,
        'container memory.max must equal exact 256 MiB (268,435,456)',
      );
      assertEqual(
        ceilingMetrics.memorySwapMaxBytes,
        0,
        'container memory.swap.max must equal 0 (no swap headroom)',
      );

      const client = new RatataHttpClient(container.baseUrl, { signal: ctx.signal });
      const healthz = await client.healthz();
      assertStatus(healthz, 200, 'Docker container /healthz');
      assertEqual(healthz.json?.status, 'ok', 'Docker /healthz status ok');

      const loginRes = await client.authLogin(container.adminEmail, container.adminPassword);
      assertStatus(loginRes, [200, 204], 'Docker container admin login');
      const cookieAuth = { type: 'cookie' as const };

      const projRes = await client.createProject({ name: 'docker-256m-smoke' }, cookieAuth);
      assertStatus(projRes, [200, 201], 'Docker createProject');
      const projId = extractString(asRecord(projRes.json, 'docker project'), ['id', 'project_id'], 'projId', {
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

      const batchEvents = Array.from({ length: 50 }, (_, i) =>
        makeEvent({
          event: 'docker_256m_event',
          distinct_id: `docker_u_${i % 10}`,
          timestamp: recentPastIso(20),
          properties: { idx: i },
        }),
      );
      const batchRes = await client.batch(
        { sent_at: new Date().toISOString(), batch: batchEvents },
        { apiKey: publicKey, keyTransport: 'header' },
      );
      assertStatus(batchRes, 202, 'Docker 50-event batch');

      const overviewRes = await pollUntil(
        async () => {
          const res = await client.getOverview(projId, cookieAuth, {
            date_from: isoUtcDate(1),
            date_to: isoUtcDate(0),
          });
          assertStatus(res, 200, 'Docker overview');
          return res;
        },
        (res) =>
          extractNumber(
            asRecord(res.json, 'docker overview'),
            ['total_events', 'events_count', 'event_count'],
            'total_events',
          ) >= 50,
        {
          signal: ctx.signal,
          description: 'Docker container overview to observe all 50 ingested events',
          timeoutMs: 10_000,
          intervalMs: 150,
        },
      );
      assertLatencyUnder(overviewRes.durationMs, 300, 'Docker container analytics overview SLA');

      const state = await container.inspectState();
      assertEqual(state.running, true, 'Docker container must still be running');
      assertEqual(state.oomKilled, false, 'Docker container must not be OOMKilled');

      const postMetrics = await container.readMemoryMetrics();
      assertEqual(postMetrics.oomKillEvents, 0, 'zero cgroup oom_kill events');
      const peakBytes = postMetrics.memoryPeakBytes ?? postMetrics.memoryCurrentBytes;
      assertInRange(
        peakBytes,
        1,
        BUDGET_150_MIB - 1,
        `Docker peak memory (${(peakBytes / (1024 * 1024)).toFixed(1)} MiB) must remain < 150 MiB`,
      );

      stopped = true;
      const report = await container.stop();
      assertEqual(report.oomKilled, false, 'Docker stop report confirms oomKilled=false');
    },
  },
];
