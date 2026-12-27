# Ratata React Native & Expo SDK (`@ratata/react-native`)

`@ratata/react-native` is Ratata's zero-ANR, offline-first mobile SDK for **Expo** and **bare React Native** apps (Android + iOS). It has **zero external runtime dependencies beyond `@ratata/core`**, ships dual ESM/CJS builds plus a `"react-native"` entry (`./rn-entry.mjs`) that auto-wires React, React Native, Expo, MMKV, AsyncStorage, and NetInfo, degrades cleanly inside **Expo Go** without crashes or `LINKING_ERROR`, and includes ultra-efficient native Kotlin (Android) and Swift (iOS) Session Replay engines designed specifically to run smoothly on low-end Android devices.

---

## 1. Installation & Quickstart

```bash
pnpm add @ratata/react-native
# Recommended persistent storage (pick one; falls back automatically in priority order):
#   1. react-native-mmkv (fastest, synchronous)
#   2. expo-file-system (atomic .tmp + rename)
#   3. @react-native-async-storage/async-storage
```

### App Entrypoint with `<RatataProvider>`

```tsx
import React, { useEffect } from 'react'
import { Button, Text, TextInput, View } from 'react-native'
import {
  RatataMask,
  RatataProvider,
  RatataUnmask,
  useFeatureFlag,
  useFeatureFlagPayload,
  useRatata,
} from '@ratata/react-native'

export default function App() {
  return (
    <RatataProvider
      apiKey="rat_pk_your_public_project_key"
      config={{
        host: 'https://analytics.example.com',
        flushOnBackground: true,
        pauseReplayOnBackground: true,
        captureApplicationLifecycleEvents: false,
      }}
    >
      <CheckoutScreen />
    </RatataProvider>
  )
}

function CheckoutScreen() {
  const ratata = useRatata()
  const checkoutVariant = useFeatureFlag('mobile_checkout_v2')
  const configPayload = useFeatureFlagPayload('mobile_checkout_v2', { cta: 'Pay Now' })

  useEffect(() => {
    void ratata.startReplay({ captureMode: 'mobile_wireframe' })
  }, [ratata])

  return (
    <View style={{ padding: 16 }}>
      <Text>Checkout ({String(checkoutVariant ?? 'control')})</Text>

      {/* Automatically masked by default (P0/P1 text input protection) */}
      <TextInput placeholder="Promo code" />

      {/* Explicit privacy mask for sensitive visual regions */}
      <RatataMask reason="sensitive_input">
        <Text>Card ending in 4242 — Balance $1,250.00</Text>
      </RatataMask>

      {/* Safe unmask under P2 maskAllText policies (never overrides P0/ancestor mask) */}
      <RatataUnmask>
        <Button
          title={String((configPayload as { cta?: string })?.cta ?? 'Pay Now')}
          onPress={() => ratata.capture('checkout_submitted', { variant: checkoutVariant ?? 'control' })}
        />
      </RatataUnmask>
    </View>
  )
}
```

### Imperative Singleton & Factory Usage

`@ratata/react-native` also exports both the singleton (`ratata` / `ratataReactNative` / default export + top-level functions `init`, `capture`, `screen`, `identify`, `setPersonProperties`, `group`, `register`, `registerOnce`, `unregister`, `reset`, `flush`, `getFeatureFlag`, `getFeatureFlagPayload`, `isFeatureEnabled`, `onFeatureFlags`, `reloadFeatureFlags`, `startReplay`, `stopReplay`, `pauseReplay`, `resumeReplay`, `isReplayActive`, `getReplayStatus`, `recordReplayNavigation`, `setReplayMaskRules`, `setOnline`, `ready`, `shutdown`, `getStorageTier`) and `createRatataReactNativeClient(apiKey, config)`.

---

## 2. Expo Config Plugin (`withRatata`)

Register `@ratata/react-native` (or `@ratata/react-native/plugin`) in `app.json` or `app.config.ts` to automatically configure native Android & iOS builds during `expo prebuild` and EAS Build:

```json
{
  "expo": {
    "plugins": [
      [
        "@ratata/react-native",
        {
          "replayEnabled": true,
          "captureMode": "mobile_wireframe",
          "maskAllTextInputs": true,
          "maskAllText": false,
          "maskAllImages": false,
          "androidMinSdkVersion": 24,
          "iosDeploymentTarget": "15.0",
          "iosPodPath": "../node_modules/@ratata/react-native/ios"
        }
      ]
    ]
  }
}
```

