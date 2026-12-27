import { isExpoGoEnvironment, resolveReactNativeEnv, safeReadProp } from './runtime.js'
import type {
  NativeReplayBackend,
  NativeReplayErrorEvent,
  NativeReplaySpec,
  NativeReplayStatusSnapshot,
  NativeSpooledChunk,
  ReactNativeRuntimeEnv,
  UnsubscribeLike,
} from './types.js'
import { RATATA_REPLAY_MODULE_NAME } from './specs/NativeRatataReplay.js'

export const RTRP_MIN_HEADER_LEN = 69
export const RTRP_MAX_SDK_VER_LEN = 32
export const RTRP_MAX_UNCOMPRESSED_LEN = 2_097_152
export const RTRP_MAX_COMPRESSED_LEN = 524_288

const HEX_CHARS = '0123456789abcdef'

function decodeUtf8Strict(bytes: Uint8Array, start: number, end: number): string | null {
  let out = ''
  let i = start
  while (i < end) {
    const b0 = bytes[i++]!
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i >= end) return null
      const b1 = bytes[i++]!
      if ((b1 & 0xc0) !== 0x80) return null
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f))
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 1 >= end) return null
      const b1 = bytes[i++]!
      const b2 = bytes[i++]!
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return null
      out += String.fromCharCode(cp)
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 2 >= end) return null
      const b1 = bytes[i++]!
      const b2 = bytes[i++]!
      const b3 = bytes[i++]!
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)
      if (cp < 0x10000 || cp > 0x10ffff) return null
      out += String.fromCodePoint(cp)
    } else {
      return null
    }
  }
  return out
}

