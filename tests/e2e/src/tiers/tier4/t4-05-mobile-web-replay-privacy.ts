import { randomBytes } from 'node:crypto';
import {
  assert,
  assertDefined,
  assertEqual,
  assertJsonShape,
  assertMatch,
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
  extractOptionalString,
  ingestBatch,
  makeEvent,
  mapConcurrent,
  pollUntil,
  waitForEventUuids,
} from '../helpers.js';
import type { E2ETestCase } from '../types.js';

const SHORT_PW = 'S3cr3t';
const LONG_PW = 'UltraLongBankingPassphrase!2026#994821';
const CARD_CANARY = '4532-8910-2234-9876';
const SSN_CANARY = '123-45-6789';
const PRIVACY_CANARIES = [SHORT_PW, LONG_PW, CARD_CANARY, SSN_CANARY] as const;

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

function buildDeterministicMaskedBankingRecords(): readonly RtrpMobileRecord[] {
  return [
    {
      type: 0x0f,
      kind: 'StringTableAppend',
      deltaTsMs: 0,
      strings: ['Android 14', 'MediaTek Helio G36', '2.1.0', 'Confirm Transfer'],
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
      deltaTsMs: 120,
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
              x: 20,
              y: 56,
              w: 240,
              h: 28,
              textSid: 4, // "Confirm Transfer"
              fontSp: 18,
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
              x: 20,
              y: 120,
              w: 320,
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
              x: 20,
              y: 184,
              w: 320,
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
          nodes: [], // Hard invariant: WIN_FLAG_SECURE => 0 nodes
        },
      ],
    },
  ];
}

