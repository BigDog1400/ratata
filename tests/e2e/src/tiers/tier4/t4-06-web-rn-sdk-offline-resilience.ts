import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertMatch,
  assertStatus,
} from '../../harness/assertions.js';
import type { WorkspacePackageKey } from '../../harness/sdk-bridge.js';
import {
  asRecord,
  bootstrapProject,
  extractArray,
  extractEventsPage,
  extractGroupsPage,
  extractOptionalBoolean,
  extractOptionalString,
  extractPersonsPage,
  extractString,
  pollUntil,
  waitForPerson,
} from '../helpers.js';
import type { E2ETestCase, TestContext } from '../types.js';

interface RatataSdkInstance {
  init(apiKey: string, config?: Readonly<Record<string, unknown>>): unknown;
  capture(event: string, properties?: Readonly<Record<string, unknown>>, options?: unknown): unknown;
  screen(name: string, properties?: Readonly<Record<string, unknown>>, options?: unknown): unknown;
  identify(
    distinctId: string,
    setProps?: Readonly<Record<string, unknown>>,
    setOnceProps?: Readonly<Record<string, unknown>>,
  ): unknown;
  setPersonProperties(
    setProps?: Readonly<Record<string, unknown>>,
    setOnceProps?: Readonly<Record<string, unknown>>,
  ): unknown;
  group(
    groupType: string,
    groupKey: string,
    groupProperties?: Readonly<Record<string, unknown>>,
  ): unknown;
  register(properties: Readonly<Record<string, unknown>>): unknown;
  reset(options?: unknown): unknown;
  flush(): Promise<void>;
  getFeatureFlag(key: string, options?: unknown): unknown;
  getFeatureFlagPayload(key: string, defaultValue?: unknown): unknown;
  isFeatureEnabled(key: string, options?: unknown): unknown;
  onFeatureFlags(callback: (flags: Record<string, unknown>) => void): () => void;
  reloadFeatureFlags?(): Promise<unknown> | void;
  startReplay(options?: unknown): unknown;
  stopReplay(): unknown;
  isReplayActive?(): boolean;
  getReplayStatus?(): unknown;
  shutdown?(): Promise<void> | void;
}

type SdkConstructor = new (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;
type SdkFactory = (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;

function instantiateSdkWithoutAutoCleanup(
  ctx: TestContext,
  pkgKey: WorkspacePackageKey,
  mod: Record<string, unknown>,
  apiKey: string,
  extraConfig: Readonly<Record<string, unknown>> = {},
): RatataSdkInstance {
  const fullConfig: Record<string, unknown> = {
    host: ctx.server.baseUrl,
    apiHost: ctx.server.baseUrl,
    api_host: ctx.server.baseUrl,
    flushAt: 50,
    flushIntervalMs: 60_000,
    retryDelayMs: 10,
    ...extraConfig,
  };

  let rawClient: unknown;
  const ctorNames = [
    'RatataWeb',
    'RatataReactNative',
    'RatataClient',
    'RatataCore',
    'Ratata',
  ] as const;
  for (const name of ctorNames) {
    const candidate = mod[name];
    if (typeof candidate === 'function') {
      try {
        rawClient = new (candidate as SdkConstructor)();
        break;
      } catch {
        rawClient = new (candidate as SdkConstructor)(apiKey, fullConfig);
        break;
      }
    }
  }
  if (rawClient === undefined) {
    for (const factoryName of ['createRatataClient', 'createClient'] as const) {
      const candidate = mod[factoryName];
      if (typeof candidate === 'function') {
        rawClient = (candidate as SdkFactory)(apiKey, fullConfig);
        break;
      }
    }
  }
  if (rawClient === undefined) {
    const singleton = mod['ratata'] ?? mod['default'];
    if (singleton !== null && typeof singleton === 'object') {
      rawClient = singleton;
    } else if (typeof singleton === 'function') {
      rawClient = new (singleton as SdkConstructor)();
    }
  }
  if (rawClient === undefined) {
    throw new E2EAssertionError(
      'SDK_INSTANTIATION_FAILED',
      `Could not instantiate "${pkgKey}" from exports: [${Object.keys(mod).join(', ')}]`,
    );
  }

  ctx.sdkBridge.assertSdkPublicContract(pkgKey, rawClient);
  const client = rawClient as RatataSdkInstance;
  client.init(apiKey, fullConfig);
  return client;
}

function renderRatataMaskComponent(
  mod: Record<string, unknown>,
  props: Readonly<Record<string, unknown>>,
): unknown {
  const maskExport = mod['RatataMask'];
  assertDefined(maskExport, '@ratata/react-native must export RatataMask component');
  if (typeof maskExport === 'function') {
    return (maskExport as (p: Readonly<Record<string, unknown>>) => unknown)(props);
  }
  if (maskExport !== null && typeof maskExport === 'object' && 'render' in maskExport) {
    const renderFn = (maskExport as { render?: unknown }).render;
    if (typeof renderFn === 'function') {
      return (renderFn as (p: Readonly<Record<string, unknown>>, ref: null) => unknown)(
        props,
        null,
      );
    }
  }
  throw new E2EAssertionError(
    'RATATA_MASK_NOT_CALLABLE',
    'RatataMask export is neither a function component nor a React.forwardRef object',
  );
}

async function fetchEventsViaHostFetch(
  hostFetchFn: typeof fetch,
  baseUrl: string,
  projectId: string,
  secretKey: string,
  signal: AbortSignal,
  limit = 50,
): Promise<readonly { readonly event: string }[]> {
  const url = `${baseUrl.replace(/\/$/, '')}/api/admin/projects/${encodeURIComponent(projectId)}/events?limit=${limit}`;
  const res = await hostFetchFn(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      Accept: 'application/json',
    },
    signal,
  });
  assertEqual(res.status, 200, `T4-06 hostFetch GET /api/admin/projects/${projectId}/events`);
  const body: unknown = await res.json();
  const rawItems = extractArray(
    body,
    ['events', 'items', 'results', 'data'],
    'T4-06 hostFetch listEvents',
  );
  return rawItems.map((entry, idx) => {
    const rec = asRecord(entry, `T4-06 hostFetch listEvents[${idx}]`);
    const event = extractString(
      rec,
      ['event', 'event_name'],
      `T4-06 hostFetch listEvents[${idx}].event`,
    );
    return { event };
  });
}

