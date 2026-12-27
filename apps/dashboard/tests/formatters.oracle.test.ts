/*
 * Contract — Pure Display & RGBA Color Formatters
 *
 * Owns:
 *   - src/lib/formatters.ts
 *
 * Laws verified:
 *   1. formatters-reference-equivalence: formatBytes, formatDurationMs, formatCompactNumber,
 *      formatPercent, formatUsd, formatSignedLift, formatPValue, parseRgbaU32, and rgbaU32ToCss
 *      match an independent pure reference specification across random + boundary inputs
 *      (including non-finite, negative zero, unit boundaries, omitted options, and decimal clamping).
 */
import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  formatBytes,
  formatCompactNumber,
  formatDurationMs,
  formatPValue,
  formatPercent,
  formatSignedLift,
  formatUsd,
  parseRgbaU32,
  rgbaU32ToCss,
} from '../src/lib/formatters.js'

interface FormatterCase {
  readonly bytes: number
  readonly durationMs: number
  readonly compact: number
  readonly percentVal: number
  readonly percentFraction: boolean
  readonly decimals: number | undefined
  readonly omitOptions: boolean
  readonly usd: number
  readonly usdDecimals: number | undefined
  readonly lift: number
  readonly liftFraction: boolean
  readonly pValue: number
  readonly rgba: number
}

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) {
      return trace[i]!.value
    }
  }
  return undefined
}

function captureCall<T>(fn: () => T): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly err: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, err: e instanceof Error ? e.message : String(e) }
  }
}

function refClampDec(d: number | undefined, fb: number): number {
  if (d === undefined || !Number.isFinite(d)) return fb
  const t = Math.trunc(d)
  if (t < 0) return 0
  if (t > 6) return 6
  return t
}

function refRound(v: number, d: number): number {
  const r = Number(v.toFixed(d))
  return r === 0 ? 0 : r
}

function refModel(c: FormatterCase) {
  let bytesOut: string
  if (!Number.isFinite(c.bytes)) {
    bytesOut = '0 B'
  } else {
    const safe = Math.max(0, c.bytes)
    const roundedB = Math.round(safe)
    if (roundedB < 1024) {
      bytesOut = `${roundedB} B`
    } else {
      const kibVal = refRound(safe / 1024, 1)
      if (kibVal < 1024) {
        bytesOut = `${kibVal.toFixed(1)} KiB`
      } else {
        const mibVal = refRound(safe / (1024 * 1024), 1)
        if (mibVal < 1024) {
          bytesOut = `${mibVal.toFixed(1)} MiB`
        } else {
          bytesOut = `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GiB`
        }
      }
    }
  }

  let durOut: string
  if (!Number.isFinite(c.durationMs)) {
    durOut = '0 ms'
  } else {
    const safe = Math.max(0, c.durationMs)
    const roundedMs = Math.round(safe)
    if (roundedMs < 1000) {
      durOut = `${roundedMs} ms`
    } else {
      const secVal = refRound(safe / 1000, 1)
      if (secVal < 60) {
        durOut = `${secVal.toFixed(1)} s`
      } else {
        const totalSecs = Math.round(safe / 1000)
        if (totalSecs < 3_600) {
          durOut = `${Math.floor(totalSecs / 60)}m ${totalSecs % 60}s`
        } else {
          const totalMins = Math.floor(totalSecs / 60)
          durOut = `${Math.floor(totalMins / 60)}h ${totalMins % 60}m`
        }
      }
    }
  }

  let compactOut: string
  if (!Number.isFinite(c.compact)) {
    compactOut = '0'
  } else {
    const abs = Math.abs(c.compact)
    const sign = c.compact < 0 ? '-' : ''
    const subRounded = refRound(abs, 1)
    if (subRounded < 1_000) {
      compactOut =
        subRounded === 0
          ? '0'
          : Number.isInteger(subRounded)
            ? `${sign}${subRounded}`
            : `${sign}${subRounded.toFixed(1)}`
    } else {
      const kVal = refRound(abs / 1_000, 1)
      if (kVal < 1_000) {
        compactOut = `${sign}${kVal.toFixed(1)}K`
      } else {
        const mVal = refRound(abs / 1_000_000, 1)
        if (mVal < 1_000) {
          compactOut = `${sign}${mVal.toFixed(1)}M`
        } else {
          compactOut = `${sign}${refRound(abs / 1_000_000_000, 1).toFixed(1)}B`
        }
      }
    }
  }

  const pctDec = c.omitOptions ? 1 : refClampDec(c.decimals, 1)
  const usePctFrac = c.omitOptions ? false : c.percentFraction
  const pctScaled = usePctFrac ? c.percentVal * 100 : c.percentVal
  const pctOut = !Number.isFinite(pctScaled)
    ? `${(0).toFixed(pctDec)}%`
    : `${refRound(pctScaled, pctDec).toFixed(pctDec)}%`

  const usdDec = refClampDec(c.usdDecimals, 2)
  let usdOut: string
  if (!Number.isFinite(c.usd)) {
    usdOut = `$${(0).toFixed(usdDec)}`
  } else {
    const rounded = refRound(c.usd, usdDec)
    usdOut = rounded < 0 ? `-$${Math.abs(rounded).toFixed(usdDec)}` : `$${rounded.toFixed(usdDec)}`
  }

  const useLiftFrac = c.omitOptions ? false : c.liftFraction
  const liftScaled = useLiftFrac ? c.lift * 100 : c.lift
  let liftOut: string
  if (!Number.isFinite(liftScaled)) {
    liftOut = `${(0).toFixed(pctDec)}%`
  } else {
    const rounded = refRound(liftScaled, pctDec)
    if (rounded > 0) liftOut = `+${rounded.toFixed(pctDec)}%`
    else if (rounded < 0) liftOut = `-${Math.abs(rounded).toFixed(pctDec)}%`
    else liftOut = `${(0).toFixed(pctDec)}%`
  }

  let pOut: string
  if (!Number.isFinite(c.pValue)) {
    pOut = 'N/A'
  } else {
    const cl = Math.min(1, Math.max(0, c.pValue))
    pOut = cl < 0.0001 ? '< 0.0001' : cl.toFixed(4)
  }

  const u = c.rgba >>> 0
  const r = (u >>> 24) & 0xff
  const g = (u >>> 16) & 0xff
  const b = (u >>> 8) & 0xff
  const aByte = u & 0xff
  const a = Math.round((aByte / 255) * 1000) / 1000
  const rgbaChannels = { r, g, b, aByte, a }
  const rgbaCss = `rgba(${r}, ${g}, ${b}, ${a})`

  return {
    ok: true as const,
    value: {
      bytesOut,
      durOut,
      compactOut,
      pctOut,
      usdOut,
      liftOut,
      pOut,
      rgbaChannels,
      rgbaCss,
      noInfinityOrNanLeak: true,
    },
  }
}