export const t405MobileWebReplayPrivacyTest: E2ETestCase = {
  id: 'T4-05',
  name: 'Mobile & Web session replay privacy, .rpack compaction, Range-GET playback & 7-day lifecycle',
  description:
    'Ingests Web rrweb NDJSON, Mobile wireframe (all 11 core records), Mobile DirtyTile (12th record), and password-length invariance pairs; triggers >8 MiB .rpack compaction to S3 mock; proves 7-encoding zero-leak scans, zero base64-in-JSON, auth separation, RFC 9110 Range-GET playback, timeline sync, and 7-day Lifecycle XML.',
  tier: 4,
  featureArea: 'FA-09',
  featureAreas: ['FA-09', 'FA-01', 'FA-12', 'FA-13'],
  projectFeatures: [3, 5, 6, 11, 15, 16, 22, 23, 25],
  requirements: { requiresServer: true, requiresS3Mock: true, isolatedServer: true },
  timeoutMs: 75_000,
  tags: [
    'tier4',
    'replay',
    'rtrp',
    'rpack',
    'privacy',
    'zero-leak',
    'password-invariance',
    'range-get',
    'lifecycle',
    'mobile',
    'web',
  ],
  async run(ctx) {
    assertDefined(ctx.s3Mock, 'Isolated S3 mock must be active for T4-05');
    const s3 = ctx.s3Mock;
    const proj = await bootstrapProject(ctx, 't4-05-replay-privacy');
    const nowMs = Date.now() - 40_000;

    // 1. Web rrweb NDJSON (2 chunks, capture_mode=2, gzip) + idempotent retry on chunk 0
    const webChunks = buildMultiChunkSession(2, {
      mode: 'web',
      baseTsMs: nowMs,
      compression: RtrpCompression.Gzip,
    });
    const webChunk0 = webChunks[0];
    assertDefined(webChunk0, 'webChunk0');
    const webSessionId = webChunk0.sessionId;

    for (const chunk of webChunks) {
      const res = await ctx.http.ingestReplay(chunk.bytes, {
        apiKey: proj.publicKey,
        contentType: 'application/vnd.ratata.rtrp+bin',
        idempotencyKey: `${chunk.sessionId}:${chunk.windowId}:${chunk.chunkSeq}`,
      });
      assertStatus(res, 202, `T4-05 ingest web chunk ${chunk.chunkSeq}`);
      const ack = assertJsonShape(
        res.json,
        ['session_id', 'chunk_seq', 'deduplicated'],
        `web chunk ${chunk.chunkSeq} ack`,
      );
      assertEqual(ack['deduplicated'], false, `web chunk ${chunk.chunkSeq} first ingest`);
    }

    const dupWebRes = await ctx.http.ingestReplay(webChunk0.bytes, {
      apiKey: proj.publicKey,
      contentType: 'application/vnd.ratata.rtrp+bin',
      idempotencyKey: `${webChunk0.sessionId}:${webChunk0.windowId}:0`,
    });
    assertStatus(dupWebRes, 202, 'T4-05 duplicate web chunk 0');
    assertEqual(
      assertJsonShape(dupWebRes.json, ['deduplicated'], 'dup web ack')['deduplicated'],
      true,
      'duplicate web chunk 0 deduplicated=true',
    );

    // 2. Mobile Wireframe (capture_mode=0, deflate-raw, all 11 core records)
    const mobileFrame = buildGoldenMobileWireframeFrame({
      baseTsMs: nowMs + 2_000,
      platform: RtrpPlatform.RnAndroid,
      compression: RtrpCompression.DeflateRaw,
      isFinal: true,
      hasFullSnapshot: true,
    });
    assert(
      mobileFrame.bytes.byteLength < 30_000,
      `Mobile wireframe frame must be compact (<30 KB), got ${mobileFrame.bytes.byteLength}`,
    );
    assertStatus(
      await ctx.http.ingestReplay(mobileFrame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${mobileFrame.sessionId}:${mobileFrame.windowId}:0`,
      }),
      202,
      'T4-05 ingest mobile wireframe',
    );

    // 3. Mobile Dirty-Tile (capture_mode=1, deflate-raw, 12th record DirtyTileFrame 0x08)
    const mobileTileFrame = buildGoldenMobileTilesFrame({
      baseTsMs: nowMs + 3_000,
      platform: RtrpPlatform.Android,
      compression: RtrpCompression.DeflateRaw,
      isFinal: true,
      hasFullSnapshot: true,
    });
    assertStatus(
      await ctx.http.ingestReplay(mobileTileFrame.bytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${mobileTileFrame.sessionId}:${mobileTileFrame.windowId}:0`,
      }),
      202,
      'T4-05 ingest mobile dirty-tile frame',
    );

    // 4. Deterministic Password-Length Invariance Pair (6-char vs 38-char passwords)
    const fixedTs = nowMs + 4_000;
    const fixedEndTs = fixedTs + 1_500;
    const shortPwSessionId = generateUuidV7(fixedTs);
    const longPwSessionId = generateUuidV7(fixedTs + 1);
    const fixedWindowId = generateUuidV7(fixedTs);
    const bankingRecords = buildDeterministicMaskedBankingRecords();

    const shortPwBytes = encodeRtrpFrame({
      sessionId: shortPwSessionId,
      windowId: fixedWindowId,
      chunkSeq: 0,
      baseTsMs: fixedTs,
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
      mobileRecords: bankingRecords,
    });
    const longPwBytes = encodeRtrpFrame({
      sessionId: longPwSessionId,
      windowId: fixedWindowId,
      chunkSeq: 0,
      baseTsMs: fixedTs,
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
      mobileRecords: bankingRecords,
    });
    assert(shortPwBytes.byteLength < 30_000, 'shortPwBytes compact < 30 KB');
    assert(longPwBytes.byteLength < 30_000, 'longPwBytes compact < 30 KB');

    assertStatus(
      await ctx.http.ingestReplay(shortPwBytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${shortPwSessionId}:${fixedWindowId}:0`,
      }),
      202,
      'T4-05 ingest shortPw session',
    );
    assertStatus(
      await ctx.http.ingestReplay(longPwBytes, {
        apiKey: proj.publicKey,
        idempotencyKey: `${longPwSessionId}:${fixedWindowId}:0`,
      }),
      202,
      'T4-05 ingest longPw session',
    );

    // 5. Correlated Product Events for Web & Mobile Timeline Sync
    const syncedEvents = [
      makeEvent({
        event: '$pageview',
        distinct_id: 'replay_web_u1',
        timestamp: new Date(nowMs + 400).toISOString(),
        properties: { $session_id: webSessionId, $pathname: '/checkout' },
      }),
      makeEvent({
        event: 'checkout_button_clicked',
        distinct_id: 'replay_web_u1',
        timestamp: new Date(nowMs + 1_600).toISOString(),
        properties: { $session_id: webSessionId },
      }),
      makeEvent({
        event: '$screen',
        distinct_id: 'replay_mob_u1',
        timestamp: new Date(nowMs + 2_300).toISOString(),
        properties: { $session_id: mobileFrame.sessionId, $screen_name: 'TransferConfirm' },
      }),
      makeEvent({
        event: 'payment_submitted',
        distinct_id: 'replay_mob_u1',
        timestamp: new Date(nowMs + 2_900).toISOString(),
        properties: { $session_id: mobileFrame.sessionId },
      }),
    ];
    await ingestBatch(ctx, proj, syncedEvents, { context: 'T4-05 synced events' });
    await waitForEventUuids(
      ctx,
      proj,
      syncedEvents.map((e) => e.uuid),
    );

    // 6. Cross canonical 8 MiB .rpack threshold (24 x ~440 KiB safe-ASCII filler chunks; total unique chunks = 30)
    const fillerIndices = Array.from({ length: 24 }, (_, idx) => idx);
    await mapConcurrent(fillerIndices, 4, async (idx) => {
      const ts = nowMs + 8_000 + idx * 100;
      const sid = generateUuidV7(ts);
      const wid = generateUuidV7(ts);
      const bytes = encodeRtrpFrame({
        sessionId: sid,
        windowId: wid,
        chunkSeq: 0,
        baseTsMs: ts,
        endTsMs: ts + 50,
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
            timestamp: ts,
            data: { payload: makeHighEntropySafeAscii(440_000) },
          },
        ],
      });
      assertStatus(
        await ctx.http.ingestReplay(bytes, {
          apiKey: proj.publicKey,
          idempotencyKey: `${sid}:${wid}:0`,
        }),
        202,
        `T4-05 filler chunk ${idx}`,
      );
    });

    const targetSessions = [
      webSessionId,
      mobileFrame.sessionId,
      mobileTileFrame.sessionId,
      shortPwSessionId,
      longPwSessionId,
    ] as const;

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
        return targetSessions.every((sid) => seen.has(sid));
      },
      {
        signal: ctx.signal,
        description: '.rpack object(s) containing all 5 target replay sessions',
        timeoutMs: 25_000,
        intervalMs: 250,
      },
    );

    // 7. Raw .rpack Container Inspection, PUT Efficiency & 7-Encoding Zero-Leak Privacy Proof
    assert(rpackObjects.length >= 1, 'at least one .rpack object uploaded to S3 mock');
    const statsBeforePlayback = s3.getStats();
    assert(
      statsBeforePlayback.putCount < 30,
      `Multi-session .rpack bundling must drastically reduce PUTs (${statsBeforePlayback.putCount} < 30)`,
    );

    for (const obj of rpackObjects) {
      assertMatch(obj.key, /^replays\/.+\.rpack$/, 'canonical .rpack key');
      const inspected = inspectRpackObject(obj.body);
      assert(inspected.format !== 'unknown', `Recognized .rpack container for ${obj.key}`);
      assert(inspected.frames.length >= 1, `.rpack ${obj.key} contains >= 1 frame`);
      if (inspected.rpakIndexCrcValid !== undefined) {
        assertEqual(inspected.rpakIndexCrcValid, true, `${obj.key} footer index CRC-32 valid`);
      }

      const scan = scanBytesForCanaries(obj.body, PRIVACY_CANARIES);
      assertEqual(scan.clean, true, `${obj.key} 7-encoding canary scan clean`);
      assertEqual(scan.leaks.length, 0, `${obj.key} zero leaks`);
      assertEqual(scan.maskedTextViolations.length, 0, `${obj.key} zero masked-text violations`);
      assert(scan.layersScanned >= 2, `${obj.key} scanned raw + decompressed layers`);

      assertZeroLeakBytes(obj.body, PRIVACY_CANARIES, `${obj.key} raw zero-leak`);
      assertNoBase64ImagesInJson(obj.body, `${obj.key} raw zero-base64`);

      for (const entry of inspected.frames) {
        assertEqual(entry.frame.privacyViolations.length, 0, 'inner frame zero privacy violations');
        assertNoBase64ImagesInJson(entry.frame.rawPayload, 'inner frame zero-base64');
      }
    }

    // 8. Auth Boundary + RFC 9110 Range-GET Playback + Privacy & Password-Length Invariance
    assertStatus(
      await ctx.http.getReplayStream(proj.projectId, webSessionId, { type: 'none' }),
      [401, 403],
      'unauthenticated replay stream rejected',
    );
    assertStatus(
      await ctx.http.getReplayStream(proj.projectId, webSessionId, {
        type: 'bearer',
        token: proj.publicKey,
      }),
      [401, 403],
      'rat_pk_* replay stream rejected',
    );

    const rangeGetsBefore = statsBeforePlayback.rangeGetCount;
    const { res: webStreamRes, rangeGetCountAfter } = await pollUntil(
      async () => {
        const res = await ctx.http.getReplayStream(proj.projectId, webSessionId, proj.adminAuth);
        assertStatus(res, 200, 'T4-05 Range-GET web stream');
        return { res, rangeGetCountAfter: s3.getStats().rangeGetCount };
      },
      (a) => a.rangeGetCountAfter >= rangeGetsBefore + 1,
      {
        signal: ctx.signal,
        description: `RFC 9110 Range-GET on webSessionId playback (before=${rangeGetsBefore})`,
        timeoutMs: 8_000,
        intervalMs: 120,
      },
    );
    assert(
      rangeGetCountAfter >= rangeGetsBefore + 1,
      `S3 mock must serve Range-GET (${rangeGetsBefore} -> ${rangeGetCountAfter})`,
    );

    const webDecoded = decodeRtrpStream(webStreamRes.rawBody, { strictPrivacyInvariant: true });
    assertEqual(webDecoded.frames.length, 2, 'web stream decoded exact 2 chunks (retry deduplicated)');
    assertEqual(
      webDecoded.frames.map((e) => e.frame.header.chunkSeq),
      [0, 1],
      'web chunk order [0, 1]',
    );
    for (const entry of webDecoded.frames) {
      const slice = webStreamRes.rawBody.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
      assertEqual(inspectRtrpHeader(slice).crc32Valid, true, 'web streamed chunk CRC-32 valid');
      assert(
        (entry.frame.rrwebEvents?.length ?? 0) >= 1,
        'web streamed chunk contains lossless rrwebEvents',
      );
      assertZeroLeakBytes(entry.frame.rawPayload, PRIVACY_CANARIES, 'web stream decompressed');
      assertNoBase64ImagesInJson(entry.frame.rawPayload, 'web stream zero-base64');
    }

    // Stream Mobile Wireframe (all 11 records + WIN_FLAG_SECURE zero-node invariant)
    const mobStreamRes = await ctx.http.getReplayStream(
      proj.projectId,
      mobileFrame.sessionId,
      proj.adminAuth,
    );
    assertStatus(mobStreamRes, 200, 'T4-05 stream mobile wireframe');
    const mobDecoded = decodeRtrpStream(mobStreamRes.rawBody, { strictPrivacyInvariant: true });
    assertEqual(mobDecoded.frames.length, 1, 'mobile wireframe 1 frame');
    const mobFrame0 = mobDecoded.frames[0]?.frame;
    assertDefined(mobFrame0, 'mobFrame0');
    assertEqual(mobFrame0.privacyViolations.length, 0, 'mobile frame zero privacy violations');
    assert(
      (mobFrame0.mobileRecords?.length ?? 0) >= 11,
      `mobile frame preserves all 11 core records, got ${mobFrame0.mobileRecords?.length ?? 0}`,
    );
    const mobKeyframe = mobFrame0.mobileRecords?.find((r) => r.kind === 'Keyframe');
    assertDefined(mobKeyframe, 'mobile Keyframe present');
    assert(mobKeyframe.kind === 'Keyframe', 'narrow Keyframe');
    const mobSecureWin = mobKeyframe.windows.find((w) => (w.winFlags & WindowFlag.IsSecure) !== 0);
    assertDefined(mobSecureWin, 'WIN_FLAG_SECURE window preserved');
    assertEqual(mobSecureWin.nodes.length, 0, 'WIN_FLAG_SECURE window has 0 nodes');
    assertEqual(
      scanBytesForCanaries(mobStreamRes.rawBody, PRIVACY_CANARIES).clean,
      true,
      'mobile stream canary scan clean',
    );

    // Stream Mobile Dirty-Tile (12th record DirtyTileFrame)
    const tileStreamRes = await ctx.http.getReplayStream(
      proj.projectId,
      mobileTileFrame.sessionId,
      proj.adminAuth,
    );
    assertStatus(tileStreamRes, 200, 'T4-05 stream mobile dirty-tile');
    const tileDecoded = decodeRtrpStream(tileStreamRes.rawBody, { strictPrivacyInvariant: true });
    assertEqual(tileDecoded.frames.length, 1, 'mobile dirty-tile 1 frame');
    const tileFrame0 = tileDecoded.frames[0]?.frame;
    assertDefined(tileFrame0, 'tileFrame0');
    assertEqual(
      tileFrame0.header.flags.captureMode,
      RtrpCaptureMode.MobileWireframeTiles,
      'capture_mode=1 preserved',
    );
    assert(
      tileFrame0.mobileRecords?.some((r) => r.kind === 'DirtyTileFrame') === true,
      'DirtyTileFrame (0x08) preserved',
    );

    // Stream Short vs Long Password Pair -> Password-Length Invariance Proof
    const shortStreamRes = await ctx.http.getReplayStream(
      proj.projectId,
      shortPwSessionId,
      proj.adminAuth,
    );
    assertStatus(shortStreamRes, 200, 'T4-05 stream shortPw');
    const longStreamRes = await ctx.http.getReplayStream(
      proj.projectId,
      longPwSessionId,
      proj.adminAuth,
    );
    assertStatus(longStreamRes, 200, 'T4-05 stream longPw');
    assertPasswordLengthInvariance(shortStreamRes.rawBody, longStreamRes.rawBody, PRIVACY_CANARIES);

    // Synchronized /events timeline for BOTH Web and Mobile sessions
    const verifyTimeline = async (sid: string, expected: readonly string[], label: string): Promise<void> => {
      const names = await pollUntil(
        async () => {
          const res = await ctx.http.getReplayEvents(proj.projectId, sid, proj.adminAuth);
          assertStatus(res, 200, `T4-05 ${label} /events`);
          const arr = extractArray(
            res.json,
            ['events', 'items', 'timeline', 'results', 'data'],
            `${label} /events`,
          );
          return arr
            .map((e, i) => extractOptionalString(asRecord(e, `ev[${i}]`), ['event', 'event_name']))
            .filter((n): n is string => n !== undefined);
        },
        (list) => expected.every((name) => list.includes(name)),
        {
          signal: ctx.signal,
          description: `${label} synced timeline events [${expected.join(', ')}]`,
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      for (const exp of expected) {
        assert(names.includes(exp), `${label} timeline must include "${exp}"`);
      }
    };
    await verifyTimeline(webSessionId, ['$pageview', 'checkout_button_clicked'], 'web');
    await verifyTimeline(mobileFrame.sessionId, ['$screen', 'payment_submitted'], 'mobile');

    // 9. Verify 7-Day S3/Tigris Lifecycle XML Policy
    const rules = await pollUntil(
      async () => s3.getParsedLifecycleRules(),
      (list) => list.length >= 1,
      {
        signal: ctx.signal,
        description: '7-day replays/ Lifecycle XML rule on S3 mock',
        timeoutMs: 6_000,
        intervalMs: 150,
      },
    );
    assert(s3.getStats().lifecyclePutCount >= 1, 'lifecyclePutCount >= 1');
    const xml = s3.getLifecycleXml();
    assertDefined(xml, 'Lifecycle XML defined');
    assert(xml.trim().length > 0, 'Lifecycle XML non-empty');
    const replayRule = rules.find(
      (r) =>
        /^replays\/?$/i.test(r.prefix) &&
        r.status.toLowerCase() === 'enabled' &&
        r.expirationDays === 7,
    );
    assertDefined(
      replayRule,
      `Expected Enabled 7-day Lifecycle XML rule for replays/, got ${JSON.stringify(rules)}`,
    );
  },
};
