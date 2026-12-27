import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import { getObs } from './test-helpers.js'
import {
  buildRatataMaskProps,
  buildRatataUnmaskProps,
  formatMaskNativeId,
  formatUnmaskNativeId,
  KNOWN_MASK_REASONS,
  normalizeMaskReason,
  parseRatataNativeId,
  RATATA_MASK_NATIVE_ID_PREFIX,
  RATATA_UNMASK_NATIVE_ID_PREFIX,
  RatataMask,
  RatataUnmask,
} from '../src/mask.js'
import { createNavigationTracker, sanitizeRoutePath } from '../src/navigation.js'
import { configureReactNativeRuntime, resetReactNativeRuntime } from '../src/runtime.js'
import type { NativeNavType, PropertyMap } from '../src/types.js'

const reasonArb = fc.oneof(
  fc.constantFrom(...KNOWN_MASK_REASONS),
  fc.constantFrom('', '  ', 'custom_unknown_reason', undefined),
)

const userIdArb: fc.Arbitrary<string | undefined> = fc.constantFrom(
  undefined,
  '',
  '  ',
  'card-input',
  'a:b:c',
  'pwd:field',
  'safe-btn',
)

oracleProperty({
  id: 'ratata-mask-unmask-fabric-props-and-canonical-native-id-roundtrip',
  owns: ['src/mask.ts'],
  law: {
    statement:
      'RatataMask and RatataUnmask always force collapsable=false, emit canonical __ratata_mask__:<reason>[:<userNativeId>] / __ratata_unmask__:explicit[:<userNativeId>] nativeIDs without touching accessibility props, and parseRatataNativeId parses both bare and suffixed forms while mapping unknown/empty reasons to explicit_mask.',
    authority: 'SCOPE.md §3 & PROJECT.md Feature #21',
    limits: 'Zero React/RN installation required.',
  },
  histories: {
    arbitrary: fc.record({
      reason: reasonArb,
      userNativeId: userIdArb,
      callerCollapsable: fc.boolean(),
      hasAccessibilityLabel: fc.boolean(),
      bareForm: fc.constantFrom(
        '__ratata_mask__',
        '__ratata_mask__:',
        '__ratata_mask__:unknown_x:u1',
        '__ratata_mask__:password_input:',
        '__ratata_unmask__',
        '__ratata_unmask__:',
        '__ratata_unmask__:custom:u2',
        '__ratata_unmask__:  :u3',
        'other_view_id',
        '',
      ),
    }),
    runs: 35,
    fixedSeeds: [42, 2026],
    bases: 1,
    states: ['known-reason', 'fallback-reason', 'bare-parsed', 'non-ratata-null'],
    constructed: [
      {
        name: 'override-collapsable-true-and-preserve-accessibility',
        enters: ['known-reason', 'bare-parsed'],
        build: () => ({
          reason: 'password_input',
          userNativeId: 'pwd:field',
          callerCollapsable: true,
          hasAccessibilityLabel: true,
          bareForm: '__ratata_mask__',
        }),
      },
      {
        name: 'unknown-reason-maps-to-explicit-mask',
        enters: ['fallback-reason', 'non-ratata-null'],
        build: () => ({
          reason: 'custom_unknown_reason',
          userNativeId: undefined,
          callerCollapsable: true,
          hasAccessibilityLabel: false,
          bareForm: 'other_view_id',
        }),
      },
      {
        name: 'bare-unmask-form',
        enters: ['bare-parsed'],
        build: () => ({
          reason: undefined,
          userNativeId: 'safe-btn',
          callerCollapsable: false,
          hasAccessibilityLabel: false,
          bareForm: '__ratata_unmask__',
        }),
      },
    ],
  },
  model: (h) => {
    const trimmedReason = typeof h.reason === 'string' ? h.reason.trim() : ''
    const isKnown = (KNOWN_MASK_REASONS as ReadonlyArray<string>).includes(trimmedReason)
    const normReason = isKnown ? trimmedReason : 'explicit_mask'
    const trimmedUser = h.userNativeId?.trim() || undefined
    return {
      norm: normReason,
      maskId: trimmedUser
        ? `${RATATA_MASK_NATIVE_ID_PREFIX}:${normReason}:${trimmedUser}`
        : `${RATATA_MASK_NATIVE_ID_PREFIX}:${normReason}`,
      unmaskId: trimmedUser
        ? `${RATATA_UNMASK_NATIVE_ID_PREFIX}:explicit:${trimmedUser}`
        : `${RATATA_UNMASK_NATIVE_ID_PREFIX}:explicit`,
      roundtripOk: true,
      bareCasesOk: true,
      propsInvariantOk: true,
      accessibilityUntouched: true,
      customViewOk: true,
    }
  },
  driver: (h, observe) => {
    try {
      resetReactNativeRuntime()
      const norm = normalizeMaskReason(h.reason)
      const maskId = formatMaskNativeId(h.reason, h.userNativeId)
      const unmaskId = formatUnmaskNativeId(h.userNativeId)
      const parsedMask = parseRatataNativeId(maskId)
      const parsedUnmask = parseRatataNativeId(unmaskId)
      const parsedBare = parseRatataNativeId(h.bareForm)

      const baseProps = {
        reason: h.reason,
        nativeID: h.userNativeId,
        collapsable: h.callerCollapsable,
        testID: 't1',
        ...(h.hasAccessibilityLabel ? { accessibilityLabel: 'KeepMe' } : {}),
        children: 'inner',
      }
      const builtMask = buildRatataMaskProps(baseProps)
      const builtUnmask = buildRatataUnmaskProps(baseProps)
      const maskEl = RatataMask(baseProps)
      const unmaskEl = RatataUnmask(baseProps)

      configureReactNativeRuntime({ reactNative: { View: 'CustomRNView' } })
      const customMaskEl = RatataMask({ reason: h.reason })
      const customUnmaskEl = RatataUnmask({ nativeID: 'u1' })
      resetReactNativeRuntime()

      observe(
        'reach',
        typeof h.reason === 'string' &&
          (KNOWN_MASK_REASONS as ReadonlyArray<string>).includes(h.reason.trim())
          ? 'known-reason'
          : 'fallback-reason',
      )
      observe('reach', parsedBare !== null ? 'bare-parsed' : 'non-ratata-null')

      const trimmedUser = h.userNativeId?.trim() || undefined
      const roundtripOk =
        parsedMask !== null &&
        parsedMask.action === 'mask' &&
        parsedMask.reason === norm &&
        parsedMask.userNativeId === trimmedUser &&
        parsedUnmask !== null &&
        parsedUnmask.action === 'unmask' &&
        parsedUnmask.reason === 'explicit' &&
        parsedUnmask.userNativeId === trimmedUser

      const bareMask = parseRatataNativeId('__ratata_mask__')
      const bareMaskColon = parseRatataNativeId('__ratata_mask__:')
      const maskEmptyUser = parseRatataNativeId('__ratata_mask__:password_input:')
      const bareUnmask = parseRatataNativeId('__ratata_unmask__')
      const bareUnmaskColon = parseRatataNativeId('__ratata_unmask__:')
      const unmaskCustom = parseRatataNativeId('__ratata_unmask__:custom:u2')
      const unmaskBlankReason = parseRatataNativeId('__ratata_unmask__:  :u3')
      const unmaskEmptyUser = parseRatataNativeId('__ratata_unmask__:explicit:')
      const bareCasesOk =
        bareMask?.action === 'mask' &&
        bareMask.reason === 'explicit_mask' &&
        bareMask.userNativeId === undefined &&
        bareMaskColon?.action === 'mask' &&
        bareMaskColon.reason === 'explicit_mask' &&
        maskEmptyUser?.reason === 'password_input' &&
        maskEmptyUser.userNativeId === undefined &&
        bareUnmask?.action === 'unmask' &&
        bareUnmask.reason === 'explicit' &&
        bareUnmask.userNativeId === undefined &&
        bareUnmaskColon?.action === 'unmask' &&
        bareUnmaskColon.reason === 'explicit' &&
        unmaskCustom?.reason === 'custom' &&
        unmaskCustom.userNativeId === 'u2' &&
        unmaskBlankReason?.reason === 'explicit' &&
        unmaskBlankReason.userNativeId === 'u3' &&
        unmaskEmptyUser?.userNativeId === undefined &&
        parseRatataNativeId(null) === null &&
        parseRatataNativeId('') === null &&
        parseRatataNativeId('other_id') === null &&
        KNOWN_MASK_REASONS.length === 11 &&
        KNOWN_MASK_REASONS.every((r) => normalizeMaskReason(` ${r} `) === r)

      const nonStrNativeMask = buildRatataMaskProps({ nativeID: 123 as unknown as string })
      const nonStrNativeUnmask = buildRatataUnmaskProps({ nativeID: 123 as unknown as string })
      const emptyMaskEl = RatataMask()
      const emptyUnmaskEl = RatataUnmask()
      const propsInvariantOk =
        maskEl.type === 'View' &&
        maskEl.props['collapsable'] === false &&
        maskEl.props['nativeID'] === maskId &&
        maskEl.props['testID'] === 't1' &&
        maskEl.props['children'] === 'inner' &&
        !('reason' in maskEl.props) &&
        builtMask['collapsable'] === false &&
        !('children' in builtMask) &&
        builtUnmask['collapsable'] === false &&
        !('children' in builtUnmask) &&
        builtUnmask['testID'] === 't1' &&
        unmaskEl.type === 'View' &&
        unmaskEl.props['collapsable'] === false &&
        unmaskEl.props['nativeID'] === unmaskId &&
        unmaskEl.props['children'] === 'inner' &&
        emptyMaskEl.props['collapsable'] === false &&
        emptyMaskEl.props['nativeID'] === '__ratata_mask__:explicit_mask' &&
        emptyUnmaskEl.props['collapsable'] === false &&
        emptyUnmaskEl.props['nativeID'] === '__ratata_unmask__:explicit' &&
        buildRatataMaskProps()['nativeID'] === '__ratata_mask__:explicit_mask' &&
        buildRatataUnmaskProps()['nativeID'] === '__ratata_unmask__:explicit' &&
        nonStrNativeMask['nativeID'] === '__ratata_mask__:explicit_mask' &&
        nonStrNativeUnmask['nativeID'] === '__ratata_unmask__:explicit'

      const accessibilityUntouched = h.hasAccessibilityLabel
        ? maskEl.props['accessibilityLabel'] === 'KeepMe' &&
          unmaskEl.props['accessibilityLabel'] === 'KeepMe'
        : !('accessibilityLabel' in maskEl.props) &&
          !('accessible' in maskEl.props) &&
          !('accessibilityLabel' in unmaskEl.props)

      const customViewOk =
        customMaskEl.type === 'CustomRNView' && customUnmaskEl.type === 'CustomRNView'

      observe('result', {
        norm,
        maskId,
        unmaskId,
        roundtripOk,
        bareCasesOk,
        propsInvariantOk,
        accessibilityUntouched,
        customViewOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'RatataMask/Unmask Fabric-safe props invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'RatataMask/Unmask Fabric-safe props invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects collapsable override',
      law: 'RatataMask/Unmask Fabric-safe props invariants',
      history: { constructed: 'override-collapsable-true-and-preserve-accessibility' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), propsInvariantOk: false } }
            : o,
        ),
    },
  ],
})

