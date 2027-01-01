import fc from 'fast-check'
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'
import {
  extractBrowserContext,
  MAX_USER_AGENT_LEN,
  mergeEventProperties,
  SDK_NAME,
  SDK_VERSION,
  stripReservedCallerProperties,
  UTM_KEYS,
} from '../src/context.js'
import { isBrowserEnvironment } from '../src/browser-env.js'
import type { BrowserRuntimeEnv, CleanPropertyMap, PropertyMap } from '../src/types.js'

function getObs(trace: ReadonlyArray<Observation>, checkpoint: string): unknown {
  for (let i = trace.length - 1; i >= 0; i--) {
    if (trace[i]!.checkpoint === checkpoint) return trace[i]!.value
  }
  return undefined
}

const SPEC_SDK_NAME = '@ratata/web'
const SPEC_SDK_VERSION = '0.1.1'
const SPEC_MAX_UA_LEN = 512
const SPEC_UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const

interface ContextHistory {
  readonly kind: 'browser' | 'ssr' | 'window-fallback'
  readonly href: string
  readonly pathname: string
  readonly host: string
  readonly referrer: string
  readonly hasDocument: boolean
  readonly innerWidth: number
  readonly innerHeight: number
  readonly screenWidth: number
  readonly screenHeight: number
  readonly uaLen: number
  readonly customVersion: boolean
  readonly customSdkName: boolean
  readonly callerMode: 'none' | 'spoof' | 'clean'
}

const contextHistoryArb: fc.Arbitrary<ContextHistory> = fc.record({
  kind: fc.constantFrom('browser' as const, 'ssr' as const, 'window-fallback' as const),
  href: fc.constantFrom(
    '',
    'https://ratata.dev/docs?utm_source=hn&utm_medium=social&utm_campaign=v1&utm_term=analytics&utm_content=top',
    'https://shop.test/items/42?utm_source=&utm_campaign=spring',
    'https://example.com/a',
    'not a url',
  ),
  pathname: fc.constantFrom('', '/fallback'),
  host: fc.constantFrom('', 'local.test'),
  referrer: fc.constantFrom('', 'https://news.ycombinator.com/item?id=1', 'not-a-valid-referrer'),
  hasDocument: fc.boolean(),
  innerWidth: fc.constantFrom(-5, 0, 1280.6, 1024),
  innerHeight: fc.constantFrom(-1, 0, 720.2, 768),
  screenWidth: fc.constantFrom(-10, 0, 1920, 2560),
  screenHeight: fc.constantFrom(-10, 0, 1080, 1440),
  uaLen: fc.constantFrom(0, 12, 600),
  customVersion: fc.boolean(),
  customSdkName: fc.boolean(),
  callerMode: fc.constantFrom('none' as const, 'spoof' as const, 'clean' as const),
})

