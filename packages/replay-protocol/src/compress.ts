import { deflateSync, gzipSync } from 'fflate'
import { crc32 } from './crc32.js'
import { RtrpError } from './errors.js'
import { MAX_UNCOMPRESSED_LEN } from './types.js'
import type { Compression } from './types.js'

// 1 << ZSTD_WINDOW_LOG_MAX (22) = 4 MiB hard window cap matching Rust ratata-core.
const ZSTD_WINDOW_SIZE_MAX = 4_194_304n
const ZSTD_MAX_BLOCK_SIZE = 131_072

const XXH_P1 = 0x9e3779b185ebca87n
const XXH_P2 = 0xc2b2ae3d27d4eb4fn
const XXH_P3 = 0x165667b19e3779f9n
const XXH_P4 = 0x85ebca77c2b2ae63n
const XXH_P5 = 0x27d4eb2f165667c5n
const MASK64 = 0xffff_ffff_ffff_ffffn

export interface ZstdFrameInfo {
  readonly frameContentSize: bigint | null
  readonly windowSize: bigint
  readonly expectedChecksum: number | null
  readonly headerEnd: number
  readonly blockEnd: number
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  )
}

function readU64LEBigInt(buf: Uint8Array, offset: number): bigint {
  const lo = BigInt(readU32LE(buf, offset))
  const hi = BigInt(readU32LE(buf, offset + 4))
  return lo | (hi << 32n)
}

function concatChunks(chunks: readonly Uint8Array[], totalLen: number): Uint8Array {
  const out = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function rotl64(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK64
}

function xxhRound(acc: bigint, input: bigint): bigint {
  return (rotl64((acc + ((input * XXH_P2) & MASK64)) & MASK64, 31n) * XXH_P1) & MASK64
}

function xxhMergeRound(acc: bigint, val: bigint): bigint {
  return (((acc ^ xxhRound(0n, val)) * XXH_P1 + XXH_P4) & MASK64)
}

/** Computes the low 32 bits of XXH64(data, seed = 0) per RFC 8878 §3.1.1.4. */
export function xxh64Low32(data: Uint8Array): number {
  const len = data.length
  let pos = 0
  let h64: bigint

  if (len >= 32) {
    let v1 = (XXH_P1 + XXH_P2) & MASK64
    let v2 = XXH_P2
    let v3 = 0n
    let v4 = (-XXH_P1) & MASK64
    const limit = len - 32
    while (pos <= limit) {
      v1 = xxhRound(v1, readU64LEBigInt(data, pos))
      v2 = xxhRound(v2, readU64LEBigInt(data, pos + 8))
      v3 = xxhRound(v3, readU64LEBigInt(data, pos + 16))
      v4 = xxhRound(v4, readU64LEBigInt(data, pos + 24))
      pos += 32
    }
    h64 = (rotl64(v1, 1n) + rotl64(v2, 7n) + rotl64(v3, 12n) + rotl64(v4, 18n)) & MASK64
    h64 = xxhMergeRound(h64, v1)
    h64 = xxhMergeRound(h64, v2)
    h64 = xxhMergeRound(h64, v3)
    h64 = xxhMergeRound(h64, v4)
  } else {
    h64 = XXH_P5
  }

  h64 = (h64 + BigInt(len)) & MASK64

  while (pos + 8 <= len) {
    const k1 = xxhRound(0n, readU64LEBigInt(data, pos))
    h64 = ((rotl64(h64 ^ k1, 27n) * XXH_P1 + XXH_P4) & MASK64)
    pos += 8
  }

  if (pos + 4 <= len) {
    const k1 = (BigInt(readU32LE(data, pos)) * XXH_P1) & MASK64
    h64 = ((rotl64(h64 ^ k1, 23n) * XXH_P2 + XXH_P3) & MASK64)
    pos += 4
  }

  while (pos < len) {
    const k1 = (BigInt(data[pos]!) * XXH_P5) & MASK64
    h64 = (rotl64(h64 ^ k1, 11n) * XXH_P1) & MASK64
    pos += 1
  }

  h64 ^= h64 >> 33n
  h64 = (h64 * XXH_P2) & MASK64
  h64 ^= h64 >> 29n
  h64 = (h64 * XXH_P3) & MASK64
  h64 ^= h64 >> 32n
  return Number(h64 & 0xffff_ffffn)
}

/**
 * Pure-TS isomorphic RFC 8878 Zstd single-segment frame encoder using Raw and RLE blocks
 * plus a verified 32-bit XXH64 content checksum. Compatible with libzstd and Node zlib
 * across Browser, React Native, and Node with zero environment-specific branches.
 */
export function encodeZstdRawFrame(raw: Uint8Array): Uint8Array {
  const len = raw.length
  const parts: Uint8Array[] = []
  let totalBytes = 0

  const header: number[] = [0x28, 0xb5, 0x2f, 0xfd]
  if (len <= 255) {
    header.push(0x24, len)
  } else if (len <= 65_791) {
    const v = len - 256
    header.push(0x64, v & 0xff, (v >>> 8) & 0xff)
  } else {
    header.push(
      0xa4,
      len & 0xff,
      (len >>> 8) & 0xff,
      (len >>> 16) & 0xff,
      (len >>> 24) & 0xff,
    )
  }
  const hdrBytes = new Uint8Array(header)
  parts.push(hdrBytes)
  totalBytes += hdrBytes.length

  if (len === 0) {
    const emptyBlock = new Uint8Array([0x01, 0x00, 0x00])
    parts.push(emptyBlock)
    totalBytes += 3
  } else {
    for (let offset = 0; offset < len; offset += ZSTD_MAX_BLOCK_SIZE) {
      const chunkLen = Math.min(ZSTD_MAX_BLOCK_SIZE, len - offset)
      const lastBit = offset + chunkLen === len ? 1 : 0
      let uniform = false
      if (chunkLen >= 4) {
        uniform = true
        const first = raw[offset]!
        for (let i = 1; i < chunkLen; i++) {
          if (raw[offset + i]! !== first) {
            uniform = false
            break
          }
        }
      }
      if (uniform) {
        const blkHdr = lastBit | (1 << 1) | (chunkLen << 3)
        const rleBlock = new Uint8Array([
          blkHdr & 0xff,
          (blkHdr >>> 8) & 0xff,
          (blkHdr >>> 16) & 0xff,
          raw[offset]!,
        ])
        parts.push(rleBlock)
        totalBytes += 4
      } else {
        const blkHdr = lastBit | (chunkLen << 3)
        const rawHdr = new Uint8Array([
          blkHdr & 0xff,
          (blkHdr >>> 8) & 0xff,
          (blkHdr >>> 16) & 0xff,
        ])
        parts.push(rawHdr, raw.subarray(offset, offset + chunkLen))
        totalBytes += 3 + chunkLen
      }
    }
  }

  const checksum = xxh64Low32(raw)
  const trailer = new Uint8Array([
    checksum & 0xff,
    (checksum >>> 8) & 0xff,
    (checksum >>> 16) & 0xff,
    (checksum >>> 24) & 0xff,
  ])
  parts.push(trailer)
  totalBytes += 4

  return concatChunks(parts, totalBytes)
}

// ---------------------------------------------------------------------------
// Strict Pure-TS Bounded RFC 8878 Single-Frame Zstd Decoder
// ---------------------------------------------------------------------------

interface FseTable {
  readonly bits: number
  readonly sym: Uint8Array
  readonly nbits: Uint8Array
  readonly base: Uint16Array
}

interface HuffmanTable {
  readonly maxBits: number
  readonly sym: Uint8Array
  readonly nbits: Uint8Array
}

function highBit(v: number): number {
  return 31 - Math.clz32(v)
}

function readZstdBits(buf: Uint8Array, bitPos: number, n: number): number {
  const b = bitPos >>> 3
  const v =
    (buf[b]! | (buf[b + 1]! << 8) | (buf[b + 2]! << 16) | (buf[b + 3]! << 24)) >>> (bitPos & 7)
  return (v & ((1 << n) - 1)) >>> 0
}

function buildBaselines(bits: Uint8Array, start: number): Int32Array {
  const bl = new Int32Array(bits.length)
  let s = start
  for (let i = 0; i !== bits.length; i++) {
    bl[i] = s
    s += 1 << bits[i]!
  }
  return bl
}

// RFC 8878 §3.1.1.3.2.1.1 (36 LL symbols: 0..35)
const ZSTD_LL_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
])
const ZSTD_LL_BASE = buildBaselines(ZSTD_LL_BITS, 0)

