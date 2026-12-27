import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  decodeChunk,
  MAX_COMPRESSED_LEN,
  MAX_SDK_VER_LEN,
  MAX_UNCOMPRESSED_LEN,
  RtrpError,
  ZERO_UUID,
  type Orientation,
} from '@ratata/replay-protocol'
import { gzipSync } from 'fflate'
import {
  buildWebRtrpHeader,
  clampU16,
  clampU32,
  compressWithCompressionStream,
  DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_EVENTS_PER_CHUNK,
  encodeEventsWithSplittingAsync,
  encodeEventsWithSplittingSync,
  encodeRtrpEnvelopeWithGzip,
  encodeWebChunkAsync,
  encodeWebChunkSync,
  WEB_REPLAY_SDK_VER,
  WebReplayChunker,
  type CompressionStreamCtor,
  type DrainChunkMeta,
} from '../src/replay/chunker.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

interface EvSpec {
  readonly type: 2 | 3 | 4
  readonly ts: number
  readonly payloadLen: number
}

interface ChunkerHistory {
  readonly maxBytes: number
  readonly maxEvents: number
  readonly useAsyncDrain: boolean
  readonly rotateSession: boolean
  readonly finalUnload: boolean
  readonly flushMidwayAt: number
  readonly events: ReadonlyArray<EvSpec>
}

const evSpecArb: fc.Arbitrary<EvSpec> = fc.record({
  type: fc.constantFrom(2 as const, 3 as const, 4 as const),
  ts: fc.integer({ min: 1_700_000_000_000, max: 1_700_000_100_000 }),
  payloadLen: fc.constantFrom(10, 80, 400),
})

const chunkerHistoryArb: fc.Arbitrary<ChunkerHistory> = fc.record({
  maxBytes: fc.constantFrom(200, 1_000, 262_144),
  maxEvents: fc.constantFrom(2, 5, 200),
  useAsyncDrain: fc.boolean(),
  rotateSession: fc.boolean(),
  finalUnload: fc.boolean(),
  flushMidwayAt: fc.integer({ min: 0, max: 4 }),
  events: fc.array(evSpecArb, { minLength: 1, maxLength: 8 }),
})

const DRAIN_META: Omit<DrainChunkMeta, 'isFinal'> = {
  viewportW: 1280,
  viewportH: 720,
  densityX100: 200,
  orientation: 'landscape_left',
}