function buildEnv(h: ContextHistory): BrowserRuntimeEnv {
  if (h.kind === 'ssr') return {}
  const loc = {
    href: h.href || undefined,
    pathname: h.pathname || undefined,
    host: h.host || undefined,
  }
  const scr = { width: h.screenWidth, height: h.screenHeight }
  const doc = h.hasDocument
    ? { referrer: h.referrer, addEventListener: () => {}, removeEventListener: () => {} }
    : undefined
  const nav = h.uaLen > 0 ? { userAgent: 'A'.repeat(h.uaLen) } : undefined
  if (h.kind === 'window-fallback') {
    return {
      window: {
        innerWidth: h.innerWidth,
        innerHeight: h.innerHeight,
        location: loc,
        screen: scr,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      document: doc,
      navigator: nav,
    }
  }
  return {
    window: {
      innerWidth: h.innerWidth,
      innerHeight: h.innerHeight,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    document: doc,
    location: loc,
    screen: scr,
    navigator: nav,
  }
}

function buildCallerProps(mode: ContextHistory['callerMode']): PropertyMap | undefined {
  if (mode === 'none') return undefined
  if (mode === 'spoof') {
    return { plan: 'ent', $session_id: 'bad', $window_id: 'bad', $device_id: 'bad', keep: 'yes' }
  }
  return { keep: 'only' }
}

const SUPER_PROPS: PropertyMap = { $host: 'override.host', plan: 'pro', dropUndef: undefined }
const SYS_PROPS: PropertyMap = { $session_id: 's-real', $window_id: 'w-real', $device_id: 'd-real' }

function refExtract(h: ContextHistory): CleanPropertyMap {
  const env = buildEnv(h)
  const out: CleanPropertyMap = {
    $lib: h.customSdkName ? 'custom-web-sdk' : SPEC_SDK_NAME,
    $lib_version: h.customVersion ? '0.2.0' : SPEC_SDK_VERSION,
  }
  const w = env.window
  const d = env.document
  const l = env.location ?? w?.location
  const s = env.screen ?? w?.screen
  let parsed: URL | undefined
  if (l?.href) {
    out['$current_url'] = l.href
    try {
      parsed = new URL(l.href)
    } catch {
      parsed = undefined
    }
  }
  const pathname = parsed ? parsed.pathname : l?.pathname
  const host = parsed ? parsed.host : l?.host
  if (pathname) out['$pathname'] = pathname
  if (host) out['$host'] = host
  if (parsed) {
    for (const key of SPEC_UTM_KEYS) {
      const val = parsed.searchParams.get(key)
      if (val) out[key] = val
    }
  }
  if (d) {
    if (d.referrer) {
      out['$referrer'] = d.referrer
      try {
        const rh = new URL(d.referrer).host
        if (rh) out['$referring_domain'] = rh
      } catch {
        // omit referring_domain on invalid referrer URL
      }
    } else {
      out['$referrer'] = '$direct'
      out['$referring_domain'] = '$direct'
    }
  }
  const addDim = (k: string, v: number | undefined): void => {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.round(v)
  }
  addDim('$viewport_width', w?.innerWidth)
  addDim('$viewport_height', w?.innerHeight)
  addDim('$screen_width', s?.width)
  addDim('$screen_height', s?.height)
  if (env.navigator?.userAgent) {
    out['$raw_user_agent'] = env.navigator.userAgent.slice(0, SPEC_MAX_UA_LEN)
  }
  return out
}

oracleProperty({
  id: 'web-browser-context-and-precedence',
  owns: ['src/context.ts', 'src/browser-env.ts'],
  law: {
    statement:
      'extractBrowserContext deterministically extracts URL/UTM/referrer/viewport/screen/UA/lib (honoring custom sdkName & sdkVersion) with safe SSR omission, 512-char UA truncation, $direct referrer default, malformed URL/referrer resilience, prototype-safe mergeEventProperties, and strict property merge precedence (autoContext < superProperties < callerProperties < systemReserved).',
    authority: 'PROJECT.md Feature #14 & packages/sdk-web/src/context.ts',
    limits: 'Operates purely over injected BrowserRuntimeEnv snapshots without touching globals.',
  },
  histories: {
    arbitrary: contextHistoryArb,
    runs: 15,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      'ssr-empty',
      'utm-extracted',
      'direct-referrer',
      'malformed-url',
      'malformed-referrer',
      'ua-truncated',
      'custom-sdk-name',
      'reserved-stripped',
      'precedence-verified',
    ],
    constructed: [
      {
        name: 'ssr-minimal',
        enters: ['ssr-empty', 'precedence-verified'],
        build: () => ({
          kind: 'ssr' as const,
          href: '',
          pathname: '',
          host: '',
          referrer: '',
          hasDocument: false,
          innerWidth: 0,
          innerHeight: 0,
          screenWidth: 0,
          screenHeight: 0,
          uaLen: 0,
          customVersion: false,
          customSdkName: false,
          callerMode: 'none' as const,
        }),
      },
      {
        name: 'full-browser-utm-and-truncation',
        enters: ['utm-extracted', 'ua-truncated', 'custom-sdk-name', 'reserved-stripped', 'precedence-verified'],
        build: () => ({
          kind: 'browser' as const,
          href: 'https://ratata.dev/docs?utm_source=hn&utm_medium=social&utm_campaign=v1&utm_term=analytics&utm_content=top',
          pathname: '',
          host: '',
          referrer: 'https://news.ycombinator.com/item?id=1',
          hasDocument: true,
          innerWidth: 1280.6,
          innerHeight: 720.2,
          screenWidth: 2560,
          screenHeight: 1440,
          uaLen: 600,
          customVersion: true,
          customSdkName: true,
          callerMode: 'spoof' as const,
        }),
      },
      {
        name: 'direct-referrer-and-bad-url-fallback',
        enters: ['direct-referrer', 'malformed-url', 'precedence-verified'],
        build: () => ({
          kind: 'window-fallback' as const,
          href: 'not a url',
          pathname: '/fallback',
          host: 'local.test',
          referrer: '',
          hasDocument: true,
          innerWidth: -5,
          innerHeight: -1,
          screenWidth: -10,
          screenHeight: 0,
          uaLen: 12,
          customVersion: false,
          customSdkName: false,
          callerMode: 'clean' as const,
        }),
      },
      {
        name: 'malformed-referrer-only',
        enters: ['malformed-referrer', 'precedence-verified'],
        build: () => ({
          kind: 'browser' as const,
          href: 'https://example.com/a',
          pathname: '',
          host: '',
          referrer: 'not-a-valid-referrer',
          hasDocument: true,
          innerWidth: 1024,
          innerHeight: 768,
          screenWidth: 1920,
          screenHeight: 1080,
          uaLen: 0,
          customVersion: false,
          customSdkName: false,
          callerMode: 'none' as const,
        }),
      },
    ],
  },
  model: (h) => {
    const auto = refExtract(h)
    const callerProps = buildCallerProps(h.callerMode)
    const stripped =
      callerProps === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(callerProps).filter(
              ([k]) => k !== '$session_id' && k !== '$window_id' && k !== '$device_id',
            ),
          )
    const merged: CleanPropertyMap = {}
    for (const bag of [auto, SUPER_PROPS, stripped, SYS_PROPS]) {
      if (!bag) continue
      for (const [k, v] of Object.entries(bag)) {
        if (v !== undefined) merged[k] = v
      }
    }
    return {
      constants: {
        sdkName: SPEC_SDK_NAME,
        sdkVersion: SPEC_SDK_VERSION,
        maxUaLen: SPEC_MAX_UA_LEN,
        utmKeys: [...SPEC_UTM_KEYS],
      },
      auto,
      stripped,
      merged,
    }
  },
  driver: (h, observe) => {
    try {
      const env = buildEnv(h)
      const callerProps = buildCallerProps(h.callerMode)
      const callerSnapshot = callerProps ? { ...callerProps } : undefined
      const auto = extractBrowserContext(
        env,
        h.customVersion ? '0.2.0' : undefined,
        h.customSdkName ? 'custom-web-sdk' : undefined,
      )
      const stripped = stripReservedCallerProperties(callerProps)
      const merged = mergeEventProperties(auto, SUPER_PROPS, stripped, SYS_PROPS)

      // Verify prototype-pollution safety in mergeEventProperties
      const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as PropertyMap
      const protoMerged = mergeEventProperties({}, protoPayload, undefined, {})
      const protoDesc = Object.getOwnPropertyDescriptor(protoMerged, '__proto__')
      const protoSafeOk =
        Object.getPrototypeOf(protoMerged) === Object.prototype &&
        ({} as { polluted?: unknown }).polluted === undefined &&
        protoDesc?.enumerable === true &&
        protoDesc?.writable === true &&
        protoDesc?.configurable === true &&
        (protoDesc?.value as { polluted?: unknown } | undefined)?.polluted === true &&
        protoMerged['safe'] === 1

      // Verify navigator present with undefined userAgent does not throw or emit $raw_user_agent
      const emptyNavCtx = extractBrowserContext({ navigator: {} })
      const emptyNavOk = emptyNavCtx['$raw_user_agent'] === undefined

      if (h.kind === 'ssr') observe('reach', 'ssr-empty')
      if (auto['utm_source'] !== undefined) observe('reach', 'utm-extracted')
      if (auto['$referrer'] === '$direct') observe('reach', 'direct-referrer')
      if (h.kind !== 'ssr' && h.href === 'not a url') observe('reach', 'malformed-url')
      if (h.kind !== 'ssr' && h.hasDocument && h.referrer === 'not-a-valid-referrer') {
        observe('reach', 'malformed-referrer')
      }
      if (typeof auto['$raw_user_agent'] === 'string' && auto['$raw_user_agent'].length === SPEC_MAX_UA_LEN) {
        observe('reach', 'ua-truncated')
      }
      if (h.customSdkName && auto['$lib'] === 'custom-web-sdk') {
        observe('reach', 'custom-sdk-name')
      }
      if (callerProps && '$session_id' in callerProps && stripped && !('$session_id' in stripped)) {
        observe('reach', 'reserved-stripped')
      }
      if (merged['$session_id'] === SYS_PROPS['$session_id']) {
        observe('reach', 'precedence-verified')
      }

      const envDetectOk =
        isBrowserEnvironment() === false &&
        isBrowserEnvironment({ window: {} as never, document: {} as never }) === true &&
        isBrowserEnvironment({ window: {} as never }) === false &&
        isBrowserEnvironment({ document: {} as never }) === false

      observe('result', {
        constants: {
          sdkName: SDK_NAME,
          sdkVersion: SDK_VERSION,
          maxUaLen: MAX_USER_AGENT_LEN,
          utmKeys: [...UTM_KEYS],
        },
        auto,
        stripped,
        merged: Object.fromEntries(Object.entries(merged)),
        callerUnmutated: JSON.stringify(callerProps) === JSON.stringify(callerSnapshot),
        emptyNavOk: emptyNavOk && envDetectOk && protoSafeOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) return differs('crash', 'browser context extraction & precedence', crash, undefined) ?? pass
    const actual = getObs(trace, 'result') as
      | {
          constants: unknown
          auto: unknown
          stripped: unknown
          merged: unknown
          callerUnmutated: boolean
          emptyNavOk: boolean
        }
      | undefined
    if (!actual?.callerUnmutated) {
      return differs('callerUnmutated', 'stripReservedCallerProperties purity', actual?.callerUnmutated, true) ?? pass
    }
    if (!actual.emptyNavOk) {
      return differs('emptyNavOk', 'empty navigator omission and proto safety', actual.emptyNavOk, true) ?? pass
    }
    return (
      differs(
        'result',
        'browser context extraction & precedence',
        { constants: actual.constants, auto: actual.auto, stripped: actual.stripped, merged: actual.merged },
        expected,
      ) ?? pass
    )
  },
  calibrations: [
    {
      name: 'rejects missing UTM extraction',
      law: 'browser context extraction & precedence',
      history: { constructed: 'full-browser-utm-and-truncation' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  auto: { $lib: '@ratata/web' },
                },
              }
            : o,
        ),
    },
  ],
})
