import {
  crc32,
  encodeChunk,
  MAX_COMPRESSED_LEN,
  MAX_SDK_VER_LEN,
  MAX_UNCOMPRESSED_LEN,
  RTRP_CRC32_LEN,
  RTRP_MAGIC,
  RTRP_MIN_HEADER_LEN,
  RTRP_VERSION,
  RtrpError,
  uuidToBytes,
  ZERO_UUID,
  type Orientation,
  type RtrpChunkHeader,
} from '@ratata/replay-protocol'
import { sanitizeLoneSurrogates, type RrwebEventLike } from './masking.js'

export const WEB_REPLAY_SDK_VER = 'web-0.1.0'
export const DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES = 262_144
export const DEFAULT_MAX_EVENTS_PER_CHUNK = 200

const UTF8_ENCODER = new TextEncoder()

const ORIENTATIONS: readonly Orientation[] = [
  'portrait',
  'landscape_left',
  'portrait_upside_down',
  'landscape_right',
]

export interface WebChunkMeta {
  readonly sessionId: string
  readonly windowId: string
  readonly chunkSeq: number
  readonly isFinal: boolean
  readonly viewportW: number
  readonly viewportH: number
  readonly densityX100: number
  readonly orientation: Orientation
  readonly sdkVer?: string
}

export interface EncodedWebChunk {
  readonly bytes: Uint8Array
  readonly sessionId: string
  readonly windowId: string
  readonly chunkSeq: number
  readonly isFinal: boolean
  readonly hasFullSnapshot: boolean
  readonly eventCount: number
  readonly usedCompressionStream: boolean
}

export type CompressionStreamCtor = new (format: 'gzip') => {
  readonly writable: WritableStream<Uint8Array>
  readonly readable: ReadableStream<Uint8Array>
}

export interface AsyncEncodeOptions {
  readonly asyncGzipCompressor?: (raw: Uint8Array) => Promise<Uint8Array>
  readonly compressionStreamCtor?: CompressionStreamCtor | null
}

export function clampU16(n: number): number {
  return Number.isFinite(n) ? Math.min(65_535, Math.max(0, Math.round(n))) : 0
}

export function clampU32(n: number): number {
  return Number.isFinite(n) ? Math.min(0xffff_ffff, Math.max(0, Math.floor(n))) : 0
}

function truncateUtf8(str: string, maxBytes: number): string {
  let bytes = 0
  let out = ''
  for (const ch of str) {
    const cp = ch.codePointAt(0)!
    const len = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + len > maxBytes) break
    bytes += len
    out += ch
  }
  return out
}

export function buildWebRtrpHeader(
  meta: WebChunkMeta,
  events: ReadonlyArray<RrwebEventLike>,
): RtrpChunkHeader {
  let minTs = Number.POSITIVE_INFINITY
  let maxTs = 0
  let hasFullSnapshot = false

  for (const ev of events) {
    if (ev.type === 2) hasFullSnapshot = true
    const ts = Number.isFinite(ev.timestamp) ? Math.max(0, Math.floor(ev.timestamp)) : 0
    minTs = Math.min(minTs, ts)
    maxTs = Math.max(maxTs, ts)
  }

  const baseTs = Number.isFinite(minTs) ? minTs : 0
  const endTs = Math.max(baseTs, maxTs)
  const rawSdkVer = sanitizeLoneSurrogates(meta.sdkVer ?? WEB_REPLAY_SDK_VER)
  const sdkVer = truncateUtf8(rawSdkVer, MAX_SDK_VER_LEN)

  return {
    compression: 'gzip',
    capture_mode: 'web_rrweb_ndjson',
    has_crc32: true,
    is_final: meta.isFinal,
    has_full_snapshot: hasFullSnapshot,
    session_id: meta.sessionId,
    window_id: meta.windowId || ZERO_UUID,
    chunk_seq: clampU32(meta.chunkSeq),
    base_ts_ms: baseTs,
    end_ts_ms: endTs,
    platform: 'web',
    viewport_w: clampU16(meta.viewportW),
    viewport_h: clampU16(meta.viewportH),
    density_x100: Math.max(1, clampU16(meta.densityX100)),
    orientation: meta.orientation,
    sdk_ver: sdkVer,
    extensions: new Uint8Array(0),
  }
}

export function serializeEventsToNdjsonLines(events: ReadonlyArray<RrwebEventLike>): string[] {
  return events.map((ev) => sanitizeLoneSurrogates(JSON.stringify(ev)))
}

