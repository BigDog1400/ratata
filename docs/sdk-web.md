# Ratata Web SDK (`@ratata/web`)

`@ratata/web` is Ratata's zero-bloat, offline-first browser SDK for product analytics, feature flags, A/B experiments, and lazy-loaded DOM Session Replay. It builds on `@ratata/core`, ships strictly as tree-shakeable ESM (`"type": "module"`, `"sideEffects": false`), keeps the core bundle under **12 KiB gzipped**, and loads the Session Replay engine (`@rrweb/record`, `fflate`, `@ratata/replay-protocol`) **only** when `startReplay()` is invoked.

---

## 1. Package Exports & Verified Bundle Sizes

`packages/sdk-web/package.json` defines two ESM subpath exports:

| Export | Built Entry | Purpose |
| --- | --- | --- |
| `@ratata/web` (`"."`) | `./dist/index.js` | Analytics, identity, groups, feature flags, offline queue, keepalive/beacon unload transport, lazy replay loader |
| `@ratata/web/replay` (`"./replay"`) | `./dist/replay/index.js` | Optional DOM Session Replay engine (`rrweb` + RTRP v1 binary encoder + privacy sanitizer) |

### Verified Bundle Size Matrix (`vite 8.4.4`, `gzip-9`)

Core budget target: **`< 12,288 B` (`< 12 KiB` gzipped)** with **0 eager replay imports**:

| Bundle Shape | Gzipped (`gzip-9`) | Notes |
| --- | ---: | --- |
| Public `"."` entry (`dist/index.js`) | **`12,004 B`** | 0 eager imports, 1 lazy dynamic import (`./replay/index.js`) |
| Minimal singleton consumer (`ratataWeb.init` + `capture`) | **`11,882 B`** | Strictly under `12,288 B` budget |
| Factory consumer (`createRatataWebClient`) | **`11,963 B`** | Strictly under `12,288 B` budget |
| Full 15-method browser application | **`12,149 B`** | Exercises all 15 SDK methods, flags, groups, replay trigger |
| Unused import tree-shake check | **`44 B`** | `"sideEffects": false` eliminates unused code completely |
| Lazy `@ratata/web/replay` async chunk | **`41,722 B`** | Loaded on demand ONLY on `startReplay()` (`0 B` initial cost) |

You can re-verify these exact bundle numbers at any time from the monorepo root:

```bash
pnpm --filter @ratata/web build && pnpm --filter @ratata/web check:bundle-size
```

---

## 2. Installation & Quickstart

