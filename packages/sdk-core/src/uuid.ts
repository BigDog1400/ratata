import type { Clock, Rng } from './types.js'

export const MAX_UUIDV7_TS_MS = 0xffff_ffff_ffff
const U32_MOD = 0x1_0000_0000
const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function formatUuidBytes(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new RangeError('UUID requires 16 bytes')
  let out = ''
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) out += '-'
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

export function extractUuidV7TimestampMs(uuid: string): number | undefined {
  return UUIDV7_RE.test(uuid) ? Number.parseInt(uuid.slice(0, 8) + uuid.slice(9, 13), 16) : undefined
}

export function createUuidV7Next(clock: Clock, rng: Rng): (timestampMs?: number) => string {
  let lastTs = -1
  let lastRandA = 0
  const lastTail = new Uint8Array(8)
  return (timestampMs?: number): string => {
    const raw = timestampMs ?? clock.now()
    let ts = Number.isNaN(raw)
      ? Math.max(0, lastTs)
      : Math.min(MAX_UUIDV7_TS_MS, Math.max(0, Math.floor(raw)))

    const rand = new Uint8Array(10)
    rng.fillBytes(rand)
    let saturated = false

    if (ts <= lastTs) {
      ts = lastTs
      if (lastRandA < 0x0fff) lastRandA += 1
      else if (ts < MAX_UUIDV7_TS_MS) {
        lastTs = ++ts
        lastRandA = 0
      } else {
        saturated = true
      }
    } else {
      lastTs = ts
      lastRandA = ((rand[0]! & 0x07) << 8) | rand[1]!
    }

    const bytes = new Uint8Array(16)
    const dv = new DataView(bytes.buffer)
    dv.setUint16(0, Math.floor(ts / U32_MOD))
    dv.setUint32(2, ts >>> 0)
    dv.setUint16(6, 0x7000 | lastRandA)
    if (saturated) {
      for (let i = 7; i >= 0; i--) {
        if (lastTail[i]! < (i === 0 ? 0xbf : 0xff)) {
          lastTail[i]! += 1
          lastTail.fill(0, i + 1)
          break
        }
      }
      bytes.set(lastTail, 8)
    } else {
      bytes[8] = 0x80 | (rand[2]! & 0x3f)
      bytes.set(rand.subarray(3), 9)
      lastTail.set(bytes.subarray(8))
    }

    return formatUuidBytes(bytes)
  }
}

/** Stateful per-instance RFC 9562 UUIDv7 generator with monotonic clock advance & 62-bit max-ts saturation. */
export class UuidV7Generator {
  #next: (timestampMs?: number) => string

  constructor(clock: Clock, rng: Rng) {
    this.#next = createUuidV7Next(clock, rng)
  }

  next(timestampMs?: number): string {
    return this.#next(timestampMs)
  }
}