export function encodeRtrpEnvelopeWithGzip(
  header: RtrpChunkHeader,
  uncompressedLen: number,
  compressed: Uint8Array,
): Uint8Array {
  if (uncompressedLen > MAX_UNCOMPRESSED_LEN) {
    throw new RtrpError('uncompressed_too_large', 'uncompressed payload exceeds hard cap')
  }
  if (compressed.byteLength > MAX_COMPRESSED_LEN) {
    throw new RtrpError('compressed_too_large', 'compressed payload exceeds hard cap')
  }

  const sdkVerBytes = UTF8_ENCODER.encode(header.sdk_ver)
  if (sdkVerBytes.byteLength > MAX_SDK_VER_LEN) {
    throw new RtrpError('sdk_version_too_long', 'sdk_ver exceeds MAX_SDK_VER_LEN')
  }

  const headerLen = RTRP_MIN_HEADER_LEN + sdkVerBytes.byteLength
  const flags =
    3 |
    (2 << 2) |
    0x10 |
    (header.is_final ? 0x20 : 0) |
    (header.has_full_snapshot ? 0x40 : 0)

  const payloadOffset = 8 + headerLen
  const bodyLen = payloadOffset + compressed.byteLength
  const frame = new Uint8Array(bodyLen + RTRP_CRC32_LEN)
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)

  frame.set(RTRP_MAGIC, 0)
  frame[4] = RTRP_VERSION
  frame[5] = flags
  view.setUint16(6, headerLen, true)
  frame.set(uuidToBytes(header.session_id), 8)
  frame.set(uuidToBytes(header.window_id), 24)
  view.setUint32(40, header.chunk_seq, true)
  view.setBigUint64(44, BigInt(header.base_ts_ms), true)
  view.setBigUint64(52, BigInt(header.end_ts_ms), true)
  frame[60] = 3
  view.setUint16(61, header.viewport_w, true)
  view.setUint16(63, header.viewport_h, true)
  view.setUint16(65, header.density_x100, true)
  frame[67] = ORIENTATIONS.indexOf(header.orientation)
  frame[68] = sdkVerBytes.byteLength
  frame.set(sdkVerBytes, 69)
  const lensOffset = 69 + sdkVerBytes.byteLength
  view.setUint32(lensOffset, uncompressedLen, true)
  view.setUint32(lensOffset + 4, compressed.byteLength, true)
  frame.set(compressed, payloadOffset)

  const checksum = crc32(frame, 0, bodyLen)
  view.setUint32(bodyLen, checksum, true)
  return frame
}

export async function compressWithCompressionStream(
  raw: Uint8Array,
  ctor: CompressionStreamCtor,
): Promise<Uint8Array> {
  const cs = new ctor('gzip')
  const writer = cs.writable.getWriter()
  const reader = cs.readable.getReader()

  const readAll = async (): Promise<Uint8Array> => {
    const parts: Uint8Array[] = []
    let total = 0
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      parts.push(next.value)
      total += next.value.byteLength
    }
    const merged = new Uint8Array(total)
    let off = 0
    for (const part of parts) {
      merged.set(part, off)
      off += part.byteLength
    }
    return merged
  }

  const writeAll = async (): Promise<void> => {
    await writer.write(raw)
    await writer.close()
  }

  const [, compressed] = await Promise.all([writeAll(), readAll()])
  return compressed
}

export function encodeWebChunkSync(
  meta: WebChunkMeta,
  events: ReadonlyArray<RrwebEventLike>,
): Uint8Array {
  const header = buildWebRtrpHeader(meta, events)
  const lines = serializeEventsToNdjsonLines(events)
  return encodeChunk({ header, payload: { kind: 'web_rrweb_ndjson', data: lines } })
}

function resolveCompressionStreamCtor(
  options?: AsyncEncodeOptions,
): CompressionStreamCtor | undefined {
  if (options?.compressionStreamCtor === null) return undefined
  if (options?.compressionStreamCtor) return options.compressionStreamCtor
  const g = globalThis as { readonly CompressionStream?: CompressionStreamCtor }
  return typeof g.CompressionStream === 'function' ? g.CompressionStream : undefined
}

export async function encodeWebChunkAsync(
  meta: WebChunkMeta,
  events: ReadonlyArray<RrwebEventLike>,
  options?: AsyncEncodeOptions,
): Promise<{ readonly bytes: Uint8Array; readonly usedCompressionStream: boolean }> {
  const header = buildWebRtrpHeader(meta, events)
  const lines = serializeEventsToNdjsonLines(events)
  const rawPayload = UTF8_ENCODER.encode(lines.map((l) => `${l}\n`).join(''))

  const custom = options?.asyncGzipCompressor
  const csCtor = custom ? undefined : resolveCompressionStreamCtor(options)
  const compressed = custom
    ? await custom(rawPayload).catch(() => undefined)
    : csCtor
      ? await compressWithCompressionStream(rawPayload, csCtor).catch(() => undefined)
      : undefined

  if (compressed) {
    return {
      bytes: encodeRtrpEnvelopeWithGzip(header, rawPayload.byteLength, compressed),
      usedCompressionStream: true,
    }
  }

  const bytes = encodeChunk({ header, payload: { kind: 'web_rrweb_ndjson', data: lines } })
  return { bytes, usedCompressionStream: false }
}

