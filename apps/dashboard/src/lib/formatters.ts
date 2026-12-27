export interface RgbaChannels {
  readonly r: number
  readonly g: number
  readonly b: number
  readonly aByte: number
  readonly a: number
}

export interface PercentFormatOptions {
  readonly isFraction?: boolean
  readonly decimals?: number
}

function clampDecimals(decimals: number | undefined, fallback: number): number {
  if (decimals === undefined || !Number.isFinite(decimals)) {
    return fallback
  }
  return Math.min(6, Math.max(0, Math.trunc(decimals)))
}

function roundToDecimals(value: number, decimals: number): number {
  const rounded = Number(value.toFixed(decimals))
  return rounded === 0 ? 0 : rounded
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) {
    return '0 B'
  }
  const safe = Math.max(0, bytes)
  const kib = 1024
  const mib = 1024 * 1024
  const gib = 1024 * 1024 * 1024
  const roundedBytes = Math.round(safe)
  if (roundedBytes < kib) {
    return `${roundedBytes} B`
  }
  const kibVal = roundToDecimals(safe / kib, 1)
  if (kibVal < kib) {
    return `${kibVal.toFixed(1)} KiB`
  }
  const mibVal = roundToDecimals(safe / mib, 1)
  if (mibVal < kib) {
    return `${mibVal.toFixed(1)} MiB`
  }
  return `${(safe / gib).toFixed(2)} GiB`
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    return '0 ms'
  }
  const safe = Math.max(0, ms)
  const roundedMs = Math.round(safe)
  if (roundedMs < 1_000) {
    return `${roundedMs} ms`
  }
  const secVal = roundToDecimals(safe / 1_000, 1)
  if (secVal < 60) {
    return `${secVal.toFixed(1)} s`
  }
  const totalSecs = Math.round(safe / 1_000)
  if (totalSecs < 3_600) {
    const mins = Math.floor(totalSecs / 60)
    const secs = totalSecs % 60
    return `${mins}m ${secs}s`
  }
  const totalMins = Math.floor(totalSecs / 60)
  const hours = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  return `${hours}h ${mins}m`
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0'
  }
  const abs = Math.abs(value)
  const sign = Math.sign(value) === -1 ? '-' : ''
  const subRounded = roundToDecimals(abs, 1)
  if (subRounded < 1_000) {
    if (subRounded === 0) {
      return '0'
    }
    return Number.isInteger(subRounded)
      ? `${sign}${subRounded}`
      : `${sign}${subRounded.toFixed(1)}`
  }
  const kVal = roundToDecimals(abs / 1_000, 1)
  if (kVal < 1_000) {
    return `${sign}${kVal.toFixed(1)}K`
  }
  const mVal = roundToDecimals(abs / 1_000_000, 1)
  if (mVal < 1_000) {
    return `${sign}${mVal.toFixed(1)}M`
  }
  return `${sign}${roundToDecimals(abs / 1_000_000_000, 1).toFixed(1)}B`
}

export function formatPercent(value: number, options?: PercentFormatOptions): string {
  const decimals = clampDecimals(options?.decimals, 1)
  const scaled = options?.isFraction === true ? value * 100 : value
  if (!Number.isFinite(scaled)) {
    return `${(0).toFixed(decimals)}%`
  }
  return `${roundToDecimals(scaled, decimals).toFixed(decimals)}%`
}

export function formatUsd(usd: number, decimals = 2): string {
  const d = clampDecimals(decimals, 2)
  if (!Number.isFinite(usd)) {
    return `$${(0).toFixed(d)}`
  }
  const rounded = roundToDecimals(usd, d)
  if (rounded < 0) {
    return `-$${Math.abs(rounded).toFixed(d)}`
  }
  return `$${rounded.toFixed(d)}`
}

export function formatSignedLift(lift: number, options?: PercentFormatOptions): string {
  const decimals = clampDecimals(options?.decimals, 1)
  const scaled = options?.isFraction === true ? lift * 100 : lift
  if (!Number.isFinite(scaled)) {
    return `${(0).toFixed(decimals)}%`
  }
  const rounded = roundToDecimals(scaled, decimals)
  if (rounded > 0) {
    return `+${rounded.toFixed(decimals)}%`
  }
  if (rounded < 0) {
    return `-${Math.abs(rounded).toFixed(decimals)}%`
  }
  return `${(0).toFixed(decimals)}%`
}

export function formatPValue(p: number): string {
  if (!Number.isFinite(p)) {
    return 'N/A'
  }
  const clamped = Math.min(1, Math.max(0, p))
  if (clamped < 0.0001) {
    return '< 0.0001'
  }
  return clamped.toFixed(4)
}

export function parseRgbaU32(rgba: number): RgbaChannels {
  const u = rgba >>> 0
  const r = (u >>> 24) & 0xff
  const g = (u >>> 16) & 0xff
  const b = (u >>> 8) & 0xff
  const aByte = u & 0xff
  const a = Math.round((aByte / 255) * 1000) / 1000
  return { r, g, b, aByte, a }
}

export function rgbaU32ToCss(rgba: number): string {
  const { r, g, b, a } = parseRgbaU32(rgba)
  return `rgba(${r}, ${g}, ${b}, ${a})`
}
