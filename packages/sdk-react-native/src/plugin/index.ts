import type {
  AndroidManifestApplicationLike,
  AndroidManifestLike,
  AndroidManifestMetaDataItem,
  ExpoConfigLike,
  ExpoModFunction,
  ModResultsContainer,
  NormalizedRatataPluginOptions,
  RatataPluginOptions,
} from '../types.js'

export type {
  AndroidManifestLike,
  ExpoConfigLike,
  NormalizedRatataPluginOptions,
  RatataPluginOptions,
} from '../types.js'

export const ANDROID_META_REPLAY_ENABLED = 'com.ratata.reactnative.REPLAY_ENABLED'
export const ANDROID_META_CAPTURE_MODE = 'com.ratata.reactnative.CAPTURE_MODE'
export const ANDROID_META_MASK_ALL_TEXT_INPUTS = 'com.ratata.reactnative.MASK_ALL_TEXT_INPUTS'
export const ANDROID_META_MASK_ALL_TEXT = 'com.ratata.reactnative.MASK_ALL_TEXT'
export const ANDROID_META_MASK_ALL_IMAGES = 'com.ratata.reactnative.MASK_ALL_IMAGES'

export const IOS_PLIST_REPLAY_ENABLED = 'RatataReplayEnabled'
export const IOS_PLIST_CAPTURE_MODE = 'RatataReplayCaptureMode'
export const IOS_PLIST_MASK_ALL_TEXT_INPUTS = 'RatataReplayMaskAllTextInputs'
export const IOS_PLIST_MASK_ALL_TEXT = 'RatataReplayMaskAllText'
export const IOS_PLIST_MASK_ALL_IMAGES = 'RatataReplayMaskAllImages'

export const PROGUARD_BEGIN_MARKER = '# BEGIN RATATA_REPLAY_PROGUARD'
export const PROGUARD_END_MARKER = '# END RATATA_REPLAY_PROGUARD'
export const GRADLE_BEGIN_MARKER = '// BEGIN RATATA_REPLAY_GRADLE'
export const GRADLE_END_MARKER = '// END RATATA_REPLAY_GRADLE'
export const PODFILE_BEGIN_MARKER = '# BEGIN RATATA_REPLAY_PODFILE'
export const PODFILE_END_MARKER = '# END RATATA_REPLAY_PODFILE'

const MIN_ANDROID_SDK = 24
const DEFAULT_IOS_DEPLOYMENT_TARGET = '15.0'
const DEFAULT_IOS_POD_PATH = '../node_modules/@ratata/react-native/ios'

export function normalizeRatataPluginOptions(
  options?: RatataPluginOptions,
): NormalizedRatataPluginOptions {
  const captureMode =
    options?.captureMode === 'mobile_wireframe_tiles'
      ? 'mobile_wireframe_tiles'
      : 'mobile_wireframe'
  const rawMinSdk = options?.androidMinSdkVersion
  const androidMinSdkVersion =
    typeof rawMinSdk === 'number' && Number.isFinite(rawMinSdk)
      ? Math.max(MIN_ANDROID_SDK, Math.floor(rawMinSdk))
      : MIN_ANDROID_SDK
  const iosDeploymentTarget = options?.iosDeploymentTarget?.trim() || DEFAULT_IOS_DEPLOYMENT_TARGET
  const iosPodPath = options?.iosPodPath?.trim() || DEFAULT_IOS_POD_PATH
  return {
    replayEnabled: options?.replayEnabled ?? true,
    captureMode,
    maskAllTextInputs: options?.maskAllTextInputs ?? true,
    maskAllText: options?.maskAllText ?? false,
    maskAllImages: options?.maskAllImages ?? false,
    androidMinSdkVersion,
    iosDeploymentTarget,
    iosPodPath,
  }
}

const TARGET_DO_RE = /^([ \t]*)target\s+['"][^'"]+['"]\s+do\b[^\n]*$/m
const USE_EXPO_MODULES_RE = /^[ \t]*use_expo_modules![^\n]*$/m

function indentLines(lines: ReadonlyArray<string>, indent: string): string {
  return lines.map((line) => `${indent}${line}`).join('\n')
}

