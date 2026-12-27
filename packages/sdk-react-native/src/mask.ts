import { createElementDescriptor, resolveReactNativeEnv } from './runtime.js'
import type {
  KnownMaskReason,
  ParsedRatataNativeId,
  RatataMaskProps,
  RatataUnmaskProps,
  ReactElementDescriptor,
} from './types.js'

export const RATATA_MASK_NATIVE_ID_PREFIX = '__ratata_mask__' as const
export const RATATA_UNMASK_NATIVE_ID_PREFIX = '__ratata_unmask__' as const

export const KNOWN_MASK_REASONS: readonly KnownMaskReason[] = [
  'unspecified',
  'password_input',
  'sensitive_input',
  'text_input_default',
  'explicit_mask',
  'flag_secure',
  'web_view_or_media',
  'all_text_policy',
  'all_images_policy',
  'pii_scrubber',
  'fail_closed_error',
]

const KNOWN_MASK_REASON_SET = new Set<string>(KNOWN_MASK_REASONS)

export function normalizeMaskReason(reason?: string): KnownMaskReason {
  if (typeof reason === 'string') {
    const trimmed = reason.trim()
    if (KNOWN_MASK_REASON_SET.has(trimmed)) return trimmed as KnownMaskReason
  }
  return 'explicit_mask'
}

export function formatMaskNativeId(reason?: string, userNativeId?: string): string {
  const normalized = normalizeMaskReason(reason)
  const trimmedUser = userNativeId?.trim()
  return trimmedUser
    ? `${RATATA_MASK_NATIVE_ID_PREFIX}:${normalized}:${trimmedUser}`
    : `${RATATA_MASK_NATIVE_ID_PREFIX}:${normalized}`
}

export function formatUnmaskNativeId(userNativeId?: string): string {
  const trimmedUser = userNativeId?.trim()
  return trimmedUser
    ? `${RATATA_UNMASK_NATIVE_ID_PREFIX}:explicit:${trimmedUser}`
    : `${RATATA_UNMASK_NATIVE_ID_PREFIX}:explicit`
}

export function parseRatataNativeId(
  nativeId: string | null | undefined,
): ParsedRatataNativeId | null {
  if (!nativeId) return null
  if (nativeId === RATATA_MASK_NATIVE_ID_PREFIX) {
    return { action: 'mask', reason: 'explicit_mask' }
  }
  const maskPrefixColon = `${RATATA_MASK_NATIVE_ID_PREFIX}:`
  if (nativeId.startsWith(maskPrefixColon)) {
    const rest = nativeId.slice(maskPrefixColon.length)
    const colonIdx = rest.indexOf(':')
    const rawReason = colonIdx === -1 ? rest : rest.slice(0, colonIdx)
    const rawUser = colonIdx === -1 ? '' : rest.slice(colonIdx + 1)
    const reason = normalizeMaskReason(rawReason)
    return rawUser
      ? { action: 'mask', reason, userNativeId: rawUser }
      : { action: 'mask', reason }
  }
  if (nativeId === RATATA_UNMASK_NATIVE_ID_PREFIX) {
    return { action: 'unmask', reason: 'explicit' }
  }
  const unmaskPrefixColon = `${RATATA_UNMASK_NATIVE_ID_PREFIX}:`
  if (nativeId.startsWith(unmaskPrefixColon)) {
    const rest = nativeId.slice(unmaskPrefixColon.length)
    const colonIdx = rest.indexOf(':')
    const rawReason = colonIdx === -1 ? rest : rest.slice(0, colonIdx)
    const rawUser = colonIdx === -1 ? '' : rest.slice(colonIdx + 1)
    const reason = rawReason.trim() || 'explicit'
    return rawUser
      ? { action: 'unmask', reason, userNativeId: rawUser }
      : { action: 'unmask', reason }
  }
  return null
}

export function buildRatataMaskProps(props?: RatataMaskProps): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (props) {
    for (const k of Object.keys(props)) {
      if (k !== 'reason' && k !== 'children' && k !== 'collapsable' && k !== 'nativeID') {
        out[k] = props[k]
      }
    }
  }
  out['collapsable'] = false
  out['nativeID'] = formatMaskNativeId(
    props?.reason,
    typeof props?.nativeID === 'string' ? props.nativeID : undefined,
  )
  return out
}

export function buildRatataUnmaskProps(props?: RatataUnmaskProps): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (props) {
    for (const k of Object.keys(props)) {
      if (k !== 'children' && k !== 'collapsable' && k !== 'nativeID') {
        out[k] = props[k]
      }
    }
  }
  out['collapsable'] = false
  out['nativeID'] = formatUnmaskNativeId(
    typeof props?.nativeID === 'string' ? props.nativeID : undefined,
  )
  return out
}

export function RatataMask(props?: RatataMaskProps): ReactElementDescriptor {
  const viewType = resolveReactNativeEnv().reactNative?.View ?? 'View'
  return createElementDescriptor(viewType, buildRatataMaskProps(props), props?.children)
}

export function RatataUnmask(props?: RatataUnmaskProps): ReactElementDescriptor {
  const viewType = resolveReactNativeEnv().reactNative?.View ?? 'View'
  return createElementDescriptor(viewType, buildRatataUnmaskProps(props), props?.children)
}