// RFC 8878 §3.1.1.3.2.1.2 (53 ML symbols: 0..52)
const ZSTD_ML_BITS = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16,
])
const ZSTD_ML_BASE = buildBaselines(ZSTD_ML_BITS, 3)

function buildFseTable(freq: Int16Array, symCount: number, al: number): FseTable {
  const sz = 1 << al
  const sym = new Uint8Array(sz)
  const nbits = new Uint8Array(sz)
  const base = new Uint16Array(sz)
  const dstate = new Uint16Array(symCount)
  let highThreshold = sz

  for (let s = 0; s !== symCount; s++) {
    const f = freq[s]!
    if (f === -1) {
      sym[--highThreshold] = s
      dstate[s] = 1
    } else {
      dstate[s] = f
    }
  }

  const step = (sz >>> 1) + (sz >>> 3) + 3
  const mask = sz - 1
  let pos = 0
  for (let s = 0; s !== symCount; s++) {
    const f = freq[s]!
    for (let i = 0; i < f; i++) {
      sym[pos] = s
      do {
        pos = (pos + step) & mask
      } while (pos >= highThreshold)
    }
  }

  for (let i = 0; i !== sz; i++) {
    const s = sym[i]!
    const ns = dstate[s]!
    dstate[s] = ns + 1
    const nb = al - highBit(ns)
    nbits[i] = nb
    base[i] = (ns << nb) - sz
  }

  return { bits: al, sym, nbits, base }
}

function makeRleFseTable(symbol: number): FseTable {
  return {
    bits: 0,
    sym: new Uint8Array([symbol]),
    nbits: new Uint8Array(1),
    base: new Uint16Array(1),
  }
}

// RFC 8878 §3.1.1.3.2.2 predefined FSE normalized distributions
const ZSTD_DEFAULT_LL = buildFseTable(
  new Int16Array([
    4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
    2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
    -1, -1, -1, -1,
  ]),
  36,
  6,
)
const ZSTD_DEFAULT_OF = buildFseTable(
  new Int16Array([
    1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
  ]),
  29,
  5,
)
const ZSTD_DEFAULT_ML = buildFseTable(
  new Int16Array([
    1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    -1, -1, -1, -1, -1, -1, -1,
  ]),
  53,
  6,
)

function readFseTable(
  buf: Uint8Array,
  start: number,
  end: number,
  maxAl: number,
  maxSym: number,
): readonly [number, FseTable] {
  const al = (buf[start]! & 0x0f) + 5
  if (al > maxAl) {
    throw new RtrpError('decompression_failed', 'zstd FSE accuracy log exceeds maximum')
  }
  const sz = 1 << al
  const freq = new Int16Array(maxSym + 1)
  const endBits = end << 3
  let bitPos = (start << 3) + 4
  let probs = sz
  let sym = 0

  while (probs !== 0) {
    if (sym > maxSym) {
      throw new RtrpError('decompression_failed', 'zstd FSE symbol exceeds maximum')
    }
    const bits = highBit(probs + 1)
    const msk = (1 << (bits + 1)) - 1
    const msk1 = (1 << bits) - 1
    const msv = msk - probs - 1
    const byteIdx = bitPos >>> 3
    const raw =
      ((buf[byteIdx]! | (buf[byteIdx + 1]! << 8) | (buf[byteIdx + 2]! << 16)) >>> (bitPos & 7)) &
      msk
    const sval = raw & msk1
    let val: number
    if (sval < msv) {
      bitPos += bits
      val = sval
    } else {
      bitPos += bits + 1
      val = raw > msk1 ? raw - msv : raw
    }
    if (bitPos > endBits) {
      throw new RtrpError('decompression_failed', 'truncated zstd FSE distribution')
    }
    const count = val - 1
    freq[sym++] = count
    probs -= count === -1 ? 1 : count
    if (count === 0) {
      let rep = 3
      while (rep === 3) {
        const rIdx = bitPos >>> 3
        rep = ((buf[rIdx]! | (buf[rIdx + 1]! << 8)) >>> (bitPos & 7)) & 3
        bitPos += 2
        sym += rep
        if (sym > maxSym) {
          throw new RtrpError('decompression_failed', 'zstd FSE zero repeat exceeds maximum symbol')
        }
      }
    }
  }

  return [(bitPos + 7) >>> 3, buildFseTable(freq, sym, al)]
}

