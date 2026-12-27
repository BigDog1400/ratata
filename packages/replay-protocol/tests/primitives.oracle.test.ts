/*
 * Contract — RTRP v1 Wire Primitives (LEB128/ZigZag Varints, IEEE CRC-32, Bounded Compression)
 *
 * Owns:
 *   - src/varint.ts
 *   - src/crc32.ts
 *   - src/compress.ts
 *
 * Contract at a glance:
 *   encodeUvarint(val, out) / decodeUvarint(buf, off)          // -> exact 64-bit LEB128 identity
 *   crc32(bytes, start, end)                                   // -> IEEE 802.3 0xEDB88320 u32
 *   compressPayload(raw, c) / decompressPayload(cmp, c, len)   // -> exact identity + O(1) zip-bomb cap
 *
 * Laws verified:
 *   1. varint-leb128-zigzag-codec: canonical LEB128/ZigZag roundtrip & overflow/truncation errors.
 *   2. crc32-ieee-802-3: bit-by-bit IEEE 802.3 CRC-32 equivalence across full arrays and slices.
 *   3. compress-roundtrip-and-zip-bomb-guards: 4-codec roundtrip, deterministic gzip header,
 *      XXH64 Zstd checksum, multi-member gzip, and exact error codes on hostile/malformed streams.
 */
import fc from 'fast-check'
import {
  differs,
  oracleProperty,
  pass,
  type Observation,
} from '@tanstack/oracles'
import {
  compressPayload,
  decompressPayload,
  decompressZstdBounded,
  encodeZstdRawFrame,
  gunzipBounded,
  inflateRawBounded,
  inspectZstdSingleFrame,
  xxh64Low32,
} from '../src/compress.js'
import { crc32 } from '../src/crc32.js'
import { RtrpError } from '../src/errors.js'
import {
  decodeSvarint,
  decodeSvarint32,
  decodeUvarint,
  decodeUvarint32,
  encodeSvarint,
  encodeSvarint32,
  encodeUvarint,
  encodeUvarint32,
  MAX_SAFE_U64,
  MIN_SAFE_I64,
  zigzagDecode,
  zigzagEncode,
} from '../src/varint.js'
import type { Compression } from '../src/types.js'
// ---------------------------------------------------------------------------
// Shared plain-data capture helper (never exposes Uint8Array or uncaught throws)
// ---------------------------------------------------------------------------

type CallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errorKind: 'rtrp'; readonly code: string }
  | { readonly ok: false; readonly errorKind: 'unexpected'; readonly name: string; readonly message: string }

function captureCall<T>(fn: () => T): CallResult<T> {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    if (err instanceof RtrpError) {
      return { ok: false, errorKind: 'rtrp', code: err.code }
    }
    return {
      ok: false,
      errorKind: 'unexpected',
      name: err instanceof Error ? err.name : typeof err,
      message: err instanceof Error ? err.message : String(err),
    }
  }
}

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Independent pure reference helpers for models (ZERO runtime imports from src/)
// ---------------------------------------------------------------------------

const REF_U64_MAX = 0xffff_ffff_ffff_ffffn
const REF_I64_MIN = -(1n << 63n)
const REF_I64_MAX = (1n << 63n) - 1n

function refEncodeUvarint(val: bigint): number[] {
  const out: number[] = []
  let v = val
  for (;;) {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v !== 0n) b |= 0x80
    out.push(b)
    if (v === 0n) return out
  }
}

function refDecodeUvarint(bytes: readonly number[], offset: number):
  | { readonly ok: true; readonly value: bigint; readonly bytesRead: number }
  | { readonly ok: false; readonly code: string } {
  let acc = 0n
  for (let i = 0; i < 10; i++) {
    const idx = offset + i
    if (idx >= bytes.length) {
      return { ok: false, code: 'unexpected_eof' }
    }
    const b = bytes[idx]!
    if (i === 9 && b > 1) {
      return { ok: false, code: 'varint_overflow' }
    }
    acc |= BigInt(b & 0x7f) << BigInt(i * 7)
    if ((b & 0x80) === 0) {
      return { ok: true, value: acc, bytesRead: i + 1 }
    }
  }
  return { ok: false, code: 'varint_overflow' }
}

function refZigzagEncode(v: bigint): bigint {
  return v >= 0n ? v << 1n : (-v << 1n) - 1n
}

function refZigzagDecode(u: bigint): bigint {
  return (u & 1n) === 0n ? u >> 1n : -((u >> 1n) + 1n)
}

function refBitByBitCrc32(bytes: readonly number[], start: number, end: number): number {
  let crc = 0xffffffff
  for (let i = start; i < end; i++) {
    crc ^= bytes[i]!
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}


// ===========================================================================
// Property 1: varint-leb128-zigzag-codec (owns src/varint.ts)
// ===========================================================================

type VarintHistory =
  | {
      readonly op: 'u64'
      readonly value: bigint
      readonly prefix: readonly number[]
      readonly suffix: readonly number[]
    }
  | { readonly op: 'u32'; readonly value: number }
  | { readonly op: 'i64'; readonly value: bigint }
  | { readonly op: 'i32'; readonly value: number }
  | {
      readonly op: 'raw_decode'
      readonly kind: 'u64' | 'u32' | 'i64' | 'i32'
      readonly bytes: readonly number[]
      readonly offset: number
    }
  | {
      readonly op: 'oob'
      readonly kind:
        | 'u64_neg'
        | 'u64_hi'
        | 'u32_neg'
        | 'u32_hi'
        | 'u32_float'
        | 'i64_lo'
        | 'i64_hi'
        | 'i32_lo'
        | 'i32_hi'
        | 'i32_float'
        | 'zz_neg'
        | 'zz_hi'
        | 'zze_lo'
        | 'zze_hi'
    }

const arbVarintHistory: fc.Arbitrary<VarintHistory> = fc.oneof(
  fc.record({
    op: fc.constant('u64' as const),
    value: fc.bigInt({ min: 0n, max: REF_U64_MAX }),
    prefix: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 3 }),
    suffix: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 3 }),
  }),
  fc.record({
    op: fc.constant('u32' as const),
    value: fc.integer({ min: 0, max: 0xffff_ffff }),
  }),
  fc.record({
    op: fc.constant('i64' as const),
    value: fc.bigInt({ min: REF_I64_MIN, max: REF_I64_MAX }),
  }),
  fc.record({
    op: fc.constant('i32' as const),
    value: fc.integer({ min: -0x8000_0000, max: 0x7fff_ffff }),
  }),
  fc.record({
    op: fc.constant('raw_decode' as const),
    kind: fc.constantFrom('u64' as const, 'u32' as const, 'i64' as const, 'i32' as const),
    bytes: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 12 }),
    offset: fc.integer({ min: 0, max: 3 }),
  }),
  fc.record({
    op: fc.constant('oob' as const),
    kind: fc.constantFrom(
      'u64_neg' as const,
      'u64_hi' as const,
      'u32_neg' as const,
      'u32_hi' as const,
      'u32_float' as const,
      'i64_lo' as const,
      'i64_hi' as const,
      'i32_lo' as const,
      'i32_hi' as const,
      'i32_float' as const,
      'zz_neg' as const,
      'zz_hi' as const,
      'zze_lo' as const,
      'zze_hi' as const,
    ),
  }),
)

const VARINT_STATES = [
  'u64-zero',
  'u64-127-1byte',
  'u64-128-2byte',
  'u64-max-10byte',
  'u32-max',
  'u32-decode-overflow',
  'i64-min',
  'i64-max',
  'i32-min',
  'i32-max',
  'i32-decode-overflow-hi',
  'i32-decode-overflow-lo',
  'varint-overflow-10th-byte-2',
  'varint-truncated',
  'nonzero-offset',
  'oob-all',
] as const

/*
 * Model: Independent BigInt LEB128/ZigZag codec predicting exact wire bytes, decoded values,
 * byte lengths, and canonical RtrpError codes without importing src/varint.ts.
 */
oracleProperty({
  id: 'varint-leb128-zigzag-codec',
  owns: ['src/varint.ts'],
  law: {
    statement:
      'For every u64/u32/i64/i32 integer within bounds, LEB128 and ZigZag encoding produces canonical minimal bytes and decodes back to the exact value and byte length; every truncated, overflowing (10th byte > 1), or out-of-range input fails with the exact canonical RtrpErrorCode.',
    authority: 'docs/protocol.md §4.2',
    limits: 'Covers 64-bit unsigned/signed and 32-bit unsigned/signed integer wire domains.',
  },
  histories: {
    arbitrary: arbVarintHistory,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    states: [...VARINT_STATES],
    constructed: [
      {
        name: 'u64-zero',
        enters: ['u64-zero'],
        build: (): VarintHistory => ({ op: 'u64', value: 0n, prefix: [], suffix: [] }),
      },
      {
        name: 'u64-127-1byte',
        enters: ['u64-127-1byte'],
        build: (): VarintHistory => ({ op: 'u64', value: 127n, prefix: [], suffix: [] }),
      },
      {
        name: 'u64-128-2byte',
        enters: ['u64-128-2byte'],
        build: (): VarintHistory => ({ op: 'u64', value: 128n, prefix: [], suffix: [] }),
      },
      {
        name: 'u64-max-10byte',
        enters: ['u64-max-10byte'],
        build: (): VarintHistory => ({ op: 'u64', value: REF_U64_MAX, prefix: [], suffix: [] }),
      },
      {
        name: 'u32-max',
        enters: ['u32-max'],
        build: (): VarintHistory => ({ op: 'u32', value: 0xffff_ffff }),
      },
      {
        name: 'u32-decode-overflow',
        enters: ['u32-decode-overflow'],
        build: (): VarintHistory => ({
          op: 'raw_decode',
          kind: 'u32',
          bytes: refEncodeUvarint(0x1_0000_0000n),
          offset: 0,
        }),
      },
      {
        name: 'i64-min',
        enters: ['i64-min'],
        build: (): VarintHistory => ({ op: 'i64', value: REF_I64_MIN }),
      },
      {
        name: 'i64-max',
        enters: ['i64-max'],
        build: (): VarintHistory => ({ op: 'i64', value: REF_I64_MAX }),
      },
      {
        name: 'i32-min',
        enters: ['i32-min'],
        build: (): VarintHistory => ({ op: 'i32', value: -0x8000_0000 }),
      },
      {
        name: 'i32-max',
        enters: ['i32-max'],
        build: (): VarintHistory => ({ op: 'i32', value: 0x7fff_ffff }),
      },
      {
        name: 'i32-decode-overflow-hi',
        enters: ['i32-decode-overflow-hi'],
        build: (): VarintHistory => ({
          op: 'raw_decode',
          kind: 'i32',
          bytes: refEncodeUvarint(refZigzagEncode(0x8000_0000n)),
          offset: 0,
        }),
      },
      {
        name: 'i32-decode-overflow-lo',
        enters: ['i32-decode-overflow-lo'],
        build: (): VarintHistory => ({
          op: 'raw_decode',
          kind: 'i32',
          bytes: refEncodeUvarint(refZigzagEncode(-0x8000_0001n)),
          offset: 0,
        }),
      },
      {
        name: 'varint-overflow-10th-byte-2',
        enters: ['varint-overflow-10th-byte-2'],
        build: (): VarintHistory => ({
          op: 'raw_decode',
          kind: 'u64',
          bytes: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02],
          offset: 0,
        }),
      },
      {
        name: 'varint-truncated',
        enters: ['varint-truncated'],
        build: (): VarintHistory => ({
          op: 'raw_decode',
          kind: 'u64',
          bytes: [0x80, 0x80],
          offset: 0,
        }),
      },
      {
        name: 'nonzero-offset',
        enters: ['nonzero-offset'],
        build: (): VarintHistory => ({
          op: 'u64',
          value: 16_384n,
          prefix: [0xaa, 0xbb],
          suffix: [0xcc],
        }),
      },
      {
        name: 'oob-all',
        enters: ['oob-all'],
        build: (): VarintHistory => ({ op: 'oob', kind: 'u64_neg' }),
      },
    ],
    fixed: [
      { name: 'u32-zero', history: { op: 'u32', value: 0 } },
      { name: 'i64-zero', history: { op: 'i64', value: 0n } },
      { name: 'oob-u64-hi', history: { op: 'oob', kind: 'u64_hi' } },
      { name: 'oob-u32-neg', history: { op: 'oob', kind: 'u32_neg' } },
      { name: 'oob-u32-hi', history: { op: 'oob', kind: 'u32_hi' } },
      { name: 'oob-u32-float', history: { op: 'oob', kind: 'u32_float' } },
      { name: 'oob-i64-lo', history: { op: 'oob', kind: 'i64_lo' } },
      { name: 'oob-i64-hi', history: { op: 'oob', kind: 'i64_hi' } },
      { name: 'oob-i32-lo', history: { op: 'oob', kind: 'i32_lo' } },
      { name: 'oob-i32-hi', history: { op: 'oob', kind: 'i32_hi' } },
      { name: 'oob-i32-float', history: { op: 'oob', kind: 'i32_float' } },
      { name: 'oob-zz-neg', history: { op: 'oob', kind: 'zz_neg' } },
      { name: 'oob-zz-hi', history: { op: 'oob', kind: 'zz_hi' } },
      { name: 'oob-zze-lo', history: { op: 'oob', kind: 'zze_lo' } },
      { name: 'oob-zze-hi', history: { op: 'oob', kind: 'zze_hi' } },
      { name: 'raw-i64-default-offset', history: { op: 'raw_decode', kind: 'i64', bytes: [0x01], offset: 0 } },
      { name: 'raw-u32-nonzero-offset', history: { op: 'raw_decode', kind: 'u32', bytes: [0xaa, 0x7f], offset: 1 } },
      { name: 'raw-i32-nonzero-offset', history: { op: 'raw_decode', kind: 'i32', bytes: [0xaa, 0x03], offset: 1 } },
    ],
  },
  reached: (h) => {
    const out: string[] = []
    if (h.op === 'u64') {
      if (h.value === 0n) out.push('u64-zero')
      if (h.value === 127n) out.push('u64-127-1byte')
      if (h.value === 128n) out.push('u64-128-2byte')
      if (h.value === REF_U64_MAX) out.push('u64-max-10byte')
      if (h.prefix.length > 0) out.push('nonzero-offset')
    } else if (h.op === 'u32' && h.value === 0xffff_ffff) {
      out.push('u32-max')
    } else if (h.op === 'i64') {
      if (h.value === REF_I64_MIN) out.push('i64-min')
      if (h.value === REF_I64_MAX) out.push('i64-max')
    } else if (h.op === 'i32') {
      if (h.value === -0x8000_0000) out.push('i32-min')
      if (h.value === 0x7fff_ffff) out.push('i32-max')
    } else if (h.op === 'raw_decode') {
      const dec = refDecodeUvarint(h.bytes, h.offset)
      if (!dec.ok && dec.code === 'varint_overflow') out.push('varint-overflow-10th-byte-2')
      if (!dec.ok && dec.code === 'unexpected_eof') out.push('varint-truncated')
      if (dec.ok && h.kind === 'u32' && dec.value > 0xffff_ffffn) out.push('u32-decode-overflow')
      if (dec.ok && h.kind === 'i32') {
        const s = refZigzagDecode(dec.value)
        if (s > 0x7fff_ffffn) out.push('i32-decode-overflow-hi')
        if (s < -0x8000_0000n) out.push('i32-decode-overflow-lo')
      }
    } else if (h.op === 'oob') {
      out.push('oob-all')
    }
    return out
  },
  model: (h) => {
    if (h.op === 'u64') {
      const encoded = refEncodeUvarint(h.value)
      return {
        ok: true as const,
        value: {
          encoded,
          decoded: h.value,
          bytesRead: encoded.length,
          safeBoundsOk: true,
        },
      }
    }
    if (h.op === 'u32') {
      const encoded = refEncodeUvarint(BigInt(h.value))
      return { ok: true as const, value: { encoded, decoded: h.value, bytesRead: encoded.length } }
    }
    if (h.op === 'i64') {
      const zz = refZigzagEncode(h.value)
      const encoded = refEncodeUvarint(zz)
      return {
        ok: true as const,
        value: { zz, encoded, decoded: h.value, bytesRead: encoded.length },
      }
    }
    if (h.op === 'i32') {
      const encoded = refEncodeUvarint(refZigzagEncode(BigInt(h.value)))
      return { ok: true as const, value: { encoded, decoded: h.value, bytesRead: encoded.length } }
    }
    if (h.op === 'oob') {
      return { ok: false as const, errorKind: 'rtrp' as const, code: 'integer_out_of_range' }
    }
    const dec = refDecodeUvarint(h.bytes, h.offset)
    if (!dec.ok) {
      return { ok: false as const, errorKind: 'rtrp' as const, code: dec.code }
    }
    if (h.kind === 'u64') {
      return { ok: true as const, value: { decoded: dec.value, bytesRead: dec.bytesRead } }
    }
    if (h.kind === 'u32') {
      if (dec.value > 0xffff_ffffn) {
        return { ok: false as const, errorKind: 'rtrp' as const, code: 'integer_out_of_range' }
      }
      return { ok: true as const, value: { decoded: Number(dec.value), bytesRead: dec.bytesRead } }
    }
    const signed = refZigzagDecode(dec.value)
    if (h.kind === 'i64') {
      return { ok: true as const, value: { decoded: signed, bytesRead: dec.bytesRead } }
    }
    if (signed < -0x8000_0000n || signed > 0x7fff_ffffn) {
      return { ok: false as const, errorKind: 'rtrp' as const, code: 'integer_out_of_range' }
    }
    return { ok: true as const, value: { decoded: Number(signed), bytesRead: dec.bytesRead } }
  },
  driver: (h, observe) => {
    const res = captureCall(() => {
      if (h.op === 'u64') {
        const out: number[] = []
        encodeUvarint(h.value, out)
        const framed = new Uint8Array([...h.prefix, ...out, ...h.suffix])
        const dec =
          h.prefix.length === 0 ? decodeUvarint(framed) : decodeUvarint(framed, h.prefix.length)
        return {
          encoded: out,
          decoded: dec.value,
          bytesRead: dec.bytesRead,
          safeBoundsOk:
            MAX_SAFE_U64 === 9_007_199_254_740_991n && MIN_SAFE_I64 === -9_007_199_254_740_991n,
        }
      }
      if (h.op === 'u32') {
        const out: number[] = []
        encodeUvarint32(h.value, out)
        const dec = decodeUvarint32(new Uint8Array(out))
        return { encoded: out, decoded: dec.value, bytesRead: dec.bytesRead }
      }
      if (h.op === 'i64') {
        const zz = zigzagEncode(h.value)
        const out: number[] = []
        encodeSvarint(h.value, out)
        const dec = decodeSvarint(new Uint8Array(out))
        const zzBack = zigzagDecode(zz)
        return { zz, encoded: out, decoded: dec.value === zzBack ? dec.value : -999999999n, bytesRead: dec.bytesRead }
      }
      if (h.op === 'i32') {
        const out: number[] = []
        encodeSvarint32(h.value, out)
        const dec = decodeSvarint32(new Uint8Array(out))
        return { encoded: out, decoded: dec.value, bytesRead: dec.bytesRead }
      }
      if (h.op === 'oob') {
        const out: number[] = []
        switch (h.kind) {
          case 'u64_neg':
            encodeUvarint(-1n, out)
            break
          case 'u64_hi':
            encodeUvarint(REF_U64_MAX + 1n, out)
            break
          case 'u32_neg':
            encodeUvarint32(-1, out)
            break
          case 'u32_hi':
            encodeUvarint32(0x1_0000_0000, out)
            break
          case 'u32_float':
            encodeUvarint32(1.5, out)
            break
          case 'i64_lo':
            encodeSvarint(REF_I64_MIN - 1n, out)
            break
          case 'i64_hi':
            encodeSvarint(REF_I64_MAX + 1n, out)
            break
          case 'i32_lo':
            encodeSvarint32(-0x8000_0001, out)
            break
          case 'i32_hi':
            encodeSvarint32(0x8000_0000, out)
            break
          case 'i32_float':
            encodeSvarint32(2.5, out)
            break
          case 'zz_neg':
            zigzagDecode(-1n)
            break
          case 'zz_hi':
            zigzagDecode(REF_U64_MAX + 1n)
            break
          case 'zze_lo':
            zigzagEncode(REF_I64_MIN - 1n)
            break
          default:
            zigzagEncode(REF_I64_MAX + 1n)
            break
        }
        return { unreachable: true }
      }
      const u8 = new Uint8Array(h.bytes)
      if (h.kind === 'u64') {
        const dec = h.offset === 0 ? decodeUvarint(u8) : decodeUvarint(u8, h.offset)
        return { decoded: dec.value, bytesRead: dec.bytesRead }
      }
      if (h.kind === 'u32') {
        const dec = h.offset === 0 ? decodeUvarint32(u8) : decodeUvarint32(u8, h.offset)
        return { decoded: dec.value, bytesRead: dec.bytesRead }
      }
      if (h.kind === 'i64') {
        const dec = h.offset === 0 ? decodeSvarint(u8) : decodeSvarint(u8, h.offset)
        return { decoded: dec.value, bytesRead: dec.bytesRead }
      }
      const dec = h.offset === 0 ? decodeSvarint32(u8) : decodeSvarint32(u8, h.offset)
      return { decoded: dec.value, bytesRead: dec.bytesRead }
    })
    observe('result', res)
  },
  check: (_h, trace, expected) =>
    differs('result', 'varint-codec', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'off-by-one-decoded-value',
      law: 'varint-codec',
      history: { constructed: 'u64-128-2byte' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: { ok: true, value: { encoded: [0x80, 0x01], decoded: 129n, bytesRead: 2 } },
              }
            : obs,
        ),
    },
    {
      name: 'accepts-overflow-as-ok',
      law: 'varint-codec',
      history: { constructed: 'varint-overflow-10th-byte-2' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: true, value: { decoded: 0n, bytesRead: 10 } } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 2: crc32-ieee-802-3 (owns src/crc32.ts)
// ===========================================================================

interface Crc32History {
  readonly bytes: readonly number[]
  readonly startRaw: number
  readonly endRaw: number
  readonly useDefaultArgs: boolean
}

interface Crc32Plan {
  readonly bytes: readonly number[]
  readonly start: number
  readonly end: number
  readonly useDefaultArgs: boolean
}

const arbCrc32History: fc.Arbitrary<Crc32History> = fc.record({
  bytes: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 256 }),
  startRaw: fc.integer({ min: 0, max: 256 }),
  endRaw: fc.integer({ min: 0, max: 256 }),
  useDefaultArgs: fc.boolean(),
})

