import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertMatch,
  assertNotEqual,
  assertStatus,
} from '../../harness/assertions.js';
import type { WorkspacePackageKey } from '../../harness/sdk-bridge.js';
import {
  asRecord,
  bootstrapProject,
  extractEventsPage,
  pollUntil,
  waitForGroup,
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
  registerOnce?(properties: Readonly<Record<string, unknown>>): unknown;
  unregister?(key: string): unknown;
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
  getDistinctId?(): string;
  shutdown?(): Promise<void> | void;
}

type SdkConstructor = new (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;
type SdkFactory = (apiKey?: string, config?: Readonly<Record<string, unknown>>) => unknown;

function instantiateSdkClient(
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
    flushAt: 20,
    flushIntervalMs: 60_000,
    ...extraConfig,
  };

  let rawClient: unknown;

  const ctorNames = [
    'RatataClient',
    'RatataCore',
    'RatataWeb',
    'RatataReactNative',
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
      `Could not instantiate SDK client from "${pkgKey}" exports: [${Object.keys(mod).join(', ')}]`,
    );
  }

  ctx.sdkBridge.assertSdkPublicContract(pkgKey, rawClient);
  const client = rawClient as RatataSdkInstance;
  client.init(apiKey, fullConfig);

  ctx.addCleanup(async () => {
    await Promise.resolve(client.stopReplay());
    if (typeof client.shutdown === 'function') {
      await Promise.resolve(client.shutdown());
    }
  });

  return client;
}