function readHuffmanTable(
  buf: Uint8Array,
  start: number,
  end: number,
): readonly [number, HuffmanTable] {
  const hb = buf[start]!
  const hw = new Uint8Array(256)
  let wc = 0
  let pos: number

  if (hb < 128) {
    const fseStart = start + 1
    const fseEnd = fseStart + hb
    if (fseEnd >= end) {
      throw new RtrpError('decompression_failed', 'invalid zstd huffman FSE header size')
    }
    const [streamStart, fdt] = readFseTable(buf, fseStart, fseEnd, 6, 11)
    const lb = buf[fseEnd - 1]!
    if (lb === 0) {
      throw new RtrpError('decompression_failed', 'missing zstd huffman FSE sentinel')
    }
    const epos = streamStart << 3
    let fpos = (fseEnd << 3) - 8 + highBit(lb)
    let st1 = 0
    let st2 = 0
    let btr1 = fdt.bits
    let btr2 = fdt.bits
    if (fpos < epos + btr1 * 2) {
      throw new RtrpError('decompression_failed', 'truncated zstd huffman FSE initial states')
    }
    // Single-step alternating dual-state decode bounded to <= 256 iterations.
    while (wc <= 255) {
      fpos -= btr1
      if (fpos < epos) break
      st1 += readZstdBits(buf, fpos, btr1)
      hw[wc++] = fdt.sym[st1]!
      const nextBtr = fdt.nbits[st1]!
      const nextSt = fdt.base[st1]!
      btr1 = btr2
      st1 = st2
      btr2 = nextBtr
      st2 = nextSt
    }
    if (wc > 255) {
      throw new RtrpError('decompression_failed', 'zstd huffman weight count exceeds 255')
    }
    pos = fseEnd
  } else {
    wc = hb - 127
    const byteCount = (wc + 1) >>> 1
    pos = start + 1 + byteCount
    if (pos >= end) {
      throw new RtrpError('decompression_failed', 'truncated zstd direct huffman weights')
    }
    for (let i = 0; i !== byteCount; i++) {
      const byte = buf[start + 1 + i]!
      hw[i << 1] = byte >>> 4
      hw[(i << 1) | 1] = byte & 0x0f
    }
  }

  let wes = 0
  for (let i = 0; i !== wc; i++) {
    const wt = hw[i]!
    if (wt !== 0) {
      wes += 1 << (wt - 1)
    }
  }
  if (wes === 0) {
    throw new RtrpError('decompression_failed', 'empty zstd huffman weight sum')
  }
  const maxBits = (highBit(wes) + 1) | 0
  if (maxBits > 11) {
    throw new RtrpError('decompression_failed', 'zstd huffman max bits exceeds 11')
  }
  const ts = 1 << maxBits
  const rem = ts - wes
  if ((rem & (rem - 1)) !== 0) {
    throw new RtrpError('decompression_failed', 'invalid zstd huffman weight sum')
  }
  hw[wc++] = highBit(rem) + 1

  const rankCount = new Uint16Array(12)
  for (let i = 0; i !== wc; i++) {
    const wt = hw[i]!
    const bits = wt === 0 ? 0 : maxBits + 1 - wt
    hw[i] = bits
    rankCount[bits] = rankCount[bits]! + 1
  }
  if (rankCount[maxBits] === 0) {
    throw new RtrpError('decompression_failed', 'invalid zstd huffman table missing max-length symbol')
  }

  const rankIdx = new Uint16Array(12)
  const sym = new Uint8Array(ts)
  const nbits = new Uint8Array(ts)
  let idx = 0
  for (let b = maxBits; b !== 0; b--) {
    rankIdx[b] = idx
    const next = idx + rankCount[b]! * (1 << (maxBits - b))
    nbits.fill(b, idx, next)
    idx = next
  }
  for (let s = 0; s !== wc; s++) {
    const b = hw[s]!
    if (b !== 0) {
      const startIdx = rankIdx[b]!
      const span = 1 << (maxBits - b)
      sym.fill(s, startIdx, startIdx + span)
      rankIdx[b] = startIdx + span
    }
  }

  return [pos, { maxBits, sym, nbits }]
}

function decodeHuffman1(
  buf: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  outStart: number,
  outLen: number,
  hu: HuffmanTable,
): void {
  if (start >= end) {
    throw new RtrpError('decompression_failed', 'empty zstd huffman stream')
  }
  const lb = buf[end - 1]!
  if (lb === 0) {
    throw new RtrpError('decompression_failed', 'missing zstd huffman stream sentinel')
  }
  const startBit = start << 3
  let bitPos = (end << 3) - 8 + highBit(lb)
  const { maxBits, sym, nbits } = hu

  for (let i = 0; i !== outLen; i++) {
    const take = Math.min(bitPos - startBit, maxBits)
    const idx = readZstdBits(buf, bitPos - take, take) << (maxBits - take)
    const nb = nbits[idx]!
    bitPos -= nb
    if (bitPos < startBit) {
      throw new RtrpError('decompression_failed', 'truncated zstd huffman stream')
    }
    out[outStart + i] = sym[idx]!
  }
  if (bitPos !== startBit) {
    throw new RtrpError('decompression_failed', 'zstd huffman stream bit count mismatch')
  }
}

