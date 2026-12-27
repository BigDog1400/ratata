import {
  E2EAssertionError,
  assert,
  assertDefined,
  assertEqual,
  assertInRange,
  assertStatus,
} from '../../harness/assertions.js';
import type { WorkspacePackageKey } from '../../harness/sdk-bridge.js';
import {
  bootstrapProject,
  extractEventsPage,
  extractPersonsPage,
  ingestBatch,
  makeEvent,
  pollUntil,
  recentPastIso,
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
  optOut?(): unknown;
  optIn?(): unknown;
  optOutCapturing?(): unknown;
  optInCapturing?(): unknown;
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

function installFetchInterceptor(
  ctx: TestContext,
  handler: (
    originalFetch: typeof fetch,
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
): void {
  const originalFetch = globalThis.fetch.bind(globalThis);
  const savedDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

  const wrapped: typeof fetch = (input, init) => handler(originalFetch, input, init);
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    enumerable: true,
    value: wrapped,
  });

  ctx.addCleanup(() => {
    if (savedDescriptor === undefined) {
      delete (globalThis as Record<string, unknown>)['fetch'];
    } else {
      Object.defineProperty(globalThis, 'fetch', savedDescriptor);
    }
  });
}

function renderReactComponent(
  component: unknown,
  props: Record<string, unknown>,
  label: string,
): unknown {
  if (typeof component === 'function') {
    return (component as (p: Record<string, unknown>) => unknown)(props);
  }
  if (
    typeof component === 'object' &&
    component !== null &&
    typeof (component as { render?: unknown }).render === 'function'
  ) {
    return (
      component as { render: (p: Record<string, unknown>, ref: unknown) => unknown }
    ).render(props, null);
  }
  throw new E2EAssertionError(
    'INVALID_COMPONENT_EXPORT',
    `${label} must be exported as a function component or React.forwardRef component, got ${typeof component}`,
    { actual: typeof component },
  );
}

function extractUrlString(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function extractBodyText(body: RequestInit['body']): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) {
    return new TextDecoder().decode(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  if (body instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(body));
  }
  return '';
}