export const t406WebRnSdkOfflineResilienceTest: E2ETestCase = {
  id: 'T4-06',
  name: 'Real @ratata/web & @ratata/react-native (Expo Go) SDKs under offline outages, 503s, quota fallback & auth boundaries',
  description:
    'Exercises compiled @ratata/web (localStorage QuotaExceededError fallback, offline queue, 503 retries, live flags, sendBeacon unload) and @ratata/react-native (Expo Go zero-crash degradation, <RatataMask> props, offline disk queue, 503 retries) against live ratata-server with strict rat_pk_* vs cookie separation.',
  tier: 4,
  featureArea: 'FA-08',
  featureAreas: ['FA-08', 'FA-01', 'FA-02', 'FA-03', 'FA-05', 'FA-12'],
  projectFeatures: [2, 6, 7, 9, 11, 13, 14, 21],
  requirements: { requiresServer: true, requiresSdkBuild: true },
  timeoutMs: 60_000,
  tags: [
    'tier4',
    'sdk',
    'sdk-web',
    'sdk-react-native',
    'expo-go',
    'offline',
    'retry',
    'quota',
    'sendBeacon',
    'ratata-mask',
    'auth',
  ],
  async run(ctx) {
    const proj = await bootstrapProject(ctx, 't4-06-sdks-resilience');

    // 1. Setup Flags for Web & React Native SDKs
    const webFlagKey = 'web_pro_flag';
    const webFlagPayload = { ui: 'pro_workspace' };
    const rnFlagKey = 'rn_expo_flag';
    const rnFlagPayload = { banner: 'expo_ready' };

    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: webFlagKey,
          name: 'Web Pro Flag',
          active: true,
          filters: {
            groups: [
              {
                properties: [{ key: 'plan', operator: 'exact', value: 'pro', type: 'person' }],
                rollout_percentage: 100,
              },
            ],
            multivariate: null,
            payloads: { true: webFlagPayload },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-06 create web_pro_flag',
    );

    assertStatus(
      await ctx.http.createFlag(
        proj.projectId,
        {
          key: rnFlagKey,
          name: 'RN Expo Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: rnFlagPayload },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      ),
      [200, 201],
      'T4-06 create rn_expo_flag',
    );

    // =========================================================================
    // Phase A: Compiled @ratata/web inside BrowserEnvMock (isolated before Phase B)
    // =========================================================================
    const webMod = await ctx.sdkBridge.loadWorkspacePackage('sdk-web');
    const browserEnv = ctx.sdkBridge.createBrowserEnvMock({
      url: 'https://app.ratata.test/workspace',
      referrer: 'https://google.com/',
      localStorageQuotaBytes: 0,
      beaconQuotaBytes: 65_536,
      forwardBeaconsToLiveServer: true,
    });

    let webClient: RatataSdkInstance | undefined;
    let webCleaned = false;
    const cleanupWeb = async (): Promise<void> => {
      if (webCleaned) return;
      webCleaned = true;
      try {
        if (webClient !== undefined) {
          await Promise.resolve(webClient.stopReplay());
          if (typeof webClient.shutdown === 'function') {
            await Promise.resolve(webClient.shutdown());
          }
        }
      } finally {
        await browserEnv.drainBeacons();
        browserEnv.restore();
      }
    };
    const hostFetch = globalThis.fetch.bind(globalThis);
    browserEnv.install();
    ctx.addCleanup(() => cleanupWeb());

    // Sanity check: localStorage throws QuotaExceededError at quota=0
    let quotaThrew = false;
    try {
      browserEnv.localStorage.setItem('quota_probe', '1');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'QuotaExceededError') {
        quotaThrew = true;
      }
    }
    assertEqual(quotaThrew, true, 'BrowserEnvMock localStorage quota=0 must throw QuotaExceededError');

    const activeWebClient = instantiateSdkWithoutAutoCleanup(
      ctx,
      'sdk-web',
      webMod,
      proj.publicKey,
    );
    webClient = activeWebClient;

    // Offline outage buffering
    const offlineWindowStartIdx = browserEnv.fetchCalls.length;
    browserEnv.setOnline(false);
    activeWebClient.register({ sdk_surface: 'web' });
    activeWebClient.identify('web_resilient_user', { plan: 'pro' });
    activeWebClient.group('company', 'acme_web', { seats: 30 });
    activeWebClient.capture('web_offline_1', { idx: 1 });
    activeWebClient.capture('web_offline_2', { idx: 2 });
    activeWebClient.capture('web_offline_3', { idx: 3 });
    await activeWebClient.flush().catch(() => undefined);

    assert(
      !browserEnv.fetchCalls
        .slice(offlineWindowStartIdx)
        .some(
          (c) =>
            c.url.includes('/api/v1/') &&
            c.status !== null &&
            c.status >= 200 &&
            c.status < 300,
        ),
      'Zero 2xx /api/v1/ entries in browserEnv.fetchCalls while browser is offline',
    );

    const offlineCheckEvents = await fetchEventsViaHostFetch(
      hostFetch,
      ctx.server.baseUrl,
      proj.projectId,
      proj.secretKey,
      ctx.signal,
      50,
    );
    assert(
      !offlineCheckEvents.some((e) => e.event.startsWith('web_offline_')),
      'No web_offline_* events should reach server while browser is offline',
    );

    // Register transient 503 burst BEFORE restoring connectivity so synchronous 'online'
    // auto-flush listeners in @ratata/web encounter the injected 503s deterministically.
    const webReconnectStartIdx = browserEnv.fetchCalls.length;
    browserEnv.injectFetchFailure({
      count: 2,
      status: 503,
      retryAfterSec: 0,
      urlIncludes: '/api/v1/',
    });
    browserEnv.setOnline(true);

    await pollUntil(
      async () => {
        if (!browserEnv.fetchCalls.slice(webReconnectStartIdx).some((c) => c.status === 503)) {
          await activeWebClient.flush().catch(() => undefined);
        }
        return browserEnv.fetchCalls.slice(webReconnectStartIdx);
      },
      (calls) => calls.some((c) => c.status === 503),
      {
        signal: ctx.signal,
        description: 'BrowserEnvMock injected transient 503 during reconnect flush',
        timeoutMs: 5_000,
        intervalMs: 25,
      },
    );
    assert(
      browserEnv.fetchCalls.some((c) => c.status === 503),
      'BrowserEnvMock must have injected transient 503 during flush',
    );

    // Drive post-503 recovery flushing via pollUntil until a 2xx /api/v1/ ingest succeeds
    // and server persistence confirms all 3 queued offline events arrived.
    const expectedWebOfflineEvents = ['web_offline_1', 'web_offline_2', 'web_offline_3'] as const;
    await pollUntil(
      async () => {
        await activeWebClient.flush().catch(() => undefined);
        const has2xxIngest = browserEnv.fetchCalls
          .slice(webReconnectStartIdx)
          .some(
            (c) =>
              c.url.includes('/api/v1/') &&
              c.status !== null &&
              c.status >= 200 &&
              c.status < 300,
          );
        if (!has2xxIngest) {
          return false;
        }
        const persisted = await fetchEventsViaHostFetch(
          hostFetch,
          ctx.server.baseUrl,
          proj.projectId,
          proj.secretKey,
          ctx.signal,
          100,
        );
        return expectedWebOfflineEvents.every((name) =>
          persisted.some((ev) => ev.event === name),
        );
      },
      (recovered) => recovered,
      {
        signal: ctx.signal,
        description: '@ratata/web post-503 recovery flush and server persistence of web_offline_*',
        timeoutMs: 10_000,
        intervalMs: 50,
      },
    );

    await waitForPerson(
      ctx,
      proj,
      'web_resilient_user',
      (p) => p.is_identified && p.properties['plan'] === 'pro',
      { timeoutMs: 8_000 },
    );

    if (typeof webClient.reloadFeatureFlags === 'function') {
      await Promise.resolve(webClient.reloadFeatureFlags());
    }
    await pollUntil(
      async () => {
        if (
          webClient?.isFeatureEnabled(webFlagKey) !== true &&
          typeof webClient?.reloadFeatureFlags === 'function'
        ) {
          await Promise.resolve(webClient.reloadFeatureFlags());
        }
        return {
          enabled: webClient?.isFeatureEnabled(webFlagKey),
          payload: webClient?.getFeatureFlagPayload(webFlagKey),
        };
      },
      (s) => s.enabled === true,
      {
        signal: ctx.signal,
        description: '@ratata/web web_pro_flag reload after identify',
        timeoutMs: 8_000,
        intervalMs: 150,
      },
    );
    assertEqual(webClient.isFeatureEnabled(webFlagKey), true, '@ratata/web web_pro_flag enabled');
    assertEqual(
      webClient.getFeatureFlagPayload(webFlagKey),
      webFlagPayload,
      '@ratata/web web_pro_flag payload',
    );

    // Unload sendBeacon / keepalive live forwarding
    webClient.capture('web_unload_final', { exit: 'pagehide' });
    browserEnv.triggerUnload();
    await browserEnv.drainBeacons();

    const acceptedBeacon2xx = browserEnv.beaconCalls.some(
      (b) =>
        b.accepted &&
        b.contentType.toLowerCase().startsWith('text/plain') &&
        b.forwardedStatus !== null &&
        b.forwardedStatus >= 200 &&
        b.forwardedStatus < 300,
    );
    const keepaliveFetch2xx = browserEnv.fetchCalls.some(
      (f) => f.keepalive && f.status !== null && f.status >= 200 && f.status < 300,
    );
    assert(
      acceptedBeacon2xx || keepaliveFetch2xx,
      'Unload must flush via CORS-simple text/plain sendBeacon (2xx) or keepalive fetch (2xx)',
    );

    // Cleanly shut down Web SDK & restore BrowserEnvMock BEFORE Phase B!
    await cleanupWeb();

    // =========================================================================
    // Phase B: Compiled @ratata/react-native inside ReactNativeEnvMock (Expo Go)
    // =========================================================================
    const rnMod = await ctx.sdkBridge.loadWorkspacePackage('sdk-react-native');
    const rnEnv = ctx.sdkBridge.createReactNativeEnvMock({
      nativeModuleAvailable: false,
      initialConnected: false,
    });

    let rnClient: RatataSdkInstance | undefined;
    let rnCleaned = false;
    const cleanupRn = async (): Promise<void> => {
      if (rnCleaned) return;
      rnCleaned = true;
      try {
        if (rnClient !== undefined) {
          await Promise.resolve(rnClient.stopReplay());
          if (typeof rnClient.shutdown === 'function') {
            await Promise.resolve(rnClient.shutdown());
          }
        }
      } finally {
        rnEnv.restore();
      }
    };
    rnEnv.install();
    ctx.addCleanup(() => cleanupRn());

    rnClient = instantiateSdkWithoutAutoCleanup(ctx, 'sdk-react-native', rnMod, proj.publicKey, {
      storage: rnEnv.storage,
      storageAdapter: rnEnv.storage,
      appState: rnEnv.appState,
      netInfo: rnEnv.netInfo,
      nativeModules: rnEnv.nativeModules,
      turboModuleRegistry: rnEnv.turboModuleRegistry,
    });

    // Expo Go graceful degradation (zero crashes, available=false)
    assert(
      typeof rnClient.getReplayStatus === 'function',
      '@ratata/react-native must expose getReplayStatus()',
    );
    const replayStatus = asRecord(rnClient.getReplayStatus(), 'T4-06 RN getReplayStatus');
    assertEqual(
      extractOptionalBoolean(replayStatus, ['available']),
      false,
      'Expo Go without native module must report available=false',
    );
    const reasonStr = extractOptionalString(replayStatus, ['reason', 'status', 'mode']) ?? '';
    assertMatch(
      reasonStr,
      /expo_go|native_module|unavailable|unsupported/i,
      'Expo Go replay status reason',
    );

    // Zero-throw startReplay / stopReplay in Expo Go
    await Promise.resolve(rnClient.startReplay());
    assert(
      rnClient.isReplayActive?.() !== true,
      'Expo Go startReplay() must not falsely mark replay active',
    );
    await Promise.resolve(rnClient.stopReplay());

    // <RatataMask> Fabric-safe props validation
    const renderedMask = renderRatataMaskComponent(rnMod, {
      reason: 'password',
      accessibilityLabel: 'Bank PIN',
      children: null,
    });
    const maskCheck = ctx.sdkBridge.inspectRatataMaskProps(renderedMask);
    assertEqual(
      maskCheck.isValid,
      true,
      `<RatataMask> must satisfy Fabric-safe privacy props: ${maskCheck.reasons.join('; ')}`,
    );

    // Offline disk persistence -> Reconnect -> 503 retry -> Background flush -> Flag reload
    rnClient.identify('rn_expo_resilient_user', { platform: 'expo_go' });
    rnClient.capture('rn_offline_order', { sku: 'pro_annual' });
    rnClient.screen('CheckoutScreen', { step: 3 });

    await pollUntil(
      async () => rnEnv.storage.writeCount,
      (w) => w >= 1,
      {
        signal: ctx.signal,
        description: '@ratata/react-native offline queue persisted to storage adapter',
        timeoutMs: 4_000,
        intervalMs: 50,
      },
    );

    // Register transient 503 BEFORE restoring connectivity so synchronous NetInfo reconnect
    // listeners in @ratata/react-native encounter the injected 503 deterministically.
    const activeRnClient = rnClient;
    const rnReconnectStartIdx = rnEnv.fetchCalls.length;
    rnEnv.injectFetchFailure({ count: 1, status: 503, retryAfterSec: 0 });
    rnEnv.setConnected(true);

    await pollUntil(
      async () => {
        if (!rnEnv.fetchCalls.slice(rnReconnectStartIdx).some((c) => c.status === 503)) {
          await activeRnClient.flush().catch(() => undefined);
        }
        return rnEnv.fetchCalls.slice(rnReconnectStartIdx);
      },
      (calls) => calls.some((c) => c.status === 503),
      {
        signal: ctx.signal,
        description: 'ReactNativeEnvMock injected transient 503 during reconnect flush',
        timeoutMs: 5_000,
        intervalMs: 25,
      },
    );
    assert(
      rnEnv.fetchCalls.some((c) => c.status === 503),
      'ReactNativeEnvMock must have injected transient 503 and @ratata/react-native survived it',
    );

    // Drive post-503 recovery flushing via pollUntil until a 2xx /api/v1/ ingest succeeds
    // and server persistence confirms the queued RN offline events arrived.
    await pollUntil(
      async () => {
        await activeRnClient.flush().catch(() => undefined);
        const has2xxIngest = rnEnv.fetchCalls
          .slice(rnReconnectStartIdx)
          .some(
            (c) =>
              c.url.includes('/api/v1/') &&
              c.status !== null &&
              c.status >= 200 &&
              c.status < 300,
          );
        if (!has2xxIngest) {
          return false;
        }
        const persisted = await fetchEventsViaHostFetch(
          hostFetch,
          ctx.server.baseUrl,
          proj.projectId,
          proj.secretKey,
          ctx.signal,
          200,
        );
        return (
          persisted.some((ev) => ev.event === 'rn_offline_order') &&
          persisted.some((ev) => ev.event === '$screen')
        );
      },
      (recovered) => recovered,
      {
        signal: ctx.signal,
        description: '@ratata/react-native post-503 recovery flush and server persistence',
        timeoutMs: 10_000,
        intervalMs: 50,
      },
    );
    rnEnv.setAppState('background');

    if (typeof rnClient.reloadFeatureFlags === 'function') {
      await Promise.resolve(rnClient.reloadFeatureFlags());
    }
    await pollUntil(
      async () => {
        if (
          rnClient?.isFeatureEnabled(rnFlagKey) !== true &&
          typeof rnClient?.reloadFeatureFlags === 'function'
        ) {
          await Promise.resolve(rnClient.reloadFeatureFlags());
        }
        return {
          enabled: rnClient?.isFeatureEnabled(rnFlagKey),
          payload: rnClient?.getFeatureFlagPayload(rnFlagKey),
        };
      },
      (s) => s.enabled === true,
      {
        signal: ctx.signal,
        description: '@ratata/react-native rn_expo_flag reload',
        timeoutMs: 8_000,
        intervalMs: 150,
      },
    );
    assertEqual(rnClient.isFeatureEnabled(rnFlagKey), true, 'RN rn_expo_flag enabled');
    assertEqual(
      rnClient.getFeatureFlagPayload(rnFlagKey),
      rnFlagPayload,
      'RN rn_expo_flag payload',
    );

    await cleanupRn();

    // =========================================================================
    // Phase C: Public vs Admin Auth Separation & Unified Read-Back via Session Cookie
    // =========================================================================
    const publicKeyAuthHeaders: readonly Readonly<Record<string, string>>[] = [
      { Authorization: `Bearer ${proj.publicKey}` },
      { 'X-Ratata-Api-Key': proj.publicKey },
    ];
    for (const authHeader of publicKeyAuthHeaders) {
      assertStatus(
        await ctx.http.request('GET', `/api/admin/projects/${proj.projectId}/events`, {
          headers: authHeader,
        }),
        [401, 403],
        'rat_pk_* blocked on /events',
      );
      assertStatus(
        await ctx.http.request('GET', `/api/admin/projects/${proj.projectId}/persons`, {
          headers: authHeader,
        }),
        [401, 403],
        'rat_pk_* blocked on /persons',
      );
      assertStatus(
        await ctx.http.request('POST', `/api/admin/projects/${proj.projectId}/sql/query`, {
          headers: authHeader,
          body: { sql: 'SELECT 1' },
        }),
        [401, 403],
        'rat_pk_* blocked on /sql/query',
      );
      assertStatus(
        await ctx.http.request('POST', `/api/admin/projects/${proj.projectId}/flags`, {
          headers: authHeader,
          body: { key: 'pk_bad', name: 'bad', active: true, filters: { groups: [] } },
        }),
        [401, 403],
        'rat_pk_* blocked on POST /flags',
      );
    }

    // Unified read-back strictly via Admin HttpOnly Session Cookie (ZERO rat_sk_* header)
    const expectedWebRnEvents = [
      'web_offline_1',
      'web_offline_2',
      'web_offline_3',
      'web_unload_final',
      'rn_offline_order',
    ] as const;

    const allEvents = await pollUntil(
      async () => {
        const res = await ctx.http.listEvents(proj.projectId, proj.cookieAuth, { limit: 200 });
        return extractEventsPage(res, 'T4-06 cookie listEvents').items;
      },
      (items) =>
        expectedWebRnEvents.every((name) => items.some((e) => e.event === name)) &&
        items.some(
          (e) => e.event === '$screen' && e.properties['$screen_name'] === 'CheckoutScreen',
        ),
      {
        signal: ctx.signal,
        description: 'all 6 Web + RN events persisted and readable via admin session cookie',
        timeoutMs: 10_000,
        intervalMs: 150,
      },
    );

    const uniqueUuids = new Set(allEvents.map((e) => e.uuid));
    assertEqual(
      uniqueUuids.size,
      allEvents.length,
      'Zero duplicate event UUIDs after offline/503 retries',
    );

    const personsPage = extractPersonsPage(
      await ctx.http.listPersons(proj.projectId, proj.cookieAuth, { limit: 100 }),
      'T4-06 cookie listPersons',
    );
    assert(
      personsPage.items.some((p) => p.distinct_ids.includes('web_resilient_user')),
      'web_resilient_user persisted',
    );
    assert(
      personsPage.items.some((p) => p.distinct_ids.includes('rn_expo_resilient_user')),
      'rn_expo_resilient_user persisted',
    );

    const groupsPage = extractGroupsPage(
      await ctx.http.listGroups(proj.projectId, proj.cookieAuth, { limit: 50 }),
      'T4-06 cookie listGroups',
    );
    assert(
      groupsPage.items.some((g) => g.group_type === 'company' && g.group_key === 'acme_web'),
      'company:acme_web persisted',
    );
  },
};