const numOrSpecialArb = fc.oneof(
  fc.double({ min: -2e9, max: 2e9, noNaN: false, noDefaultInfinity: false }),
  fc.constantFrom(
    -0,
    0,
    -0.04,
    -0.0001,
    1023,
    1023.4,
    1023.6,
    1024,
    1024 * 1023.9,
    1024 * 1024 - 1,
    1024 * 1024,
    1024 * 1024 * 1023.9,
    1024 * 1024 * 1024 - 1,
    1024 * 1024 * 1024,
    999,
    999.4,
    999.6,
    999.94,
    999.96,
    -999.96,
    1000,
    59_949,
    59_999.9,
    60_000,
    3_599_499,
    3_599_999.9,
    3_600_000,
    999_949,
    999_999.96,
    1_000_000,
    999_949_999,
    999_999_999.96,
    1_000_000_000,
    1e307,
    -1e307,
    0.00009,
    0.0001,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ),
)

const formatterCaseArb: fc.Arbitrary<FormatterCase> = fc.record({
  bytes: numOrSpecialArb,
  durationMs: numOrSpecialArb,
  compact: numOrSpecialArb,
  percentVal: numOrSpecialArb,
  percentFraction: fc.boolean(),
  decimals: fc.oneof(
    fc.constant(undefined),
    fc.integer({ min: -3, max: 9 }),
    fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, 2.7),
  ),
  omitOptions: fc.boolean(),
  usd: numOrSpecialArb,
  usdDecimals: fc.oneof(fc.constant(undefined), fc.integer({ min: -2, max: 9 })),
  lift: numOrSpecialArb,
  liftFraction: fc.boolean(),
  pValue: fc.oneof(
    fc.double({ min: -0.5, max: 1.5, noNaN: false, noDefaultInfinity: false }),
    fc.constantFrom(-1, 0, 0.00005, 0.0001, 0.05, 1, 2, Number.NaN, Number.POSITIVE_INFINITY),
  ),
  rgba: fc.integer({ min: -0x80000000, max: 0xffffffff }),
})

function reachedStates(c: FormatterCase): string[] {
  const out: string[] = []
  if (!Number.isFinite(c.bytes) || !Number.isFinite(c.pValue)) out.push('non-finite')
  if (Number.isFinite(c.bytes) && c.bytes > 0 && c.bytes < 1024) out.push('sub-unit')
  if (Number.isFinite(c.bytes) && c.bytes >= 1024 && c.bytes < 1024 * 1024) out.push('kib-sec')
  if (Number.isFinite(c.bytes) && c.bytes >= 1024 * 1024 && c.bytes < 1024 * 1024 * 1024) {
    out.push('mib-min')
  }
  if (Number.isFinite(c.bytes) && c.bytes >= 1024 * 1024 * 1024) out.push('gib-hour')
  if (Number.isFinite(c.lift) && c.lift > 1e-9) out.push('signed-lift-pos')
  if (Number.isFinite(c.lift) && c.lift < -1e-9) out.push('signed-lift-neg')
  if (Number.isFinite(c.pValue) && c.pValue >= 0 && c.pValue < 0.0001) out.push('p-lt-threshold')
  return out
}

