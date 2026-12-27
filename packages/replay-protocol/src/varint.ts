import { RtrpError } from './errors.js'

export const U64_MAX = 0xffff_ffff_ffff_ffffn
export const I64_MIN = -(1n << 63n)
export const I64_MAX = (1n << 63n) - 1n
export const U32_MAX = 0xffff_ffff
export const I32_MIN = -0x8000_0000
export const I32_MAX = 0x7fff_ffff
export const MAX_SAFE_U64 = BigInt(Number.MAX_SAFE_INTEGER)
export const MIN_SAFE_I64 = BigInt(Number.MIN_SAFE_INTEGER)

export interface VarintBigIntResult {
  readonly value: bigint
  readonly bytesRead: number
}

export interface VarintNumberResult {
  readonly value: number
  readonly bytesRead: number
}

/** Encodes an unsigned 64-bit integer as canonical minimal LEB128 (1..10 bytes). */
export function encodeUvarint(val: bigint, out: number[]): void {
  if (val < 0n || val > U64_MAX) {
    throw new RtrpError('integer_out_of_range', 'uvarint value out of u64 range')
  }
  let v = val
  do {
    let byte = Number(v & 0x7fn)
    v = (v >> 7n) & 0x01ff_ffff_ffff_ffffn
    if (v !== 0n) {
      byte |= 0x80
    }
    out.push(byte)
  } while (v !== 0n)
}

/** Decodes an unsigned 64-bit LEB128 integer starting at `offset`. */
export function decodeUvarint(buf: Uint8Array, offset = 0): VarintBigIntResult {
  let val = 0n
  for (let i = 0; ; i++) {
    const idx = offset + i
    if (idx >= buf.length) {
      throw new RtrpError('unexpected_eof', 'unexpected EOF while decoding LEB128 varint')
    }
    const byte = buf[idx]!
    if (i === 9 && byte > 0x01) {
      throw new RtrpError('varint_overflow', 'LEB128 varint overflow (> 64 bits)')
    }
    val |= BigInt(byte & 0x7f) << BigInt(i * 7)
    if ((byte & 0x80) === 0) {
      return { value: val, bytesRead: i + 1 }
    }
  }
}

/** Encodes a 32-bit unsigned integer as LEB128. */
export function encodeUvarint32(val: number, out: number[]): void {
  if (!Number.isInteger(val) || val < 0 || val > U32_MAX) {
    throw new RtrpError('integer_out_of_range', 'uvarint32 value out of u32 range')
  }
  encodeUvarint(BigInt(val), out)
}

/** Decodes a 32-bit unsigned LEB128 integer, rejecting values > u32::MAX. */
export function decodeUvarint32(buf: Uint8Array, offset = 0): VarintNumberResult {
  const { value, bytesRead } = decodeUvarint(buf, offset)
  if (value > 0xffff_ffffn) {
    throw new RtrpError('integer_out_of_range', 'uvarint32 exceeded u32::MAX')
  }
  return { value: Number(value), bytesRead }
}

/** ZigZag-encodes signed 64-bit integer into unsigned 64-bit integer (`0->0, -1->1, 1->2, -2->3`). */
export function zigzagEncode(val: bigint): bigint {
  if (val < I64_MIN || val > I64_MAX) {
    throw new RtrpError('integer_out_of_range', 'svarint value out of i64 range')
  }
  return val >= 0n ? val << 1n : (-val << 1n) - 1n
}

/** ZigZag-decodes unsigned 64-bit integer back into signed 64-bit integer. */
export function zigzagDecode(u: bigint): bigint {
  if (u < 0n || u > U64_MAX) {
    throw new RtrpError('integer_out_of_range', 'zigzag input out of u64 range')
  }
  return (u & 1n) === 0n ? u >> 1n : -((u >> 1n) + 1n)
}

/** Encodes a signed 64-bit integer via ZigZag + LEB128. */
export function encodeSvarint(val: bigint, out: number[]): void {
  encodeUvarint(zigzagEncode(val), out)
}

/** Decodes a signed 64-bit ZigZag LEB128 integer starting at `offset`. */
export function decodeSvarint(buf: Uint8Array, offset = 0): VarintBigIntResult {
  const { value, bytesRead } = decodeUvarint(buf, offset)
  return { value: zigzagDecode(value), bytesRead }
}

/** Encodes a signed 32-bit integer via ZigZag + LEB128. */
export function encodeSvarint32(val: number, out: number[]): void {
  if (!Number.isInteger(val) || val < I32_MIN || val > I32_MAX) {
    throw new RtrpError('integer_out_of_range', 'svarint32 value out of i32 range')
  }
  encodeSvarint(BigInt(val), out)
}

/** Decodes a signed 32-bit ZigZag LEB128 integer, rejecting values outside i32 range. */
export function decodeSvarint32(buf: Uint8Array, offset = 0): VarintNumberResult {
  const { value, bytesRead } = decodeSvarint(buf, offset)
  if (value < -0x8000_0000n || value > 0x7fff_ffffn) {
    throw new RtrpError('integer_out_of_range', 'svarint32 out of i32 range')
  }
  return { value: Number(value), bytesRead }
}