/*
 * Model: Independent table-free bit-by-bit IEEE 802.3 CRC-32 division (polynomial 0xEDB88320).
 */
oracleProperty({
  id: 'crc32-ieee-802-3',
  owns: ['src/crc32.ts'],
  law: {
    statement:
      'For every byte array and valid [start, end) slice, crc32(bytes, start, end) equals IEEE 802.3 / ISO 3309 reflected polynomial 0xEDB88320 division as an unsigned 32-bit integer.',
    authority: 'docs/protocol.md §4.2',
    limits: 'Covers finite Uint8Array slices up to 256 bytes per generated run.',
  },
  histories: {
    arbitrary: arbCrc32History,
    runs: 80,
    fixedSeeds: [42, 1337],
    bases: 2,
    states: ['empty', 'single-byte', 'standard-123456789', 'subslice'],
    constructed: [
      {
        name: 'empty',
        enters: ['empty'],
        build: (): Crc32History => ({ bytes: [], startRaw: 0, endRaw: 0, useDefaultArgs: true }),
      },
      {
        name: 'single-byte',
        enters: ['single-byte'],
        build: (): Crc32History => ({ bytes: [0xff], startRaw: 0, endRaw: 1, useDefaultArgs: true }),
      },
      {
        name: 'standard-123456789',
        enters: ['standard-123456789'],
        build: (): Crc32History => ({
          bytes: [49, 50, 51, 52, 53, 54, 55, 56, 57],
          startRaw: 0,
          endRaw: 9,
          useDefaultArgs: true,
        }),
      },
      {
        name: 'subslice',
        enters: ['subslice'],
        build: (): Crc32History => ({
          bytes: [0xaa, 49, 50, 51, 52, 53, 54, 55, 56, 57, 0xbb],
          startRaw: 1,
          endRaw: 10,
          useDefaultArgs: false,
        }),
      },
    ],
  },
  resolve: (h): Crc32Plan => {
    if (h.useDefaultArgs) {
      return { bytes: h.bytes, start: 0, end: h.bytes.length, useDefaultArgs: true }
    }
    const len = h.bytes.length
    const a = len === 0 ? 0 : h.startRaw % (len + 1)
    const b = len === 0 ? 0 : h.endRaw % (len + 1)
    return {
      bytes: h.bytes,
      start: Math.min(a, b),
      end: Math.max(a, b),
      useDefaultArgs: false,
    }
  },
  reached: (plan) => {
    const out: string[] = []
    if (plan.bytes.length === 0) out.push('empty')
    if (plan.bytes.length === 1) out.push('single-byte')
    if (
      plan.useDefaultArgs &&
      plan.bytes.length === 9 &&
      plan.bytes[0] === 49 &&
      plan.bytes[8] === 57
    ) {
      out.push('standard-123456789')
    }
    if (!plan.useDefaultArgs && (plan.start > 0 || plan.end < plan.bytes.length)) {
      out.push('subslice')
    }
    return out
  },
  model: (plan) => ({
    ok: true as const,
    value: refBitByBitCrc32(plan.bytes, plan.start, plan.end),
  }),
  driver: (plan, observe) => {
    const u8 = new Uint8Array(plan.bytes)
    const res = captureCall(() =>
      plan.useDefaultArgs ? crc32(u8) : crc32(u8, plan.start, plan.end),
    )
    observe('crc32', res)
  },
  check: (_plan, trace, expected) =>
    differs('crc32', 'ieee-crc32', getObs(trace, 'crc32'), expected) ?? pass,
  calibrations: [
    {
      name: 'flipped-crc-lsb',
      law: 'ieee-crc32',
      history: { constructed: 'standard-123456789' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'crc32'
            ? { ...obs, value: { ok: true, value: 0xcbf43927 } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 3: compress-roundtrip-and-zip-bomb-guards (owns src/compress.ts)
// ===========================================================================

type CompressFaultKind =
  | 'empty_deflate'
  | 'empty_gzip'
  | 'empty_zstd'
  | 'overflow_deflate'
  | 'overflow_gzip_single'
  | 'overflow_gzip_multimember'
  | 'overflow_zstd_fcs'
  | 'overflow_zstd_rle_unknown_fcs'
  | 'overflow_zstd_raw_unknown_fcs'
  | 'overflow_zstd_stream_compressed'
  | 'overflow_zstd_ns0_literals'
  | 'overflow_zstd_seq_before_bad_offset'
  | 'overflow_zstd_trailing_literals'
  | 'overflow_none_over_2m'
  | 'none_exact_2m_ok'
  | 'short_none'
  | 'short_deflate'
  | 'short_gzip'
  | 'short_zstd'
  | 'trailing_deflate'
  | 'trailing_gzip'
  | 'trailing_zstd'
  | 'corrupt_deflate'
  | 'gzip_truncated_hdr'
  | 'gzip_bad_magic0'
  | 'gzip_bad_magic1'
  | 'gzip_bad_cm'
  | 'gzip_reserved_flg'
  | 'gzip_fextra_ok'
  | 'gzip_fextra_trunc_len'
  | 'gzip_fextra_trunc_data'
  | 'gzip_fname_ok'
  | 'gzip_fname_unterm'
  | 'gzip_fname_wrap_exploit'
  | 'gzip_fcomment_ok'
  | 'gzip_fcomment_unterm'
  | 'gzip_fhcrc_ok'
  | 'gzip_fhcrc_trunc'
  | 'gzip_fhcrc_bad'
  | 'gzip_trunc_trailer'
  | 'gzip_bad_crc'
  | 'gzip_bad_isize'
  | 'gzip_valid_multimember'
  | 'zstd_short_magic'
  | 'zstd_bad_magic0'
  | 'zstd_bad_magic1'
  | 'zstd_bad_magic2'
  | 'zstd_bad_magic3'
  | 'zstd_reserved_bit'
  | 'zstd_dict_id'
  | 'zstd_trunc_wd'
  | 'zstd_window_log_22_ok'
  | 'zstd_window_log_23_fail'
  | 'zstd_min_9b_ok'
  | 'zstd_fcs2_trunc'
  | 'zstd_fcs3_trunc'
  | 'zstd_fcs3_ok'
  | 'zstd_trunc_blk_hdr'
  | 'zstd_missing_last_block'
  | 'zstd_reserved_blk_type'
  | 'zstd_blk_over_max'
  | 'zstd_trunc_raw_blk'
  | 'zstd_trunc_rle_blk'
  | 'zstd_trunc_cmp_blk'
  | 'zstd_valid_cmp_blk_no_cksum'
  | 'zstd_trunc_cksum'
  | 'zstd_bad_cksum'
  | 'zstd_fcs_actual_mismatch'
  | 'zstd_corrupt_cmp_blk'
  | 'zstd_255_raw'
  | 'zstd_256_raw'
  | 'zstd_65791_raw'
  | 'zstd_65792_rle'
  | 'zstd_exact_128k_rle'
  | 'zstd_multiblock_132k'
  | 'zstd_rle_len3_raw'
  | 'zstd_rle_len4_rle'
  | 'zstd_trunc_fcs_vs_overflow'
  | 'zstd_trunc_rle_vs_overflow'
  | 'zstd_single_segment_window_exact_4m_ok'
  | 'zstd_single_segment_window_over_4m'
  | 'zstd_cmp_blk_zero_seq_trailing_garbage'
  | 'zstd_cmp_blk_missing_seq_byte'
  | 'zstd_cmp_blk_lit_formats_ok'
  | 'zstd_cmp_blk_rle_lit_over_max'
  | 'zstd_cmp_blk_empty_and_zero_lit_huff_ok'
  | 'zstd_cmp_blk_size_lt2'
  | 'zstd_ns_2byte_zero_ok'
  | 'zstd_ns_2byte_zero_and_trunc_errors'
  | 'zstd_huff_fse_255_weights_and_maxbits11_ok'
  | 'zstd_seq_all_modes_rep_and_long_offset_ok'
  | 'zstd_chal1_d1_cpu_bomb'
  | 'zstd_chal1_d2_lbt2_lbt3_over_max'
  | 'zstd_chal1_d3_seq_corrupt'
  | 'zstd_fse_errors'
  | 'zstd_huff_errors'
  | 'zstd_seq_bounds_and_repeat_errors'
  | 'zstd_fcs_raw_overflow_fail'
  | 'zstd_trailing_1b'
  | 'xxh64_libzstd_vectors'
  | 'deflate_exact_64b_slice'
  | 'deflate_multislice_128'
  | 'deflate_aligned_sp0'
  | 'deflate_stored_bad_nlen'
  | 'deflate_stored_second_block_bad_nlen'
  | 'deflate_stored_valid_multiblock_ok'
  | 'deflate_stored_pad_and_exact_cap_ok'
  | 'deflate_fixed_lits_len258_pad_ok'
  | 'deflate_fixed_dist29_ok'
  | 'deflate_dyn_hlit286_hdist30_rle_dist1bit_ok'
  | 'deflate_dyn_15bit_and_empty_dist_ok'
  | 'gzip_fname_65535_ok'
  | 'deflate_stored_overflow'
  | 'deflate_fixed_literal_only_overflow'
  | 'deflate_fixed_match_overflow'
  | 'deflate_trunc_fixed_1b'
  | 'deflate_stored_trunc_payload'
  | 'deflate_stored_post_fixed_bad_nlen'
  | 'deflate_btype_3_over_valid_dyn'
  | 'deflate_fixed_sym_286_aligned'
  | 'deflate_fixed_dist_30_31'
  | 'deflate_dist_gt_out'
  | 'deflate_dyn_hlit_287_and_hdist_31'
  | 'deflate_dyn_eob_1bit_unassigned_bit1'
  | 'deflate_dyn_oversub_1bit_dist'
  | 'deflate_dyn_incomplete_2bit_dist'
  | 'deflate_dyn_rle16_start_and_overshoot'
  | 'deflate_dyn_missing_eob'
  | 'gzip_fname_65536_fail'

type CompressHistory =
  | {
      readonly kind: 'roundtrip'
      readonly codec: Compression
      readonly bytes: readonly number[]
    }
  | {
      readonly kind: 'fault'
      readonly fault: CompressFaultKind
    }

const ALL_COMPRESS_FAULTS: readonly CompressFaultKind[] = [
  'empty_deflate',
  'empty_gzip',
  'empty_zstd',
  'overflow_deflate',
  'overflow_gzip_single',
  'overflow_gzip_multimember',
  'overflow_zstd_fcs',
  'overflow_zstd_rle_unknown_fcs',
  'overflow_zstd_raw_unknown_fcs',
  'overflow_zstd_stream_compressed',
  'overflow_zstd_ns0_literals',
  'overflow_zstd_seq_before_bad_offset',
  'overflow_zstd_trailing_literals',
  'overflow_none_over_2m',
  'none_exact_2m_ok',
  'short_none',
  'short_deflate',
  'short_gzip',
  'short_zstd',
  'trailing_deflate',
  'trailing_gzip',
  'trailing_zstd',
  'corrupt_deflate',
  'gzip_truncated_hdr',
  'gzip_bad_magic0',
  'gzip_bad_magic1',
  'gzip_bad_cm',
  'gzip_reserved_flg',
  'gzip_fextra_ok',
  'gzip_fextra_trunc_len',
  'gzip_fextra_trunc_data',
  'gzip_fname_ok',
  'gzip_fname_unterm',
  'gzip_fname_wrap_exploit',
  'gzip_fcomment_ok',
  'gzip_fcomment_unterm',
  'gzip_fhcrc_ok',
  'gzip_fhcrc_trunc',
  'gzip_fhcrc_bad',
  'gzip_trunc_trailer',
  'gzip_bad_crc',
  'gzip_bad_isize',
  'gzip_valid_multimember',
  'zstd_short_magic',
  'zstd_bad_magic0',
  'zstd_bad_magic1',
  'zstd_bad_magic2',
  'zstd_bad_magic3',
  'zstd_reserved_bit',
  'zstd_dict_id',
  'zstd_trunc_wd',
  'zstd_window_log_22_ok',
  'zstd_window_log_23_fail',
  'zstd_min_9b_ok',
  'zstd_fcs2_trunc',
  'zstd_fcs3_trunc',
  'zstd_fcs3_ok',
  'zstd_trunc_blk_hdr',
  'zstd_missing_last_block',
  'zstd_reserved_blk_type',
  'zstd_blk_over_max',
  'zstd_trunc_raw_blk',
  'zstd_trunc_rle_blk',
  'zstd_trunc_cmp_blk',
  'zstd_valid_cmp_blk_no_cksum',
  'zstd_trunc_cksum',
  'zstd_bad_cksum',
  'zstd_fcs_actual_mismatch',
  'zstd_corrupt_cmp_blk',
  'zstd_255_raw',
  'zstd_256_raw',
  'zstd_65791_raw',
  'zstd_65792_rle',
  'zstd_exact_128k_rle',
  'zstd_multiblock_132k',
  'zstd_rle_len3_raw',
  'zstd_rle_len4_rle',
  'zstd_trunc_fcs_vs_overflow',
  'zstd_trunc_rle_vs_overflow',
  'zstd_single_segment_window_exact_4m_ok',
  'zstd_single_segment_window_over_4m',
  'zstd_cmp_blk_zero_seq_trailing_garbage',
  'zstd_cmp_blk_missing_seq_byte',
  'zstd_cmp_blk_lit_formats_ok',
  'zstd_cmp_blk_rle_lit_over_max',
  'zstd_cmp_blk_empty_and_zero_lit_huff_ok',
  'zstd_cmp_blk_size_lt2',
  'zstd_ns_2byte_zero_ok',
  'zstd_ns_2byte_zero_and_trunc_errors',
  'zstd_huff_fse_255_weights_and_maxbits11_ok',
  'zstd_seq_all_modes_rep_and_long_offset_ok',
  'zstd_chal1_d1_cpu_bomb',
  'zstd_chal1_d2_lbt2_lbt3_over_max',
  'zstd_chal1_d3_seq_corrupt',
  'zstd_fse_errors',
  'zstd_huff_errors',
  'zstd_seq_bounds_and_repeat_errors',
  'zstd_fcs_raw_overflow_fail',
  'zstd_trailing_1b',
  'xxh64_libzstd_vectors',
  'deflate_exact_64b_slice',
  'deflate_multislice_128',
  'deflate_aligned_sp0',
  'deflate_stored_bad_nlen',
  'deflate_stored_second_block_bad_nlen',
  'deflate_stored_valid_multiblock_ok',
  'deflate_stored_pad_and_exact_cap_ok',
  'deflate_fixed_lits_len258_pad_ok',
  'deflate_fixed_dist29_ok',
  'deflate_dyn_hlit286_hdist30_rle_dist1bit_ok',
  'deflate_dyn_15bit_and_empty_dist_ok',
  'gzip_fname_65535_ok',
  'deflate_stored_overflow',
  'deflate_fixed_literal_only_overflow',
  'deflate_fixed_match_overflow',
  'deflate_trunc_fixed_1b',
  'deflate_stored_trunc_payload',
  'deflate_stored_post_fixed_bad_nlen',
  'deflate_btype_3_over_valid_dyn',
  'deflate_fixed_sym_286_aligned',
  'deflate_fixed_dist_30_31',
  'deflate_dist_gt_out',
  'deflate_dyn_hlit_287_and_hdist_31',
  'deflate_dyn_eob_1bit_unassigned_bit1',
  'deflate_dyn_oversub_1bit_dist',
  'deflate_dyn_incomplete_2bit_dist',
  'deflate_dyn_rle16_start_and_overshoot',
  'deflate_dyn_missing_eob',
  'gzip_fname_65536_fail',
]

// Independent libzstd XXH64(seed=0) low-32 reference vectors for deterministic pattern (i*37+13)&0xff.
const LIBZSTD_XXH64_VECTORS: readonly (readonly [number, number])[] = [
  [0, 1373170073],
  [1, 950891403],
  [3, 3253664209],
  [4, 993143474],
  [7, 3697272702],
  [8, 567454722],
  [12, 864856977],
  [13, 2259802666],
  [31, 2718001073],
  [32, 2934873202],
  [33, 774769338],
  [40, 45279312],
  [44, 4218616470],
  [45, 3073727774],
  [64, 3641679912],
  [77, 3830820060],
]

// Verified 19-byte RFC 8878 compressed Zstd frames (blockType = 2, no checksum) decompressing to 'abcd'.repeat(8) (32 bytes).
const ZSTD_VALID_COMPRESSED_32B_NO_CKSUM = [
  40, 181, 47, 253, 32, 32, 85, 0, 0, 32, 97, 98, 99, 100, 1, 0, 51, 142, 8,
]
const ZSTD_UNKNOWN_FCS_COMPRESSED_32B = [
  40, 181, 47, 253, 0, 88, 85, 0, 0, 32, 97, 98, 99, 100, 1, 0, 51, 142, 8,
]

function buildCustomGzip(
  raw: Uint8Array,
  opts: {
    readonly fextra?: Uint8Array
    readonly fname?: Uint8Array
    readonly fcomment?: Uint8Array
    readonly fhcrc?: boolean
    readonly corruptHcrc?: boolean
  },
): Uint8Array {
  const def = compressPayload(raw, 'deflate_raw')
  let flg = 0
  let hdrLen = 10
  if (opts.fhcrc) {
    flg |= 0x02
    hdrLen += 2
  }
  if (opts.fextra) {
    flg |= 0x04
    hdrLen += 2 + opts.fextra.length
  }
  if (opts.fname) {
    flg |= 0x08
    hdrLen += opts.fname.length + 1
  }
  if (opts.fcomment) {
    flg |= 0x10
    hdrLen += opts.fcomment.length + 1
  }
  const out = new Uint8Array(hdrLen + def.length + 8)
  out.set([0x1f, 0x8b, 0x08, flg, 0, 0, 0, 0, 0, 255], 0)
  let p = 10
  if (opts.fextra) {
    out[p++] = opts.fextra.length & 0xff
    out[p++] = (opts.fextra.length >>> 8) & 0xff
    out.set(opts.fextra, p)
    p += opts.fextra.length
  }
  if (opts.fname) {
    out.set(opts.fname, p)
    p += opts.fname.length
    out[p++] = 0
  }
  if (opts.fcomment) {
    out.set(opts.fcomment, p)
    p += opts.fcomment.length
    out[p++] = 0
  }
  if (opts.fhcrc) {
    const hcrc = (refBitByBitCrc32(Array.from(out.subarray(0, p)), 0, p) & 0xffff) ^ (opts.corruptHcrc ? 1 : 0)
    out[p++] = hcrc & 0xff
    out[p++] = (hcrc >>> 8) & 0xff
  }
  out.set(def, p)
  p += def.length
  const c = refBitByBitCrc32(Array.from(raw), 0, raw.length)
  const isize = raw.length >>> 0
  out[p++] = c & 0xff
  out[p++] = (c >>> 8) & 0xff
  out[p++] = (c >>> 16) & 0xff
  out[p++] = (c >>> 24) & 0xff
  out[p++] = isize & 0xff
  out[p++] = (isize >>> 8) & 0xff
  out[p++] = (isize >>> 16) & 0xff
  out[p++] = (isize >>> 24) & 0xff
  return out
}

const TWO_MB_ZEROS = new Uint8Array(2_097_152)
const TWO_MB_PLUS1_ZEROS = new Uint8Array(2_097_153)
const FNAME_65535 = new Uint8Array(65_535).fill(0x61)
const FNAME_65536 = new Uint8Array(65_536).fill(0x61)

// Pure-data bit writers for deterministic RFC 1951 Deflate & RFC 8878 Zstd test vectors.
class TestBitWriter {
  private readonly out: number[] = []
  private buf = 0
  private cnt = 0

  write(val: number, bits: number): void {
    for (let i = 0; i < bits; i++) {
      this.buf |= ((val >>> i) & 1) << this.cnt
      this.cnt += 1
      if (this.cnt === 8) {
        this.out.push(this.buf)
        this.buf = 0
        this.cnt = 0
      }
    }
  }

  writeRev(val: number, bits: number): void {
    for (let i = bits - 1; i >= 0; i--) {
      this.buf |= ((val >>> i) & 1) << this.cnt
      this.cnt += 1
      if (this.cnt === 8) {
        this.out.push(this.buf)
        this.buf = 0
        this.cnt = 0
      }
    }
  }

  writeByte(b: number): void {
    this.align()
    this.out.push(b & 0xff)
  }

  align(): void {
    if (this.cnt > 0) {
      this.out.push(this.buf)
      this.buf = 0
      this.cnt = 0
    }
  }

  toBytes(): Uint8Array {
    this.align()
    return new Uint8Array(this.out)
  }
}

const TEST_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

function canonicalCodes(lens: readonly number[]): Map<number, readonly [number, number]> {
  const counts = new Array<number>(16).fill(0)
  for (const l of lens) {
    if (l > 0) counts[l] = counts[l]! + 1
  }
  const nextCode = new Array<number>(16).fill(0)
  let code = 0
  for (let b = 1; b <= 15; b++) {
    code = (code + counts[b - 1]!) << 1
    nextCode[b] = code
  }
  const map = new Map<number, readonly [number, number]>()
  for (let s = 0; s < lens.length; s++) {
    const l = lens[s]!
    if (l > 0) {
      map.set(s, [nextCode[l]!, l])
      nextCode[l] = nextCode[l]! + 1
    }
  }
  return map
}

function writeFixedLit(bw: TestBitWriter, sym: number): void {
  if (sym <= 143) bw.writeRev(0x30 + sym, 8)
  else if (sym <= 255) bw.writeRev(0x190 + (sym - 144), 9)
  else if (sym <= 279) bw.writeRev(sym - 256, 7)
  else bw.writeRev(0xc0 + (sym - 280), 8)
}

function writeDynamicHeader(
  bw: TestBitWriter,
  bfinal: number,
  btype: number,
  hlit: number,
  hdist: number,
  clMap: Readonly<Record<number, number>>,
  rleOps: readonly (readonly [number, number?, number?])[],
): void {
  const clLens = new Array<number>(19).fill(0)
  for (const [k, v] of Object.entries(clMap)) {
    clLens[Number(k)] = v
  }
  let hclen = 4
  for (let i = 18; i >= 4; i--) {
    if (clLens[TEST_CL_ORDER[i]!]! !== 0) {
      hclen = i + 1
      break
    }
  }
  bw.write(bfinal, 1)
  bw.write(btype, 2)
  bw.write(hlit - 257, 5)
  bw.write(hdist - 1, 5)
  bw.write(hclen - 4, 4)
  for (let i = 0; i < hclen; i++) {
    bw.write(clLens[TEST_CL_ORDER[i]!]!, 3)
  }
  const clCodes = canonicalCodes(clLens)
  for (const [sym, extraVal, extraBits] of rleOps) {
    const [c, l] = clCodes.get(sym)!
    bw.writeRev(c, l)
    if (extraBits !== undefined && extraBits > 0) {
      bw.write(extraVal!, extraBits)
    }
  }
}

function makeEobDyn(btype: number, hlit: number, hdist: number, dataBit = 0): Uint8Array {
  const bw = new TestBitWriter()
  const rleOps: [number, number?, number?][] = [
    [18, 127, 7], // 138 zeros -> idx=138
    [18, 107, 7], // 118 zeros -> idx=256
    [1], // allLens[256] = 1 (EOB)
  ]
  let rem = hlit + hdist - 257
  while (rem >= 11) {
    const take = Math.min(138, rem)
    rleOps.push([18, take - 11, 7])
    rem -= take
  }
  while (rem >= 3) {
    const take = Math.min(10, rem)
    rleOps.push([17, take - 3, 3])
    rem -= take
  }
  while (rem > 0) {
    rleOps.push([0])
    rem -= 1
  }
  writeDynamicHeader(bw, 1, btype, hlit, hdist, { 0: 2, 1: 2, 17: 2, 18: 2 }, rleOps)
  bw.write(dataBit, 1)
  return bw.toBytes()
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function zstdBlockBytes(last: number, type: number, body: readonly number[], sizeOverride?: number): number[] {
  const sz = sizeOverride ?? body.length
  const hdr = (last & 1) | ((type & 3) << 1) | (sz << 3)
  return [hdr & 0xff, (hdr >>> 8) & 0xff, (hdr >>> 16) & 0xff, ...body]
}

function zstdFrameBytes(fhd: number, hdrExtra: readonly number[], blocks: readonly number[]): Uint8Array {
  return new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, fhd, ...hdrExtra, ...blocks])
}

function zstdBackwardStream(readOrder: readonly (readonly [number, number])[]): number[] {
  const bw = new TestBitWriter()
  for (let i = readOrder.length - 1; i >= 0; i--) {
    const [val, bits] = readOrder[i]!
    bw.write(val, bits)
  }
  bw.write(1, 1) // sentinel bit
  return Array.from(bw.toBytes())
}

function zstdFseHeaderBytes(al: number, freqs: readonly number[]): number[] {
  const bw = new TestBitWriter()
  bw.write(al - 5, 4)
  let probs = 1 << al
  let s = 0
  while (probs > 0) {
    const count = freqs[s++] ?? 0
    const val = count + 1
    const bits = 31 - Math.clz32(probs + 1)
    const msk = (1 << (bits + 1)) - 1
    const msk1 = (1 << bits) - 1
    const msv = msk - probs - 1
    if (val < msv) {
      bw.write(val, bits)
    } else if (val <= msk1) {
      bw.write(val, bits + 1)
    } else {
      bw.write(val + msv, bits + 1)
    }
    probs -= count === -1 ? 1 : count
    if (count === 0) {
      let z = 0
      while (s < freqs.length && freqs[s] === 0 && probs > 0) {
        s += 1
        z += 1
      }
      while (z >= 3) {
        bw.write(3, 2)
        z -= 3
      }
      bw.write(z, 2)
    }
  }
  return Array.from(bw.toBytes())
}

function zstdDirectHuffHeader(weights: readonly number[]): number[] {
  const out: number[] = [127 + weights.length]
  for (let i = 0; i < weights.length; i += 2) {
    const hi = weights[i]! & 0x0f
    const lo = i + 1 < weights.length ? weights[i + 1]! & 0x0f : 0
    out.push((hi << 4) | lo)
  }
  return out
}

function zstdLitHdr(lbt: number, sf: number, regenSize: number, compSize = 0): number[] {
  if (lbt < 2) {
    if ((sf & 1) === 0) return [lbt | (sf << 2) | (regenSize << 3)]
    if (sf === 1) return [lbt | (sf << 2) | ((regenSize & 0x0f) << 4), (regenSize >>> 4) & 0xff]
    return [
      lbt | (sf << 2) | ((regenSize & 0x0f) << 4),
      (regenSize >>> 4) & 0xff,
      (regenSize >>> 12) & 0xff,
    ]
  }
  if (sf < 2) {
    const v = (regenSize & 0x3ff) | ((compSize & 0x3ff) << 10)
    return [lbt | (sf << 2) | ((v & 0x0f) << 4), (v >>> 4) & 0xff, (v >>> 12) & 0xff]
  }
  if (sf === 2) {
    const v = ((regenSize & 0x3fff) | ((compSize & 0x3fff) << 14)) >>> 0
    return [
      lbt | (sf << 2) | ((v & 0x0f) << 4),
      (v >>> 4) & 0xff,
      (v >>> 12) & 0xff,
      (v >>> 20) & 0xff,
    ]
  }
  return [
    lbt | (sf << 2) | ((regenSize & 0x0f) << 4),
    (regenSize >>> 4) & 0xff,
    ((regenSize >>> 12) & 0x3f) | ((compSize & 0x03) << 6),
    (compSize >>> 2) & 0xff,
    (compSize >>> 10) & 0xff,
  ]
}

function zstd4StreamPayload(s1: readonly number[], s2: readonly number[], s3: readonly number[], s4: readonly number[]): number[] {
  return [
    s1.length & 0xff,
    (s1.length >>> 8) & 0xff,
    s2.length & 0xff,
    (s2.length >>> 8) & 0xff,
    s3.length & 0xff,
    (s3.length >>> 8) & 0xff,
    ...s1,
    ...s2,
    ...s3,
    ...s4,
  ]
}

const HEAVY_COMPRESS_FAULTS: readonly CompressFaultKind[] = [
  'overflow_none_over_2m',
  'none_exact_2m_ok',
  'zstd_65791_raw',
  'zstd_65792_rle',
  'zstd_exact_128k_rle',
  'zstd_multiblock_132k',
  'zstd_seq_all_modes_rep_and_long_offset_ok',
  'gzip_fname_65535_ok',
  'gzip_fname_65536_fail',
]

const FAST_COMPRESS_FAULTS: readonly CompressFaultKind[] = ALL_COMPRESS_FAULTS.filter(
  (f) => !HEAVY_COMPRESS_FAULTS.includes(f),
)

const arbCompressHistory: fc.Arbitrary<CompressHistory> = fc.oneof(
  {
    weight: 40,
    arbitrary: fc.record({
      kind: fc.constant('roundtrip' as const),
      codec: fc.constantFrom('none' as const, 'zstd' as const, 'deflate_raw' as const, 'gzip' as const),
      bytes: fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 80 }),
    }),
  },
  {
    weight: 40,
    arbitrary: fc.record({
      kind: fc.constant('fault' as const),
      fault: fc.constantFrom(...FAST_COMPRESS_FAULTS),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('fault' as const),
      fault: fc.constantFrom(...HEAVY_COMPRESS_FAULTS),
    }),
  },
)

const COMPRESS_OK_FAULTS = new Set<CompressFaultKind>([
  'none_exact_2m_ok',
  'gzip_fextra_ok',
  'gzip_fname_ok',
  'gzip_fcomment_ok',
  'gzip_fhcrc_ok',
  'gzip_valid_multimember',
  'zstd_window_log_22_ok',
  'zstd_min_9b_ok',
  'zstd_fcs3_ok',
  'zstd_valid_cmp_blk_no_cksum',
  'zstd_255_raw',
  'zstd_256_raw',
  'zstd_65791_raw',
  'zstd_65792_rle',
  'zstd_exact_128k_rle',
  'zstd_multiblock_132k',
  'zstd_rle_len3_raw',
  'zstd_rle_len4_rle',
  'zstd_single_segment_window_exact_4m_ok',
  'zstd_cmp_blk_lit_formats_ok',
  'zstd_cmp_blk_empty_and_zero_lit_huff_ok',
  'zstd_ns_2byte_zero_ok',
  'zstd_huff_fse_255_weights_and_maxbits11_ok',
  'zstd_seq_all_modes_rep_and_long_offset_ok',
  'xxh64_libzstd_vectors',
  'deflate_exact_64b_slice',
  'deflate_multislice_128',
  'deflate_aligned_sp0',
  'deflate_stored_valid_multiblock_ok',
  'deflate_stored_pad_and_exact_cap_ok',
  'deflate_fixed_lits_len258_pad_ok',
  'deflate_fixed_dist29_ok',
  'deflate_dyn_hlit286_hdist30_rle_dist1bit_ok',
  'deflate_dyn_15bit_and_empty_dist_ok',
  'gzip_fname_65535_ok',
])

const COMPRESS_OVERFLOW_FAULTS = new Set<CompressFaultKind>([
  'overflow_deflate',
  'overflow_gzip_single',
  'overflow_gzip_multimember',
  'overflow_zstd_fcs',
  'overflow_zstd_rle_unknown_fcs',
  'overflow_zstd_raw_unknown_fcs',
  'overflow_zstd_stream_compressed',
  'overflow_zstd_ns0_literals',
  'overflow_zstd_seq_before_bad_offset',
  'overflow_zstd_trailing_literals',
  'overflow_none_over_2m',
  'deflate_stored_overflow',
  'deflate_fixed_literal_only_overflow',
  'deflate_fixed_match_overflow',
])

const COMPRESS_SHORT_FAULTS = new Set<CompressFaultKind>([
  'short_deflate',
  'short_gzip',
  'short_zstd',
])

/*
 * Model: Predicts exact roundtrip identity + deterministic gzip header (mtime=0, os=255)
 * and exact canonical RtrpErrorCode for every compression fault scenario.
 */
oracleProperty({
  id: 'compress-roundtrip-and-zip-bomb-guards',
  owns: ['src/compress.ts'],
  law: {
    statement:
      'For all four RTRP compression modes (none, zstd, deflate_raw, gzip), compressPayload→decompressPayload is exact identity; gzip emits deterministic mtime=0 os=255 headers; and every malformed, truncated, trailing-byte, window-bomb, checksum-mismatched, or overflow stream fails with its exact canonical RtrpErrorCode.',
    authority: 'docs/protocol.md §4.3',
    limits: 'Random roundtrips cover 0..96 bytes; constructed/fixed cases cover boundary sizes up to 132 KiB and all RFC 1951/1952/8878 guards.',
  },
  histories: {
    arbitrary: arbCompressHistory,
    runs: 30,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'roundtrip-none',
      'roundtrip-zstd',
      'roundtrip-deflate-raw',
      'roundtrip-gzip',
      'roundtrip-empty-zstd',
      'fault-overflow',
      'fault-decompression-failed',
      'fault-length-mismatch',
      'fault-short-length',
      'fault-ok-special',
    ],
    constructed: [
      {
        name: 'roundtrip-none',
        enters: ['roundtrip-none'],
        build: (): CompressHistory => ({ kind: 'roundtrip', codec: 'none', bytes: [1, 2, 3, 4] }),
      },
      {
        name: 'roundtrip-zstd',
        enters: ['roundtrip-zstd'],
        build: (): CompressHistory => ({
          kind: 'roundtrip',
          codec: 'zstd',
          bytes: Array.from({ length: 77 }, (_, i) => (i * 17 + 3) & 0xff),
        }),
      },
      {
        name: 'roundtrip-deflate-raw',
        enters: ['roundtrip-deflate-raw'],
        build: (): CompressHistory => ({
          kind: 'roundtrip',
          codec: 'deflate_raw',
          bytes: Array.from({ length: 40 }, (_, i) => (i * 23) & 0xff),
        }),
      },
      {
        name: 'roundtrip-gzip',
        enters: ['roundtrip-gzip'],
        build: (): CompressHistory => ({
          kind: 'roundtrip',
          codec: 'gzip',
          bytes: [10, 20, 30, 40, 50],
        }),
      },
      {
        name: 'roundtrip-empty-zstd',
        enters: ['roundtrip-empty-zstd'],
        build: (): CompressHistory => ({ kind: 'roundtrip', codec: 'zstd', bytes: [] }),
      },
      {
        name: 'fault-overflow',
        enters: ['fault-overflow'],
        build: (): CompressHistory => ({ kind: 'fault', fault: 'overflow_deflate' }),
      },
      {
        name: 'fault-decompression-failed',
        enters: ['fault-decompression-failed'],
        build: (): CompressHistory => ({ kind: 'fault', fault: 'trailing_zstd' }),
      },
      {
        name: 'fault-length-mismatch',
        enters: ['fault-length-mismatch'],
        build: (): CompressHistory => ({ kind: 'fault', fault: 'short_none' }),
      },
      {
        name: 'fault-short-length',
        enters: ['fault-short-length'],
        build: (): CompressHistory => ({ kind: 'fault', fault: 'short_deflate' }),
      },
      {
        name: 'fault-ok-special',
        enters: ['fault-ok-special'],
        build: (): CompressHistory => ({ kind: 'fault', fault: 'gzip_valid_multimember' }),
      },
    ],
    fixed: ALL_COMPRESS_FAULTS.map((fault) => ({
      name: `fault-${fault}`,
      history: { kind: 'fault' as const, fault },
    })),
  },
  reached: (h) => {
    if (h.kind === 'roundtrip') {
      if (h.codec === 'none') return ['roundtrip-none']
      if (h.codec === 'zstd') return h.bytes.length === 0 ? ['roundtrip-empty-zstd'] : ['roundtrip-zstd']
      if (h.codec === 'deflate_raw') return ['roundtrip-deflate-raw']
      return ['roundtrip-gzip']
    }
    if (COMPRESS_OK_FAULTS.has(h.fault)) return ['fault-ok-special']
    if (COMPRESS_OVERFLOW_FAULTS.has(h.fault)) return ['fault-overflow']
    if (h.fault === 'short_none') return ['fault-length-mismatch']
    if (COMPRESS_SHORT_FAULTS.has(h.fault)) return ['fault-short-length']
    return ['fault-decompression-failed']
  },
  model: (h) => {
    if (h.kind === 'roundtrip') {
      return {
        ok: true as const,
        value: {
          roundtrip: h.bytes,
          gzipHeaderOk: true,
        },
      }
    }
    if (COMPRESS_OK_FAULTS.has(h.fault)) {
      return { ok: true as const, value: { passed: true } }
    }
    if (COMPRESS_OVERFLOW_FAULTS.has(h.fault)) {
      return { ok: false as const, errorKind: 'rtrp' as const, code: 'decompressed_overflow' }
    }
    if (h.fault === 'short_none') {
      return { ok: false as const, errorKind: 'rtrp' as const, code: 'length_mismatch' }
    }
    if (COMPRESS_SHORT_FAULTS.has(h.fault)) {
      return {
        ok: false as const,
        errorKind: 'rtrp' as const,
        code: 'decompressed_length_mismatch',
      }
    }
    return { ok: false as const, errorKind: 'rtrp' as const, code: 'decompression_failed' }
  },
  driver: (h, observe) => {
    const res = captureCall(() => {
      if (h.kind === 'roundtrip') {
        const raw = new Uint8Array(h.bytes)
        const compressed = compressPayload(raw, h.codec)
        const gzipHeaderOk =
          h.codec !== 'gzip' ||
          (compressed[4] === 0 &&
            compressed[5] === 0 &&
            compressed[6] === 0 &&
            compressed[7] === 0 &&
            compressed[9] === 255)
        const decompressed = decompressPayload(compressed, h.codec, raw.length)
        return { roundtrip: Array.from(decompressed), gzipHeaderOk }
      }

      const sample = new Uint8Array([0x61, 0x62, 0x63, 0x64])
      switch (h.fault) {
        case 'empty_deflate':
          decompressPayload(new Uint8Array(0), 'deflate_raw', 0)
          return { passed: true }
        case 'empty_gzip':
          decompressPayload(new Uint8Array(0), 'gzip', 0)
          return { passed: true }
        case 'empty_zstd':
          decompressPayload(new Uint8Array(0), 'zstd', 0)
          return { passed: true }
        case 'overflow_deflate': {
          const cmp = compressPayload(new Uint8Array(200).fill(0x41), 'deflate_raw')
          decompressPayload(cmp, 'deflate_raw', 100)
          return { passed: true }
        }
        case 'overflow_gzip_single': {
          const cmp = compressPayload(new Uint8Array(200).fill(0x41), 'gzip')
          decompressPayload(cmp, 'gzip', 100)
          return { passed: true }
        }
        case 'overflow_gzip_multimember': {
          const m1 = compressPayload(new Uint8Array(50).fill(0x41), 'gzip')
          const m2 = compressPayload(new Uint8Array(60).fill(0x42), 'gzip')
          const both = new Uint8Array([...m1, ...m2])
          decompressPayload(both, 'gzip', 100)
          return { passed: true }
        }
        case 'overflow_zstd_fcs': {
          // Compressed block (minKnownOutput=0) with FCS=32 and cap=16 -> ONLY FCS cap check catches it!
          inspectZstdSingleFrame(new Uint8Array(ZSTD_VALID_COMPRESSED_32B_NO_CKSUM), 16)
          return { passed: true }
        }
        case 'overflow_zstd_rle_unknown_fcs': {
          const blkHdr = 1 | (1 << 1) | (200 << 3)
          const frame = new Uint8Array([
            0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00,
            blkHdr & 0xff, (blkHdr >>> 8) & 0xff, (blkHdr >>> 16) & 0xff,
            0x41,
          ])
          decompressZstdBounded(frame, 100)
          return { passed: true }
        }
        case 'overflow_zstd_raw_unknown_fcs': {
          const blkHdr = 1 | (120 << 3)
          const frame = new Uint8Array(9 + 120)
          frame.set([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, blkHdr & 0xff, (blkHdr >>> 8) & 0xff, (blkHdr >>> 16) & 0xff])
          decompressZstdBounded(frame, 100)
          return { passed: true }
        }
        case 'overflow_zstd_stream_compressed': {
          decompressZstdBounded(new Uint8Array(ZSTD_UNKNOWN_FCS_COMPRESSED_32B), 16)
          return { passed: true }
        }
        case 'overflow_zstd_ns0_literals': {
          // !hasFcs, lbt=1 RLE literals regenSize=20, ns=0, cap=10 -> kills ns===0 checkZstdOutLimit deletion!
          const frame = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(1, 0, 20), 0x41, 0]))
          decompressZstdBounded(frame, 10)
          return { passed: true }
        }
        case 'overflow_zstd_seq_before_bad_offset': {
          // 2-sequence block (!hasFcs, cap=10): seq 1 emits 20B (overflows cap=10); seq 2 has offset>=1021 (> maxDist -> decompression_failed).
          // Original throws decompressed_overflow on seq 1; deleting checkZstdOutLimit hits seq 2 -> decompression_failed!
          const ofFreq = [16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16]
          const syms = new Uint8Array(32)
          let pos = 0
          for (let s = 0; s < ofFreq.length; s++) {
            for (let k = 0; k < ofFreq[s]!; k++) {
              syms[pos] = s
              pos = (pos + 23) & 31
            }
          }
          const ds = [16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 16]
          const bases = new Uint16Array(32)
          for (let i = 0; i < 32; i++) {
            const s = syms[i]!
            const ns = ds[s]!
            ds[s] = ns + 1
            bases[i] = (ns << 1) - 32
          }
          // Find a state st0 with syms[st0] === 0 whose transition bit leads to syms[st1] === 10:
          let st0 = 0
          let tBit = 0
          for (let i = 0; i < 32; i++) {
            if (syms[i] === 0) {
              const b = bases[i]!
              if (syms[b] === 10) {
                st0 = i
                tBit = 0
                break
              }
              if (syms[b + 1] === 10) {
                st0 = i
                tBit = 1
                break
              }
            }
          }
          const exactFrame = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
            ...zstdBlockBytes(1, 2, [
              ...zstdLitHdr(0, 0, 0),
              2,
              0x64, // LL=1 (RLE), OF=2 (FSE), ML=1 (RLE) -> (1<<6)|(2<<4)|(1<<2) = 0x64
              0, // LL RLE = 0
              ...zstdFseHeaderBytes(5, ofFreq),
              17, // ML RLE = 17 (ml = 20)
              ...zstdBackwardStream([[st0, 5], [tBit, 1], [0, 10]]),
            ]),
          ])
          decompressZstdBounded(exactFrame, 10)
          return { passed: true }
        }
        case 'overflow_zstd_trailing_literals': {
          // !hasFcs, cap=5, 5 literals 'ABCDE', 1 seq (ll=1, ml=3, off=1 -> totalOut=4 <= 5), remLit=4 -> 4+4=8 > 5!
          // Kills deleting checkZstdOutLimit(totalOut + remLit, ...)!
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 5), 65, 66, 67, 68, 69, 1, 0x54, 1, 0, 0, 0x01]),
          )
          decompressZstdBounded(frame, 5)
          return { passed: true }
        }
        case 'overflow_none_over_2m': {
          decompressPayload(TWO_MB_PLUS1_ZEROS, 'none', 2_097_153)
          return { passed: true }
        }
        case 'none_exact_2m_ok': {
          const out = decompressPayload(TWO_MB_ZEROS, 'none', 2_097_152)
          return { passed: out.length === 2_097_152 }
        }
        case 'short_none':
          decompressPayload(sample, 'none', 5)
          return { passed: true }
        case 'short_deflate': {
          const cmp = compressPayload(sample, 'deflate_raw')
          decompressPayload(cmp, 'deflate_raw', 5)
          return { passed: true }
        }
        case 'short_gzip': {
          const cmp = compressPayload(sample, 'gzip')
          decompressPayload(cmp, 'gzip', 5)
          return { passed: true }
        }
        case 'short_zstd': {
          const cmp = encodeZstdRawFrame(sample)
          decompressPayload(cmp, 'zstd', 5)
          return { passed: true }
        }
        case 'trailing_deflate': {
          const cmp = compressPayload(sample, 'deflate_raw')
          decompressPayload(new Uint8Array([...cmp, 0x00]), 'deflate_raw', sample.length)
          return { passed: true }
        }
        case 'trailing_gzip': {
          const cmp = compressPayload(sample, 'gzip')
          decompressPayload(new Uint8Array([...cmp, 0x00]), 'gzip', sample.length)
          return { passed: true }
        }
        case 'trailing_zstd': {
          // Two back-to-back empty last blocks (12 bytes): kills if (lastBlock) throw!
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00]),
            10,
          )
          return { passed: true }
        }
        case 'corrupt_deflate':
          inflateRawBounded(new Uint8Array([0xff, 0xff, 0xff]), 100)
          return { passed: true }
        case 'gzip_truncated_hdr':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08]), 100)
          return { passed: true }
        case 'gzip_bad_magic0': {
          const g = compressPayload(sample, 'gzip')
          g[0] = 0x00
          gunzipBounded(g, 100)
          return { passed: true }
        }
        case 'gzip_bad_magic1': {
          const g = compressPayload(sample, 'gzip')
          g[1] = 0x00
          gunzipBounded(g, 100)
          return { passed: true }
        }
        case 'gzip_bad_cm': {
          const g = compressPayload(sample, 'gzip')
          g[2] = 0x09
          gunzipBounded(g, 100)
          return { passed: true }
        }
        case 'gzip_reserved_flg': {
          const g = compressPayload(sample, 'gzip')
          g[3] = 0x20
          gunzipBounded(g, 100)
          return { passed: true }
        }
        case 'gzip_fextra_ok': {
          const g = buildCustomGzip(sample, { fextra: new Uint8Array([1, 2, 3]) })
          const gEmpty = buildCustomGzip(new Uint8Array(0), { fextra: new Uint8Array([1, 2, 3]) })
          const out = gunzipBounded(g, 10)
          const outEmpty = gunzipBounded(gEmpty, 10)
          return { passed: out.length === sample.length && outEmpty.length === 0 }
        }
        case 'gzip_fextra_trunc_len':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 255, 0x01]), 10)
          return { passed: true }
        case 'gzip_fextra_trunc_data':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 255, 0x05, 0x00, 1]), 10)
          return { passed: true }
        case 'gzip_fname_ok': {
          const g = buildCustomGzip(sample, { fname: new Uint8Array([0x61, 0x62]) })
          const out = gunzipBounded(g, 10)
          return { passed: out.length === sample.length }
        }
        case 'gzip_fname_unterm':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 255, 0x61, 0x62]), 10)
          return { passed: true }
        case 'gzip_fname_wrap_exploit':
          // 20+ byte unterminated FNAME buffer (10B header + 16 non-zero bytes, no NUL).
          gunzipBounded(
            new Uint8Array([
              0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 255,
              ...new Array<number>(16).fill(0x61),
            ]),
            10,
          )
          return { passed: true }
        case 'gzip_fcomment_ok': {
          const g = buildCustomGzip(sample, { fcomment: new Uint8Array([0x63, 0x64]) })
          const out = gunzipBounded(g, 10)
          return { passed: out.length === sample.length }
        }
        case 'gzip_fcomment_unterm':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x10, 0, 0, 0, 0, 0, 255, 0x63]), 10)
          return { passed: true }
        case 'gzip_fhcrc_ok': {
          const g = buildCustomGzip(sample, { fhcrc: true })
          const gEmpty = buildCustomGzip(new Uint8Array(0), { fhcrc: true })
          const gPlainEmpty = compressPayload(new Uint8Array(0), 'gzip')
          const out = gunzipBounded(g, 10)
          const outEmpty = gunzipBounded(gEmpty, 10)
          const outPlainEmpty = gunzipBounded(gPlainEmpty, 10)
          return { passed: out.length === sample.length && outEmpty.length === 0 && outPlainEmpty.length === 0 }
        }
        case 'gzip_fhcrc_trunc':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x02, 0, 0, 0, 0, 0, 255, 0x00]), 10)
          return { passed: true }
        case 'gzip_fhcrc_bad': {
          const g = buildCustomGzip(sample, { fhcrc: true, corruptHcrc: true })
          gunzipBounded(g, 10)
          return { passed: true }
        }
        case 'gzip_trunc_trailer': {
          const g = compressPayload(sample, 'gzip')
          gunzipBounded(g.subarray(0, g.length - 2), 10)
          return { passed: true }
        }
        case 'gzip_bad_crc': {
          const g = compressPayload(sample, 'gzip')
          g[g.length - 8]! ^= 1
          gunzipBounded(g, 10)
          return { passed: true }
        }
        case 'gzip_bad_isize': {
          const g = compressPayload(sample, 'gzip')
          g[g.length - 4]! ^= 1
          gunzipBounded(g, 10)
          return { passed: true }
        }
        case 'gzip_valid_multimember': {
          const m1 = compressPayload(new Uint8Array([1, 2]), 'gzip')
          const m2 = compressPayload(new Uint8Array([3, 4, 5]), 'gzip')
          const out = decompressPayload(new Uint8Array([...m1, ...m2]), 'gzip', 5)
          return { passed: out.length === 5 && out[0] === 1 && out[4] === 5 }
        }
        case 'zstd_short_magic':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00]), 10)
          return { passed: true }
        case 'zstd_min_9b_ok': {
          const info = inspectZstdSingleFrame(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00]),
            10,
          )
          return { passed: info.frameContentSize === 0n && info.windowSize === 0n && info.expectedChecksum === null }
        }
        case 'zstd_bad_magic0':
          inspectZstdSingleFrame(new Uint8Array([0x00, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_bad_magic1':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0x00, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_bad_magic2':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x00, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_bad_magic3':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0x00, 0x20, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_reserved_bit':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x28, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_dict_id':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x21, 0x00, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_trunc_wd':
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00]), 10)
          return { passed: true }
        case 'zstd_window_log_22_ok': {
          // exponent = 12 => 1 << (10+12) = 4 MiB exact (wd = 12 << 3 = 0x60), single raw block of 2 bytes.
          // Also verifies decompressZstdBounded with !hasFcs and cap=100 > totalOut=2 (kills hasFcs && -> ||!).
          const blkHdr = 1 | (2 << 3)
          const frame = new Uint8Array([
            0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x60,
            blkHdr & 0xff, (blkHdr >>> 8) & 0xff, (blkHdr >>> 16) & 0xff,
            0x41, 0x42,
          ])
          const out = decompressPayload(frame, 'zstd', 2)
          const outBigCap = decompressZstdBounded(frame, 100)
          return {
            passed:
              out.length === 2 &&
              out[0] === 0x41 &&
              out[1] === 0x42 &&
              outBigCap.length === 2,
          }
        }
        case 'zstd_window_log_23_fail': {
          // exponent = 13 => 8 MiB > 4 MiB (wd = 13 << 3 = 0x68), valid empty block after header so only window check rejects!
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x68, 0x01, 0x00, 0x00]), 10)
          return { passed: true }
        }
        case 'zstd_fcs2_trunc':
          // !singleSegment (pos=6) + fcsFlag=2 needs 4 bytes (total 10), provide 9 bytes -> pos + 4 > 9!
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x00, 0x00, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_fcs3_trunc':
          // singleSegment (pos=5) + fcsFlag=3 needs 8 bytes (total 13), provide 12 bytes -> pos + 8 > 12!
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xe0, 0, 0, 0, 0, 0, 0, 0]), 10)
          return { passed: true }
        case 'zstd_fcs3_ok': {
          // fcsFlag=3 (8-byte FCS = 2), singleSegment=1 (fhd=0xe0), raw block of 2 bytes
          const blkHdr = 1 | (2 << 3)
          const frame = new Uint8Array([
            0x28, 0xb5, 0x2f, 0xfd, 0xe0,
            2, 0, 0, 0, 0, 0, 0, 0,
            blkHdr & 0xff, (blkHdr >>> 8) & 0xff, (blkHdr >>> 16) & 0xff,
            0x31, 0x32,
          ])
          const out = decompressPayload(frame, 'zstd', 2)
          return { passed: out.length === 2 && out[0] === 0x31 && out[1] === 0x32 }
        }
        case 'zstd_trunc_blk_hdr':
          // 9-byte frame where fcsFlag=1 takes 2 bytes (pos=7, FCS=256), leaving only 2 bytes (< 3) for block header!
          inspectZstdSingleFrame(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x60, 0x00, 0x00, 0x01, 0x00]), 300)
          return { passed: true }
        case 'zstd_missing_last_block':
          // Valid non-last empty raw block ending at exact EOF (lastBlock=0, pos===blockEnd)!
          decompressZstdBounded(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x00, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_reserved_blk_type':
          // FCS=0 so bypassing blockType===3 would decode blockSize=0 and succeed -> kills if-false!
          decompressZstdBounded(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x07, 0x00, 0x00]), 10)
          return { passed: true }
        case 'zstd_blk_over_max': {
          // !singleSegment, wd=0x00 (maxBlockSize=1024), RLE blockSize=1025, cap=2048 -> bypassing check succeeds!
          const blkHdr = 1 | (1 << 1) | (1025 << 3)
          decompressZstdBounded(
            new Uint8Array([
              0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00,
              blkHdr & 0xff, (blkHdr >>> 8) & 0xff, (blkHdr >>> 16) & 0xff,
              0x41,
            ]),
            2048,
          )
          return { passed: true }
        }
        case 'zstd_trunc_raw_blk': {
          // !hasFcs, cap=2, blockSize=4, only 2 bytes present: if-false hits checkZstdOutLimit -> decompressed_overflow!
          const blkHdr = 1 | (4 << 3)
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, blkHdr & 0xff, 0, 0, 1, 2]),
            2,
          )
          return { passed: true }
        }
        case 'zstd_trunc_rle_blk': {
          const blkHdr = 1 | (1 << 1) | (4 << 3)
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x04, blkHdr & 0xff, 0, 0]),
            10,
          )
          return { passed: true }
        }
        case 'zstd_trunc_cmp_blk': {
          // !hasFcs, checksum=1 (fhd=0x04), blockSize=3, 1 body byte (lbt=1, regenSize=5 => 0x29),
          // 4 checksum bytes [0x41, 0x00, 0x00, 0x00], cap=2: if-false reads into checksum and throws decompressed_overflow!
          const blkHdr = 1 | (2 << 1) | (3 << 3)
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00, blkHdr & 0xff, 0, 0, 0x29, 0x41, 0x00, 0x00, 0x00]),
            2,
          )
          return { passed: true }
        }
        case 'zstd_valid_cmp_blk_no_cksum': {
          const out = decompressPayload(new Uint8Array(ZSTD_VALID_COMPRESSED_32B_NO_CKSUM), 'zstd', 32)
          return { passed: out.length === 32 && out[0] === 0x61 && out[31] === 0x64 }
        }
        case 'zstd_trunc_cksum': {
          const cmp = encodeZstdRawFrame(sample)
          decompressZstdBounded(cmp.subarray(0, cmp.length - 1), 10)
          return { passed: true }
        }
        case 'zstd_bad_cksum': {
          const cmp = encodeZstdRawFrame(sample)
          cmp[cmp.length - 1]! ^= 1
          decompressPayload(cmp, 'zstd', sample.length)
          return { passed: true }
        }
        case 'zstd_fcs_actual_mismatch': {
          const blkHdr = 1 | (4 << 3)
          const frame = new Uint8Array([
            0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x05,
            blkHdr & 0xff, 0, 0,
            0x61, 0x62, 0x63, 0x64,
          ])
          decompressZstdBounded(frame, 10)
          return { passed: true }
        }
        case 'zstd_corrupt_cmp_blk': {
          // Valid 1-sequence RLE block with reserved scm bit 0 set (0x55 instead of 0x54):
          // if (scm & 0x03) !== 0 is bypassed, it decodes cleanly and succeeds -> kills if-false!
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 1), 0x41, 1, 0x55, 1, 0, 0, 0x01]),
          )
          decompressZstdBounded(frame, 16)
          return { passed: true }
        }
        case 'zstd_255_raw': {
          const raw = new Uint8Array(255)
          for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 255)
          return { passed: cmp[4] === 0x24 && dec.length === 255 && dec[254] === 254 }
        }
        case 'zstd_256_raw': {
          const raw = new Uint8Array(256)
          for (let i = 0; i < raw.length; i++) raw[i] = i & 0xff
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 256)
          return { passed: cmp[4] === 0x64 && dec.length === 256 && dec[255] === 255 }
        }
        case 'zstd_65791_raw': {
          const raw = new Uint8Array(65_791).fill(0x33)
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 65_791)
          return { passed: cmp[4] === 0x64 && dec.length === 65_791 && dec[65_790] === 0x33 }
        }
        case 'zstd_65792_rle': {
          const raw = new Uint8Array(65_792).fill(0x77)
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 65_792)
          return { passed: cmp[4] === 0xa4 && dec.length === 65_792 && dec[65_791] === 0x77 }
        }
        case 'zstd_exact_128k_rle': {
          const raw = new Uint8Array(131_072).fill(0x44)
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 131_072)
          return { passed: dec.length === 131_072 && dec[0] === 0x44 && dec[131_071] === 0x44 }
        }
        case 'zstd_multiblock_132k': {
          const raw = new Uint8Array(132_000).fill(0x55)
          raw[131_500] = 0x56
          const cmp = encodeZstdRawFrame(raw)
          const dec = decompressPayload(cmp, 'zstd', 132_000)
          return {
            passed:
              dec.length === 132_000 &&
              dec[0] === 0x55 &&
              dec[131_500] === 0x56 &&
              xxh64Low32(raw) === xxh64Low32(dec),
          }
        }
        case 'zstd_rle_len3_raw': {
          const raw = new Uint8Array([0x22, 0x22, 0x22])
          const cmp = encodeZstdRawFrame(raw)
          const blkType = (cmp[6]! >>> 1) & 0x03
          const dec = decompressPayload(cmp, 'zstd', 3)
          return { passed: blkType === 0 && dec.length === 3 && dec[2] === 0x22 }
        }
        case 'zstd_rle_len4_rle': {
          const raw = new Uint8Array([0x22, 0x22, 0x22, 0x22])
          const cmp = encodeZstdRawFrame(raw)
          const blkType = (cmp[6]! >>> 1) & 0x03
          const dec = decompressPayload(cmp, 'zstd', 4)
          return { passed: blkType === 1 && dec.length === 4 && dec[3] === 0x22 }
        }
        case 'zstd_trunc_fcs_vs_overflow': {
          // Exact header-EOF with FCS = 500 > cap = 10 (pos + fcsSize === blockEnd): MUST throw decompression_failed, not overflow!
          // Also covers Challenger 1 A1/A2 and Reviewer 2 10-byte truncated 8B FCS.
          const cases = [
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xc0, 0x00, 0x00, 0x01, 0x00]),
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x00, 0x00, 0x01, 0x00]),
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xe0, 0xff, 0xff, 0xff, 0xff, 0x01]),
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x80, 0x00, 0xf4, 0x01, 0x00, 0x00]),
          ]
          for (const frame of cases) {
            try {
              inspectZstdSingleFrame(frame, 10)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') {
                throw err
              }
            }
          }
          throw new RtrpError('decompression_failed', 'all truncated fcs cases rejected')
        }
        case 'zstd_trunc_rle_vs_overflow':
          // Challenger 1 A3: 9-byte RLE frame missing literal byte (blockSize=200 > cap=100) -> decompression_failed!
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x43, 0x06, 0x00]),
            100,
          )
          return { passed: true }
        case 'zstd_single_segment_window_exact_4m_ok': {
          // singleSegment=1, fcsFlag=2, FCS = 4_194_304 (exact 4 MiB cap):
          // Passes when cap=6_000_000, AND throws decompressed_overflow (NOT decompression_failed) when cap=100!
          const frame4m = new Uint8Array([
            0x28, 0xb5, 0x2f, 0xfd, 0xa0, 0x00, 0x00, 0x40, 0x00, 0x01, 0x00, 0x00,
          ])
          const info = inspectZstdSingleFrame(frame4m, 6_000_000)
          let overflowCode = ''
          try {
            inspectZstdSingleFrame(frame4m, 100)
          } catch (err) {
            if (err instanceof RtrpError) overflowCode = err.code
          }
          return {
            passed:
              info.windowSize === 4_194_304n &&
              info.frameContentSize === 4_194_304n &&
              overflowCode === 'decompressed_overflow',
          }
        }
        case 'zstd_single_segment_window_over_4m': {
          // Challenger 1 Defect 5: singleSegment=1, FCS = 4_194_305 & 5_000_000 (> 4 MiB) with cap = 100
          // MUST throw decompression_failed (windowSize check BEFORE FCS > cap)!
          const cases = [
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0xa0, 0x01, 0x00, 0x40, 0x00, 0x01, 0x00, 0x00]),
            hexToBytes('28b52ffda0404b4c00010000'),
          ]
          for (const frame of cases) {
            try {
              inspectZstdSingleFrame(frame, 100)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all over-4m single-segment cases rejected')
        }
        case 'zstd_cmp_blk_zero_seq_trailing_garbage':
          // Challenger 1 4a: Compressed_Block with 4 raw literals, ns=0, plus 3 trailing garbage bytes deadbe.
          decompressZstdBounded(
            new Uint8Array([
              0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x4d, 0x00, 0x00,
              0x20, 0x7e, 0x00, 0x01, 0x42, 0x00, 0xde, 0xad, 0xbe,
            ]),
            100,
          )
          return { passed: true }
        case 'zstd_cmp_blk_missing_seq_byte': {
          const blkHdr = 1 | (2 << 1) | (2 << 3)
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x10, blkHdr & 0xff, 0, 0, 0x08, 0x41]),
            20,
          )
          return { passed: true }
        }
        case 'zstd_cmp_blk_lit_formats_ok': {
          // Decode every RFC 8878 Literals_Block_Type (0,1,2,3) x Size_Format (0,1,2,3) end-to-end!
          const wrap1 = (body: readonly number[], wd = 0x40): Uint8Array =>
            zstdFrameBytes(0x00, [wd], zstdBlockBytes(1, 2, body))

          // lbt=0 raw literals: sf=0 (4B), sf=1 (18B), sf=3 (4114B)
          const r0 = decompressZstdBounded(wrap1([...zstdLitHdr(0, 0, 4), 1, 2, 3, 4, 0]), 65_536)
          const r1 = decompressZstdBounded(
            wrap1([...zstdLitHdr(0, 1, 18), ...new Array<number>(18).fill(0x21), 0]),
            65_536,
          )
          const r3 = decompressZstdBounded(
            wrap1([...zstdLitHdr(0, 3, 4114), ...new Array<number>(4114).fill(0x22), 0]),
            65_536,
          )

          // lbt=1 RLE literals: sf=0 (4B), sf=1 (1024B exact maxBlockSize on wd=0x00), sf=3 (4114B)
          const rle0 = decompressZstdBounded(wrap1([...zstdLitHdr(1, 0, 4), 0x33, 0]), 65_536)
          const rle1 = decompressZstdBounded(wrap1([...zstdLitHdr(1, 1, 1024), 0x41, 0], 0x00), 1024)
          const rle3 = decompressZstdBounded(wrap1([...zstdLitHdr(1, 3, 4114), 0x44, 0]), 65_536)

          // lbt=2 direct Huffman weights: sym 0 (wt=1 -> bit 0), sym 1 (inferred wt=1 -> bit 1).
          const dirH = zstdDirectHuffHeader([1]) // [0x80, 0x10] (hb=128, kills hb < 128 -> <=!)
          // sf=0 1-stream: 4 symbols [0, 1, 0, 1] -> backward read order bits [0, 1, 0, 1]
          const h1s = zstdBackwardStream([[0, 1], [1, 1], [0, 1], [1, 1]])
          const hSf0 = decompressZstdBounded(
            wrap1([...zstdLitHdr(2, 0, 4, dirH.length + h1s.length), ...dirH, ...h1s, 0]),
            65_536,
          )
          // sf=1 4-stream: exact minimum outLen=6 (q=2,2,2,0) AND outLen=7 (q=2,2,2,1 with non-zero stream 4!)
          const st2a = zstdBackwardStream([[0, 1], [1, 1]]) // [0, 1]
          const st2b = zstdBackwardStream([[1, 1], [0, 1]]) // [1, 0]
          const st1One = zstdBackwardStream([[1, 1]]) // [1]
          const st0 = zstdBackwardStream([]) // empty 0-symbol stream [0x01]
          const h4Min = zstd4StreamPayload(st2a, st2b, st2a, st0)
          const hSf1 = decompressZstdBounded(
            wrap1([...zstdLitHdr(2, 1, 6, dirH.length + h4Min.length), ...dirH, ...h4Min, 0]),
            65_536,
          )
          const h4Len7 = zstd4StreamPayload(st2a, st2b, st2a, st1One)
          const hSf1Len7 = decompressZstdBounded(
            wrap1([...zstdLitHdr(2, 1, 7, dirH.length + h4Len7.length), ...dirH, ...h4Len7, 0]),
            65_536,
          )
          // sf=2 4-stream (14-bit sizes, regenSize=1024 -> q=256 per stream -> 33B per stream)
          const st256 = new Array<number>(33).fill(0)
          st256[32] = 0x01 // 256 zero bits -> 256 zeros
          const h4Sf2 = zstd4StreamPayload(st256, st256, st256, st256)
          const hSf2 = decompressZstdBounded(
            wrap1([...zstdLitHdr(2, 2, 1024, dirH.length + h4Sf2.length), ...dirH, ...h4Sf2, 0], 0x00),
            1024,
          )
          // sf=3 4-stream (18-bit sizes, regenSize=16420 = 0x4024 -> byte 1 = 0x02 !== 0! q=4105 -> 514B per stream)
          const st4105 = new Array<number>(514).fill(0)
          st4105[513] = 0x02 // 4105 zero bits
          const h4Sf3 = zstd4StreamPayload(st4105, st4105, st4105, st4105)
          const hSf3 = decompressZstdBounded(
            wrap1([...zstdLitHdr(2, 3, 16_420, dirH.length + h4Sf3.length), ...dirH, ...h4Sf3, 0]),
            20_000,
          )

          // lbt=3 treeless 1-stream & 4-stream reusing prior huffTable across blocks!
          const twoBlk = zstdFrameBytes(
            0x00,
            [0x40],
            [
              ...zstdBlockBytes(0, 2, [
                ...zstdLitHdr(2, 0, 4, dirH.length + h1s.length),
                ...dirH,
                ...h1s,
                0,
              ]),
              ...zstdBlockBytes(0, 2, [...zstdLitHdr(3, 0, 4, h1s.length), ...h1s, 0]),
              ...zstdBlockBytes(1, 2, [...zstdLitHdr(3, 1, 6, h4Min.length), ...h4Min, 0]),
            ],
          )
          const treelessOut = decompressZstdBounded(twoBlk, 64)

          return {
            passed:
              r0.length === 4 &&
              r1.length === 18 &&
              r3.length === 4114 &&
              rle0.length === 4 &&
              rle0[3] === 0x33 &&
              rle1.length === 1024 &&
              rle3.length === 4114 &&
              hSf0.length === 4 &&
              hSf0[0] === 0 &&
              hSf0[1] === 1 &&
              hSf0[3] === 1 &&
              hSf1.length === 6 &&
              hSf1[0] === 0 &&
              hSf1[1] === 1 &&
              hSf1[2] === 1 &&
              hSf1[5] === 1 &&
              hSf1Len7.length === 7 &&
              hSf1Len7[1] === 1 &&
              hSf1Len7[6] === 1 &&
              hSf2.length === 1024 &&
              hSf3.length === 16_420 &&
              treelessOut.length === 14 &&
              treelessOut[5] === 1 &&
              treelessOut[10] === 1,
          }
        }
        case 'zstd_cmp_blk_rle_lit_over_max': {
          // windowSize=1024 (maxBlockSize=1024), lbt=1 sf=1 regenSize=1025 (> maxBlockSize) -> decompression_failed!
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x25, 0x00, 0x00, 0x15, 0x40, 0x41, 0x00]),
            2048,
          )
          return { passed: true }
        }
        case 'zstd_cmp_blk_empty_and_zero_lit_huff_ok': {
          // 1. Minimal valid RFC 8878 §3.1.1.2.2 blockType=2, blockSize=2 ([0x00, 0x00]: 0 raw lits + 0 seqs) -> valid 0 bytes!
          //    Kills blockSize < 2 -> blockSize <= 2 and if-true!
          const minCmp = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0x00]))
          const out0 = decompressZstdBounded(minCmp, 10)
          // 2. lbt=2, sf=0, regenSize=0, valid direct Huffman tree + 1-byte sentinel 0x01 -> valid 0 bytes!
          const dirH = zstdDirectHuffHeader([1])
          const body = [...zstdLitHdr(2, 0, 0, dirH.length + 1), ...dirH, 0x01, 0x00]
          const zeroLit = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, body))
          const out1 = decompressZstdBounded(zeroLit, 10)
          return { passed: out0.length === 0 && out1.length === 0 }
        }
        case 'zstd_cmp_blk_size_lt2': {
          // Challenger 1 Iter 3 Defect 1 (RFC 8878 §3.1.1.2.2): blockType=2 with blockSize < 2 (0 or 1) MUST be rejected!
          const cases: readonly Uint8Array[] = [
            hexToBytes('28b52ffd2000050000'), // 1a: singleSegment=1, FCS=0, blockType=2, blockSize=0
            hexToBytes('28b52ffd00000400001100007b7d'), // 1b: non-last blockType=2, blockSize=0 before raw "{}"
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [])), // noFcs last blockType=2, blockSize=0
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00])), // blockType=2, blockSize=1 (lbt=0)
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x0e])), // blockType=2, blockSize=1 (lbt=2, sf=3)
          ]
          for (const frame of cases) {
            try {
              decompressZstdBounded(frame, 16)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all compressed blockSize < 2 cases rejected')
        }
        case 'zstd_ns_2byte_zero_ok': {
          // RFC 8878 §3.1.1.3.2.1: 2-byte zero sequence count [0x80, 0x00] decodes to ns = 0!
          // 1. C1a exact counterexample (bare [0x80, 0x00] with raw literals "{}") -> "{}"
          const outC1a = decompressZstdBounded(hexToBytes('28b52ffd00002d0000107b7d8000'), 16)
          // 2. Zero-literal bare [0x80, 0x00] -> ""
          const outZeroLit = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0x80, 0x00])),
            16,
          )
          // 3. Valid bare [0x80, 0x00] preserves prior Repeat_Mode sequence tables across blocks
          const outPreserveRep = new TextDecoder().decode(
            decompressZstdBounded(
              zstdFrameBytes(0x00, [0x00], [
                ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
                ...zstdBlockBytes(0, 2, [0x00, 0x01, 0x54, 0, 0, 0, 0x01]),
                ...zstdBlockBytes(0, 2, [0x10, 0x7b, 0x7d, 0x80, 0x00]),
                ...zstdBlockBytes(1, 2, [0x00, 0x01, 0xfc, 0x01]),
              ]),
              32,
            ),
          )
          // 4. 2-byte ns=255 ([0x80, 0xff]) & ns=256 ([0x81, 0x00]) — kills (ns - 128) << 8 -> >> 8!
          const outNs255 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x40], [
              ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
              ...zstdBlockBytes(1, 2, [0x00, 0x80, 0xff, 0x54, 0, 0, 0, 0x01]),
            ]),
            1024,
          )
          const outNs256 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x40], [
              ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
              ...zstdBlockBytes(1, 2, [0x00, 0x81, 0x00, 0x54, 0, 0, 0, 0x01]),
            ]),
            1024,
          )
          return {
            passed:
              outC1a.length === 2 &&
              outC1a[0] === 0x7b &&
              outC1a[1] === 0x7d &&
              outZeroLit.length === 0 &&
              outPreserveRep === 'ABCDABC{}}}}' &&
              outNs255.length === 769 &&
              outNs256.length === 772,
          }
        }
        case 'zstd_ns_2byte_zero_and_trunc_errors': {
          // Challenger 1 Iter 4 C1b/C1c/C1d/C1e/C1f:
          // - Corrupt [0x80, 0x00] + trailing fake tables/sentinel (C1b, C1c, C1d)
          // - Cross-block Repeat_Mode table state poisoning via [0x80, 0x00] (C1e + bare [0x80, 0x00] before Repeat)
          // - Truncated multi-byte ns headers [0x80], [0xff], [0xff, 0x00], [0xff, 0x00, 0x00], [0xff, 0x00, 0x00, 0x54]
          //   both at last-block EOF (blockEndPos === compressed.length) and non-last-block (blockEndPos < compressed.length)
          const cases: readonly Uint8Array[] = [
            // C1b: [0x80, 0x00] + fake RLE tables & sentinel
            hexToBytes('28b52ffd0000550000107b7d80005400000001'),
            // C1c: [0x80, 0x00] + predefined scm=0x00 + 17 zero bits + sentinel 0x02
            zstdFrameBytes(
              0x00,
              [0x00],
              zstdBlockBytes(1, 2, [0x10, 0x7b, 0x7d, 0x80, 0x00, 0x00, 0x00, 0x00, 0x02]),
            ),
            // C1d: zero literals + [0x80, 0x00] + fake RLE tables & sentinel
            zstdFrameBytes(
              0x00,
              [0x00],
              zstdBlockBytes(1, 2, [0x00, 0x80, 0x00, 0x54, 0x00, 0x00, 0x00, 0x01]),
            ),
            // C1e: cross-block Repeat_Mode table state poisoning via [0x80, 0x00]
            hexToBytes('28b52ffd00002000004142434444000000800054000000012500000001fc01'),
            // C1e bare: bare [0x80, 0x00] must NOT initialize Repeat_Mode tables for a subsequent Repeat block
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
              ...zstdBlockBytes(0, 2, [0x00, 0x80, 0x00]),
              ...zstdBlockBytes(1, 2, [0x00, 0x01, 0xfc, 0x01]),
            ]),
            // C1f (last-block): truncated [0x80], [0xff], [0xff, 0x00], [0xff, 0x00, 0x00], [0xff, 0x00, 0x00, 0x54]
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0x80])),
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0xff])),
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0xff, 0x00])),
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0xff, 0x00, 0x00])),
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [0x00, 0xff, 0x00, 0x00, 0x54])),
            // C1f (non-last-block followed by valid raw block "AB" or leading 0x00 byte)
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 2, [0x00, 0x80]),
              ...zstdBlockBytes(1, 0, [0x41, 0x42]),
            ]),
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 2, [0x00, 0x80]),
              ...zstdBlockBytes(0, 0, []),
              ...zstdBlockBytes(1, 0, [0x41, 0x42]),
            ]),
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 2, [0x00, 0xff]),
              ...zstdBlockBytes(1, 0, [0x41, 0x42]),
            ]),
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 2, [0x00, 0xff, 0x00]),
              ...zstdBlockBytes(1, 0, [0x41, 0x42]),
            ]),
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 2, [0x00, 0xff, 0x00, 0x00, 0x54]),
              ...zstdBlockBytes(1, 0, [0x41, 0x42]),
            ]),
          ]
          for (const frame of cases) {
            try {
              decompressZstdBounded(frame, 64)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all 2-byte zero and truncated ns cases rejected')
        }
        case 'zstd_huff_fse_255_weights_and_maxbits11_ok': {
          // 1. Valid 255-weight (256-symbol uniform 8-bit) FSE Huffman stream!
          // FSE table al=5 with freqs=[16, 16]: sym 0 (weight 0) and sym 1 (weight 1) each have 16 states (nb=1).
          // 255 weights of 1 => wes=255, maxBits=8, rem=1 => wt[255]=1 (all 256 symbols get 8-bit codes, rankCount[8]=256!).
          const fse1Freqs = [16, 16]
          const fse1Hdr = zstdFseHeaderBytes(5, fse1Freqs)
          const sym1States = new Set<number>()
          let p5 = 0
          const syms5 = new Uint8Array(32)
          for (let s = 0; s < fse1Freqs.length; s++) {
            for (let k = 0; k < fse1Freqs[s]!; k++) {
              syms5[p5] = s
              p5 = (p5 + 23) & 31
            }
          }
          const dstate5 = [16, 16]
          const base5 = new Uint16Array(32)
          for (let i = 0; i < 32; i++) {
            const s = syms5[i]!
            const ns = dstate5[s]!
            dstate5[s] = ns + 1
            base5[i] = (ns << 1) - 32
            if (s === 1) sym1States.add(i)
          }
          const nextSym1 = new Map<number, readonly [number, number]>()
          for (const st of sym1States) {
            const b = base5[st]!
            if (sym1States.has(b)) nextSym1.set(st, [0, b])
            else if (sym1States.has(b + 1)) nextSym1.set(st, [1, b + 1])
          }
          let stA = -1
          for (const cand of nextSym1.keys()) {
            let cur = cand
            let ok = true
            for (let step = 0; step < 130; step++) {
              const nx = nextSym1.get(cur)
              if (nx === undefined) {
                ok = false
                break
              }
              cur = nx[1]
            }
            if (ok) {
              stA = cand
              break
            }
          }
          const ops255: [number, number][] = [
            [stA, 5],
            [stA, 5],
          ]
          let c1 = stA
          let c2 = stA
          for (let w = 0; w < 253; w++) {
            const [bit, nxt] = nextSym1.get(c1)!
            ops255.push([bit, 1])
            c1 = c2
            c2 = nxt
          }
          const fse255Stream = zstdBackwardStream(ops255)
          const fse1Block = [fse1Hdr.length + fse255Stream.length, ...fse1Hdr, ...fse255Stream]
          // Decode 2 literals [0, 255]: sym 0 = code 0 (8 bits), sym 255 = code 255 (8 bits).
          const lit256Stream = zstdBackwardStream([[0, 8], [255, 8]])
          const frame255 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [
              ...zstdLitHdr(2, 0, 2, fse1Block.length + lit256Stream.length),
              ...fse1Block,
              ...lit256Stream,
              0,
            ]),
          )
          const out255 = decompressZstdBounded(frame255, 16)

          // 2. Exact 2*al-bit (10 bits for al=5) FSE Huffman stream (2 weights: kills fpos < epos + btr1 * 2 -> <=!):
          // With fse1Freqs=[16,16], stA emits weight 1 -> 2 weights [1, 1] -> wes=2, maxBits=2, rem=2 -> wt[2]=2 (bits: [2, 2, 1]).
          const fseExact10 = zstdBackwardStream([[stA, 5], [stA, 5]])
          const fse2Block = [fse1Hdr.length + fseExact10.length, ...fse1Hdr, ...fseExact10]
          // sym 2 has 1-bit code (0), sym 0 has 2-bit code (2=10), sym 1 has 2-bit code (3=11): wait: rank 2 starts at 0..1, rank 1 at 2..3!
          // In Zstd Huffman canonical order (largest bits first): b=2 -> idx 0(sym0), 1(sym1); b=1 -> idx 2..3(sym2).
          // So code 00 -> sym 0, code 01 -> sym 1, code 1 -> sym 2!
          const lit3Stream = zstdBackwardStream([[0, 2], [1, 2], [1, 1]])
          const frameExact10 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [
              ...zstdLitHdr(2, 0, 3, fse2Block.length + lit3Stream.length),
              ...fse2Block,
              ...lit3Stream,
              0,
            ]),
          )
          const outExact10 = decompressZstdBounded(frameExact10, 16)

          // 3. Direct Huffman weights with exact wt=11, maxBits=11 AND a zero-weight symbol AFTER a non-zero symbol!
          //    weights = [11, 0, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]: wes=2047, maxBits=11, rem=1 -> wt[12]=1.
          //    s=0 (bits=1, code 1) is filled BEFORE s=1 (bits=0) -> kills if (b !== 0) -> true!
          const wMax11 = zstdDirectHuffHeader([11, 0, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1])
          // sym 0 has bits=1 (code 1), sym 11 has bits=11 (code 0), sym 12 has bits=11 (code 1):
          const lit11Stream = zstdBackwardStream([[0, 11], [1, 1]])
          const frameMax11 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [
              ...zstdLitHdr(2, 0, 2, wMax11.length + lit11Stream.length),
              ...wMax11,
              ...lit11Stream,
              0,
            ]),
          )
          const outMax11 = decompressZstdBounded(frameMax11, 16)

          // 4. Genuine libzstd-accepted Huffman FSE table exercising exact maxSym=11 (freqs[11]=-1 -> state 31 emits wt=11!):
          //    hw = [11, 8, 9, 6, 7, 4, 5, 2, 3, 10, 1] + implied 1 -> wes=2047, rem=1, maxBits=11, rankCount[11]=2!
          //    Kills new Int16Array(maxSym + 1) -> maxSym - 1 AND validates rankCount[maxBits] !== 0 on FSE maxBits=11!
          const freqs11 = [6, 1, 1, 1, 1, 1, 1, 1, 1, 1, 16, -1]
          const syms11 = new Uint8Array(32)
          let p11 = 0
          let hi11 = 31
          for (let s = 0; s < freqs11.length; s++) {
            const f = freqs11[s]!
            if (f === -1) {
              syms11[hi11--] = s
            } else {
              for (let k = 0; k < f; k++) {
                syms11[p11] = s
                p11 = (p11 + 23) & 31
                while (p11 > hi11) p11 = (p11 + 23) & 31
              }
            }
          }
          const fse11Hdr = zstdFseHeaderBytes(5, freqs11)
          const fse11Stream = zstdBackwardStream(
            [11, 8, 9, 6, 7, 4, 5, 2, 3, 10, 1].map((w) => [syms11.indexOf(w), 5] as const),
          )
          const fse11Block = [fse11Hdr.length + fse11Stream.length, ...fse11Hdr, ...fse11Stream]
          // sym 0 has wt=11 -> 1-bit code 1; sym 10 has wt=1 -> 11-bit code 0; sym 11 (implied wt=1) -> 11-bit code 1!
          const lit11Fse = zstdBackwardStream([[1, 1], [0, 11], [1, 11]])
          const frameFse11 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [
              ...zstdLitHdr(2, 0, 3, fse11Block.length + lit11Fse.length),
              ...fse11Block,
              ...lit11Fse,
              0,
            ]),
          )
          const outFse11 = decompressZstdBounded(frameFse11, 16)

          return {
            passed:
              out255.length === 2 &&
              out255[0] === 0 &&
              out255[1] === 255 &&
              outExact10.length === 3 &&
              outExact10[0] === 0 &&
              outExact10[1] === 1 &&
              outExact10[2] === 2 &&
              outMax11.length === 2 &&
              outMax11[0] === 11 &&
              outMax11[1] === 0 &&
              outFse11.length === 3 &&
              outFse11[0] === 0 &&
              outFse11[1] === 10 &&
              outFse11[2] === 11,
          }
        }
        case 'zstd_seq_all_modes_rep_and_long_offset_ok': {
          // 1. All 5 repeat-offset cases (offBase>3, repIdx=0,1,2,3) + mode=1 RLE + mode=3 Repeat across Raw block!
          // Initial rep = [1, 4, 8].
          // Block 1 (Compressed): 10 raw literals "ABCDEFGHIJ" + 6 sequences using FSE mode=2 tables!
          // Wait: let's build an exact FSE sequence block exercising:
          // - readFseTable al=9 (LL, maxSym=35), al=8 (OF, maxSym=31), al=9 (ML, maxSym=52), zero-repeat > 3, byteIdx+2, rIdx+1, raw>msk1 vs raw<=msk1!
          const llFreqs9 = new Array<number>(36).fill(0)
          llFreqs9[0] = 250
          llFreqs9[1] = 261
          llFreqs9[35] = -1 // exact maxSym=35! (sum = 512 = 1<<9)
          const llFse9 = zstdFseHeaderBytes(9, llFreqs9)

          const ofFreqs8 = new Array<number>(32).fill(0)
          ofFreqs8[0] = 100
          ofFreqs8[1] = 100
          ofFreqs8[2] = 55
          ofFreqs8[31] = -1 // exact maxSym=31! (sum = 256 = 1<<8)
          const ofFse8 = zstdFseHeaderBytes(8, ofFreqs8)

          const mlFreqs9 = new Array<number>(53).fill(0)
          mlFreqs9[0] = 511
          mlFreqs9[52] = -1 // exact maxSym=52! (sum = 512 = 1<<9)
          const mlFse9 = zstdFseHeaderBytes(9, mlFreqs9)

          // Sequence block 1: 1 sequence with llc=0 (ll=0), ofc=0 (offBase=1 -> repIdx=1 -> offset=rep1=4), mlc=0 (ml=3)
          // Prepend a 4-byte raw block "WXYZ" so history has 4 bytes, then FSE block with 1 sequence using llFse9/ofFse8/mlFse9!
          // Find a state for sym=0 in each table: in buildFseTable, pos=0 ALWAYS gets the first symbol with f>0 (which is sym=0 for all 3 tables!).
          const seq1Bits = zstdBackwardStream([
            [0, 9], // llState=0 -> sym 0 (ll=0)
            [0, 8], // ofState=0 -> sym 0 (ofc=0 -> offBase=1 -> repIdx=1 -> offset=rep1=4, new rep=[4,1,8])
            [0, 9], // mlState=0 -> sym 0 (ml=3)
          ])
          const blkFse1 = [
            ...zstdLitHdr(0, 0, 0),
            1, // ns=1
            0xa8, // LL=2, OF=2, ML=2
            ...llFse9,
            ...ofFse8,
            ...mlFse9,
            ...seq1Bits,
          ]
          // Block 2: Raw block "12" (proves repeat tables persist across Raw blocks!).
          // Block 3: Compressed block with mode=3 Repeat for LL/OF/ML (scm=0xfc), 1 sequence (same state 0 -> offset=rep1=1)!
          const blkRepeat = [...zstdLitHdr(0, 0, 0), 1, 0xfc, ...seq1Bits]
          const frameFseRep = zstdFrameBytes(0x00, [0x40], [
            ...zstdBlockBytes(0, 0, [0x57, 0x58, 0x59, 0x5a]), // "WXYZ"
            ...zstdBlockBytes(0, 2, blkFse1), // emits "WXY" (rep=[4,1,8])
            ...zstdBlockBytes(0, 0, [0x31, 0x32]), // "12"
            ...zstdBlockBytes(1, 2, blkRepeat), // ll=0, offBase=1 -> repIdx=1 -> offset=1 -> "222"
          ])
          const outFseRep = decompressZstdBounded(frameFseRep, 32)

          // 2. All 5 repeat-offset transitions verified with exact decoded string (kills repIdx === 1/2 -> true!):
          // Start: raw "0123456789" (10B), rep=[1,4,8].
          const makeRle1Seq = (lit: number[], llc: number, ofc: number, mlc: number, extra: [number, number][]): number[] => [
            ...zstdLitHdr(0, 0, lit.length),
            ...lit,
            1, // ns=1
            0x54, // LL=1, OF=1, ML=1
            llc,
            ofc,
            mlc,
            ...zstdBackwardStream(extra),
          ]
          const frameReps = zstdFrameBytes(0x00, [0x40], [
            ...zstdBlockBytes(0, 0, [48, 49, 50, 51, 52, 53, 54, 55, 56, 57]),
            ...zstdBlockBytes(0, 2, makeRle1Seq([65], 1, 2, 0, [[1, 2]])), // offBase=5 -> off=2, rep=[2,1,4]: "9A9"
            ...zstdBlockBytes(0, 2, makeRle1Seq([66], 1, 0, 0, [])), // repIdx=0 -> off=2, rep=[2,1,4]: "9B9"
            ...zstdBlockBytes(0, 2, makeRle1Seq([67], 1, 1, 0, [[0, 1]])), // repIdx=1 -> off=1, rep=[1,2,4]: "CCC"
            ...zstdBlockBytes(0, 2, makeRle1Seq([68], 1, 1, 0, [[1, 1]])), // repIdx=2 -> off=4, rep=[4,1,2]: "CCC"
            ...zstdBlockBytes(0, 2, makeRle1Seq([], 0, 1, 0, [[1, 1]])), // repIdx=3 -> off=3, rep=[3,4,1]: "CCC"? Wait: before S5 is "...CCCCDCCC" -> last 4 are "DCCC", off=3 -> "CCC", off=4 -> "DCC"!
            ...zstdBlockBytes(1, 2, makeRle1Seq([69], 1, 1, 0, [[1, 1]])), // repIdx=2 -> off=rep2=1 ("EEE") vs repIdx=1 -> off=4 ("CCE")!
          ])
          const outReps = new TextDecoder().decode(decompressZstdBounded(frameReps, 64))
          // Also explicitly verify repIdx=3 (off=rep0-1) vs repIdx=2 (off=rep2):
          // Raw "wxyz" + S1: lit='P', offBase=7 (off=4 -> "wxy", rep=[4,1,8], out="wxyzPwxy") +
          // S2: ll=0, offBase=3 (repIdx=3 -> off=rep0-1=3 -> "wxy" vs repIdx=2 -> off=rep2=8 -> "wxy"!)
          // Better: Raw "01234567" (8B) + S1: lit='P', off=4 (rep=[4,1,8], out="01234567P456") +
          // S2: ll=0, offBase=3 (repIdx=3 -> off=3 -> "456", whereas repIdx=2 -> off=8 -> "456"? No: index 12-8=4='4', index 12-3=9='4'!)
          // Use Raw "abcdefgh" (8B) + S1: lit='X', off=4 (rep=[4,1,8], out="abcdefghXefg" len 12) +
          // S2: ll=0, offBase=3 (repIdx=3 -> off=3 -> src=9='e','f','g'="efg", whereas repIdx=2 -> off=8 -> src=4='e' still same;
          // make off=3 instead! offBase=6 -> off=3, rep=[3,1,8], out="abcdefghXfgh" len 12 ->
          // S2: ll=0, offBase=3 -> repIdx=3 -> off=rep0-1=2 -> src=10='g','h','g'="ghg" vs repIdx=2 -> off=8 -> src=4='e','f','g'="efg"!)
          const frameRep3Check = zstdFrameBytes(0x00, [0x40], [
            ...zstdBlockBytes(0, 0, [97, 98, 99, 100, 101, 102, 103, 104]), // "abcdefgh"
            ...zstdBlockBytes(0, 2, makeRle1Seq([88], 1, 2, 0, [[2, 2]])), // offBase=6 -> off=3 -> "Xfgh", rep=[3,1,8]
            ...zstdBlockBytes(1, 2, makeRle1Seq([], 0, 1, 0, [[1, 1]])), // ll=0, offBase=3 -> repIdx=3 -> off=2 -> "ghg"!
          ])
          const outRep3Check = new TextDecoder().decode(decompressZstdBounded(frameRep3Check, 32))

          // 3. FSE buildFseTable & readFseTable mutant killers:
          // (a) buildFseTable f===-1 & pos>=highThreshold (false & >=-> >): al=5, mlFreqs=[30,-1,-1] -> state 30 emits mlc=2 (ml=5)!
          const blkFseNeg1 = [
            ...zstdLitHdr(0, 0, 0),
            1, 0x58, // LL=1 (RLE), OF=1 (RLE), ML=2 (FSE)
            0, 0,
            ...zstdFseHeaderBytes(5, [30, -1, -1]),
            ...zstdBackwardStream([[30, 5]]), // mlState=30 -> sym 2 -> ml=5 (vs sym 0 -> ml=3!)
          ]
          const outFseNeg1 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], [...zstdBlockBytes(0, 0, [65, 66, 67, 68]), ...zstdBlockBytes(1, 2, blkFseNeg1)]),
            32,
          )
          // (b) readFseTable exact bitPos===endBits (16===16) with freqs=[15,15,2] + 1-byte bitstream!
          const blkFseExactEnd = [
            ...zstdLitHdr(0, 0, 0),
            1, 0x58, 0, 0,
            ...zstdFseHeaderBytes(5, [15, 15, 2]),
            ...zstdBackwardStream([[0, 5]]), // exact 1 byte (0x20)!
          ]
          const outFseExactEnd = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], [...zstdBlockBytes(0, 0, [65, 66, 67, 68]), ...zstdBlockBytes(1, 2, blkFseExactEnd)]),
            32,
          )
          // (c) readFseTable byteIdx+2 killer (al=9, freqs=[0, 0, 511, 1] -> state 511 emits sym 2 (ll=2)! Under byteIdx-2, freqs[2]=509 -> sym[511]=4 (ll=4 > regenSize=2)!)
          //     AND rIdx+1 killer (al=6, freqs=[32, 0, 32] -> rep=0 at bitPos=15 where byte 0 has bit 0=1 -> sym 2 emits ml=5!)
          const syms6 = new Uint8Array(64)
          let p6 = 0
          for (const [s, cnt] of [[0, 32], [2, 32]] as const) {
            for (let k = 0; k < cnt; k++) {
              syms6[p6] = s
              p6 = (p6 + 43) & 63
            }
          }
          const stSym2 = syms6.indexOf(2)
          const blkFseCross = [
            ...zstdLitHdr(0, 0, 2), 0x41, 0x42,
            1, 0x98,
            ...zstdFseHeaderBytes(9, [0, 0, 511, 1]), // state 511 -> sym 2 (ll=2); under byteIdx-2, sym[511]=4 -> ll=4 > 2 -> fails!
            0, // OF RLE=0 -> offBase=1 -> repIdx=0 -> off=1
            ...zstdFseHeaderBytes(6, [32, 0, 32]), // stSym2 -> ml=5 (vs sym 4 -> ml=7 if rIdx-1!)
            ...zstdBackwardStream([[511, 9], [stSym2, 6]]),
          ]
          const outFseCross = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, blkFseCross)),
            32,
          )
          // (d) Multi-sequence (ns=2) FSE block killing i+1 !== ns -> false!
          //     ML FSE al=5 freqs=[16, 16]: seq 1 emits sym 0 (ml=3) and updates to sym 1 (ml=4)!
          const syms5m = new Uint8Array(32)
          let p5m = 0
          for (let s = 0; s < 2; s++) {
            for (let k = 0; k < 16; k++) {
              syms5m[p5m] = s
              p5m = (p5m + 23) & 31
            }
          }
          const ds5m = [16, 16]
          const base5m = new Uint16Array(32)
          for (let i = 0; i < 32; i++) {
            const s = syms5m[i]!
            const ns = ds5m[s]!
            ds5m[s] = ns + 1
            base5m[i] = (ns << 1) - 32
          }
          let stM0 = 0
          let bitM = 0
          for (let i = 0; i < 32; i++) {
            if (syms5m[i] === 0) {
              if (syms5m[base5m[i]!] === 1) {
                stM0 = i
                bitM = 0
                break
              }
              if (syms5m[base5m[i]! + 1] === 1) {
                stM0 = i
                bitM = 1
                break
              }
            }
          }
          const blkNs2Fse = [
            ...zstdLitHdr(0, 0, 0),
            2, 0x58, 0, 0,
            ...zstdFseHeaderBytes(5, [16, 16]),
            ...zstdBackwardStream([[stM0, 5], [bitM, 1]]),
          ]
          const outNs2Fse = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], [...zstdBlockBytes(0, 0, [65, 66, 67, 68]), ...zstdBlockBytes(1, 2, blkNs2Fse)]),
            32,
          )

          // 4. 1-byte ns=127 (0x7f), 2-byte ns=128 (0x80, 0x80), 3-byte ns=32512 (0xff, 0x00, 0x00), AND exact RLE maxSym=35!
          const blkNs127 = [...zstdLitHdr(0, 0, 0), 0x7f, 0x54, 0, 0, 0, 0x01]
          const outNs127 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], [...zstdBlockBytes(0, 0, [0x61, 0x62, 0x63, 0x64]), ...zstdBlockBytes(1, 2, blkNs127)]),
            1024,
          )
          const blkNs128 = [
            ...zstdLitHdr(0, 0, 0),
            0x80, 0x80, // ns = 128
            0x54, 0, 0, 0,
            0x01,
          ]
          const frameNs128 = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 0, [0x61, 0x62, 0x63, 0x64]),
            ...zstdBlockBytes(1, 2, blkNs128),
          ])
          const outNs128 = decompressZstdBounded(frameNs128, 1024)

          const blkNs32512 = [
            ...zstdLitHdr(0, 0, 0),
            0xff, 0x00, 0x00, // ns = 32512
            0x54, 0, 0, 0,
            0x01,
          ]
          const frameNs32512 = zstdFrameBytes(0x00, [0x40], [
            ...zstdBlockBytes(0, 0, [0x61, 0x62, 0x63, 0x64]),
            ...zstdBlockBytes(1, 2, blkNs32512),
          ])
          const outNs32512 = decompressZstdBounded(frameNs32512, 100_000)

          // Tight RFC 8878 3-byte ns=32512 with Repeat RLE tables (seqPos + 4 === blockEndPos):
          // kills seqPos + 4 > blockEndPos -> >=, <, <=, if-true!
          const frameNs32512Exact4 = zstdFrameBytes(0x00, [0x40], [
            ...zstdBlockBytes(0, 0, [0x61, 0x62, 0x63, 0x64]),
            ...zstdBlockBytes(0, 2, [0x00, 0x01, 0x54, 0, 0, 0, 0x01]),
            ...zstdBlockBytes(1, 2, [0x00, 0xff, 0x00, 0x00, 0xfc, 0x01]),
          ])
          const outNs32512Exact4 = decompressZstdBounded(frameNs32512Exact4, 100_000)

          // Exact RLE maxSym=35 (LL=35 -> base=65536, 16 extra bits=0 -> ll=65536, ml=3, off=1 -> kills sym > maxSym -> >=!):
          const blkRleLl35 = [
            ...zstdLitHdr(1, 3, 65_536),
            0x47,
            1, 0x54, 35, 0, 0,
            ...zstdBackwardStream([[0, 16]]),
          ]
          const outRleLl35 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x40], zstdBlockBytes(1, 2, blkRleLl35)),
            70_000,
          )

          // Exact boundaries on wd=0x00 (window=1024, maxBlockSize=1024):
          // (a) blockOut + ll + ml === 1024 (1 lit + ml=1023 -> mlc=45: base=515, 9 extra bits -> 508 -> 515+508=1023!)
          const blkExact1024 = makeRle1Seq([0x7a], 1, 0, 45, [[508, 9]])
          const outExact1024 = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, blkExact1024)),
            1024,
          )
          // (b) blockOut + remLit === 1024 (regenSize=1021, ll=1, ml=3, remLit=1020) AND exact offset === windowSizeNum (1024)!
          const blkExactRem = [
            ...zstdLitHdr(1, 1, 1021),
            0x79,
            1, 0x54, 1, 0, 0, 0x01,
          ]
          const blkWinExact = makeRle1Seq([], 0, 10, 0, [[3, 10]])
          const outWinExact = decompressZstdBounded(
            zstdFrameBytes(0x00, [0x00], [
              ...zstdBlockBytes(0, 0, [0x51]),
              ...zstdBlockBytes(0, 1, [0x52], 1023),
              ...zstdBlockBytes(0, 2, blkWinExact),
              ...zstdBlockBytes(1, 2, blkExactRem),
            ]),
            4096,
          )

          // 5. readZstdBits b+3 killer: 393 KiB frame (window=512 KiB, wd=0x48 -> 1<<(10+9)=512K)
          const bigMatchBlkExact = [
            ...zstdLitHdr(1, 1, 48),
            0x30,
            1, 0x54, 24, 18, 39,
            ...zstdBackwardStream([[131_124, 18], [0, 3], [0, 4]]),
          ]
          const frameBigOfc = zstdFrameBytes(0x00, [0x48], [
            ...zstdBlockBytes(0, 0, [0x5a]),
            ...zstdBlockBytes(0, 1, [0x00], 131_072),
            ...zstdBlockBytes(0, 1, [0x00], 131_072),
            ...zstdBlockBytes(0, 1, [0x00], 131_072),
            ...zstdBlockBytes(1, 2, bigMatchBlkExact),
          ])
          const outBigOfc = decompressZstdBounded(frameBigOfc, 450_000)

          return {
            passed:
              outFseRep.length === 12 &&
              outFseRep[4] === 0x57 &&
              outFseRep[9] === 0x32 &&
              outFseRep[11] === 0x32 &&
              outReps === '0123456789A9A9B9B9CCCCDCCCCCCEEEE' &&
              outRep3Check === 'abcdefghXghXhXh' &&
              outFseNeg1.length === 9 &&
              outFseExactEnd.length === 7 &&
              outFseCross.length === 7 &&
              outNs2Fse.length === 11 &&
              outNs127.length === 385 &&
              outNs128.length === 388 &&
              outNs128[387] === 0x63 &&
              outNs32512.length === 97_540 &&
              outNs32512Exact4.length === 97_543 &&
              outRleLl35.length === 65_539 &&
              outExact1024.length === 1024 &&
              outExact1024[1023] === 0x7a &&
              outWinExact.length === 2051 &&
              outWinExact[1024] === 0x51 &&
              outWinExact[2050] === 0x79 &&
              outBigOfc.length === 393_324 &&
              outBigOfc[393_265] === 0x5a,
          }
        }
        case 'zstd_chal1_d1_cpu_bomb':
          // Challenger 1 Defect 1 [P0]: 18-byte ns=98,047 RLE CPU DoS bomb -> rejects in < 1ms!
          decompressZstdBounded(hexToBytes('28b52ffd200a4d000000ffffff5423003480'), 10)
          return { passed: true }
        case 'zstd_chal1_d2_lbt2_lbt3_over_max': {
          // Challenger 1 Defect 2 (lbt=2 regenSize=200 > 100) + lbt=0 raw regenSize>max + lbt=3 treeless regenSize>max!
          const dirH = zstdDirectHuffHeader([1])
          const st1 = zstdBackwardStream([[0, 1]])
          const lbt3OverMax = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 2, [...zstdLitHdr(2, 0, 1, dirH.length + st1.length), ...dirH, ...st1, 0]),
            ...zstdBlockBytes(1, 2, [...zstdLitHdr(3, 2, 1025, st1.length), ...st1, 0]),
          ])
          const lbt0OverMax = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(0, 1, 1025), ...new Array<number>(1025).fill(0), 0]),
          )
          const cases: readonly (readonly [Uint8Array, number])[] = [
            [
              hexToBytes(
                '28b52ffd2464f50200828c16fd110000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c601007a123081',
              ),
              100,
            ],
            [hexToBytes('28b52ffd0000c50000ca404c008f10000000000000000100010001000c0c0c0c00'), 12],
            [lbt3OverMax, 2048],
            [lbt0OverMax, 2048],
          ]
          for (const [frame, cap] of cases) {
            try {
              decompressZstdBounded(frame, cap)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all regenSize > maxBlockSize cases rejected')
        }
        case 'zstd_chal1_d3_seq_corrupt': {
          // All 5 Challenger 1 Defect 3 sequence bypasses + ofc=32 RLE + bitPos < startBit if-false killer!
          // bitPos < startBit if-false killer: !hasFcs, cap=5, 4-byte raw prefix, RLE llc=0, ofc=0 (offset=rep1=4 <= 4!),
          // mlc=32 (mlBits=1, ml=35), bitstream=[0x01] (0 bits!).
          // Original throws decompression_failed at bitPos<startBit; if-false passes offset check and throws decompressed_overflow!
          const truncSeqVsOverflow = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 0, [0x41, 0x42, 0x43, 0x44]),
            ...zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, 0x54, 0, 0, 32, 0x01]),
          ])
          const rleOf32 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, 0x54, 0, 32, 0, 0x01]),
          )
          const cases: readonly (readonly [Uint8Array, number])[] = [
            [hexToBytes('28b52ffd00003d000000015428000080'), 16],
            [hexToBytes('28b52ffd00003d000000015400003c80'), 16],
            [hexToBytes('28b52ffd00005d0000187e000301540309000002'), 16],
            [hexToBytes('28b52ffd0000750000187e00030154030200deadbeef04'), 16],
            [hexToBytes('28b52ffd0000550000187e0003015403020001'), 16],
            [rleOf32, 16],
            [truncSeqVsOverflow, 5],
          ]
          for (const [frame, cap] of cases) {
            try {
              decompressZstdBounded(frame, cap)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all sequence corruption cases rejected')
        }
        case 'zstd_fse_errors': {
          // 1. Otherwise-valid al=7 (> maxAl=6) Huffman FSE block (freqs=[64,64], non-degenerate nb=1) -> bypassing al > maxAl SUCCEEDS!
          const makeHuffFse = (fse: readonly number[], regen = 0): Uint8Array => {
            const body = [...zstdLitHdr(2, 0, regen, 1 + fse.length + 1), fse.length, ...fse, 0x01, 0]
            return zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, body))
          }
          const makeSeqFse = (scm: number, tail: readonly number[]): Uint8Array =>
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, scm, ...tail]))

          // Find state emitting sym=1 in al=7 freqs=[64, 64] (step = 64+16+3 = 83, mask = 127):
          const syms7 = new Uint8Array(128)
          let p7 = 0
          for (let s = 0; s < 2; s++) {
            for (let k = 0; k < 64; k++) {
              syms7[p7] = s
              p7 = (p7 + 83) & 127
            }
          }
          const stAl7 = syms7.indexOf(1)
          const huffAl7Valid = [...zstdFseHeaderBytes(7, [64, 64]), ...zstdBackwardStream([[stAl7, 7], [stAl7, 7]])]

          // 2. Otherwise-valid sym=12 (> maxSym=11) Huffman FSE block with ALL 13 symbols NON-ZERO (so top-of-loop sym > maxSym triggers!):
          //    freqs=[1, 18, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3] (sum=32, zero 0s).
          //    If sym > maxSym is bypassed, freq[12] is silently ignored by Int16Array(12), states emitting sym 1 decode [1, 1] -> SUCCEEDS!
          const freqsNoZero13 = [1, 18, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 3]
          const syms13 = new Uint8Array(32)
          let p13 = 0
          for (let s = 0; s < 12; s++) {
            for (let k = 0; k < freqsNoZero13[s]!; k++) {
              syms13[p13] = s
              p13 = (p13 + 23) & 31
            }
          }
          const stSym1_13 = syms13.indexOf(1)
          const huffSym12Valid = [
            ...zstdFseHeaderBytes(5, freqsNoZero13),
            ...zstdBackwardStream([[stSym1_13, 5], [stSym1_13, 5]]),
          ]
          const llSym36 = zstdFseHeaderBytes(5, [...new Array<number>(36).fill(0), 32])
          const ofSym32 = zstdFseHeaderBytes(5, [...new Array<number>(32).fill(0), 32])
          const mlSym53 = zstdFseHeaderBytes(5, [...new Array<number>(53).fill(0), 32])

          const cases: Uint8Array[] = [
            makeHuffFse(huffAl7Valid), // Huff al=7 > 6 (otherwise valid!)
            makeSeqFse(0x80, [0x05, 0x00, 0x01]), // LL al=10 > 9
            makeSeqFse(0x20, [0x04, 0x00, 0x01]), // OF al=9 > 8
            makeSeqFse(0x08, [0x05, 0x00, 0x01]), // ML al=10 > 9
            makeHuffFse(huffSym12Valid), // Huff sym=12 > 11 (non-zero, hits top-of-loop sym > maxSym!)
            makeSeqFse(0x80, [...llSym36, 0x01]), // LL sym=36 > 35
            makeSeqFse(0x20, [...ofSym32, 0x01]), // OF sym=32 > 31
            makeSeqFse(0x08, [...mlSym53, 0x01]), // ML sym=53 > 52
            makeHuffFse([0x00]),
            makeHuffFse([0x10, 0xfe]),
          ]
          for (const frame of cases) {
            try {
              decompressZstdBounded(frame, 64)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all FSE error cases rejected')
        }
        case 'zstd_huff_errors': {
          const wrapH = (regen: number, payload: readonly number[], sf = 0): Uint8Array =>
            zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(2, sf, regen, payload.length), ...payload, 0]))

          // 1. Wave 1 P0 degenerate FSE bomb
          const degBomb = hexToBytes('28b52ffd204065000002020205f003000080008000')
          // 2. 256-weight FSE Huffman stream (255 valid weights of 1 + 1 extra weight -> wc=256 > 255!)
          //    Notice: first 255 weights are all 1 -> if wc > 255 is bypassed, 256 weights of 1 give wes=256, maxBits=9, rem=256 (power of 2!), SUCCEEDING!
          const fse1Hdr = zstdFseHeaderBytes(5, [16, 16])
          const syms5 = new Uint8Array(32)
          let p5 = 0
          for (let s = 0; s < 2; s++) {
            for (let k = 0; k < 16; k++) {
              syms5[p5] = s
              p5 = (p5 + 23) & 31
            }
          }
          const dstate5 = [16, 16]
          const base5 = new Uint16Array(32)
          const sym1Set = new Set<number>()
          for (let i = 0; i < 32; i++) {
            const s = syms5[i]!
            const ns = dstate5[s]!
            dstate5[s] = ns + 1
            base5[i] = (ns << 1) - 32
            if (s === 1) sym1Set.add(i)
          }
          const nxt1 = new Map<number, readonly [number, number]>()
          for (const st of sym1Set) {
            const b = base5[st]!
            if (sym1Set.has(b)) nxt1.set(st, [0, b])
            else if (sym1Set.has(b + 1)) nxt1.set(st, [1, b + 1])
          }
          let stA = -1
          for (const cand of nxt1.keys()) {
            let cur = cand
            let ok = true
            for (let k = 0; k < 130; k++) {
              const nx = nxt1.get(cur)
              if (nx === undefined) {
                ok = false
                break
              }
              cur = nx[1]
            }
            if (ok) {
              stA = cand
              break
            }
          }
          const ops256: [number, number][] = [[stA, 5], [stA, 5]]
          let c1 = stA
          let c2 = stA
          for (let w = 0; w < 254; w++) {
            const [bit, nxt] = nxt1.get(c1)!
            ops256.push([bit, 1])
            c1 = c2
            c2 = nxt
          }
          const fse256Stream = zstdBackwardStream(ops256)
          const h256 = [fse1Hdr.length + fse256Stream.length, ...fse1Hdr, ...fse256Stream, 0x01]
          // 3. (2*al - 1)-bit = 9-bit truncated FSE Huffman stream where 1st state emits weight=1!
          //    If fpos < epos + btr1 * 2 is bypassed, 1 weight (hw[0]=1) is decoded -> wes=1, maxBits=1, rem=1 -> SUCCEEDS!
          const fse9Bits = zstdBackwardStream([[stA, 5], [0, 4]])
          const hTrunc9 = [fse1Hdr.length + fse9Bits.length, ...fse1Hdr, ...fse9Bits, 0x01]
          // 4. FSE Huffman stream with lb === 0 where preceding 15 bits decode 7 valid weights of 1 (wes=7, rem=1 -> valid 3-bit tree!):
          //    Bypassing lb === 0 makes fpos = (fseEnd<<3) - 9 = epos + 15 -> SUCCEEDS!
          const ops7: [number, number][] = [[stA, 5], [stA, 5]]
          let a1 = stA
          let a2 = stA
          for (let w = 0; w < 5; w++) {
            const [bit, nxt] = nxt1.get(a1)!
            ops7.push([bit, 1])
            a1 = a2
            a2 = nxt
          }
          const fse15Raw = zstdBackwardStream(ops7).slice(0, 2) // 15 exact bits in 2 bytes
          const hFseLb0 = [fse1Hdr.length + 3, ...fse1Hdr, ...fse15Raw, 0x00, 0x01]
          // 5. Direct weight = 12 > 11
          const hWt12 = [...zstdDirectHuffHeader([12]), 0x01]
          // 6. wes === 0 (hw = [0, 0])
          const hWes0 = [...zstdDirectHuffHeader([0, 0]), 0x01]
          // 7. maxBits = 12 > 11 (hw = [11, 11, 11] -> wes = 3072 -> maxBits = 12!)
          const hMax12 = [...zstdDirectHuffHeader([11, 11, 11]), 0x01]
          // 8. Non-power-of-two rem (hw = [2, 1, 1, 1] -> wes = 5, ts = 8, rem = 3)
          const hBadRem = [...zstdDirectHuffHeader([2, 1, 1, 1]), 0x01]
          // 9. decodeHuffman1: lb === 0 with 7 valid zero-bits in byte 0 (if bypassed -> bitPos=7 -> decodes 7 zeros -> SUCCEEDS!),
          //    truncated bits, 1 extra trailing bit
          const dirH = zstdDirectHuffHeader([1])
          const h1Lb0 = [...dirH, 0x00, 0x00]
          const h1Trunc = [...dirH, 0x02] // 1 bit available, regenSize=2 needs 2 bits
          const h1Extra = [...dirH, 0x04] // 2 bits available, regenSize=1 consumes 1 bit -> bitPos!==startBit
          // 10. decodeHuffman4: outLen = 3 (< 6) with 4 valid 1-byte streams (kills outLen < 6 if-false!)
          const s1b = zstdBackwardStream([[0, 1]])
          const s0b = zstdBackwardStream([])
          const h4Small = [...dirH, ...zstd4StreamPayload(s1b, s1b, s1b, s0b)]
          // 11. lbt=3 treeless without prior Huffman table!
          const treelessNoPrev = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(3, 0, 1, 1), 0x02, 0]),
          )

          // 12. Challenger 1 Iter 3 Defect 2 (RFC 8878 §4.2.1): inflated weights with rankCount[maxBits] === 0!
          //     All 4 SUCCEED if rankCount[maxBits] === 0 is bypassed -> kills if-false!
          const hInflatedDirect2 = hexToBytes(
            '28b52ffd00002d0200224010fc0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000500',
          ) // 2a: direct hw=[2] + implied 2
          const hInflatedDirect11 = hexToBytes(
            '28b52ffd00002d0200224010fc000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b000500',
          ) // 2b: direct hw=[11] + implied 11
          const hInflatedFse1110 = hexToBytes('28b52ffd00005d000002c00105107e7ce0070100') // 2c: FSE hw=[11,10] + implied 10
          const hInflatedDirect232 = hexToBytes(
            '28b52ffd00002d0200224010fc0000000000200000000000000000000030000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002001300',
          ) // 2d: direct hw=[2,3,2] + implied 4

          const cases: Uint8Array[] = [
            degBomb,
            wrapH(0, h256),
            wrapH(0, hTrunc9),
            wrapH(0, hFseLb0),
            wrapH(0, hWt12),
            wrapH(0, hWes0),
            wrapH(0, hMax12),
            wrapH(0, hBadRem),
            wrapH(7, h1Lb0),
            wrapH(2, h1Trunc),
            wrapH(1, h1Extra),
            wrapH(3, h4Small, 1),
            treelessNoPrev,
            hInflatedDirect2,
            hInflatedDirect11,
            hInflatedFse1110,
            hInflatedDirect232,
          ]
          for (const frame of cases) {
            try {
              decompressZstdBounded(frame, 64)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all Huffman error cases rejected')
        }
        case 'zstd_seq_bounds_and_repeat_errors': {
          const makeRle1 = (lit: number[], llc: number, ofc: number, mlc: number, extra: [number, number][]): number[] => [
            ...zstdLitHdr(0, 0, lit.length),
            ...lit,
            1, 0x54, llc, ofc, mlc,
            ...zstdBackwardStream(extra),
          ]
          // 1. Missing scm byte (seqPos >= blockEndPos) — 1B, 2B, and 3B ns
          const noScm1 = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1]))
          const noScm2 = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 0x80]))
          const noScm3 = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 0xff, 0x00]))
          // 2. Repeat table without previous (LL=3, OF=3, ML=3)
          const repNoLl = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, 0xc0, 0x01]))
          const repNoOf = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, 0x30, 0x01]))
          const repNoMl = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 1, 0x0c, 0x01]))
          // 3. Sequence bitstream lb === 0 where byte 0 holds 7 valid extra bits (ofc=2 [2b] + mlc=38 [3b] + llc=20 [2b] = 7b!):
          //    Bypassing lb === 0 makes bitPos = startBit + 7 -> decodes 24 literals + 51 match bytes -> SUCCEEDS!
          const seqLb0 = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(1, 0, 24), 0x41, 1, 0x54, 20, 2, 38, 0x00, 0x00]),
          )
          // 4. offset === 0 via ll=0, offBase=3 (ofc=1, extra=1) when rep0 === 1!
          const offZero = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 0, [0x41, 0x42]),
            ...zstdBlockBytes(1, 2, makeRle1([], 0, 1, 0, [[1, 1]])),
          ])
          // 5. offset > windowSizeNum (window=1024, totalOut=1025, offset=1025 -> offBase=1028 -> ofc=10, extra=4)
          const offOverWin = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 1, [0x41], 1024),
            ...zstdBlockBytes(0, 0, [0x42]),
            ...zstdBlockBytes(1, 2, makeRle1([], 0, 10, 0, [[4, 10]])),
          ])
          // 6. litPos + ll > regenSize (regenSize=2, ll=3, ml=3, offset=1 -> bypass would succeed!)
          const litOver = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, makeRle1([0x41, 0x42], 3, 0, 0, [])))
          // 7. blockOut + ll + ml > maxBlockSize (wd=0x00 -> maxBlockSize=1024, cap=2048, ll=1, ml=1024 -> mlc=45 extra=509)
          const blkSeqOver = zstdFrameBytes(0x00, [0x00], zstdBlockBytes(1, 2, makeRle1([0x41], 1, 0, 45, [[509, 9]])))
          // 8. blockOut + remLit > maxBlockSize (wd=0x00 -> maxBlockSize=1024, cap=2048, regenSize=1024, ll=1, ml=3, remLit=1023 -> 1027)
          const blkRemOver = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(1, 1, 1024), 0x41, 1, 0x54, 1, 0, 0, 0x01]),
          )

          const cases: Uint8Array[] = [
            noScm1,
            noScm2,
            noScm3,
            repNoLl,
            repNoOf,
            repNoMl,
            seqLb0,
            offZero,
            offOverWin,
            litOver,
            blkSeqOver,
            blkRemOver,
          ]
          for (const frame of cases) {
            try {
              decompressZstdBounded(frame, 2048)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all sequence bounds cases rejected')
        }
        case 'zstd_fcs_raw_overflow_fail': {
          // !singleSegment (wd=0x00, maxBlockSize=1024) + fcsFlag=1 (2B FCS=256) + 257B RLE block -> decompression_failed!
          const frame257 = zstdFrameBytes(0x40, [0x00, 0x00, 0x00], zstdBlockBytes(1, 1, [0x41], 257))
          decompressZstdBounded(frame257, 1024)
          return { passed: true }
        }
        case 'zstd_trailing_1b':
          // Valid 9-byte empty frame + 1 extra trailing byte 0x00 (kills pos !== info.blockEnd)!
          decompressZstdBounded(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x00, 0x01, 0x00, 0x00, 0x00]),
            10,
          )
          return { passed: true }
        case 'xxh64_libzstd_vectors': {
          for (const [len, expectedHash] of LIBZSTD_XXH64_VECTORS) {
            const raw = new Uint8Array(len)
            for (let i = 0; i < len; i++) raw[i] = (i * 37 + 13) & 0xff
            if (xxh64Low32(raw) !== expectedHash) return { passed: false }
          }
          return { passed: true }
        }
        case 'deflate_exact_64b_slice': {
          const raw = new Uint8Array(59)
          let x = 0x12345678
          for (let i = 0; i < raw.length; i++) {
            x = (x * 1664525 + 1013904223) >>> 0
            raw[i] = (x >>> 24) & 0xff
          }
          const cmp = compressPayload(raw, 'deflate_raw')
          const dec = decompressPayload(cmp, 'deflate_raw', raw.length)
          return { passed: cmp.length === 64 && dec.length === 59 && dec[58] === raw[58] }
        }
        case 'deflate_multislice_128': {
          const raw = new Uint8Array(160)
          let x = 0x12345678
          for (let i = 0; i < raw.length; i++) {
            x = (x * 1664525 + 1013904223) >>> 0
            raw[i] = (x >>> 24) & 0xff
          }
          const cmp = compressPayload(raw, 'deflate_raw')
          const dec = decompressPayload(cmp, 'deflate_raw', raw.length)
          return { passed: cmp.length > 64 && dec.length === raw.length && dec[159] === raw[159] }
        }
        case 'deflate_stored_bad_nlen':
          inflateRawBounded(new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x00]), 10)
          return { passed: true }
        case 'deflate_stored_second_block_bad_nlen':
          inflateRawBounded(
            new Uint8Array([0x00, 0x02, 0x00, 0xfd, 0xff, 0x61, 0x62, 0x01, 0x00, 0x00, 0x00, 0x00]),
            10,
          )
          return { passed: true }
        case 'deflate_stored_valid_multiblock_ok': {
          const body258 = new Uint8Array(258).fill(0x5a)
          const stream1 = new Uint8Array([
            0x00, 0x02, 0x01, 0xfd, 0xfe, ...body258,
            0x01, 0x00, 0x00, 0xff, 0xff,
          ])
          const out1 = inflateRawBounded(stream1, 300)
          const huffTail = compressPayload(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 'deflate_raw')
          const stream2 = new Uint8Array([0x00, 0x01, 0x00, 0xfe, 0xff, 0x41, ...huffTail])
          const out2 = inflateRawBounded(stream2, 32)
          const gzStored = new Uint8Array([
            0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 255,
            0x01, 0x01, 0x00, 0xfe, 0xff, 0x02,
            0xa1, 0x8e, 0x0c, 0x3c, 0x01, 0x00, 0x00, 0x00,
          ])
          const out3 = gunzipBounded(gzStored, 10)
          return {
            passed:
              out1.data.length === 258 &&
              out1.bytesConsumed === stream1.length &&
              out2.data.length === 9 &&
              out2.data[0] === 0x41 &&
              out3.length === 1 &&
              out3[0] === 0x02,
          }
        }
        case 'deflate_stored_pad_and_exact_cap_ok': {
          const r1 = inflateRawBounded(new Uint8Array([0xf9, 0x03, 0x00, 0xfc, 0xff, 0x41, 0x42, 0x43]), 3)
          const r2 = inflateRawBounded(new Uint8Array([0x01, 0x00, 0x00, 0xff, 0xff]), 0)
          return {
            passed:
              r1.data.length === 3 &&
              r1.data[0] === 0x41 &&
              r1.data[2] === 0x43 &&
              r1.bytesConsumed === 8 &&
              r2.data.length === 0 &&
              r2.bytesConsumed === 5,
          }
        }
        case 'deflate_fixed_lits_len258_pad_ok': {
          const bw = new TestBitWriter()
          bw.write(1, 1) // BFINAL=1
          bw.write(1, 2) // BTYPE=01 (Fixed) -> 3 bits
          writeFixedLit(bw, 65) // 'A' (8-bit 0..143) -> 11 bits
          writeFixedLit(bw, 200) // 200 (9-bit 144..255) -> 20 bits
          writeFixedLit(bw, 201) // 201 (9-bit 144..255) -> 29 bits
          writeFixedLit(bw, 285) // len=258 (8-bit 280..285) -> 37 bits
          bw.writeRev(1, 5) // distSym=1 -> dist=2 -> 42 bits
          writeFixedLit(bw, 256) // EOB (7-bit) -> 49 bits
          bw.write(0x7f, 7) // 7 non-zero trailing pad bits -> exact 56 bits = 7 bytes!
          const bytes = bw.toBytes()
          const r = inflateRawBounded(bytes, 261)
          return {
            passed:
              r.data.length === 261 &&
              r.data[0] === 65 &&
              r.data[1] === 200 &&
              r.data[2] === 201 &&
              r.data[259] === 200 &&
              r.data[260] === 201 &&
              r.bytesConsumed === bytes.length,
          }
        }
        case 'deflate_fixed_dist29_ok': {
          // Non-final stored block of 24,577 bytes + final Fixed block matching distSym=29 (dist=24,577, len=3)!
          const stored = new Uint8Array(5 + 24_577)
          stored[0] = 0x00 // BFINAL=0, BTYPE=00
          stored[1] = 24_577 & 0xff
          stored[2] = (24_577 >>> 8) & 0xff
          const nlen = (~24_577) & 0xffff
          stored[3] = nlen & 0xff
          stored[4] = (nlen >>> 8) & 0xff
          stored[5] = 0x7a
          stored[6] = 0x7b
          stored[7] = 0x7c
          const bw = new TestBitWriter()
          bw.write(1, 1)
          bw.write(1, 2)
          writeFixedLit(bw, 257) // len=3
          bw.writeRev(29, 5) // distSym=29 (base=24577, 13 extra bits)
          bw.write(0, 13)
          writeFixedLit(bw, 256)
          const tail = bw.toBytes()
          const full = new Uint8Array(stored.length + tail.length)
          full.set(stored, 0)
          full.set(tail, stored.length)
          const r = inflateRawBounded(full, 24_580)
          return {
            passed:
              r.data.length === 24_580 &&
              r.data[24_577] === 0x7a &&
              r.data[24_578] === 0x7b &&
              r.data[24_579] === 0x7c &&
              r.bytesConsumed === full.length,
          }
        }
        case 'deflate_dyn_hlit286_hdist30_rle_dist1bit_ok': {
          // Dynamic block: hlit=286, hdist=30, RLE 16 (repeat 4 of len 3), RLE 17 (repeat 5 zeros),
          // RLE 18 landing at exact totalLens=316, single-symbol 1-bit distTable (distLens[0]=1),
          // litTable: 8 symbols of len 3 (syms 64,65,66,67,68,256,257,285 -> exact complete tree!).
          // Emit lit 64, lit 65, match len=3 dist=1, EOB -> [64, 65, 65, 65, 65] (cap=5)!
          const bw = new TestBitWriter()
          const rleOps: [number, number?, number?][] = [
            [18, 64 - 11, 7], // 0..63 = 0 (64 zeros -> idx=64)
            [3], // sym 64 = 3 (idx=65)
            [16, 1, 2], // repeat 4 of len 3: syms 65..68 = 3 (idx=69)
            [17, 2, 3], // 5 zeros: syms 69..73 = 0 (idx=74)
            [18, 138 - 11, 7], // 138 zeros: 74..211 (idx=212)
            [18, 44 - 11, 7], // 44 zeros: 212..255 (idx=256)
            [3], // sym 256 (EOB) = 3 (idx=257)
            [3], // sym 257 (len=3) = 3 (idx=258)
            [18, 27 - 11, 7], // 27 zeros: 258..284 (idx=285)
            [3], // sym 285 = 3 (idx=286 = hlit!)
            [1], // distSym 0 = 1 (idx=287)
            [18, 29 - 11, 7], // 29 zeros: distSyms 1..29 = 0 (idx=316 === totalLens!)
          ]
          writeDynamicHeader(
            bw,
            1,
            2,
            286,
            30,
            { 1: 2, 3: 2, 18: 2, 16: 3, 17: 3 },
            rleOps,
          )
          // 8 lit symbols all len 3: 64->000, 65->001, 66->010, 67->011, 68->100, 256->101, 257->110, 285->111
          bw.writeRev(0, 3) // lit 64
          bw.writeRev(1, 3) // lit 65
          bw.writeRev(6, 3) // sym 257 (match len=3)
          bw.write(0, 1) // 1-bit distSym 0 (dist=1)
          bw.writeRev(5, 3) // EOB 256
          const r = inflateRawBounded(bw.toBytes(), 5)
          return {
            passed:
              r.data.length === 5 &&
              r.data[0] === 64 &&
              r.data[1] === 65 &&
              r.data[4] === 65,
          }
        }
        case 'deflate_dyn_15bit_and_empty_dist_ok': {
          // 1. 16 lit symbols of lengths 1,2,...,14,15,15 (syms 0..14 + 256=EOB at len 15), empty distTable (hdist=1, distLens=[0]).
          // Emit 15-bit sym 14 (code 0x7ffe) + 15-bit EOB 256 (code 0x7fff), cap=1!
          const bw = new TestBitWriter()
          const clMap: Record<number, number> = {
            1: 4, 2: 4, 3: 4, 4: 4, 5: 4, 6: 4, 7: 4, 8: 4,
            9: 4, 10: 4, 11: 4, 12: 4, 13: 4, 14: 4, 15: 4, 18: 4,
          }
          const rleOps: [number, number?, number?][] = []
          for (let l = 1; l <= 15; l++) {
            rleOps.push([l]) // syms 0..14 get lengths 1..15 (idx=15)
          }
          rleOps.push([18, 138 - 11, 7]) // 138 zeros -> idx=153
          rleOps.push([18, 103 - 11, 7]) // 103 zeros -> idx=256
          rleOps.push([15]) // sym 256 (EOB) = 15 (idx=257)
          // hdist=1, distLens[0]=0: use codeLens 0 too! Put 0:5, 18:5, others 4 (sum: 14*1/16 + 2*1/16? Wait: 16 syms -> 15 at 4 + 2 at 5 = 15/16 + 2/32 = 1!)
          clMap[0] = 5
          clMap[18] = 5
          // That leaves 15 symbols at len 4 + 2 at len 5 -> 15*2 + 2 = 32 -> EXACT complete Kraft sum!
          rleOps.push([0]) // distSym 0 = 0 (idx=258)
          writeDynamicHeader(bw, 1, 2, 257, 1, clMap, rleOps)
          bw.writeRev(0x7ffe, 15) // sym 14
          bw.writeRev(0x7fff, 15) // sym 256 (EOB)
          const r1 = inflateRawBounded(bw.toBytes(), 1)
          // 2. Valid 1-bit EOB-only dynamic block (cap=0)
          const r2 = inflateRawBounded(makeEobDyn(2, 257, 1, 0), 0)
          return { passed: r1.data.length === 1 && r1.data[0] === 14 && r2.data.length === 0 }
        }
        case 'gzip_fname_65535_ok': {
          // Exact flate2 MAX_HEADER_BUF=65,535 FNAME + 2-member gzip where member 2 is empty at cap-totalOut===0!
          const g1 = buildCustomGzip(sample, { fname: FNAME_65535 })
          const gEmpty = compressPayload(new Uint8Array(0), 'gzip')
          const both = new Uint8Array(g1.length + gEmpty.length)
          both.set(g1, 0)
          both.set(gEmpty, g1.length)
          const out = gunzipBounded(both, sample.length)
          return { passed: out.length === sample.length && out[0] === sample[0] }
        }
        case 'deflate_stored_overflow':
          inflateRawBounded(new Uint8Array([0x01, 0x04, 0x00, 0xfb, 0xff, 1, 2, 3, 4]), 3)
          return { passed: true }
        case 'deflate_fixed_literal_only_overflow': {
          const bw = new TestBitWriter()
          bw.write(1, 1)
          bw.write(1, 2)
          writeFixedLit(bw, 65)
          writeFixedLit(bw, 66)
          writeFixedLit(bw, 256)
          inflateRawBounded(bw.toBytes(), 1)
          return { passed: true }
        }
        case 'deflate_fixed_match_overflow': {
          const bw = new TestBitWriter()
          bw.write(1, 1)
          bw.write(1, 2)
          writeFixedLit(bw, 65)
          writeFixedLit(bw, 200)
          writeFixedLit(bw, 285)
          bw.writeRev(1, 5)
          writeFixedLit(bw, 256)
          inflateRawBounded(bw.toBytes(), 259)
          return { passed: true }
        }
        case 'deflate_trunc_fixed_1b':
          inflateRawBounded(new Uint8Array([0x03]), 10)
          return { passed: true }
        case 'deflate_stored_trunc_payload':
          inflateRawBounded(new Uint8Array([0x01, 0x04, 0x00, 0xfb, 0xff, 0x41, 0x42]), 10)
          return { passed: true }
        case 'deflate_stored_post_fixed_bad_nlen': {
          // Challenger 1 Defect 4 Counterexamples A1 (DeflateRaw), empty post-fixed, and A2 (Gzip)!
          const runs = [
            () => inflateRawBounded(hexToBytes('0204040000007e000142'), 16),
            () => inflateRawBounded(hexToBytes('020400000000'), 16),
            () => gunzipBounded(hexToBytes('1f8b08000000000000ff0204040000007e0001424e196d2b04000000'), 16),
          ]
          for (const run of runs) {
            try {
              run()
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all post-fixed bad NLEN rejected')
        }
        case 'deflate_btype_3_over_valid_dyn':
          inflateRawBounded(makeEobDyn(3, 257, 1, 0), 10)
          return { passed: true }
        case 'deflate_fixed_sym_286_aligned': {
          // 1. Byte-aligned sym=286 (3 + 5*9 + 8 = 56 bits -> exact byte boundary!) + dist 0 + EOB (kills sym > 285 if-false!)
          const bw286 = new TestBitWriter()
          bw286.write(1, 1)
          bw286.write(1, 2)
          for (let i = 0; i < 5; i++) writeFixedLit(bw286, 144)
          writeFixedLit(bw286, 286)
          bw286.writeRev(0, 5)
          writeFixedLit(bw286, 256)
          // 2. sym=287
          const bw287 = new TestBitWriter()
          bw287.write(1, 1)
          bw287.write(1, 2)
          writeFixedLit(bw287, 65)
          writeFixedLit(bw287, 287)
          bw287.writeRev(0, 5)
          writeFixedLit(bw287, 256)
          // 3. Challenger 1 Defect 4 Counterexample B
          const cases = [bw286.toBytes(), bw287.toBytes(), hexToBytes('ab636865721a0300')]
          for (const buf of cases) {
            try {
              inflateRawBounded(buf, 512)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all invalid fixed length symbols rejected')
        }
        case 'deflate_fixed_dist_30_31': {
          for (const distSym of [30, 31]) {
            const bw = new TestBitWriter()
            bw.write(1, 1)
            bw.write(1, 2)
            writeFixedLit(bw, 65)
            writeFixedLit(bw, 257)
            bw.writeRev(distSym, 5)
            writeFixedLit(bw, 256)
            try {
              inflateRawBounded(bw.toBytes(), 64)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'all invalid distance codes rejected')
        }
        case 'deflate_dist_gt_out': {
          const bw = new TestBitWriter()
          bw.write(1, 1)
          bw.write(1, 2)
          writeFixedLit(bw, 65)
          writeFixedLit(bw, 257)
          bw.writeRev(1, 5) // dist=2 > out.length=1
          writeFixedLit(bw, 256)
          inflateRawBounded(bw.toBytes(), 64)
          return { passed: true }
        }
        case 'deflate_dyn_hlit_287_and_hdist_31': {
          for (const buf of [makeEobDyn(2, 287, 1, 0), makeEobDyn(2, 257, 31, 0)]) {
            try {
              inflateRawBounded(buf, 16)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'invalid hlit/hdist rejected')
        }
        case 'deflate_dyn_eob_1bit_unassigned_bit1': {
          // 1. 1-bit EOB-only litTable fed unassigned bit 1
          // 2. Empty distTable invoked by match sym 257
          const bwEmptyDist = new TestBitWriter()
          writeDynamicHeader(
            bwEmptyDist,
            1,
            2,
            258,
            1,
            { 0: 2, 1: 2, 18: 2, 2: 2 },
            [
              [18, 138 - 11, 7],
              [18, 118 - 11, 7],
              [1], // 256 (EOB) = 1
              [1], // 257 (len=3) = 1
              [0], // dist 0 = 0 (empty distTable!)
            ],
          )
          bwEmptyDist.write(1, 1) // sym 257 -> invokes decodeSym(empty distTable)!
          for (const buf of [makeEobDyn(2, 257, 1, 1), bwEmptyDist.toBytes()]) {
            try {
              inflateRawBounded(buf, 16)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'unassigned huffman codes rejected')
        }
        case 'deflate_dyn_oversub_1bit_dist': {
          // Valid EOB-only litTable + hdist=3, distLens=[1, 1, 1] (maxLen=1, left=-1)!
          const bw = new TestBitWriter()
          writeDynamicHeader(
            bw,
            1,
            2,
            257,
            3,
            { 1: 2, 18: 2, 0: 2, 2: 2 },
            [
              [18, 138 - 11, 7],
              [18, 118 - 11, 7],
              [1], // sym 256 = 1
              [1], [1], [1], // distLens = [1, 1, 1]
            ],
          )
          bw.write(0, 1)
          inflateRawBounded(bw.toBytes(), 16)
          return { passed: true }
        }
        case 'deflate_dyn_incomplete_2bit_dist': {
          // Valid EOB-only litTable + hdist=1, distLens=[2] (maxLen=2, left>0)
          const bw = new TestBitWriter()
          writeDynamicHeader(
            bw,
            1,
            2,
            257,
            1,
            { 1: 2, 2: 2, 18: 2, 0: 2 },
            [
              [18, 138 - 11, 7],
              [18, 118 - 11, 7],
              [1], // sym 256 = 1
              [2], // distLens = [2] (incomplete!)
            ],
          )
          bw.write(0, 1)
          inflateRawBounded(bw.toBytes(), 16)
          return { passed: true }
        }
        case 'deflate_dyn_rle16_start_and_overshoot': {
          // 1. RLE 16 at idx=0 inside otherwise-valid block (if-false fills 3 zeros -> succeeds!)
          const bw16 = new TestBitWriter()
          writeDynamicHeader(
            bw16,
            1,
            2,
            257,
            1,
            { 0: 2, 1: 2, 16: 2, 18: 2 },
            [
              [16, 0, 2], // idx=0! (if bypassed -> 3 zeros, idx=3)
              [18, 138 - 11, 7], // +138 -> 141
              [18, 115 - 11, 7], // +115 -> 256
              [1], // sym 256 = 1
              [0], // dist 0 = 0
            ],
          )
          bw16.write(0, 1)
          // 2. RLE 17 overshoot at idx=257 with totalLens=258 (if-false fills capped to 258 -> succeeds!)
          const bwOver = new TestBitWriter()
          writeDynamicHeader(
            bwOver,
            1,
            2,
            257,
            1,
            { 1: 2, 17: 2, 18: 2, 0: 2 },
            [
              [18, 138 - 11, 7],
              [18, 118 - 11, 7],
              [1], // sym 256 = 1 (idx=257)
              [17, 0, 3], // repeat=3 -> idx+3=260 > 258!
            ],
          )
          bwOver.write(0, 1)
          for (const buf of [bw16.toBytes(), bwOver.toBytes()]) {
            try {
              inflateRawBounded(buf, 16)
              return { passed: false }
            } catch (err) {
              if (!(err instanceof RtrpError) || err.code !== 'decompression_failed') throw err
            }
          }
          throw new RtrpError('decompression_failed', 'RLE16 start and RLE overshoot rejected')
        }
        case 'deflate_dyn_missing_eob': {
          // Complete 2-symbol litTable (sym 0=1, sym 1=1, allLens[256]=0), cap=1, 2 literal bits:
          // Original throws decompression_failed; if-false emits 2 literals -> throws decompressed_overflow!
          const bw = new TestBitWriter()
          writeDynamicHeader(
            bw,
            1,
            2,
            257,
            1,
            { 1: 2, 18: 2, 0: 2, 2: 2 },
            [
              [1], // sym 0 = 1
              [1], // sym 1 = 1
              [18, 138 - 11, 7], // 2..139
              [18, 118 - 11, 7], // 140..257 (incl. sym 256=0 & dist 0=0)
            ],
          )
          bw.write(0, 1)
          bw.write(1, 1)
          inflateRawBounded(bw.toBytes(), 1)
          return { passed: true }
        }
        case 'gzip_fname_65536_fail': {
          gunzipBounded(buildCustomGzip(sample, { fname: FNAME_65536 }), 16)
          return { passed: true }
        }
        default: {
          // 'deflate_aligned_sp0'
          const raw = new TextEncoder().encode('hello world'.repeat(50))
          const cmp = compressPayload(raw, 'deflate_raw')
          const dec = decompressPayload(cmp, 'deflate_raw', raw.length)
          return { passed: dec.length === raw.length && dec[0] === raw[0] }
        }
      }
    })
    observe('result', res)
  },
  check: (_h, trace, expected) =>
    differs('result', 'compress-contract', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'corrupted-zstd-roundtrip',
      law: 'compress-contract',
      history: { constructed: 'roundtrip-zstd' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: true, value: { roundtrip: [0], gzipHeaderOk: true } } }
            : obs,
        ),
    },
    {
      name: 'wrong-overflow-error-code',
      law: 'compress-contract',
      history: { constructed: 'fault-overflow' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? { ...obs, value: { ok: false, errorKind: 'rtrp', code: 'decompression_failed' } }
            : obs,
        ),
    },
  ],
  timeout: 30_000,
})

