import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  constants as zlibConstants,
  deflateRawSync,
  gzipSync as zlibGzipSync,
  zstdCompressSync,
  zstdDecompressSync,
} from 'node:zlib'
import { describe, expect, it } from 'vitest'
import {
  buildMobileReplayIndex,
  buildUnifiedTimeline,
  chunkFromJson,
  chunkToJson,
  compressPayload,
  crc32,
  decodeChunk,
  decodeChunkDetailed,
  decodeStream,
  decompressPayload,
  encodeChunk,
  encodePayloadRaw,
  encodeZstdRawFrame,
  MAX_UNCOMPRESSED_LEN,
  NODE_FLAG_HAS_TEXT,
  NODE_FLAG_MASKED,
  NODE_FLAG_VISIBLE,
  parseHeader,
  RECORD_KEYFRAME,
  RTRP_ERROR_CODES,
  RtrpError,
  seekToEvent,
  transcodeCompression,
  verifyChunkPrivacy,
  verifyPasswordLengthInvariance,
  verifyWirePrivacy,
  xxh64Low32,
  ZERO_UUID,
} from '../src/index.js'
import type { RtrpChunk, RtrpChunkJson } from '../src/index.js'
import { encodeSvarint32, encodeUvarint32 } from '../src/varint.js'
import { reconstructAt } from '../src/reconstructor.js'

interface ValidVectorEntry {
  readonly name: string
  readonly file: string
  readonly expected_json: string
  readonly description: string
  readonly file_bytes: number
  readonly file_sha256: string
  readonly uncompressed_len: number
  readonly compressed_len: number
  readonly uncompressed_payload_sha256: string
  readonly compression: string
  readonly capture_mode: string
  readonly has_crc32: boolean
  readonly deterministic_wire_bytes: boolean
}

interface InvalidVectorEntry {
  readonly name: string
  readonly file: string
  readonly description: string
  readonly file_bytes: number
  readonly file_sha256: string
  readonly expected_error: string
}

interface VectorManifest {
  readonly spec_version: number
  readonly protocol: string
  readonly valid: readonly ValidVectorEntry[]
  readonly invalid: readonly InvalidVectorEntry[]
}

const HERE = dirname(fileURLToPath(import.meta.url))
const VECTORS_DIR = resolve(HERE, '../../../spec/rtrp-vectors')

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function loadManifest(): VectorManifest {
  return JSON.parse(readFileSync(resolve(VECTORS_DIR, 'manifest.json'), 'utf8')) as VectorManifest
}

function encodeRawEnvelope(
  header: RtrpChunk['header'],
  uncompressedLen: number,
  compressed: Uint8Array,
): Uint8Array {
  // Build valid shell chunk then replace compressed length/bytes and recompute CRC-32.
  const shell = encodeChunk({
    header: { ...header, compression: 'none', has_crc32: false },
    payload:
      header.capture_mode === 'web_rrweb_ndjson'
        ? { kind: 'web_rrweb_ndjson', data: [] }
        : { kind: 'mobile', data: [] },
  })
  const compressionCode =
    header.compression === 'none'
      ? 0
      : header.compression === 'zstd'
        ? 1
        : header.compression === 'deflate_raw'
          ? 2
          : 3
  const modeCode =
    header.capture_mode === 'mobile_wireframe'
      ? 0
      : header.capture_mode === 'mobile_wireframe_tiles'
        ? 1
        : 2
  const flags =
    compressionCode |
    (modeCode << 2) |
    (header.has_crc32 ? 0x10 : 0) |
    (header.is_final ? 0x20 : 0) |
    (header.has_full_snapshot ? 0x40 : 0)

  const headerLen = shell[6]! | (shell[7]! << 8)
  const payloadOffset = 8 + headerLen
  const sdkVerLen = shell[68]!
  const lenOffset = 69 + sdkVerLen
  const out = new Uint8Array(payloadOffset + compressed.length + (header.has_crc32 ? 4 : 0))
  out.set(shell.subarray(0, payloadOffset))
  out[5] = flags
  out[lenOffset] = uncompressedLen & 0xff
  out[lenOffset + 1] = (uncompressedLen >>> 8) & 0xff
  out[lenOffset + 2] = (uncompressedLen >>> 16) & 0xff
  out[lenOffset + 3] = (uncompressedLen >>> 24) & 0xff
  out[lenOffset + 4] = compressed.length & 0xff
  out[lenOffset + 5] = (compressed.length >>> 8) & 0xff
  out[lenOffset + 6] = (compressed.length >>> 16) & 0xff
  out[lenOffset + 7] = (compressed.length >>> 24) & 0xff
  out.set(compressed, payloadOffset)
  if (header.has_crc32) {
    const payloadEnd = payloadOffset + compressed.length
    const checksum = crc32(out, 0, payloadEnd)
    out[payloadEnd] = checksum & 0xff
    out[payloadEnd + 1] = (checksum >>> 8) & 0xff
    out[payloadEnd + 2] = (checksum >>> 16) & 0xff
    out[payloadEnd + 3] = (checksum >>> 24) & 0xff
  }
  return out
}