function isOversizedError(err: unknown): boolean {
  return (
    err instanceof RtrpError &&
    (err.code === 'uncompressed_too_large' || err.code === 'compressed_too_large')
  )
}

function patchChunkFinalFlag(chunk: EncodedWebChunk): EncodedWebChunk {
  const bytes = new Uint8Array(chunk.bytes)
  bytes[5] = bytes[5]! | 0x20
  const bodyLen = bytes.byteLength - RTRP_CRC32_LEN
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  view.setUint32(bodyLen, crc32(bytes, 0, bodyLen), true)
  return { ...chunk, bytes, isFinal: true }
}

export function encodeEventsWithSplittingSync(
  metaBase: WebChunkMeta,
  events: ReadonlyArray<RrwebEventLike>,
  maxWireBytes: number = Number.POSITIVE_INFINITY,
  onDropEvent?: (event: RrwebEventLike, reason: string) => void,
): EncodedWebChunk[] {
  const out: EncodedWebChunk[] = []
  let seq = metaBase.chunkSeq

  const visit = (slice: ReadonlyArray<RrwebEventLike>, isTail: boolean): void => {
    if (slice.length === 0) return
    const meta: WebChunkMeta = { ...metaBase, chunkSeq: seq, isFinal: metaBase.isFinal && isTail }
    try {
      const bytes = encodeWebChunkSync(meta, slice)
      if (bytes.byteLength <= maxWireBytes) {
        out.push({
          bytes,
          sessionId: meta.sessionId,
          windowId: meta.windowId,
          chunkSeq: seq,
          isFinal: meta.isFinal,
          hasFullSnapshot: slice.some((e) => e.type === 2),
          eventCount: slice.length,
          usedCompressionStream: false,
        })
        seq += 1
        return
      }
    } catch (err) {
      if (!isOversizedError(err)) throw err
    }

    if (slice.length === 1) {
      onDropEvent?.(slice[0]!, 'single_replay_event_too_large')
      if (metaBase.isFinal && isTail && out.length > 0) {
        out[out.length - 1] = patchChunkFinalFlag(out[out.length - 1]!)
      }
      return
    }
    const mid = Math.floor(slice.length / 2)
    visit(slice.slice(0, mid), false)
    visit(slice.slice(mid), isTail)
  }

  visit(events, true)
  return out
}

export async function encodeEventsWithSplittingAsync(
  metaBase: WebChunkMeta,
  events: ReadonlyArray<RrwebEventLike>,
  options?: AsyncEncodeOptions,
  onDropEvent?: (event: RrwebEventLike, reason: string) => void,
): Promise<EncodedWebChunk[]> {
  const out: EncodedWebChunk[] = []
  let seq = metaBase.chunkSeq

  const visit = async (slice: ReadonlyArray<RrwebEventLike>, isTail: boolean): Promise<void> => {
    if (slice.length === 0) return
    const meta: WebChunkMeta = { ...metaBase, chunkSeq: seq, isFinal: metaBase.isFinal && isTail }
    try {
      const encoded = await encodeWebChunkAsync(meta, slice, options)
      out.push({
        bytes: encoded.bytes,
        sessionId: meta.sessionId,
        windowId: meta.windowId,
        chunkSeq: seq,
        isFinal: meta.isFinal,
        hasFullSnapshot: slice.some((e) => e.type === 2),
        eventCount: slice.length,
        usedCompressionStream: encoded.usedCompressionStream,
      })
      seq += 1
      return
    } catch (err) {
      if (!isOversizedError(err)) throw err
    }

    if (slice.length === 1) {
      onDropEvent?.(slice[0]!, 'single_replay_event_too_large')
      if (metaBase.isFinal && isTail && out.length > 0) {
        out[out.length - 1] = patchChunkFinalFlag(out[out.length - 1]!)
      }
      return
    }
    const mid = Math.floor(slice.length / 2)
    await visit(slice.slice(0, mid), false)
    await visit(slice.slice(mid), isTail)
  }

  await visit(events, true)
  return out
}

export interface WebReplayChunkerOptions {
  readonly sessionId: string
  readonly windowId: string
  readonly initialChunkSeq?: number
  readonly maxChunkUncompressedBytes?: number
  readonly maxEventsPerChunk?: number
  readonly sdkVer?: string
}