export const fa08SdksTests: readonly E2ETestCase[] = [
  {
    id: 'T1-FA08-01',
    name: '@ratata/core 15-method public contract & live init/capture/screen/register/registerOnce/unregister/flush round-trip',
    description:
      'Loads compiled @ratata/core via sdkBridge, validates all 15 public methods plus registerOnce/unregister, sends events with super-properties to live ratata-server, and verifies persistence.',
    tier: 1,
    featureArea: 'FA-08',
    projectFeatures: [2, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-core', 'contract', 'capture'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa08-01');
      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey);

      assert(typeof client.registerOnce === 'function', '@ratata/core must expose registerOnce()');
      assert(typeof client.unregister === 'function', '@ratata/core must expose unregister()');

      client.register({ app_env: 'staging', tier: 'pro' });
      client.registerOnce({ first_channel: 'organic', tier: 'free_must_not_overwrite' });
      client.capture('sdk_core_signup', { step: 1 });
      client.unregister('tier');
      client.screen('OnboardingScreen', { slide: 2 });
      await client.flush();

      const persistedEvents = await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 50 });
          return extractEventsPage(res, 'T1-FA08-01 listEvents').items;
        },
        (items) =>
          items.some((e) => e.event === 'sdk_core_signup') &&
          items.some((e) => e.event === '$screen'),
        {
          signal: ctx.signal,
          description: 'sdk_core_signup and $screen events to persist on live server',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      const signupEv = persistedEvents.find((e) => e.event === 'sdk_core_signup');
      const screenEv = persistedEvents.find((e) => e.event === '$screen');
      assertDefined(signupEv, 'sdk_core_signup event');
      assertDefined(screenEv, '$screen event');

      assertEqual(signupEv.properties['step'], 1, 'capture custom prop step');
      assertEqual(signupEv.properties['app_env'], 'staging', 'registered super-prop app_env');
      assertEqual(signupEv.properties['tier'], 'pro', 'registerOnce must not overwrite existing tier');
      assertEqual(
        signupEv.properties['first_channel'],
        'organic',
        'registerOnce populated missing first_channel',
      );

      assertEqual(screenEv.properties['$screen_name'], 'OnboardingScreen', '$screen_name');
      assertEqual(screenEv.properties['slide'], 2, '$screen custom prop slide');
      assertEqual(screenEv.properties['app_env'], 'staging', 'app_env retained on $screen');
      assertEqual(
        screenEv.properties['tier'],
        undefined,
        'unregistered super-prop tier must not appear on subsequent $screen',
      );
    },
  },
  {
    id: 'T1-FA08-02',
    name: '@ratata/core identity, groups & feature flags lifecycle against live server',
    description:
      'Creates boolean and multivariate flags on live server, exercises identify, setPersonProperties, group, onFeatureFlags, isFeatureEnabled, getFeatureFlag, getFeatureFlagPayload, and reset.',
    tier: 1,
    featureArea: 'FA-08',
    projectFeatures: [2, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-core', 'identify', 'groups', 'flags'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa08-02');

      const f1Res = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'sdk_bool_flag',
          name: 'SDK Bool Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: { theme: 'dark' } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(f1Res, [200, 201], 'create sdk_bool_flag');

      const f2Res = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'sdk_mv_flag',
          name: 'SDK MV Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: { variants: [{ key: 'variant_x', rollout_percentage: 100 }] },
            payloads: { variant_x: { cta: 'Start Free' } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(f2Res, [200, 201], 'create sdk_mv_flag');

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey);

      let callbackCount = 0;
      const unsub = client.onFeatureFlags((_flags) => {
        callbackCount += 1;
      });
      assert(typeof unsub === 'function', 'onFeatureFlags must return an unsubscribe function');

      client.identify('sdk_user_42', { plan: 'pro' }, { cohort: 'launch' });
      client.setPersonProperties({ seat_count: 5 }, { cohort: 'must_not_overwrite' });
      client.group('company', 'acme_sdk', { seats: 50 });

      if (typeof client.reloadFeatureFlags === 'function') {
        await Promise.resolve(client.reloadFeatureFlags());
      }

      await pollUntil(
        async () => ({
          callbacks: callbackCount,
          enabled: client.isFeatureEnabled('sdk_bool_flag'),
        }),
        (s) => s.callbacks >= 1 && s.enabled === true,
        {
          signal: ctx.signal,
          description: 'SDK feature flags to load and fire onFeatureFlags callback',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );

      assertEqual(client.isFeatureEnabled('sdk_bool_flag'), true, 'isFeatureEnabled(sdk_bool_flag)');
      assertEqual(client.getFeatureFlag('sdk_mv_flag'), 'variant_x', 'getFeatureFlag(sdk_mv_flag)');
      assertEqual(
        client.getFeatureFlagPayload('sdk_bool_flag'),
        { theme: 'dark' },
        'getFeatureFlagPayload(sdk_bool_flag)',
      );
      assertEqual(
        client.getFeatureFlagPayload('sdk_mv_flag'),
        { cta: 'Start Free' },
        'getFeatureFlagPayload(sdk_mv_flag)',
      );
      unsub();

      await client.flush();

      const person = await waitForPerson(
        ctx,
        proj,
        'sdk_user_42',
        (p) => p.properties['seat_count'] === 5,
      );
      assertEqual(person.properties['plan'], 'pro', 'persisted plan');
      assertEqual(person.properties['seat_count'], 5, 'persisted seat_count');
      assertEqual(person.properties['cohort'], 'launch', '$set_once cohort preserved');

      const group = await waitForGroup(ctx, proj, 'company', 'acme_sdk');
      assertEqual(group.properties['seats'], 50, 'persisted group seats');

      client.reset();
      client.capture('post_reset_event', { after_reset: true });
      await client.flush();

      const postResetEvents = await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractEventsPage(res, 'T1-FA08-02 post-reset listEvents').items;
        },
        (items) => items.some((e) => e.event === 'post_reset_event'),
        {
          signal: ctx.signal,
          description: 'post_reset_event to persist',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      const postReset = postResetEvents.find((e) => e.event === 'post_reset_event');
      assertDefined(postReset, 'post_reset_event');
      assertNotEqual(
        postReset.distinct_id,
        'sdk_user_42',
        'reset() must rotate distinct_id away from previous identified user',
      );
    },
  },
  {
    id: 'T1-FA08-03',
    name: '@ratata/web browser storage adapter, live capture/flush & sendBeacon unload transport',
    description:
      'Runs @ratata/web inside BrowserEnvMock, verifies live fetch delivery, browser storage usage, pagehide/visibilitychange sendBeacon/keepalive unload forwarding, and server persistence.',
    tier: 1,
    featureArea: 'FA-08',
    projectFeatures: [2, 14],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-web', 'storage', 'sendBeacon'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa08-03');

      const browserEnv = ctx.sdkBridge.createBrowserEnvMock({
        url: 'https://shop.ratata.test/cart',
        referrer: 'https://search.example/',
        forwardBeaconsToLiveServer: true,
      });
      browserEnv.install();
      // Register browser teardown BEFORE instantiateSdkClient() so LIFO cleanup invokes
      // client.stopReplay() and client.shutdown() while window/document/storage still exist.
      ctx.addCleanup(async () => {
        await browserEnv.drainBeacons();
        browserEnv.restore();
      });

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-web');
      const client = instantiateSdkClient(ctx, 'sdk-web', mod, proj.publicKey);

      client.capture('web_live_click', { button: 'buy' });
      await client.flush();

      assert(
        browserEnv.fetchCalls.some(
          (c) =>
            c.url.includes(ctx.server.baseUrl) &&
            c.status !== null &&
            c.status >= 200 &&
            c.status < 300,
        ),
        'Expected @ratata/web flush to deliver a live 2xx HTTP request to ratata-server',
      );
      assert(
        browserEnv.localStorage.length > 0 || browserEnv.sessionStorage.length > 0,
        'Expected @ratata/web to exercise browser storage adapter',
      );

      client.capture('web_unload_beacon_event', { reason: 'pagehide' });
      browserEnv.triggerUnload();
      await browserEnv.drainBeacons();

      const usedBeacon = browserEnv.beaconCalls.some(
        (b) =>
          b.accepted &&
          b.forwardedStatus !== null &&
          b.forwardedStatus >= 200 &&
          b.forwardedStatus < 300,
      );
      const usedKeepalive = browserEnv.fetchCalls.some(
        (f) => f.keepalive && f.status !== null && f.status >= 200 && f.status < 300,
      );
      assert(
        usedBeacon || usedKeepalive,
        'Expected unload flush to deliver via sendBeacon or fetch(..., { keepalive: true })',
      );

      await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractEventsPage(res, 'T1-FA08-03 listEvents').items;
        },
        (items) =>
          items.some((e) => e.event === 'web_live_click') &&
          items.some((e) => e.event === 'web_unload_beacon_event'),
        {
          signal: ctx.signal,
          description: 'web_live_click and web_unload_beacon_event to persist on live server',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
    },
  },
  {
    id: 'T1-FA08-04',
    name: '@ratata/web lazy startReplay() / stopReplay() / isReplayActive() lifecycle in headless browser mock',
    description:
      'Invokes startReplay() and stopReplay() on @ratata/web inside BrowserEnvMock without crashing, verifies pre-start and post-stop inactive replay state via isReplayActive()/getReplayStatus(), and confirms analytics flush remains unaffected.',
    tier: 1,
    featureArea: 'FA-08',
    projectFeatures: [2, 14, 15],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-web', 'replay-lifecycle'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa08-04');

      const browserEnv = ctx.sdkBridge.createBrowserEnvMock({
        url: 'https://app.ratata.test/settings',
      });
      browserEnv.install();
      // Register browser teardown BEFORE instantiateSdkClient() so LIFO cleanup invokes
      // client.stopReplay() and client.shutdown() while window/document/storage still exist.
      ctx.addCleanup(async () => {
        await browserEnv.drainBeacons();
        browserEnv.restore();
      });

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-web');
      const client = instantiateSdkClient(ctx, 'sdk-web', mod, proj.publicKey);

      assert(
        typeof client.isReplayActive === 'function' || typeof client.getReplayStatus === 'function',
        '@ratata/web must expose isReplayActive() or getReplayStatus() for replay state inspection',
      );
      if (typeof client.isReplayActive === 'function') {
        assertEqual(client.isReplayActive(), false, 'replay inactive initially');
      } else if (typeof client.getReplayStatus === 'function') {
        const preStatus = asRecord(
          await Promise.resolve(client.getReplayStatus()),
          'T1-FA08-04 pre-start getReplayStatus()',
        );
        if ('active' in preStatus) {
          assertEqual(preStatus['active'], false, 'replay inactive initially via getReplayStatus()');
        }
      }

      await Promise.resolve(client.startReplay());
      await Promise.resolve(client.stopReplay());

      if (typeof client.isReplayActive === 'function') {
        assertEqual(client.isReplayActive(), false, 'replay inactive after stopReplay()');
      } else if (typeof client.getReplayStatus === 'function') {
        const postStatus = asRecord(
          await Promise.resolve(client.getReplayStatus()),
          'T1-FA08-04 post-stop getReplayStatus()',
        );
        if ('active' in postStatus) {
          assertEqual(
            postStatus['active'],
            false,
            'replay inactive after stopReplay() via getReplayStatus()',
          );
        }
      }

      client.capture('web_post_replay_stop', { healthy: true });
      await client.flush();

      await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 50 });
          return extractEventsPage(res, 'T1-FA08-04 listEvents').items;
        },
        (items) => items.some((e) => e.event === 'web_post_replay_stop'),
        {
          signal: ctx.signal,
          description: 'web_post_replay_stop event after lazy replay lifecycle',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
    },
  },
  {
    id: 'T1-FA08-05',
    name: '@ratata/react-native Expo Go graceful degradation, <RatataMask> props & live analytics/flags parity',
    description:
      'Runs @ratata/react-native with nativeModuleAvailable=false (Expo Go mode), verifying getReplayStatus().available===false, zero-crash startReplay/stopReplay, <RatataMask> collapsable/nativeID invariants, and live analytics+flags parity.',
    tier: 1,
    featureArea: 'FA-08',
    projectFeatures: [2, 21],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-react-native', 'expo-go', 'ratata-mask'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't1-fa08-05');

      const flagRes = await ctx.http.createFlag(
        proj.projectId,
        {
          key: 'rn_expo_flag',
          name: 'RN Expo Flag',
          active: true,
          filters: {
            groups: [{ properties: [], rollout_percentage: 100 }],
            multivariate: null,
            payloads: { true: { banner: 'mobile' } },
            aggregation_group_type_index: null,
          },
        },
        proj.adminAuth,
      );
      assertStatus(flagRes, [200, 201], 'create rn_expo_flag');

      const rnEnv = ctx.sdkBridge.createReactNativeEnvMock({ nativeModuleAvailable: false });
      const restoreRn = rnEnv.install();
      ctx.addCleanup(() => restoreRn());

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-react-native');
      const client = instantiateSdkClient(ctx, 'sdk-react-native', mod, proj.publicKey, {
        storage: rnEnv.storage,
        storageAdapter: rnEnv.storage,
        appState: rnEnv.appState,
        netInfo: rnEnv.netInfo,
        nativeModules: rnEnv.nativeModules,
        turboModuleRegistry: rnEnv.turboModuleRegistry,
      });

      assert(
        typeof client.getReplayStatus === 'function',
        '@ratata/react-native must expose getReplayStatus()',
      );
      const status = asRecord(
        await Promise.resolve(client.getReplayStatus()),
        'T1-FA08-05 getReplayStatus()',
      );
      assertEqual(status['available'], false, 'Expo Go mode must report replay available=false');
      const reasonText = String(status['reason'] ?? status['code'] ?? status['mode'] ?? '');
      assertMatch(
        reasonText,
        /expo_go|native_module|unavailable|unsupported/i,
        'Expo Go replay status reason must explain native module unavailability',
      );

      // Zero-crash graceful no-op in Expo Go mode
      await Promise.resolve(client.startReplay());
      await Promise.resolve(client.stopReplay());
      if (typeof client.isReplayActive === 'function') {
        assertEqual(client.isReplayActive(), false, 'replay inactive in Expo Go mode');
      }

      // <RatataMask> component contract (supports direct function components and React.forwardRef)
      const maskComponent = mod['RatataMask'];
      const maskProps: Record<string, unknown> = {
        reason: 'password',
        accessibilityLabel: 'Password Field',
        children: null,
      };
      let rendered: unknown;
      if (typeof maskComponent === 'function') {
        rendered = (maskComponent as (props: Record<string, unknown>) => unknown)(maskProps);
      } else if (
        typeof maskComponent === 'object' &&
        maskComponent !== null &&
        typeof (maskComponent as { render?: unknown }).render === 'function'
      ) {
        rendered = (
          maskComponent as { render: (props: Record<string, unknown>, ref: unknown) => unknown }
        ).render(maskProps, null);
      } else {
        throw new E2EAssertionError(
          'INVALID_RATATA_MASK_EXPORT',
          '@ratata/react-native must export RatataMask as a function component or React.forwardRef component',
          { actual: typeof maskComponent },
        );
      }
      const maskCheck = ctx.sdkBridge.inspectRatataMaskProps(rendered);
      assert(
        maskCheck.isValid,
        `RatataMask violated privacy/Fabric contract: ${maskCheck.reasons.join('; ')}`,
      );

      // 100% live analytics & feature flags parity in Expo Go mode
      client.identify('rn_expo_user_1', { platform: 'expo_go' });
      client.capture('rn_checkout_tap', { amount: 42 });
      client.screen('CartScreen', { tab: 'checkout' });
      await client.flush();

      if (typeof client.reloadFeatureFlags === 'function') {
        await Promise.resolve(client.reloadFeatureFlags());
      }

      await pollUntil(
        async () => client.isFeatureEnabled('rn_expo_flag'),
        (enabled) => enabled === true,
        {
          signal: ctx.signal,
          description: 'rn_expo_flag to evaluate true in Expo Go mode',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      assertEqual(
        client.getFeatureFlagPayload('rn_expo_flag'),
        { banner: 'mobile' },
        'rn_expo_flag payload in Expo Go mode',
      );

      await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractEventsPage(res, 'T1-FA08-05 listEvents').items;
        },
        (items) =>
          items.some((e) => e.event === 'rn_checkout_tap') &&
          items.some((e) => e.event === '$screen'),
        {
          signal: ctx.signal,
          description: 'rn_checkout_tap and $screen events on live server',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
    },
  },
];