function replaceExistingMarkedBlock(
  contents: string,
  beginMarker: string,
  endMarker: string,
  lines: ReadonlyArray<string>,
): string | null {
  const rawLines = contents.split('\n')
  const beginIdx = rawLines.findIndex((line) => line.trim() === beginMarker)
  if (beginIdx === -1) return null
  const beginLine = rawLines[beginIdx]!
  const indent = beginLine.slice(0, beginLine.indexOf(beginMarker))
  let endIdx = beginIdx
  for (let i = beginIdx + 1; i < rawLines.length; i++) {
    if (rawLines[i]!.trim() === endMarker) {
      endIdx = i
      break
    }
  }
  return [
    ...rawLines.slice(0, beginIdx),
    indentLines(lines, indent),
    ...rawLines.slice(endIdx + 1),
  ].join('\n')
}

function appendMarkedBlock(contents: string, lines: ReadonlyArray<string>): string {
  const fullBlock = lines.join('\n')
  const trimmedEnd = contents.replace(/\s+$/, '')
  return trimmedEnd ? `${trimmedEnd}\n\n${fullBlock}\n` : `${fullBlock}\n`
}

function replaceOrAppendMarkedBlock(
  contents: string,
  beginMarker: string,
  endMarker: string,
  bodyLines: ReadonlyArray<string>,
): string {
  const lines = [beginMarker, ...bodyLines, endMarker]
  return (
    replaceExistingMarkedBlock(contents, beginMarker, endMarker, lines) ??
    appendMarkedBlock(contents, lines)
  )
}

export function applyAndroidManifestPatch(
  manifest: AndroidManifestLike,
  options?: RatataPluginOptions,
): AndroidManifestLike {
  const opts = normalizeRatataPluginOptions(options)
  const desired: ReadonlyArray<readonly [string, string]> = [
    [ANDROID_META_REPLAY_ENABLED, String(opts.replayEnabled)],
    [ANDROID_META_CAPTURE_MODE, opts.captureMode],
    [ANDROID_META_MASK_ALL_TEXT_INPUTS, String(opts.maskAllTextInputs)],
    [ANDROID_META_MASK_ALL_TEXT, String(opts.maskAllText)],
    [ANDROID_META_MASK_ALL_IMAGES, String(opts.maskAllImages)],
  ]
  const desiredMap = new Map<string, string>(desired)
  const existingApps = manifest.manifest?.application ?? []
  const firstApp: AndroidManifestApplicationLike = existingApps[0] ?? {}
  const existingMeta = firstApp['meta-data'] ?? []

  const seen = new Set<string>()
  const nextMeta: AndroidManifestMetaDataItem[] = []
  for (const item of existingMeta) {
    const name = item?.$?.['android:name']
    if (name !== undefined && desiredMap.has(name)) {
      if (!seen.has(name)) {
        seen.add(name)
        nextMeta.push({
          $: {
            'android:name': name,
            'android:value': desiredMap.get(name)!,
          },
        })
      }
    } else {
      nextMeta.push(item)
    }
  }

  for (const [name, value] of desired) {
    if (!seen.has(name)) {
      nextMeta.push({
        $: {
          'android:name': name,
          'android:value': value,
        },
      })
    }
  }

  const nextFirstApp: AndroidManifestApplicationLike = {
    ...firstApp,
    'meta-data': nextMeta,
  }
  const nextApps = [nextFirstApp, ...existingApps.slice(1)]

  return {
    ...manifest,
    manifest: {
      ...manifest.manifest,
      application: nextApps,
    },
  }
}

export function applyAndroidProguardRules(
  contents: string,
  _options?: RatataPluginOptions,
): string {
  const bodyLines = [
    '-keep class com.ratata.reactnative.** { *; }',
    '-keep class com.ratata.replay.core.** { *; }',
    '-dontwarn com.ratata.reactnative.expo.**',
  ]
  return replaceOrAppendMarkedBlock(contents, PROGUARD_BEGIN_MARKER, PROGUARD_END_MARKER, bodyLines)
}

export function applyAndroidGradlePatch(
  contents: string,
  options?: RatataPluginOptions,
): string {
  const opts = normalizeRatataPluginOptions(options)
  const bodyLines = [
    'android {',
    '    defaultConfig {',
    `        minSdk = Math.max((minSdk ?: ${opts.androidMinSdkVersion}) as int, ${opts.androidMinSdkVersion})`,
    '    }',
    '}',
  ]
  return replaceOrAppendMarkedBlock(contents, GRADLE_BEGIN_MARKER, GRADLE_END_MARKER, bodyLines)
}