function decodeHuffman4(
  buf: Uint8Array,
  start: number,
  end: number,
  out: Uint8Array,
  outLen: number,
  hu: HuffmanTable,
): void {
  if (outLen < 6) {
    throw new RtrpError('decompression_failed', 'invalid zstd 4-stream huffman regen size')
  }
  const s1 = buf[start]! | (buf[start + 1]! << 8)
  const s2 = buf[start + 2]! | (buf[start + 3]! << 8)
  const s3 = buf[start + 4]! | (buf[start + 5]! << 8)
  const p1 = start + 6
  const p2 = p1 + s1
  const p3 = p2 + s2
  const p4 = p3 + s3
  if (p4 >= end) {
    throw new RtrpError('decompression_failed', 'zstd 4-stream jump table exceeds literals size')
  }
  const q = (outLen + 3) >>> 2
  decodeHuffman1(buf, p1, p2, out, 0, q, hu)
  decodeHuffman1(buf, p2, p3, out, q, q, hu)
  decodeHuffman1(buf, p3, p4, out, q * 2, q, hu)
  decodeHuffman1(buf, p4, end, out, q * 3, outLen - q * 3, hu)
}

function readSeqTable(
  buf: Uint8Array,
  pos: number,
  end: number,
  mode: number,
  predefined: FseTable,
  prev: FseTable | null,
  maxAl: number,
  maxSym: number,
): readonly [number, FseTable] {
  if (mode === 0) {
    return [pos, predefined]
  }
  if (mode === 1) {
    const sym = buf[pos]!
    if (sym > maxSym) {
      throw new RtrpError('decompression_failed', 'zstd RLE sequence symbol out of range')
    }
    return [pos + 1, makeRleFseTable(sym)]
  }
  if (mode === 2) {
    return readFseTable(buf, pos, end - 1, maxAl, maxSym)
  }
  if (prev === null) {
    throw new RtrpError('decompression_failed', 'zstd repeat sequence table without previous table')
  }
  return [pos, prev]
}

function checkZstdOutLimit(need: number, outCap: number, hasFcs: boolean): void {
  if (need > outCap) {
    throw new RtrpError(
      hasFcs ? 'decompression_failed' : 'decompressed_overflow',
      'zstd output exceeds limit',
    )
  }
}

/**
 * Pure-TS O(1) RFC 8878 single-frame header inspector:
 * validates magic, reserved bit, dictionary exclusion, `windowSize <= 4 MiB`
 * (`ZSTD_WINDOW_LOG_MAX = 22`) strictly BEFORE `frameContentSize > cap`, and checksum trailer layout.
 */
export function inspectZstdSingleFrame(compressed: Uint8Array, cap: number): ZstdFrameInfo {
  if (
    compressed.length < 9 ||
    compressed[0]! !== 0x28 ||
    compressed[1]! !== 0xb5 ||
    compressed[2]! !== 0x2f ||
    compressed[3]! !== 0xfd
  ) {
    throw new RtrpError('decompression_failed', 'invalid or non-standard zstd frame header')
  }

  const fhd = compressed[4]!
  if ((fhd & 0x08) !== 0) {
    throw new RtrpError('decompression_failed', 'zstd reserved frame header bit set')
  }

  const fcsFlag = (fhd >>> 6) & 0x03
  const singleSegment = ((fhd >>> 5) & 0x01) !== 0
  const hasContentChecksum = ((fhd >>> 2) & 0x01) !== 0
  const dictIdFlag = fhd & 0x03

  if (dictIdFlag !== 0) {
    throw new RtrpError('decompression_failed', 'external zstd dictionary not supported')
  }

  const blockEnd = hasContentChecksum ? compressed.length - 4 : compressed.length
  let pos = 5
  let windowSize = 0n

  if (!singleSegment) {
    const wd = compressed[pos]!
    pos += 1
    const exponent = wd >>> 3
    const mantissa = wd & 0x07
    const windowBase = 1n << BigInt(10 + exponent)
    windowSize = windowBase + (windowBase >> 3n) * BigInt(mantissa)
  }

  const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag
  if (pos + fcsSize + 3 > blockEnd) {
    throw new RtrpError('decompression_failed', 'truncated zstd frame header')
  }

  let frameContentSize: bigint | null = null
  if (fcsSize === 1) {
    frameContentSize = BigInt(compressed[pos]!)
  } else if (fcsSize === 2) {
    frameContentSize = BigInt((compressed[pos]! | (compressed[pos + 1]! << 8)) + 256)
  } else if (fcsSize === 4) {
    frameContentSize = BigInt(readU32LE(compressed, pos))
  } else if (fcsSize === 8) {
    frameContentSize = readU64LEBigInt(compressed, pos)
  }
  pos += fcsSize

  if (singleSegment) {
    windowSize = frameContentSize!
  }
  if (windowSize > ZSTD_WINDOW_SIZE_MAX) {
    throw new RtrpError('decompression_failed', 'zstd window size exceeds ZSTD_WINDOW_LOG_MAX')
  }
  if (frameContentSize !== null && frameContentSize > BigInt(cap)) {
    throw new RtrpError('decompressed_overflow', 'zstd frame content size exceeds cap')
  }

  const expectedChecksum = hasContentChecksum ? readU32LE(compressed, blockEnd) : null
  return { frameContentSize, windowSize, expectedChecksum, headerEnd: pos, blockEnd }
}

/**
 * Strict, bounded pure-TS single-frame RFC 8878 Zstd decompressor.
 * Enforces window/FCS/block/literals/sequence bounds and output cap on every step in O(output) CPU
 * and verifies optional 32-bit XXH64 content checksums.
 */