export interface DrainChunkMeta {
  readonly isFinal: boolean
  readonly viewportW: number
  readonly viewportH: number
  readonly densityX100: number
  readonly orientation: Orientation
}

interface SeqState {
  seq: number
}

interface PendingAsyncDrain {
  readonly seqState: SeqState
  readonly events: ReadonlyArray<RrwebEventLike>
  cancelled?: boolean
}

export class WebReplayChunker {
  #sessionId: string
  #windowId: string
  #seqState: SeqState
  #maxBytes: number
  #maxEvents: number
  #sdkVer: string
  #buffer: RrwebEventLike[] = []
  #estimatedBytes = 0
  #pendingDrains = new Set<PendingAsyncDrain>()
  #asyncChain?: Promise<void>

  constructor(options: WebReplayChunkerOptions) {
    this.#sessionId = options.sessionId
    this.#windowId = options.windowId
    this.#seqState = { seq: clampU32(options.initialChunkSeq ?? 0) }
    this.#maxBytes = options.maxChunkUncompressedBytes ?? DEFAULT_MAX_CHUNK_UNCOMPRESSED_BYTES
    this.#maxEvents = options.maxEventsPerChunk ?? DEFAULT_MAX_EVENTS_PER_CHUNK
    this.#sdkVer = options.sdkVer ?? WEB_REPLAY_SDK_VER
  }

  get sessionId(): string {
    return this.#sessionId
  }

  get windowId(): string {
    return this.#windowId
  }

  get chunkSeq(): number {
    return this.#seqState.seq
  }

  get bufferedCount(): number {
    return this.#buffer.length
  }

  get estimatedRawBytes(): number {
    return this.#estimatedBytes
  }

  shouldFlushBefore(isCheckout: boolean, nextEventType?: number): boolean {
    if (!isCheckout || this.#buffer.length === 0) return false
    if (nextEventType === 2 && this.#buffer.length === 1 && this.#buffer[0]!.type === 4) {
      return false
    }
    return true
  }

  push(event: RrwebEventLike): boolean {
    this.#buffer.push(event)
    this.#estimatedBytes += JSON.stringify(event).length + 1
    return this.#buffer.length >= this.#maxEvents || this.#estimatedBytes >= this.#maxBytes
  }

  drainSync(
    meta: DrainChunkMeta,
    maxWireBytes: number = Number.POSITIVE_INFINITY,
    onDropEvent?: (event: RrwebEventLike, reason: string) => void,
  ): EncodedWebChunk[] {
    const seqState = this.#seqState
    const merged: RrwebEventLike[] = []
    for (const p of this.#pendingDrains) {
      if (!p.cancelled && p.seqState === seqState) {
        p.cancelled = true
        for (const ev of p.events) merged.push(ev)
      }
    }
    for (const ev of this.#buffer) merged.push(ev)
    this.#buffer = []
    this.#estimatedBytes = 0
    const chunks = encodeEventsWithSplittingSync(
      {
        sessionId: this.#sessionId,
        windowId: this.#windowId,
        chunkSeq: seqState.seq,
        sdkVer: this.#sdkVer,
        ...meta,
      },
      merged,
      maxWireBytes,
      onDropEvent,
    )
    seqState.seq += chunks.length
    return chunks
  }

  async drainAsync(
    meta: DrainChunkMeta,
    options?: AsyncEncodeOptions,
    onDropEvent?: (event: RrwebEventLike, reason: string) => void,
  ): Promise<EncodedWebChunk[]> {
    const events = this.#buffer
    this.#buffer = []
    this.#estimatedBytes = 0
    if (events.length === 0) return []

    const sessionId = this.#sessionId
    const windowId = this.#windowId
    const seqState = this.#seqState
    const pending: PendingAsyncDrain = { seqState, events }
    this.#pendingDrains.add(pending)

    const prev = this.#asyncChain
    let release!: () => void
    this.#asyncChain = new Promise<void>((r) => {
      release = r
    })

    try {
      await prev
      if (pending.cancelled) return []
      const startSeq = seqState.seq
      const chunks = await encodeEventsWithSplittingAsync(
        {
          sessionId,
          windowId,
          chunkSeq: startSeq,
          sdkVer: this.#sdkVer,
          ...meta,
        },
        events,
        options,
        onDropEvent,
      )
      if (pending.cancelled) return []
      seqState.seq = startSeq + chunks.length
      return chunks
    } finally {
      this.#pendingDrains.delete(pending)
      release()
    }
  }

  rotateSession(sessionId: string, windowId: string, initialChunkSeq = 0): void {
    this.#sessionId = sessionId
    this.#windowId = windowId
    this.#seqState = { seq: clampU32(initialChunkSeq) }
    this.#buffer = []
    this.#estimatedBytes = 0
  }
}