export function applyIosInfoPlistPatch(
  infoPlist: Readonly<Record<string, unknown>>,
  options?: RatataPluginOptions,
): Record<string, unknown> {
  const opts = normalizeRatataPluginOptions(options)
  return {
    ...infoPlist,
    [IOS_PLIST_REPLAY_ENABLED]: opts.replayEnabled,
    [IOS_PLIST_CAPTURE_MODE]: opts.captureMode,
    [IOS_PLIST_MASK_ALL_TEXT_INPUTS]: opts.maskAllTextInputs,
    [IOS_PLIST_MASK_ALL_TEXT]: opts.maskAllText,
    [IOS_PLIST_MASK_ALL_IMAGES]: opts.maskAllImages,
  }
}

export function applyIosPodfilePatch(contents: string, options?: RatataPluginOptions): string {
  const opts = normalizeRatataPluginOptions(options)
  const lines = [
    PODFILE_BEGIN_MARKER,
    `# Requires iOS ${opts.iosDeploymentTarget}+`,
    `pod 'RatataReactNative', :path => '${opts.iosPodPath}'`,
    PODFILE_END_MARKER,
  ]
  const replaced = replaceExistingMarkedBlock(
    contents,
    PODFILE_BEGIN_MARKER,
    PODFILE_END_MARKER,
    lines,
  )
  if (replaced !== null) return replaced

  const targetMatch = TARGET_DO_RE.exec(contents)
  if (targetMatch) {
    const targetIndent = targetMatch[1]!
    const afterTargetIdx = targetMatch.index + targetMatch[0].length
    const remainder = contents.slice(afterTargetIdx)
    const endOfTargetMatch = new RegExp(`^${targetIndent}end\\b`, 'm').exec(remainder)
    const targetBody = endOfTargetMatch ? remainder.slice(0, endOfTargetMatch.index) : remainder
    const expoMatch = USE_EXPO_MODULES_RE.exec(targetBody)
    const insertPos = expoMatch
      ? afterTargetIdx + expoMatch.index + expoMatch[0].length
      : afterTargetIdx
    return `${contents.slice(0, insertPos)}\n${indentLines(lines, `${targetIndent}  `)}${contents.slice(insertPos)}`
  }

  return appendMarkedBlock(contents, lines)
}

function wrapMod<T>(
  existing: ExpoModFunction<T> | undefined,
  transform: (results: T) => T,
): ExpoModFunction<T> {
  return async (modConfig: ModResultsContainer<T>): Promise<ModResultsContainer<T>> => {
    const resolved = existing ? await Promise.resolve(existing(modConfig)) : modConfig
    return {
      ...resolved,
      modResults: transform(resolved.modResults),
    }
  }
}

export function withRatata(
  config: ExpoConfigLike,
  options?: RatataPluginOptions,
): ExpoConfigLike {
  const opts = normalizeRatataPluginOptions(options)
  const nextIosInfoPlist = applyIosInfoPlistPatch(config.ios?.infoPlist ?? {}, opts)

  const existingMods = config.mods
  const nextAndroidMods = {
    ...existingMods?.android,
    manifest: wrapMod(existingMods?.android?.manifest, (manifest) =>
      applyAndroidManifestPatch(manifest, opts),
    ),
    appBuildGradle: wrapMod(existingMods?.android?.appBuildGradle, (gradle) => ({
      ...gradle,
      contents: applyAndroidGradlePatch(gradle.contents, opts),
    })),
    proguardRules: wrapMod(existingMods?.android?.proguardRules, (proguard) => ({
      ...proguard,
      contents: applyAndroidProguardRules(proguard.contents, opts),
    })),
  }

  const nextIosMods = {
    ...existingMods?.ios,
    infoPlist: wrapMod(existingMods?.ios?.infoPlist, (plist) =>
      applyIosInfoPlistPatch(plist, opts),
    ),
    podfile: wrapMod(existingMods?.ios?.podfile, (podfile) => ({
      ...podfile,
      contents: applyIosPodfilePatch(podfile.contents, opts),
    })),
  }

  return {
    ...config,
    ios: {
      ...config.ios,
      infoPlist: nextIosInfoPlist,
    },
    mods: {
      ...existingMods,
      android: nextAndroidMods,
      ios: nextIosMods,
    },
  }
}

export default withRatata