export function decompressZstdBounded(compressed: Uint8Array, cap: number): Uint8Array {
  const info = inspectZstdSingleFrame(compressed, cap)
  const windowSizeNum = Number(info.windowSize)
  const maxBlockSize = Math.min(windowSizeNum, ZSTD_MAX_BLOCK_SIZE)
  const hasFcs = info.frameContentSize !== null
  const outCap = hasFcs ? Number(info.frameContentSize) : cap
  const out = new Uint8Array(outCap)

  let huffTable: HuffmanTable | null = null
  let llTable: FseTable | null = null
  let ofTable: FseTable | null = null
  let mlTable: FseTable | null = null
  let rep0 = 1
  let rep1 = 4
  let rep2 = 8
  let totalOut = 0
  let pos = info.headerEnd
  let lastBlock = false

  while (pos + 3 <= info.blockEnd) {
    if (lastBlock) {
      throw new RtrpError('decompression_failed', 'trailing bytes after zstd last block')
    }
    const b0 = compressed[pos]!
    const b1 = compressed[pos + 1]!
    const b2 = compressed[pos + 2]!
    pos += 3

    lastBlock = (b0 & 0x01) !== 0
    const blockType = (b0 >>> 1) & 0x03
    const blockSize = (b0 >>> 3) | (b1 << 5) | (b2 << 13)

    if (blockType === 3 || blockSize > maxBlockSize) {
      throw new RtrpError('decompression_failed', 'invalid zstd block header')
    }

    if (blockType === 0) {
      if (pos + blockSize > info.blockEnd) {
        throw new RtrpError('decompression_failed', 'truncated zstd raw block')
      }
      checkZstdOutLimit(totalOut + blockSize, outCap, hasFcs)
      out.set(compressed.subarray(pos, pos + blockSize), totalOut)
      totalOut += blockSize
      pos += blockSize
    } else if (blockType === 1) {
      if (pos >= info.blockEnd) {
        throw new RtrpError('decompression_failed', 'truncated zstd RLE block')
      }
      checkZstdOutLimit(totalOut + blockSize, outCap, hasFcs)
      out.fill(compressed[pos]!, totalOut, totalOut + blockSize)
      totalOut += blockSize
      pos += 1
    } else {
      const blockStart = pos
      const blockEndPos = blockStart + blockSize
      if (blockEndPos > info.blockEnd) {
        throw new RtrpError('decompression_failed', 'truncated zstd compressed block')
      }

      if (blockSize < 2) {
        throw new RtrpError('decompression_failed', 'invalid zstd compressed block size')
      }

      const lh0 = compressed[blockStart]!
      const lbt = lh0 & 0x03
      const sf = (lh0 >>> 2) & 0x03
      let regenSize: number
      let litDataStart: number
      let litEnd: number

      if (lbt < 2) {
        if ((sf & 1) === 0) {
          litDataStart = blockStart + 1
          regenSize = lh0 >>> 3
        } else if (sf === 1) {
          litDataStart = blockStart + 2
          regenSize = (lh0 >>> 4) | (compressed[blockStart + 1]! << 4)
        } else {
          litDataStart = blockStart + 3
          regenSize =
            (lh0 >>> 4) |
            (compressed[blockStart + 1]! << 4) |
            (compressed[blockStart + 2]! << 12)
        }
        litEnd = litDataStart + (lbt === 0 ? regenSize : 1)
      } else {
        let compSize: number
        if (sf < 2) {
          litDataStart = blockStart + 3
          const v =
            (lh0 >>> 4) |
            (compressed[blockStart + 1]! << 4) |
            (compressed[blockStart + 2]! << 12)
          regenSize = v & 0x3ff
          compSize = v >>> 10
        } else if (sf === 2) {
          litDataStart = blockStart + 4
          const v =
            ((lh0 >>> 4) |
              (compressed[blockStart + 1]! << 4) |
              (compressed[blockStart + 2]! << 12) |
              (compressed[blockStart + 3]! << 20)) >>>
            0
          regenSize = v & 0x3fff
          compSize = v >>> 14
        } else {
          litDataStart = blockStart + 5
          const lo =
            (lh0 >>> 4) |
            (compressed[blockStart + 1]! << 4) |
            (compressed[blockStart + 2]! << 12)
          regenSize = lo & 0x3ffff
          compSize =
            (compressed[blockStart + 2]! >>> 6) |
            (compressed[blockStart + 3]! << 2) |
            (compressed[blockStart + 4]! << 10)
        }
        litEnd = litDataStart + compSize
      }

      if (regenSize > maxBlockSize || litEnd >= blockEndPos) {
        throw new RtrpError('decompression_failed', 'invalid zstd literals section')
      }

      let literals: Uint8Array
      if (lbt === 0) {
        literals = compressed.subarray(litDataStart, litEnd)
      } else if (lbt === 1) {
        literals = new Uint8Array(regenSize).fill(compressed[litDataStart]!)
      } else {
        let streamStart = litDataStart
        if (lbt === 2) {
          ;[streamStart, huffTable] = readHuffmanTable(compressed, litDataStart, litEnd)
        } else if (huffTable === null) {
          throw new RtrpError('decompression_failed', 'zstd treeless literals without prior huffman table')
        }
        literals = new Uint8Array(regenSize)
        if (sf !== 0) {
          decodeHuffman4(compressed, streamStart, litEnd, literals, regenSize, huffTable)
        } else {
          decodeHuffman1(compressed, streamStart, litEnd, literals, 0, regenSize, huffTable)
        }
      }

      let seqPos = litEnd
      let ns = compressed[seqPos++]!
      if (ns === 255) {
        if (seqPos + 4 > blockEndPos) {
          throw new RtrpError('decompression_failed', 'truncated zstd sequence count')
        }
        ns = (compressed[seqPos]! | (compressed[seqPos + 1]! << 8)) + 0x7f00
        seqPos += 2
      } else if (ns > 127) {
        if (seqPos >= blockEndPos) {
          throw new RtrpError('decompression_failed', 'truncated zstd sequence count')
        }
        ns = ((ns - 128) << 8) + compressed[seqPos++]!
      }
      if (ns === 0) {
        if (seqPos !== blockEndPos) {
          throw new RtrpError('decompression_failed', 'trailing bytes in zstd zero-sequence block')
        }
        checkZstdOutLimit(totalOut + regenSize, outCap, hasFcs)
        out.set(literals, totalOut)
        totalOut += regenSize
      } else {
        const scm = compressed[seqPos++]!
        if ((scm & 0x03) !== 0) {
          throw new RtrpError('decompression_failed', 'reserved zstd sequence mode bits set')
        }

        ;[seqPos, llTable] = readSeqTable(
          compressed,
          seqPos,
          blockEndPos,
          (scm >>> 6) & 3,
          ZSTD_DEFAULT_LL,
          llTable,
          9,
          35,
        )
        ;[seqPos, ofTable] = readSeqTable(
          compressed,
          seqPos,
          blockEndPos,
          (scm >>> 4) & 3,
          ZSTD_DEFAULT_OF,
          ofTable,
          8,
          31,
        )
        ;[seqPos, mlTable] = readSeqTable(
          compressed,
          seqPos,
          blockEndPos,
          (scm >>> 2) & 3,
          ZSTD_DEFAULT_ML,
          mlTable,
          9,
          52,
        )

        const lb = compressed[blockEndPos - 1]!
        if (lb === 0) {
          throw new RtrpError('decompression_failed', 'missing zstd sequence bitstream sentinel')
        }
        const startBit = seqPos << 3
        let bitPos = (blockEndPos << 3) - 8 + highBit(lb)

        bitPos -= llTable.bits
        let llState = readZstdBits(compressed, bitPos, llTable.bits)
        bitPos -= ofTable.bits
        let ofState = readZstdBits(compressed, bitPos, ofTable.bits)
        bitPos -= mlTable.bits
        let mlState = readZstdBits(compressed, bitPos, mlTable.bits)

        let litPos = 0
        let blockOut = 0

        for (let i = 0; i !== ns; i++) {
          const ofc = ofTable.sym[ofState]!
          const mlc = mlTable.sym[mlState]!
          const llc = llTable.sym[llState]!

          bitPos -= ofc
          const offBase = 2 ** ofc + readZstdBits(compressed, bitPos, ofc)
          const mlBits = ZSTD_ML_BITS[mlc]!
          bitPos -= mlBits
          const ml = ZSTD_ML_BASE[mlc]! + readZstdBits(compressed, bitPos, mlBits)
          const llBits = ZSTD_LL_BITS[llc]!
          bitPos -= llBits
          const ll = ZSTD_LL_BASE[llc]! + readZstdBits(compressed, bitPos, llBits)

          if (!(bitPos >= startBit)) {
            throw new RtrpError('decompression_failed', 'truncated zstd sequence bitstream')
          }

          if (i + 1 !== ns) {
            const llNb = llTable.nbits[llState]!
            bitPos -= llNb
            llState = llTable.base[llState]! + readZstdBits(compressed, bitPos, llNb)
            const mlNb = mlTable.nbits[mlState]!
            bitPos -= mlNb
            mlState = mlTable.base[mlState]! + readZstdBits(compressed, bitPos, mlNb)
            const ofNb = ofTable.nbits[ofState]!
            bitPos -= ofNb
            ofState = ofTable.base[ofState]! + readZstdBits(compressed, bitPos, ofNb)
          }

          let offset: number
          if (offBase > 3) {
            offset = offBase - 3
            rep2 = rep1
            rep1 = rep0
            rep0 = offset
          } else {
            const repIdx = offBase - 1 + (ll === 0 ? 1 : 0)
            if (repIdx === 0) {
              offset = rep0
            } else if (repIdx === 1) {
              offset = rep1
              rep1 = rep0
              rep0 = offset
            } else if (repIdx === 2) {
              offset = rep2
              rep2 = rep1
              rep1 = rep0
              rep0 = offset
            } else {
              offset = rep0 - 1
              rep2 = rep1
              rep1 = rep0
              rep0 = offset
            }
          }

          if (litPos + ll > regenSize || blockOut + ll + ml > maxBlockSize) {
            throw new RtrpError('decompression_failed', 'zstd sequence exceeds literals or block maximum')
          }
          const maxDist = Math.min(totalOut + ll, windowSizeNum)
          if (offset === 0 || offset > maxDist) {
            throw new RtrpError('decompression_failed', 'zstd match offset out of range')
          }
          checkZstdOutLimit(totalOut + ll + ml, outCap, hasFcs)

          out.set(literals.subarray(litPos, litPos + ll), totalOut)
          litPos += ll
          totalOut += ll
          let src = totalOut - offset
          for (let j = 0; j !== ml; j++) {
            out[totalOut++] = out[src++]!
          }
          blockOut += ll + ml
        }

        if (bitPos !== startBit) {
          throw new RtrpError('decompression_failed', 'zstd sequence bitstream bit count mismatch')
        }

        const remLit = regenSize - litPos
        if (blockOut + remLit > maxBlockSize) {
          throw new RtrpError('decompression_failed', 'zstd trailing literals exceed block maximum')
        }
        checkZstdOutLimit(totalOut + remLit, outCap, hasFcs)
        out.set(literals.subarray(litPos, regenSize), totalOut)
        totalOut += remLit
      }

      pos = blockEndPos
    }
  }

  if (!lastBlock || pos !== info.blockEnd) {
    throw new RtrpError('decompression_failed', 'incomplete or trailing zstd frame data')
  }

  const result = out.subarray(0, totalOut)
  if (hasFcs && totalOut !== outCap) {
    throw new RtrpError('decompression_failed', 'zstd output size mismatch with frame content size')
  }
  if (info.expectedChecksum !== null && xxh64Low32(result) !== info.expectedChecksum) {
    throw new RtrpError('decompression_failed', 'zstd content checksum mismatch')
  }

  return result
}

