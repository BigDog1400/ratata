import {
  assert,
  assertCloseTo,
  assertDefined,
  assertEqual,
} from '../../harness/assertions.js';
import {
  bootstrapProject,
  extractIngestAck,
  extractPersonDetail,
  generateUuidV7,
  ingestBatch,
  isoOffsetMs,
  makeEvent,
  uniqueId,
  waitForEventUuids,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

export const fa01IngestionTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA01-01',
    name: 'Single event capture (POST /api/v1/capture) & Explorer persistence',
    description:
      'Captures a single event via POST /api/v1/capture using X-Ratata-Api-Key and verifies 202 acceptance and exact persistence via the Events Explorer API.',
    tier: 1,
    featureArea: 'FA-01',
    projectFeatures: [6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'capture', 'explorer', 'smoke'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa01-single');
      const uuid = generateUuidV7();
      const distinctId = uniqueId('usr');
      const sessionId = generateUuidV7();
      const windowId = generateUuidV7();
      const nowIso = new Date().toISOString();

      const res = await ctx.http.capture(
        {
          uuid,
          event: 'signup_clicked',
          distinct_id: distinctId,
          timestamp: nowIso,
          sent_at: nowIso,
          seq: 1,
          properties: {
            $session_id: sessionId,
            $window_id: windowId,
            plan: 'starter',
            price_cents: 4900,
            annual: true,
          },
        },
        { apiKey: proj.publicKey, keyTransport: 'header' },
      );

      const ack = extractIngestAck(res, 'T1-FA01-01 capture');
      assertEqual(ack.accepted, 1, 'accepted count');
      assertEqual(ack.deduplicated, 0, 'deduplicated count');
      assertEqual(ack.warnings.length, 0, 'warnings should be empty');

      const { byUuid, allEvents } = await waitForEventUuids(ctx, proj, [uuid]);
      assertEqual(allEvents.length, 1, 'isolated project must contain exactly 1 persisted event');

      const ev = byUuid.get(uuid);
      assertDefined(ev, 'persisted event must be indexed by uuid');
      assertEqual(ev.uuid, uuid, 'event uuid');
      assertEqual(ev.event, 'signup_clicked', 'event name');
      assertEqual(ev.distinct_id, distinctId, 'event distinct_id');
      assertEqual(ev.properties['plan'], 'starter', 'event property plan');
      assertEqual(ev.properties['price_cents'], 4900, 'event property price_cents');
      assertEqual(ev.properties['annual'], true, 'event property annual');
      assertEqual(ev.session_id, sessionId, 'event $session_id');
      assertEqual(ev.window_id, windowId, 'event $window_id');
      assertCloseTo(ev.timestampMs, Date.parse(nowIso), 10_000, 'persisted event timestamp');
    },
  },
  {
    id: 'T1-FA01-02',
    name: 'Multi-event batch capture (POST /api/v1/batch) with all 4 rat_pk_* transports',
    description:
      'Sends 2-event batches via X-Ratata-Api-Key header, Authorization Bearer, JSON body api_key, and query ?api_key=, asserting 202 acceptance and exact persistence of all 8 events.',
    tier: 1,
    featureArea: 'FA-01',
    projectFeatures: [6, 11],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'batch', 'api-key-transports'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa01-transports');
      const transports = ['header', 'bearer', 'body', 'query'] as const;
      const expectedByTransport = new Map<string, readonly string[]>();
      const allUuids: string[] = [];

      for (const transport of transports) {
        const distinctId = uniqueId(transport);
        const ev0 = makeEvent({
          event: 'batch_transport_check',
          distinct_id: distinctId,
          seq: 1,
          properties: { transport, batch_index: 0 },
        });
        const ev1 = makeEvent({
          event: 'batch_transport_check',
          distinct_id: distinctId,
          seq: 2,
          properties: { transport, batch_index: 1 },
        });
        const { ack } = await ingestBatch(ctx, proj, [ev0, ev1], {
          keyTransport: transport,
          context: `T1-FA01-02 batch (${transport})`,
        });
        assertEqual(ack.accepted, 2, `accepted count for transport=${transport}`);
        assertEqual(ack.deduplicated, 0, `deduplicated count for transport=${transport}`);
        expectedByTransport.set(transport, [ev0.uuid, ev1.uuid]);
        allUuids.push(ev0.uuid, ev1.uuid);
      }

      const { byUuid, allEvents } = await waitForEventUuids(ctx, proj, allUuids);
      assertEqual(allEvents.length, 8, 'total persisted events across all 4 transports');

      for (const transport of transports) {
        const uuids = expectedByTransport.get(transport);
        assertDefined(uuids, `expected uuids for transport=${transport}`);
        const firstUuid = uuids[0];
        const secondUuid = uuids[1];
        assertDefined(firstUuid, 'first transport uuid');
        assertDefined(secondUuid, 'second transport uuid');

        const persisted0 = byUuid.get(firstUuid);
        const persisted1 = byUuid.get(secondUuid);
        assertDefined(persisted0, `persisted event 0 for ${transport}`);
        assertDefined(persisted1, `persisted event 1 for ${transport}`);
        assertEqual(persisted0.properties['transport'], transport, `${transport}[0] transport prop`);
        assertEqual(persisted0.properties['batch_index'], 0, `${transport}[0] batch_index`);
        assertEqual(persisted1.properties['transport'], transport, `${transport}[1] transport prop`);
        assertEqual(persisted1.properties['batch_index'], 1, `${transport}[1] batch_index`);
      }
    },
  },
  {
    id: 'T1-FA01-03',
    name: 'Compressed ingestion (gzip, zstd) & CORS-simple text/plain unload beacon',
    description:
      'Verifies POST /api/v1/batch decodes Content-Encoding: gzip, Content-Encoding: zstd, and text/plain sendBeacon payloads losslessly through props_zstd storage.',
    tier: 1,
    featureArea: 'FA-01',
    projectFeatures: [6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'gzip', 'zstd', 'text-plain', 'beacon'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa01-compression');
      const marker = 'ratata-compress-'.repeat(16);

      const gzipEvs = [
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('gz'),
          properties: { payload_kind: 'gzip', idx: 0, marker },
        }),
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('gz'),
          properties: { payload_kind: 'gzip', idx: 1, marker },
        }),
      ];
      const zstdEvs = [
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('zst'),
          properties: { payload_kind: 'zstd', idx: 0, marker },
        }),
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('zst'),
          properties: { payload_kind: 'zstd', idx: 1, marker },
        }),
      ];
      const beaconEvs = [
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('bcn'),
          properties: { payload_kind: 'beacon_text_plain', idx: 0, marker },
        }),
        makeEvent({
          event: 'encoding_probe',
          distinct_id: uniqueId('bcn'),
          properties: { payload_kind: 'beacon_text_plain', idx: 1, marker },
        }),
      ];

      const { ack: gzAck } = await ingestBatch(ctx, proj, gzipEvs, {
        keyTransport: 'header',
        encoding: 'gzip',
        contentType: 'application/json',
        context: 'T1-FA01-03 gzip batch',
      });
      assertEqual(gzAck.accepted, 2, 'gzip accepted');
      assertEqual(gzAck.deduplicated, 0, 'gzip deduplicated');

      const { ack: zstAck } = await ingestBatch(ctx, proj, zstdEvs, {
        keyTransport: 'bearer',
        encoding: 'zstd',
        contentType: 'application/json',
        context: 'T1-FA01-03 zstd batch',
      });
      assertEqual(zstAck.accepted, 2, 'zstd accepted');
      assertEqual(zstAck.deduplicated, 0, 'zstd deduplicated');

      const { ack: bcnAck } = await ingestBatch(ctx, proj, beaconEvs, {
        keyTransport: 'query',
        encoding: 'identity',
        contentType: 'text/plain',
        context: 'T1-FA01-03 text/plain beacon batch',
      });
      assertEqual(bcnAck.accepted, 2, 'text/plain beacon accepted');
      assertEqual(bcnAck.deduplicated, 0, 'text/plain beacon deduplicated');

      const allBuilt = [...gzipEvs, ...zstdEvs, ...beaconEvs];
      const allUuids = allBuilt.map((e) => e.uuid);
      const { byUuid, allEvents } = await waitForEventUuids(ctx, proj, allUuids);
      assertEqual(allEvents.length, 6, 'all 6 compressed/beacon events must persist');

      for (const built of allBuilt) {
        const persisted = byUuid.get(built.uuid);
        assertDefined(persisted, `persisted event ${built.uuid}`);
        assertEqual(
          persisted.properties['payload_kind'],
          built.properties['payload_kind'],
          'payload_kind survived decompression',
        );
        assertEqual(
          persisted.properties['marker'],
          marker,
          'full compressible marker string survived storage byte-for-byte',
        );
      }
    },
  },
  {
    id: 'T1-FA01-04',
    name: 'Idempotent UUIDv7 deduplication across retries & intra-batch duplicates',
    description:
      'Verifies (project_id, uuid) idempotent deduplication across offline retries with shifted sent_at and intra-batch duplicates, preserving original event properties.',
    tier: 1,
    featureArea: 'FA-01',
    projectFeatures: [5, 6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'idempotency', 'dedup', 'uuidv7'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa01-dedup');
      const userId = uniqueId('offline_user');
      const u1 = generateUuidV7();
      const u2 = generateUuidV7();
      const u3 = generateUuidV7();
      const u4 = generateUuidV7();

      // Step 1: initial batch
      const { ack: ack1 } = await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            uuid: u1,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 1, origin: 'first' },
          }),
          makeEvent({
            uuid: u2,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 1, origin: 'first' },
          }),
        ],
        { context: 'T1-FA01-04 initial batch' },
      );
      assertEqual(ack1.accepted, 2, 'initial accepted');
      assertEqual(ack1.deduplicated, 0, 'initial deduplicated');

      // Step 2: guarantee WAL commit to event_dedup before retry
      await waitForEventUuids(ctx, proj, [u1, u2]);

      // Step 3: cross-batch offline retry with shifted sent_at + 1 new event
      const { ack: ack2 } = await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            uuid: u1,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 2, origin: 'retry_must_not_overwrite' },
          }),
          makeEvent({
            uuid: u2,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 2, origin: 'retry_must_not_overwrite' },
          }),
          makeEvent({
            uuid: u3,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 2, origin: 'new' },
          }),
        ],
        {
          sentAt: isoOffsetMs(120_000),
          context: 'T1-FA01-04 cross-batch retry',
        },
      );
      assertEqual(ack2.accepted, 1, 'cross-batch retry accepted count');
      assertEqual(ack2.deduplicated, 2, 'cross-batch retry deduplicated count');

      // Step 4: intra-batch duplicate UUID
      const { ack: ack3 } = await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            uuid: u4,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 3, origin: 'intra_first' },
          }),
          makeEvent({
            uuid: u4,
            event: 'offline_action',
            distinct_id: userId,
            properties: { attempt: 4, origin: 'intra_dup' },
          }),
        ],
        { context: 'T1-FA01-04 intra-batch duplicate' },
      );
      assertEqual(ack3.accepted, 1, 'intra-batch accepted count');
      assertEqual(ack3.deduplicated, 1, 'intra-batch deduplicated count');

      // Step 5: verify exact deduplicated persisted state
      const { byUuid, allEvents } = await waitForEventUuids(ctx, proj, [u1, u2, u3, u4]);
      assertEqual(allEvents.length, 4, 'exact persisted row count with zero duplicates');

      const ev1 = byUuid.get(u1);
      const ev3 = byUuid.get(u3);
      assertDefined(ev1, 'u1 must exist');
      assertDefined(ev3, 'u3 must exist');
      assertEqual(ev1.properties['attempt'], 1, 'original event u1 must not be overwritten');
      assertEqual(ev3.properties['origin'], 'new', 'new event u3 must persist intact');
    },
  },
  {
    id: 'T1-FA01-05',
    name: 'Clock-skew correction (±15m skew, 5s deadband) & $initial_* auto-population',
    description:
      'Verifies slow/fast clock skew correction via sent_at, verbatim preservation within the 5-second transit deadband, and write-once $initial_* attribution on the person.',
    tier: 1,
    featureArea: 'FA-01',
    projectFeatures: [4, 6],
    requirements: { requiresServer: true },
    tags: ['ingestion', 'clock-skew', 'deadband', 'initial-props'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 'fa01-skew');
      const userId = uniqueId('skew_user');

      // Step 1: 15m SLOW clock (-900s) + initial touch attribution
      const step1NowMs = Date.now();
      const expectedSlowMs = step1NowMs - 20_000;
      const slowEv = makeEvent({
        event: '$pageview',
        distinct_id: userId,
        timestamp: new Date(step1NowMs - 900_000 - 20_000).toISOString(),
        properties: {
          $browser: 'Firefox',
          $referrer: 'https://news.ycombinator.com/item?id=1',
          utm_source: 'hackernews',
          utm_medium: 'organic',
        },
      });
      const { ack: slowAck } = await ingestBatch(ctx, proj, [slowEv], {
        sentAt: new Date(step1NowMs - 900_000).toISOString(),
        context: 'T1-FA01-05 slow clock',
      });
      assertEqual(slowAck.accepted, 1, 'slow clock event accepted');

      // Wait for slow event to commit first so write-once $initial_* ordering is deterministic
      await waitForEventUuids(ctx, proj, [slowEv.uuid]);

      // Step 2: 15m FAST clock (+900s), event 2m before send
      const step2NowMs = Date.now();
      const expectedFastMs = step2NowMs - 120_000;
      const fastEv = makeEvent({
        event: '$pageview',
        distinct_id: userId,
        timestamp: new Date(step2NowMs + 900_000 - 120_000).toISOString(),
        properties: {
          $browser: 'Chrome',
          $referrer: 'https://google.com/',
          utm_source: 'google',
        },
      });
      const { ack: fastAck } = await ingestBatch(ctx, proj, [fastEv], {
        sentAt: new Date(step2NowMs + 900_000).toISOString(),
        context: 'T1-FA01-05 fast clock',
      });
      assertEqual(fastAck.accepted, 1, 'fast clock event accepted');

      // Step 3: 3.5s transit delay (-3.5s), inside 5s deadband -> timestamp preserved verbatim
      const step3NowMs = Date.now();
      const expectedDeadbandMs = step3NowMs - 40_000;
      const deadbandEv = makeEvent({
        event: 'deadband_check',
        distinct_id: userId,
        timestamp: new Date(expectedDeadbandMs).toISOString(),
      });
      const { ack: dbAck } = await ingestBatch(ctx, proj, [deadbandEv], {
        sentAt: new Date(step3NowMs - 3_500).toISOString(),
        context: 'T1-FA01-05 5s deadband',
      });
      assertEqual(dbAck.accepted, 1, 'deadband event accepted');

      const { byUuid } = await waitForEventUuids(ctx, proj, [
        slowEv.uuid,
        fastEv.uuid,
        deadbandEv.uuid,
      ]);

      const persistedSlow = byUuid.get(slowEv.uuid);
      const persistedFast = byUuid.get(fastEv.uuid);
      const persistedDeadband = byUuid.get(deadbandEv.uuid);
      assertDefined(persistedSlow, 'slow event persisted');
      assertDefined(persistedFast, 'fast event persisted');
      assertDefined(persistedDeadband, 'deadband event persisted');

      assertCloseTo(
        persistedSlow.timestampMs,
        expectedSlowMs,
        10_000,
        '15m slow clock adjusted to ~20s ago',
      );
      assertCloseTo(
        persistedFast.timestampMs,
        expectedFastMs,
        10_000,
        '15m fast clock adjusted to ~2m ago (not clamped to server now)',
      );
      assertCloseTo(
        persistedDeadband.timestampMs,
        expectedDeadbandMs,
        500,
        '3.5s transit delay preserved verbatim inside 5s deadband',
      );

      const person = await waitForPerson(ctx, proj, userId);
      const detailRes = await ctx.http.getPerson(proj.projectId, person.id, proj.adminAuth);
      const detail = extractPersonDetail(detailRes, 'T1-FA01-05 getPerson');

      assert(
        detail.properties['$initial_browser'] === 'Firefox',
        `Expected $initial_browser="Firefox", got ${String(detail.properties['$initial_browser'])}`,
      );
      assertEqual(
        detail.properties['$initial_referrer'],
        'https://news.ycombinator.com/item?id=1',
        '$initial_referrer write-once attribution',
      );
      assertEqual(
        detail.properties['$initial_utm_source'],
        'hackernews',
        '$initial_utm_source must not be overwritten by later Chrome/Google event',
      );
    },
  },
];