// ===========================================================================
// Property 4: compress-bounds-o1-work (kills gzip/zstd early bounds-check OOB scans)
// ===========================================================================

const BOUNDS_WORK_CASES: readonly { readonly id: string }[] = [
  { id: 'gzip-fextra-fhcrc-xlen-65535' },
  { id: 'gzip-fextra-pure-trunc-20b' },
  { id: 'gzip-fextra-exact-eof-20b' },
  { id: 'gzip-fhcrc-trunc-after-long-fname' },
  { id: 'gzip-trunc-hdr-o1' },
  { id: 'gzip-fname-unterm-o1' },
  { id: 'zstd-trunc-blk-hdr-o1' },
  { id: 'empty-deflate-o1' },
  { id: 'zstd-huff-fse-end-eq-litend-o1' },
  { id: 'zstd-huff-direct-end-eq-litend-o1' },
  { id: 'zstd-huff1-empty-stream-o1' },
  { id: 'zstd-huff1-trunc-o1' },
  { id: 'zstd-huff4-p4-eq-end-o1' },
  { id: 'zstd-fse-trunc-dist-o1' },
  { id: 'zstd-fse-zero-rep-ff-o1' },
  { id: 'zstd-rle-sym-oob-o1' },
  { id: 'zstd-litend-eq-blockend-o1' },
  { id: 'zstd-cmp-blk-size0-o1' },
  { id: 'zstd-cmp-blk-size1-o1' },
  { id: 'zstd-ns-2b-trunc-o1' },
  { id: 'zstd-ns-3b-trunc-o1' },
  { id: 'zstd-ns-3b-trunc1-o1' },
]