// ---------------------------------------------------------------------------
// Strict Pure-TS Bounded RFC 1951 DeflateRaw & Multi-Member RFC 1952 Gzip
// ---------------------------------------------------------------------------

const DEFLATE_CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
])
const DEFLATE_LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
])
const DEFLATE_LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
])
const DEFLATE_DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
])
const DEFLATE_DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
])

interface DeflateHuffTable {
  readonly counts: Int32Array
  readonly symbols: Uint16Array
  readonly maxLen: number
}

function buildDeflateHuffman(lens: Uint8Array, offset: number, count: number): DeflateHuffTable {
  const counts = new Int32Array(16)
  for (let i = 0; i < count; i++) {
    const len = lens[offset + i]!
    counts[len] = counts[len]! + 1
  }
  let left = 1
  let maxLen = 0
  for (let bits = 1; bits <= 15; bits++) {
    const c = counts[bits]!
    if (c !== 0) {
      maxLen = bits
    }
    left = (left << 1) - c
  }
  if (left < 0 || (left !== 0 && maxLen > 1)) {
    throw new RtrpError('decompression_failed', 'invalid deflate huffman tree')
  }
  const offsets = new Int32Array(16)
  for (let bits = 1; bits !== 15; bits++) {
    offsets[bits + 1] = offsets[bits]! + counts[bits]!
  }
  const symbols = new Uint16Array(count)
  for (let sym = 0; sym < count; sym++) {
    const len = lens[offset + sym]!
    if (len !== 0) {
      const idx = offsets[len]!
      offsets[len] = idx + 1
      symbols[idx] = sym
    }
  }
  return { counts, symbols, maxLen }
}