const CONSTRUCTED_ENTRIES: readonly { readonly name: string; readonly value: FormatterCase }[] = [
  {
    name: 'boundaries-zero-and-nonfinite',
    value: {
      bytes: Number.NaN,
      durationMs: 0,
      compact: Number.POSITIVE_INFINITY,
      percentVal: Number.NaN,
      percentFraction: false,
      decimals: undefined,
      omitOptions: true,
      usd: Number.NEGATIVE_INFINITY,
      usdDecimals: undefined,
      lift: Number.NaN,
      liftFraction: false,
      pValue: Number.NaN,
      rgba: 0,
    },
  },
  {
    name: 'boundaries-negative-and-sub-unit',
    value: {
      bytes: -10,
      durationMs: -50,
      compact: -42.5,
      percentVal: -0,
      percentFraction: true,
      decimals: -2,
      omitOptions: false,
      usd: -4.99,
      usdDecimals: 0,
      lift: -0.052,
      liftFraction: true,
      pValue: -0.2,
      rgba: 0xff804080,
    },
  },
  {
    name: 'boundaries-exact-thresholds-kib-sec-k',
    value: {
      bytes: 1024,
      durationMs: 1000,
      compact: 1000,
      percentVal: 0.256,
      percentFraction: true,
      decimals: 2,
      omitOptions: false,
      usd: 0,
      usdDecimals: 4,
      lift: 0,
      liftFraction: false,
      pValue: 0.0001,
      rgba: 0xffffffff,
    },
  },
  {
    name: 'boundaries-exact-thresholds-mib-min-m',
    value: {
      bytes: 1024 * 1024,
      durationMs: 60_000,
      compact: 1_000_000,
      percentVal: -0.0001,
      percentFraction: false,
      decimals: 8,
      omitOptions: false,
      usd: 5.0,
      usdDecimals: 8,
      lift: 0.123,
      liftFraction: true,
      pValue: 0.00009,
      rgba: 0x12345678,
    },
  },
  {
    name: 'boundaries-exact-thresholds-gib-hour-b',
    value: {
      bytes: 1024 * 1024 * 1024,
      durationMs: 3_600_000,
      compact: -1_000_000_000,
      percentVal: 42.345,
      percentFraction: false,
      decimals: 1,
      omitOptions: true,
      usd: -0.0001,
      usdDecimals: 2,
      lift: -0.0001,
      liftFraction: false,
      pValue: 1.5,
      rgba: 0xabcdef00,
    },
  },
  {
    name: 'boundaries-just-below-thresholds',
    value: {
      bytes: 1023,
      durationMs: 999,
      compact: 999,
      percentVal: 50,
      percentFraction: false,
      decimals: Number.NaN,
      omitOptions: false,
      usd: 12.34,
      usdDecimals: undefined,
      lift: 12.5,
      liftFraction: false,
      pValue: 0.5,
      rgba: 0x01020304,
    },
  },
  {
    name: 'post-rounding-unit-promotion-and-fraction-overflow',
    value: {
      bytes: 1023.6,
      durationMs: 999.6,
      compact: 999.96,
      percentVal: 1e307,
      percentFraction: true,
      decimals: 1,
      omitOptions: false,
      usd: -0.001,
      usdDecimals: 2,
      lift: 1e307,
      liftFraction: true,
      pValue: 0.25,
      rgba: 0x10203040,
    },
  },
  {
    name: 'post-rounding-promotion-minute-hour-neg-k-m-b',
    value: {
      bytes: 1024 * 1024 - 1,
      durationMs: 59_999.9,
      compact: -999.96,
      percentVal: -1e307,
      percentFraction: true,
      decimals: 2,
      omitOptions: false,
      usd: 0.001,
      usdDecimals: 2,
      lift: -1e307,
      liftFraction: true,
      pValue: 0.5,
      rgba: 0x40506070,
    },
  },
  {
    name: 'post-rounding-promotion-gib-hour-m-zero',
    value: {
      bytes: 1024 * 1024 * 1024 - 1,
      durationMs: 3_599_999.9,
      compact: 999_999.96,
      percentVal: 0.5,
      percentFraction: true,
      decimals: 1,
      omitOptions: false,
      usd: 0,
      usdDecimals: 2,
      lift: 0.5,
      liftFraction: true,
      pValue: 0.5,
      rgba: 0x8090a0b0,
    },
  },
  {
    name: 'post-rounding-promotion-billion-and-neg-zero-compact',
    value: {
      bytes: 1024 * 1023.9,
      durationMs: 3_599_499,
      compact: 999_999_999.96,
      percentVal: 10,
      percentFraction: false,
      decimals: 1,
      omitOptions: false,
      usd: 1,
      usdDecimals: 2,
      lift: -0.04,
      liftFraction: false,
      pValue: 0.5,
      rgba: 0x11223344,
    },
  },
  {
    name: 'compact-tiny-negative-rounds-to-unsigned-zero',
    value: {
      bytes: 1024 * 1024 * 1023.9,
      durationMs: 59_949,
      compact: -0.04,
      percentVal: 0,
      percentFraction: false,
      decimals: 1,
      omitOptions: false,
      usd: -0.004,
      usdDecimals: 2,
      lift: 0,
      liftFraction: false,
      pValue: 0.5,
      rgba: 0x55667788,
    },
  },
]

