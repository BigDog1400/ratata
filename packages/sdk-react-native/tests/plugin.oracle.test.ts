import fc from 'fast-check'
import { differs, oracleProperty, pass } from '@tanstack/oracles'
import { getObs } from './test-helpers.js'
import pluginDefault, {
  ANDROID_META_CAPTURE_MODE,
  ANDROID_META_MASK_ALL_IMAGES,
  ANDROID_META_MASK_ALL_TEXT,
  ANDROID_META_MASK_ALL_TEXT_INPUTS,
  ANDROID_META_REPLAY_ENABLED,
  applyAndroidGradlePatch,
  applyAndroidManifestPatch,
  applyAndroidProguardRules,
  applyIosInfoPlistPatch,
  applyIosPodfilePatch,
  GRADLE_BEGIN_MARKER,
  GRADLE_END_MARKER,
  IOS_PLIST_CAPTURE_MODE,
  IOS_PLIST_MASK_ALL_IMAGES,
  IOS_PLIST_MASK_ALL_TEXT,
  IOS_PLIST_MASK_ALL_TEXT_INPUTS,
  IOS_PLIST_REPLAY_ENABLED,
  normalizeRatataPluginOptions,
  PODFILE_BEGIN_MARKER,
  PODFILE_END_MARKER,
  PROGUARD_BEGIN_MARKER,
  PROGUARD_END_MARKER,
  withRatata,
  type AndroidManifestLike,
  type ExpoConfigLike,
  type NormalizedRatataPluginOptions,
  type RatataPluginOptions,
} from '../src/plugin/index.js'
import type { AndroidManifestMetaDataItem } from '../src/types.js'

const pluginOptionsArb: fc.Arbitrary<RatataPluginOptions> = fc.record({
  replayEnabled: fc.constantFrom(true, false, undefined),
  captureMode: fc.constantFrom(
    'mobile_wireframe' as const,
    'mobile_wireframe_tiles' as const,
    undefined,
  ),
  maskAllTextInputs: fc.constantFrom(true, false, undefined),
  maskAllText: fc.constantFrom(true, false, undefined),
  maskAllImages: fc.constantFrom(true, false, undefined),
  androidMinSdkVersion: fc.constantFrom(21, 24, 26.9, Number.NaN, undefined),
  iosDeploymentTarget: fc.constantFrom('15.0', '16.0', '   ', undefined),
  iosPodPath: fc.constantFrom('../node_modules/@ratata/react-native/ios', '../../ios', '', undefined),
})