const FIXED_LIT_TABLE: DeflateHuffTable = (() => {
  const symbols = new Uint16Array(288)
  let idx = 0
  for (let s = 256; s !== 280; s++) symbols[idx++] = s
  for (let s = 0; s !== 144; s++) symbols[idx++] = s
  for (let s = 280; s !== 288; s++) symbols[idx++] = s
  for (let s = 144; s !== 256; s++) symbols[idx++] = s
  return {
    counts: new Int32Array([0, 0, 0, 0, 0, 0, 0, 24, 152, 112]),
    symbols,
    maxLen: 9,
  }
})()

const FIXED_DIST_TABLE: DeflateHuffTable = {
  counts: new Int32Array([0, 0, 0, 0, 0, 32]),
  symbols: new Uint16Array([
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
  ]),
  maxLen: 5,
}

/**
 * Strict, bounded RFC 1951 DeflateRaw inflater shared by `deflate_raw` and `gunzipBounded`.
 * Enforces stored-block NLEN at any block position, rejects BTYPE=3, invalid symbols 286–287,
 * invalid distance codes 30–31, invalid Dynamic Huffman trees/RLE, distance > output length,
 * and aborts immediately before writing past `cap`.
 */
export function inflateRawBounded(
  compressed: Uint8Array,
  cap: number,
): { readonly data: Uint8Array; readonly bytesConsumed: number } {
  const inLen = compressed.length
  const out: number[] = []
  let bytePos = 0
  let bitBuf = 0
  let bitCount = 0

  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (bytePos === inLen) {
        throw new RtrpError('decompression_failed', 'unexpected end of deflate stream')
      }
      bitBuf |= compressed[bytePos++]! << bitCount
      bitCount += 8
    }
    const val = bitBuf & ((1 << n) - 1)
    bitBuf >>>= n
    bitCount = (bitCount - n) | 0
    return val
  }

  const decodeSym = (table: DeflateHuffTable): number => {
    let code = 0
    let first = 0
    let index = 0
    const { counts, symbols, maxLen } = table
    for (let len = 1; len <= maxLen; len++) {
      code |= readBits(1)
      const c = counts[len]!
      if (code - c < first) {
        return symbols[index + (code - first)]!
      }
      index += c
      first = (first + c) << 1
      code <<= 1
    }
    throw new RtrpError('decompression_failed', 'invalid deflate huffman code')
  }

  let bfinal = 0
  while (bfinal === 0) {
    bfinal = readBits(1)
    const btype = readBits(2)
    if (btype === 0) {
      bitBuf = 0
      bitCount = 0
      const len = readBits(16)
      const nlen = readBits(16)
      if ((len ^ nlen) !== 0xffff) {
        throw new RtrpError('decompression_failed', 'invalid deflate stored block NLEN')
      }
      if (bytePos + len > inLen) {
        throw new RtrpError('decompression_failed', 'truncated deflate stored block payload')
      }
      if (out.length + len > cap) {
        throw new RtrpError('decompressed_overflow', 'deflate payload exceeded uncompressed cap')
      }
      for (let i = 0; i < len; i++) {
        out.push(compressed[bytePos++]!)
      }
    } else if (btype === 3) {
      throw new RtrpError('decompression_failed', 'invalid deflate block type 3')
    } else {
      let litTable: DeflateHuffTable
      let distTable: DeflateHuffTable
      if (btype === 1) {
        litTable = FIXED_LIT_TABLE
        distTable = FIXED_DIST_TABLE
      } else {
        const hlit = readBits(5) + 257
        const hdist = readBits(5) + 1
        const hclen = readBits(4) + 4
        if (hlit > 286 || hdist > 30) {
          throw new RtrpError('decompression_failed', 'invalid deflate dynamic table lengths')
        }
        const codeLens = new Uint8Array(19)
        for (let i = 0; i < hclen; i++) {
          codeLens[DEFLATE_CL_ORDER[i]!] = readBits(3)
        }
        const codeTable = buildDeflateHuffman(codeLens, 0, 19)
        const totalLens = hlit + hdist
        const allLens = new Uint8Array(totalLens)
        let idx = 0
        while (idx < totalLens) {
          const sym = decodeSym(codeTable)
          if (sym < 16) {
            allLens[idx++] = sym
          } else {
            let repeat: number
            let val = 0
            if (sym === 16) {
              if (idx === 0) {
                throw new RtrpError('decompression_failed', 'invalid deflate RLE code 16 at start')
              }
              val = allLens[idx - 1]!
              repeat = 3 + readBits(2)
            } else if (sym === 17) {
              repeat = 3 + readBits(3)
            } else {
              repeat = 11 + readBits(7)
            }
            if (idx + repeat > totalLens) {
              throw new RtrpError('decompression_failed', 'deflate code length repeat overflow')
            }
            allLens.fill(val, idx, idx + repeat)
            idx += repeat
          }
        }
        if (allLens[256] === 0) {
          throw new RtrpError('decompression_failed', 'deflate dynamic block missing EOB symbol')
        }
        litTable = buildDeflateHuffman(allLens, 0, hlit)
        distTable = buildDeflateHuffman(allLens, hlit, hdist)
      }

      for (;;) {
        const sym = decodeSym(litTable)
        if (sym < 256) {
          if (out.length === cap) {
            throw new RtrpError('decompressed_overflow', 'deflate payload exceeded uncompressed cap')
          }
          out.push(sym)
        } else if (sym === 256) {
          break
        } else {
          if (sym > 285) {
            throw new RtrpError('decompression_failed', 'invalid deflate length symbol')
          }
          const lenIdx = sym - 257
          const matchLen = DEFLATE_LEN_BASE[lenIdx]! + readBits(DEFLATE_LEN_EXTRA[lenIdx]!)
          const distSym = decodeSym(distTable)
          if (distSym > 29) {
            throw new RtrpError('decompression_failed', 'invalid deflate distance symbol')
          }
          const dist = DEFLATE_DIST_BASE[distSym]! + readBits(DEFLATE_DIST_EXTRA[distSym]!)
          if (dist > out.length) {
            throw new RtrpError('decompression_failed', 'deflate match distance exceeds output')
          }
          if (out.length + matchLen > cap) {
            throw new RtrpError('decompressed_overflow', 'deflate payload exceeded uncompressed cap')
          }
          let src = out.length - dist
          for (let i = 0; i < matchLen; i++) {
            out.push(out[src++]!)
          }
        }
      }
    }
  }

  return { data: new Uint8Array(out), bytesConsumed: bytePos }
}