describe('RTRP v1 Canonical Golden Vectors (spec/rtrp-vectors)', () => {
  const manifest = loadManifest()

  it('matches canonical manifest header, vector counts, and zero orphan .rtrp files', () => {
    expect(manifest.spec_version).toBe(1)
    expect(manifest.protocol).toBe('RTRP')
    expect(manifest.valid).toHaveLength(6)
    expect(manifest.invalid).toHaveLength(14)
    expect(new Set(RTRP_ERROR_CODES).size).toBe(33)

    const validFilesOnDisk = readdirSync(VECTORS_DIR)
      .filter((f) => f.endsWith('.rtrp'))
      .sort()
    const invalidFilesOnDisk = readdirSync(resolve(VECTORS_DIR, 'invalid'))
      .filter((f) => f.endsWith('.rtrp'))
      .map((f) => `invalid/${f}`)
      .sort()

    expect(validFilesOnDisk).toEqual(manifest.valid.map((v) => v.file).sort())
    expect(invalidFilesOnDisk).toEqual(manifest.invalid.map((v) => v.file).sort())
  })

  for (const entry of manifest.valid) {
    it(`decodes, verifies, and re-encodes valid vector: ${entry.name}`, () => {
      const wire = new Uint8Array(readFileSync(resolve(VECTORS_DIR, entry.file)))
      const expectedJson = JSON.parse(
        readFileSync(resolve(VECTORS_DIR, entry.expected_json), 'utf8'),
      ) as RtrpChunkJson

      expect(wire.byteLength).toBe(entry.file_bytes)
      expect(sha256Hex(wire)).toBe(entry.file_sha256)

      const wh = parseHeader(wire)
      expect(wh.total_wire_len).toBe(entry.file_bytes)
      expect(wh.uncompressed_len).toBe(entry.uncompressed_len)
      expect(wh.compressed_len).toBe(entry.compressed_len)
      expect(wh.meta.compression).toBe(entry.compression)
      expect(wh.meta.capture_mode).toBe(entry.capture_mode)
      expect(wh.meta.has_crc32).toBe(entry.has_crc32)

      const detailed = decodeChunkDetailed(wire)
      expect(detailed.wireHeader).toEqual(wh)
      expect(detailed.rawPayload.byteLength).toBe(entry.uncompressed_len)
      expect(sha256Hex(detailed.rawPayload)).toBe(entry.uncompressed_payload_sha256)

      expect(chunkToJson(detailed.chunk)).toEqual(expectedJson)
      expect(detailed.chunk).toEqual(chunkFromJson(expectedJson))

      expect(verifyChunkPrivacy(detailed.chunk).ok).toBe(true)
      expect(verifyWirePrivacy(wire).ok).toBe(true)

      const reencoded = encodeChunk(detailed.chunk)
      if (entry.deterministic_wire_bytes) {
        expect(reencoded).toEqual(wire)
      }
      const roundtrip = decodeChunkDetailed(reencoded)
      expect(chunkToJson(roundtrip.chunk)).toEqual(expectedJson)
      expect(sha256Hex(roundtrip.rawPayload)).toBe(entry.uncompressed_payload_sha256)

      // Verify transcodeCompression roundtrip across all 4 codecs.
      for (const codec of ['none', 'deflate_raw', 'gzip', 'zstd'] as const) {
        const transcoded = transcodeCompression(wire, codec)
        const dec = decodeChunkDetailed(transcoded)
        expect(dec.chunk.header.compression).toBe(codec)
        expect(sha256Hex(dec.rawPayload)).toBe(entry.uncompressed_payload_sha256)
      }
    })
  }

  for (const entry of manifest.invalid) {
    it(`rejects invalid vector ${entry.name} with exact code ${entry.expected_error}`, () => {
      const wire = new Uint8Array(readFileSync(resolve(VECTORS_DIR, entry.file)))
      expect(wire.byteLength).toBe(entry.file_bytes)
      expect(sha256Hex(wire)).toBe(entry.file_sha256)

      let caught: unknown
      try {
        decodeChunk(wire)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(RtrpError)
      expect((caught as RtrpError).code).toBe(entry.expected_error)
    })
  }

  it('reconstructs golden vector 02_mobile_full_session_deflate and merges timelines for 02 & 04', () => {
    const wire02 = new Uint8Array(
      readFileSync(resolve(VECTORS_DIR, '02_mobile_full_session_deflate.rtrp')),
    )
    const wire03 = new Uint8Array(readFileSync(resolve(VECTORS_DIR, '03_mobile_zstd.rtrp')))
    const wire04 = new Uint8Array(readFileSync(resolve(VECTORS_DIR, '04_web_rrweb_gzip.rtrp')))

    const chunk02 = decodeChunk(wire02)
    const chunk03 = decodeChunk(wire03)
    const chunk04 = decodeChunk(wire04)

    // Verify decodeStream over concatenated valid chunks.
    const streamBuf = new Uint8Array(wire02.length + wire03.length)
    streamBuf.set(wire02, 0)
    streamBuf.set(wire03, wire02.length)
    expect(decodeStream(streamBuf)).toEqual([chunk02, chunk03])

    // Reconstruct vector 02 at keyframe (delta=100) and after DeltaFrame (delta=450).
    const idx02 = buildMobileReplayIndex([chunk02])
    const base = chunk02.header.base_ts_ms
    const stKf = reconstructAt(idx02, base + 100)
    expect(stKf.windows).toHaveLength(3)
    const win1Kf = stKf.windows[0]!
    expect(win1Kf.nodes.map((n) => n.nodeId)).toEqual([1, 2, 3])
    expect(win1Kf.nodes[1]!.text?.value).toBe('Café ✓')
    expect(win1Kf.nodes[1]!.fgRgba).toBe(253176575)
    expect(win1Kf.nodes[1]!.checked).toBe(true)
    expect(win1Kf.nodes[2]!.masked).toBe(true)
    expect(win1Kf.nodes[2]!.text).toBeUndefined()
    expect(stKf.windows[2]!.isSecure).toBe(true)
    expect(stKf.windows[2]!.nodes).toEqual([])

    const stDelta = reconstructAt(idx02, base + 450, stKf)
    const win1Delta = stDelta.windows[0]!
    expect(win1Delta.nodes.map((n) => n.nodeId)).toEqual([1, 2, 4])
    const node2Delta = win1Delta.nodes.find((n) => n.nodeId === 2)!
    expect(node2Delta.text?.value).toBe('Updated Label')
    expect(node2Delta.fgRgba).toBeUndefined()
    expect(node2Delta.checked).toBe(false)
    expect(node2Delta.bgRgba).toBe(4277389311)
    expect(node2Delta.opacity).toBe(220)
    expect(node2Delta.scroll).toEqual({ x: -4, y: 12 })

    // Unified timeline on vector 02 merging CustomMarker UUID with ProductAnalyticsEvent.
    const tl02 = buildUnifiedTimeline(
      [chunk02],
      [
        {
          uuid: '01941234-5678-7000-8000-0000000000ff',
          event: 'checkout_started',
          tsMs: base + 6000,
          properties: { cart_value: 49 },
        },
      ],
    )
    expect(tl02.mode).toBe('mobile')
    expect(tl02.canMountRrwebReplayer).toBe(false)
    expect(tl02.deduplicatedEventCount).toBe(1)
    const sought = seekToEvent(tl02, '01941234-5678-7000-8000-0000000000ff')
    expect(sought?.item.kind).toBe('product_event')
    expect(sought?.sessionTsMs).toBe(base + 6000)

    // Unified timeline on vector 04 (3 rrweb events -> canMountRrwebReplayer === true).
    const tl04 = buildUnifiedTimeline([chunk04], [])
    expect(tl04.mode).toBe('web')
    expect(tl04.rrwebEventCount).toBe(3)
    expect(tl04.canMountRrwebReplayer).toBe(true)
  })
})

describe('Cross-Implementation Zstd + Adversarial Zip-Bomb & Privacy Security', () => {
  it('matches Node libzstd XXH64 checksums and RFC 8878 frame interop across all boundary sizes', () => {
    const lengths = [0, 1, 3, 4, 7, 8, 15, 31, 32, 33, 64, 255, 256, 65_791, 65_792, 131_072, 131_073]
    for (const len of lengths) {
      const raw = new Uint8Array(len)
      for (let i = 0; i < len; i++) {
        raw[i] = (i * 37 + 13) & 0xff
      }
      // Verify pure-TS encodeZstdRawFrame decodes identically in BOTH libzstd and our decoder.
      const tsZstd = encodeZstdRawFrame(raw)
      expect(new Uint8Array(zstdDecompressSync(tsZstd))).toEqual(raw)
      expect(decompressPayload(tsZstd, 'zstd', len)).toEqual(raw)

      // Verify libzstd output WITH checksum flag decodes cleanly in our decoder and matches xxh64Low32.
      const libZstd = new Uint8Array(
        zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }),
      )
      expect(decompressPayload(libZstd, 'zstd', len)).toEqual(raw)
      const tailOff = libZstd.length - 4
      const libChecksum =
        (libZstd[tailOff]! |
          (libZstd[tailOff + 1]! << 8) |
          (libZstd[tailOff + 2]! << 16) |
          (libZstd[tailOff + 3]! << 24)) >>>
        0
      expect(xxh64Low32(raw)).toBe(libChecksum)
    }

    // 2 MiB exact RLE payload compresses to < 100 bytes and roundtrips via both libzstd and TS.
    const twoMb = new Uint8Array(MAX_UNCOMPRESSED_LEN).fill(0x42)
    const tsZstd2m = encodeZstdRawFrame(twoMb)
    expect(tsZstd2m.length).toBeLessThan(128)
    expect(new Uint8Array(zstdDecompressSync(tsZstd2m))).toEqual(twoMb)
    expect(decompressPayload(tsZstd2m, 'zstd', MAX_UNCOMPRESSED_LEN)).toEqual(twoMb)
  })

  it('blocks multi-member gzip zip bombs, mobile privacy smuggling, trailing frames, and password length leaks', () => {
    const baseHeader: RtrpChunk['header'] = {
      compression: 'gzip',
      capture_mode: 'web_rrweb_ndjson',
      has_crc32: true,
      is_final: false,
      has_full_snapshot: true,
      session_id: '01941234-5678-7000-8000-000000000010',
      window_id: ZERO_UUID,
      chunk_seq: 0,
      base_ts_ms: 1766289600000,
      end_ts_ms: 1766289601000,
      platform: 'web',
      viewport_w: 1440,
      viewport_h: 900,
      density_x100: 200,
      orientation: 'landscape_left',
      sdk_ver: '0.1.0',
      extensions: new Uint8Array(0),
    }

    // 1. Multi-member gzip 10 MiB bomb smuggled behind valid NDJSON member 1.
    const line1 = new TextEncoder().encode(
      '{"type":4,"data":{"href":"https://ok.test"},"timestamp":1766289600000}\n',
    )
    const m1 = compressPayload(line1, 'gzip')
    const bomb10m = compressPayload(new Uint8Array(10 * 1024 * 1024), 'gzip')
    const smuggled = new Uint8Array(m1.length + bomb10m.length)
    smuggled.set(m1, 0)
    smuggled.set(bomb10m, m1.length)
    const wireBomb = encodeRawEnvelope(baseHeader, line1.length, smuggled)
    expect(() => decodeChunk(wireBomb)).toThrowError(RtrpError)
    try {
      decodeChunk(wireBomb)
    } catch (e) {
      expect((e as RtrpError).code).toBe('decompressed_overflow')
    }

    // 2. Multi-member gzip mobile privacy bypass (member 1 empty, member 2 masked+text node).
    const kfBody: number[] = []
    encodeUvarint32(1, kfBody)
    encodeUvarint32(1, kfBody)
    kfBody.push(0)
    encodeSvarint32(0, kfBody)
    encodeSvarint32(0, kfBody)
    encodeUvarint32(390, kfBody)
    encodeUvarint32(844, kfBody)
    kfBody.push(0)
    encodeUvarint32(1, kfBody)
    encodeUvarint32(99, kfBody)
    encodeUvarint32(0, kfBody)
    kfBody.push(2) // input
    const badFlags = NODE_FLAG_VISIBLE | NODE_FLAG_MASKED | NODE_FLAG_HAS_TEXT
    kfBody.push(badFlags & 0xff, (badFlags >>> 8) & 0xff)
    encodeSvarint32(0, kfBody)
    encodeSvarint32(0, kfBody)
    encodeUvarint32(100, kfBody)
    encodeUvarint32(40, kfBody)
    encodeUvarint32(1, kfBody)
    kfBody.push(14, 0)
    const badRaw: number[] = [RECORD_KEYFRAME, 0]
    encodeUvarint32(kfBody.length, badRaw)
    badRaw.push(...kfBody)
    const badRawU8 = new Uint8Array(badRaw)
    const gzEmpty = compressPayload(new Uint8Array(0), 'gzip')
    const gzBad = compressPayload(badRawU8, 'gzip')
    const privSmuggle = new Uint8Array(gzEmpty.length + gzBad.length)
    privSmuggle.set(gzEmpty, 0)
    privSmuggle.set(gzBad, gzEmpty.length)
    const mobHdr: RtrpChunk['header'] = {
      ...baseHeader,
      capture_mode: 'mobile_wireframe',
      platform: 'android',
    }
    const wirePriv = encodeRawEnvelope(mobHdr, badRawU8.length, privSmuggle)
    try {
      decodeChunk(wirePriv)
      expect.unreachable('expected privacy_violation')
    } catch (e) {
      expect((e as RtrpError).code).toBe('privacy_violation')
    }

    // 3. Zstd trailing skippable frame & leading skippable frame rejected.
    const zstdValid = compressPayload(line1, 'zstd')
    const skipFrame = new Uint8Array(8 + 64)
    skipFrame.set([0x50, 0x2a, 0x4d, 0x18, 64, 0, 0, 0], 0)
    const withTrailingSkip = new Uint8Array(zstdValid.length + skipFrame.length)
    withTrailingSkip.set(zstdValid, 0)
    withTrailingSkip.set(skipFrame, zstdValid.length)
    const withLeadingSkip = new Uint8Array(skipFrame.length + zstdValid.length)
    withLeadingSkip.set(skipFrame, 0)
    withLeadingSkip.set(zstdValid, skipFrame.length)
    for (const bad of [withTrailingSkip, withLeadingSkip]) {
      expect(() => decompressPayload(bad, 'zstd', line1.length)).toThrowError(RtrpError)
    }

    // 4. Password length invariance across all 4 compression codecs.
    const shortPw = 'abc123'
    const longPw = 'SuperSecretEnterprisePassword_0123456789_ABCDEFGHIJKLMN_!@#$%^&*()'
    for (const codec of ['none', 'deflate_raw', 'gzip', 'zstd'] as const) {
      const makeChunk = (): Uint8Array =>
        encodeChunk({
          header: { ...mobHdr, compression: codec },
          payload: {
            kind: 'mobile',
            data: [
              {
                delta_ts_ms: 0,
                payload: {
                  type: 'keyframe',
                  windows: [
                    {
                      win_id: 1,
                      win_flags: 0,
                      x: 0,
                      y: 0,
                      w: 390,
                      h: 844,
                      dim_alpha: 0,
                      nodes: [
                        {
                          node_id: 1,
                          parent_id: 0,
                          kind: 'input',
                          visible: true,
                          masked: true,
                          clipped: false,
                          clickable: true,
                          focused: true,
                          checked: false,
                          disabled: false,
                          x: 16,
                          y: 100,
                          w: 358,
                          h: 44,
                          mask_reason: 'password_input',
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        })
      const inv = verifyPasswordLengthInvariance(makeChunk(), makeChunk(), shortPw, longPw)
      expect(inv.ok).toBe(true)
      expect(inv.bytesIdentical).toBe(true)
    }

    // 5. encodePayloadRaw exact length matches uncompressed_len.
    expect(encodePayloadRaw({ kind: 'mobile', data: [] }).length).toBe(0)
  })

  it('rejects Wave 1 adversarial wire PoCs in < 50ms and decodes real libzstd FSE Huffman & >160 KiB frames', () => {
    const hexToU8 = (hex: string): Uint8Array => {
      const out = new Uint8Array(hex.length / 2)
      for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }

    // 1. P0 Critical DoS PoC: 21-byte Zstd payload & 107-byte valid-CRC RTRP chunk must reject in < 50ms!
    const dosZstd = hexToU8('28b52ffd204065000002020205f003000080008000')
    const dosWire = hexToU8(
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30400000001500000028b52ffd204065000002020205f00300008000800076a195a9',
    )
    const t0 = performance.now()
    for (const run of [
      () => decompressPayload(dosZstd, 'zstd', 64),
      () => decodeChunkDetailed(dosWire),
    ]) {
      let caught: unknown
      try {
        run()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(RtrpError)
      expect((caught as RtrpError).code).toBe('decompression_failed')
    }
    expect(performance.now() - t0).toBeLessThan(50)

    // 2. Zstd Compressed_Block with trailing garbage inside 0-sequence block -> decompression_failed.
    const zstdGarbageWire = hexToU8(
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30040000001200000028b52ffd00004d0000207e00014200deadbe7c0ddefd',
    )
    try {
      decodeChunkDetailed(zstdGarbageWire)
      expect.unreachable('expected decompression_failed')
    } catch (e) {
      expect(e).toBeInstanceOf(RtrpError)
      expect((e as RtrpError).code).toBe('decompression_failed')
    }

    // 3. DeflateRaw stored block with corrupt NLEN != ~LEN -> decompression_failed.
    const deflateBadNlenWire = hexToU8(
      '5254525001524a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e300000000005000000010000000096d94f52',
    )
    try {
      decodeChunkDetailed(deflateBadNlenWire)
      expect.unreachable('expected decompression_failed')
    } catch (e) {
      expect(e).toBeInstanceOf(RtrpError)
      expect((e as RtrpError).code).toBe('decompression_failed')
    }

    // 4. Web rrweb NDJSON escaped lone surrogate -> invalid_ndjson (matching Rust serde_json).
    const loneSurrogateWire = hexToU8(
      '5254525001584a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000386014c0313010005302e312e302f0000002f0000007b2274797065223a342c2264617461223a7b2273223a225c7544383030227d2c2274696d657374616d70223a317d0a5d91f1d5',
    )
    try {
      decodeChunkDetailed(loneSurrogateWire)
      expect.unreachable('expected invalid_ndjson')
    } catch (e) {
      expect(e).toBeInstanceOf(RtrpError)
      expect((e as RtrpError).code).toBe('invalid_ndjson')
    }

    // 5. Real libzstd FSE-compressed Huffman weights & >160 KiB multi-block payloads decode 100% cleanly!
    const jsonPayload = new TextEncoder().encode(
      JSON.stringify(
        Array.from({ length: 40 }, (_, i) => ({ id: i, name: `user_${i}`, ok: i % 2 === 0 })),
      ),
    )
    const bigPayload = new TextEncoder().encode(
      Array.from({ length: 5_000 }, (_, i) => `{"t":${i},"v":"item_${i % 97}_hello_world"}\n`).join(
        '',
      ),
    )
    expect(bigPayload.length).toBeGreaterThan(160_000)
    for (const raw of [jsonPayload, bigPayload]) {
      const libZstd = new Uint8Array(
        zstdCompressSync(raw, { params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 } }),
      )
      expect(decompressPayload(libZstd, 'zstd', raw.length)).toEqual(raw)
    }
  })

  it('rejects all Wave 2 Challenger 1 DoS & parity wire PoCs in < 50ms and matches multi-level libzstd & zlib', () => {
    const hexToU8 = (hex: string): Uint8Array => {
      const out = new Uint8Array(hex.length / 2)
      for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }

    const expectDecompressionFailed = (fn: () => unknown): void => {
      let caught: unknown
      try {
        fn()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(RtrpError)
      expect((caught as RtrpError).code).toBe('decompression_failed')
    }

    const t0 = performance.now()
    // Defect 1 [P0]: 18-byte Zstd ns=98,047 RLE-sequence CPU DoS bomb (must reject in < 50ms, never freeze!).
    const zstdCpuBomb = hexToU8('28b52ffd200a4d000000ffffff5423003480')
    const zstdCpuBombWire = hexToU8(
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e300a0000001200000028b52ffd200a4d000000ffffff542300348001800e7b',
    )
    expectDecompressionFailed(() => decompressPayload(zstdCpuBomb, 'zstd', 10))
    expectDecompressionFailed(() => decodeChunkDetailed(zstdCpuBombWire))

    // Defect 2 [P1]: Zstd lbt=2 Huffman literals regenSize > maxBlockSize (Challenger 1 + Reviewer 2 Caveat #1).
    const zstdLbt2OverMaxWire = hexToU8(
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30640000006b00000028b52ffd2464f50200828c16fd110000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c6c601007a123081b70d51a6',
    )
    const zstdRev2Caveat1Payload = hexToU8(
      '28b52ffd0000c50000ca404c008f10000000000000000100010001000c0c0c0c00',
    )
    const zstdRev2Caveat1Wire = encodeRawEnvelope(
      {
        compression: 'zstd',
        capture_mode: 'mobile_wireframe',
        has_crc32: true,
        is_final: false,
        has_full_snapshot: false,
        session_id: '01941234-5678-7000-8000-000000000010',
        window_id: ZERO_UUID,
        chunk_seq: 0,
        base_ts_ms: 1766289600000,
        end_ts_ms: 1766289601000,
        platform: 'android',
        viewport_w: 390,
        viewport_h: 844,
        density_x100: 275,
        orientation: 'portrait',
        sdk_ver: '0.1.0',
        extensions: new Uint8Array(0),
      },
      12,
      zstdRev2Caveat1Payload,
    )
    expectDecompressionFailed(() => decodeChunkDetailed(zstdLbt2OverMaxWire))
    expectDecompressionFailed(() => decompressPayload(zstdRev2Caveat1Payload, 'zstd', 12))
    expectDecompressionFailed(() => decodeChunkDetailed(zstdRev2Caveat1Wire))

    // Defect 3 [P1]: All 5 Zstd ns>=1 sequence corruption wire PoCs.
    const zstdSeqPocs = [
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30000000001000000028b52ffd00003d000000015428000080529b4a78',
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30000000001000000028b52ffd00003d000000015400003c807c653f6e',
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30060000001400000028b52ffd00005d0000187e000301540309000002cd3ed4c9',
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30060000001700000028b52ffd0000750000187e00030154030200deadbeef046ee5ebed',
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30060000001300000028b52ffd0000550000187e0003015403020001e3af9c80',
    ]
    for (const hex of zstdSeqPocs) {
      expectDecompressionFailed(() => decodeChunkDetailed(hexToU8(hex)))
    }

    // Defect 4 [P1]: DeflateRaw & Gzip post-fixed corrupt NLEN + Fixed Huffman invalid symbol 286.
    const deflateGzipPocs = [
      '5254525001524a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30040000000a0000000204040000007e000142c267f755',
      '5254525001534a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30040000001c0000001f8b08000000000000ff0204040000007e0001424e196d2b04000000a4c0ba62',
      '5254525001524a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e300901000008000000ab636865721a0300c92e6585',
    ]
    for (const hex of deflateGzipPocs) {
      expectDecompressionFailed(() => decodeChunkDetailed(hexToU8(hex)))
    }

    // Defect 5 [P2]: singleSegment=1, FCS=5,000,000 > 4 MiB must reject as decompression_failed before cap check.
    const zstdWindowOver4mWire = hexToU8(
      '5254525001514a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30640000000c00000028b52ffda0404b4c00010000318287ea',
    )
    expectDecompressionFailed(() => decodeChunkDetailed(zstdWindowOver4mWire))
    expect(performance.now() - t0).toBeLessThan(50)

    // Multi-level real libzstd (levels 1, 3, 6, 12, 19) + multi-block (>280 KiB) + treeless/repeat coverage.
    const smallJson = new TextEncoder().encode(
      JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: i, msg: `hello_${i % 11}`, ok: i % 3 === 0 }))),
    )
    const multiBlock = new TextEncoder().encode(
      Array.from(
        { length: 7_500 },
        (_, i) => `{"seq":${i},"route":"/screen/${i % 19}","label":"item_${i % 131}_payload"}\n`,
      ).join(''),
    )
    expect(multiBlock.length).toBeGreaterThan(280_000)

    const semiRandom = new Uint8Array(64_000)
    let prng = 0x9e3779b9
    for (let i = 0; i < semiRandom.length; i++) {
      prng = (prng * 1664525 + 1013904223) >>> 0
      semiRandom[i] = i % 7 === 0 ? 0x20 : (prng >>> 24) & 0xff
    }

    for (const raw of [smallJson, semiRandom, multiBlock]) {
      for (const level of [1, 3, 6, 12, 19]) {
        for (const checksumFlag of [0, 1]) {
          const z = new Uint8Array(
            zstdCompressSync(raw, {
              params: {
                [zlibConstants.ZSTD_c_compressionLevel]: level,
                [zlibConstants.ZSTD_c_checksumFlag]: checksumFlag,
                [zlibConstants.ZSTD_c_windowLog]: 20,
              },
            }),
          )
          expect(decompressPayload(z, 'zstd', raw.length)).toEqual(raw)
        }
      }
    }

    // Multi-level real zlib deflateRawSync & gzipSync interop (levels 0, 1, 6, 9).
    for (const raw of [new Uint8Array(0), smallJson, semiRandom]) {
      for (const level of [0, 1, 6, 9]) {
        const dr = new Uint8Array(deflateRawSync(raw, { level }))
        expect(decompressPayload(dr, 'deflate_raw', raw.length)).toEqual(raw)
        const gz = new Uint8Array(zlibGzipSync(raw, { level }))
        expect(decompressPayload(gz, 'gzip', raw.length)).toEqual(raw)
      }
    }
  })

  it('enforces RFC 8878 Zstd parity for compressed blockSize < 2 and Huffman rankCount[maxBits] === 0 against Node libzstd', () => {
    const hexToU8 = (hex: string): Uint8Array => {
      const out = new Uint8Array(hex.length / 2)
      for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }

    const expectDecompressionFailed = (fn: () => unknown): void => {
      let caught: unknown
      try {
        fn()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(RtrpError)
      expect((caught as RtrpError).code).toBe('decompression_failed')
    }

    // Defect 1a [P1]: blockType=2, blockSize=0 standalone (singleSegment=1, FCS=0) -> rejected by BOTH TS & libzstd.
    const d1aZstd = hexToU8('28b52ffd2000050000')
    const d1aWire = hexToU8(
      '5254525001514a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30000000000900000028b52ffd200005000028fd1231',
    )
    expectDecompressionFailed(() => decompressPayload(d1aZstd, 'zstd', 0))
    expectDecompressionFailed(() => decodeChunkDetailed(d1aWire))
    expect(() => zstdDecompressSync(d1aZstd)).toThrow()

    // Defect 1b [P1]: non-last blockType=2, blockSize=0 before raw "{}" -> rejected per RFC 8878 §3.1.1.2.2 & Rust libzstd 1.6.0.
    const d1bZstd = hexToU8('28b52ffd00000400001100007b7d')
    const d1bWire = hexToU8(
      '5254525001594a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30020000000e00000028b52ffd00000400001100007b7dbfbd68dd',
    )
    expectDecompressionFailed(() => decompressPayload(d1bZstd, 'zstd', 2))
    expectDecompressionFailed(() => decodeChunkDetailed(d1bWire))

    // blockType=2, blockSize=1 -> rejected by BOTH TS & libzstd.
    for (const blkSize1Hex of ['28b52ffd00000d000000', '28b52ffd00000d00000e']) {
      const z = hexToU8(blkSize1Hex)
      expectDecompressionFailed(() => decompressPayload(z, 'zstd', 0))
      expect(() => zstdDecompressSync(z)).toThrow()
    }

    // Minimal valid RFC 8878 §3.1.1.2.2 blockType=2, blockSize=2 ([0x00, 0x00]) -> accepted (0 bytes) by BOTH TS & libzstd.
    const minValidCmpBlk = hexToU8('28b52ffd00001500000000')
    expect(new Uint8Array(zstdDecompressSync(minValidCmpBlk))).toEqual(new Uint8Array(0))
    expect(decompressPayload(minValidCmpBlk, 'zstd', 0)).toEqual(new Uint8Array(0))

    // Defect 2a/2b/2c/2d [P1]: Inflated Huffman weight tables with rankCount[maxBits] === 0 -> rejected by BOTH TS & libzstd.
    const d2Cases: readonly (readonly [string, string, number])[] = [
      [
        '28b52ffd00002d0200224010fc0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000500',
        '5254525001594a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30020000004e00000028b52ffd00002d0200224010fc0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000500a21780d9',
        2,
      ],
      [
        '28b52ffd00002d0200224010fc000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b000500',
        '5254525001594a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30020000004e00000028b52ffd00002d0200224010fc000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000b000500285888a4',
        2,
      ],
      [
        '28b52ffd00005d000002c00105107e7ce0070100',
        '5254525001514a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30000000001400000028b52ffd00005d000002c00105107e7ce007010064c1a4e0',
        0,
      ],
      [
        '28b52ffd00002d0200224010fc0000000000200000000000000000000030000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002001300',
        '5254525001594a000194123456787000800000000000001000000000000000000000000000000000000000004046073f9b010000284a073f9b0100000186014c0313010005302e312e30020000004e00000028b52ffd00002d0200224010fc0000000000200000000000000000000030000000000000000000000000000000000000000000000000000000000000000000000000000000000000000002001300c560ee81',
        2,
      ],
    ]
    for (const [zstdHex, wireHex, expectedLen] of d2Cases) {
      const z = hexToU8(zstdHex)
      const w = hexToU8(wireHex)
      expectDecompressionFailed(() => decompressPayload(z, 'zstd', expectedLen))
      expectDecompressionFailed(() => decodeChunkDetailed(w))
      expect(() => zstdDecompressSync(z)).toThrow()
    }

    // Valid FSE-compressed Huffman table with maxSym=11, maxBits=11, rankCount[11]=2 -> identical [0, 10, 11] in TS & libzstd.
    const validFse11 = hexToU8('28b52ffd0000b500003280040e7044444444c4036ae0601eed62fd0100c000')
    expect(new Uint8Array(zstdDecompressSync(validFse11))).toEqual(new Uint8Array([0, 10, 11]))
    expect(decompressPayload(validFse11, 'zstd', 3)).toEqual(new Uint8Array([0, 10, 11]))
  })

  it('enforces RFC 8878 §3.1.1.3.2.1 Zstd parity for 2-byte zero sequence count [0x80, 0x00] and truncated multi-byte ns headers against Node libzstd', () => {
    const hexToU8 = (hex: string): Uint8Array => {
      const out = new Uint8Array(hex.length / 2)
      for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      }
      return out
    }
    const blk = (last: number, type: number, body: readonly number[]): number[] => {
      const hdr = last | (type << 1) | (body.length << 3)
      return [hdr & 0xff, (hdr >>> 8) & 0xff, (hdr >>> 16) & 0xff, ...body]
    }
    const frame = (wd: number, blocks: readonly number[]): Uint8Array =>
      new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, wd, ...blocks])

    const expectDecompressionFailed = (fn: () => unknown): void => {
      let caught: unknown
      try {
        fn()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(RtrpError)
      expect((caught as RtrpError).code).toBe('decompression_failed')
    }

    const expectedObj = new Uint8Array([0x7b, 0x7d])

    // C1a: valid bare 2-byte zero-sequence [0x80, 0x00] -> accepted ("{}") by BOTH TS & libzstd.
    const c1aZstd = hexToU8('28b52ffd00002d0000107b7d8000')
    const c1aWire = hexToU8(
      '5254525001594a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30020000000e00000028b52ffd00002d0000107b7d8000549b4961',
    )
    expect(new Uint8Array(zstdDecompressSync(c1aZstd))).toEqual(expectedObj)
    expect(decompressPayload(c1aZstd, 'zstd', 2)).toEqual(expectedObj)
    expect(decodeChunkDetailed(c1aWire).rawPayload).toEqual(expectedObj)

    // C1b: corrupt [0x80, 0x00] + fake RLE tables & sentinel -> rejected by BOTH TS & libzstd.
    const c1bZstd = hexToU8('28b52ffd0000550000107b7d80005400000001')
    const c1bWire = hexToU8(
      '5254525001594a00019412345678700080000000000000100000000000000000000000000000000000000000006e103f9b010000e871103f9b0100000186014c0313010005302e312e30020000001300000028b52ffd0000550000107b7d80005400000001436cdaa2',
    )
    expectDecompressionFailed(() => decompressPayload(c1bZstd, 'zstd', 2))
    expectDecompressionFailed(() => decodeChunkDetailed(c1bWire))
    expect(() => zstdDecompressSync(c1bZstd)).toThrow()

    // C1c: corrupt [0x80, 0x00] + predefined scm=0x00 + 17 zero bits + sentinel 0x02 -> rejected by BOTH TS & libzstd.
    const c1cZstd = frame(0x00, blk(1, 2, [0x10, 0x7b, 0x7d, 0x80, 0x00, 0x00, 0x00, 0x00, 0x02]))
    expectDecompressionFailed(() => decompressPayload(c1cZstd, 'zstd', 2))
    expect(() => zstdDecompressSync(c1cZstd)).toThrow()

    // C1d: corrupt [0x80, 0x00] + zero literals + fake RLE tables & sentinel -> rejected by BOTH TS & libzstd.
    const c1dZstd = frame(0x00, blk(1, 2, [0x00, 0x80, 0x00, 0x54, 0x00, 0x00, 0x00, 0x01]))
    expectDecompressionFailed(() => decompressPayload(c1dZstd, 'zstd', 0))
    expect(() => zstdDecompressSync(c1dZstd)).toThrow()

    // C1e: cross-block Repeat_Mode table state poisoning via [0x80, 0x00] -> rejected by BOTH TS & libzstd.
    const c1eZstd = hexToU8('28b52ffd00002000004142434444000000800054000000012500000001fc01')
    expectDecompressionFailed(() => decompressPayload(c1eZstd, 'zstd', 7))
    expect(() => zstdDecompressSync(c1eZstd)).toThrow()

    // C1f: truncated multi-byte ns headers [0x80], [0xff], [0xff, 0x00] (both last-block and non-last-block) -> rejected by BOTH TS & libzstd.
    const c1fFrames: readonly Uint8Array[] = [
      frame(0x00, blk(1, 2, [0x00, 0x80])),
      frame(0x00, blk(1, 2, [0x00, 0xff])),
      frame(0x00, blk(1, 2, [0x00, 0xff, 0x00])),
      frame(0x00, [...blk(0, 2, [0x00, 0x80]), ...blk(1, 0, [0x41, 0x42])]),
      frame(0x00, [...blk(0, 2, [0x00, 0xff]), ...blk(1, 0, [0x41, 0x42])]),
      frame(0x00, [...blk(0, 2, [0x00, 0xff, 0x00]), ...blk(1, 0, [0x41, 0x42])]),
    ]
    for (const z of c1fFrames) {
      expectDecompressionFailed(() => decompressPayload(z, 'zstd', 16))
      expect(() => zstdDecompressSync(z)).toThrow()
    }

    // Valid multi-byte ns boundaries: bare [0x80, 0x00] preserving Repeat_Mode, 2-byte ns=255/256, and exact seqPos+4===blockEndPos (ns=32512).
    const validFrames: readonly Uint8Array[] = [
      frame(0x00, [
        ...blk(0, 0, [0x41, 0x42, 0x43, 0x44]),
        ...blk(0, 2, [0x00, 0x01, 0x54, 0, 0, 0, 0x01]),
        ...blk(0, 2, [0x10, 0x7b, 0x7d, 0x80, 0x00]),
        ...blk(1, 2, [0x00, 0x01, 0xfc, 0x01]),
      ]),
      frame(0x40, [
        ...blk(0, 0, [0x41, 0x42, 0x43, 0x44]),
        ...blk(1, 2, [0x00, 0x80, 0xff, 0x54, 0, 0, 0, 0x01]),
      ]),
      frame(0x40, [
        ...blk(0, 0, [0x41, 0x42, 0x43, 0x44]),
        ...blk(1, 2, [0x00, 0x81, 0x00, 0x54, 0, 0, 0, 0x01]),
      ]),
      frame(0x40, [
        ...blk(0, 0, [0x41, 0x42, 0x43, 0x44]),
        ...blk(0, 2, [0x00, 0x01, 0x54, 0, 0, 0, 0x01]),
        ...blk(1, 2, [0x00, 0xff, 0x00, 0x00, 0xfc, 0x01]),
      ]),
    ]
    for (const z of validFrames) {
      const libzstdOut = new Uint8Array(zstdDecompressSync(z))
      expect(decompressPayload(z, 'zstd', libzstdOut.length)).toEqual(libzstdOut)
    }
  })
})



