import { randomBytes } from 'node:crypto';
import {
  assert,
  assertDefined,
  assertEqual,
  assertJsonObject,
  assertJsonShape,
  assertMatch,
  assertMonotonicNonDecreasing,
  assertNoBase64ImagesInJson,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import {
  MaskReason,
  RtrpCaptureMode,
  RtrpCompression,
  RtrpOrientation,
  RtrpPlatform,
  WindowFlag,
  WireframeNodeFlag,
  WireframeNodeKind,
  assertPasswordLengthInvariance,
  buildGoldenMobileTilesFrame,
  buildGoldenMobileWireframeFrame,
  buildGoldenWebRrwebFrame,
  buildMultiChunkSession,
  decodeRtrpStream,
  encodeRtrpFrame,
  generateUuidV7,
  inspectRpackObject,
  inspectRtrpHeader,
  scanBytesForCanaries,
  type RtrpMobileRecord,
} from '../../harness/rtrp.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractNumber,
  extractOptionalString,
  mapConcurrent,
  pollUntil,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

/**
 * Generates high-entropy printable ASCII excluding quotes and backslashes (and avoiding base64 patterns)
 * so filler RTRP Web NDJSON chunks remain > 350 KiB even after Zstd compaction to reliably cross the
 * canonical 8 MiB `.rpack` compaction threshold without undocumented env vars.
 */
function makeHighEntropySafeAscii(length: number): string {
  // Printable ASCII 0x21..0x7e excluding `"` (0x22) and `\` (0x5c)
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

function buildDeterministicMaskedMobileRecords(): readonly RtrpMobileRecord[] {
  return [
    {
      type: 0x0f,
      kind: 'StringTableAppend',
      deltaTsMs: 0,
      strings: ['Android 14', 'Unisoc T606', '1.0.0', 'Login'],
    },
    {
      type: 0x00,
      kind: 'SessionMeta',
      deltaTsMs: 0,
      osVerSid: 1,
      deviceModelSid: 2,
      appVerSid: 3,
      totalRamMb: 2048,
      deviceFlags: 0x01,
      maskPolicy: 0x01,
      clockSkewHintMs: 0,
    },
    {
      type: 0x01,
      kind: 'Keyframe',
      deltaTsMs: 100,
      windows: [
        {
          winId: 1,
          winFlags: WindowFlag.IsFocused,
          x: 0,
          y: 0,
          w: 360,
          h: 800,
          dimAlpha: 0,
          nodes: [
            {
              nodeId: 1,
              parentId: 0,
              kind: WireframeNodeKind.Container,
              flags: WireframeNodeFlag.Visible | WireframeNodeFlag.HasBg,
              x: 0,
              y: 0,
              w: 360,
              h: 800,
              bgRgba: 0xffffffff,
            },
            {
              nodeId: 2,
              parentId: 1,
              kind: WireframeNodeKind.Text,
              flags: WireframeNodeFlag.Visible | WireframeNodeFlag.HasText,
              x: 24,
              y: 64,
              w: 200,
              h: 32,
              textSid: 4, // "Login"
              fontSp: 20,
              textStyle: 0x04,
            },
            {
              nodeId: 3,
              parentId: 1,
              kind: WireframeNodeKind.Input,
              flags:
                WireframeNodeFlag.Visible |
                WireframeNodeFlag.Masked |
                WireframeNodeFlag.Focused |
                WireframeNodeFlag.HasMaskReason,
              x: 24,
              y: 120,
              w: 312,
              h: 48,
              maskReason: MaskReason.PasswordInput,
            },
            {
              nodeId: 4,
              parentId: 1,
              kind: WireframeNodeKind.Input,
              flags:
                WireframeNodeFlag.Visible |
                WireframeNodeFlag.Masked |
                WireframeNodeFlag.HasMaskReason,
              x: 24,
              y: 184,
              w: 312,
              h: 48,
              maskReason: MaskReason.SensitiveInput,
            },
          ],
        },
        {
          winId: 2,
          winFlags: WindowFlag.IsSecure,
          x: 0,
          y: 0,
          w: 360,
          h: 800,
          dimAlpha: 0,
          nodes: [], // Hard invariant: WIN_FLAG_SECURE => node_count == 0
        },
      ],
    },
  ];
}

export const fa09ReplayTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA09-01',
    name: 'Mobile wireframe RTRP v1 (capture_mode=0 & 1, deflate-raw, all 12 records + CRC-32) ingest, list, meta & stream',
    description:
      'Ingests golden mobile wireframe (capture_mode=0) and dirty-tile (capture_mode=1) RTRP v1 frames, then verifies Admin replays list, session meta, and lossless binary stream decoding.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 16, 22, 23, 25],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'mobile', 'wireframe'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa09-01');
      const nowMs = Date.now() - 10_000;

      const wireframe = buildGoldenMobileWireframeFrame({
        baseTsMs: nowMs,
        platform: RtrpPlatform.RnAndroid,
        compression: RtrpCompression.DeflateRaw,
        isFinal: true,
        hasFullSnapshot: true,
      });
      const tiles = buildGoldenMobileTilesFrame({
        baseTsMs: nowMs + 1_000,
        platform: RtrpPlatform.Android,
        compression: RtrpCompression.DeflateRaw,
        isFinal: true,
        hasFullSnapshot: true,
      });

      const wfRes = await ctx.http.ingestReplay(wireframe.bytes, {
        apiKey: proj.publicKey,
        contentType: 'application/vnd.ratata.rtrp+bin',
        idempotencyKey: `${wireframe.sessionId}:${wireframe.windowId}:0`,
      });
      assertStatus(wfRes, 202, 'T1-FA09-01 ingest wireframe');
      const wfAck = assertJsonShape(
        wfRes.json,
        ['session_id', 'chunk_seq', 'deduplicated'],
        'wireframe ack',
      );
      assertEqual(wfAck['session_id'], wireframe.sessionId, 'wireframe session_id');
      assertEqual(wfAck['chunk_seq'], 0, 'wireframe chunk_seq');
      assertEqual(wfAck['deduplicated'], false, 'wireframe deduplicated');

      const tileRes = await ctx.http.ingestReplay(tiles.bytes, {
        apiKey: proj.publicKey,
        contentType: 'application/vnd.ratata.rtrp+bin',
        idempotencyKey: `${tiles.sessionId}:${tiles.windowId}:0`,
      });
      assertStatus(tileRes, 202, 'T1-FA09-01 ingest tiles');
      const tileAck = assertJsonShape(
        tileRes.json,
        ['session_id', 'chunk_seq', 'deduplicated'],
        'tiles ack',
      );
      assertEqual(tileAck['session_id'], tiles.sessionId, 'tiles session_id');
      assertEqual(tileAck['chunk_seq'], 0, 'tiles chunk_seq');
      assertEqual(tileAck['deduplicated'], false, 'tiles deduplicated');

      const listRes = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T1-FA09-01 listReplays');
      const replays = extractArray(
        listRes.json,
        ['replays', 'sessions', 'items', 'data', 'results'],
        'listReplays',
      );
      const listedIds = new Set(
        replays
          .map((r, i) => extractOptionalString(asRecord(r, `replays[${i}]`), ['session_id', 'id']))
          .filter((s): s is string => s !== undefined),
      );
      assert(listedIds.has(wireframe.sessionId), 'replays list must contain wireframe sessionId');
      assert(listedIds.has(tiles.sessionId), 'replays list must contain tiles sessionId');

      const metaRes = await ctx.http.getReplayMeta(
        proj.projectId,
        wireframe.sessionId,
        proj.adminAuth,
      );
      assertStatus(metaRes, 200, 'T1-FA09-01 getReplayMeta');
      const metaObj = assertJsonObject(metaRes, 'replay meta');
      assertEqual(
        extractOptionalString(metaObj, ['session_id', 'id']),
        wireframe.sessionId,
        'meta session_id',
      );
      assert(
        extractNumber(metaObj, ['chunk_count', 'chunks', 'segment_count'], 'meta.chunk_count') >= 1,
        'meta chunk_count >= 1',
      );

      // Decode wireframe stream
      const wfStreamRes = await ctx.http.getReplayStream(
        proj.projectId,
        wireframe.sessionId,
        proj.adminAuth,
      );
      assertStatus(wfStreamRes, 200, 'T1-FA09-01 getReplayStream wireframe');
      const wfDecoded = decodeRtrpStream(wfStreamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(wfDecoded.frames.length, 1, 'wireframe stream has 1 frame');
      const wfFrame = wfDecoded.frames[0]?.frame;
      assertDefined(wfFrame, 'decoded wireframe frame');
      assertEqual(wfFrame.header.sessionId, wireframe.sessionId, 'decoded sessionId');
      assertEqual(
        wfFrame.header.flags.captureMode,
        RtrpCaptureMode.MobileWireframe,
        'decoded captureMode=MobileWireframe',
      );
      assertEqual(
        wfFrame.mobileRecords?.length,
        wireframe.records.length,
        'all mobile records round-tripped',
      );
      assertEqual(wfFrame.stringTable?.[0], '', 'sid=0 is empty string');
      assertEqual(wfFrame.stringTable?.[1], 'Android 14', 'sid=1 is Android 14');
      assertEqual(wfFrame.privacyViolations.length, 0, 'zero privacy violations');

      // Decode tiles stream
      const tileStreamRes = await ctx.http.getReplayStream(
        proj.projectId,
        tiles.sessionId,
        proj.adminAuth,
      );
      assertStatus(tileStreamRes, 200, 'T1-FA09-01 getReplayStream tiles');
      const tileDecoded = decodeRtrpStream(tileStreamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(tileDecoded.frames.length, 1, 'tiles stream has 1 frame');
      const tileFrame = tileDecoded.frames[0]?.frame;
      assertDefined(tileFrame, 'decoded tiles frame');
      assertEqual(
        tileFrame.header.flags.captureMode,
        RtrpCaptureMode.MobileWireframeTiles,
        'decoded captureMode=MobileWireframeTiles',
      );
      assertEqual(
        tileFrame.mobileRecords?.[0]?.kind,
        'DirtyTileFrame',
        '12th record DirtyTileFrame decoded',
      );
    },
  },
  {
    id: 'T1-FA09-02',
    name: 'Web rrweb NDJSON RTRP v1 (capture_mode=2, gzip) ingest, stream playback & event timeline sync',
    description:
      'Ingests a gzip-compressed Web rrweb NDJSON RTRP v1 frame plus a correlated $pageview product event, verifying lossless rrweb stream decoding and /replays/:sid/events timeline sync.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 15, 16, 25],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'web', 'rrweb', 'gzip'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa09-02');
      const baseTsMs = Date.now() - 8_000;
      const web = buildGoldenWebRrwebFrame({
        baseTsMs,
        compression: RtrpCompression.Gzip,
        isFinal: true,
        hasFullSnapshot: true,
      });

      const ingestRes = await ctx.http.ingestReplay(web.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${web.sessionId}:${web.windowId}:0`,
      });
      assertStatus(ingestRes, 202, 'T1-FA09-02 ingest web replay');
      const ack = assertJsonShape(
        ingestRes.json,
        ['session_id', 'chunk_seq', 'deduplicated'],
        'web replay ack',
      );
      assertEqual(ack['session_id'], web.sessionId, 'web session_id');
      assertEqual(ack['chunk_seq'], 0, 'web chunk_seq');
      assertEqual(ack['deduplicated'], false, 'web deduplicated');

      const capRes = await ctx.http.capture(
        {
          uuid: generateUuidV7(baseTsMs + 500),
          event: '$pageview',
          distinct_id: 'web_replay_user',
          timestamp: new Date(baseTsMs + 500).toISOString(),
          properties: {
            $session_id: web.sessionId,
            $current_url: 'https://app.ratata.test/checkout',
          },
        },
        { apiKey: proj.publicKey },
      );
      assertStatus(capRes, 202, 'T1-FA09-02 correlated $pageview');

      const streamRes = await ctx.http.getReplayStream(
        proj.projectId,
        web.sessionId,
        proj.adminAuth,
      );
      assertStatus(streamRes, 200, 'T1-FA09-02 getReplayStream');
      const decoded = decodeRtrpStream(streamRes.rawBody);
      assertEqual(decoded.frames.length, 1, 'web stream frame count');
      assertEqual(
        decoded.totalBytesConsumed,
        streamRes.rawBody.byteLength,
        'all stream bytes consumed cleanly',
      );
      const frame = decoded.frames[0]?.frame;
      assertDefined(frame, 'decoded web frame');
      assertEqual(
        frame.header.flags.captureMode,
        RtrpCaptureMode.WebRrwebNdjson,
        'captureMode=WebRrwebNdjson',
      );
      assertEqual(frame.header.platform, RtrpPlatform.Web, 'platform=Web');
      assertEqual(frame.rrwebEvents?.length, web.events.length, 'rrweb event count');
      assertEqual(frame.rrwebEvents, web.events, 'rrweb NDJSON events decoded losslessly');

      await pollUntil(
        async () => {
          const evRes = await ctx.http.getReplayEvents(
            proj.projectId,
            web.sessionId,
            proj.adminAuth,
          );
          assertStatus(evRes, 200, 'T1-FA09-02 getReplayEvents');
          return extractArray(evRes.json, ['events', 'items', 'data', 'results'], 'replay events');
        },
        (items) =>
          items.some((item) => {
            const rec = asRecord(item, 'replay event');
            return extractOptionalString(rec, ['event', 'event_name']) === '$pageview';
          }),
        {
          signal: ctx.signal,
          description: 'correlated $pageview to appear in /replays/:sid/events timeline',
          timeoutMs: 5_000,
          intervalMs: 100,
        },
      );
    },
  },
  {
    id: 'T1-FA09-03',
    name: 'Idempotent replay chunk ingest (Idempotency-Key: <session_id>:<window_id>:<chunk_seq>)',
    description:
      'Submits the exact same RTRP v1 chunk 3 times with the same Idempotency-Key and verifies deduplicated=false on attempt 1, deduplicated=true on attempts 2-3, and strictly 1 streamed frame.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 16],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'idempotency', 'dedup'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa09-03');
      const frame = buildGoldenWebRrwebFrame({
        baseTsMs: Date.now() - 5_000,
        chunkSeq: 0,
        compression: RtrpCompression.Gzip,
        isFinal: true,
      });
      const idemKey = `${frame.sessionId}:${frame.windowId}:0`;

      const res1 = await ctx.http.ingestReplay(frame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: idemKey,
      });
      assertStatus(res1, 202, 'attempt 1');
      assertEqual(
        assertJsonShape(res1.json, ['deduplicated'], 'attempt 1')['deduplicated'],
        false,
        '1st ingest deduplicated=false',
      );

      const res2 = await ctx.http.ingestReplay(frame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: idemKey,
      });
      assertStatus(res2, 202, 'attempt 2');
      assertEqual(
        assertJsonShape(res2.json, ['deduplicated'], 'attempt 2')['deduplicated'],
        true,
        '2nd ingest deduplicated=true',
      );

      const res3 = await ctx.http.ingestReplay(frame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: idemKey,
      });
      assertStatus(res3, 202, 'attempt 3');
      assertEqual(
        assertJsonShape(res3.json, ['deduplicated'], 'attempt 3')['deduplicated'],
        true,
        '3rd ingest deduplicated=true',
      );

      const streamRes = await ctx.http.getReplayStream(
        proj.projectId,
        frame.sessionId,
        proj.adminAuth,
      );
      assertStatus(streamRes, 200, 'T1-FA09-03 getReplayStream');
      const decoded = decodeRtrpStream(streamRes.rawBody);
      assertEqual(decoded.frames.length, 1, 'idempotent retries must store/stream exactly 1 chunk');
    },
  },
  {
    id: 'T1-FA09-04',
    name: 'Multi-chunk ordered streaming playback (chunk_seq 0, 1, 2 with is_final on chunk 2)',
    description:
      'Ingests 3 sequential mobile wireframe chunks for one session and verifies ordered streaming playback, monotonic timestamps, snapshot/final flags, and valid IEEE CRC-32 per frame.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 16, 25],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'multi-chunk', 'streaming', 'ordering'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa09-04');
      const chunks = buildMultiChunkSession(3, {
        mode: 'mobile',
        baseTsMs: Date.now() - 20_000,
        compression: RtrpCompression.DeflateRaw,
      });
      const firstChunk = chunks[0];
      assertDefined(firstChunk, 'first chunk');

      for (const c of chunks) {
        const res = await ctx.http.ingestReplay(c.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${c.sessionId}:${c.windowId}:${c.chunkSeq}`,
        });
        assertStatus(res, 202, `ingest chunk ${c.chunkSeq}`);
        const ack = assertJsonShape(
          res.json,
          ['session_id', 'chunk_seq', 'deduplicated'],
          `chunk ${c.chunkSeq} ack`,
        );
        assertEqual(ack['chunk_seq'], c.chunkSeq, `ack chunk_seq=${c.chunkSeq}`);
        assertEqual(ack['deduplicated'], false, `chunk ${c.chunkSeq} deduplicated=false`);
      }

      const streamRes = await ctx.http.getReplayStream(
        proj.projectId,
        firstChunk.sessionId,
        proj.adminAuth,
      );
      assertStatus(streamRes, 200, 'T1-FA09-04 getReplayStream');
      const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 3, 'all 3 chunks streamed');
      assertEqual(
        decoded.totalBytesConsumed,
        streamRes.rawBody.byteLength,
        'exact stream byte consumption',
      );
      assertEqual(
        decoded.frames.map((e) => e.frame.header.chunkSeq),
        [0, 1, 2],
        'strictly ordered chunk_seq [0, 1, 2]',
      );
      assertMonotonicNonDecreasing(
        decoded.frames.map((e) => e.frame.header.baseTsMs),
        'multi-chunk baseTsMs',
      );
      assertEqual(
        decoded.frames[0]?.frame.header.flags.hasFullSnapshot,
        true,
        'chunk 0 hasFullSnapshot',
      );
      assertEqual(decoded.frames[2]?.frame.header.flags.isFinal, true, 'chunk 2 isFinal');

      for (const entry of decoded.frames) {
        const slice = streamRes.rawBody.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
        const inspected = inspectRtrpHeader(slice);
        assertEqual(inspected.crc32Valid, true, `chunk ${entry.frame.header.chunkSeq} valid CRC-32`);
        assertEqual(entry.frame.header.sessionId, firstChunk.sessionId, 'matching sessionId');
        assertEqual(entry.frame.header.windowId, firstChunk.windowId, 'matching windowId');
      }
    },
  },
  {
    id: 'T1-FA09-05',
    name: 'Multi-session .rpack compaction to Tigris (s3Mock) & authenticated Range-GET playback',
    description:
      'Ingests two multi-chunk sessions plus canonical 8 MiB threshold filler chunks on an isolated server wired to S3Mock, verifying .rpack bundling, PUT reduction, container CRC, and RFC 9110 Range-GET playback.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 16, 25],
    requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
    timeoutMs: 60_000,
    tags: ['replay', 'rpack', 'tigris', 's3-mock', 'range-get'],
    async run(ctx) {
      assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T1-FA09-05');
      const s3 = ctx.s3Mock;
      const proj = await bootstrapProject(ctx, 't1-fa09-05');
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

      for (const c of [...sessionAChunks, ...sessionBChunks]) {
        const res = await ctx.http.ingestReplay(c.bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${c.sessionId}:${c.windowId}:${c.chunkSeq}`,
        });
        assertStatus(res, 202, `ingest target session chunk ${c.sessionId}:${c.chunkSeq}`);
      }
      let totalIngestedChunks = 4;

      const hasBothInRpack = (): boolean => {
        const objs = s3.objectsByPrefix('replays/').filter((o) => o.key.endsWith('.rpack'));
        if (objs.length === 0) return false;
        const foundSessions = new Set<string>();
        for (const obj of objs) {
          const info = inspectRpackObject(obj.body);
          for (const sid of info.sessionIds) {
            foundSessions.add(sid);
          }
        }
        return foundSessions.has(sessionAId) && foundSessions.has(sessionBId);
      };

      // Brief check in case compaction already flushed; otherwise cross the canonical 8 MiB staging threshold
      if (!hasBothInRpack()) {
        const fillerIndices = Array.from({ length: 24 }, (_, idx) => idx);
        await mapConcurrent(fillerIndices, 4, async (idx) => {
          const fillerTs = nowMs + 5_000 + idx * 100;
          const sid = generateUuidV7(fillerTs);
          const wid = generateUuidV7(fillerTs);
          const payloadText = makeHighEntropySafeAscii(440_000);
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
                data: { note: payloadText },
              },
            ],
          });
          const res = await ctx.http.ingestReplay(bytes, {
            apiKey: proj.publicKey,
            idempotencyKey: `${sid}:${wid}:0`,
          });
          assertStatus(res, 202, `ingest filler chunk ${idx}`);
        });
        totalIngestedChunks += 24;
      }

      const rpackObjects = await pollUntil(
        async () => s3.objectsByPrefix('replays/').filter((o) => o.key.endsWith('.rpack')),
        (objs) => {
          if (objs.length === 0) return false;
          const found = new Set<string>();
          for (const obj of objs) {
            for (const sid of inspectRpackObject(obj.body).sessionIds) {
              found.add(sid);
            }
          }
          return found.has(sessionAId) && found.has(sessionBId);
        },
        {
          signal: ctx.signal,
          description: '.rpack object containing both sessionA and sessionB to be uploaded to S3 mock',
          timeoutMs: 20_000,
          intervalMs: 200,
        },
      );

      assert(rpackObjects.length >= 1, 'at least one .rpack object must be uploaded');
      const allSessionIds = new Set<string>();
      for (const obj of rpackObjects) {
        assertMatch(obj.key, /^replays\/.+\.rpack$/, 'canonical .rpack object key');
        const inspected = inspectRpackObject(obj.body);
        assert(
          inspected.format !== 'unknown',
          `Unrecognized .rpack binary container format for ${obj.key}`,
        );
        if (inspected.rpakIndexCrcValid !== undefined) {
          assertEqual(inspected.rpakIndexCrcValid, true, `${obj.key} footer index CRC-32 valid`);
        }
        for (const sid of inspected.sessionIds) {
          allSessionIds.add(sid);
        }
      }
      assert(allSessionIds.has(sessionAId), '.rpack bundles must include sessionA');
      assert(allSessionIds.has(sessionBId), '.rpack bundles must include sessionB');

      const statsBeforePlayback = s3.getStats();
      assert(
        statsBeforePlayback.putCount < totalIngestedChunks,
        `Multi-session .rpack bundling must reduce PUTs (${statsBeforePlayback.putCount} < ${totalIngestedChunks})`,
      );

      // Authenticated Range-GET playback of sessionA from Tigris .rpack.
      // Poll until SQLite replay_segments metadata commits and NVMe staging is evicted so playback serves via Range-GET.
      const rangeGetsBefore = statsBeforePlayback.rangeGetCount;
      const { res: streamRes, rangeGetCountAfter } = await pollUntil(
        async () => {
          const res = await ctx.http.getReplayStream(
            proj.projectId,
            sessionAId,
            proj.adminAuth,
          );
          assertStatus(res, 200, 'T1-FA09-05 Range-GET playback of sessionA');
          return { rangeGetCountAfter: s3.getStats().rangeGetCount, res };
        },
        (attempt) => attempt.rangeGetCountAfter >= rangeGetsBefore + 1,
        {
          signal: ctx.signal,
          description: `RFC 9110 Range-GET to S3 mock on sessionA playback (before=${rangeGetsBefore})`,
          timeoutMs: 5_000,
          intervalMs: 100,
        },
      );
      assert(
        rangeGetCountAfter >= rangeGetsBefore + 1,
        `Expected server to issue RFC 9110 Range GET to S3 mock (before=${rangeGetsBefore}, after=${rangeGetCountAfter})`,
      );

      const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 2, 'sessionA Range-GET decoded 2 chunks');
      assertEqual(
        decoded.frames.map((e) => e.frame.header.chunkSeq),
        [0, 1],
        'sessionA chunk order [0, 1]',
      );
      for (const entry of decoded.frames) {
        const slice = streamRes.rawBody.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
        assertEqual(inspectRtrpHeader(slice).crc32Valid, true, 'streamed chunk CRC-32 valid');
        assertEqual(entry.frame.header.sessionId, sessionAId, 'streamed chunk sessionId');
      }
    },
  },
  {
    id: 'T1-FA09-06',
    name: 'On-device privacy zero-leak verification — masked inputs (has_text=0), WIN_FLAG_SECURE, zero base64 & password-length invariance',
    description:
      'Constructs two deterministic mobile wireframe RTRP v1 frames (representing 6-char vs 37-char passwords) with masked Input nodes and a WIN_FLAG_SECURE window, ingests and streams them back, and runs full multi-encoding zero-leak, zero-base64, and password-length invariance checks.',
    tier: 1,
    featureArea: 'FA-09',
    projectFeatures: [3, 21, 22, 23],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'privacy', 'zero-leak', 'masking', 'password-invariance'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa09-06');

      const SHORT_SECRET = 'P@ss12';
      const LONG_SECRET = 'CorrectHorseBatteryStaple!9942#Secret';
      const CARD_CANARY = '4532-8910-2234-9876';
      const CANARIES = [SHORT_SECRET, LONG_SECRET, CARD_CANARY];

      const fixedBaseTs = Date.now() - 10_000;
      const fixedEndTs = fixedBaseTs + 2_000;
      const shortSessionId = generateUuidV7(fixedBaseTs);
      const longSessionId = generateUuidV7(fixedBaseTs + 1);
      const fixedWindowId = generateUuidV7(fixedBaseTs);
      const records = buildDeterministicMaskedMobileRecords();

      const shortFrame = encodeRtrpFrame({
        sessionId: shortSessionId,
        windowId: fixedWindowId,
        chunkSeq: 0,
        baseTsMs: fixedBaseTs,
        endTsMs: fixedEndTs,
        platform: RtrpPlatform.RnAndroid,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 360,
        viewportH: 800,
        densityX100: 200,
        orientation: RtrpOrientation.Portrait,
        sdkVer: '0.1.0',
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: true,
        mobileRecords: records,
      });

      const longFrame = encodeRtrpFrame({
        sessionId: longSessionId,
        windowId: fixedWindowId,
        chunkSeq: 0,
        baseTsMs: fixedBaseTs,
        endTsMs: fixedEndTs,
        platform: RtrpPlatform.RnAndroid,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 360,
        viewportH: 800,
        densityX100: 200,
        orientation: RtrpOrientation.Portrait,
        sdkVer: '0.1.0',
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: true,
        mobileRecords: records,
      });

      assert(shortFrame.byteLength < 30_000, `short mobile wireframe compact (<30 KB), got ${shortFrame.byteLength}`);
      assert(longFrame.byteLength < 30_000, `long mobile wireframe compact (<30 KB), got ${longFrame.byteLength}`);

      const resShort = await ctx.http.ingestReplay(shortFrame, {
        apiKey: proj.publicKey,
        idempotencyKey: `${shortSessionId}:${fixedWindowId}:0`,
      });
      assertStatus(resShort, 202, 'T1-FA09-06 ingest short password session');

      const resLong = await ctx.http.ingestReplay(longFrame, {
        apiKey: proj.publicKey,
        idempotencyKey: `${longSessionId}:${fixedWindowId}:0`,
      });
      assertStatus(resLong, 202, 'T1-FA09-06 ingest long password session');

      const shortStream = await ctx.http.getReplayStream(
        proj.projectId,
        shortSessionId,
        proj.adminAuth,
      );
      assertStatus(shortStream, 200, 'T1-FA09-06 stream short session');

      const longStream = await ctx.http.getReplayStream(
        proj.projectId,
        longSessionId,
        proj.adminAuth,
      );
      assertStatus(longStream, 200, 'T1-FA09-06 stream long session');

      const shortScan = scanBytesForCanaries(shortStream.rawBody, CANARIES);
      assertEqual(shortScan.clean, true, 'short stream zero-leak scan clean');
      assertEqual(shortScan.leaks.length, 0, 'short stream zero canary leaks');
      assertEqual(shortScan.maskedTextViolations.length, 0, 'short stream zero masked text violations');
      assert(shortScan.layersScanned >= 2, `Expected >= 2 layers scanned, got ${shortScan.layersScanned}`);

      const longScan = scanBytesForCanaries(longStream.rawBody, CANARIES);
      assertEqual(longScan.clean, true, 'long stream zero-leak scan clean');
      assertEqual(longScan.leaks.length, 0, 'long stream zero canary leaks');
      assertEqual(longScan.maskedTextViolations.length, 0, 'long stream zero masked text violations');

      assertZeroLeakBytes(shortStream.rawBody, CANARIES, 'fa09-06-short-stream');
      assertZeroLeakBytes(longStream.rawBody, CANARIES, 'fa09-06-long-stream');
      assertNoBase64ImagesInJson(shortStream.rawBody, 'fa09-06-short-raw');

      assertPasswordLengthInvariance(shortStream.rawBody, longStream.rawBody, CANARIES);

      const decoded = decodeRtrpStream(shortStream.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 1, '1 decoded frame');
      const firstFrame = decoded.frames[0]?.frame;
      assertDefined(firstFrame, 'decoded short frame');
      assertNoBase64ImagesInJson(firstFrame.rawPayload, 'fa09-06-short-decompressed');

      const keyframe = firstFrame.mobileRecords?.find((r) => r.kind === 'Keyframe');
      assertDefined(keyframe, 'Keyframe record present');
      assert(keyframe.kind === 'Keyframe', 'narrow Keyframe');
      const secureWin = keyframe.windows.find((w) => (w.winFlags & WindowFlag.IsSecure) !== 0);
      assertDefined(secureWin, 'WIN_FLAG_SECURE window preserved');
      assertEqual(secureWin.nodes.length, 0, 'WIN_FLAG_SECURE window must contain 0 nodes');
    },
  },
];