oracleProperty({
  id: 'formatters-reference-equivalence',
  owns: ['src/lib/formatters.ts'],
  law: {
    statement:
      'All display formatters (bytes, duration, compact number, percent, USD, signed lift, p-value, RGBA u32) are total, deterministic, free of -0/NaN leaks, and match the exact unit/rounding specification.',
    authority: 'M6-A dashboard pure formatting specification',
    limits: 'Decimal places clamped to [0, 6]; RGBA interpreted as unsigned 32-bit 0xRRGGBBAA.',
  },
  histories: {
    arbitrary: formatterCaseArb,
    runs: 120,
    fixedSeeds: [42, 1337],
    bases: 2,
    constructed: CONSTRUCTED_ENTRIES.map((e) => ({
      name: e.name,
      enters: reachedStates(e.value),
      build: () => e.value,
    })),
    states: [
      'non-finite',
      'sub-unit',
      'kib-sec',
      'mib-min',
      'gib-hour',
      'signed-lift-pos',
      'signed-lift-neg',
      'p-lt-threshold',
    ],
  },
  label: (c) => `bytes=${String(c.bytes)},p=${String(c.pValue)}`,
  reached: (c) => reachedStates(c),
  model: (c) => refModel(c),
  driver: (c, observe) => {
    const res = captureCall(() => {
      const bytesOut = formatBytes(c.bytes)
      const durOut = formatDurationMs(c.durationMs)
      const compactOut = formatCompactNumber(c.compact)
      const pctOut = c.omitOptions
        ? formatPercent(c.percentVal)
        : formatPercent(c.percentVal, {
            isFraction: c.percentFraction,
            decimals: c.decimals,
          })
      const usdOut = c.usdDecimals === undefined ? formatUsd(c.usd) : formatUsd(c.usd, c.usdDecimals)
      const liftOut = c.omitOptions
        ? formatSignedLift(c.lift)
        : formatSignedLift(c.lift, {
            isFraction: c.liftFraction,
            decimals: c.decimals,
          })
      const pOut = formatPValue(c.pValue)
      const rgbaChannels = parseRgbaU32(c.rgba)
      const rgbaCss = rgbaU32ToCss(c.rgba)
      const allStrings = [bytesOut, durOut, compactOut, pctOut, usdOut, liftOut, pOut, rgbaCss]
      const noInfinityOrNanLeak = allStrings.every(
        (s) => !s.includes('Infinity') && !s.includes('NaN') && s !== '-0',
      )
      return {
        bytesOut,
        durOut,
        compactOut,
        pctOut,
        usdOut,
        liftOut,
        pOut,
        rgbaChannels,
        rgbaCss,
        noInfinityOrNanLeak,
      }
    })
    observe('result', res)
  },
  check: (_c, trace, expected) =>
    differs('result', 'formatters-reference-equivalence', getObs(trace, 'result'), expected) ?? pass,
  calibrations: [
    {
      name: 'wrong-bytes-unit',
      law: 'formatters-reference-equivalence',
      history: { constructed: 'boundaries-exact-thresholds-kib-sec-k' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    bytesOut: '1024 B',
                  },
                },
              }
            : obs,
        ),
    },
    {
      name: 'wrong-p-value-threshold',
      law: 'formatters-reference-equivalence',
      history: { constructed: 'boundaries-exact-thresholds-mib-min-m' },
      corrupt: (trace) =>
        trace.map((obs) =>
          obs.checkpoint === 'result'
            ? {
                ...obs,
                value: {
                  ok: true,
                  value: {
                    ...((obs.value as { value: Record<string, unknown> }).value),
                    pOut: '0.0001',
                  },
                },
              }
            : obs,
        ),
    },
  ],
})