oracleProperty({
  id: 'expo-config-plugin-reconciled-keys-and-strict-idempotence',
  owns: ['src/plugin/index.ts'],
  law: {
    statement:
      'Every plugin patcher (applyAndroidManifestPatch, applyAndroidGradlePatch, applyAndroidProguardRules, applyIosInfoPlistPatch, applyIosPodfilePatch) and withRatata are strictly idempotent (f(f(x)) === f(x)), emit exact SCOPE.md Android com.ratata.reactnative.* meta-data keys, keep com.ratata.reactnative.** and com.ratata.replay.core.** in ProGuard, clamp Android minSdk >= 24, emit exact RatataReplay* Info.plist keys, reference RatataReactNative in Podfile, and avoid stacking Expo mod wrappers.',
    authority: 'SCOPE.md §1 & PROJECT.md Feature #21',
    limits: 'Pure functional config & text patching.',
  },
  histories: {
    arbitrary: fc.record({
      options: pluginOptionsArb,
      hasExistingMeta: fc.boolean(),
      hasExistingMods: fc.boolean(),
      initialText: fc.constantFrom(
        '',
        '   \n',
        'android {\n  namespace = "com.demo"\n}\n',
        'target "App" do\n  use_expo_modules!\nend\n',
      ),
    }),
    runs: 35,
    fixedSeeds: [42, 2026],
    bases: 1,
    states: ['idempotent-all', 'mods-chained', 'minsdk-clamped'],
    constructed: [
      {
        name: 'clamped-minsdk-21-and-existing-duplicate-metadata-deduped',
        enters: ['idempotent-all', 'mods-chained', 'minsdk-clamped'],
        build: () => ({
          options: {
            replayEnabled: true,
            captureMode: 'mobile_wireframe_tiles' as const,
            maskAllTextInputs: true,
            maskAllText: true,
            maskAllImages: true,
            androidMinSdkVersion: 21,
            iosDeploymentTarget: '16.0',
            iosPodPath: '../node_modules/@ratata/react-native/ios',
          },
          hasExistingMeta: true,
          hasExistingMods: true,
          initialText: 'android {\n  namespace = "com.demo"\n}\n',
        }),
      },
      {
        name: 'defaults-empty-config-standalone',
        enters: ['idempotent-all'],
        build: () => ({
          options: {
            replayEnabled: undefined,
            captureMode: undefined,
            maskAllTextInputs: undefined,
            maskAllText: undefined,
            maskAllImages: undefined,
            androidMinSdkVersion: undefined,
            iosDeploymentTarget: undefined,
            iosPodPath: undefined,
          },
          hasExistingMeta: false,
          hasExistingMods: false,
          initialText: '',
        }),
      },
    ],
  },
  model: (h) => ({
    allIdempotent: true,
    baseModRan: h.hasExistingMods ? 1 : 0,
    metaOk: true,
    proguardOk: true,
    gradleOk: true,
    plistOk: true,
    podfileOk: true,
    edgesOk: true,
  }),
  driver: async (h, observe) => {
    try {
      const norm = normalizeRatataPluginOptions(h.options)
      if (norm.androidMinSdkVersion === 24 && (h.options.androidMinSdkVersion ?? 24) < 24) {
        observe('reach', 'minsdk-clamped')
      }

      const baseManifest: AndroidManifestLike = h.hasExistingMeta
        ? {
            manifest: {
              application: [
                {
                  'meta-data': [
                    { $: { 'android:name': ANDROID_META_CAPTURE_MODE, 'android:value': 'old' } },
                    { $: { 'android:name': ANDROID_META_CAPTURE_MODE, 'android:value': 'dup' } },
                    { $: { 'android:name': 'com.other.KEY', 'android:value': 'keep' } },
                  ],
                },
                { 'meta-data': [] },
              ],
            },
          }
        : {}

      const m1 = applyAndroidManifestPatch(baseManifest, h.options)
      const m2 = applyAndroidManifestPatch(m1, h.options)

      const p1 = applyAndroidProguardRules(h.initialText, h.options)
      const p2 = applyAndroidProguardRules(p1, h.options)

      const g1 = applyAndroidGradlePatch(h.initialText, h.options)
      const g2 = applyAndroidGradlePatch(g1, h.options)

      const i1 = applyIosInfoPlistPatch({ ExistingKey: 'keep' }, h.options)
      const i2 = applyIosInfoPlistPatch(i1, h.options)

      const pod1 = applyIosPodfilePatch(h.initialText, h.options)
      const pod2 = applyIosPodfilePatch(pod1, h.options)

      let baseModRan = 0
      const baseConfig: ExpoConfigLike = {
        name: 'Demo',
        ios: { infoPlist: { CFBundleName: 'Demo' } },
        ...(h.hasExistingMods
          ? {
              mods: {
                android: {
                  manifest: (cfg) => {
                    baseModRan += 1
                    return cfg
                  },
                },
                ios: {
                  infoPlist: (cfg) => cfg,
                },
              },
            }
          : {}),
      }

      const cfg1 = withRatata(baseConfig, h.options)
      const cfg2 = withRatata(cfg1, h.options)

      const modManifestOut = await cfg2.mods!.android!.manifest!({ modResults: baseManifest })
      const modGradleOut = await cfg2.mods!.android!.appBuildGradle!({
        modResults: { contents: h.initialText },
      })
      const modProguardOut = await cfg2.mods!.android!.proguardRules!({
        modResults: { contents: h.initialText },
      })
      const modPlistOut = await cfg2.mods!.ios!.infoPlist!({ modResults: { CFBundleName: 'Demo' } })
      const modPodfileOut = await cfg2.mods!.ios!.podfile!({
        modResults: { contents: h.initialText },
      })

      if (h.hasExistingMods && baseModRan === 1) observe('reach', 'mods-chained')

      const allIdempotent =
        JSON.stringify(m1) === JSON.stringify(m2) &&
        p1 === p2 &&
        g1 === g2 &&
        JSON.stringify(i1) === JSON.stringify(i2) &&
        pod1 === pod2 &&
        JSON.stringify(cfg1.ios?.infoPlist) === JSON.stringify(cfg2.ios?.infoPlist)
      if (allIdempotent) observe('reach', 'idempotent-all')

      const apps = modManifestOut.modResults.manifest?.application ?? []
      const metaList = apps[0]?.['meta-data'] ?? []
      const metaMap = Object.fromEntries(
        metaList.map((entry) => [entry.$['android:name'], entry.$['android:value']]),
      )
      const rawSdk = h.options.androidMinSdkVersion
      const expectedMinSdk =
        typeof rawSdk === 'number' && Number.isFinite(rawSdk) ? Math.max(24, Math.floor(rawSdk)) : 24
      const expectedCapture =
        h.options.captureMode === 'mobile_wireframe_tiles'
          ? 'mobile_wireframe_tiles'
          : 'mobile_wireframe'
      const expectedEnabled = h.options.replayEnabled ?? true
      const expectedMaskInputs = h.options.maskAllTextInputs ?? true
      const expectedMaskText = h.options.maskAllText ?? false
      const expectedMaskImages = h.options.maskAllImages ?? false
      const expectedIosTarget = h.options.iosDeploymentTarget?.trim() || '15.0'
      const expectedPodPath = h.options.iosPodPath?.trim() || '../node_modules/@ratata/react-native/ios'

      const metaOk =
        metaMap[ANDROID_META_REPLAY_ENABLED] === String(expectedEnabled) &&
        metaMap[ANDROID_META_CAPTURE_MODE] === expectedCapture &&
        metaMap[ANDROID_META_MASK_ALL_TEXT_INPUTS] === String(expectedMaskInputs) &&
        metaMap[ANDROID_META_MASK_ALL_TEXT] === String(expectedMaskText) &&
        metaMap[ANDROID_META_MASK_ALL_IMAGES] === String(expectedMaskImages) &&
        metaList.length === (h.hasExistingMeta ? 6 : 5) &&
        apps.length === (h.hasExistingMeta ? 2 : 1) &&
        (!h.hasExistingMeta ||
          (metaMap['com.other.KEY'] === 'keep' &&
            metaList[0]?.$['android:name'] === ANDROID_META_CAPTURE_MODE &&
            metaList[1]?.$['android:name'] === 'com.other.KEY'))

      const proguardOk =
        modProguardOut.modResults.contents.includes(PROGUARD_BEGIN_MARKER) &&
        modProguardOut.modResults.contents.includes(PROGUARD_END_MARKER) &&
        modProguardOut.modResults.contents.includes('-keep class com.ratata.reactnative.** { *; }') &&
        modProguardOut.modResults.contents.includes('-keep class com.ratata.replay.core.** { *; }') &&
        modProguardOut.modResults.contents.includes('-dontwarn com.ratata.reactnative.expo.**') &&
        (h.initialText.trim()
          ? modProguardOut.modResults.contents.startsWith(h.initialText.replace(/\s+$/, ''))
          : modProguardOut.modResults.contents.startsWith(PROGUARD_BEGIN_MARKER))

      const gradleOk =
        modGradleOut.modResults.contents.includes(GRADLE_BEGIN_MARKER) &&
        modGradleOut.modResults.contents.includes(GRADLE_END_MARKER) &&
        modGradleOut.modResults.contents.includes(`minSdk = Math.max((minSdk ?: ${expectedMinSdk}) as int, ${expectedMinSdk})`)

      const plist = modPlistOut.modResults
      const plistOk =
        plist[IOS_PLIST_REPLAY_ENABLED] === expectedEnabled &&
        plist[IOS_PLIST_CAPTURE_MODE] === expectedCapture &&
        plist[IOS_PLIST_MASK_ALL_TEXT_INPUTS] === expectedMaskInputs &&
        plist[IOS_PLIST_MASK_ALL_TEXT] === expectedMaskText &&
        plist[IOS_PLIST_MASK_ALL_IMAGES] === expectedMaskImages &&
        plist['CFBundleName'] === 'Demo'

      const podfileOk =
        modPodfileOut.modResults.contents.includes(PODFILE_BEGIN_MARKER) &&
        modPodfileOut.modResults.contents.includes(PODFILE_END_MARKER) &&
        modPodfileOut.modResults.contents.includes(`# Requires iOS ${expectedIosTarget}+`) &&
        modPodfileOut.modResults.contents.includes(`pod 'RatataReactNative', :path => '${expectedPodPath}'`)

      // Edge: replace in-place preserving before/after text, orphan BEGIN marker idempotency without eating user rules, inline non-whitespace prefix, malformed manifest entries, CocoaPods target placement, default export, config without ios/mods, partial mods, re-wrap override
      const midText = `before\n${PODFILE_BEGIN_MARKER}\nold\n${PODFILE_END_MARKER}\nafter`
      const midPatched = applyIosPodfilePatch(midText, { iosDeploymentTarget: '17.0', iosPodPath: './ios' })
      const orphanInput = `# user rule\n${PROGUARD_BEGIN_MARKER}\n-keep class custom.** { *; }\n`
      const orphanPass1 = applyAndroidProguardRules(orphanInput)
      const orphanPass2 = applyAndroidProguardRules(orphanPass1)
      const inlinePrefixInput = `# note ${PROGUARD_BEGIN_MARKER}\n-keep custom`
      const inlinePrefixPass1 = applyAndroidProguardRules(inlinePrefixInput)
      const inlinePrefixPass2 = applyAndroidProguardRules(inlinePrefixPass1)
      const malformedManifest = applyAndroidManifestPatch({
        manifest: {
          application: [
            {
              'meta-data': [
                undefined as unknown as AndroidManifestMetaDataItem,
                {} as unknown as AndroidManifestMetaDataItem,
                { $: {} as unknown as AndroidManifestMetaDataItem['$'] },
              ],
            },
          ],
        },
      })
      const malformedMeta = malformedManifest.manifest?.application?.[0]?.['meta-data'] ?? []

      const stdPodfile = [
        "platform :ios, '15.0'",
        '',
        "target 'MyApp' do",
        '  use_expo_modules!',
        '  use_react_native!(:path => "../node_modules/react-native")',
        'end',
        '',
      ].join('\n')
      const stdPod1 = applyIosPodfilePatch(stdPodfile)
      const stdPod2 = applyIosPodfilePatch(stdPod1)
      const stdPodFlipped = applyIosPodfilePatch(stdPod1, { iosDeploymentTarget: '16.0', iosPodPath: '../custom/ios' })
      const stdPodFlipped2 = applyIosPodfilePatch(stdPodFlipped, { iosDeploymentTarget: '16.0', iosPodPath: '../custom/ios' })
      const stdPodIdx = stdPod1.indexOf("  pod 'RatataReactNative'")
      const stdExpoIdx = stdPod1.indexOf('  use_expo_modules!')
      const stdEndIdx = stdPod1.indexOf('\nend')

      const bareTwoTargets = [
        '  target "BareApp" do',
        '    use_react_native!(:path => "../node_modules/react-native")',
        '  end',
        '  target "OtherApp" do',
        '    use_expo_modules!',
        '  end',
      ].join('\n')
      const barePod1 = applyIosPodfilePatch(bareTwoTargets)
      const barePod2 = applyIosPodfilePatch(barePod1)
      const barePodIdx = barePod1.indexOf("    pod 'RatataReactNative'")
      const bareFirstEndIdx = barePod1.indexOf('  end')

      const unclosedTarget = "target 'Unclosed' do\n  pod 'A'"
      const unclosedTarget1 = applyIosPodfilePatch(unclosedTarget)
      const unclosedTarget2 = applyIosPodfilePatch(unclosedTarget1)

      const indentedOrphanPod = `target 'MyApp' do\n  ${PODFILE_BEGIN_MARKER}\n  pod 'Other'\nend\n`
      const indentedOrphan1 = applyIosPodfilePatch(indentedOrphanPod)
      const indentedOrphan2 = applyIosPodfilePatch(indentedOrphan1)

      // G9: Inline comment mentioning BEGIN before real block preserves user rules (Probe 2B2), inline END inside block doesn't truncate, leading orphan END & trailing duplicate END don't break pairing, and tab/CRLF orphan BEGIN stays idempotent!
      const inlineBeforeBlock = [
        `# NOTE: ${PROGUARD_BEGIN_MARKER}`,
        '-keep class com.user.precious.** { *; }',
        PROGUARD_BEGIN_MARKER,
        `# NOTE: ${PROGUARD_END_MARKER}`,
        '-keep class com.ratata.stale.** { *; }',
        PROGUARD_END_MARKER,
        '-keep class com.user.after.** { *; }',
        PROGUARD_END_MARKER,
      ].join('\n')
      const inlineBefore1 = applyAndroidProguardRules(inlineBeforeBlock)
      const inlineBefore2 = applyAndroidProguardRules(inlineBefore1)
      const inlineBefore3 = applyAndroidProguardRules(inlineBefore2)
      const leadingEndBeforeBlock = [
        PROGUARD_END_MARKER,
        PROGUARD_BEGIN_MARKER,
        '-keep class old.** { *; }',
        PROGUARD_END_MARKER,
        '-keep class keep.after.** { *; }',
      ].join('\n')
      const leadingEnd1 = applyAndroidProguardRules(leadingEndBeforeBlock)
      const leadingEnd2 = applyAndroidProguardRules(leadingEnd1)
      const tabCrlfOrphan = `# top\r\n\t${PROGUARD_BEGIN_MARKER}\r\n-keep class keep.tab.** { *; }\r\n`
      const tabCrlf1 = applyAndroidProguardRules(tabCrlfOrphan)
      const tabCrlf2 = applyAndroidProguardRules(tabCrlf1)
      const g9StandaloneMarkersOk =
        inlineBefore1 === inlineBefore2 &&
        inlineBefore2 === inlineBefore3 &&
        inlineBefore1.includes(`# NOTE: ${PROGUARD_BEGIN_MARKER}`) &&
        inlineBefore1.includes('-keep class com.user.precious.** { *; }') &&
        inlineBefore1.includes('-keep class com.user.after.** { *; }') &&
        !inlineBefore1.includes('com.ratata.stale') &&
        leadingEnd1 === leadingEnd2 &&
        leadingEnd1.startsWith(`${PROGUARD_END_MARKER}\n${PROGUARD_BEGIN_MARKER}\n`) &&
        leadingEnd1.endsWith('\n-keep class keep.after.** { *; }') &&
        !leadingEnd1.includes('old.**') &&
        tabCrlf1 === tabCrlf2 &&
        tabCrlf1.includes(`\t${PROGUARD_BEGIN_MARKER}\n\t-keep class com.ratata.reactnative.**`) &&
        tabCrlf1.includes('-keep class keep.tab.** { *; }')

      const noIosCfg = withRatata({ name: 'Bare' })
      const partialModsCfg = withRatata({
        name: 'Partial',
        ios: { infoPlist: { KeepMe: 1 } },
        mods: {},
      })
      const rewrapped = withRatata(
        withRatata({ name: 'Re' }, { captureMode: 'mobile_wireframe' }),
        { captureMode: 'mobile_wireframe_tiles' },
      )
      const rewrappedPlist = await rewrapped.mods!.ios!.infoPlist!({ modResults: {} })
      const typedNorm: NormalizedRatataPluginOptions = norm
      const edgesOk =
        pluginDefault === withRatata &&
        midPatched.startsWith('before\n') &&
        midPatched.endsWith('\nafter') &&
        midPatched.includes("pod 'RatataReactNative', :path => './ios'") &&
        orphanPass1.startsWith(`# user rule\n${PROGUARD_BEGIN_MARKER}\n`) &&
        orphanPass1.includes('-keep class custom.** { *; }') &&
        orphanPass1 === orphanPass2 &&
        inlinePrefixPass1.startsWith(`# note ${PROGUARD_BEGIN_MARKER}\n-keep custom\n\n${PROGUARD_BEGIN_MARKER}\n`) &&
        inlinePrefixPass1 === inlinePrefixPass2 &&
        malformedMeta.length === 8 &&
        stdPod1 === stdPod2 &&
        stdExpoIdx !== -1 &&
        stdPodIdx > stdExpoIdx &&
        stdPodIdx < stdEndIdx &&
        stdPod1.includes(`  ${PODFILE_BEGIN_MARKER}\n  # Requires iOS 15.0+\n  pod 'RatataReactNative'`) &&
        stdPodFlipped === stdPodFlipped2 &&
        stdPodFlipped.includes("  pod 'RatataReactNative', :path => '../custom/ios'") &&
        barePod1 === barePod2 &&
        barePodIdx > 0 &&
        barePodIdx < bareFirstEndIdx &&
        unclosedTarget1 === unclosedTarget2 &&
        unclosedTarget1.includes("  pod 'RatataReactNative'") &&
        indentedOrphan1 === indentedOrphan2 &&
        indentedOrphan1.includes("  pod 'RatataReactNative'") &&
        indentedOrphan1.includes("  pod 'Other'") &&
        g9StandaloneMarkersOk &&
        noIosCfg.ios?.infoPlist?.[IOS_PLIST_REPLAY_ENABLED] === true &&
        partialModsCfg.ios?.infoPlist?.['KeepMe'] === 1 &&
        rewrappedPlist.modResults[IOS_PLIST_CAPTURE_MODE] === 'mobile_wireframe_tiles' &&
        typedNorm.androidMinSdkVersion === expectedMinSdk &&
        typedNorm.captureMode === expectedCapture

      observe('result', {
        allIdempotent,
        baseModRan,
        metaOk,
        proguardOk,
        gradleOk,
        plistOk,
        podfileOk,
        edgesOk,
      })
    } catch (err) {
      observe('crash', err instanceof Error ? err.name : typeof err)
    }
  },
  check: (_h, trace, expected) => {
    const crash = getObs(trace, 'crash')
    if (crash !== undefined) {
      return differs('crash', 'Expo Config Plugin reconciled keys and idempotence invariants', crash, undefined) ?? pass
    }
    return (
      differs('result', 'Expo Config Plugin reconciled keys and idempotence invariants', getObs(trace, 'result'), expected) ??
      pass
    )
  },
  calibrations: [
    {
      name: 'rejects non-idempotent config plugin patch',
      law: 'Expo Config Plugin reconciled keys and idempotence invariants',
      history: { constructed: 'clamped-minsdk-21-and-existing-duplicate-metadata-deduped' },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === 'result'
            ? { ...o, value: { ...(o.value as Record<string, unknown>), allIdempotent: false } }
            : o,
        ),
    },
  ],
})