### Config Plugin Options & Exact Defaults

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `replayEnabled` | `boolean` | `true` | Enables native Session Replay module configuration. |
| `captureMode` | `'mobile_wireframe' \| 'mobile_wireframe_tiles'` | `'mobile_wireframe'` | Default capture mode (`mobile_wireframe` uses vector wireframes with zero bitmaps; `mobile_wireframe_tiles` enables opt-in dirty tile thumbnails). |
| `maskAllTextInputs` | `boolean` | `true` | Masks all text inputs (`EditText`, `UITextField`, `UITextView`) on device by default. |
| `maskAllText` | `boolean` | `false` | Optional strict P2 policy masking all text nodes unless wrapped in `<RatataUnmask>`. |
| `maskAllImages` | `boolean` | `false` | Optional strict P2 policy masking all image nodes unless wrapped in `<RatataUnmask>`. |
| `androidMinSdkVersion` | `number` | `24` | Enforces Android `minSdk >= 24` (Android 7.0+). |
| `iosDeploymentTarget` | `string` | `'15.0'` | Deployment target annotation emitted in the `Podfile` block. |
| `iosPodPath` | `string` | `'../node_modules/@ratata/react-native/ios'` | Relative path to `RatataReactNative.podspec` inserted into `Podfile`. |

### Idempotent Native Patches Applied by `withRatata`

Running `expo prebuild` repeatedly is 100% idempotent (guarded by begin/end markers):

1. **`AndroidManifest.xml`**: Upserts 5 `<meta-data>` entries inside `<application>`:
   - `com.ratata.reactnative.REPLAY_ENABLED`
   - `com.ratata.reactnative.CAPTURE_MODE`
   - `com.ratata.reactnative.MASK_ALL_TEXT_INPUTS`
   - `com.ratata.reactnative.MASK_ALL_TEXT`
   - `com.ratata.reactnative.MASK_ALL_IMAGES`
2. **`android/app/build.gradle`**: Inserts a marked block (`// BEGIN RATATA_REPLAY_GRADLE` ... `// END RATATA_REPLAY_GRADLE`) ensuring `minSdk = Math.max(..., 24)`.
3. **`android/app/proguard-rules.pro`**: Inserts a marked block (`# BEGIN RATATA_REPLAY_PROGUARD` ... `# END RATATA_REPLAY_PROGUARD`) keeping `com.ratata.reactnative.**` and `com.ratata.replay.core.**` and suppressing optional Expo bridge warnings (`-dontwarn com.ratata.reactnative.expo.**`).
4. **`ios/<App>/Info.plist`**: Sets 5 keys:
   - `RatataReplayEnabled`
   - `RatataReplayCaptureMode`
   - `RatataReplayMaskAllTextInputs`
   - `RatataReplayMaskAllText`
   - `RatataReplayMaskAllImages`
5. **`ios/Podfile`**: Inserts a marked block (`# BEGIN RATATA_REPLAY_PODFILE` ... `# END RATATA_REPLAY_PODFILE`) adding `pod 'RatataReactNative', :path => '../node_modules/@ratata/react-native/ios'`.

---

## 3. Expo Go Graceful Degradation vs. Development Builds

Inside **Expo Go**, custom native modules are not bundled. `@ratata/react-native` detects Expo Go automatically and degrades gracefully with **zero `LINKING_ERROR` exceptions**:

- All 21 JavaScript analytics, identity, group, super-property, offline storage, lifecycle, navigation, and feature-flag methods run identically to production builds.
- Calling `startReplay()` is a safe no-op and never throws.
- `getReplayStatus()` returns:

```ts
{
  available: false,
  backend: 'none',
  state: 'unavailable',
  active: false,
  reason: 'expo_go_unavailable',
}
```

### Enabling Native Session Replay (EAS / Prebuild Development Build)

To activate native Android & iOS Session Replay:

```bash
# Local prebuild + run on simulator/device:
npx expo prebuild --clean
npx expo run:android
npx expo run:ios

# Or build a custom Expo Development Client with EAS:
eas build --profile development --platform all
```

---

## 4. React Components, Hooks & Navigation Tracking

### `<RatataProvider>`

```ts
export interface RatataProviderProps {
  readonly client?: RatataReactNativeClient
  readonly apiKey?: string
  readonly config?: RatataReactNativeConfig
  readonly reactRuntime?: ReactRuntimeLike
  readonly children?: unknown
}
```

Pass either `apiKey` + `config` (lifecycle-managed client, shut down cleanly on unmount) or an externally owned `client` instance.

### `<RatataMask>` & `<RatataUnmask>`

`<RatataMask>` renders a React Native `<View>` with `collapsable={false}` (preventing Android view-flattening from erasing the privacy boundary) and `nativeID="__ratata_mask__:<reason>"` (preserving any user `nativeID` suffix as `__ratata_mask__:<reason>:<userNativeId>`). It makes **zero mutations to `accessibilityLabel` or `testID`**, so screen readers and E2E selectors are completely unaffected.

All 11 canonical `KNOWN_MASK_REASONS`:

| Mask Reason | Meaning |
| --- | --- |
| `unspecified` | Unclassified mask marker |
| `password_input` | Password / secure entry input (P0, un-overridable) |
| `sensitive_input` | Credit card, SSN, OTP, email, phone, or other sensitive input (P0) |
| `text_input_default` | Default text input masking (`maskAllTextInputs: true`) |
| `explicit_mask` | Developer-applied `<RatataMask>` (default when `reason` omitted) |
| `flag_secure` | Android `WindowManager.LayoutParams.FLAG_SECURE` protected window |
| `web_view_or_media` | `WebView`, `WKWebView`, video, camera, or surface views |
| `all_text_policy` | Strict P2 `maskAllText: true` policy |
| `all_images_policy` | Strict P2 `maskAllImages: true` policy |
| `pii_scrubber` | Client-side $O(N)$ regex-free PII scrubber match |
| `fail_closed_error` | Fail-closed redaction triggered on unexpected view/geometry anomaly |

`<RatataUnmask>` emits `collapsable={false}` and `nativeID="__ratata_unmask__:explicit"`. It overrides only P2 policies (`maskAllText`, `maskAllImages`) and **never** overrides P0 protections (`password_input`, `sensitive_input`, `flag_secure`) or an ancestor `<RatataMask>`.

### Hooks (`useRatata`, `useFeatureFlag`, `useFeatureFlagPayload`, `useNavigationTracker`)

```ts
useRatata(options?: ReactHookRuntimeOptions): RatataReactNativeClient
useFeatureFlag(flagKey: string, options?: UseFeatureFlagOptions): FlagValue | undefined
useFeatureFlagPayload(flagKey: string, defaultValue?: JsonValue, options?: UseFeatureFlagPayloadOptions): JsonValue | undefined
useNavigationTracker(options?: UseNavigationTrackerOptions): NavigationTracker
```

#### Navigation Tracking with React Navigation (`navigationRef`)

```tsx
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native'
import { useNavigationTracker } from '@ratata/react-native'

export function RootNavigator() {
  const navigationRef = useNavigationContainerRef()

  // Automatically calls client.screen(routeName) AND client.recordReplayNavigation(...)
  useNavigationTracker({
    navigationRef,
    includeParams: false,
  })

  return <NavigationContainer ref={navigationRef}>{/* screens */}</NavigationContainer>
}
```

#### Navigation Tracking with Expo Router (`usePathname`)

```tsx
import { Stack, usePathname } from 'expo-router'
import { useNavigationTracker } from '@ratata/react-native'

export default function RootLayout() {
  const pathname = usePathname()

  useNavigationTracker({
    pathname,
    transformRoute: (route) => route.replace(/\/\d+/g, '/:id'),
  })

  return <Stack />
}
```

---

## 5. Offline Storage Chain, AppState Lifecycle & Network Reachability

### 4-Tier Storage Chain (`storageDebounceMs: 100`)

When `persistence !== 'memory'`, `@ratata/react-native` probes storage adapters in strict priority order and debounces writes (`DEFAULT_STORAGE_DEBOUNCE_MS = 100 ms`) to eliminate disk churn on low-end eMMC flash:

1. **`mmkv`** (`react-native-mmkv`): Synchronous, C++-backed key-value storage.
2. **`expo-file-system`**: Crash-safe atomic writes (`.tmp` write followed by `moveAsync` atomic rename).
3. **`async-storage`** (`@react-native-async-storage/async-storage`): Standard React Native async persistence.
4. **`memory`**: Always-available in-memory fallback (guarantees zero crashes if all storage backends fail).

Inspect the active tier via `client.getStorageTier()`.

### `AppState` & Connectivity Defaults

| Config Option | Default | Behavior |
| --- | --- | --- |
| `flushOnBackground` | `true` | Immediately flushes analytics queue and spooled replay chunks when `AppState` transitions to `'background'`. |
| `pauseReplayOnBackground` | `true` | Pauses native capture while backgrounded and resumes cleanly on `'active'`. |
| `captureApplicationLifecycleEvents` | `false` | Opt-in automatic `'Application Installed'`, `'Application Updated'`, `'Application Opened'`, and `'Application Backgrounded'` events. |
| `maxQueueEvents` / `maxQueueBytes` | `1_000` / `2_097_152` (`2 MiB`) | Bounded persistent analytics queue with oldest-first eviction. |
| `netInfo` / `expoNetwork` | Auto-discovered | Subscribes to `@react-native-community/netinfo` or `expo-network` reachability; pauses network flushes while offline and resumes automatically upon reconnection. |

---

## 6. Low-End Android Zero-ANR Architecture

The native Android replay engine (`packages/sdk-react-native/android/`, **`minSdk 24`**, Android 7.0+) is engineered specifically for budget MediaTek/Unisoc phones with 2–3 GB RAM and flaky 3G networks:

- **Zero fragile hardware APIs**: **Zero** `MediaCodec` video encoding, **zero** `PixelCopy`, **zero** `MediaProjection`, **zero** `AccessibilityService`, and **zero** Base64-in-JSON image blobs.
- **Hard Main-Thread & Memory Budgets**:
  - **Walk budget**: **`4 ms`** hard deadline per frame, checked every **16 views** — aborts walk cleanly if exceeded so UI frame rendering is never delayed.
  - **Node & depth caps**: **`512` nodes** per frame (**`256` nodes** automatically when `ActivityManager.isLowRamDevice()` or memory trim is active), max tree depth **`32`**.
  - **Adaptive throttling**: **`250 ms`** capture interval normally, automatically throttling to **`1,000 ms`** under thermal/memory/CPU pressure.
  - **Delta wireframe compression**: Full keyframe emitted every **`20` frames** or when **`>= 50%`** of nodes churn; all intermediate frames emit compact binary deltas encoded in RTRP v1 (default `'deflate_raw'`, also supporting `'zstd'` and `'gzip'`).
  - **Bounded crash-safe disk spool**: **`4 MiB`** (`4,194,304 B`) `AtomicDiskSpool` on internal cache storage with oldest-chunk eviction.
  - **Circuit breaker**: Trips after **`5` consecutive errors**, cleanly disabling capture without impacting the host app.
- **Privacy Before Heap Read**:
  - **`FLAG_SECURE` abort**: Windows with `WindowManager.LayoutParams.FLAG_SECURE` emit a zero-node / zero-tile redacted placeholder immediately.
  - **P0 input masking before text allocation**: Password and sensitive `EditText` fields (`TYPE_TEXT_VARIATION_PASSWORD`, `TYPE_NUMBER_VARIATION_PASSWORD`, `TYPE_TEXT_VARIATION_EMAIL_ADDRESS`, credit card / OTP autofill hints, etc.) are classified **before** calling `getText()`, so secrets are never copied onto the JVM heap.
  - **Linear $O(N)$ `PiiScrubber`**: Deterministic, zero-ReDoS single-pass scanner redacting emails, credit-card Luhn candidates, phone numbers, and SSNs from unmasked text.
- **Opt-In Dirty Tiles (`mobile_wireframe_tiles`)**:
  - Uses a **single reusable `<= 256×256` `Bitmap`** (never allocates per-frame full-screen bitmaps), paints solid `0xFF1F2937` redaction rectangles with **`1 px` safety padding** over every masked bounding box **before** lossless PNG encoding (`TileFormat.PNG`), and uploads raw binary RTRP v1 frames directly via `java.net.HttpURLConnection` (`Content-Type: application/vnd.ratata.rtrp+bin`).

---

## 7. iOS Native Engine (CocoaPods & SwiftPM)

The native iOS replay engine (`packages/sdk-react-native/ios/`) mirrors every Android privacy and efficiency guarantee using strictly public UIKit/CoreGraphics/SwiftUI APIs:

- **CocoaPods (`packages/sdk-react-native/ios/RatataReactNative.podspec`)**:
  - `s.platforms = { :ios => '13.4' }`, `s.swift_version = '5.9'`.
  - Supports **New Architecture TurboModules** (`RatataReplayModule.mm`), **Legacy NativeModules**, and **Expo Modules Core** (`RatataExpoModule.swift`, auto-enabled when `use_expo_modules!` is present).
- **Swift Package Manager (`packages/sdk-react-native/ios/Package.swift`)**:
  - Supports `.iOS(.v13)` and exposes 4 modular libraries:
    1. `RatataReplayCore` — RTRP v1 binary encoder, delta differ, `AtomicDiskSpool` (with `URLResourceValues.isExcludedFromBackup = true` so replay caches never bloat iCloud backups), `CircuitBreaker`, `PrivacyMaskingEngine`, `RtrpHttpUploader`.
    2. `RatataReplayUIKit` — `CFRunLoopObserver` (`.beforeWaiting`) main-thread extractor enforcing the `4 ms` walk budget (checked every 16 views), `isSecureTextEntry` + **30 `UITextContentType` P0 mappings** (password, oneTimeCode, creditCardNumber, emailAddress, telephoneNumber, fullStreetAddress, etc.), and `CoreGraphicsTileCapturer`.
    3. `RatataReplaySwiftUI` — Native SwiftUI view modifiers `.ratataMask(reason:)` and `.ratataUnmask()`.
    4. `RatataReactNativeBridge` — TurboModule / Legacy / Expo bridge and `<RatataMask>` view manager.

### SwiftUI Usage Example

```swift
import SwiftUI
import RatataReplaySwiftUI

struct BillingSummaryView: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Billing Summary")
                .ratataUnmask()

            Text("Card •••• 4242")
                .ratataMask(reason: .sensitiveInput)
        }
    }
}
```
