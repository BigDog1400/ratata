import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getRepoRoot } from './server.js';

export const REQUIRED_SDK_METHODS = [
  'init',
  'capture',
  'screen',
  'identify',
  'setPersonProperties',
  'group',
  'register',
  'reset',
  'flush',
  'getFeatureFlag',
  'getFeatureFlagPayload',
  'isFeatureEnabled',
  'onFeatureFlags',
  'startReplay',
  'stopReplay',
] as const;

export type RequiredSdkMethod = (typeof REQUIRED_SDK_METHODS)[number];

export type WorkspacePackageKey =
  | 'sdk-core'
  | 'sdk-web'
  | 'sdk-react-native'
  | 'replay-protocol';

export class SdkPackageNotBuiltError extends Error {
  readonly packageKey: WorkspacePackageKey;
  readonly expectedPath: string;
  readonly reason: string;
  override readonly cause?: unknown;

  constructor(
    packageKey: WorkspacePackageKey,
    expectedPath: string,
    reason: string,
    cause?: unknown,
  ) {
    super(
      `Workspace package "${packageKey}" is not built or cannot be loaded at "${expectedPath}": ${reason}`,
    );
    this.name = 'SdkPackageNotBuiltError';
    this.packageKey = packageKey;
    this.expectedPath = expectedPath;
    this.reason = reason;
    this.cause = cause;
  }
}

export class SdkContractViolationError extends Error {
  readonly packageKey: WorkspacePackageKey;
  readonly missingMethods: readonly string[];

  constructor(packageKey: WorkspacePackageKey, missingMethods: readonly string[]) {
    super(
      `SDK "${packageKey}" violates public API contract; missing methods: ${missingMethods.join(', ')}`,
    );
    this.name = 'SdkContractViolationError';
    this.packageKey = packageKey;
    this.missingMethods = missingMethods;
  }
}

export interface LoadSdkOptions {
  readonly repoRoot?: string;
  readonly subpath?: string;
}

interface PackageJsonShape {
  readonly main?: unknown;
  readonly module?: unknown;
  readonly exports?: unknown;
}

function resolveExportCondition(target: unknown): string | undefined {
  if (typeof target === 'string') {
    return target;
  }
  if (target !== null && typeof target === 'object' && !Array.isArray(target)) {
    const rec = target as Record<string, unknown>;
    for (const cond of ['import', 'node', 'default']) {
      const candidate = resolveExportCondition(rec[cond]);
      if (candidate !== undefined) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function resolveWorkspacePackageEntry(
  pkgKey: WorkspacePackageKey,
  opts: LoadSdkOptions = {},
): string {
  const repoRoot = opts.repoRoot ?? getRepoRoot();
  const subpath = opts.subpath ?? '.';
  const pkgDir = path.join(repoRoot, 'packages', pkgKey);
  const pkgJsonPath = path.join(pkgDir, 'package.json');

  if (!fs.existsSync(pkgJsonPath)) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      pkgJsonPath,
      'Package directory or package.json does not exist yet',
    );
  }

  let parsed: PackageJsonShape;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as PackageJsonShape;
  } catch (err) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      pkgJsonPath,
      'Failed to parse package.json',
      err,
    );
  }

  let relativeEntry: string | undefined;
  if (parsed.exports !== undefined) {
    if (typeof parsed.exports === 'string') {
      if (subpath === '.') {
        relativeEntry = parsed.exports;
      }
    } else if (
      parsed.exports !== null &&
      typeof parsed.exports === 'object' &&
      !Array.isArray(parsed.exports)
    ) {
      const expMap = parsed.exports as Record<string, unknown>;
      if (subpath in expMap) {
        relativeEntry = resolveExportCondition(expMap[subpath]);
      } else if (subpath === '.') {
        relativeEntry = resolveExportCondition(expMap);
      }
    }
  }

  if (relativeEntry === undefined && subpath === '.') {
    if (typeof parsed.module === 'string') {
      relativeEntry = parsed.module;
    } else if (typeof parsed.main === 'string') {
      relativeEntry = parsed.main;
    }
  }

  if (relativeEntry === undefined) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      pkgJsonPath,
      `No runtime entry found in package.json for subpath "${subpath}"`,
    );
  }

  const resolvedPath = path.resolve(pkgDir, relativeEntry);
  if (/\.tsx?$/i.test(resolvedPath) && !resolvedPath.endsWith('.d.ts')) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      resolvedPath,
      'Entry points to uncompiled TypeScript source; build the workspace package to JS first',
    );
  }

  if (!fs.existsSync(resolvedPath)) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      resolvedPath,
      'Built artifact missing — build the workspace package before running live SDK E2E tests',
    );
  }

  return resolvedPath;
}