const PLATFORMS = ['android', 'ios', 'web', 'rn_android', 'rn_ios'] as const
const COMPRESSIONS = ['none', 'zstd', 'deflate_raw', 'gzip'] as const
const CAPTURE_MODES = ['mobile_wireframe', 'mobile_wireframe_tiles', 'web_rrweb_ndjson'] as const
const ORIENTATIONS = [
  'portrait',
  'landscape_left',
  'portrait_upside_down',
  'landscape_right',
] as const

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i !== 256; i++) {
    let c = i
    for (let k = 0; k !== 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

const B64_LOOKUP = (() => {
  const table = new Int8Array(128)
  table.fill(-1)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  for (let i = 0; i !== 64; i++) {
    table[chars.charCodeAt(i)] = i
  }
  return table
})()

export interface NativeReplayDiscoveryResult {
  readonly available: boolean
  readonly backend: NativeReplayBackend
  readonly module?: NativeReplaySpec
  readonly reason?: string
}

export interface RtrpQuickHeader {
  readonly sessionId: string
  readonly windowId: string
  readonly chunkSeq: number
  readonly baseTsMs: number
  readonly endTsMs: number
  readonly platform: (typeof PLATFORMS)[number]
  readonly captureMode: (typeof CAPTURE_MODES)[number]
  readonly compression: (typeof COMPRESSIONS)[number]
  readonly hasCrc32: boolean
  readonly isFinal: boolean
  readonly hasFullSnapshot: boolean
  readonly viewportW: number
  readonly viewportH: number
  readonly densityX100: number
  readonly orientation: (typeof ORIENTATIONS)[number]
  readonly sdkVersion: string
  readonly uncompressedLen: number
  readonly compressedLen: number
  readonly totalByteLength: number
}

export type RtrpQuickValidationResult =
  | { readonly ok: true; readonly header: RtrpQuickHeader }
  | { readonly ok: false; readonly error: string }

export interface NativeReplayEventHandlers {
  readonly onChunk?: (chunk: NativeSpooledChunk) => void
  readonly onStatusChange?: (status: NativeReplayStatusSnapshot) => void
  readonly onError?: (error: NativeReplayErrorEvent) => void
}

function isNativeReplaySpecLike(candidate: unknown): candidate is NativeReplaySpec {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as Record<string, unknown>)['isAvailable'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['getStatus'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['startCapture'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['stopCapture'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['flushChunks'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['drainSpool'] === 'function' &&
    typeof (candidate as Record<string, unknown>)['ackSpoolChunk'] === 'function'
  )
}

function tryCandidate(candidate: unknown): NativeReplaySpec | undefined {
  try {
    if (!isNativeReplaySpecLike(candidate)) return undefined
    const avail: unknown = candidate.isAvailable()
    if (avail === true) return candidate
    void Promise.resolve(avail).catch(() => {})
    return undefined
  } catch {
    return undefined
  }
}

export function discoverNativeReplayModule(
  env?: ReactNativeRuntimeEnv,
  explicitBridge?: NativeReplaySpec,
): NativeReplayDiscoveryResult {
  const resolved = resolveReactNativeEnv(env)
  const turboGetter = resolved.TurboModuleRegistry ?? resolved.reactNative?.TurboModuleRegistry
  const legacyModules = resolved.NativeModules ?? resolved.reactNative?.NativeModules

  let turboCandidate: unknown
  try {
    turboCandidate =
      turboGetter?.get(RATATA_REPLAY_MODULE_NAME) ??
      resolved.__turboModuleProxy?.(RATATA_REPLAY_MODULE_NAME)
  } catch {
    turboCandidate = undefined
  }

  const expoCandidate =
    safeReadProp(resolved.expoModules, RATATA_REPLAY_MODULE_NAME) ??
    safeReadProp(safeReadProp(resolved.expo, 'modules'), RATATA_REPLAY_MODULE_NAME)

  const candidates: ReadonlyArray<readonly [NativeReplayBackend, unknown]> = [
    ['explicit', explicitBridge ?? resolved.nativeReplayBridge],
    ['expo_module', expoCandidate],
    ['turbo_module', turboCandidate],
    ['legacy_native_module', safeReadProp(legacyModules, RATATA_REPLAY_MODULE_NAME)],
  ]

  for (const [backend, raw] of candidates) {
    const valid = tryCandidate(raw)
    if (valid) return { available: true, backend, module: valid }
  }

  return {
    available: false,
    backend: 'none',
    reason: isExpoGoEnvironment(resolved) ? 'expo_go_unavailable' : 'native_module_unavailable',
  }
}

export function computeCrc32(data: Uint8Array, start = 0, end = data.length): number {
  let crc = 0xffffffff
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function b64Val(code: number): number {
  return code < 128 ? B64_LOOKUP[code]! : -1
}

export function decodeBase64ToBytes(input: string): Uint8Array | null {
  const len = input.length
  if ((len & 3) !== 0) return null

  const pad =
    len !== 0 && input.charCodeAt(len - 1) === 0x3d
      ? input.charCodeAt(len - 2) === 0x3d
        ? 2
        : 1
      : 0
  const out = new Uint8Array((len >>> 2) * 3 - pad)
  let outPos = 0

  for (let i = 0; i < len; i += 4) {
    const isLast = i + 4 === len
    const v0 = b64Val(input.charCodeAt(i))
    const v1 = b64Val(input.charCodeAt(i + 1))
    if (v0 < 0 || v1 < 0) return null

    if (isLast && pad === 2) {
      if ((v1 & 0x0f) !== 0) return null
      out[outPos++] = (v0 << 2) | (v1 >>> 4)
      break
    }

    const v2 = b64Val(input.charCodeAt(i + 2))
    if (v2 < 0) return null

    if (isLast && pad === 1) {
      if ((v2 & 0x03) !== 0) return null
      out[outPos++] = (v0 << 2) | (v1 >>> 4)
      out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
      break
    }

    const v3 = b64Val(input.charCodeAt(i + 3))
    if (v3 < 0) return null

    out[outPos++] = (v0 << 2) | (v1 >>> 4)
    out[outPos++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
    out[outPos++] = ((v2 & 0x03) << 6) | v3
  }

  return out
}

export function resolveChunkPayloadBytes(chunk: NativeSpooledChunk): Uint8Array | null {
  let bytes: Uint8Array | null = null
  if (chunk.payloadBytes instanceof Uint8Array) {
    bytes = chunk.payloadBytes
  } else if (typeof chunk.payloadBase64 === 'string') {
    bytes = decodeBase64ToBytes(chunk.payloadBase64)
  }
  if (!bytes || bytes.byteLength !== chunk.byteLength) return null
  return bytes
}

function formatUuidFromSlice(bytes: Uint8Array, offset: number): string {
  let hex = ''
  for (let i = 0; i !== 16; i++) {
    const b = bytes[offset + i]!
    hex += HEX_CHARS[b >>> 4]! + HEX_CHARS[b & 0x0f]!
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function invalidEnvelope(error: string): RtrpQuickValidationResult {
  return { ok: false, error }
}

export function validateRtrpEnvelopeQuick(bytes: Uint8Array): RtrpQuickValidationResult {
  if (bytes.byteLength < 8) return invalidEnvelope('truncated')
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x54 ||
    bytes[2] !== 0x52 ||
    bytes[3] !== 0x50
  ) {
    return invalidEnvelope('invalid_magic')
  }
  if (bytes[4] !== 1) return invalidEnvelope('unsupported_version')

  const flags = bytes[5]!
  if ((flags & 0x80) !== 0) return invalidEnvelope('reserved_flag_bit_set')
  const compressionCode = flags & 0x03
  const captureModeCode = (flags >>> 2) & 0x03
  if (captureModeCode === 3) return invalidEnvelope('invalid_capture_mode')
  const hasCrc32 = (flags & 0x10) !== 0
  const isFinal = (flags & 0x20) !== 0
  const hasFullSnapshot = (flags & 0x40) !== 0

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const headerLen = dv.getUint16(6, true)
  if (headerLen < RTRP_MIN_HEADER_LEN) return invalidEnvelope('header_too_short')
  const payloadStart = 8 + headerLen
  if (payloadStart > bytes.byteLength) return invalidEnvelope('truncated')

  const baseTsBig = dv.getBigUint64(44, true)
  const endTsBig = dv.getBigUint64(52, true)
  if (endTsBig < baseTsBig) return invalidEnvelope('invalid_time_range')

  const platformCode = bytes[60]!
  if (platformCode < 1 || platformCode > 5) return invalidEnvelope('invalid_platform')

  const orientationCode = bytes[67]!
  if (orientationCode > 3) return invalidEnvelope('invalid_orientation')

  const sdkVerLen = bytes[68]!
  if (sdkVerLen > RTRP_MAX_SDK_VER_LEN) return invalidEnvelope('sdk_version_too_long')
  if (headerLen < RTRP_MIN_HEADER_LEN + sdkVerLen) {
    return invalidEnvelope('header_too_short')
  }

  const sdkVersion = decodeUtf8Strict(bytes, 69, 69 + sdkVerLen)
  if (sdkVersion === null) return invalidEnvelope('invalid_utf8')

  const lenOffset = 69 + sdkVerLen
  const uncompressedLen = dv.getUint32(lenOffset, true)
  if (uncompressedLen > RTRP_MAX_UNCOMPRESSED_LEN) {
    return invalidEnvelope('uncompressed_too_large')
  }
  const compressedLen = dv.getUint32(lenOffset + 4, true)
  if (compressedLen > RTRP_MAX_COMPRESSED_LEN) {
    return invalidEnvelope('compressed_too_large')
  }
  if (compressionCode === 0 && compressedLen !== uncompressedLen) {
    return invalidEnvelope('length_mismatch')
  }

  const payloadEnd = payloadStart + compressedLen
  const expectedTotal = payloadEnd + (hasCrc32 ? 4 : 0)
  if (bytes.byteLength < expectedTotal) return invalidEnvelope('truncated')
  if (bytes.byteLength > expectedTotal) return invalidEnvelope('trailing_bytes')

  if (hasCrc32) {
    const expectedCrc = dv.getUint32(payloadEnd, true)
    if (computeCrc32(bytes, 0, payloadEnd) !== expectedCrc) {
      return invalidEnvelope('crc_mismatch')
    }
  }

  return {
    ok: true,
    header: {
      sessionId: formatUuidFromSlice(bytes, 8),
      windowId: formatUuidFromSlice(bytes, 24),
      chunkSeq: dv.getUint32(40, true),
      baseTsMs: Number(baseTsBig),
      endTsMs: Number(endTsBig),
      platform: PLATFORMS[platformCode - 1]!,
      captureMode: CAPTURE_MODES[captureModeCode]!,
      compression: COMPRESSIONS[compressionCode]!,
      hasCrc32,
      isFinal,
      hasFullSnapshot,
      viewportW: dv.getUint16(61, true),
      viewportH: dv.getUint16(63, true),
      densityX100: dv.getUint16(65, true),
      orientation: ORIENTATIONS[orientationCode]!,
      sdkVersion,
      uncompressedLen,
      compressedLen,
      totalByteLength: expectedTotal,
    },
  }
}

export function subscribeNativeReplayEvents(
  module: NativeReplaySpec,
  handlers: NativeReplayEventHandlers,
  env?: ReactNativeRuntimeEnv,
  backend?: NativeReplayBackend,
): () => void {
  const subs: Array<UnsubscribeLike> = []
  const resolved = resolveReactNativeEnv(env)
  const EmitterCtor = resolved.NativeEventEmitter ?? resolved.reactNative?.NativeEventEmitter
  let directCount = 0
  let detached = false

  const detach = (): void => {
    detached = true
    for (const sub of subs) {
      try {
        if (typeof sub === 'function') sub()
        else sub.remove()
      } catch {
        // ignore unsubscribe failure
      }
    }
    subs.length = 0
    if (directCount > 0) {
      const count = directCount
      directCount = 0
      try {
        module.removeListeners(count)
      } catch {
        // ignore native removeListeners failure
      }
    }
  }

  try {
    const useDirect =
      backend === 'expo_module' ||
      typeof (module as Partial<NativeReplaySpec>).removeListeners !== 'function'
    const emitter = !useDirect && EmitterCtor ? new EmitterCtor(module) : undefined
    const bind = (eventName: string, fn: ((payload: unknown) => void) | undefined): void => {
      if (!fn) return
      const wrapped = (payload: unknown): void => {
        if (!detached) fn(payload)
      }
      if (emitter) {
        subs.push(emitter.addListener(eventName, wrapped))
        return
      }
      const sub = module.addListener(eventName, wrapped)
      if (sub && typeof sub.remove === 'function') {
        subs.push(sub)
      } else {
        directCount += 1
      }
    }

    bind('onReplayChunk', handlers.onChunk as ((p: unknown) => void) | undefined)
    bind('onReplayStatusChange', handlers.onStatusChange as ((p: unknown) => void) | undefined)
    bind('onReplayError', handlers.onError as ((p: unknown) => void) | undefined)
  } catch {
    detach()
    return () => {}
  }

  return detach
}