Install the versioned tarball directly from [GitHub Releases](https://github.com/BigDog1400/ratata/releases/tag/web-v0.1.1). The SDK is distributed as one ESM package, without a registry publication.

```bash
npm install --save-exact https://github.com/BigDog1400/ratata/releases/download/web-v0.1.1/ratata-web-0.1.1.tgz
# or
pnpm add https://github.com/BigDog1400/ratata/releases/download/web-v0.1.1/ratata-web-0.1.1.tgz
```

Commit your lockfile to pin the downloaded bytes. The archive includes the JavaScript and declarations for `@ratata/core` and `@ratata/replay-protocol`. npm resolves the public dependencies (`@rrweb/record`, `@rrweb/types`, `fflate` and `fzstd`) from the registry. Importing `@ratata/web` leaves the recorder unloaded until `startReplay()`. Import `@ratata/web/replay` directly only when you want to load the engine yourself.

```ts
import {
  createRatataWebClient,
  type RatataWebClient,
  type FlagValue,
  type IngestBatch,
  type FlagsEvaluateResponse,
} from '@ratata/web'

const client: RatataWebClient = createRatataWebClient()
```

Use TypeScript's `Bundler` or `NodeNext` resolution. If TypeScript reports conflicting `FontFace` declarations from `@types/css-font-loading-module` (a transitive dependency of `rrweb`), set `compilerOptions.types` to the ambient types your app uses, e.g. `["vite/client"]` for Vite or `[]` for a plain browser project. This keeps the DOM declarations from TypeScript and still checks imported SDK types.

### Releasing a new web SDK version

1. Update `version` in `packages/sdk-web/package.json`, `SDK_VERSION` in `src/context.ts` and `WEB_REPLAY_SDK_VER` in `src/replay/chunker.ts` (keep its `web-` prefix). Update the install URLs above.
2. From the repository root with Node 24 and the pinned pnpm version, run the following commands.

```bash
pnpm --filter '@ratata/web...' install --frozen-lockfile --ignore-scripts
pnpm --filter @ratata/web pack:release
pnpm --filter @ratata/web test:release
```

3. Commit and push the changes, then push a new tag matching `web-v<version>` on that commit. The [release workflow](../.github/workflows/release-web.yml) checks the tag, packages the SDK, runs the tests and installs the tarball in a temporary npm project before creating the GitHub Release. Each version gets a new tag and a single `ratata-web-<version>.tgz` asset. Leave previous tags and assets intact.
4. Verify the published asset from the same checkout with `node packages/sdk-web/scripts/test-release.mjs <public-tarball-url>`. The check uses a fresh npm cache, verifies both TypeScript resolution modes, captures an offline event, checks lazy loading and encodes a replay chunk. It prints the SHA-512 integrity from npm's lockfile.

### Singleton Pattern (Default Export & Named `ratataWeb`)

> **Important:** `@ratata/web` exports the pre-constructed singleton `ratataWeb` (both default export and named export) alongside `RatataWebClient` and `createRatataWebClient`. It does **not** export bare top-level functions such as `init()` or `capture()`. Always call methods on `ratataWeb` or a client instance created via `createRatataWebClient()`.

```ts
import ratataWeb from '@ratata/web'
// Named equivalent:
// import { ratataWeb, createRatataWebClient, RatataWebClient } from '@ratata/web'

ratataWeb.init('rat_pk_your_public_project_key', {
  host: 'https://analytics.example.com',
  capturePageview: true,
  capturePageleave: true,
})

// Wait for IndexedDB/localStorage hydration if reading persisted state immediately
await ratataWeb.ready()

// Track product events
ratataWeb.capture('checkout_started', {
  plan: 'pro',
  amount_usd: 49,
})

// Identify signed-in users (merges anonymous session seamlessly)
ratataWeb.identify('user_42', {
  email: 'alex@acme.dev',
  role: 'founder',
})

// Associate B2B organization/account groups (up to 5 group types)
ratataWeb.group('company', 'acme_inc', {
  tier: 'growth',
  seats: 12,
})

// Evaluate feature flags / A/B experiments
ratataWeb.onFeatureFlags((enabledFlags, variants) => {
  if (ratataWeb.isFeatureEnabled('new_onboarding')) {
    console.log('Variant:', variants['new_onboarding'])
  }
})

// Lazily load and start Session Replay (~41.7 KiB gzipped chunk loaded on demand)
await ratataWeb.startReplay()
```

### Multi-Instance / Factory Pattern

For micro-frontends, isolated tests, or multiple Ratata projects on one page, construct explicit instances:

```ts
import { createRatataWebClient, RatataWebClient } from '@ratata/web'

const analytics = createRatataWebClient('rat_pk_project_a', {
  host: 'https://analytics.example.com',
  storagePrefix: 'ratata_app_a',
})

// Or construct lazily and call .init(...) later:
const secondary = new RatataWebClient()
secondary.init('rat_pk_project_b', {
  host: 'https://analytics.example.com',
  persistence: 'memory',
})
```

---

## 3. Complete Public API Reference

### Core 15 Methods

| Method | Signature | Return Type | Description |
| --- | --- | --- | --- |
| `init` | `init(apiKey: string, config?: RatataWebConfig)` | `this` | Initializes the client with a `rat_pk_*` key, starts storage hydration, attaches browser lifecycle listeners, preloads flags, and optionally captures `$pageview`. |
| `capture` | `capture(event: string, properties?: PropertyMap, options?: CaptureOptions)` | `IngestEvent \| undefined` | Enqueues a product event with UUIDv7, monotonic `seq`, session/window IDs, browser context, super properties, and active groups. Strips reserved caller keys (`$lib`, `$session_id`, etc.) to prevent spoofing. |
| `screen` | `screen(name: string, properties?: PropertyMap, options?: CaptureOptions)` | `IngestEvent \| undefined` | Captures a `$screen` event with `$screen_name: name`. |
| `identify` | `identify(distinctId: string, setProperties?: PropertyMap, setOnceProperties?: PropertyMap)` | `void` | Links the current anonymous distinct ID to `distinctId`, emits `$identify` (with `$anon_distinct_id`), updates person properties (`$set` / `$set_once`), updates replay context, and reloads feature flags. Calling `identify()` with a different user without calling `reset()` emits `reidentify_without_reset` via `onError`, clears `$anon_distinct_id` and cached person properties (preventing cross-user merge), and then switches `distinctId` to the new user, emits `$identify` (without `$anon_distinct_id`), updates replay context, and reloads feature flags. |
| `setPersonProperties` | `setPersonProperties(setProperties?: PropertyMap, setOnceProperties?: PropertyMap)` | `void` | Updates person properties (`$set` / `$set_once`) via a `$set` event and reloads flags if properties changed. |
| `group` | `group(groupType: string, groupKey: string, groupProperties?: PropertyMap)` | `void` | Associates the user with a B2B group (`groupType` -> `groupKey`, max 5 distinct group types per project), always emits `$groupidentify` with `{ $group_type, $group_key }` (attaching `$group_set` when `groupProperties` are provided), and reloads feature flags. |
| `register` | `register(properties: PropertyMap)` | `void` | Registers persistent super properties merged into all future `capture()` calls (overwriting existing keys). |
| `reset` | `reset(options?: boolean \| WebResetOptions)` | `Promise<void>` | Flushes pending replay chunks for the previous identity epoch, rotates anonymous identity/session, clears groups/super properties/flag cache, and optionally rotates `$device_id` (`resetDeviceId: true`) or stops replay (`stopReplay: true`). Passing boolean `true` is shorthand for `{ resetDeviceId: true }`. |
| `flush` | `flush(options?: FlushOptions)` | `Promise<void>` | Immediately flushes queued analytics batches AND any active replay chunks. `{ ignoreBackoff: true }` bypasses exponential backoff timers (still respects `online === false`). |
| `getFeatureFlag` | `getFeatureFlag(flagKey: string, options?: FeatureFlagOptions)` | `FlagValue \| undefined` | Returns `boolean \| string \| undefined` for `flagKey`. By default emits a deduplicated `$feature_flag_called` exposure event once per `(flagKey, value, identityEpoch)` unless `{ sendEvent: false }` or `sendFeatureFlagEvents: false`. |
| `getFeatureFlagPayload` | `getFeatureFlagPayload(flagKey: string, defaultValue?: JsonValue)` | `JsonValue \| undefined` | Returns the parsed JSON payload associated with `flagKey`, or `defaultValue` if absent. |
| `isFeatureEnabled` | `isFeatureEnabled(flagKey: string, options?: FeatureFlagOptions)` | `boolean \| undefined` | Convenience wrapper returning `true` when `getFeatureFlag()` is `true` or a non-empty variant string, `false` when explicitly `false`, and `undefined` if flags have not loaded. |
| `onFeatureFlags` | `onFeatureFlags(callback: FeatureFlagsCallback)` | `() => void` | Subscribes to flag updates (`(flags, variants, { errorsLoading, requestId }) => void`). Invokes immediately if flags are already loaded. Returns an unsubscribe function. |
| `startReplay` | `startReplay(options?: WebReplayStartOptions)` | `Promise<void>` | Dynamically imports `./replay/index.js` (or custom `config.replayLoader`), initializes `rrweb` with safe-by-default privacy masking, and streams RTRP v1 chunks to `/api/v1/replay/ingest`. No-op in SSR/non-browser environments (`state: 'unavailable'`). |
| `stopReplay` | `stopReplay()` | `Promise<void>` | Flushes final replay chunk (`is_final = true`), tears down DOM observers, and transitions replay state to `'stopped'`. |

### Additional Lifecycle, Flags & Storage Methods

| Method | Signature | Return Type | Description |
| --- | --- | --- | --- |
| `registerOnce` | `registerOnce(properties: PropertyMap, defaultValue?: JsonValue)` | `void` | Registers super properties only for keys not already set, or whose existing value equals `defaultValue` when `defaultValue` is provided. |
| `unregister` | `unregister(key: string)` | `void` | Removes a previously registered super property key. |
| `reloadFeatureFlags` | `reloadFeatureFlags(options?: ReloadFeatureFlagsOptions)` | `Promise<FlagsEvaluateResponse \| undefined>` | Forces a live `POST /api/v1/flags/evaluate` request (supports `{ onlyEvaluateFlags: string[] }`). |
| `isReplayActive` | `isReplayActive()` | `boolean` | Returns `true` while Session Replay is actively recording. |
| `getReplayStatus` | `getReplayStatus()` | `ReplayStatus` | Returns `{ state, active, reason?, sessionId?, windowId? }` (`idle`, `starting`, `active`, `paused`, `stopped`, `unavailable`, `error`). |
| `setOnline` | `setOnline(online: boolean)` | `void` | Manually toggles online/offline mode for both analytics and active replay transport. |
| `ready` | `ready()` | `Promise<void>` | Resolves once initial asynchronous storage hydration (`IndexedDB` / `localStorage`) completes. |
| `shutdown` | `shutdown(options?: { readonly flush?: boolean })` | `Promise<void>` | Detaches browser listeners, stops replay, optionally flushes remaining queued events when `{ flush: true }` is passed (opt-in — calling `await ratataWeb.shutdown()` with no options does **not** flush queued events), and closes IndexedDB handles cleanly. |
| `getStorageTier` | `getStorageTier()` | `StorageTier` | Returns the active persistence tier: `'indexeddb' \| 'localstorage' \| 'memory'`. |
| `flushOnUnload` | `flushOnUnload(options: UnloadFlushOptions)` | `void` | While online, synchronously drains queued events (and final replay chunks when `{ isFinal: true }`) via `navigator.sendBeacon` or keepalive `fetch`. Automatically wired to `pagehide` and `visibilitychange`. |

---

## 4. Configuration Reference (`RatataWebConfig` & `RatataConfig`)

`RatataWebConfig` extends `RatataConfig` with browser-specific options:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `host` | `string` | `'http://localhost:8080'` | Base URL of your Ratata server (trailing slash normalized). |
| `flushAt` | `number` | `20` | Trigger an automatic batch flush when queued events reach this count. |
| `flushIntervalMs` | `number` | `10_000` | Periodic flush timer interval in milliseconds (`0` disables timer). |
| `maxBatchSize` | `number` | `100` | Maximum events per `POST /api/v1/batch` request. |
| `maxBatchBytes` | `number` | `1_048_576` (`1 MiB`) | Maximum serialized UTF-8 byte size per analytics batch. |
| `maxQueueEvents` | `number` | `1_000` | Maximum persisted offline queue entries (oldest evicted first when full). |
| `maxQueueBytes` | `number` | `2_097_152` (`2 MiB`) | Maximum persisted offline queue UTF-8 bytes. |
| `sessionIdleTimeoutMs` | `number` | `1_800_000` (`30 min`) | Rotates `$session_id` after 30 minutes of inactivity. |
| `sessionMaxDurationMs` | `number` | `86_400_000` (`24 h`) | Hard maximum session duration before rotating `$session_id`. |
| `retryBaseDelayMs` | `number` | `1_000` | Initial exponential backoff delay on transient `5xx` / network errors. |
| `retryMaxDelayMs` | `number` | `60_000` | Maximum backoff delay between retries. |
| `maxRetryAfterMs` | `number` | `300_000` (`5 min`) | Upper clamp for server `Retry-After` headers on `429` / `503`. |
| `retryMaxAttempts` | `number` | `10` | Consecutive retry attempts before pausing until next `flush({ ignoreBackoff: true })` or online transition. |
| `retryJitterRatio` | `number` | `0.25` | Randomized backoff jitter ratio (`±25%`). |
| `requestTimeoutMs` | `number` | `10_000` | Per-request `AbortController` timeout in milliseconds. |
| `flagReloadDebounceMs` | `number` | `0` | Optional debounce window for repeated flag reloads. |
| `preloadFeatureFlags` | `boolean` | `true` | Automatically evaluate flags on `init()` and after `identify()` / `group()` / `reset()`. |
| `sendFeatureFlagEvents` | `boolean` | `true` | Emit deduplicated `$feature_flag_called` exposure events on flag reads. |
| `persistence` | `'storage' \| 'memory'` | `'storage'` | Use persistent browser storage chain or purely in-memory storage. |
| `storagePrefix` | `string` | `'ratata'` | Namespace prefix for storage keys (`<prefix>:<apiKey>:state` and `<prefix>:<apiKey>:queue:<uuid>`). |
| `capturePageview` | `boolean` | `true` | Automatically capture `$pageview` on `init()` in browser environments. |
| `capturePageleave` | `boolean` | `true` | Automatically capture `$pageleave` on `pagehide` / final unload. |
| `keepalive` | `boolean` | `true` | Use `fetch(..., { keepalive: true })` for `/api/v1/batch` within the shared keepalive byte budget. |
| `idbOpenTimeoutMs` | `number` | `2_000` | Maximum time to wait for `indexedDB.open()` before demoting cleanly to `localStorage`. |
| `replayLoader` | `WebReplayLoader` | `() => import('./replay/index.js')` | Custom async loader for `@ratata/web/replay` (useful for custom bundlers or testing). |
| `bootstrap` | `BootstrapConfig` | `undefined` | Pre-seed `distinctId`, `isIdentified`, `featureFlags`, and `featureFlagPayloads` (SSR hydration without flicker). |
| `defaultProperties` | `PropertyMap` | `undefined` | Static properties merged into every captured event. |
| `online` | `boolean` | `navigator.onLine !== false` | Initial network connectivity state. |
| `onError` | `(error: RatataSdkError) => void` | `undefined` | Non-throwing error observer callback (`storage_error`, `replay_error`, `flag_fetch_failed`, etc.). |

---

## 5. Offline Storage Chain & Unload Transport

### 3-Tier Resilient Storage Chain (`IndexedDB` -> `localStorage` -> `memory`)

On initialization (when `persistence !== 'memory'`), `@ratata/web` automatically negotiates the best available storage backend with zero crashes in private browsing, sandboxed iframes, or quota-exhausted origins:

1. **`indexeddb`** (preferred): Opens a namespaced IndexedDB store with a `2,000 ms` open timeout (`idbOpenTimeoutMs`). Handles up to `2 MiB` / `1,000` offline events cleanly across tabs and reloads.
2. **`localstorage`** (automatic fallback): Used if IndexedDB is missing, blocked by a `SecurityError`, exceeds `idbOpenTimeoutMs`, or hits `QuotaExceededError`.
3. **`memory`** (guaranteed fallback): Used if both IndexedDB and `localStorage` are unavailable (e.g., strict third-party iframe or SSR).

Check the active tier anytime with `ratataWeb.getStorageTier()`.

Starting with `0.1.1`, the built-in browser stores keep each analytics event under its own UUID. Opening the SDK upgrades the `0.1.0` queue in place and preserves those UUIDs. Reconnecting also reloads pending events from closed tabs. When Web Locks are available, tabs take turns draining the shared queue. Otherwise two tabs may submit the same UUID, which [Ratata deduplicates per project](./protocol.md).

While offline, `pagehide` and `visibilitychange` leave analytics and replay buffers untouched even when `sendBeacon` would accept the data. Pending analytics survive a reload in IndexedDB or localStorage. Replay frames stay in memory and can be sent if the page stays open until connectivity returns. Closing or reloading the page discards unsent replay frames.

### Keepalive Byte Budget & `sendBeacon` Unload Priority

Browsers enforce a shared **64 KiB (`65,536 B`)** limit across all in-flight `fetch(..., { keepalive: true })` and `navigator.sendBeacon()` requests per origin. `@ratata/web` protects against silent browser rejections:

- **Shared Keepalive Budget (`52,428 B`)**: `globalKeepaliveBudget` caps concurrent keepalive `fetch` reservations at **80% of 64 KiB (`52,428 B`)**, falling back automatically to standard non-keepalive `fetch` when full.
- **Zero-Preflight Unload Beacons**: While online, `flushOnUnload()` handles `pagehide` and `visibilitychange` (`hidden`) and serializes queued analytics batches as `text/plain` to `POST /api/v1/batch?api_key=<rat_pk_...>` (a CORS-simple request that avoids `OPTIONS` preflight during page teardown).
- **Strict Analytics-Before-Replay Priority**: `flushOnUnload()` always reserves remaining beacon bytes for queued analytics events **first**, and only uses leftover byte budget for final Session Replay chunks (`isFinal: true`).

---

## 6. Lazy Session Replay & Privacy Masking

Calling `await ratataWeb.startReplay(options)` lazily imports `@ratata/web/replay` (`~41.7 KiB` gzipped), starts `rrweb` DOM mutation recording, packages events into **RTRP v1** binary frames (`capture_mode = web_rrweb_ndjson`), compresses with native `CompressionStream('gzip')` (falling back synchronously to `fflate` for unload beacons and older browsers), and uploads directly to `POST /api/v1/replay/ingest`.

### Performance & Bandwidth Defaults

| Parameter | Default | Description |
| --- | --- | --- |
| `flushIntervalMs` | `10_000` (`10 s`) | Maximum time before flushing buffered `rrweb` events as an RTRP chunk. |
| `maxChunkUncompressedBytes` | `262_144` (`256 KiB`) | Splits chunk before exceeding 256 KiB uncompressed NDJSON. |
| `maxEventsPerChunk` | `200` | Maximum `rrweb` events packed per RTRP chunk. |
| `checkoutEveryNms` | `300_000` (`5 min`) | Periodic full-DOM snapshot checkpoint for reliable seeking. |
| `checkoutEveryNth` | `500` | Full-DOM snapshot every 500 incremental events. |
| `slimDOMOptions` | `'all'` | Strips comments, hidden metadata, script bodies, and redundant DOM attributes. |
| `recordCanvas` | `false` | Disabled by default to keep CPU and bandwidth tiny. |
| `inlineImages` | `false` | Never base64-inlines images into DOM snapshots. |
| `collectFonts` | `false` | Never embeds webfont binaries into replay payloads. |

### Safe-by-Default Privacy Masking (On-Device Before Compression)

All masking runs **synchronously on the browser before serialization or gzip compression** — sensitive plaintext never leaves the device:

- **Blocked elements (omitted completely from DOM tree & mutations):**
  - Default `blockSelector`: `.ratata-block, [data-ratata-block], [data-sensitive]`
- **Masked text elements (replaced with constant-length `'***'`):**
  - Default `maskTextSelector`: `.ratata-mask, [data-ratata-mask], .ratata-block, [data-ratata-block], [data-sensitive]`
  - Web text masking is controlled via `maskTextSelector` / `.ratata-mask` / `[data-ratata-mask]` (pass `maskTextSelector: '*'` to mask all DOM text).
- **All inputs masked by default (`maskAllInputs: true`):**
  - Masks `text`, `email`, `tel`, `number`, `search`, `url`, `date`, `datetime-local`, `month`, `week`, `time`, `color`, `range`, `textarea`, `select`, and `password` inputs to constant-length `'***'` (zero length side-channel).
- **Un-overridable P0 secrets:**
  - `<input type="password">` and `<input type="hidden">` are **always** replaced with `'***'` even if `maskAllInputs: false` or `maskInputOptions: { password: false }` is passed.
  - **Sticky password type-toggle protection**: A live `MutationObserver` (including open `ShadowRoot` trees) tracks any element that was ever `type="password"`; toggling "Show Password" to `type="text"` remains permanently masked as `'***'`.

```html
<!-- Completely omitted from session replay DOM snapshots -->
<div class="ratata-block">Credit Card Entry Form</div>
<section data-ratata-block>Internal API Tokens</section>
<span data-sensitive>SSN: 123-45-6789</span>

<!-- Layout preserved, all text content replaced with '***' -->
<p class="ratata-mask">jane.doe@example.com</p>
<div data-ratata-mask>Account Balance: $14,250.00</div>
```

```ts
await ratataWeb.startReplay({
  maskAllInputs: true,
  blockSelector: '.ratata-block, [data-ratata-block], [data-sensitive], .billing-card',
  // Web text masking is controlled via maskTextSelector / .ratata-mask / [data-ratata-mask]
  // (use maskTextSelector: '*' to mask all DOM text):
  maskTextSelector: '.ratata-mask, [data-ratata-mask], .customer-email',
  flushIntervalMs: 10_000,
  maxEventsPerChunk: 200,
})
```