oracleProperty({
  id: 'replay-chunker-canonical-rtrp-roundtrip-and-seq',
  owns: ['src/replay/chunker.ts'],
  law: {
    statement:
      'WebReplayChunker and its sync/async RTRP encoders emit canonical gzip+CRC32 RTRP v1 frames whose headers (session_id, window_id, viewport, density, orientation, sdk_ver, base_ts_ms, end_ts_ms, is_final, has_full_snapshot) and NDJSON payloads decode cleanly via @ratata/replay-protocol, clamp numeric fields, enforce hard payload/sdk_ver caps, split recursively on wire/protocol caps while setting is_final only on tail chunks and dropping oversized singles, support CompressionStream with fflate fallback, preserve contiguous per-session chunk_seq, and guard seq against mid-drain session rotation.',
    authority: 'docs/protocol.md §4 & packages/replay-protocol',
    limits: 'Verified directly against @ratata/replay-protocol decodeChunk() and native/mock CompressionStream.',
  },
  histories: {
    arbitrary: chunkerHistoryArb,
    runs: 10,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'empty-flush-noop',
      'byte-threshold-flush',
      'count-threshold-flush',
      'has-full-snapshot-flag',
      'is-final-flag',
      'session-rotation-resets-seq',
      'async-drain-used',
    ],
    constructed: [
      {
        name: 'async-drain-with-full-snapshot-and-session-rotation',
        enters: [
          'empty-flush-noop',
          'count-threshold-flush',
          'has-full-snapshot-flag',
          'is-final-flag',
          'session-rotation-resets-seq',
          'async-drain-used',
        ],
        build: () => ({
          maxBytes: 262_144,
          maxEvents: 2,
          useAsyncDrain: true,
          rotateSession: true,
          finalUnload: true,
          flushMidwayAt: 3,
          events: [
            { type: 2 as const, ts: 1_700_000_000_000, payloadLen: 80 },
            { type: 3 as const, ts: 1_700_000_000_500, payloadLen: 80 },
            { type: 3 as const, ts: 1_700_000_001_000, payloadLen: 80 },
            { type: 2 as const, ts: 1_700_000_002_000, payloadLen: 80 },
            { type: 3 as const, ts: 1_700_000_002_500, payloadLen: 80 },
          ],
        }),
      },
      {
        name: 'sync-drain-byte-threshold-trigger',
        enters: ['empty-flush-noop', 'byte-threshold-flush', 'is-final-flag'],
        build: () => ({
          maxBytes: 200,
          maxEvents: 200,
          useAsyncDrain: false,
          rotateSession: false,
          finalUnload: true,
          flushMidwayAt: 0,
          events: [
            { type: 4 as const, ts: 1_700_000_000_000, payloadLen: 400 },
            { type: 3 as const, ts: 1_700_000_000_100, payloadLen: 10 },
          ],
        }),
      },
    ],
  },
  model: (h) => ({
    totalEvents: h.events.length,
    allDecodeClean: true,
    seqContiguousPerSession: true,
    flagsExact: true,
    timestampsExact: true,
    edgesOk: true,
  }),
  driver: async (h, observe) => {
    try {
      const sess1 = '0195a000-0000-7000-8000-000000000001'
      const sess2 = '0195a000-0000-7000-8000-000000000002'
      const win1 = '0195a000-0000-7000-8000-000000000011'
      const win2 = '0195a000-0000-7000-8000-000000000012'

      const chunker = new WebReplayChunker({
        sessionId: sess1,
        windowId: win1,
        maxChunkUncompressedBytes: h.maxBytes,
        maxEventsPerChunk: h.maxEvents,
      })

      if (chunker.drainSync({ ...DRAIN_META, isFinal: false }).length === 0) {
        observe('reach', 'empty-flush-noop')
      }

      const emitted: Array<{
        frame: Uint8Array
        sessionId: string
        windowId: string
        isFinal: boolean
        hasFull: boolean
        evCount: number
        chunkSeq: number
      }> = []
      let currentSession = sess1
      let currentWindow = win1

      const drainNow = async (isFinal: boolean): Promise<void> => {
        const chunks = h.useAsyncDrain
          ? await chunker.drainAsync({ ...DRAIN_META, isFinal })
          : chunker.drainSync({ ...DRAIN_META, isFinal })
        if (h.useAsyncDrain && chunks.length > 0) observe('reach', 'async-drain-used')
        for (const c of chunks) {
          emitted.push({
            frame: c.bytes,
            sessionId: c.sessionId,
            windowId: c.windowId,
            isFinal: c.isFinal,
            hasFull: c.hasFullSnapshot,
            evCount: c.eventCount,
            chunkSeq: c.chunkSeq,
          })
        }
      }

      for (let i = 0; i < h.events.length; i++) {
        if (i === h.flushMidwayAt && h.rotateSession) {
          await drainNow(true)
          chunker.rotateSession(sess2, win2)
          currentSession = sess2
          currentWindow = win2
          observe('reach', 'session-rotation-resets-seq')
        }
        const spec = h.events[i]!
        const ev = { type: spec.type, timestamp: spec.ts, data: { idx: i, pad: 'p'.repeat(spec.payloadLen) } }
        const beforeCount = chunker.bufferedCount
        const shouldFlush = chunker.push(ev)
        if (shouldFlush) {
          if (beforeCount + 1 >= h.maxEvents) observe('reach', 'count-threshold-flush')
          else observe('reach', 'byte-threshold-flush')
          await drainNow(false)
        }
      }

      await drainNow(h.finalUnload)

      let allDecodeClean = true
      let seqContiguousPerSession = true
      let flagsExact = true
      let timestampsExact = true
      const nextExpectedSeq = new Map<string, number>()
      const decodedIdx: number[] = []

      for (const item of emitted) {
        try {
          const { header, payload } = decodeChunk(item.frame)
          if (
            payload.kind !== 'web_rrweb_ndjson' ||
            header.compression !== 'gzip' ||
            header.platform !== 'web' ||
            !header.has_crc32 ||
            header.viewport_w !== 1280 ||
            header.viewport_h !== 720 ||
            header.density_x100 !== 200 ||
            header.orientation !== 'landscape_left' ||
            header.sdk_ver !== 'web-0.1.0' ||
            header.window_id !== item.windowId ||
            payload.data.length !== item.evCount
          ) {
            allDecodeClean = false
            continue
          }
          const expSeq = nextExpectedSeq.get(item.sessionId) ?? 0
          if (header.session_id !== item.sessionId || header.chunk_seq !== expSeq || item.chunkSeq !== expSeq) {
            seqContiguousPerSession = false
          }
          nextExpectedSeq.set(item.sessionId, expSeq + 1)

          const evs = payload.data.map(
            (line) => JSON.parse(line) as { type: number; timestamp: number; data: { idx: number } },
          )
          for (const e of evs) decodedIdx.push(e.data.idx)

          const hasFull = evs.some((e) => e.type === 2)
          if (header.has_full_snapshot !== hasFull || item.hasFull !== hasFull || header.is_final !== item.isFinal) {
            flagsExact = false
          }
          if (header.has_full_snapshot) observe('reach', 'has-full-snapshot-flag')
          if (header.is_final) observe('reach', 'is-final-flag')

          const minTs = Math.min(...evs.map((e) => e.timestamp))
          const maxTs = Math.max(...evs.map((e) => e.timestamp))
          if (header.base_ts_ms !== minTs || header.end_ts_ms !== maxTs) timestampsExact = false
        } catch {
          allDecodeClean = false
        }
      }

      // --- Comprehensive edge & helper verification ---
      const clampOk =
        clampU16(Number.NaN) === 0 &&
        clampU16(-5) === 0 &&
        clampU16(70_000) === 65_535 &&
        clampU16(12.6) === 13 &&
        clampU32(Number.NaN) === 0 &&
        clampU32(-1) === 0 &&
        clampU32(5_000_000_000) === 0xffff_ffff &&
        clampU32(12.9) === 12

      // buildWebRtrpHeader edges: empty events, NaN/negative timestamp, empty windowId -> ZERO_UUID, density 0 -> 1, custom sdkVer truncated & lone surrogate cleaned, all 4 orientations
      const emptyHdr = buildWebRtrpHeader(
        {
          sessionId: sess1,
          windowId: '',
          chunkSeq: 0,
          isFinal: false,
          viewportW: 100,
          viewportH: 200,
          densityX100: 0,
          orientation: 'portrait',
          sdkVer: `${'v'.repeat(MAX_SDK_VER_LEN + 5)}`,
        },
        [],
      )
      const badTsHdr = buildWebRtrpHeader(
        {
          sessionId: sess1,
          windowId: win1,
          chunkSeq: 3,
          isFinal: true,
          viewportW: 320,
          viewportH: 640,
          densityX100: 300,
          orientation: 'landscape_right',
          sdkVer: 'a\uD800b',
        },
        [
          { type: 3, timestamp: Number.NaN, data: {} },
          { type: 3, timestamp: -50, data: {} },
        ],
      )
      const constantsPinnedOk =
        WEB_REPLAY_SDK_VER === 'web-0.1.0' &&
        DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES === 262_144 &&
        DEFAULT_MAX_EVENTS_PER_CHUNK === 200

      // UTF-8 byte-accurate, surrogate-safe sdkVer truncation boundaries (1B/2B/3B/4B)
      const utf8SdkVerOk =
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '\u007f'.repeat(32) },
          [],
        ).sdk_ver === '\u007f'.repeat(32) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '\u0080'.repeat(17) },
          [],
        ).sdk_ver === '\u0080'.repeat(16) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '\u07ff'.repeat(16) },
          [],
        ).sdk_ver === '\u07ff'.repeat(16) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '\u0800'.repeat(11) },
          [],
        ).sdk_ver === '\u0800'.repeat(10) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '\uffff'.repeat(11) },
          [],
        ).sdk_ver === '\uffff'.repeat(10) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '😀'.repeat(16) },
          [],
        ).sdk_ver === '😀'.repeat(8) &&
        buildWebRtrpHeader(
          { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: `${'a'.repeat(31)}😀` },
          [],
        ).sdk_ver === 'a'.repeat(31) &&
        decodeChunk(
          encodeWebChunkSync(
            { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait', sdkVer: '😀'.repeat(16) },
            [{ type: 3, timestamp: 100, data: {} }],
          ),
        ).header.sdk_ver === '😀'.repeat(8)

      const hdrEdgesOk =
        constantsPinnedOk &&
        utf8SdkVerOk &&
        emptyHdr.compression === 'gzip' &&
        emptyHdr.base_ts_ms === 0 &&
        emptyHdr.end_ts_ms === 0 &&
        emptyHdr.window_id === ZERO_UUID &&
        emptyHdr.density_x100 === 1 &&
        emptyHdr.sdk_ver.length === 32 &&
        badTsHdr.base_ts_ms === 0 &&
        badTsHdr.end_ts_ms === 0 &&
        badTsHdr.sdk_ver === 'a\uFFFDb'

      // All 4 orientations round-trip via encodeRtrpEnvelopeWithGzip & decodeChunk
      let orientationsOk = true
      const rawLine = new TextEncoder().encode('{"type":3,"timestamp":1000,"data":{}}\n')
      const gzLine = gzipSync(rawLine)
      for (const ori of ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right'] as Orientation[]) {
        const hOri = buildWebRtrpHeader(
          {
            sessionId: sess1,
            windowId: win1,
            chunkSeq: 7,
            isFinal: ori === 'portrait',
            viewportW: 1024,
            viewportH: 768,
            densityX100: 250,
            orientation: ori,
            sdkVer: 'web-test',
          },
          [{ type: 2, timestamp: 1_000, data: {} }],
        )
        const frame = encodeRtrpEnvelopeWithGzip(hOri, rawLine.byteLength, gzLine)
        const dec = decodeChunk(frame)
        if (
          dec.header.orientation !== ori ||
          dec.header.viewport_w !== 1024 ||
          dec.header.viewport_h !== 768 ||
          dec.header.density_x100 !== 250 ||
          dec.header.sdk_ver !== 'web-test' ||
          dec.header.chunk_seq !== 7 ||
          dec.header.window_id !== win1 ||
          dec.header.session_id !== sess1 ||
          dec.header.base_ts_ms !== 1_000 ||
          dec.header.end_ts_ms !== 1_000
        ) {
          orientationsOk = false
        }
      }

      // encodeRtrpEnvelopeWithGzip exact boundary & overflow errors
      const capHdr = buildWebRtrpHeader(
        { sessionId: sess1, windowId: win1, chunkSeq: 0, isFinal: false, viewportW: 10, viewportH: 10, densityX100: 100, orientation: 'portrait' },
        [{ type: 3, timestamp: 100, data: {} }],
      )
      const checkErrCode = (fn: () => void, code: string): boolean => {
        try {
          fn()
          return false
        } catch (e) {
          return e instanceof RtrpError && e.code === code
        }
      }
      const envBoundsOk =
        encodeRtrpEnvelopeWithGzip(capHdr, MAX_UNCOMPRESSED_LEN, gzLine).byteLength > 0 &&
        checkErrCode(() => encodeRtrpEnvelopeWithGzip(capHdr, MAX_UNCOMPRESSED_LEN + 1, gzLine), 'uncompressed_too_large') &&
        encodeRtrpEnvelopeWithGzip(capHdr, rawLine.byteLength, new Uint8Array(MAX_COMPRESSED_LEN)).byteLength > 0 &&
        checkErrCode(
          () => encodeRtrpEnvelopeWithGzip(capHdr, rawLine.byteLength, new Uint8Array(MAX_COMPRESSED_LEN + 1)),
          'compressed_too_large',
        ) &&
        encodeRtrpEnvelopeWithGzip({ ...capHdr, sdk_ver: 'x'.repeat(MAX_SDK_VER_LEN) }, rawLine.byteLength, gzLine).byteLength > 0 &&
        checkErrCode(
          () => encodeRtrpEnvelopeWithGzip({ ...capHdr, sdk_ver: 'x'.repeat(MAX_SDK_VER_LEN + 1) }, rawLine.byteLength, gzLine),
          'sdk_version_too_long',
        )

      // encodeWebChunkAsync paths: native CS, spy custom CS ctor, null CS -> fflate, custom asyncGzipCompressor success & error fallback, compressed_too_large rethrow, exact/over MAX_UNCOMPRESSED_LEN (gated on first constructed history for speed!)
      const sampleMeta = {
        sessionId: sess1,
        windowId: win1,
        chunkSeq: 0,
        isFinal: true,
        viewportW: 800,
        viewportH: 600,
        densityX100: 100,
        orientation: 'portrait' as const,
      }
      const sampleEvs = [{ type: 3, timestamp: 5_000, data: { msg: 'hello' } }]
      const csNative = await encodeWebChunkAsync(sampleMeta, sampleEvs)
      const csNull = await encodeWebChunkAsync(sampleMeta, sampleEvs, { compressionStreamCtor: null })
      let customCtorConstructed = false
      const NativeCs = globalThis.CompressionStream as unknown as CompressionStreamCtor
      const spyCtor: CompressionStreamCtor = class {
        writable: WritableStream<Uint8Array>
        readable: ReadableStream<Uint8Array>
        constructor(fmt: 'gzip') {
          customCtorConstructed = true
          const inner = new NativeCs(fmt)
          this.writable = inner.writable
          this.readable = inner.readable
        }
      }
      const csCustomCtor = await encodeWebChunkAsync(sampleMeta, sampleEvs, { compressionStreamCtor: spyCtor })
      const csCustomFn = await encodeWebChunkAsync(sampleMeta, sampleEvs, {
        asyncGzipCompressor: async (raw) => gzipSync(raw),
      })
      const csFallbackOnErr = await encodeWebChunkAsync(sampleMeta, sampleEvs, {
        asyncGzipCompressor: async () => {
          throw new RtrpError('compression_failed', 'not_oversized')
        },
      })
      let csRethrewTooLarge = false
      try {
        await encodeWebChunkAsync(sampleMeta, sampleEvs, {
          asyncGzipCompressor: async () => new Uint8Array(MAX_COMPRESSED_LEN + 1),
        })
      } catch (e) {
        csRethrewTooLarge = e instanceof RtrpError && e.code === 'compressed_too_large'
      }

      const multiCtor: CompressionStreamCtor = class {
        writable: WritableStream<Uint8Array>
        readable: ReadableStream<Uint8Array>
        constructor() {
          let buf = new Uint8Array(0)
          let rCtrl: ReadableStreamDefaultController<Uint8Array> | undefined
          this.readable = new ReadableStream<Uint8Array>({
            start(ctrl) {
              rCtrl = ctrl
            },
          })
          this.writable = new WritableStream<Uint8Array>({
            write(chunk) {
              buf = gzipSync(chunk)
            },
            close() {
              queueMicrotask(() => {
                const mid = Math.floor(buf.byteLength / 2)
                rCtrl?.enqueue(buf.subarray(0, mid))
                rCtrl?.enqueue(buf.subarray(mid))
                rCtrl?.close()
              })
            },
          })
        }
      }
      const multiCompressed = await compressWithCompressionStream(rawLine, multiCtor)
      const multiDecoded = decodeChunk(encodeRtrpEnvelopeWithGzip(capHdr, rawLine.byteLength, multiCompressed))

      // encodeEventsWithSplittingSync on small events FIRST (kills infinite-recursion mutants in <1ms before 2 MiB test!)
      const syncEmpty = encodeEventsWithSplittingSync(sampleMeta, [])
      const twoEvs = [
        { type: 2, timestamp: 1_000, data: { a: 'abcdefghijklmnopqrstuvwxyz0123456789' } },
        { type: 3, timestamp: 2_000, data: { b: 'zyxwvutsrqponmlkjihgfedcba9876543210' } },
      ]
      const singleWireLen = encodeWebChunkSync(sampleMeta, [twoEvs[0]!]).byteLength
      const twoWireLen = encodeWebChunkSync(sampleMeta, twoEvs).byteLength
      const exactWireChunks = encodeEventsWithSplittingSync(sampleMeta, [twoEvs[0]!], singleWireLen)
      const splitWireChunks = encodeEventsWithSplittingSync(sampleMeta, twoEvs, twoWireLen - 1)
      const droppedSync: string[] = []
      const dropSyncChunks = encodeEventsWithSplittingSync(sampleMeta, [twoEvs[0]!], 10, (_ev, reason) =>
        droppedSync.push(reason),
      )
      let syncRethrewBadUuid = false
      try {
        encodeEventsWithSplittingSync({ ...sampleMeta, sessionId: 'bad-uuid' }, [twoEvs[0]!])
      } catch (e) {
        syncRethrewBadUuid = e instanceof RtrpError && e.code !== 'uncompressed_too_large' && e.code !== 'compressed_too_large'
      }
      // Tail & middle oversized-event drops in sync splitting (preserves is_final=true on actual last chunk + CRC-32!)
      const smallEvA = { type: 3 as const, timestamp: 1_000, data: { s: 'a' } }
      const smallEvB = { type: 3 as const, timestamp: 3_000, data: { s: 'b' } }
      let bigData = ''
      for (let i = 0; i < 600; i++) bigData += String.fromCharCode(33 + ((i * 73 + i * i * 7) % 90))
      const bigWireEv = { type: 3 as const, timestamp: 2_000, data: { big: bigData } }
      const smallWireCap = encodeWebChunkSync(sampleMeta, [smallEvA]).byteLength + 10
      const syncTailDropFinal = encodeEventsWithSplittingSync(sampleMeta, [smallEvA, bigWireEv], smallWireCap)
      const syncTailDropNotFinal = encodeEventsWithSplittingSync(
        { ...sampleMeta, isFinal: false },
        [smallEvA, bigWireEv],
        smallWireCap,
      )
      const syncMidDropFinal = encodeEventsWithSplittingSync(sampleMeta, [smallEvA, bigWireEv, smallEvB], smallWireCap)

      const syncSplitOk =
        syncEmpty.length === 0 &&
        exactWireChunks.length === 1 &&
        exactWireChunks[0]!.usedCompressionStream === false &&
        exactWireChunks[0]!.hasFullSnapshot === true &&
        exactWireChunks[0]!.eventCount === 1 &&
        splitWireChunks.length === 2 &&
        splitWireChunks[0]!.isFinal === false &&
        splitWireChunks[0]!.chunkSeq === 0 &&
        decodeChunk(splitWireChunks[0]!.bytes).header.chunk_seq === 0 &&
        splitWireChunks[0]!.hasFullSnapshot === true &&
        splitWireChunks[1]!.isFinal === true &&
        splitWireChunks[1]!.chunkSeq === 1 &&
        decodeChunk(splitWireChunks[1]!.bytes).header.chunk_seq === 1 &&
        splitWireChunks[1]!.hasFullSnapshot === false &&
        dropSyncChunks.length === 0 &&
        droppedSync[0] === 'single_replay_event_too_large' &&
        syncRethrewBadUuid &&
        syncTailDropFinal.length === 1 &&
        syncTailDropFinal[0]!.isFinal === true &&
        decodeChunk(syncTailDropFinal[0]!.bytes).header.is_final === true &&
        syncTailDropNotFinal.length === 1 &&
        syncTailDropNotFinal[0]!.isFinal === false &&
        decodeChunk(syncTailDropNotFinal[0]!.bytes).header.is_final === false &&
        syncMidDropFinal.length === 2 &&
        syncMidDropFinal[0]!.isFinal === false &&
        decodeChunk(syncMidDropFinal[0]!.bytes).header.is_final === false &&
        syncMidDropFinal[1]!.isFinal === true &&
        decodeChunk(syncMidDropFinal[1]!.bytes).header.is_final === true

      // Check exact MAX_UNCOMPRESSED_LEN succeeds and MAX_UNCOMPRESSED_LEN + 1 throws uncompressed_too_large + sync splitting on 2 x 1.06 MiB events
      let maxUncompressedBoundsOk = true
      if (h.useAsyncDrain && h.rotateSession && h.finalUnload && h.events.length === 5 && h.flushMidwayAt === 3) {
        const probeEv = { type: 3, timestamp: 10, data: { p: 'a' } }
        const probeBytes = new TextEncoder().encode(`${JSON.stringify(probeEv)}\n`).byteLength
        const exactPadLen = 1 + (MAX_UNCOMPRESSED_LEN - probeBytes)
        const exactEv = { type: 3, timestamp: 10, data: { p: 'a'.repeat(exactPadLen) } }
        const overEv = { type: 3, timestamp: 10, data: { p: 'a'.repeat(exactPadLen + 1) } }
        const exactAsyncRes = await encodeWebChunkAsync(sampleMeta, [exactEv], {
          asyncGzipCompressor: async () => gzLine,
        })
        let overAsyncThrew = false
        try {
          await encodeWebChunkAsync(sampleMeta, [overEv], { asyncGzipCompressor: async () => gzLine })
        } catch (e) {
          overAsyncThrew = e instanceof RtrpError && e.code === 'uncompressed_too_large'
        }
        const halfLen = Math.floor(MAX_UNCOMPRESSED_LEN / 2) + 10_000
        const halfBig1 = { type: 3, timestamp: 100, data: { p: 'a'.repeat(halfLen) } }
        const halfBig2 = { type: 3, timestamp: 200, data: { p: 'b'.repeat(halfLen) } }
        const syncOversizeSplit = encodeEventsWithSplittingSync(sampleMeta, [halfBig1, halfBig2])
        // CHAL1-W2-LOW-04 / LOW-06: single event > MAX_UNCOMPRESSED_LEN dropped cleanly via onDrop while siblings succeed
        const syncDroppedOver: string[] = []
        const syncOverSingle = encodeEventsWithSplittingSync(
          sampleMeta,
          [overEv, probeEv],
          undefined,
          (_ev, reason) => syncDroppedOver.push(reason),
        )
        const asyncDroppedOver: string[] = []
        let overCompCalls = 0
        const asyncOverSingle = await encodeEventsWithSplittingAsync(
          sampleMeta,
          [overEv, probeEv],
          {
            asyncGzipCompressor: (raw) => {
              if (++overCompCalls > 8) throw new Error('over_recursion_guard')
              return Promise.resolve(gzipSync(raw))
            },
          },
          (_ev, reason) => asyncDroppedOver.push(reason),
        )
        maxUncompressedBoundsOk =
          exactAsyncRes.bytes.byteLength > 0 &&
          overAsyncThrew &&
          syncOversizeSplit.length === 2 &&
          syncOverSingle.length === 1 &&
          syncDroppedOver[0] === 'single_replay_event_too_large' &&
          asyncOverSingle.length === 1 &&
          asyncDroppedOver[0] === 'single_replay_event_too_large'
      }

      const asyncPathsOk =
        csNative.usedCompressionStream === true &&
        decodeChunk(csNative.bytes).payload.kind === 'web_rrweb_ndjson' &&
        csNull.usedCompressionStream === false &&
        decodeChunk(csNull.bytes).payload.kind === 'web_rrweb_ndjson' &&
        customCtorConstructed &&
        csCustomCtor.usedCompressionStream === true &&
        csCustomFn.usedCompressionStream === true &&
        csFallbackOnErr.usedCompressionStream === false &&
        csRethrewTooLarge &&
        maxUncompressedBoundsOk &&
        multiDecoded.payload.kind === 'web_rrweb_ndjson'

      // encodeEventsWithSplittingAsync: verify decoded chunk_seq on splits (kills M219!) AND guard against infinite split recursion (kills M239/M240/M242 cleanly without timeout!)
      const asyncEmpty = await encodeEventsWithSplittingAsync(sampleMeta, [])
      let splitCompCalls = 0
      const asyncSplitChunks = await encodeEventsWithSplittingAsync(sampleMeta, twoEvs, {
        asyncGzipCompressor: (raw) => {
          if (++splitCompCalls > 8) throw new Error('split_recursion_guard')
          return Promise.resolve(raw.byteLength > 100 ? new Uint8Array(MAX_COMPRESSED_LEN + 1) : gzipSync(raw))
        },
      })
      const droppedAsync: string[] = []
      let dropCompCalls = 0
      const asyncDropChunks = await encodeEventsWithSplittingAsync(
        sampleMeta,
        [twoEvs[0]!],
        {
          asyncGzipCompressor: () => {
            if (++dropCompCalls > 8) throw new Error('drop_recursion_guard')
            return Promise.resolve(new Uint8Array(MAX_COMPRESSED_LEN + 1))
          },
        },
        (_ev, reason) => droppedAsync.push(reason),
      )
      let asyncRethrewBadUuid = false
      try {
        await encodeEventsWithSplittingAsync({ ...sampleMeta, sessionId: 'bad-uuid' }, [twoEvs[0]!], {
          compressionStreamCtor: null,
        })
      } catch (e) {
        asyncRethrewBadUuid = e instanceof RtrpError && e.code !== 'uncompressed_too_large' && e.code !== 'compressed_too_large'
      }
      // Tail & middle oversized-event drops in async splitting (with recursion guard to kill slice.length===1 / mid mutants fast!)
      let tailCompCalls = 0
      const asyncTailOpt = {
        asyncGzipCompressor: (raw: Uint8Array) => {
          if (++tailCompCalls > 32) throw new Error('tail_recursion_guard')
          return Promise.resolve(raw.byteLength > 200 ? new Uint8Array(MAX_COMPRESSED_LEN + 1) : gzipSync(raw))
        },
      }
      const asyncTailDropFinal = await encodeEventsWithSplittingAsync(sampleMeta, [smallEvA, bigWireEv], asyncTailOpt)
      const asyncTailDropNotFinal = await encodeEventsWithSplittingAsync(
        { ...sampleMeta, isFinal: false },
        [smallEvA, bigWireEv],
        asyncTailOpt,
      )
      const asyncMidDropFinal = await encodeEventsWithSplittingAsync(
        sampleMeta,
        [smallEvA, bigWireEv, smallEvB],
        asyncTailOpt,
      )

      const asyncSplitOk =
        asyncEmpty.length === 0 &&
        asyncSplitChunks.length === 2 &&
        asyncSplitChunks[0]!.isFinal === false &&
        asyncSplitChunks[0]!.chunkSeq === 0 &&
        decodeChunk(asyncSplitChunks[0]!.bytes).header.chunk_seq === 0 &&
        asyncSplitChunks[0]!.hasFullSnapshot === true &&
        asyncSplitChunks[0]!.usedCompressionStream === true &&
        asyncSplitChunks[1]!.isFinal === true &&
        asyncSplitChunks[1]!.chunkSeq === 1 &&
        decodeChunk(asyncSplitChunks[1]!.bytes).header.chunk_seq === 1 &&
        asyncSplitChunks[1]!.hasFullSnapshot === false &&
        asyncDropChunks.length === 0 &&
        droppedAsync[0] === 'single_replay_event_too_large' &&
        asyncRethrewBadUuid &&
        asyncTailDropFinal.length === 1 &&
        asyncTailDropFinal[0]!.isFinal === true &&
        decodeChunk(asyncTailDropFinal[0]!.bytes).header.is_final === true &&
        asyncTailDropNotFinal.length === 1 &&
        asyncTailDropNotFinal[0]!.isFinal === false &&
        decodeChunk(asyncTailDropNotFinal[0]!.bytes).header.is_final === false &&
        asyncMidDropFinal.length === 2 &&
        asyncMidDropFinal[0]!.isFinal === false &&
        decodeChunk(asyncMidDropFinal[0]!.bytes).header.is_final === false &&
        asyncMidDropFinal[1]!.isFinal === true &&
        decodeChunk(asyncMidDropFinal[1]!.bytes).header.is_final === true

      // WebReplayChunker exact push() boundaries, shouldFlushBefore [Meta, FullSnapshot] pairing, and concurrent drainAsync/drainSync/rotateSession invariants
      const evTiny = { type: 3 as const, timestamp: 100, data: {} }
      const evTinyBytes = JSON.stringify(evTiny).length + 1
      const defCh = new WebReplayChunker({ sessionId: sess1, windowId: win1 })
      const defPushFalse = defCh.push(evTiny) === false && defCh.estimatedRawBytes === evTinyBytes
      const exactCountCh = new WebReplayChunker({
        sessionId: sess1,
        windowId: win1,
        maxEventsPerChunk: 2,
        maxChunkUncompressedBytes: 10_000,
      })
      const exactCountBoundaryOk = exactCountCh.push(evTiny) === false && exactCountCh.push(evTiny) === true
      const exactBytesCh = new WebReplayChunker({
        sessionId: sess1,
        windowId: win1,
        maxEventsPerChunk: 100,
        maxChunkUncompressedBytes: evTinyBytes * 2,
      })
      const exactBytesBoundaryOk = exactBytesCh.push(evTiny) === false && exactBytesCh.push(evTiny) === true

      // shouldFlushBefore [Meta(4), FullSnapshot(2)] checkout pairing checks (strict === false kills false -> undefined!)
      const pairCh = new WebReplayChunker({ sessionId: sess1, windowId: win1 })
      const pairEmptyOk =
        pairCh.shouldFlushBefore(true, 2) === false &&
        pairCh.shouldFlushBefore(true, 4) === false &&
        pairCh.shouldFlushBefore(false, 2) === false
      pairCh.push({ type: 4, timestamp: 10, data: {} })
      const pairMetaOnlyOk =
        pairCh.shouldFlushBefore(true, 2) === false &&
        pairCh.shouldFlushBefore(true, 4) === true &&
        pairCh.shouldFlushBefore(true) === true &&
        pairCh.shouldFlushBefore(false, 2) === false
      pairCh.push({ type: 3, timestamp: 20, data: {} })
      const pairTwoEventsOk = pairCh.shouldFlushBefore(true, 2) === true
      pairCh.rotateSession(sess2, win2)
      const rotateClearsBufferOk = pairCh.bufferedCount === 0 && pairCh.estimatedRawBytes === 0
      pairCh.push({ type: 3, timestamp: 30, data: {} })
      const pairIncOnlyOk = pairCh.shouldFlushBefore(true, 2) === true

      const ch = new WebReplayChunker({ sessionId: sess1, windowId: win1, sdkVer: 'custom-1' })
      const emptyAsyncDrain = await ch.drainAsync({ ...DRAIN_META, isFinal: false })
      const prePushOk =
        defPushFalse &&
        exactCountBoundaryOk &&
        exactBytesBoundaryOk &&
        pairEmptyOk &&
        pairMetaOnlyOk &&
        pairTwoEventsOk &&
        rotateClearsBufferOk &&
        pairIncOnlyOk &&
        ch.sessionId === sess1 &&
        ch.windowId === win1 &&
        ch.chunkSeq === 0 &&
        ch.bufferedCount === 0 &&
        ch.estimatedRawBytes === 0 &&
        !ch.shouldFlushBefore(true) &&
        !ch.shouldFlushBefore(false) &&
        emptyAsyncDrain.length === 0
      ch.push(twoEvs[0]!)
      const syncSdkVerChunks = ch.drainSync({ ...DRAIN_META, isFinal: false })
      const syncSdkVerOk =
        syncSdkVerChunks.length === 1 && decodeChunk(syncSdkVerChunks[0]!.bytes).header.sdk_ver === 'custom-1'

      ch.push(twoEvs[0]!)
      const postPushOk =
        syncSdkVerOk &&
        ch.bufferedCount === 1 &&
        ch.estimatedRawBytes === JSON.stringify(twoEvs[0]!).length + 1 &&
        ch.shouldFlushBefore(true) &&
        !ch.shouldFlushBefore(false)

      // 2 overlapping drainAsync calls + rotateSession (win1 -> win2) + drainSync on new window:
      // verifies old session preserves contiguous seq (1, 2), new session starts at seq=0 & does not cancel old drains!
      let relMid1!: () => void
      const midGate1 = new Promise<void>((r) => {
        relMid1 = r
      })
      const midDrain1 = ch.drainAsync(
        { ...DRAIN_META, isFinal: false },
        {
          asyncGzipCompressor: async (raw) => {
            await midGate1
            return gzipSync(raw)
          },
        },
      )
      ch.push(twoEvs[1]!)
      const midDrain2 = ch.drainAsync({ ...DRAIN_META, isFinal: true }, { compressionStreamCtor: null })
      ch.push(evTiny)
      await Promise.resolve()
      await Promise.resolve()
      ch.rotateSession(sess1, win2)
      const rotateClearedPendingBuf = ch.bufferedCount === 0 && ch.estimatedRawBytes === 0
      ch.push(evTiny)
      const newWinSyncChunks = ch.drainSync({ ...DRAIN_META, isFinal: false })
      relMid1()
      const [midChunks1, midChunks2] = await Promise.all([midDrain1, midDrain2])
      const rotateRaceOk =
        rotateClearedPendingBuf &&
        newWinSyncChunks.length === 1 &&
        newWinSyncChunks[0]!.chunkSeq === 0 &&
        newWinSyncChunks[0]!.windowId === win2 &&
        midChunks1.length === 1 &&
        midChunks1[0]!.chunkSeq === 1 &&
        midChunks1[0]!.windowId === win1 &&
        decodeChunk(midChunks1[0]!.bytes).header.sdk_ver === 'custom-1' &&
        midChunks2.length === 1 &&
        midChunks2[0]!.chunkSeq === 2 &&
        midChunks2[0]!.windowId === win1 &&
        midChunks2[0]!.isFinal === true &&
        ch.sessionId === sess1 &&
        ch.windowId === win2 &&
        ch.chunkSeq === 1

      // Concurrent drainAsync (#1 in-flight, #2 queued) cancelled & prepended in FIFO order by drainSync + double-drainSync guard + post-settle cleanup
      const raceCh = new WebReplayChunker({ sessionId: sess1, windowId: win1 })
      let relRace1!: () => void
      const raceGate1 = new Promise<void>((r) => {
        relRace1 = r
      })
      let race2CompCalls = 0
      raceCh.push({ type: 2, timestamp: 1_000, data: { order: 1 } })
      const raceP1 = raceCh.drainAsync(
        { ...DRAIN_META, isFinal: false },
        {
          asyncGzipCompressor: async (raw) => {
            await raceGate1
            return gzipSync(raw)
          },
        },
      )
      raceCh.push({ type: 3, timestamp: 2_000, data: { order: 2 } })
      const raceP2 = raceCh.drainAsync(
        { ...DRAIN_META, isFinal: false },
        {
          asyncGzipCompressor: async (raw) => {
            race2CompCalls++
            return gzipSync(raw)
          },
        },
      )
      raceCh.push({ type: 3, timestamp: 3_000, data: { order: 3 } })
      await Promise.resolve()
      await Promise.resolve()
      const preemptChunks = raceCh.drainSync({ ...DRAIN_META, isFinal: true })
      const secondSyncBeforeSettle = raceCh.drainSync({ ...DRAIN_META, isFinal: true })
      // Empty drainAsync while raceP1 is STILL suspended MUST resolve immediately without waiting behind #asyncChain (kills events.length === 0 -> false!)
      let emptyWhileBusySettled = false
      void raceCh.drainAsync({ ...DRAIN_META, isFinal: false }, { compressionStreamCtor: null }).then((arr) => {
        if (arr.length === 0) emptyWhileBusySettled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      const emptyWhileBusyImmediate = emptyWhileBusySettled
      relRace1()
      const [cancelledRes1, cancelledRes2] = await Promise.all([raceP1, raceP2])
      const postSettleSyncEmpty = raceCh.drainSync({ ...DRAIN_META, isFinal: true })
      const preemptDec = preemptChunks.length === 1 ? decodeChunk(preemptChunks[0]!.bytes) : null
      const preemptOrders =
        preemptDec && preemptDec.payload.kind === 'web_rrweb_ndjson'
          ? preemptDec.payload.data.map((l) => (JSON.parse(l) as { data: { order: number } }).data.order)
          : []
      // Also verify normal settled drainAsync cleans up #pendingDrains & failing drainAsync releases #asyncChain
      raceCh.push({ type: 3, timestamp: 4_000, data: { order: 4 } })
      const settledNormal = await raceCh.drainAsync({ ...DRAIN_META, isFinal: false }, { compressionStreamCtor: null })
      const afterSettledSyncEmpty = raceCh.drainSync({ ...DRAIN_META, isFinal: false })
      const errCh = new WebReplayChunker({ sessionId: 'bad-uuid', windowId: win1 })
      errCh.push(evTiny)
      let errDrainThrew = false
      try {
        await errCh.drainAsync({ ...DRAIN_META, isFinal: false }, { compressionStreamCtor: null })
      } catch {
        errDrainThrew = true
      }
      errCh.rotateSession(sess1, win1)
      errCh.push(evTiny)
      const afterErrChunks = await errCh.drainAsync({ ...DRAIN_META, isFinal: false }, { compressionStreamCtor: null })
      const concurrentCancelOk =
        emptyWhileBusyImmediate &&
        preemptChunks.length === 1 &&
        preemptChunks[0]!.chunkSeq === 0 &&
        preemptChunks[0]!.isFinal === true &&
        preemptOrders.join(',') === '1,2,3' &&
        secondSyncBeforeSettle.length === 0 &&
        cancelledRes1.length === 0 &&
        cancelledRes2.length === 0 &&
        race2CompCalls === 0 &&
        raceCh.chunkSeq === 2 &&
        postSettleSyncEmpty.length === 0 &&
        settledNormal.length === 1 &&
        settledNormal[0]!.chunkSeq === 1 &&
        afterSettledSyncEmpty.length === 0 &&
        errDrainThrew &&
        afterErrChunks.length === 1 &&
        afterErrChunks[0]!.chunkSeq === 0

      // W9-CHAL1-01: initialChunkSeq constructor & rotateSession 3rd-arg + clampU32 hostile boundaries
      const initCh = new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: 7 })
      const initStartSeq = initCh.chunkSeq
      initCh.push(evTiny)
      const initSyncOut = initCh.drainSync({ ...DRAIN_META, isFinal: false })
      initCh.push(evTiny)
      const initAsyncOut = await initCh.drainAsync({ ...DRAIN_META, isFinal: true }, { compressionStreamCtor: null })
      const initEndSeq = initCh.chunkSeq
      const hostileInitOk =
        new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: -5 }).chunkSeq === 0 &&
        new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: Number.NaN }).chunkSeq === 0 &&
        new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: Number.POSITIVE_INFINITY }).chunkSeq ===
          0 &&
        new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: 3.9 }).chunkSeq === 3 &&
        new WebReplayChunker({ sessionId: sess1, windowId: win1, initialChunkSeq: 5_000_000_000 }).chunkSeq ===
          0xffff_ffff
      initCh.rotateSession(sess2, win2, 11)
      const rotInitSeq = initCh.chunkSeq
      initCh.push(evTiny)
      const rotSyncOut = initCh.drainSync({ ...DRAIN_META, isFinal: false })
      const rotAfterSeq = initCh.chunkSeq
      initCh.rotateSession(sess2, win2, -3)
      const rotNegSeq = initCh.chunkSeq
      initCh.rotateSession(sess2, win2, 4.7)
      const rotFracSeq = initCh.chunkSeq
      initCh.rotateSession(sess2, win2, Number.NaN)
      const rotNanSeq = initCh.chunkSeq
      initCh.rotateSession(sess2, win2, 5_000_000_000)
      const rotBigSeq = initCh.chunkSeq
      initCh.rotateSession(sess2, win2)
      const rotDefaultSeq = initCh.chunkSeq
      const initialSeqOk =
        initStartSeq === 7 &&
        initSyncOut.length === 1 &&
        initSyncOut[0]!.chunkSeq === 7 &&
        decodeChunk(initSyncOut[0]!.bytes).header.chunk_seq === 7 &&
        initAsyncOut.length === 1 &&
        initAsyncOut[0]!.chunkSeq === 8 &&
        decodeChunk(initAsyncOut[0]!.bytes).header.chunk_seq === 8 &&
        initEndSeq === 9 &&
        hostileInitOk &&
        rotInitSeq === 11 &&
        rotSyncOut.length === 1 &&
        rotSyncOut[0]!.chunkSeq === 11 &&
        decodeChunk(rotSyncOut[0]!.bytes).header.chunk_seq === 11 &&
        rotAfterSeq === 12 &&
        rotNegSeq === 0 &&
        rotFracSeq === 4 &&
        rotNanSeq === 0 &&
        rotBigSeq === 0xffff_ffff &&
        rotDefaultSeq === 0

      const edgesMap = {
        clampOk,
        hdrEdgesOk,
        orientationsOk,
        envBoundsOk,
        asyncPathsOk,
        syncSplitOk,
        asyncSplitOk,
        prePushOk,
        postPushOk,
        rotateRaceOk,
        concurrentCancelOk,
        initialSeqOk,
        currentWindowValid: currentWindow.length > 0 && currentSession.length > 0,
      }
      const failedEdges = Object.entries(edgesMap)
        .filter(([, ok]) => !ok)
        .map(([k]) => k)

      observe('result', {
        totalEvents: decodedIdx.length,
        allDecodeClean,
        seqContiguousPerSession,
        flagsExact,
        timestampsExact,
        edgesOk: failedEdges.length === 0 ? true : failedEdges,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'RTRP chunker encoding & round-trip', crash, undefined) ?? pass
    return differs('result', 'RTRP chunker encoding & round-trip', getObs(trace, 'result'), expected) ?? pass
  },
  calibrations: [
    {
      name: 'rejects non-contiguous chunk sequence',
      law: 'RTRP chunker encoding & round-trip',
      history: { constructed: 'async-drain-with-full-snapshot-and-session-rotation' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), seqContiguousPerSession: false } }
            : o,
        ),
    },
  ],
})