oracleProperty({
  id: 'compress-bounds-o1-work',
  owns: ['src/compress.ts'],
  law: {
    statement:
      'gunzipBounded, inspectZstdSingleFrame, and decompressZstdBounded reject truncated gzip headers, FEXTRA, unterminated FNAME, FHCRC, Zstd frame/Huffman headers, and 4-stream jump tables in O(1) work without scanning out-of-bounds bytes or entering downstream decoders.',
    authority: 'docs/protocol.md §4.3',
    limits: 'Crafted hostile truncated gzip and Zstd headers.',
  },
  work: { ratio: 1.25 },
  histories: {
    enumerated: BOUNDS_WORK_CASES,
    states: ['oob-rejected-o1'],
  },
  label: (c) => c.id,
  reached: () => ['oob-rejected-o1'],
  model: () => ({ ok: false as const, errorKind: 'rtrp' as const, code: 'decompression_failed' }),
  driver: (c, observe) => {
    const res = captureCall(() => {
      switch (c.id) {
        case 'gzip-fextra-fhcrc-xlen-65535':
          gunzipBounded(
            new Uint8Array([0x1f, 0x8b, 0x08, 0x06, 0, 0, 0, 0, 0, 255, 0xff, 0xff]),
            100,
          )
          break
        case 'gzip-fextra-pure-trunc-20b':
          gunzipBounded(
            new Uint8Array([
              0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 255, 0xff, 0xff,
              0, 0, 0, 0, 0, 0, 0, 0,
            ]),
            100,
          )
          break
        case 'gzip-fextra-exact-eof-20b':
          gunzipBounded(
            new Uint8Array([
              0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 255, 0x08, 0x00,
              0, 0, 0, 0, 0, 0, 0, 0,
            ]),
            100,
          )
          break
        case 'gzip-fhcrc-trunc-after-long-fname':
          gunzipBounded(
            new Uint8Array([
              0x1f, 0x8b, 0x08, 0x0a, 0, 0, 0, 0, 0, 255,
              ...new Array<number>(100).fill(0x61), 0x00, 0xaa,
            ]),
            100,
          )
          break
        case 'gzip-trunc-hdr-o1':
          gunzipBounded(new Uint8Array([0x1f, 0x8b, 0x08, 0x02]), 100)
          break
        case 'gzip-fname-unterm-o1':
          gunzipBounded(
            new Uint8Array([
              0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 255,
              ...new Array<number>(100).fill(0x61),
            ]),
            100,
          )
          break
        case 'empty-deflate-o1':
          inflateRawBounded(new Uint8Array(0), 10)
          break
        case 'zstd-huff-fse-end-eq-litend-o1': {
          // Valid FSE header + stream filling exact litEnd (fseEnd === litEnd): must reject BEFORE decoding FSE weights & building Huffman table!
          const fseHdr = zstdFseHeaderBytes(5, [16, 16])
          const fseStream = zstdBackwardStream([[0, 5], [0, 5]])
          const fseBody = [fseHdr.length + fseStream.length, ...fseHdr, ...fseStream]
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 0, 1, fseBody.length), ...fseBody, 0]),
          )
          decompressZstdBounded(frame, 100)
          break
        }
        case 'zstd-huff-direct-end-eq-litend-o1': {
          // Valid direct weights filling exact litEnd (pos === litEnd): must reject BEFORE building Huffman table!
          const dirH = zstdDirectHuffHeader([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 1])
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 0, 1, dirH.length), ...dirH, 0]),
          )
          decompressZstdBounded(frame, 100)
          break
        }
        case 'zstd-huff1-empty-stream-o1': {
          // 4-stream Huffman (regenSize=400, q=100) with empty stream 1 (s1=0, p1===p2), s2=[0xff], s3=256 (buf[start+5]=0x01 !== 0!):
          // must reject at start >= end BEFORE entering the 100-iteration decodeHuffman1 loop with NaN bitPos!
          const dirH = zstdDirectHuffHeader([1])
          const s3 = new Array<number>(256).fill(0x01)
          const body4 = [...dirH, ...zstd4StreamPayload([], [0xff], s3, [0x01])]
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 1, 400, body4.length), ...body4, 0]),
          )
          decompressZstdBounded(frame, 512)
          break
        }
        case 'zstd-huff1-trunc-o1': {
          // lbt=2 with regenSize=400 and 1-byte stream 0x02 (only 1 bit!): must reject at bitPos < startBit on iter 1!
          const dirH = zstdDirectHuffHeader([1])
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 0, 400, dirH.length + 1), ...dirH, 0x02, 0]),
          )
          decompressZstdBounded(frame, 512)
          break
        }
        case 'zstd-huff4-p4-eq-end-o1': {
          // 4-stream Huffman with 3 valid 40-byte streams (319 symbols each) and p4 === end (empty 4th stream):
          // must reject at p4 >= end BEFORE decoding streams 1..3!
          const dirH = zstdDirectHuffHeader([1])
          const st40 = new Array<number>(40).fill(0)
          st40[39] = 0x80 // 319 bits -> 319 symbols
          const body4 = [...dirH, ...zstd4StreamPayload(st40, st40, st40, [])]
          const frame = zstdFrameBytes(
            0x00,
            [0x40],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 2, 1276, body4.length), ...body4, 0]),
          )
          decompressZstdBounded(frame, 2048)
          break
        }
        case 'zstd-fse-trunc-dist-o1': {
          // LL FSE (al=9) truncated to 1 byte followed by a 60-byte 0x00 trailing block:
          // must reject on iteration 1 at bitPos > endBits instead of running 36 iterations into block 2!
          const frame = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 2, [...zstdLitHdr(0, 0, 0), 1, 0x80, 0x04, 0x01]),
            ...zstdBlockBytes(1, 0, new Array<number>(60).fill(0)),
          ])
          decompressZstdBounded(frame, 100)
          break
        }
        case 'zstd-fse-zero-rep-ff-o1': {
          // Huffman FSE (al=5, maxSym=11): bits 4..8 = 00001 (val=1 -> count=0!) followed by 80 bytes of 0xff:
          // must reject at sym > maxSym in <= 5 iterations instead of looping 320 times!
          const fse = [0x10, 0xfe, ...new Array<number>(80).fill(0xff)]
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 0, 1, 1 + fse.length + 1), fse.length, ...fse, 0x01, 0]),
          )
          decompressZstdBounded(frame, 100)
          break
        }
        case 'zstd-rle-sym-oob-o1': {
          // ns=1000 with invalid RLE llc=40 (> 35): must reject in readSeqTable BEFORE running 1,000 sequence iterations!
          const frame = zstdFrameBytes(
            0x00,
            [0x40],
            zstdBlockBytes(1, 2, [...zstdLitHdr(0, 0, 0), 0x83, 0xe8, 0x54, 40, 0, 0, 0x01]),
          )
          decompressZstdBounded(frame, 2048)
          break
        }
        case 'zstd-litend-eq-blockend-o1': {
          // lbt=2 Huffman regenSize=400 with litEnd === blockEndPos (missing ns byte):
          // must reject at litEnd >= blockEndPos BEFORE decoding 400 Huffman literals!
          const dirH = zstdDirectHuffHeader([1])
          const st51 = new Array<number>(51).fill(0)
          st51[50] = 0x01 // 400 zero bits
          const frame = zstdFrameBytes(
            0x00,
            [0x00],
            zstdBlockBytes(1, 2, [...zstdLitHdr(2, 0, 400, dirH.length + st51.length), ...dirH, ...st51]),
          )
          decompressZstdBounded(frame, 512)
          break
        }
        case 'zstd-cmp-blk-size0-o1': {
          // blockType=2, blockSize=0 with following byte 0x0e (lbt=2, sf=3): must reject at blockSize < 2 BEFORE parsing literals header!
          const frame = zstdFrameBytes(0x20, [0x02], [...zstdBlockBytes(0, 2, []), 0x0e, 0x00, 0x00])
          decompressZstdBounded(frame, 10)
          break
        }
        case 'zstd-cmp-blk-size1-o1': {
          // blockType=2, blockSize=1 with body [0x0e] (lbt=2, sf=3): must reject at blockSize < 2 BEFORE parsing literals header!
          const frame = zstdFrameBytes(0x20, [0x02], zstdBlockBytes(1, 2, [0x0e]))
          decompressZstdBounded(frame, 10)
          break
        }
        case 'zstd-ns-2b-trunc-o1': {
          // Non-last compressed block truncated at [0x00, 0x80] (seqPos === blockEndPos) followed by [0x01, 0x54, 0, 0, 0]:
          // must reject at seqPos >= blockEndPos BEFORE peeking next block's bytes and entering readSeqTable/bitstream!
          const frame = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 2, [0x00, 0x80]),
            0x01, 0x54, 0x00, 0x00, 0x00,
          ])
          decompressZstdBounded(frame, 16)
          break
        }
        case 'zstd-ns-3b-trunc-o1': {
          // Non-last compressed block with 3-byte ns and exact seqPos + 3 === blockEndPos ([0x00, 0xff, 0x00, 0x00, 0x54])
          // followed by [0x01, 0x00, 0x00]: must reject at seqPos + 4 > blockEndPos BEFORE entering readSeqTable/bitstream!
          const frame = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 2, [0x00, 0xff, 0x00, 0x00, 0x54]),
            0x01, 0x00, 0x00,
          ])
          decompressZstdBounded(frame, 16)
          break
        }
        case 'zstd-ns-3b-trunc1-o1': {
          // Non-last compressed block truncated right after 0xff ([0x00, 0xff], seqPos === blockEndPos)
          // followed by [0x00, 0x00, 0x54, 0, 0, 0]: must reject at seqPos + 4 > blockEndPos WITHOUT reading past blockEndPos!
          const frame = zstdFrameBytes(0x00, [0x00], [
            ...zstdBlockBytes(0, 2, [0x00, 0xff]),
            0x00, 0x00, 0x54, 0x00, 0x00, 0x00,
          ])
          decompressZstdBounded(frame, 16)
          break
        }
        default:
          inspectZstdSingleFrame(
            new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x60, 0x00, 0x00, 0x01, 0x00]),
            300,
          )
          break
      }
      return true
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'bounds-o1-work', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'accepts-truncated-fextra',
      law: 'bounds-o1-work',
      history: { enumerated: 'gzip-fextra-fhcrc-xlen-65535' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result' ? { ...obs, value: { ok: true, value: true } } : obs,
        ),
    },
  ],
  timeout: 30_000,
})



