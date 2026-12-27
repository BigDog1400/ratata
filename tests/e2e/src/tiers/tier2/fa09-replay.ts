import * as zlib from 'node:zlib';
import {
  assert,
  assertDefined,
  assertEqual,
  assertJsonObject,
  assertLatencyUnder,
  assertStatus,
  assertZeroLeakBytes,
} from '../../harness/assertions.js';
import {
  RTRP_MAX_COMPRESSED_LEN,
  RTRP_MAX_UNCOMPRESSED_LEN,
  RtrpCaptureMode,
  RtrpCompression,
  RtrpOrientation,
  RtrpPlatform,
  TouchPhase,
  WindowFlag,
  WireframeNodeFlag,
  WireframeNodeKind,
  buildBadMagicFrame,
  buildBadVersionFrame,
  buildCorruptedCrcFrame,
  buildDeceptiveZipBombFrame,
  buildGoldenMobileWireframeFrame,
  buildHeaderZipBombFrame,
  buildOversizedCompressedFrame,
  buildReservedFlagSetFrame,
  buildTruncatedFrame,
  computeCrc32,
  decodeRtrpStream,
  encodeRtrpFrame,
  generateUuidV7,
  inspectRtrpHeader,
  scanBytesForCanaries,
  type RtrpMobileRecord,
} from '../../harness/rtrp.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractHealthTelemetry,
  extractOptionalString,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const BUDGET_150_MIB = 150 * 1024 * 1024;

function buildMalformedWebNdjsonFrame(): Uint8Array {
  const rawNdjson = Buffer.from('{"type":4,"timestamp":1}\n<<<broken-ndjson-line>>>\n', 'utf8');
  const compressed = new Uint8Array(zlib.gzipSync(rawNdjson));
  const nowMs = Date.now() - 5_000;
  const valid = encodeRtrpFrame({
    sessionId: generateUuidV7(nowMs),
    windowId: generateUuidV7(nowMs),
    chunkSeq: 0,
    baseTsMs: nowMs,
    endTsMs: nowMs + 1_000,
    platform: RtrpPlatform.Web,
    captureMode: RtrpCaptureMode.WebRrwebNdjson,
    compression: RtrpCompression.Gzip,
    viewportW: 1280,
    viewportH: 720,
    densityX100: 100,
    orientation: RtrpOrientation.Portrait,
    sdkVer: '0.1.0',
    hasCrc32: true,
    isFinal: true,
    hasFullSnapshot: true,
    rrwebEvents: [{ type: 4, timestamp: nowMs, data: {} }],
  });
  const insp = inspectRtrpHeader(valid);
  const headerSlice = valid.subarray(0, insp.payloadOffset);
  const out = new Uint8Array(headerSlice.byteLength + compressed.byteLength + 4);
  out.set(headerSlice, 0);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const lenOffset = 69 + insp.header.sdkVer.length;
  view.setUint32(lenOffset, rawNdjson.byteLength, true);
  view.setUint32(lenOffset + 4, compressed.byteLength, true);
  out.set(compressed, headerSlice.byteLength);
  const crcOffset = headerSlice.byteLength + compressed.byteLength;
  view.setUint32(crcOffset, computeCrc32(out.subarray(0, crcOffset)), true);
  return out;
}

