import {
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
  assertInRange,
  assertMatch,
  assertNotEqual,
  assertStatus,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractEventsPage,
  extractIngestAck,
  generateUuidV7,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
  uniqueId,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const FOUR_MIB_BYTES = 4 * 1024 * 1024;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const fa01IngestionTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA01-01',
    name: 'Oversized request body (> 4 MiB) rejected with HTTP 413 without impairing server',
    description:
      'Sends syntactically valid JSON payloads strictly exceeding 4 MiB (4,194,304 bytes) to both POST /api/v1/batch and POST /api/v1/capture, asserts HTTP 413 Payload Too Large, and verifies server liveness plus subsequent clean event ingestion.',
    tier: 2,
    featureArea: 'FA-01',
    projectFeatures: [6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'body-limit', '413', 'boundary'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa01-413');
      const nowIso = new Date().toISOString();

      // 1. Oversized /api/v1/batch (> 4 MiB)
      const oversizedBatchBody = JSON.stringify({
        sent_at: nowIso,
        batch: [
          makeEvent({
            event: 'oversized_batch_probe',
            distinct_id: uniqueId('ov_b'),
            timestamp: recentPastIso(5),
            properties: { pad: 'x'.repeat(FOUR_MIB_BYTES + 8_192) },
          }),
        ],
      });
      assert(
        Buffer.byteLength(oversizedBatchBody, 'utf8') > FOUR_MIB_BYTES,
        'oversizedBatchBody must strictly exceed 4 MiB',
      );

      const resBatch = await ctx.http.request('POST', '/api/v1/batch', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: oversizedBatchBody,
        timeoutMs: 15_000,
      });
      assertStatus(resBatch, 413, 'T2-FA01-01 >4 MiB /api/v1/batch');

      // 2. Oversized /api/v1/capture (> 4 MiB)
      const oversizedCaptureBody = JSON.stringify({
        sent_at: nowIso,
        ...makeEvent({
          event: 'oversized_capture_probe',
          distinct_id: uniqueId('ov_c'),
          timestamp: recentPastIso(4),
          properties: { pad: 'y'.repeat(FOUR_MIB_BYTES + 8_192) },
        }),
      });
      assert(
        Buffer.byteLength(oversizedCaptureBody, 'utf8') > FOUR_MIB_BYTES,
        'oversizedCaptureBody must strictly exceed 4 MiB',
      );

      const resCapture = await ctx.http.request('POST', '/api/v1/capture', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: oversizedCaptureBody,
        timeoutMs: 15_000,
      });
      assertStatus(resCapture, 413, 'T2-FA01-01 >4 MiB /api/v1/capture');

      // 3. Server liveness & clean follow-up ingestion
      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA01-01 post-413 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'T2-FA01-01 /healthz status ok');

      const recoveryEv = makeEvent({
        event: 'post_413_ok',
        distinct_id: uniqueId('ok'),
        timestamp: recentPastIso(2),
        properties: { recovered: true },
      });
      const { ack } = await ingestBatch(ctx, proj, [recoveryEv], {
        context: 'T2-FA01-01 post-413 recovery ingest',
      });
      assertEqual(ack.accepted, 1, 'post-413 recovery accepted');
      assertEqual(ack.deduplicated, 0, 'post-413 recovery deduplicated');

      const { byUuid, allEvents } = await waitForEventUuids(ctx, proj, [recoveryEv.uuid]);
      assertEqual(
        allEvents.length,
        1,
        'neither rejected 413 payload may leak into persisted project events',
      );
      const persisted = byUuid.get(recoveryEv.uuid);
      assertDefined(persisted, 'recovery event must be persisted');
      assertEqual(persisted.properties['recovered'], true, 'recovery property preserved');
    },
  },
  {
    id: 'T2-FA01-02',
    name: 'Malformed JSON, corrupted gzip/zstd, invalid event/batch schema (400) & invalid/missing auth (401)',
    description:
      'Exercises negative auth (missing/unknown/malformed keys -> 401), broken JSON, corrupted gzip/zstd payloads, and empty/missing event fields (-> 400) across /api/v1/capture and /api/v1/batch with zero 500s and zero persisted garbage.',
    tier: 2,
    featureArea: 'FA-01',
    projectFeatures: [6, 11],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'validation', 'auth', 'compression', 'negative'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa01-badreq');
      const probeEv = makeEvent({
        event: 'auth_probe',
        distinct_id: uniqueId('u'),
        timestamp: recentPastIso(5),
      });

      // 1. Auth 401 checks
      const noKeyBatch = await ctx.http.batch(
        { sent_at: new Date().toISOString(), batch: [probeEv] },
        { keyTransport: 'none' },
      );
      assertStatus(noKeyBatch, 401, 'missing api key on /api/v1/batch');

      const noKeyCapture = await ctx.http.capture(probeEv, { keyTransport: 'none' });
      assertStatus(noKeyCapture, 401, 'missing api key on /api/v1/capture');

      const unknownKey = await ctx.http.batch(
        { sent_at: new Date().toISOString(), batch: [probeEv] },
        { apiKey: 'rat_pk_0000000000000000000000000000dead', keyTransport: 'header' },
      );
      assertStatus(unknownKey, 401, 'unknown rat_pk_* on /api/v1/batch');

      const malformedBearer = await ctx.http.capture(probeEv, {
        apiKey: 'not_a_valid_key',
        keyTransport: 'bearer',
      });
      assertStatus(malformedBearer, 401, 'malformed bearer key on /api/v1/capture');

      // 2. Malformed JSON 400 checks
      const truncatedJson = await ctx.http.request('POST', '/api/v1/batch', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: '{"batch": [{"event": "broken"',
      });
      assertStatus(truncatedJson, 400, 'truncated JSON on /api/v1/batch');

      const nonJsonCapture = await ctx.http.request('POST', '/api/v1/capture', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: '<<<not-json>>>',
      });
      assertStatus(nonJsonCapture, 400, 'non-JSON body on /api/v1/capture');

      const missingBatchField = await ctx.http.request('POST', '/api/v1/batch', {
        headers: { 'X-Ratata-Api-Key': proj.publicKey },
        contentType: 'application/json',
        body: '{"wrong_field": true}',
      });
      assertStatus(missingBatchField, 400, 'missing batch field on /api/v1/batch');

      // 3. Corrupted gzip and zstd bytes (encoding: 'identity' prevents client re-compression)
      const corruptGzip = await ctx.http.request('POST', '/api/v1/batch', {
        headers: {
          'X-Ratata-Api-Key': proj.publicKey,
          'Content-Encoding': 'gzip',
        },
        contentType: 'application/json',
        encoding: 'identity',
        body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]),
      });
      assertStatus(corruptGzip, 400, 'corrupted gzip bytes on /api/v1/batch');

      const corruptZstd = await ctx.http.request('POST', '/api/v1/batch', {
        headers: {
          'X-Ratata-Api-Key': proj.publicKey,
          'Content-Encoding': 'zstd',
        },
        contentType: 'application/json',
        encoding: 'identity',
        body: new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xde, 0xad, 0xbe, 0xef]),
      });
      assertStatus(corruptZstd, 400, 'corrupted zstd bytes on /api/v1/batch');

      // 4. Empty/missing required event fields & empty batch array
      const emptyBatch = await ctx.http.batch(
        { sent_at: new Date().toISOString(), batch: [] },
        { apiKey: proj.publicKey },
      );
      assertStatus(emptyBatch, [400, 202], 'empty batch array on /api/v1/batch');
      if (emptyBatch.status === 202) {
        const emptyAck = extractIngestAck(emptyBatch, 'T2-FA01-02 emptyBatch 202');
        assertEqual(emptyAck.accepted, 0, 'empty batch accepted === 0');
        assertEqual(emptyAck.deduplicated, 0, 'empty batch deduplicated === 0');
      }

      const emptyEventCapture = await ctx.http.capture(
        { event: '', distinct_id: uniqueId('u'), properties: {} },
        { apiKey: proj.publicKey },
      );
      assertStatus(emptyEventCapture, 400, 'empty event name on /api/v1/capture');

      const missingEventCapture = await ctx.http.capture(
        { distinct_id: uniqueId('u'), properties: {} },
        { apiKey: proj.publicKey },
      );
      assertStatus(missingEventCapture, 400, 'missing event name on /api/v1/capture');

      const emptyEventBatch = await ctx.http.batch(
        {
          sent_at: new Date().toISOString(),
          batch: [{ uuid: generateUuidV7(), event: '', distinct_id: uniqueId('u'), properties: {} }],
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(emptyEventBatch, [400, 202], 'empty event name inside /api/v1/batch');
      if (emptyEventBatch.status === 202) {
        const emptyEvAck = extractIngestAck(emptyEventBatch, 'T2-FA01-02 emptyEventBatch 202');
        assertEqual(emptyEvAck.accepted, 0, 'empty event name batch accepted === 0');
        assert(
          emptyEvAck.warnings.length >= 1,
          'empty event name inside 202 batch must produce at least 1 warning',
        );
      }

      const missingDistinctCapture = await ctx.http.capture(
        { event: 'valid_name', properties: {} },
        { apiKey: proj.publicKey },
      );
      assertStatus(missingDistinctCapture, 400, 'missing distinct_id on /api/v1/capture');

      // 5. Flush sentinel & verify zero garbage persisted
      const sentinel = makeEvent({
        event: 'clean_sentinel',
        distinct_id: uniqueId('s'),
        timestamp: recentPastIso(2),
      });
      const { ack } = await ingestBatch(ctx, proj, [sentinel], {
        context: 'T2-FA01-02 clean sentinel',
      });
      assertEqual(ack.accepted, 1, 'sentinel accepted');

      const { allEvents } = await waitForEventUuids(ctx, proj, [sentinel.uuid]);
      assertEqual(allEvents.length, 1, 'exactly 1 clean sentinel event persisted');
      assertEqual(allEvents[0]?.uuid, sentinel.uuid, 'persisted event matches sentinel');
    },
  },
  {
    id: 'T2-FA01-03',
    name: 'Extreme future timestamp clamping (+48h) & $ignore_sent_at: true skew bypass',
    description:
      'Verifies that a +48h future event timestamp is clamped to <= server_now + 5min and that $ignore_sent_at: true preserves the client timestamp verbatim while a paired control event in the same +15m skewed batch has skew subtracted.',
    tier: 2,
    featureArea: 'FA-01',
    projectFeatures: [4, 6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'clock-skew', 'future-clamp', 'ignore-sent-at'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa01-future-ignore');
      const userId = uniqueId('clk');

      // 1. Extreme future timestamp (+48h)
      const beforeMs = Date.now();
      const futureRawMs = beforeMs + 48 * 3_600_000;
      const futureEv = makeEvent({
        event: 'future_48h_probe',
        distinct_id: userId,
        timestamp: new Date(futureRawMs).toISOString(),
      });
      const { ack: ackFuture } = await ingestBatch(ctx, proj, [futureEv], {
        sentAt: new Date(beforeMs).toISOString(),
        context: 'T2-FA01-03 future 48h batch',
      });
      assertEqual(ackFuture.accepted, 1, 'future 48h event accepted');

      const { byUuid: byFuture } = await waitForEventUuids(ctx, proj, [futureEv.uuid]);
      const afterMs = Date.now();
      const persistedFuture = byFuture.get(futureEv.uuid);
      assertDefined(persistedFuture, 'future_48h_probe persisted');

      assert(
        persistedFuture.timestampMs >= beforeMs - 15_000,
        `future timestamp must not zero to epoch (got ${persistedFuture.timestampMs}, beforeMs=${beforeMs})`,
      );
      assert(
        persistedFuture.timestampMs <= afterMs + 300_000,
        `future timestamp must clamp to <= server_now + 5min (got ${persistedFuture.timestampMs}, cap=${afterMs + 300_000})`,
      );
      assert(
        futureRawMs - persistedFuture.timestampMs > 47 * 3_600_000,
        'future +48h timestamp must be unmistakably clamped away from +48h',
      );

      // 2. Paired $ignore_sent_at: true vs skew-corrected control under +15m fast sent_at
      const baseMs = Date.now();
      const clientTsMs = baseMs - 600_000; // 10 min in past (no future-clamp risk)
      const fastSentAtIso = new Date(baseMs + 900_000).toISOString(); // +15 min skew

      const ignoreEv = makeEvent({
        event: 'skew_bypass_probe',
        distinct_id: userId,
        timestamp: new Date(clientTsMs).toISOString(),
        properties: { $ignore_sent_at: true, role: 'ignore' },
      });
      const controlEv = makeEvent({
        event: 'skew_control_probe',
        distinct_id: userId,
        timestamp: new Date(clientTsMs).toISOString(),
        properties: { role: 'control' },
      });

      const { ack: ackPair } = await ingestBatch(ctx, proj, [ignoreEv, controlEv], {
        sentAt: fastSentAtIso,
        context: 'T2-FA01-03 paired $ignore_sent_at batch',
      });
      assertEqual(ackPair.accepted, 2, 'paired skew batch accepted');

      const { byUuid: byPair } = await waitForEventUuids(ctx, proj, [
        ignoreEv.uuid,
        controlEv.uuid,
      ]);
      const persistedIgnore = byPair.get(ignoreEv.uuid);
      const persistedControl = byPair.get(controlEv.uuid);
      assertDefined(persistedIgnore, 'ignoreEv persisted');
      assertDefined(persistedControl, 'controlEv persisted');

      assertCloseTo(
        persistedIgnore.timestampMs,
        clientTsMs,
        5_000,
        '$ignore_sent_at: true must preserve client timestamp verbatim',
      );
      assertCloseTo(
        persistedControl.timestampMs,
        clientTsMs - 900_000,
        15_000,
        'paired control event must apply +15m skew correction',
      );
      assertInRange(
        persistedIgnore.timestampMs - persistedControl.timestampMs,
        870_000,
        930_000,
        'delta between $ignore_sent_at bypass and skew-corrected control must be ~15m',
      );
    },
  },
  {
    id: 'T2-FA01-04',
    name: 'Invalid/unparseable timestamp & pre-1970 clamping plus omitted/malformed uuid handling',
    description:
      'Verifies unparseable timestamps fall back to server_now, pre-1970 dates clamp to >= UNIX_EPOCH without panicking, omitted uuid is auto-generated as canonical UUID, and malformed non-UUID uuid returns 400 or 202 with safe repair/warning (never 500).',
    tier: 2,
    featureArea: 'FA-01',
    projectFeatures: [4, 5, 6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'timestamp', 'uuid', 'boundary', 'resilience'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa01-ts-uuid');
      const userId = uniqueId('edge_ts');

      // 1. Unparseable timestamp -> safe fallback to server_now
      const beforeMs = Date.now();
      const badTsUuid = generateUuidV7(beforeMs);
      const badTsRes = await ctx.http.batch(
        {
          sent_at: new Date(beforeMs).toISOString(),
          batch: [
            {
              uuid: badTsUuid,
              event: 'bad_ts_probe',
              distinct_id: userId,
              timestamp: 'not-a-date',
              properties: {},
            },
          ],
        },
        { apiKey: proj.publicKey },
      );
      const badTsAck = extractIngestAck(badTsRes, 'T2-FA01-04 unparseable timestamp');
      assertEqual(badTsAck.accepted, 1, 'unparseable timestamp accepted');

      const { byUuid: badTsMap } = await waitForEventUuids(ctx, proj, [badTsUuid]);
      const persistedBadTs = badTsMap.get(badTsUuid);
      assertDefined(persistedBadTs, 'bad_ts_probe persisted');
      assertCloseTo(
        persistedBadTs.timestampMs,
        beforeMs,
        15_000,
        'unparseable timestamp must fall back to server now',
      );

      // 2. Pre-1970 out-of-range year -> clamped within [UNIX_EPOCH .. now + 5m]
      const pre1970Uuid = generateUuidV7();
      const pre1970Res = await ctx.http.batch(
        {
          sent_at: new Date().toISOString(),
          batch: [
            {
              uuid: pre1970Uuid,
              event: 'pre1970_probe',
              distinct_id: userId,
              timestamp: '1960-05-15T12:00:00.000Z',
              properties: {},
            },
          ],
        },
        { apiKey: proj.publicKey },
      );
      const pre1970Ack = extractIngestAck(pre1970Res, 'T2-FA01-04 pre-1970 timestamp');
      assertEqual(pre1970Ack.accepted, 1, 'pre-1970 event accepted');

      const { byUuid: pre1970Map } = await waitForEventUuids(ctx, proj, [pre1970Uuid]);
      const persistedPre1970 = pre1970Map.get(pre1970Uuid);
      assertDefined(persistedPre1970, 'pre1970_probe persisted');
      assert(
        Number.isFinite(persistedPre1970.timestampMs) &&
          persistedPre1970.timestampMs >= 0 &&
          persistedPre1970.timestampMs <= Date.now() + 300_000,
        `pre-1970 timestamp must clamp within [0, now+5m], got ${persistedPre1970.timestampMs}`,
      );

      // 3. Omitted uuid (raw JSON without uuid field) -> server auto-generates valid UUID
      const omittedRes = await ctx.http.capture(
        {
          event: 'omitted_uuid_probe',
          distinct_id: userId,
          timestamp: recentPastIso(5),
          properties: { kind: 'no_uuid' },
        },
        { apiKey: proj.publicKey },
      );
      const omittedAck = extractIngestAck(omittedRes, 'T2-FA01-04 omitted uuid');
      assertEqual(omittedAck.accepted, 1, 'omitted uuid event accepted');

      const omittedEvents = await pollUntil(
        async () => {
          const listRes = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
            event: 'omitted_uuid_probe',
            limit: 10,
          });
          return extractEventsPage(listRes, 'T2-FA01-04 omitted_uuid_probe').items;
        },
        (items) => items.length >= 1,
        {
          signal: ctx.signal,
          description: 'omitted_uuid_probe event to persist with server-generated UUID',
          timeoutMs: 6_000,
          intervalMs: 50,
        },
      );
      const persistedOmitted = omittedEvents[0];
      assertDefined(persistedOmitted, 'omitted_uuid_probe row present');
      assertMatch(
        persistedOmitted.uuid,
        CANONICAL_UUID_RE,
        'server-generated UUID for omitted uuid must be canonical UUID format',
      );

      // 4. Malformed non-UUID uuid -> clean 400 or 202 with repair/warning, NEVER 500
      const badUuidRes = await ctx.http.capture(
        {
          uuid: 'not-a-valid-uuid-12345',
          event: 'malformed_uuid_probe',
          distinct_id: userId,
          timestamp: recentPastIso(3),
          properties: {},
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(badUuidRes, [202, 400], 'malformed uuid must return 400 or 202, never 500');
      if (badUuidRes.status === 202) {
        const badUuidAck = extractIngestAck(badUuidRes, 'T2-FA01-04 malformed uuid 202');
        if (badUuidAck.accepted === 1) {
          const malformedList = await pollUntil(
            async () => {
              const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, {
                event: 'malformed_uuid_probe',
                limit: 10,
              });
              return extractEventsPage(res, 'T2-FA01-04 malformed_uuid_probe').items;
            },
            (items) => items.length >= 1,
            {
              signal: ctx.signal,
              description: 'repaired malformed_uuid_probe event to persist',
              timeoutMs: 6_000,
              intervalMs: 50,
            },
          );
          const repaired = malformedList[0];
          assertDefined(repaired, 'repaired malformed_uuid_probe row');
          assert(
            CANONICAL_UUID_RE.test(repaired.uuid) || badUuidAck.warnings.length >= 1,
            `malformed uuid accepted via 202 must either repair to canonical UUID (got "${repaired.uuid}") or emit warning`,
          );
        } else {
          assert(
            badUuidAck.warnings.length >= 1,
            'rejected malformed uuid via 202 must include a warning',
          );
        }
      }

      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA01-04 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'T2-FA01-04 /healthz status ok');
    },
  },
  {
    id: 'T2-FA01-05',
    name: 'Cross-project UUID dedup isolation (project_id, uuid) & large nested Unicode/special-char properties',
    description:
      'Ingests the exact same UUIDv7 carrying a ~24 KiB nested Unicode/emoji/SQL-escaped payload into two separate projects, asserting zero cross-project deduplication collision and bit-exact lossless props_zstd round-trip in both tenants.',
    tier: 2,
    featureArea: 'FA-01',
    projectFeatures: [5, 6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'dedup', 'isolation', 'unicode', 'zstd-props'],
    async run(ctx) {
      const projA = await bootstrapProject(ctx, 't2-fa01-iso-a');
      const projB = await bootstrapProject(ctx, 't2-fa01-iso-b');
      assertNotEqual(projA.projectId, projB.projectId, 'distinct project IDs');
      assertNotEqual(projA.publicKey, projB.publicKey, 'distinct public keys');

      const sharedUuid = generateUuidV7();
      const nested = {
        level1: {
          level2: {
            emoji: '🚀👨‍👩‍👧‍👦🎉',
            cjk: '日本語テストデータ中文한국어',
            arabic: 'مرحبا بالعالم',
            quotes: 'He said "hello" & \'bye\' \\ path/to\\file',
            sqlChars: "'; DROP TABLE events; --",
            nums: [0, -1, 3.141592653589793, 9007199254740991],
            flags: [true, false, null],
          },
        },
      };
      const largeUnicodeText = 'αβγδ-テスト-🚀-'.repeat(1_000);

      // 1. Ingest into Project A and wait for WAL + event_dedup commit
      const evA = makeEvent({
        uuid: sharedUuid,
        event: 'tenant_unicode_probe',
        distinct_id: uniqueId('ua'),
        timestamp: recentPastIso(10),
        properties: { tenant: 'A', nested, large_text: largeUnicodeText },
      });
      const { ack: ackA } = await ingestBatch(ctx, projA, [evA], {
        context: 'T2-FA01-05 Project A ingest',
      });
      assertEqual(ackA.accepted, 1, 'Project A accepted');
      assertEqual(ackA.deduplicated, 0, 'Project A deduplicated');
      await waitForEventUuids(ctx, projA, [sharedUuid]);

      // 2. Ingest exact same UUID into Project B -> must NOT collide with Project A
      const evB = makeEvent({
        uuid: sharedUuid,
        event: 'tenant_unicode_probe',
        distinct_id: uniqueId('ub'),
        timestamp: recentPastIso(8),
        properties: { tenant: 'B', nested, large_text: largeUnicodeText },
      });
      const { ack: ackB } = await ingestBatch(ctx, projB, [evB], {
        context: 'T2-FA01-05 Project B ingest',
      });
      assertEqual(ackB.accepted, 1, 'Project B accepted without cross-project dedup collision');
      assertEqual(ackB.deduplicated, 0, 'Project B deduplicated must be 0');
      await waitForEventUuids(ctx, projB, [sharedUuid]);

      // 3. Re-fetch both projects and verify complete isolation & lossless props_zstd round-trip
      const pageA = await waitForEventUuids(ctx, projA, [sharedUuid]);
      const pageB = await waitForEventUuids(ctx, projB, [sharedUuid]);

      assertEqual(pageA.allEvents.length, 1, 'Project A has exactly 1 event');
      assertEqual(pageB.allEvents.length, 1, 'Project B has exactly 1 event');

      const storedA = pageA.byUuid.get(sharedUuid);
      const storedB = pageB.byUuid.get(sharedUuid);
      assertDefined(storedA, 'Project A event found');
      assertDefined(storedB, 'Project B event found');

      assertEqual(storedA.properties['tenant'], 'A', 'Project A tenant tag');
      assertEqual(storedB.properties['tenant'], 'B', 'Project B tenant tag');
      assertEqual(storedA.properties['nested'], nested, 'Project A nested Unicode/special props');
      assertEqual(storedB.properties['nested'], nested, 'Project B nested Unicode/special props');
      assertEqual(
        storedA.properties['large_text'],
        largeUnicodeText,
        'Project A ~24 KiB Unicode string lossless round-trip',
      );
      assertEqual(
        storedB.properties['large_text'],
        largeUnicodeText,
        'Project B ~24 KiB Unicode string lossless round-trip',
      );
    },
  },
];