interface NavHistory {
  readonly routes: ReadonlyArray<{
    readonly raw: string
    readonly hasParams: boolean
    readonly navType: NativeNavType
  }>
  readonly includeParams: boolean
  readonly useAllowedParams: boolean
  readonly useTransform: boolean
  readonly viaRef: boolean
  readonly useFnUnsub: boolean
}

const navHistoryArb: fc.Arbitrary<NavHistory> = fc.record({
  routes: fc.array(
    fc.record({
      raw: fc.constantFrom(
        '/home',
        '/home/',
        '/home?token=secret#frag',
        '//settings///profile/',
        '/',
        '   ',
        '/checkout?card=4242',
      ),
      hasParams: fc.boolean(),
      navType: fc.constantFrom('push' as const, 'pop' as const, 'replace' as const, 'tab' as const),
    }),
    { minLength: 1, maxLength: 6 },
  ),
  includeParams: fc.boolean(),
  useAllowedParams: fc.boolean(),
  useTransform: fc.boolean(),
  viaRef: fc.boolean(),
  useFnUnsub: fc.boolean(),
})

oracleProperty({
  id: 'navigation-tracker-sanitization-dedup-and-privacy-safe-params',
  owns: ['src/navigation.ts'],
  law: {
    statement:
      'sanitizeRoutePath strips ?query/#hash and collapses slashes; createNavigationTracker deduplicates consecutive routes, omits route params by default unless includeParams or allowedParams permits them, records $prev_screen_name, invokes screen() and recordReplayNavigation(), and attaches/detaches React Navigation refs idempotently.',
    authority: 'PROJECT.md Feature #21 & SCOPE.md',
    limits: 'Uses fake NavigationTrackerTarget and NavigationRefLike.',
  },
  histories: {
    arbitrary: navHistoryArb,
    runs: 30,
    fixedSeeds: [42, 888],
    bases: 1,
    states: ['deduped-route', 'params-omitted', 'params-allowed', 'nav-ref-attached'],
    constructed: [
      {
        name: 'strip-query-dedup-and-omit-secrets-by-default',
        enters: ['deduped-route', 'params-omitted'],
        build: () => ({
          routes: [
            { raw: '/home?token=secret#frag', hasParams: true, navType: 'push' as const },
            { raw: '/home/', hasParams: true, navType: 'push' as const },
            { raw: '//settings///profile/', hasParams: true, navType: 'tab' as const },
          ],
          includeParams: false,
          useAllowedParams: false,
          useTransform: false,
          viaRef: false,
          useFnUnsub: false,
        }),
      },
      {
        name: 'nav-ref-with-allowed-params-and-transform',
        enters: ['params-allowed', 'nav-ref-attached'],
        build: () => ({
          routes: [
            { raw: '/home', hasParams: true, navType: 'push' as const },
            { raw: '/checkout?card=4242', hasParams: true, navType: 'push' as const },
          ],
          includeParams: false,
          useAllowedParams: true,
          useTransform: true,
          viaRef: true,
          useFnUnsub: true,
        }),
      },
    ],
  },
  model: (h) => {
    const clean = (r: string): string => {
      const s = r.split('#')[0]!.split('?')[0]!.trim().replace(/\/{2,}/g, '/')
      return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s
    }
    const emitted: string[] = []
    let last: string | undefined
    for (const item of h.routes) {
      const base = clean(item.raw)
      const route = h.useTransform && base ? clean(`/app${base}`) : base
      if (!route || route === last) continue
      last = route
      emitted.push(route)
    }
    return {
      emitted,
      replayNavsOk: true,
      privacyOk: true,
      prevScreenOk: true,
      currentBeforeReset: last,
      currentAfterReset: undefined,
      rootSanitized: '/',
      removedCount: h.viaRef ? 1 : 0,
      edgesOk: true,
    }
  },
  driver: (h, observe) => {
    try {
      const screens: Array<{ name: string; props?: PropertyMap }> = []
      const replayNavs: Array<{ route: string; prev: string; type: NativeNavType }> = []
      const tracker = createNavigationTracker(
        {
          screen(name, props) {
            screens.push({ name, props })
          },
          recordReplayNavigation(route, prev, navType) {
            replayNavs.push({ route, prev, type: navType })
          },
        },
        {
          includeParams: h.includeParams,
          allowedParams: h.useAllowedParams ? ['safeId'] : undefined,
          transformRoute: h.useTransform ? (r) => (r ? `/app${r}` : r) : undefined,
        },
      )

      let deduped = false
      let removedCount = 0
      let trackReturnExact = true
      const emittedHasParams: boolean[] = []
      const sampleParams: PropertyMap = { safeId: '42', secretToken: 'tok_xyz', undefKey: undefined }
      if (h.viaRef) {
        let idx = 0
        let listener: (() => void) | undefined
        const detach = tracker.attachNavigationRef({
          getCurrentRoute: () => {
            const item = h.routes[idx]
            return item ? { name: item.raw, params: item.hasParams ? sampleParams : undefined } : undefined
          },
          addListener: (_t, cb) => {
            listener = cb
            return h.useFnUnsub
              ? () => {
                  removedCount += 1
                }
              : {
                  remove: () => {
                    removedCount += 1
                  },
                }
          },
        })
        observe('reach', 'nav-ref-attached')
        const firstItem = h.routes[0]
        if (firstItem && screens.length === 1) emittedHasParams.push(firstItem.hasParams)
        for (idx = 1; idx < h.routes.length; idx++) {
          const prevLen = screens.length
          listener?.()
          if (screens.length > prevLen) emittedHasParams.push(h.routes[idx]!.hasParams)
        }
        detach()
        detach()
        idx = 0
        listener?.()
      } else {
        for (const item of h.routes) {
          const prev = tracker.getCurrentRoute()
          const base = sanitizeRoutePath(item.raw)
          const expectedRoute = h.useTransform && base ? sanitizeRoutePath(`/app${base}`) : base
          const shouldAccept = Boolean(expectedRoute) && expectedRoute !== prev
          const ok = tracker.trackScreen(item.raw, item.hasParams ? sampleParams : undefined, item.navType)
          if (ok !== shouldAccept) trackReturnExact = false
          if (shouldAccept) emittedHasParams.push(item.hasParams)
          if (prev !== undefined && expectedRoute === prev) deduped = true
        }
      }

      if (deduped) observe('reach', 'deduped-route')
      if (!h.includeParams && !h.useAllowedParams) observe('reach', 'params-omitted')
      if (h.useAllowedParams || h.includeParams) observe('reach', 'params-allowed')

      const currentBeforeReset = tracker.getCurrentRoute()
      tracker.reset()
      const currentAfterReset = tracker.getCurrentRoute()

      const privacyOk =
        trackReturnExact &&
        screens.every((s, idx) => {
          if (s.name.includes('?') || s.name.includes('#')) return false
          if (s.props && 'undefKey' in s.props) return false
          if (!h.includeParams && s.props && 'secretToken' in s.props) return false
          const hadParams = emittedHasParams[idx] === true
          if (hadParams && h.includeParams) {
            if (s.props?.['safeId'] !== '42' || s.props?.['secretToken'] !== 'tok_xyz') return false
          } else if (hadParams && h.useAllowedParams) {
            if (s.props?.['safeId'] !== '42' || 'secretToken' in (s.props ?? {})) return false
          } else if (s.props && ('safeId' in s.props || 'secretToken' in s.props)) {
            return false
          }
          return true
        })
      const prevScreenOk = screens.every(
        (s, i) =>
          (i === 0 ? s.props?.['$prev_screen_name'] === undefined : s.props?.['$prev_screen_name'] === screens[i - 1]!.name),
      )
      const replayNavsOk =
        replayNavs.length === screens.length &&
        replayNavs.every(
          (n, i) =>
            n.route === screens[i]!.name &&
            n.prev === (i === 0 ? '' : screens[i - 1]!.name),
        )

      // Edge: default navType='push', empty allowedParams=[], undefined route from navRef, no recordReplayNavigation hook
      const edgeScreens: Array<PropertyMap | undefined> = []
      const edgeNavTypes: string[] = []
      const t2 = createNavigationTracker(
        {
          screen(_n, p) {
            edgeScreens.push(p)
          },
          recordReplayNavigation(_r, _p, nt) {
            edgeNavTypes.push(nt)
          },
        },
        { allowedParams: [] },
      )
      const trackedDefault = t2.trackScreen('/alpha', { secret: 'no' })
      const dedupFalse = t2.trackScreen('/alpha')
      const emptyFalse = t2.trackScreen('   ')
      let refCb: (() => void) | undefined
      const d2 = t2.attachNavigationRef({
        getCurrentRoute: () => undefined,
        addListener: (_t, cb) => {
          refCb = cb
          return () => {}
        },
      })
      refCb?.()
      d2()
      const t3 = createNavigationTracker({ screen() {} })
      const t3Ok = t3.trackScreen('/beta')
      const edgesOk =
        trackedDefault === true &&
        dedupFalse === false &&
        emptyFalse === false &&
        edgeScreens.length === 1 &&
        edgeScreens[0] === undefined &&
        edgeNavTypes[0] === 'push' &&
        t3Ok === true &&
        sanitizeRoutePath('  ') === ''

      observe('result', {
        emitted: screens.map((s) => s.name),
        replayNavsOk,
        privacyOk,
        prevScreenOk,
        currentBeforeReset,
        currentAfterReset,
        rootSanitized: sanitizeRoutePath('/'),
        removedCount,
        edgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'navigation tracker privacy and dedup invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'navigation tracker privacy and dedup invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects leaked secret route param',
      law: 'navigation tracker privacy and dedup invariants',
      history: { constructed: 'strip-query-dedup-and-omit-secrets-by-default' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), privacyOk: false } }
            : o,
        ),
    },
  ],
})