export const fa09ReplayTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA09-01',
    name: 'O(1) header zip-bomb (uncompressed_len > 2 MiB) & oversized compressed (> 512 KiB)',
    description:
      'Submits 10 MB header zip-bomb, exact 2 MiB + 1 boundary header zip-bomb, and 512 KiB + 1 compressed-cap RTRP v1 frames to POST /api/v1/replay/ingest, asserting O(1) HTTP 413 rejection (< 200 ms), /healthz ok, and 0 stored sessions.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 16],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'zip-bomb', 'dos-protection', '413'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa09-01');

      // 1. 10 MB claimed uncompressed_len
      const bomb10MB = buildHeaderZipBombFrame({
        claimedUncompressedLen: 10_000_000,
        compression: RtrpCompression.DeflateRaw,
      });
      const res1 = await ctx.http.ingestReplay(bomb10MB, { apiKey: proj.publicKey });
      assertStatus(res1, 413, '10 MB header zip-bomb rejected with 413');
      assertLatencyUnder(res1.durationMs, 200, '10 MB header zip-bomb O(1) rejection');

      // 2. Exact boundary 2 MiB + 1
      const bombExact = buildHeaderZipBombFrame({
        claimedUncompressedLen: RTRP_MAX_UNCOMPRESSED_LEN + 1,
        compression: RtrpCompression.Zstd,
      });
      const res2 = await ctx.http.ingestReplay(bombExact, { apiKey: proj.publicKey });
      assertStatus(res2, 413, '2 MiB + 1 header boundary rejected with 413');
      assertLatencyUnder(res2.durationMs, 200, '2 MiB + 1 header boundary O(1) rejection');

      // 3. Oversized compressed 512 KiB + 1
      const oversized = buildOversizedCompressedFrame({
        compressedLen: RTRP_MAX_COMPRESSED_LEN + 1,
      });
      const res3 = await ctx.http.ingestReplay(oversized, { apiKey: proj.publicKey });
      assertStatus(res3, 413, '512 KiB + 1 compressed cap rejected with 413');
      assertLatencyUnder(res3.durationMs, 200, '512 KiB + 1 compressed cap O(1) rejection');

      // 4. Server healthy & zero sessions persisted
      const healthRes = await ctx.http.healthz();
      assertStatus(healthRes, 200, 'T2-FA09-01 /healthz');
      assertEqual(healthRes.json?.status, 'ok', 'T2-FA09-01 /healthz ok');

      const listRes = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T2-FA09-01 listReplays');
      const sessions = extractArray(
        listRes.json,
        ['replays', 'sessions', 'items', 'results', 'data'],
        'T2-FA09-01 replays',
      );
      assertEqual(sessions.length, 0, 'zero sessions stored from rejected zip-bombs');
    },
  },
  {
    id: 'T2-FA09-02',
    name: 'Deceptive zip-bomb (claimed = 1,024, valid CRC-32, actual stream expands to 3 MiB) across DeflateRaw, Gzip & Zstd',
    description:
      'Sends deceptive zip-bombs claiming uncompressed_len=1,024 with valid IEEE CRC-32 whose payload expands to 3 MiB across DeflateRaw, Gzip, and Zstd, asserting 413/400 rejection on all three codecs, RSS < 150 MiB, and 0 stored sessions.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 16],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'deceptive-zip-bomb', 'deflate', 'gzip', 'zstd'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa09-02');

      const codecs = [
        { name: 'deflate-raw', code: RtrpCompression.DeflateRaw },
        { name: 'gzip', code: RtrpCompression.Gzip },
        { name: 'zstd', code: RtrpCompression.Zstd },
      ] as const;

      for (const codec of codecs) {
        const bomb = buildDeceptiveZipBombFrame({
          claimedUncompressedLen: 1_024,
          actualExpandedLen: 3_145_728,
          compression: codec.code,
        });
        const inspected = inspectRtrpHeader(bomb);
        assertEqual(inspected.header.uncompressedLen, 1_024, `${codec.name} claimed len === 1024`);
        assertEqual(inspected.crc32Valid, true, `${codec.name} deceptive bomb has valid CRC-32`);

        const res = await ctx.http.ingestReplay(bomb, { apiKey: proj.publicKey });
        assertStatus(
          res,
          [413, 400],
          `${codec.name} deceptive 3 MiB zip-bomb MUST be rejected with 413 or 400 (NEVER 202)`,
        );
      }

      const healthzRes = await ctx.http.healthz();
      assertStatus(healthzRes, 200, 'T2-FA09-02 /healthz');
      assertEqual(healthzRes.json?.status, 'ok', 'server healthy after deceptive zip-bombs');

      const adminHealthRes = await ctx.http.getAdminHealth(proj.adminAuth);
      assertStatus(adminHealthRes, 200, 'T2-FA09-02 /api/admin/health');
      const telemetry = extractHealthTelemetry(adminHealthRes.json, 'T2-FA09-02 health');
      assert(
        telemetry.rssBytes < BUDGET_150_MIB,
        `server RSS (${telemetry.rssBytes}) must stay < 150 MiB after deceptive zip-bombs`,
      );

      const listRes = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T2-FA09-02 listReplays');
      const sessions = extractArray(
        listRes.json,
        ['replays', 'sessions', 'items', 'results', 'data'],
        'T2-FA09-02 replays',
      );
      assertEqual(sessions.length, 0, 'zero sessions stored from deceptive zip-bombs');
    },
  },
  {
    id: 'T2-FA09-03',
    name: 'Corrupted wire frames, malformed Web rrweb NDJSON & invalid rat_pk_* authentication',
    description:
      'Rejects bad magic, bad version, reserved flag bit 7, corrupted trailer/payload CRC-32, truncated header/prefix, empty body, and malformed Web rrweb NDJSON with HTTP 400, plus unknown/missing rat_pk_* with HTTP 401, storing 0 sessions.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 15, 16],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'corruption', 'crc32', 'web-ndjson', 'auth'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa09-03');
      const validFrame = buildGoldenMobileWireframeFrame({ baseTsMs: Date.now() - 5_000 }).bytes;

      const malformedFrames: readonly { readonly label: string; readonly bytes: Uint8Array }[] = [
        { label: 'bad magic NOPE', bytes: buildBadMagicFrame('NOPE') },
        { label: 'unsupported version 99', bytes: buildBadVersionFrame(99) },
        { label: 'reserved flag bit 7 set', bytes: buildReservedFlagSetFrame() },
        { label: 'corrupted trailer CRC-32', bytes: buildCorruptedCrcFrame() },
        {
          label: 'corrupted payload caught by CRC-32',
          bytes: buildCorruptedCrcFrame({ flipPayloadInstead: true }),
        },
        { label: 'truncated uncompressed header (20 B)', bytes: buildTruncatedFrame(validFrame, 20) },
        { label: 'truncated 6-byte prefix (3 B)', bytes: buildTruncatedFrame(validFrame, 3) },
        { label: 'empty 0-byte body', bytes: new Uint8Array(0) },
        { label: 'malformed Web rrweb NDJSON payload', bytes: buildMalformedWebNdjsonFrame() },
      ];

      for (const probe of malformedFrames) {
        const res = await ctx.http.ingestReplay(probe.bytes, { apiKey: proj.publicKey });
        assertStatus(res, 400, `T2-FA09-03 ${probe.label}`);
      }

      // Auth rejections with valid frame -> 401
      assertStatus(
        await ctx.http.ingestReplay(validFrame, {
          apiKey: 'rat_pk_0000000000000000000000000000dead',
        }),
        401,
        'invalid rat_pk_* on replay ingest -> 401',
      );
      assertStatus(
        await ctx.http.ingestReplay(validFrame, { keyTransport: 'none' }),
        401,
        'missing API key on replay ingest -> 401',
      );

      const listRes = await ctx.http.listReplays(proj.projectId, proj.adminAuth);
      assertStatus(listRes, 200, 'T2-FA09-03 listReplays');
      const sessions = extractArray(
        listRes.json,
        ['replays', 'sessions', 'items', 'results', 'data'],
        'T2-FA09-03 replays',
      );
      assertEqual(sessions.length, 0, 'zero sessions stored from corrupt/unauth replay frames');
    },
  },
  {
    id: 'T2-FA09-04',
    name: 'Protocol privacy violation frames (masked=1 && has_text=1, WIN_FLAG_SECURE with child nodes & DeltaFrame masked text)',
    description:
      'Constructs all 3 hard RTRP v1 privacy violation frames (Keyframe masked+has_text, WIN_FLAG_SECURE window with child nodes, DeltaFrame NodeUpdate masked+text) carrying unique secret canaries and asserts either HTTP 400 rejection (404 stream) or zero-leak stripped storage.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 16, 22, 23],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'privacy-violation', 'zero-leak', 'flag-secure'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa09-04');
      const nowMs = Date.now() - 5_000;

      // Case A: Keyframe node with masked=1 && has_text=1 (fresh nowMs so 7-day TTL never expires)
      const CANARY_MASKED = 'CANARY_MASKED_TEXT_LEAK_9981';
      const sidA = generateUuidV7(nowMs);
      const frameA = encodeRtrpFrame({
        sessionId: sidA,
        windowId: generateUuidV7(nowMs),
        chunkSeq: 0,
        baseTsMs: nowMs,
        endTsMs: nowMs + 1_000,
        platform: RtrpPlatform.RnAndroid,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 390,
        viewportH: 844,
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: true,
        allowForbiddenMaskedText: true,
        mobileRecords: [
          {
            type: 0x0f,
            kind: 'StringTableAppend',
            deltaTsMs: 0,
            strings: [CANARY_MASKED],
          },
          {
            type: 0x01,
            kind: 'Keyframe',
            deltaTsMs: 10,
            windows: [
              {
                winId: 1,
                winFlags: WindowFlag.IsFocused,
                x: 0,
                y: 0,
                w: 390,
                h: 844,
                dimAlpha: 0,
                nodes: [
                  {
                    nodeId: 10,
                    parentId: 0,
                    kind: WireframeNodeKind.Input,
                    flags:
                      WireframeNodeFlag.Visible |
                      WireframeNodeFlag.Masked |
                      WireframeNodeFlag.HasText,
                    x: 16,
                    y: 120,
                    w: 300,
                    h: 44,
                    textSid: 1,
                    fontSp: 16,
                    textStyle: 0,
                  },
                ],
              },
            ],
          },
        ],
      });
      const resA = await ctx.http.ingestReplay(frameA, { apiKey: proj.publicKey });
      assertStatus(resA, [400, 202], 'Case A masked+has_text must be rejected (400) or stripped');
      if (resA.status === 400) {
        assertStatus(
          await ctx.http.getReplayStream(proj.projectId, sidA, proj.adminAuth),
          404,
          'rejected Case A session must not be streamable',
        );
      } else {
        const streamA = await ctx.http.getReplayStream(proj.projectId, sidA, proj.adminAuth);
        assertStatus(streamA, 200, 'Case A stripped stream');
        const scanA = scanBytesForCanaries(streamA.rawBody, [CANARY_MASKED]);
        assertEqual(scanA.clean, true, 'Case A streamed playback must have zero masked text leaks');
        assertEqual(scanA.leaks.length, 0, 'Case A zero canary leaks');
        assertEqual(scanA.maskedTextViolations.length, 0, 'Case A zero masked-text violations');
        assertZeroLeakBytes(streamA.rawBody, [CANARY_MASKED], 'fa09-04-case-a');
      }

      // Case B: WIN_FLAG_SECURE (0x02) window with child nodes
      const CANARY_SECURE = 'CANARY_FLAG_SECURE_CHILD_7741';
      const sidB = generateUuidV7(nowMs);
      const frameB = encodeRtrpFrame({
        sessionId: sidB,
        windowId: generateUuidV7(nowMs),
        chunkSeq: 0,
        baseTsMs: nowMs,
        endTsMs: nowMs + 1_000,
        platform: RtrpPlatform.Android,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 360,
        viewportH: 800,
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: true,
        allowForbiddenMaskedText: true,
        mobileRecords: [
          {
            type: 0x0f,
            kind: 'StringTableAppend',
            deltaTsMs: 0,
            strings: [CANARY_SECURE],
          },
          {
            type: 0x01,
            kind: 'Keyframe',
            deltaTsMs: 10,
            windows: [
              {
                winId: 1,
                winFlags: WindowFlag.IsSecure,
                x: 0,
                y: 0,
                w: 360,
                h: 800,
                dimAlpha: 0,
                nodes: [
                  {
                    nodeId: 1,
                    parentId: 0,
                    kind: WireframeNodeKind.Text,
                    flags: WireframeNodeFlag.Visible | WireframeNodeFlag.HasText,
                    x: 10,
                    y: 10,
                    w: 200,
                    h: 30,
                    textSid: 1,
                    fontSp: 16,
                    textStyle: 0,
                  },
                ],
              },
            ],
          },
        ],
      });
      const resB = await ctx.http.ingestReplay(frameB, { apiKey: proj.publicKey });
      assertStatus(resB, [400, 202], 'Case B WIN_FLAG_SECURE with child nodes -> 400 or stripped');
      if (resB.status === 400) {
        assertStatus(
          await ctx.http.getReplayStream(proj.projectId, sidB, proj.adminAuth),
          404,
          'rejected Case B session must not be streamable',
        );
      } else {
        const streamB = await ctx.http.getReplayStream(proj.projectId, sidB, proj.adminAuth);
        assertStatus(streamB, 200, 'Case B stripped stream');
        assertEqual(
          scanBytesForCanaries(streamB.rawBody, [CANARY_SECURE]).clean,
          true,
          'Case B zero leaks',
        );
        assertZeroLeakBytes(streamB.rawBody, [CANARY_SECURE], 'fa09-04-case-b');
        const decodedB = decodeRtrpStream(streamB.rawBody, { strictPrivacyInvariant: true });
        for (const entry of decodedB.frames) {
          for (const rec of entry.frame.mobileRecords ?? []) {
            if (rec.kind === 'Keyframe') {
              for (const win of rec.windows) {
                if ((win.winFlags & WindowFlag.IsSecure) !== 0) {
                  assertEqual(win.nodes.length, 0, 'WIN_FLAG_SECURE window must have 0 nodes');
                }
              }
            }
          }
        }
      }

      // Case C: DeltaFrame NodeUpdate setting NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT
      const CANARY_DELTA = 'CANARY_DELTA_MASKED_5512';
      const sidC = generateUuidV7(nowMs + 100);
      const frameC = encodeRtrpFrame({
        sessionId: sidC,
        windowId: generateUuidV7(nowMs + 100),
        chunkSeq: 0,
        baseTsMs: nowMs + 100,
        endTsMs: nowMs + 1_100,
        platform: RtrpPlatform.RnIos,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 390,
        viewportH: 844,
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: false,
        allowForbiddenMaskedText: true,
        mobileRecords: [
          {
            type: 0x0f,
            kind: 'StringTableAppend',
            deltaTsMs: 0,
            strings: [CANARY_DELTA],
          },
          {
            type: 0x02,
            kind: 'DeltaFrame',
            deltaTsMs: 25,
            winId: 1,
            removedIds: [],
            addedNodes: [],
            updatedNodes: [
              {
                nodeId: 10,
                flags:
                  WireframeNodeFlag.Visible |
                  WireframeNodeFlag.Masked |
                  WireframeNodeFlag.HasText,
                text: { textSid: 1, fontSp: 14, style: 0 },
              },
            ],
          },
        ],
      });
      const resC = await ctx.http.ingestReplay(frameC, { apiKey: proj.publicKey });
      assertStatus(resC, [400, 202], 'Case C DeltaFrame masked+text -> 400 or stripped');
      if (resC.status === 400) {
        assertStatus(
          await ctx.http.getReplayStream(proj.projectId, sidC, proj.adminAuth),
          404,
          'rejected Case C session must not be streamable',
        );
      } else {
        const streamC = await ctx.http.getReplayStream(proj.projectId, sidC, proj.adminAuth);
        assertStatus(streamC, 200, 'Case C stripped stream');
        assertEqual(
          scanBytesForCanaries(streamC.rawBody, [CANARY_DELTA]).clean,
          true,
          'Case C zero leaks',
        );
        assertZeroLeakBytes(streamC.rawBody, [CANARY_DELTA], 'fa09-04-case-c');
      }
    },
  },
  {
    id: 'T2-FA09-05',
    name: 'Forward-compatible unknown record type (0x7E) & header extension bytes',
    description:
      'Ingests a fresh-timestamp RTRP v1 frame carrying both 8-byte headerExtension bytes and an unknown mobile record type 0x7E sandwiched between a Keyframe and a TouchEvent, verifying 202 acceptance and lossless stream playback of surrounding known records.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 16],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'rtrp', 'forward-compat', 'unknown-record', 'header-extension'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa09-05');
      const baseTsMs = Date.now() - 5_000;
      const endTsMs = baseTsMs + 1_000;
      const sessionId = generateUuidV7(baseTsMs);
      const windowId = generateUuidV7(baseTsMs);

      const extBytes = new Uint8Array([0xfe, 0xed, 0xfa, 0xce, 0x01, 0x02, 0x03, 0x04]);
      const unknownPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]);

      const records: readonly RtrpMobileRecord[] = [
        {
          type: 0x01,
          kind: 'Keyframe',
          deltaTsMs: 0,
          windows: [
            {
              winId: 1,
              winFlags: WindowFlag.IsFocused,
              x: 0,
              y: 0,
              w: 390,
              h: 844,
              dimAlpha: 0,
              nodes: [
                {
                  nodeId: 1,
                  parentId: 0,
                  kind: WireframeNodeKind.Container,
                  flags: WireframeNodeFlag.Visible,
                  x: 0,
                  y: 0,
                  w: 390,
                  h: 844,
                },
              ],
            },
          ],
        },
        {
          type: 0x7e,
          kind: 'Unknown',
          deltaTsMs: 100,
          rawPayload: unknownPayload,
        },
        {
          type: 0x03,
          kind: 'TouchEvent',
          deltaTsMs: 250,
          phase: TouchPhase.Tap,
          pointerId: 1,
          xDp: 50,
          yDp: 80,
          targetNodeId: 1,
        },
      ];

      const frameBytes = encodeRtrpFrame({
        sessionId,
        windowId,
        chunkSeq: 0,
        baseTsMs,
        endTsMs,
        platform: RtrpPlatform.Android,
        captureMode: RtrpCaptureMode.MobileWireframe,
        compression: RtrpCompression.DeflateRaw,
        viewportW: 390,
        viewportH: 844,
        hasCrc32: true,
        isFinal: true,
        hasFullSnapshot: true,
        headerExtension: extBytes,
        mobileRecords: records,
      });

      const ingestRes = await ctx.http.ingestReplay(frameBytes, { apiKey: proj.publicKey });
      assertStatus(ingestRes, 202, 'T2-FA09-05 forward-compat ingest');
      const ingestBody = assertJsonObject(ingestRes, 'T2-FA09-05 ingest ack');
      assertEqual(ingestBody['deduplicated'], false, 'first forward-compat upload not deduplicated');

      const streamRes = await ctx.http.getReplayStream(proj.projectId, sessionId, proj.adminAuth);
      assertStatus(streamRes, 200, 'T2-FA09-05 stream playback');

      const decoded = decodeRtrpStream(streamRes.rawBody, { strictPrivacyInvariant: true });
      assertEqual(decoded.frames.length, 1, 'exactly 1 RTRP frame streamed');
      assertEqual(
        decoded.totalBytesConsumed,
        streamRes.rawBody.byteLength,
        'exact wire byte consumption',
      );

      const frame = decoded.frames[0]?.frame;
      assertDefined(frame, 'decoded frame');
      const decodedRecords = frame.mobileRecords;
      assertDefined(decodedRecords, 'mobileRecords present');

      const keyframeIdx = decodedRecords.findIndex((r) => r.kind === 'Keyframe');
      const touchIdx = decodedRecords.findIndex((r) => r.kind === 'TouchEvent');
      assert(keyframeIdx >= 0, 'Keyframe preserved');
      assert(touchIdx > keyframeIdx, 'TouchEvent preserved in order AFTER Keyframe');

      const keyframeRec = decodedRecords[keyframeIdx];
      const touchRec = decodedRecords[touchIdx];
      assert(keyframeRec?.kind === 'Keyframe', 'keyframe type guard');
      assert(touchRec?.kind === 'TouchEvent', 'touch type guard');
      assertEqual(keyframeRec.windows[0]?.winId, 1, 'Keyframe winId=1');
      assertEqual(keyframeRec.windows[0]?.nodes[0]?.nodeId, 1, 'Keyframe nodeId=1');
      assertEqual(touchRec.phase, TouchPhase.Tap, 'TouchEvent phase=Tap');
      assertEqual(touchRec.xDp, 50, 'TouchEvent xDp=50');
      assertEqual(touchRec.yDp, 80, 'TouchEvent yDp=80');
      assertEqual(touchRec.targetNodeId, 1, 'TouchEvent targetNodeId=1');

      const unknownRec = decodedRecords.find((r) => r.kind === 'Unknown' && r.type === 0x7e);
      if (unknownRec !== undefined && unknownRec.kind === 'Unknown') {
        assertEqual(
          Array.from(unknownRec.rawPayload),
          Array.from(unknownPayload),
          'passthrough Unknown 0x7E payload preserved verbatim',
        );
        assertEqual(
          Array.from(frame.header.headerExtension),
          Array.from(extBytes),
          'passthrough headerExtension bytes preserved verbatim',
        );
      }
    },
  },
  {
    id: 'T2-FA09-06',
    name: 'Nonexistent session 404 & cross-project replay isolation',
    description:
      'Verifies 404/400 on nonexistent and malformed session IDs, ingests a valid mobile session in Project A, and proves Project B cannot read or list that session via either rat_sk_* Bearer or shared admin session cookie.',
    tier: 2,
    featureArea: 'FA-09',
    projectFeatures: [3, 16, 25],
    requirements: { requiresServer: true, requiresS3Mock: true },
    tags: ['replay', 'isolation', 'cross-project', '404', 'security'],
    async run(ctx) {
      const projA = await bootstrapProject(ctx, 't2-fa09-06-a');
      const projB = await bootstrapProject(ctx, 't2-fa09-06-b');

      // Part A: Nonexistent & malformed session IDs
      const unknownSid = generateUuidV7();
      assertStatus(
        await ctx.http.getReplayMeta(projA.projectId, unknownSid, projA.adminAuth),
        404,
        'nonexistent replay /meta -> 404',
      );
      assertStatus(
        await ctx.http.getReplayStream(projA.projectId, unknownSid, projA.adminAuth),
        404,
        'nonexistent replay /stream -> 404',
      );
      const unknownEvRes = await ctx.http.getReplayEvents(
        projA.projectId,
        unknownSid,
        projA.adminAuth,
      );
      assertStatus(unknownEvRes, [404, 200], 'nonexistent replay /events -> 404 or empty 200');
      if (unknownEvRes.status === 200) {
        const evs = extractArray(
          unknownEvRes.json,
          ['events', 'items', 'results', 'data'],
          'nonexistent replay events',
        );
        assertEqual(evs.length, 0, 'nonexistent replay /events empty');
      }

      assertStatus(
        await ctx.http.getReplayMeta(projA.projectId, 'not-a-valid-uuid', projA.adminAuth),
        [400, 404],
        'malformed session_id /meta -> 400 or 404 (never 500)',
      );
      assertStatus(
        await ctx.http.getReplayStream(projA.projectId, 'not-a-valid-uuid', projA.adminAuth),
        [400, 404],
        'malformed session_id /stream -> 400 or 404 (never 500)',
      );

      // Part B: Cross-project isolation
      const goldenA = buildGoldenMobileWireframeFrame({ baseTsMs: Date.now() - 5_000 });
      const sessionA = goldenA.sessionId;

      assertStatus(
        await ctx.http.ingestReplay(goldenA.bytes, { apiKey: projA.publicKey }),
        202,
        'ingest sessionA into Project A',
      );

      // Sanity check: Project A can read its own session
      assertStatus(
        await ctx.http.getReplayMeta(projA.projectId, sessionA, projA.adminAuth),
        200,
        'Project A reads own /meta',
      );
      const streamA = await ctx.http.getReplayStream(projA.projectId, sessionA, projA.adminAuth);
      assertStatus(streamA, 200, 'Project A reads own /stream');
      assertEqual(
        decodeRtrpStream(streamA.rawBody, { strictPrivacyInvariant: true }).frames.length,
        1,
        'Project A decodes 1 frame',
      );

      // Cross-project probes via Project B (BOTH rat_sk_* and shared admin cookie)
      assertStatus(
        await ctx.http.getReplayMeta(projB.projectId, sessionA, projB.adminAuth),
        404,
        'Project B rat_sk_* cannot read Project A replay /meta',
      );
      assertStatus(
        await ctx.http.getReplayStream(projB.projectId, sessionA, projB.adminAuth),
        404,
        'Project B rat_sk_* cannot read Project A replay /stream',
      );
      assertStatus(
        await ctx.http.getReplayMeta(projB.projectId, sessionA, projB.cookieAuth),
        404,
        'Project B cookie cannot read Project A replay /meta',
      );
      assertStatus(
        await ctx.http.getReplayStream(projB.projectId, sessionA, projB.cookieAuth),
        404,
        'Project B cookie cannot read Project A replay /stream',
      );

      for (const [label, auth] of [
        ['rat_sk_*', projB.adminAuth],
        ['cookie', projB.cookieAuth],
      ] as const) {
        const listBRes = await ctx.http.listReplays(projB.projectId, auth);
        assertStatus(listBRes, 200, `Project B listReplays (${label})`);
        const listB = extractArray(
          listBRes.json,
          ['replays', 'sessions', 'items', 'results', 'data'],
          `Project B replays (${label})`,
        );
        const leaked = listB.some(
          (entry, idx) =>
            extractOptionalString(asRecord(entry, `listB[${idx}]`), ['session_id', 'id']) ===
            sessionA,
        );
        assertEqual(leaked, false, `sessionA must NOT appear in Project B listReplays (${label})`);
      }
    },
  },
];