function skipGzipCString(buf: Uint8Array, pos: number): number {
  const nul = buf.indexOf(0, pos)
  if (nul === -1 || nul - pos > 65_535) {
    throw new RtrpError('decompression_failed', 'invalid gzip header string')
  }
  return nul + 1
}

/**
 * Strict RFC 1952 multi-member gzip decoder over `inflateRawBounded` + IEEE `crc32`.
 * Enforces header magic/CM/reserved flags, optional FEXTRA/FNAME/FCOMMENT/FHCRC,
 * per-member CRC-32 & ISIZE, shared `cap` across all members, and zero trailing bytes.
 */
export function gunzipBounded(compressed: Uint8Array, cap: number): Uint8Array {
  if (compressed.length === 0) {
    throw new RtrpError('decompression_failed', 'empty gzip stream')
  }

  const members: Uint8Array[] = []
  let totalOut = 0
  let offset = 0

  while (offset < compressed.length) {
    if (
      offset + 20 > compressed.length ||
      compressed[offset]! !== 0x1f ||
      compressed[offset + 1]! !== 0x8b ||
      compressed[offset + 2]! !== 0x08
    ) {
      throw new RtrpError('decompression_failed', 'invalid gzip header')
    }

    const flg = compressed[offset + 3]!
    if ((flg & 0xe0) !== 0) {
      throw new RtrpError('decompression_failed', 'reserved gzip flag bits set')
    }

    let pos = offset
    pos += 10

    if ((flg & 0x04) !== 0) {
      const xlen = compressed[pos]! | (compressed[pos + 1]! << 8)
      pos += 2 + xlen
      if (pos + 10 > compressed.length) {
        throw new RtrpError('decompression_failed', 'truncated gzip FEXTRA data')
      }
    }

    if ((flg & 0x08) !== 0) {
      pos = skipGzipCString(compressed, pos)
    }

    if ((flg & 0x10) !== 0) {
      pos = skipGzipCString(compressed, pos)
    }

    if ((flg & 0x02) !== 0) {
      if (pos + 12 > compressed.length) {
        throw new RtrpError('decompression_failed', 'truncated gzip FHCRC')
      }
      const expectedHcrc = compressed[pos]! | (compressed[pos + 1]! << 8)
      if ((crc32(compressed, offset, pos) & 0xffff) !== expectedHcrc) {
        throw new RtrpError('decompression_failed', 'gzip header CRC-16 mismatch')
      }
      pos += 2
    }

    const { data: memberOut, bytesConsumed } = inflateRawBounded(
      compressed.subarray(pos),
      cap - totalOut,
    )

    const trailerPos = pos + bytesConsumed
    if (trailerPos + 8 > compressed.length) {
      throw new RtrpError('decompression_failed', 'truncated gzip trailer')
    }

    const expectedCrc = readU32LE(compressed, trailerPos)
    const expectedIsize = readU32LE(compressed, trailerPos + 4)

    if (crc32(memberOut) !== expectedCrc) {
      throw new RtrpError('decompression_failed', 'gzip member CRC-32 mismatch')
    }
    if ((memberOut.length >>> 0) !== expectedIsize) {
      throw new RtrpError('decompression_failed', 'gzip member ISIZE mismatch')
    }

    members.push(memberOut)
    totalOut += memberOut.length
    offset = trailerPos + 8
  }

  return concatChunks(members, totalOut)
}

/** Compresses raw payload bytes using the specified RTRP v1 compression codec. */
export function compressPayload(raw: Uint8Array, compression: Compression): Uint8Array {
  switch (compression) {
    case 'none':
      return raw.slice()
    case 'zstd':
      return encodeZstdRawFrame(raw)
    case 'deflate_raw':
      return deflateSync(raw)
    default: {
      const out = gzipSync(raw, { mtime: 0 })
      out[9] = 255
      return out
    }
  }
}

/** Decompresses payload bytes under strict zip-bomb caps matching Rust `decompress_bounded`. */
export function decompressPayload(
  compressed: Uint8Array,
  compression: Compression,
  declaredUncompressedLen: number,
): Uint8Array {
  const cap = Math.min(declaredUncompressedLen, MAX_UNCOMPRESSED_LEN)

  let out: Uint8Array
  switch (compression) {
    case 'none':
      if (compressed.length !== declaredUncompressedLen) {
        throw new RtrpError(
          'length_mismatch',
          'uncompressed compression mode length mismatch',
        )
      }
      if (declaredUncompressedLen > MAX_UNCOMPRESSED_LEN) {
        throw new RtrpError('decompressed_overflow', 'uncompressed payload exceeds hard cap')
      }
      return compressed.slice()
    case 'deflate_raw': {
      const result = inflateRawBounded(compressed, cap)
      if (result.bytesConsumed !== compressed.length) {
        throw new RtrpError('decompression_failed', 'trailing bytes after deflate stream')
      }
      out = result.data
      break
    }
    case 'gzip':
      out = gunzipBounded(compressed, cap)
      break
    default:
      out = decompressZstdBounded(compressed, cap)
      break
  }

  if (out.length < declaredUncompressedLen) {
    throw new RtrpError('decompressed_length_mismatch', 'decompressed output shorter than declared')
  }
  return out
}