export async function loadWorkspacePackage<T = Record<string, unknown>>(
  pkgKey: WorkspacePackageKey,
  opts: LoadSdkOptions = {},
): Promise<T> {
  const resolvedPath = resolveWorkspacePackageEntry(pkgKey, opts);
  try {
    return (await import(pathToFileURL(resolvedPath).href)) as T;
  } catch (err) {
    throw new SdkPackageNotBuiltError(
      pkgKey,
      resolvedPath,
      `Dynamic import failed: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
}

export function assertSdkPublicContract(
  pkgKey: WorkspacePackageKey,
  client: unknown,
): void {
  if (client === null || typeof client !== 'object') {
    throw new SdkContractViolationError(pkgKey, [...REQUIRED_SDK_METHODS]);
  }
  const rec = client as Record<string, unknown>;
  const missing: string[] = [];
  for (const method of REQUIRED_SDK_METHODS) {
    if (typeof rec[method] !== 'function') {
      missing.push(method);
    }
  }
  if (missing.length > 0) {
    throw new SdkContractViolationError(pkgKey, missing);
  }
}

// =============================================================================
// Realistic Browser Environment Adapter (Live-Forwarding Fetch & sendBeacon)
// =============================================================================

export interface MockStorage {
  readonly store: Map<string, string>;
  readonly length: number;
  quotaBytes: number | null;
  throwOnAccess: boolean;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  setQuotaBytes(bytes: number | null): void;
  setThrowOnAccess(enabled: boolean): void;
}

export interface RecordedBeaconCall {
  readonly url: string;
  readonly contentType: string;
  readonly bodyBytes: Uint8Array;
  readonly bodyText: string;
  readonly accepted: boolean;
  forwardedStatus: number | null;
  readonly timestampMs: number;
}

export interface RecordedFetchCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyBytes: number;
  readonly keepalive: boolean;
  status: number | null;
  error: string | null;
  readonly timestampMs: number;
}

export interface FetchFailureRule {
  remaining: number;
  readonly status?: number;
  readonly retryAfterSec?: number;
  readonly networkError?: boolean;
  readonly urlIncludes?: string;
}

export interface BrowserEnvMockOptions {
  readonly url?: string;
  readonly referrer?: string;
  readonly userAgent?: string;
  readonly beaconQuotaBytes?: number;
  readonly forwardBeaconsToLiveServer?: boolean;
  readonly localStorageQuotaBytes?: number | null;
}

export type BeaconDataInput =
  | string
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | URLSearchParams
  | Blob
  | null
  | undefined;

export interface BrowserNavigatorMock {
  readonly onLine: boolean;
  readonly userAgent: string;
  readonly language: string;
  sendBeacon(url: string | URL, data?: BeaconDataInput): boolean;
}

export interface BrowserEnvMock {
  readonly localStorage: MockStorage;
  readonly sessionStorage: MockStorage;
  readonly navigator: BrowserNavigatorMock;
  readonly beaconCalls: RecordedBeaconCall[];
  readonly fetchCalls: RecordedFetchCall[];
  readonly isOnline: boolean;

  install(): () => void;
  restore(): void;
  setOnline(online: boolean): void;
  injectFetchFailure(opts: {
    readonly count: number;
    readonly status?: number;
    readonly retryAfterSec?: number;
    readonly networkError?: boolean;
    readonly urlIncludes?: string;
  }): void;
  rejectNextBeacons(count: number): void;
  resetBeaconQuota(): void;
  drainBeacons(): Promise<void>;
  triggerUnload(): void;
  triggerVisibilityChange(state: 'visible' | 'hidden'): void;
}

function createMockStorage(initialQuotaBytes: number | null): MockStorage {
  const store = new Map<string, string>();
  let quotaBytes = initialQuotaBytes;
  let throwOnAccess = false;

  const guardAccess = (): void => {
    if (throwOnAccess) {
      throw new DOMException('Storage access denied in private mode', 'SecurityError');
    }
  };

  const totalBytes = (): number => {
    let bytes = 0;
    for (const [k, v] of store.entries()) {
      bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
    }
    return bytes;
  };

  const storage: MockStorage = {
    store,
    get length() {
      guardAccess();
      return store.size;
    },
    get quotaBytes() {
      return quotaBytes;
    },
    set quotaBytes(val: number | null) {
      quotaBytes = val;
    },
    get throwOnAccess() {
      return throwOnAccess;
    },
    set throwOnAccess(val: boolean) {
      throwOnAccess = val;
    },
    key(index: number) {
      guardAccess();
      const keys = [...store.keys()];
      return keys[index] ?? null;
    },
    getItem(key: string) {
      guardAccess();
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      guardAccess();
      const strVal = String(value);
      const prev = store.get(key);
      const prevBytes =
        prev === undefined ? 0 : Buffer.byteLength(key, 'utf8') + Buffer.byteLength(prev, 'utf8');
      const nextBytes = Buffer.byteLength(key, 'utf8') + Buffer.byteLength(strVal, 'utf8');
      if (quotaBytes !== null && totalBytes() - prevBytes + nextBytes > quotaBytes) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      store.set(key, strVal);
    },
    removeItem(key: string) {
      guardAccess();
      store.delete(key);
    },
    clear() {
      guardAccess();
      store.clear();
    },
    setQuotaBytes(bytes: number | null) {
      quotaBytes = bytes;
    },
    setThrowOnAccess(enabled: boolean) {
      throwOnAccess = enabled;
    },
  };

  return storage;
}

function estimateBodyBytes(body: RequestInit['body'] | null | undefined): number {
  if (body === null || body === undefined) return 0;
  if (typeof body === 'string') return Buffer.byteLength(body, 'utf8');
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ArrayBuffer) return body.byteLength;
  if (ArrayBuffer.isView(body)) return body.byteLength;
  if (body instanceof Blob) return body.size;
  if (body instanceof URLSearchParams) return Buffer.byteLength(body.toString(), 'utf8');
  return 0;
}

function normalizeInitHeaders(headers?: RequestInit['headers']): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  const h = new Headers(headers);
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

export function createBrowserEnvMock(opts: BrowserEnvMockOptions = {}): BrowserEnvMock {
  const pageUrl = opts.url ?? 'https://app.ratata.test/dashboard';
  const referrer = opts.referrer ?? 'https://google.com/';
  const userAgent =
    opts.userAgent ??
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const beaconQuotaBytes = opts.beaconQuotaBytes ?? 65_536;
  const forwardBeacons = opts.forwardBeaconsToLiveServer ?? true;

  const localStorage = createMockStorage(opts.localStorageQuotaBytes ?? null);
  const sessionStorage = createMockStorage(null);
  const beaconCalls: RecordedBeaconCall[] = [];
  const fetchCalls: RecordedFetchCall[] = [];
  const failureRules: FetchFailureRule[] = [];
  const pendingBeaconPromises: Promise<void>[] = [];

  let isOnline = true;
  let visibilityState: 'visible' | 'hidden' = 'visible';
  let pendingBeaconBytes = 0;
  let forcedRejectBeacons = 0;
  let installed = false;

  const windowTarget = new EventTarget();
  const documentTarget = new EventTarget();
  const originalFetch = globalThis.fetch.bind(globalThis);

  const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
  const globalKeys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'sessionStorage',
    'fetch',
  ] as const;

  const matchFailureRule = (url: string): FetchFailureRule | undefined => {
    for (let i = 0; i < failureRules.length; i++) {
      const rule = failureRules[i];
      if (rule === undefined || rule.remaining <= 0) continue;
      if (rule.urlIncludes !== undefined && !url.includes(rule.urlIncludes)) continue;
      rule.remaining -= 1;
      if (rule.remaining <= 0) {
        failureRules.splice(i, 1);
      }
      return rule;
    }
    return undefined;
  };

  const wrappedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = normalizeInitHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const bodyBytes = estimateBodyBytes(init?.body);
    const keepalive = Boolean(init?.keepalive);

    const record: RecordedFetchCall = {
      url,
      method,
      headers,
      bodyBytes,
      keepalive,
      status: null,
      error: null,
      timestampMs: Date.now(),
    };
    fetchCalls.push(record);

    if (!isOnline) {
      const err = new TypeError('Failed to fetch (simulated browser offline)');
      record.error = err.message;
      throw err;
    }

    const injected = matchFailureRule(url);
    if (injected !== undefined) {
      if (injected.networkError) {
        const err = new TypeError('Failed to fetch (injected network error)');
        record.error = err.message;
        throw err;
      }
      const status = injected.status ?? 503;
      const respHeaders = new Headers({ 'Content-Type': 'application/json' });
      if (injected.retryAfterSec !== undefined) {
        respHeaders.set('Retry-After', String(injected.retryAfterSec));
      }
      record.status = status;
      return new Response(JSON.stringify({ error: 'injected_failure', status }), {
        status,
        headers: respHeaders,
      });
    }

    try {
      const res = await originalFetch(input, init);
      record.status = res.status;
      return res;
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
  };

  const sendBeacon = (url: string | URL, data?: BeaconDataInput): boolean => {
    const urlStr = typeof url === 'string' ? url : url.toString();
    let syncByteLength = 0;
    let syncBytes: Uint8Array | null = null;
    let contentType = 'text/plain;charset=UTF-8';

    if (data === null || data === undefined) {
      syncBytes = new Uint8Array(0);
      syncByteLength = 0;
    } else if (typeof data === 'string') {
      syncBytes = Buffer.from(data, 'utf8');
      syncByteLength = syncBytes.byteLength;
      contentType = 'text/plain;charset=UTF-8';
    } else if (data instanceof Uint8Array) {
      syncBytes = Uint8Array.from(data);
      syncByteLength = syncBytes.byteLength;
      contentType = 'application/octet-stream';
    } else if (data instanceof ArrayBuffer) {
      syncBytes = new Uint8Array(data.slice(0));
      syncByteLength = syncBytes.byteLength;
      contentType = 'application/octet-stream';
    } else if (ArrayBuffer.isView(data)) {
      syncBytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      syncByteLength = syncBytes.byteLength;
      contentType = 'application/octet-stream';
    } else if (data instanceof URLSearchParams) {
      syncBytes = Buffer.from(data.toString(), 'utf8');
      syncByteLength = syncBytes.byteLength;
      contentType = 'application/x-www-form-urlencoded;charset=UTF-8';
    } else if (data instanceof Blob) {
      syncByteLength = data.size;
      contentType = data.type || 'application/octet-stream';
    }

    const rejected =
      forcedRejectBeacons > 0 || pendingBeaconBytes + syncByteLength > beaconQuotaBytes;

    if (forcedRejectBeacons > 0) {
      forcedRejectBeacons -= 1;
    }

    const call: RecordedBeaconCall = {
      url: urlStr,
      contentType,
      bodyBytes: syncBytes ?? new Uint8Array(0),
      bodyText: syncBytes !== null ? Buffer.from(syncBytes).toString('utf8') : '',
      accepted: !rejected,
      forwardedStatus: null,
      timestampMs: Date.now(),
    };
    beaconCalls.push(call);

    if (rejected) {
      return false;
    }

    pendingBeaconBytes += syncByteLength;
    const shouldForward = forwardBeacons && isOnline;
    if (shouldForward || data instanceof Blob) {
      const p = (async () => {
        try {
          const payloadBytes =
            syncBytes !== null
              ? syncBytes
              : data instanceof Blob
                ? new Uint8Array(await data.arrayBuffer())
                : new Uint8Array(0);
          const mutableCall = call as {
            bodyBytes: Uint8Array;
            bodyText: string;
            forwardedStatus: number | null;
          };
          mutableCall.bodyBytes = payloadBytes;
          mutableCall.bodyText = Buffer.from(payloadBytes).toString('utf8');
          if (shouldForward) {
            const res = await originalFetch(urlStr, {
              method: 'POST',
              headers: { 'Content-Type': contentType },
              body: Buffer.from(
                payloadBytes.buffer,
                payloadBytes.byteOffset,
                payloadBytes.byteLength,
              ),
            });
            mutableCall.forwardedStatus = res.status;
            await res.arrayBuffer();
          }
        } catch {
          // Best-effort beacon forwarding
        } finally {
          if (shouldForward) {
            pendingBeaconBytes = Math.max(0, pendingBeaconBytes - syncByteLength);
          }
        }
      })();
      pendingBeaconPromises.push(p);
    }

    return true;
  };

  const mockNavigator = {
    get onLine() {
      return isOnline;
    },
    userAgent,
    language: 'en-US',
    sendBeacon,
  };

  const mockLocation = new URL(pageUrl);

  const mockDocument = {
    get visibilityState() {
      return visibilityState;
    },
    get hidden() {
      return visibilityState === 'hidden';
    },
    referrer,
    title: 'Ratata Test App',
    location: mockLocation,
    addEventListener: documentTarget.addEventListener.bind(documentTarget),
    removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
    dispatchEvent: documentTarget.dispatchEvent.bind(documentTarget),
  };

  const mockWindow = {
    location: mockLocation,
    document: mockDocument,
    navigator: mockNavigator,
    localStorage,
    sessionStorage,
    fetch: wrappedFetch,
    innerWidth: 1280,
    innerHeight: 720,
    devicePixelRatio: 1,
    addEventListener: windowTarget.addEventListener.bind(windowTarget),
    removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
    dispatchEvent: windowTarget.dispatchEvent.bind(windowTarget),
  };

  const restore = (): void => {
    if (!installed) return;
    installed = false;
    const g = globalThis as Record<string, unknown>;
    for (const key of globalKeys) {
      const desc = savedDescriptors.get(key);
      if (desc === undefined) {
        delete g[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
    savedDescriptors.clear();
  };

  const install = (): (() => void) => {
    if (installed) {
      return restore;
    }
    installed = true;
    const replacements: Record<(typeof globalKeys)[number], unknown> = {
      window: mockWindow,
      document: mockDocument,
      navigator: mockNavigator,
      localStorage,
      sessionStorage,
      fetch: wrappedFetch,
    };

    for (const key of globalKeys) {
      savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        enumerable: true,
        value: replacements[key],
      });
    }
    return restore;
  };

  return {
    localStorage,
    sessionStorage,
    navigator: mockNavigator,
    beaconCalls,
    fetchCalls,
    get isOnline() {
      return isOnline;
    },
    install,
    restore,
    setOnline(online: boolean) {
      isOnline = online;
      windowTarget.dispatchEvent(new Event(online ? 'online' : 'offline'));
    },
    injectFetchFailure(ruleOpts) {
      failureRules.push({
        remaining: ruleOpts.count,
        status: ruleOpts.status,
        retryAfterSec: ruleOpts.retryAfterSec,
        networkError: ruleOpts.networkError,
        urlIncludes: ruleOpts.urlIncludes,
      });
    },
    rejectNextBeacons(count: number) {
      forcedRejectBeacons += count;
    },
    resetBeaconQuota() {
      pendingBeaconBytes = 0;
    },
    async drainBeacons() {
      await Promise.allSettled([...pendingBeaconPromises]);
      pendingBeaconPromises.length = 0;
    },
    triggerVisibilityChange(state: 'visible' | 'hidden') {
      visibilityState = state;
      documentTarget.dispatchEvent(new Event('visibilitychange'));
    },
    triggerUnload() {
      visibilityState = 'hidden';
      documentTarget.dispatchEvent(new Event('visibilitychange'));
      windowTarget.dispatchEvent(new Event('pagehide'));
    },
  };
}

export async function withBrowserEnv<T>(
  opts: BrowserEnvMockOptions,
  fn: (env: BrowserEnvMock) => Promise<T>,
): Promise<T> {
  const env = createBrowserEnvMock(opts);
  env.install();
  try {
    return await fn(env);
  } finally {
    await env.drainBeacons();
    env.restore();
  }
}

// =============================================================================
// Realistic React Native / Expo Go Environment Adapter
// =============================================================================

export type RnAppStateValue = 'active' | 'background' | 'inactive';

export interface MockRnStorageAdapter {
  readonly store: Map<string, string>;
  writeCount: number;
  maxBytes: number | null;
  failOnWrite: boolean;
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  getAllKeys(): Promise<string[]>;
  clear(): Promise<void>;
}

export interface MockNativeReplayCall {
  readonly method: string;
  readonly args: readonly unknown[];
  readonly timestampMs: number;
}

export interface ReactNativeEnvMockOptions {
  readonly nativeModuleAvailable?: boolean;
  readonly initialAppState?: RnAppStateValue;
  readonly initialConnected?: boolean;
  readonly storageMaxBytes?: number | null;
}

export interface ReactNativeEnvMock {
  readonly storage: MockRnStorageAdapter;
  readonly appState: {
    readonly currentState: RnAppStateValue;
    addEventListener(
      type: 'change',
      listener: (next: RnAppStateValue) => void,
    ): { remove(): void };
  };
  readonly netInfo: {
    readonly isConnected: boolean;
    addEventListener(
      listener: (state: { readonly isConnected: boolean; readonly isInternetReachable: boolean }) => void,
    ): () => void;
    fetch(): Promise<{ readonly isConnected: boolean; readonly isInternetReachable: boolean }>;
  };
  readonly nativeModules: {
    readonly RatataReplay?: Record<string, (...args: unknown[]) => unknown>;
  };
  readonly turboModuleRegistry: {
    get(name: string): Record<string, (...args: unknown[]) => unknown> | null;
  };
  readonly nativeReplayCalls: MockNativeReplayCall[];
  readonly fetchCalls: RecordedFetchCall[];

  install(): () => void;
  restore(): void;
  setAppState(next: RnAppStateValue): void;
  setConnected(connected: boolean): void;
  injectFetchFailure(opts: {
    readonly count: number;
    readonly status?: number;
    readonly retryAfterSec?: number;
    readonly networkError?: boolean;
  }): void;
}

const NATIVE_REPLAY_METHODS = [
  'configure',
  'start',
  'stop',
  'pause',
  'resume',
  'setSessionId',
  'recordNavigation',
  'recordMarker',
  'flushReplay',
  'getStatus',
] as const;

export function createReactNativeEnvMock(
  opts: ReactNativeEnvMockOptions = {},
): ReactNativeEnvMock {
  const nativeAvailable = opts.nativeModuleAvailable ?? false;
  let currentAppState: RnAppStateValue = opts.initialAppState ?? 'active';
  let isConnected = opts.initialConnected ?? true;

  const store = new Map<string, string>();
  const appStateListeners = new Set<(next: RnAppStateValue) => void>();
  const netInfoListeners = new Set<
    (state: { readonly isConnected: boolean; readonly isInternetReachable: boolean }) => void
  >();
  const nativeReplayCalls: MockNativeReplayCall[] = [];
  const fetchCalls: RecordedFetchCall[] = [];
  const failureRules: FetchFailureRule[] = [];

  const storage: MockRnStorageAdapter = {
    store,
    writeCount: 0,
    maxBytes: opts.storageMaxBytes === undefined ? 2 * 1024 * 1024 : opts.storageMaxBytes,
    failOnWrite: false,
    async getItem(key: string) {
      return store.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      if (storage.failOnWrite) {
        throw new Error('Simulated RN disk write error');
      }
      let bytes = 0;
      for (const [k, v] of store.entries()) {
        if (k !== key) {
          bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
        }
      }
      const nextBytes = bytes + Buffer.byteLength(key, 'utf8') + Buffer.byteLength(value, 'utf8');
      if (storage.maxBytes !== null && nextBytes > storage.maxBytes) {
        throw new Error(`RN storage cap exceeded (${nextBytes} > ${storage.maxBytes})`);
      }
      store.set(key, value);
      storage.writeCount += 1;
    },
    async removeItem(key: string) {
      store.delete(key);
    },
    async getAllKeys() {
      return [...store.keys()];
    },
    async clear() {
      store.clear();
    },
  };

  let nativeModuleObj: Record<string, (...args: unknown[]) => unknown> | undefined;
  if (nativeAvailable) {
    let running = false;
    nativeModuleObj = {};
    for (const method of NATIVE_REPLAY_METHODS) {
      nativeModuleObj[method] = (...args: unknown[]) => {
        nativeReplayCalls.push({ method, args, timestampMs: Date.now() });
        if (method === 'start') {
          running = true;
          return true;
        }
        if (method === 'stop') {
          running = false;
          return true;
        }
        if (method === 'getStatus') {
          return { available: true, active: running, mode: 'native_wireframe' };
        }
        return undefined;
      };
    }
  }

  const nativeModules = nativeModuleObj !== undefined ? { RatataReplay: nativeModuleObj } : {};
  const turboModuleRegistry = {
    get(name: string): Record<string, (...args: unknown[]) => unknown> | null {
      if (name === 'RatataReplay' && nativeModuleObj !== undefined) {
        return nativeModuleObj;
      }
      return null;
    },
  };

  const originalFetch = globalThis.fetch.bind(globalThis);
  let savedFetchDescriptor: PropertyDescriptor | undefined;
  let installed = false;

  const wrappedFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const record: RecordedFetchCall = {
      url,
      method,
      headers: normalizeInitHeaders(init?.headers),
      bodyBytes: estimateBodyBytes(init?.body),
      keepalive: Boolean(init?.keepalive),
      status: null,
      error: null,
      timestampMs: Date.now(),
    };
    fetchCalls.push(record);

    if (!isConnected) {
      const err = new TypeError('Network request failed (simulated RN offline)');
      record.error = err.message;
      throw err;
    }

    const rule = failureRules.find((r) => r.remaining > 0);
    if (rule !== undefined) {
      rule.remaining -= 1;
      if (rule.remaining <= 0) {
        const idx = failureRules.indexOf(rule);
        if (idx !== -1) failureRules.splice(idx, 1);
      }
      if (rule.networkError) {
        const err = new TypeError('Network request failed (injected RN error)');
        record.error = err.message;
        throw err;
      }
      const status = rule.status ?? 503;
      const respHeaders = new Headers({ 'Content-Type': 'application/json' });
      if (rule.retryAfterSec !== undefined) {
        respHeaders.set('Retry-After', String(rule.retryAfterSec));
      }
      record.status = status;
      return new Response(JSON.stringify({ error: 'injected_rn_failure' }), {
        status,
        headers: respHeaders,
      });
    }

    try {
      const res = await originalFetch(input, init);
      record.status = res.status;
      return res;
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
      throw err;
    }
  };

  const restore = (): void => {
    if (!installed) return;
    installed = false;
    if (savedFetchDescriptor === undefined) {
      delete (globalThis as Record<string, unknown>)['fetch'];
    } else {
      Object.defineProperty(globalThis, 'fetch', savedFetchDescriptor);
    }
    savedFetchDescriptor = undefined;
  };

  const install = (): (() => void) => {
    if (installed) return restore;
    installed = true;
    savedFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      enumerable: true,
      value: wrappedFetch,
    });
    return restore;
  };

  return {
    storage,
    appState: {
      get currentState() {
        return currentAppState;
      },
      addEventListener(_type, listener) {
        appStateListeners.add(listener);
        return {
          remove() {
            appStateListeners.delete(listener);
          },
        };
      },
    },
    netInfo: {
      get isConnected() {
        return isConnected;
      },
      addEventListener(listener) {
        netInfoListeners.add(listener);
        return () => {
          netInfoListeners.delete(listener);
        };
      },
      async fetch() {
        return { isConnected, isInternetReachable: isConnected };
      },
    },
    nativeModules,
    turboModuleRegistry,
    nativeReplayCalls,
    fetchCalls,
    install,
    restore,
    setAppState(next: RnAppStateValue) {
      currentAppState = next;
      for (const listener of appStateListeners) {
        listener(next);
      }
    },
    setConnected(connected: boolean) {
      isConnected = connected;
      for (const listener of netInfoListeners) {
        listener({ isConnected: connected, isInternetReachable: connected });
      }
    },
    injectFetchFailure(ruleOpts) {
      failureRules.push({
        remaining: ruleOpts.count,
        status: ruleOpts.status,
        retryAfterSec: ruleOpts.retryAfterSec,
        networkError: ruleOpts.networkError,
      });
    },
  };
}

export interface RatataMaskPropsInspection {
  readonly collapsable: unknown;
  readonly nativeID: unknown;
  readonly accessibilityLabel: unknown;
  readonly isValid: boolean;
  readonly reasons: readonly string[];
}

export function inspectRatataMaskProps(element: unknown): RatataMaskPropsInspection {
  const props =
    element !== null && typeof element === 'object' && 'props' in element
      ? ((element as { props?: Record<string, unknown> }).props ?? {})
      : element !== null && typeof element === 'object'
        ? (element as Record<string, unknown>)
        : {};

  const collapsable = props['collapsable'];
  const nativeID = props['nativeID'];
  const accessibilityLabel = props['accessibilityLabel'];
  const reasons: string[] = [];

  if (collapsable !== false) {
    reasons.push('Expected collapsable === false to prevent RN view flattening');
  }
  if (typeof nativeID !== 'string' || !nativeID.includes('__ratata_mask__')) {
    reasons.push('Expected nativeID string containing "__ratata_mask__"');
  }
  if (
    typeof accessibilityLabel === 'string' &&
    accessibilityLabel.includes('__ratata_mask__')
  ) {
    reasons.push('accessibilityLabel MUST NOT be polluted with "__ratata_mask__"');
  }

  return {
    collapsable,
    nativeID,
    accessibilityLabel,
    isValid: reasons.length === 0,
    reasons,
  };
}