export const fa08SdksTier2Tests: readonly E2ETestCase[] = [
  {
    id: 'T2-FA08-01',
    name: 'SDK Core offline queue FIFO eviction, 503 durability & ack-by-entry-ID',
    description:
      'Enqueues 8 events while offline under maxQueueSize=5, drives two 503 flush failures confirming durable retention, then captures a new mid-flight event during live recovery flush and asserts FIFO eviction (q_ev_7 kept, q_ev_0 evicted), mid-flight preservation, and zero duplicate UUIDs.',
    tier: 2,
    featureArea: 'FA-08',
    projectFeatures: [2, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    timeoutMs: 30_000,
    tags: ['sdk', 'sdk-core', 'offline-queue', 'eviction', 'retry'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa08-01');

      let mode: 'offline' | 'http503' | 'live' = 'offline';
      let injected503Count = 0;
      let midFlushHookFired = false;
      let onLiveIngestRequest: (() => void) | undefined;

      // Register fetch interceptor BEFORE instantiateSdkClient so LIFO teardown cleans up SDK first
      installFetchInterceptor(ctx, async (originalFetch, input, init) => {
        const url = extractUrlString(input);
        const isIngest = url.includes('/api/v1/batch') || url.includes('/api/v1/capture');
        if (isIngest) {
          if (mode === 'offline') {
            throw new TypeError('Simulated offline network error');
          }
          if (mode === 'http503') {
            injected503Count += 1;
            return new Response(JSON.stringify({ error: 'service_unavailable' }), {
              status: 503,
              headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
            });
          }
          if (mode === 'live' && !midFlushHookFired && onLiveIngestRequest !== undefined) {
            midFlushHookFired = true;
            onLiveIngestRequest();
          }
        }
        return originalFetch(input, init);
      });

      const memStore = new Map<string, string>();
      const storageAdapter = {
        getItem: (key: string): string | null => memStore.get(key) ?? null,
        setItem: (key: string, val: string): void => {
          memStore.set(key, val);
        },
        removeItem: (key: string): void => {
          memStore.delete(key);
        },
      };

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey, {
        storage: storageAdapter,
        storageAdapter,
        maxQueueSize: 5,
        flushAt: 50,
        flushIntervalMs: 60_000,
        maxRetries: 1,
        retryDelayMs: 10,
        isOnline: () => mode !== 'offline',
      });

      // Phase 1: Bounded FIFO eviction while offline (8 events into maxQueueSize=5)
      for (let i = 0; i < 8; i++) {
        client.capture(`q_ev_${i}`, { idx: i });
      }

      // Phase 2: 503 retryable failures preserve durable records without server persistence
      mode = 'http503';
      await client.flush().catch(() => undefined);
      await client.flush().catch(() => undefined);
      assert(injected503Count >= 1, 'at least one 503 response must have been encountered');

      const preLivePage = extractEventsPage(
        await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 50 }),
        'T2-FA08-01 pre-live listEvents',
      );
      assertEqual(
        preLivePage.items.filter((e) => e.event.startsWith('q_ev_')).length,
        0,
        'zero q_ev_* events persisted while 503 outage active',
      );

      // Phase 3: Online delivery + ack-by-entry-ID mid-flight capture
      mode = 'live';
      onLiveIngestRequest = () => {
        client.capture('q_ev_mid_flush', { idx: 999 });
      };
      await client.flush();
      await client.flush();

      const persisted = await pollUntil(
        async () => {
          const res = await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 });
          return extractEventsPage(res, 'T2-FA08-01 post-live listEvents').items;
        },
        (items) =>
          items.some((e) => e.event === 'q_ev_7') &&
          items.some((e) => e.event === 'q_ev_mid_flush'),
        {
          signal: ctx.signal,
          description: 'q_ev_7 and q_ev_mid_flush to persist on live server',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );

      const offlinePersisted = persisted.filter(
        (e) => e.event.startsWith('q_ev_') && e.event !== 'q_ev_mid_flush',
      );
      assertInRange(
        offlinePersisted.length,
        1,
        5,
        'bounded offline queue (maxQueueSize=5) must persist 1..5 surviving events',
      );
      assert(
        offlinePersisted.some((e) => e.event === 'q_ev_7'),
        'newest offline event q_ev_7 must be preserved',
      );
      assert(
        !offlinePersisted.some((e) => e.event === 'q_ev_0'),
        'oldest offline event q_ev_0 must be FIFO-evicted when maxQueueSize=5',
      );
      assert(
        persisted.some((e) => e.event === 'q_ev_mid_flush'),
        'mid-flight q_ev_mid_flush must survive ack-by-entry-ID',
      );

      const uniqueUuids = new Set(persisted.map((e) => e.uuid));
      assertEqual(uniqueUuids.size, persisted.length, 'zero duplicate event UUIDs');
    },
  },
  {
    id: 'T2-FA08-02',
    name: 'SDK Core identify() + /flags race (PostHog#2623 identityEpoch) & opted-out identify()',
    description:
      'Suspends race_user_a\'s real /flags/evaluate response in flight while switching to race_user_b, proves the late user_a response is discarded via identityEpoch, and verifies identify() called while opted out does not poison the property hash after optIn().',
    tier: 2,
    featureArea: 'FA-08',
    projectFeatures: [2, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    timeoutMs: 30_000,
    tags: ['sdk', 'sdk-core', 'flags-race', 'identity-epoch', 'opt-out'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa08-02');

      // 1. Create role-targeted flags
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'only_alpha',
            name: 'Only Alpha',
            active: true,
            filters: {
              groups: [
                {
                  properties: [{ key: 'role', operator: 'exact', value: 'alpha', type: 'person' }],
                  rollout_percentage: 100,
                },
              ],
              payloads: { true: { owner: 'alpha' } },
            },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create only_alpha',
      );
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'only_beta',
            name: 'Only Beta',
            active: true,
            filters: {
              groups: [
                {
                  properties: [{ key: 'role', operator: 'exact', value: 'beta', type: 'person' }],
                  rollout_percentage: 100,
                },
              ],
              payloads: { true: { owner: 'beta' } },
            },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create only_beta',
      );

      // 2. Pre-seed both persons directly on live server
      await ingestBatch(
        ctx,
        proj,
        [
          makeEvent({
            event: '$identify',
            distinct_id: 'race_user_a',
            timestamp: recentPastIso(30),
            properties: { $set: { role: 'alpha' } },
          }),
          makeEvent({
            event: '$identify',
            distinct_id: 'race_user_b',
            timestamp: recentPastIso(25),
            properties: { $set: { role: 'beta' } },
          }),
        ],
        { context: 'T2-FA08-02 seed race users' },
      );
      await waitForPerson(ctx, proj, 'race_user_a', (p) => p.properties['role'] === 'alpha');
      await waitForPerson(ctx, proj, 'race_user_b', (p) => p.properties['role'] === 'beta');

      // 3. Deferred gate suspending race_user_a's first /flags/evaluate response
      let userARequestInFlight = false;
      let userAGatedOnce = false;
      let releaseUserAGate: (() => void) | undefined;
      const userAGate = new Promise<void>((resolve) => {
        releaseUserAGate = resolve;
      });
      let optedOutSentCount = 0;

      installFetchInterceptor(ctx, async (originalFetch, input, init) => {
        const url = extractUrlString(input);
        const bodyText = extractBodyText(init?.body);

        if (
          (url.includes('/api/v1/capture') || url.includes('/api/v1/batch')) &&
          bodyText.includes('opted_out_user')
        ) {
          optedOutSentCount += 1;
        }

        if (url.includes('/api/v1/flags/evaluate') && !userAGatedOnce && bodyText !== '') {
          let parsed: Record<string, unknown> | undefined;
          try {
            const raw = JSON.parse(bodyText) as unknown;
            if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
              parsed = raw as Record<string, unknown>;
            }
          } catch {
            // Non-JSON
          }
          if (parsed?.['distinct_id'] === 'race_user_a') {
            userAGatedOnce = true;
            const realResponse = await originalFetch(input, init);
            userARequestInFlight = true;
            await userAGate;
            return realResponse;
          }
        }
        return originalFetch(input, init);
      });

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey);

      // Register gate release AFTER instantiateSdkClient so LIFO unblocks userAGate BEFORE
      // client.shutdown() runs, AND attach ctx.signal abort listener so timeouts unblock immediately.
      const onAbort = (): void => {
        releaseUserAGate?.();
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      ctx.addCleanup(() => {
        ctx.signal.removeEventListener('abort', onAbort);
        releaseUserAGate?.();
      });

      // Part A: identityEpoch stale /flags discard
      client.identify('race_user_a');
      if (typeof client.reloadFeatureFlags === 'function') {
        void Promise.resolve(client.reloadFeatureFlags()).catch(() => undefined);
      }

      await pollUntil(
        async () => userARequestInFlight,
        (inFlight) => inFlight,
        {
          signal: ctx.signal,
          description: 'race_user_a /flags/evaluate request to enter in-flight gate',
          timeoutMs: 6_000,
          intervalMs: 25,
        },
      );

      // Switch identity to race_user_b while user_a's /flags response is still suspended!
      client.identify('race_user_b');
      if (typeof client.reloadFeatureFlags === 'function') {
        await Promise.resolve(client.reloadFeatureFlags());
      }

      await pollUntil(
        async () => ({
          alpha: client.isFeatureEnabled('only_alpha'),
          beta: client.isFeatureEnabled('only_beta'),
        }),
        ({ alpha, beta }) => beta === true && alpha === false,
        {
          signal: ctx.signal,
          description: 'race_user_b flags (only_beta=true, only_alpha=false) to settle',
          timeoutMs: 6_000,
          intervalMs: 50,
        },
      );

      // Release stale user_a response LATE and wait briefly for microtasks/promises
      releaseUserAGate?.();
      await new Promise((resolve) => setTimeout(resolve, 100));

      assertEqual(
        client.isFeatureEnabled('only_beta'),
        true,
        'late userA response must NOT clobber userB flag only_beta',
      );
      assertEqual(
        client.isFeatureEnabled('only_alpha'),
        false,
        'late userA response must be discarded (only_alpha stays false)',
      );
      assertEqual(
        client.getFeatureFlagPayload('only_beta'),
        { owner: 'beta' },
        'userB payload preserved',
      );
      assertEqual(
        client.getFeatureFlagPayload('only_alpha'),
        undefined,
        'stale userA payload discarded',
      );

      // Part B: Opted-out identify() must not poison property dedup hash
      const optOutFn = client.optOut ?? client.optOutCapturing;
      const optInFn = client.optIn ?? client.optInCapturing;
      assert(
        typeof optOutFn === 'function' && typeof optInFn === 'function',
        '@ratata/core must expose optOut/optIn (or optOutCapturing/optInCapturing)',
      );

      optedOutSentCount = 0;
      optOutFn.call(client);
      client.identify('opted_out_user', { plan: 'vip', seat_tier: 9 });
      await client.flush();

      assertEqual(optedOutSentCount, 0, 'zero network ingest calls while opted out');
      const personsWhileOptedOut = extractPersonsPage(
        await ctx.http.listPersons(proj.projectId, proj.adminAuth, { limit: 50 }),
        'T2-FA08-02 persons while opted out',
      ).items;
      assert(
        !personsWhileOptedOut.some((p) => p.distinct_ids.includes('opted_out_user')),
        'opted_out_user must NOT exist on server while opted out',
      );

      // Opt back in and repeat EXACT SAME identify() call
      optInFn.call(client);
      client.identify('opted_out_user', { plan: 'vip', seat_tier: 9 });
      await client.flush();

      const person = await waitForPerson(
        ctx,
        proj,
        'opted_out_user',
        (p) => p.properties['plan'] === 'vip',
      );
      assertEqual(
        person.properties['plan'],
        'vip',
        'post-optIn identify must NOT be skipped by stale opted-out property hash',
      );
      assertEqual(person.properties['seat_tier'], 9, 'post-optIn seat_tier persisted');
    },
  },
  {
    id: 'T2-FA08-03',
    name: 'SDK Core flag payload typing (no double-parsing), malformed wire-body resilience & isFeatureEnabled precedence',
    description:
      'Verifies docs/protocol.md § 3.1 already-decoded JsonValue flag payloads (no double-parsing of "123"/"true", missing & null fallbacks, non-throwing "{broken" string), explicit false overriding defaultValue: true, and resilience to malformed HTTP 200 /flags/evaluate wire bodies preserving cached valid flags.',
    tier: 2,
    featureArea: 'FA-08',
    projectFeatures: [2, 13],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-core', 'flags', 'malformed-payload', 'precedence'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa08-03');

      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'explicit_false_flag',
            name: 'Explicit False',
            active: true,
            filters: { groups: [{ properties: [], rollout_percentage: 0 }] },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create explicit_false_flag',
      );
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'valid_obj_flag',
            name: 'Valid Obj Flag',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 100 }],
              payloads: { true: { nested: 'ok', count: 7 } },
            },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create valid_obj_flag',
      );
      assertStatus(
        await ctx.http.createFlag(
          proj.projectId,
          {
            key: 'variant_enabled_flag',
            name: 'Variant Enabled Flag',
            active: true,
            filters: {
              groups: [{ properties: [], rollout_percentage: 100 }],
              multivariate: { variants: [{ key: 'variant_a', rollout_percentage: 100 }] },
              payloads: { variant_a: { theme: 'ocean' } },
            },
          },
          proj.adminAuth,
        ),
        [200, 201],
        'create variant_enabled_flag',
      );

      let evalMode: 'augment' | 'invalid_json' | 'non_object_fields' = 'augment';
      let invalidJsonResponsesServed = 0;
      let nonObjectResponsesServed = 0;

      installFetchInterceptor(ctx, async (originalFetch, input, init) => {
        const url = extractUrlString(input);
        if (url.includes('/api/v1/flags/evaluate')) {
          if (evalMode === 'invalid_json') {
            invalidJsonResponsesServed += 1;
            return new Response('{broken', {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (evalMode === 'non_object_fields') {
            nonObjectResponsesServed += 1;
            return new Response(
              JSON.stringify({ flags: 'not-an-object', payloads: 'not-an-object' }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            );
          }
        }

        const res = await originalFetch(input, init);
        if (url.includes('/api/v1/flags/evaluate') && res.status === 200) {
          const realJson = (await res.json()) as {
            flags: Record<string, unknown>;
            payloads: Record<string, unknown>;
            errors_while_computing_flags: boolean;
            request_id: string;
          };
          const augmented = {
            ...realJson,
            flags: {
              ...realJson.flags,
              malformed_json: true,
              missing_payload: true,
              null_payload: true,
              str_num_payload: true,
              str_bool_payload: true,
            },
            payloads: {
              ...realJson.payloads,
              malformed_json: '{broken',
              null_payload: null,
              str_num_payload: '123',
              str_bool_payload: 'true',
            },
          };
          return new Response(JSON.stringify(augmented), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return res;
      });

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-core');
      const client = instantiateSdkClient(ctx, 'sdk-core', mod, proj.publicKey);
      if (typeof client.reloadFeatureFlags === 'function') {
        await Promise.resolve(client.reloadFeatureFlags());
      }

      await pollUntil(
        async () => client.getFeatureFlag('valid_obj_flag'),
        (val) => val === true,
        {
          signal: ctx.signal,
          description: 'valid_obj_flag to evaluate true',
          timeoutMs: 6_000,
          intervalMs: 50,
        },
      );

      // Missing and null payloads -> return undefined / defaultValue
      assertEqual(
        client.getFeatureFlagPayload('missing_payload'),
        undefined,
        'missing payload -> undefined',
      );
      assertEqual(
        client.getFeatureFlagPayload('missing_payload', { fb: 1 }),
        { fb: 1 },
        'missing payload -> defaultValue',
      );
      assertEqual(
        client.getFeatureFlagPayload('null_payload'),
        undefined,
        'null payload -> undefined',
      );
      assertEqual(
        client.getFeatureFlagPayload('null_payload', { ok: false }),
        { ok: false },
        'null payload -> defaultValue',
      );

      // Raw string payload "{broken" -> never throws; accepts verbatim JsonValue string OR undefined/fallback
      const malformedNoDefault = client.getFeatureFlagPayload('malformed_json');
      assert(
        malformedNoDefault === '{broken' || malformedNoDefault === undefined,
        `malformed_json must not throw and return verbatim "{broken" or undefined, got ${JSON.stringify(malformedNoDefault)}`,
      );
      const malformedWithDefault = client.getFeatureFlagPayload('malformed_json', { fb: 1 });
      const malformedMatchesVerbatim = malformedWithDefault === '{broken';
      const malformedMatchesFallback =
        malformedWithDefault !== null &&
        typeof malformedWithDefault === 'object' &&
        (malformedWithDefault as Record<string, unknown>)['fb'] === 1;
      assert(
        malformedMatchesVerbatim || malformedMatchesFallback,
        `malformed_json with default must return verbatim "{broken" or defaultValue, got ${JSON.stringify(malformedWithDefault)}`,
      );

      // Already-decoded JsonValue strings MUST NOT be double-parsed into number/boolean (docs/protocol.md § 3.1)
      const numStr = client.getFeatureFlagPayload('str_num_payload');
      assertEqual(typeof numStr, 'string', '"123" must remain string, not double-parsed to number');
      assertEqual(numStr, '123', 'str_num_payload exact value');

      const boolStr = client.getFeatureFlagPayload('str_bool_payload');
      assertEqual(
        typeof boolStr,
        'string',
        '"true" must remain string, not double-parsed to boolean',
      );
      assertEqual(boolStr, 'true', 'str_bool_payload exact value');

      // Valid live server object payload intact
      assertEqual(
        client.getFeatureFlagPayload('valid_obj_flag'),
        { nested: 'ok', count: 7 },
        'valid_obj_flag payload intact',
      );

      // isFeatureEnabled precedence: explicit false MUST override defaultValue: true
      assertEqual(
        client.isFeatureEnabled('explicit_false_flag', { defaultValue: true }),
        false,
        'explicit false MUST override defaultValue: true',
      );
      assertEqual(client.isFeatureEnabled('explicit_false_flag'), false, 'explicit false');
      assertEqual(
        client.isFeatureEnabled('variant_enabled_flag'),
        true,
        'non-empty variant string enables flag',
      );
      assertEqual(
        client.getFeatureFlagPayload('explicit_false_flag', { fallback: 2 }),
        { fallback: 2 },
        'disabled flag returns defaultValue payload',
      );

      const triggerFlagReload = async (phase: number): Promise<void> => {
        if (typeof client.reloadFeatureFlags === 'function') {
          await Promise.resolve(client.reloadFeatureFlags());
          return;
        }
        client.setPersonProperties({ _flag_reload_probe: phase });
      };

      // Wire-level malformed HTTP 200 /flags/evaluate #1: invalid JSON body ('{broken')
      evalMode = 'invalid_json';
      await triggerFlagReload(1);
      await pollUntil(
        async () => invalidJsonResponsesServed,
        (n) => n >= 1,
        {
          signal: ctx.signal,
          description: 'invalid-JSON HTTP 200 /flags/evaluate response to be intercepted',
          timeoutMs: 6_000,
          intervalMs: 25,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));

      assertEqual(
        client.getFeatureFlag('valid_obj_flag'),
        true,
        'cached valid_obj_flag remains true after invalid-JSON HTTP 200 /flags/evaluate',
      );
      assertEqual(
        client.getFeatureFlagPayload('valid_obj_flag'),
        { nested: 'ok', count: 7 },
        'cached valid_obj_flag payload remains uncorrupted after invalid-JSON HTTP 200',
      );
      assertEqual(
        client.isFeatureEnabled('explicit_false_flag', { defaultValue: true }),
        false,
        'cached explicit_false_flag remains false after invalid-JSON HTTP 200',
      );

      // Wire-level malformed HTTP 200 /flags/evaluate #2: non-object flags & payloads fields
      evalMode = 'non_object_fields';
      await triggerFlagReload(2);
      await pollUntil(
        async () => nonObjectResponsesServed,
        (n) => n >= 1,
        {
          signal: ctx.signal,
          description: 'non-object flags/payloads HTTP 200 /flags/evaluate response to be intercepted',
          timeoutMs: 6_000,
          intervalMs: 25,
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));

      assertEqual(
        client.getFeatureFlag('valid_obj_flag'),
        true,
        'cached valid_obj_flag remains true after non-object flags/payloads HTTP 200',
      );
      assertEqual(
        client.getFeatureFlagPayload('valid_obj_flag'),
        { nested: 'ok', count: 7 },
        'cached valid_obj_flag payload remains uncorrupted after non-object flags/payloads HTTP 200',
      );
      assertEqual(
        client.isFeatureEnabled('explicit_false_flag', { defaultValue: true }),
        false,
        'cached explicit_false_flag remains false after non-object flags/payloads HTTP 200',
      );
    },
  },
  {
    id: 'T2-FA08-04',
    name: 'Web SDK QuotaExceededError storage fallback & sendBeacon 64 KiB quota splitting',
    description:
      'Runs @ratata/web inside BrowserEnvMock with localStorageQuotaBytes=0 (throwing QuotaExceededError) and 64 KiB beacon quota, verifies zero-crash in-memory fallback, >64 KiB unload splitting/fetch fallback with events-before-replay priority, and 100% live persistence of all 12 large unload events.',
    tier: 2,
    featureArea: 'FA-08',
    projectFeatures: [2, 14],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    timeoutMs: 30_000,
    tags: ['sdk', 'sdk-web', 'quota-exceeded', 'sendBeacon', 'unload'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa08-04');

      const browserEnv = ctx.sdkBridge.createBrowserEnvMock({
        url: 'https://shop.ratata.test/checkout',
        localStorageQuotaBytes: 0,
        beaconQuotaBytes: 65_536,
        forwardBeaconsToLiveServer: true,
      });
      browserEnv.install();
      // Register browser teardown BEFORE instantiateSdkClient so LIFO shuts down SDK first!
      ctx.addCleanup(async () => {
        await browserEnv.drainBeacons();
        browserEnv.restore();
      });

      // Sanity check: localStorage throws QuotaExceededError
      let quotaThrew = false;
      try {
        browserEnv.localStorage.setItem('probe', 'x');
      } catch (err) {
        quotaThrew = err instanceof Error && err.name === 'QuotaExceededError';
      }
      assert(quotaThrew, 'BrowserEnvMock localStorageQuotaBytes=0 must throw QuotaExceededError');

      const mod = await ctx.sdkBridge.loadWorkspacePackage('sdk-web');
      const client = instantiateSdkClient(ctx, 'sdk-web', mod, proj.publicKey, {
        flushAt: 50,
        flushIntervalMs: 60_000,
      });

      // Part A: QuotaExceededError graceful in-memory fallback
      client.register({ env: 'quota_test' });
      client.identify('quota_user_1', { tier: 'pro' });
      client.capture('quota_survive_event', { ok: true });
      await client.flush();

      const surviveItems = await pollUntil(
        async () =>
          extractEventsPage(
            await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 50 }),
            'T2-FA08-04 Part A listEvents',
          ).items,
        (items) => items.some((e) => e.event === 'quota_survive_event'),
        {
          signal: ctx.signal,
          description: 'quota_survive_event to persist on live server',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      const survived = surviveItems.find((e) => e.event === 'quota_survive_event');
      assertDefined(survived, 'quota_survive_event persisted');
      assertEqual(survived.properties['env'], 'quota_test', 'super-property survived in-memory');

      // Part B: > 64 KiB sendBeacon quota exhaustion, recursive splitting / fetch fallback & unload priority
      const unloadStartMs = Date.now();
      const beaconCountBefore = browserEnv.beaconCalls.length;
      const fetchCountBefore = browserEnv.fetchCalls.length;

      for (let i = 0; i < 12; i++) {
        client.capture(`unload_big_${i}`, { idx: i, blob: 'x'.repeat(8_000) });
      }
      browserEnv.triggerUnload();
      await browserEnv.drainBeacons();

      const unloadBeacons = browserEnv.beaconCalls.slice(beaconCountBefore);
      const unloadFetches = browserEnv.fetchCalls.slice(fetchCountBefore);

      const acceptedEventBeacons = unloadBeacons.filter(
        (b) =>
          b.accepted && (b.url.includes('/api/v1/batch') || b.url.includes('/api/v1/capture')),
      );
      for (const b of acceptedEventBeacons) {
        assert(
          b.bodyBytes.byteLength <= 65_536,
          `accepted beacon must stay <= 65,536 bytes, got ${b.bodyBytes.byteLength}`,
        );
        assert(
          b.contentType.toLowerCase().startsWith('text/plain'),
          `event sendBeacon must use CORS-simple text/plain, got "${b.contentType}"`,
        );
      }

      const eventFetches = unloadFetches.filter(
        (f) => f.url.includes('/api/v1/batch') || f.url.includes('/api/v1/capture'),
      );
      assert(
        acceptedEventBeacons.length >= 2 ||
          eventFetches.length >= 1 ||
          unloadBeacons.some((b) => !b.accepted),
        'Expected >64 KiB unload payload to split across >=2 beacons or fall back to fetch',
      );

      // Events-before-replay unload priority check
      const combinedUnload = [
        ...unloadBeacons.map((b) => ({ url: b.url, ts: b.timestampMs })),
        ...unloadFetches.map((f) => ({ url: f.url, ts: f.timestampMs })),
      ].filter((r) => r.ts >= unloadStartMs - 5);
      const firstReplay = combinedUnload.find((r) => r.url.includes('/api/v1/replay/ingest'));
      if (firstReplay !== undefined) {
        const firstEvent = combinedUnload.find(
          (r) => r.url.includes('/api/v1/batch') || r.url.includes('/api/v1/capture'),
        );
        assertDefined(firstEvent, 'events must flush before replay on unload');
        assert(
          firstEvent.ts <= firstReplay.ts,
          `events (${firstEvent.ts}) must flush at or before replay (${firstReplay.ts}) on unload`,
        );
      }

      // All 12 large unload events MUST persist on live server
      const expectedNames = Array.from({ length: 12 }, (_, i) => `unload_big_${i}`);
      await pollUntil(
        async () =>
          extractEventsPage(
            await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 }),
            'T2-FA08-04 Part B listEvents',
          ).items,
        (items) => {
          const names = new Set(items.map((e) => e.event));
          return expectedNames.every((n) => names.has(n));
        },
        {
          signal: ctx.signal,
          description: 'all 12 unload_big_0..11 events to persist on live server',
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );
    },
  },
  {
    id: 'T2-FA08-05',
    name: 'RN SDK throwing native module containment & nested <RatataMask> + <RatataUnmask>',
    description:
      'Injects throwing/rejecting native RatataReplay module methods into @ratata/react-native, verifying zero crashes and unaffected live analytics delivery, plus nested <RatataMask> and <RatataUnmask> Fabric-safe collapsable/nativeID/accessibilityLabel invariants.',
    tier: 2,
    featureArea: 'FA-08',
    projectFeatures: [2, 21],
    requirements: { requiresServer: true, requiresSdkBuild: true },
    tags: ['sdk', 'sdk-react-native', 'native-error', 'ratata-mask', 'ratata-unmask'],
    async run(ctx) {
      const proj = await bootstrapProject(ctx, 't2-fa08-05');

      const rnEnv = ctx.sdkBridge.createReactNativeEnvMock({ nativeModuleAvailable: true });
      const nativeReplay = rnEnv.nativeModules.RatataReplay;
      assertDefined(nativeReplay, 'RN mock RatataReplay native module');

      // Simulate native JNI / bridge crashes and async spool IO rejections
      nativeReplay['start'] = () => {
        throw new Error('Simulated JNI crash in RatataReplay.start()');
      };
      nativeReplay['flushReplay'] = () =>
        Promise.reject(new Error('Simulated native spool IO error in flushReplay()'));
      nativeReplay['stop'] = () => {
        throw new Error('Simulated native crash in stop()');
      };
      nativeReplay['recordNavigation'] = () => {
        throw new Error('Simulated native bridge error in recordNavigation()');
      };
      nativeReplay['recordMarker'] = () => {
        throw new Error('Simulated native bridge error in recordMarker()');
      };
      nativeReplay['setSessionId'] = () => {
        throw new Error('Simulated native bridge error in setSessionId()');
      };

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

      // Part A: Throwing native module must be strictly contained (zero throws / rejections)
      await Promise.resolve(client.startReplay());
      client.screen('PaymentScreen', { step: 2 });
      client.capture('rn_after_native_crash', { resilient: true });
      await client.flush();
      rnEnv.setAppState('background');
      await Promise.resolve(client.stopReplay());

      const persisted = await pollUntil(
        async () =>
          extractEventsPage(
            await ctx.http.listEvents(proj.projectId, proj.adminAuth, { limit: 100 }),
            'T2-FA08-05 listEvents',
          ).items,
        (items) =>
          items.some((e) => e.event === 'rn_after_native_crash') &&
          items.some((e) => e.event === '$screen'),
        {
          signal: ctx.signal,
          description: 'rn_after_native_crash and $screen to persist despite native module throws',
          timeoutMs: 6_000,
          intervalMs: 100,
        },
      );
      const resilientEv = persisted.find((e) => e.event === 'rn_after_native_crash');
      assertDefined(resilientEv, 'rn_after_native_crash persisted');
      assertEqual(resilientEv.properties['resilient'], true, 'resilient property preserved');

      const screenEv = persisted.find((e) => e.event === '$screen');
      assertDefined(screenEv, '$screen event persisted');
      assertEqual(screenEv.properties['$screen_name'], 'PaymentScreen', '$screen_name preserved');

      // Part B: Nested <RatataMask> & <RatataUnmask> Fabric-safe prop invariants
      const innerMask = renderReactComponent(
        mod['RatataMask'],
        { reason: 'password', accessibilityLabel: 'PIN Input', children: null },
        'RatataMask (inner)',
      );
      const outerMask = renderReactComponent(
        mod['RatataMask'],
        { reason: 'explicit', accessibilityLabel: 'Payment Card', children: innerMask },
        'RatataMask (outer)',
      );

      const innerCheck = ctx.sdkBridge.inspectRatataMaskProps(innerMask);
      assert(innerCheck.isValid, `inner RatataMask invalid: ${innerCheck.reasons.join('; ')}`);
      assertEqual(innerCheck.accessibilityLabel, 'PIN Input', 'inner accessibilityLabel preserved');

      const outerCheck = ctx.sdkBridge.inspectRatataMaskProps(outerMask);
      assert(outerCheck.isValid, `outer RatataMask invalid: ${outerCheck.reasons.join('; ')}`);
      assertEqual(
        outerCheck.accessibilityLabel,
        'Payment Card',
        'outer accessibilityLabel preserved',
      );
      const outerProps =
        outerMask !== null && typeof outerMask === 'object' && 'props' in outerMask
          ? ((outerMask as { props?: Record<string, unknown> }).props ?? {})
          : {};
      assertEqual(outerProps['children'], innerMask, 'outer RatataMask preserves nested child');

      const renderedUnmask = renderReactComponent(
        mod['RatataUnmask'],
        { accessibilityLabel: 'Public Heading', children: null },
        'RatataUnmask',
      );
      const unmaskProps =
        renderedUnmask !== null &&
        typeof renderedUnmask === 'object' &&
        'props' in renderedUnmask
          ? ((renderedUnmask as { props?: Record<string, unknown> }).props ?? {})
          : renderedUnmask !== null && typeof renderedUnmask === 'object'
            ? (renderedUnmask as Record<string, unknown>)
            : {};

      assertEqual(
        unmaskProps['collapsable'],
        false,
        'RatataUnmask must set collapsable === false',
      );
      assert(
        typeof unmaskProps['nativeID'] === 'string' &&
          unmaskProps['nativeID'].includes('__ratata_unmask__') &&
          !unmaskProps['nativeID'].includes('__ratata_mask__'),
        `RatataUnmask nativeID must contain "__ratata_unmask__" and not "__ratata_mask__", got ${String(unmaskProps['nativeID'])}`,
      );
      assertEqual(
        unmaskProps['accessibilityLabel'],
        'Public Heading',
        'RatataUnmask must preserve caller accessibilityLabel unpolluted',
      );
    },
  },
];
